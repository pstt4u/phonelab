// Keeps WebDriverAgent (WDA) on a cabled iPhone reachable on 127.0.0.1:8110, without the Mac password.
const fs = require('fs');
const http = require('http');
const path = require('path');

const WDA_PORT = 8110;
const LAUNCH_LIMIT = 90000;
const RETRY = 10000;
const STOP_LIMIT = 8000; // per devicectl command during Stop
// What devicectl wrote of all processes of the phone: not to be kept.
const PROCESS_LISTS = /^wda-(before|after|processes)-.*\.json$/;
const QUICK_EXIT = 2000;
const QUICK_EXITS = 3;
const REFUSED_LIMIT = 10000;
const BUSY_AFTER = 60000;
const DEAD_LIMIT = 3;
const CHECK_AGAIN = 5000;
const ANSWER_LIMIT = 64 * 1024 * 1024; // a picture of the screen has a few MB
// Failures of iproxy itself: it is started again only after the retry delay.
const PROXY_FAILS = ['port-busy', 'no-iproxy', 'iproxy-broken'];
const REASONS = {
  locked: 'the iPhone is locked, unlock it',
  'not-installed': 'WebDriverAgent is not installed on the iPhone',
  untrusted: 'the developer is not trusted on the iPhone',
  expired: 'the WebDriverAgent signature expired',
  other: 'WebDriverAgent did not start',
  timeout: 'no answer in 90 seconds (is the iPhone waiting for its passcode?)',
  'port-busy': `port ${WDA_PORT} or 9110 is taken by another program`,
  'no-iproxy': 'iproxy is not installed, run install.command again',
  'iproxy-broken': 'iproxy does not work, run install.command again',
};

function classify(text) {
  if (/\blocked\b|could not be, unlocked/i.test(text)) return 'locked';
  if (/expired|0xe8008011/i.test(text)) return 'expired';
  if (/trust|invalid code signature/i.test(text)) return 'untrusted';
  if (/not installed|no application|ApplicationVerificationFailed/i.test(text)) return 'not-installed';
  return 'other';
}

// 'ok', 'timeout' (WDA is busy), 'dead' (reset: nothing listens on the phone) or 'refused' (iproxy does not listen).
// check: also 'unauthorized', when WDA answers but iOS does not let it touch the screen any more. So it was twice
// after the cable had been out, not each time: /status says ready, and every action fails until WDA is started anew.
// Whether it may act could not be told: 'timeout', like any WDA that does not get to its answer.
async function probeStatus(port = WDA_PORT, limit = 3000, check = false) {
  const { result } = await ask(port, '/status', limit);
  if (result !== 'ok' || !check) return result;
  // Only what is proven counts: no app in front, and then the words of iOS itself.
  const front = await ask(port, '/wda/activeAppInfo', limit);
  if (front.result !== 'ok') return 'timeout';
  if (!front.value || front.value.pid !== 0) return 'ok';
  const shot = await ask(port, '/screenshot', limit);
  if (typeof shot.value === 'string') return 'ok';
  const said = shot.value && shot.value.message;
  return typeof said === 'string' && /Not authorized for performing UI testing/i.test(said) ? 'unauthorized' : 'timeout';
}

// { result, value: what WDA answered, if it can be read }
function ask(port, url, limit) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: url, agent: false }, (res) => {
      const result = res.statusCode === 200 ? 'ok' : 'timeout';
      if (url === '/status') { res.resume(); return done(result); }
      const parts = [];
      let size = 0;
      res.on('data', (part) => {
        size += part.length;
        if (size > ANSWER_LIMIT) { done('timeout'); return req.destroy(); }
        parts.push(part);
      });
      res.on('error', () => done('timeout'));
      res.on('end', () => {
        try { done(result, JSON.parse(Buffer.concat(parts)).value); } catch { done('timeout'); }
      });
    });
    const timer = setTimeout(() => { done('timeout'); req.destroy(); }, limit);
    // The timer goes on until the socket is closed: also a body that nobody reads may never end.
    req.on('close', () => clearTimeout(timer));
    function done(result, value = null) { resolve({ result, value }); }
    req.on('error', (e) => {
      if (e.code === 'ECONNREFUSED') return done('refused');
      done(['ECONNRESET', 'EPIPE'].includes(e.code) ? 'dead' : 'timeout');
    });
  });
}

function createPhoneLink({ spawn, execFile, probe, now, log, readFile, jsonFile, env, port = WDA_PORT, mjpegPort = 9110, onLaunch = () => {},
  writeFile = () => {}, removeFile = (file) => fs.rmSync(file, { force: true }), listDir = (dir) => fs.readdirSync(dir) }) {
  let state = 'off';
  let reason = null;
  let current = null; // {udid, bundleId} we are working on
  let proxy = null; // our iproxy child
  let generation = 0;
  let attempt = null; // the latest launch
  const pending = new Set(); // launches not finished yet
  const commands = new Set(); // devicectl processes on their way
  const outputs = new Set(); // the files that they write
  let swept = false; // what an older run left is removed
  // The WDAs that PhoneLab launched, the only ones it ends: udid -> {pid (null if unknown), here: by this server}.
  const launched = new Map();
  const ending = new Map(); // those that a Stop is ending
  let doubt = true; // whether WDA may act was not seen since the answers had a gap
  let checkAt = 0; // while in doubt: not before
  let mistrusted = false; // the iPhone refused the last launch: its user has to trust the developer first
  let forced = false; // Retry: whatever does not answer well is replaced
  let probing = false;
  let dead = 0; // resets in a row
  let refusedSince = null;
  let busySince = null;
  let quickExits = 0;
  let startedAt = 0; // of our iproxy
  let stopping = null; // the Stop in progress
  let launchedAt = 0;
  let retryAt = 0;

  // Only a pid that is known to be ours is kept: udid -> {pid, here}. here: the phone did not go away and
  // was not started over since, so the pid is still of that process.
  // On disk too: a server that was killed leaves its WDA to the next one.
  const record = () => jsonFile('wda-launched');
  try {
    for (const [udid, pid] of Object.entries(JSON.parse(readFile(record())).launched)) {
      if (Number.isInteger(pid)) launched.set(udid, { pid, here: false });
    }
  } catch {} // no record

  function save() {
    const all = Object.fromEntries([...ending, ...launched].map(([udid, one]) => [udid, one.pid]));
    try { writeFile(record(), JSON.stringify({ launched: all })); } catch {}
  }

  function discard(file) {
    outputs.delete(file);
    try { removeFile(file); } catch {}
  }

  // At the first tick, not before: a second server, which gets no tick, must touch nothing.
  function sweep() {
    swept = true;
    try {
      const dir = path.dirname(record());
      for (const name of listDir(dir)) if (PROCESS_LISTS.test(name)) discard(path.join(dir, name));
    } catch {}
  }

  function set(next, why = null) {
    if (next === state && why === reason) return;
    state = next;
    reason = why;
    if (state === 'ready') log('iPhone link is ready.');
    if (state === 'failed') log(`iPhone link failed: ${REASONS[why]}. ${why === 'untrusted' ? 'Waiting for Retry or Check again on the page.' : 'Trying again in 10 seconds.'}`);
  }

  function fail(why) {
    retryAt = now() + RETRY;
    set('failed', why);
  }

  function killProxy() {
    const old = proxy;
    proxy = null;
    if (old) old.kill();
  }

  // The phone is not there any more, or may not be the same run of it.
  function away() {
    for (const one of [...launched.values(), ...ending.values()]) one.here = false;
    for (const a of pending) a.left = true;
  }

  function reset() {
    generation += 1;
    killProxy();
    // The devicectl command only: WDA itself is left alone.
    cut();
    current = null;
    attempt = null;
    probing = false;
    dead = 0;
    busySince = null;
    quickExits = 0;
    retryAt = 0;
    forced = false;
    mistrusted = false;
    set('off');
  }

  function cut() {
    for (const a of pending) {
      a.cut = true;
      if (a.child) a.child.kill('SIGKILL');
    }
  }

  function startProxy() {
    const child = spawn('iproxy', ['-u', current.udid, `${port}:8100`, `${mjpegPort}:9100`], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    proxy = child;
    doubt = true; // the old one may have ended with the cable
    checkAt = 0;
    startedAt = now();
    dead = 0;
    refusedSince = null;
    child.stderr?.on('data', (chunk) => {
      said = (said + String(chunk)).slice(-2000);
      if (proxy !== child || !/error creating socket for listen|address already in use/i.test(String(chunk))) return;
      // Someone else holds the port, so a probe would reach a stranger.
      killProxy();
      fail('port-busy');
    });
    child.on('error', () => {
      if (proxy !== child) return;
      proxy = null;
      fail('no-iproxy');
    });
    child.on('close', () => {
      if (proxy !== child) return;
      proxy = null;
      quickExits = now() - startedAt < QUICK_EXIT ? quickExits + 1 : 0;
      if (quickExits < QUICK_EXITS) return log('iproxy stopped, starting it again.');
      if (said.trim()) log(`iproxy said: ${said.trim()}`);
      fail('iproxy-broken');
    });
  }

  function devicectl(args, name, timeout, done) {
    const file = name && jsonFile(name);
    const all = ['devicectl', ...args, ...(file ? ['--json-output', file] : [])];
    if (file) outputs.add(file);
    let child;
    child = execFile('xcrun', all, { timeout, env }, (err, stdout, stderr) => {
      commands.delete(child);
      let result = null;
      if (!err && file) { try { result = JSON.parse(readFile(file)).result; } catch {} }
      if (file) discard(file);
      done(err, result, `${stderr || ''}\n${(err && err.message) || ''}`);
    });
    if (child) commands.add(child);
    return child;
  }

  function terminatePid(udid, pid) {
    return new Promise((resolve) => {
      devicectl(['device', 'process', 'terminate', '--device', udid, '--pid', String(pid), '--kill'], null, STOP_LIMIT, (err) => resolve(!err));
    });
  }

  // The pids of the WDAs that run on the phone, or null if the list cannot be read.
  function wdaPids(udid, name = 'wda-processes', holder = {}) {
    return new Promise((resolve) => {
      holder.child = devicectl(['device', 'info', 'processes', '--device', udid], `${name}-${udid}`, STOP_LIMIT, (err, result) => {
        if (err || !result) return resolve(null);
        resolve([].concat(result.runningProcesses || [])
          .filter((p) => p && /WebDriverAgentRunner[^/]*-Runner\.app\//i.test(p.executable || ''))
          .map((p) => p.processIdentifier));
      });
    });
  }

  // Resolves to true when the WDA that we launched does not run any more.
  async function end(udid, one) {
    // A pid of before the phone went away may be of anything by now: it is looked up first.
    if (one.here && await terminatePid(udid, one.pid)) return true;
    const found = await wdaPids(udid);
    // A renewal came meanwhile: what runs now is not what was to be ended.
    if (ending.get(udid) !== one) return true;
    // The phone is unplugged, or does not answer.
    if (!found) return false;
    return !found.includes(one.pid) || terminatePid(udid, one.pid);
  }

  // Every end of a launch. Ours is the pid that it told, else the only WDA that was not there before it.
  // With none, or several, none of them is known to be ours, and the entry of before stays. The same if the
  // launch failed by itself: it started nothing, so what is new is of somebody else.
  async function settle(a, udid, was, told, failed) {
    let pid = told;
    // Not when the server ends: no command is started then.
    if (!pid && was && !failed && !a.quit) {
      const found = await wdaPids(udid, 'wda-after');
      const fresh = found ? found.filter((one) => !was.includes(one)) : [];
      if (fresh.length === 1) [pid] = fresh;
    }
    if (pid && !a.renewed) launched.set(udid, { pid, here: !a.left });
  }

  // asked: by Retry, which replaces a busy one too.
  function launch(asked = false) {
    // One launch at a time: they share a result file. A killed one ends in a moment.
    if (pending.size) return;
    const { udid, bundleId } = current;
    const a = { udid, child: null, asked, sent: false, cut: false, left: false, renewed: false, quit: false };
    attempt = a;
    dead = 0;
    busySince = null;
    launchedAt = now();
    set('launching');
    log('Starting WebDriverAgent on the iPhone…');
    log('If the iPhone asks for its passcode, enter it.');
    pending.add(a);
    a.done = new Promise((resolve) => {
      const over = () => {
        pending.delete(a);
        save();
        resolve();
      };
      // What runs already is not what this launch starts.
      wdaPids(udid, 'wda-before', a).then((was) => {
        // The list took a while: a probe, a Stop or a failure may have made the launch wrong. Nothing is sent then.
        if (a !== attempt || a.cut || state !== 'launching') return over();
        send(a, udid, `${bundleId}.xctrunner`, was, over);
      });
    });
  }

  function send(a, udid, app, was, over) {
    // --terminate-existing ends the one of before: its pid is looked up from here on.
    const before = launched.get(udid);
    if (before) before.here = false;
    save();
    launchedAt = now();
    a.sent = true;
    onLaunch(); // a new WDA knows nothing of the old one
    a.child = devicectl(['device', 'process', 'launch', '--terminate-existing', '--environment-variables', '{"USE_PORT":"8100"}',
      '--device', udid, app], 'wda-launch', 100000, (err, result, text) => {
      a.child = null;
      const failed = !!err && !err.killed && !err.signal;
      settle(a, udid, was, (result && result.process && result.process.processIdentifier) || null, failed).then(over);
      if (a !== attempt) return; // an older phone or try, or Stop
      const why = err && classify(text);
      // In every state: iproxy may have failed or an older WDA answered meanwhile.
      if (why === 'untrusted') mistrusted = true;
      if (err && state === 'launching') fail(why);
    });
  }

  function onProbe(result, checked) {
    if (result !== 'ok') doubt = true;
    else if (checked) doubt = false;
    // A pause between checks, but none after a break in the connection.
    if (['dead', 'refused'].includes(result) || (result !== 'ok' && !checked)) checkAt = 0;
    else if (checked) checkAt = now() + CHECK_AGAIN;
    if (result === 'refused') {
      // Our iproxy does not listen: this says nothing about WDA.
      if (refusedSince === null) refusedSince = now();
      if (now() - refusedSince < REFUSED_LIMIT) return;
      killProxy();
      log('iproxy does not accept connections.');
      return fail('iproxy-broken');
    }
    refusedSince = null;
    if (forced && result !== 'ok') {
      // A launch that was killed just now has to end first.
      if (pending.size) return;
      forced = false;
      return launch(true);
    }
    if (result === 'ok') {
      forced = false;
      mistrusted = false;
      dead = 0;
      busySince = null;
      return set('ready');
    }
    if (state === 'failed' && now() < retryAt) return;
    // iproxy listens again, so its old failure is over.
    if (state === 'failed' && PROXY_FAILS.includes(reason)) set('off');
    if (result === 'timeout') {
      // A timeout means busy, never kill that.
      dead = 0;
      // Something is there after all, while the launch that nobody asked for is not sent yet: it is not sent.
      if (state === 'launching' && attempt && !attempt.sent && !attempt.asked) set('off');
      if ((state === 'ready' || state === 'off') && busySince === null) busySince = now();
      if (state === 'failed') retryAt = now() + RETRY;
      return;
    }
    busySince = null;
    // Also for 'unauthorized': the old WDA answers until the new one takes its place.
    if (state === 'launching') return;
    // Every launch brings "Untrusted Developer" up on the iPhone again, over the Settings where it is to be allowed.
    // So the next one is asked for: by Retry, a renewal, or the phone plugged in again.
    if (mistrusted) return fail('untrusted');
    if (result === 'unauthorized') {
      log('WebDriverAgent runs, but the iPhone does not let it act any more.');
      return launch();
    }
    dead += 1;
    if (dead >= DEAD_LIMIT) launch();
  }

  function runProbe() {
    const g = generation;
    const child = proxy;
    probing = true;
    // Not each time: it was only ever lost with the cable out, and server.js tells of a sign of it (suspect).
    const check = state !== 'ready' || (doubt && now() >= checkAt);
    probe(check).then((result) => {
      if (g !== generation) return;
      probing = false;
      if (proxy === child) onProbe(result, check);
    });
  }

  // Called once a second. want is {udid, bundleId} or null.
  function tick(want) {
    if (!swept) sweep();
    // Also during a Stop: what could not be ended then is looked up later.
    if (!want || (current && want.udid !== current.udid)) away();
    if (stopping) return;
    if (current && (!want || want.udid !== current.udid || want.bundleId !== current.bundleId)) return reset();
    if (!want) return;
    current = want;
    if (!proxy) {
      if (PROXY_FAILS.includes(reason) && now() < retryAt) return;
      // The first probe waits for the next tick, when iproxy listens.
      return startProxy();
    }
    if (proxy.exitCode != null || proxy.signalCode != null) return;
    if (state === 'launching' && now() - launchedAt >= LAUNCH_LIMIT) {
      if (attempt && attempt.child) attempt.child.kill('SIGKILL');
      return fail('timeout');
    }
    if (state === 'failed' && now() < retryAt) return;
    if (!probing) runProbe();
  }

  // Stop, Disconnect and Quit: also ends the WDA that we launched. Resolves when that is done.
  function stop() {
    const launches = [...pending].map((a) => a.done);
    reset(); // also kills a launch on its way
    if (stopping && !launches.length && !launched.size) return stopping;
    // A launch that was cut off tells what is ours only when it has ended.
    const work = Promise.all([stopping, ...launches]).then(() => {
      const targets = [...launched];
      launched.clear();
      for (const [udid, one] of targets) ending.set(udid, one);
      return Promise.all(targets.map(async ([udid, one]) => {
        const gone = await end(udid, one);
        // Not so after a renewal.
        const still = ending.get(udid) === one;
        if (still) ending.delete(udid);
        // Kept for the next time the phone is there.
        if (!gone && still && !launched.has(udid)) launched.set(udid, one);
        save();
      }));
    });
    const mine = work.then(() => { if (stopping === mine) stopping = null; });
    stopping = mine;
    return mine;
  }

  // Retry and Restart: a new iproxy and one probe. A healthy WDA is left alone, anything else is replaced.
  function retry() {
    reset();
    forced = true;
  }

  // A renewal replaces the app: the process of the old one is gone.
  function forget(udid) {
    for (const a of pending) if (a.udid === udid) a.renewed = true;
    launched.delete(udid);
    ending.delete(udid);
    save();
  }

  function status() {
    const busy = (state === 'ready' || state === 'off') && busySince !== null && now() - busySince >= BUSY_AFTER;
    return { state, reason: busy ? 'busy' : reason, udid: current && current.udid };
  }

  // Somebody saw a sign that WDA may not act any more: a probe looks for the proof, at most one in 5 s.
  function suspect() {
    doubt = true;
  }

  // When the server ends: nothing of ours may stay, a hanging devicectl neither.
  function kill() {
    killProxy();
    for (const a of pending) {
      a.cut = true; // nothing is sent any more
      a.quit = true;
    }
    for (const child of commands) child.kill('SIGKILL');
    // Their answers are not waited for.
    for (const file of outputs) discard(file);
  }

  return { tick, stop, retry, forget, kill, status, suspect };
}

module.exports = { createPhoneLink, probeStatus, classify, WDA_PORT };
