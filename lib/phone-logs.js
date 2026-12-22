// The log of one phone: all of it goes to the full file, the chosen part to the file of the panel.
const crypto = require('crypto');
const { createLogWriter, lineSplitter } = require('./log-writer');

const IOS_ISSUE = /ReportCrash|Terminating app|crashed|EXC_[A-Z_]+|fatal error|Fatal Exception|Unhandled JS Exception|ReactNativeJS.*(error|exception)|NSInvalidArgumentException|NSRangeException|SIGABRT|SIGSEGV/i;
const ANDROID_ISSUE = / [EF]\/(AndroidRuntime|ReactNativeJS|ReactNative)\s*\(| F\/(DEBUG|libc)\s*\(/;
const ANDROID_CRASH = / [EF]\/AndroidRuntime\s*\(| F\/(DEBUG|libc)\s*\(/;
const FULL_KEEP = 4; // previous files of a full log
// A line that starts with a time starts a message, the others belong to the one before.
const HEAD = /^([A-Z][a-z]{2} +\d{1,2} |\d\d-\d\d )\d\d:\d\d:\d\d/;
// "Dec 22 12:12:14.091567 Name(Library)[pid] <Level>: text"
const IOS_HEAD = /^[A-Z][a-z]{2} +\d{1,2} [\d:.]+ ([^[\]]+?)(?:\([^[\]]*\))?\[\d+\] </;
// The processes of iOS that report the crash of another one.
const REPORTER = /(^| )(ReportCrash|ReportMemoryException|osanalyticsd|CrashReporter\w*)$/;

const pidOfLine = (p, line) => {
  const m = line.match(p === 'ios' ? /\[(\d+)\] </ : / [VDIWEF]\/.*?\(\s*(\d+)\):/);
  return m ? Number(m[1]) : null;
};

const processOfLine = (line) => (line.match(IOS_HEAD) || [])[1] || '';

// What the panel shows. mode is 'errors' or 'app', pid is of the app in front.
function panelWants(p, line, mode, pid) {
  if (mode === 'app') {
    if (pid && pidOfLine(p, line) === Number(pid)) return true;
    // An iPhone crash is reported by another process.
    return p === 'ios' && IOS_ISSUE.test(line);
  }
  return (p === 'ios' ? IOS_ISSUE : ANDROID_ISSUE).test(line);
}

// What a line of a full log, at the start of a reader and of each next file, says about the phone: not its
// id, which is not to be shared.
const phoneTag = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 8);
const STARTED = /^\[Phone Lab\] .* #([0-9a-f]{8})$/;

// A filter for one reading of a full log: the lines of these processes and the crash reports.
// phone is the key of the phone that they are of: what was read from another one is left out.
function appLines(p, pids, phone) {
  let keep = false;
  let ours = true;
  let tag = null;
  return (line) => {
    const started = line.match(STARTED);
    if (started) {
      ours = !phone || started[1] === phoneTag(phone);
      // The next file of the same phone may start in the middle of a message.
      if (started[1] !== tag) keep = false;
      tag = started[1];
      return false;
    }
    if (!ours) return false;
    if (HEAD.test(line)) {
      keep = pids.has(pidOfLine(p, line)) || (p === 'ios' ? REPORTER.test(processOfLine(line)) : ANDROID_CRASH.test(line));
    }
    return keep;
  };
}

// Does the line name the app: by bundle ID, by name or by the name of its process?
const names = (text, words) => words.some((word) => word && word.length > 2
  && new RegExp(`(?<![\\w.-])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-]|\\.\\w)`).test(text));

// Errors of the app in front, merged and limited: a stack trace is one error, not fifty.
function createAppErrors({ emit, now = Date.now, quiet = 1000, perWindow = 5, window = 5000 }) {
  const last = {}; // p -> {pid, at}
  const recent = { ios: [], android: [] };
  const head = {}; // p -> {pid, process} of the last message, for its continuation lines
  const known = {}; // p -> {id, process} as the app calls itself in the log

  // app is {id, name, pid, previous} of the app in front, or null.
  return function line(p, text, app) {
    if (HEAD.test(text)) head[p] = { pid: pidOfLine(p, text), process: p === 'ios' ? processOfLine(text) : '' };
    if (!app || !app.id || !head[p]) return;
    const { pid } = head[p];
    const ours = pid !== null && (pid === app.pid || pid === app.previous);
    if (p === 'ios') {
      if (ours) known[p] = { id: app.id, process: head[p].process };
      if (REPORTER.test(head[p].process)) {
        // Not app.name while it is only the end of the bundle ID: "app" is in many lines.
        if (!names(text, [app.id, app.realName, known[p] && known[p].id === app.id ? known[p].process : ''])) return;
      } else if (!ours || !IOS_ISSUE.test(text)) return;
    } else {
      const crashed = text.match(/AndroidRuntime.*: Process: ([\w.]+),/);
      if (!(ANDROID_ISSUE.test(text) && ours) && !(crashed && crashed[1] === app.id)) return;
    }
    const t = now();
    const before = last[p];
    last[p] = { pid, at: t };
    if (before && before.pid === pid && t - before.at < quiet) return;
    recent[p] = recent[p].filter((at) => t - at < window);
    if (recent[p].length >= perWindow) return;
    recent[p].push(t);
    const message = text.replace(p === 'ios' ? /^.*? <\w+>: / : /^.*?\(\s*\d+\): /, '');
    emit(p, { app: app.name || app.id, message });
  };
}

// start(target) keeps exactly one reader. target is {key, command, args, title, resume} or null:
// key names the phone, resume(time) gives the arguments that go on from the line of that time.
// redactor() makes a filter of lines for one stream.
function createPhoneLogs({ spawn, full, panel, onLine, wants, onMissing, fresh, max, redactor = () => (lines) => lines, retry = 1000, retryMax = 30000, killAfter = 2500 }) {
  const mark = (text) => `[Phone Lab] ${new Date().toISOString()} ${text} #${phoneTag(phone)}\n`;
  const all = createLogWriter(full, max, FULL_KEEP, () => (phone ? mark('The log goes on.') : ''));
  let shown = createLogWriter(panel, max);
  let target = null; // what we read, or try to read again
  let proc = null;
  let timer = null;
  let phone = null; // whose log is in the panel
  let last = null; // the time of the last line
  let delay = retry;
  let keep = false; // the last message went to the panel
  const leaving = new Set(); // promises of stopped readers that are not gone yet

  const note = (text) => shown.write(`[Phone Lab] ${text}\n`);

  function stop() {
    clearTimeout(timer);
    target = null;
    last = null;
    delay = retry;
    if (!proc) return;
    const old = proc;
    proc = null;
    end(old);
  }

  // A reader that ignores the signal is killed.
  function end(old) {
    if (old.pid !== undefined && old.exitCode == null && old.signalCode == null) {
      const done = new Promise((resolve) => {
        const timer = setTimeout(() => old.kill('SIGKILL'), killAfter);
        old.once('exit', () => { clearTimeout(timer); resolve(); });
      }).then(() => { leaving.delete(done); });
      leaving.add(done);
    }
    old.kill('SIGINT');
  }

  function run() {
    const born = Date.now();
    const mine = spawn(target.command, last && target.resume ? target.resume(last) : target.args);
    proc = mine;
    const hide = redactor();
    const hideErrors = redactor();
    const out = lineSplitter((raw) => {
      // What the reader of an earlier phone still says is not of this one.
      if (proc !== mine && target) return;
      const lines = hide(raw);
      all.write(`${lines.join('\n')}\n`);
      const hits = [];
      for (const line of lines) {
        last = (line.match(/^\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}/) || [last])[0];
        keep = (!HEAD.test(line) && keep) || wants(line);
        if (keep) hits.push(line);
        onLine(line);
      }
      if (hits.length) shown.write(`${hits.join('\n')}\n`);
    });
    const errors = lineSplitter((raw) => {
      const lines = hideErrors(raw);
      all.write(`${lines.join('\n')}\n`);
      shown.write(`${lines.join('\n')}\n`);
    });
    mine.stdout?.on('data', out.push);
    mine.stderr?.on('data', errors.push);
    let over = false;
    const gone = () => {
      if (over) return;
      over = true;
      out.end();
      errors.end();
      // A reader that was replaced writes nothing into the new file.
      if (proc !== mine) {
        if (!target) note('Log stopped.');
        return;
      }
      proc = null;
      if (Date.now() - born > retryMax) delay = retry;
      if (delay === retry) note('Log stopped, trying again.');
      timer = setTimeout(run, delay);
      delay = Math.min(retryMax, delay * 2);
    };
    mine.on('error', (err) => {
      if (err.code === 'ENOENT') {
        stop();
        onMissing();
      }
      // It never started: there may be no close.
      if (mine.pid === undefined) gone();
    });
    mine.on('close', gone);
  }

  function start(next) {
    if (target && next && next.key === target.key) return;
    stop();
    if (!next) return;
    if (next.key !== phone) {
      phone = next.key;
      shown.close();
      fresh();
      shown = createLogWriter(panel, max);
    }
    target = next;
    note(target.title);
    all.write(mark(target.title));
    run();
  }

  return {
    start, stop, note,
    close: () => { stop(); return Promise.all([...leaving, all.close(), shown.close()]); },
    get on() { return !!proc; },
  };
}

module.exports = { createPhoneLogs, createAppErrors, panelWants, appLines, pidOfLine, FULL_KEEP, IOS_ISSUE, ANDROID_ISSUE };
