// The folders in Downloads, one per phone and day, and what "Save log" puts there.
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');

const TITLES = { ios: 'iPhone', android: 'Android' };
const BEFORE = 2 * 60 * 1000;
const AFTER = 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const two = (n) => String(n).padStart(2, '0');

function createDownloads({ root, now = () => new Date() }) {
  const name = (p) => {
    const d = now();
    return path.join(root, `PhoneLab ${TITLES[p]} ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`);
  };

  function day(p) {
    const dir = name(p);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function unique(p, suffix) {
    const d = now();
    const dir = day(p);
    const base = `${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
    let target = path.join(dir, `${base} ${suffix}`);
    for (let n = 2; fs.existsSync(target); n += 1) target = path.join(dir, `${base} ${n} ${suffix}`);
    return target;
  }

  function items(p, kind) {
    let list = [];
    try { list = fs.readdirSync(name(p), { withFileTypes: true }); } catch { return []; }
    return list.filter((e) => (kind === 'logs' ? e.isDirectory() && / (logs|bug)$/.test(e.name) : e.isFile() && e.name.endsWith('.png')));
  }

  const count = (p) => ({ screenshots: items(p, 'screenshots').length, logs: items(p, 'logs').length });
  const counts = () => ({ ios: count('ios'), android: count('android') });

  return { day, unique, counts };
}

// The time of one log line, or null. A line that names no year is of the year that puts it closest to `near`.
function lineTime(line, near) {
  const at = (y, mo, d, h, mi, s, ms = 0) => new Date(y, mo, d, h, mi, s, ms).getTime();
  const year = new Date(near).getFullYear();
  const closest = (...rest) => [year - 1, year, year + 1].map((y) => at(y, ...rest))
    .reduce((a, b) => (Math.abs(b - near) < Math.abs(a - near) ? b : a));
  let m;
  if ((m = line.match(/^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)[.:](\d{3})/))) return at(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
  if ((m = line.match(/^(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3})/))) return closest(m[1] - 1, +m[2], +m[3], +m[4], +m[5], +m[6]);
  if ((m = line.match(/^([A-Z][a-z]{2}) +(\d{1,2}) (\d\d):(\d\d):(\d\d)/)) && MONTHS.includes(m[1])) return closest(MONTHS.indexOf(m[1]), +m[2], +m[3], +m[4], +m[5]);
  return null;
}

// Writes the sources one after another. With around, the time of an error or a list of [from, to], only the
// lines of that time are kept;
// filter(line) sees every line, so that it can follow messages of several lines. filter.head: only a line
// with such a head says its time. seen gets the times of the first and the last line of all, and whether any
// was of the asked time.
async function writeLog(target, sources, around, filter, seen = {}) {
  let size = 0;
  const spans = typeof around === 'number' ? [[around - BEFORE, around + AFTER]] : around;
  const near = spans && spans.length ? spans[spans.length - 1][1] : null;
  let inside = !around;
  const head = filter && filter.head;
  const wanted = (line) => {
    // A line without a time belongs to the one before it.
    const time = around && (!head || head.test(line)) ? lineTime(line, near) : null;
    if (time !== null) {
      inside = spans.some(([from, to]) => time >= from && time <= to);
      seen.from = Math.min(seen.from ?? time, time);
      seen.to = Math.max(seen.to ?? time, time);
      seen.inside = seen.inside || inside;
    }
    const chosen = !filter || filter(line);
    return inside && chosen;
  };
  // All opened at once: a rotation meanwhile must not move a file from under us.
  const open = [];
  for (const source of sources) {
    try { open.push(fs.openSync(source, 'r')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  async function* all() {
    while (open.length) {
      let rest = '';
      inside = !around;
      for await (const chunk of fs.createReadStream(null, { fd: open.shift(), encoding: 'utf8' })) {
        if (!around && !filter) { size += chunk.length; yield chunk; continue; }
        const lines = (rest + chunk).split('\n');
        rest = lines.pop();
        let kept = '';
        for (const line of lines) if (wanted(line)) kept += `${line}\n`;
        size += kept.length;
        if (kept) yield kept;
      }
      if (rest && wanted(rest)) { size += rest.length; yield `${rest}\n`; }
    }
  }
  try {
    await pipeline(all, fs.createWriteStream(target));
  } finally {
    for (const fd of open) fs.closeSync(fd);
  }
  if (!size) fs.rmSync(target, { force: true });
  return size > 0;
}

// In the order to read them.
const FILES = {
  'actions.log': 'what the AI and the user did (of typed text only its length)',
  'phone-app.log': 'the log of the apps that were on the screen, and the crash reports',
  'appium.log': 'the Appium server: every command. Typed text that PhoneLab knows of is hidden',
  'link.log': 'the cable connection to the iPhone',
  'screenshot.png': 'the screen at the time of saving',
  'phone-full.log': 'the whole log of the phone. Very big: only search in it',
};

function summary({ p, info, errors, since, saved, sizes, around, spans, at, why, left, mixed, seen }) {
  // The time of an error, with the date if it is not of the day of saving.
  const day = (time) => { const d = new Date(time); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
  const stamp = (time, clock) => (day(time) === day(at) ? clock : `${day(time)} ${clock}`);
  const clock = (time) => new Date(time).toLocaleTimeString('en-GB');
  const lines = [`# PhoneLab log, ${TITLES[p]}`, '', `Saved: ${new Date(at).toString()}`];
  if (around) lines.push(`Cut to the time around one error: ${new Date(around).toString()} (2 minutes before, 1 after).`);
  if (spans) {
    lines.push(errors.length ? 'Errors only: the logs are cut to the time around each error, every time it happened (2 minutes before, 1 after).'
      : 'Errors only, and there were none: the logs are of the last 3 minutes.', 'For everything the phone wrote, choose the full log in the settings of PhoneLab and save again.');
  }
  if (seen.from) {
    const full = (time) => stamp(time, clock(time));
    lines.push(`The phone log that is kept on this Mac is from ${full(seen.from)} to ${full(seen.to)}, by the clock of the phone. It has nothing older.`);
    if (!seen.inside) lines.push('None of its lines is of the time asked for. The clock of the phone may differ from the clock of this Mac: the full log has all the lines.');
  }
  lines.push('', '## Versions and phone', '', ...info.map(([k, v]) => `- ${k}: ${v}`), '', '## Errors', '');
  if (since) lines.push(`Errors since ${stamp(since, clock(since).slice(0, 5))}; not all earlier ones are listed here.`, '');
  lines.push(...(errors.length
    ? errors.map((e) => `- ${stamp(e.at, clock(e.at))} ${e.kind}${e.count > 1 ? ` (${e.count} times)` : ''}: ${e.text.message || e.text.target || ''}`)
    : ['None seen.']));
  const size = (f) => (sizes[f] === undefined ? '' : ` (${(sizes[f] / 1e6).toFixed(1)} MB)`);
  const order = ['summary.md', ...Object.keys(FILES).filter((f) => saved.includes(f))];
  if (why) lines.push('', `No screenshot: ${why}.`);
  if (mixed) lines.push('', 'No phone was known when this was saved: the phone logs may be of several phones.');
  if (left) lines.push('', `${left} lines of the phone log were left out: it is not known which phone they are from.`);
  lines.push('', '## Files, in the order to read them', '',
    ...order.map((f, i) => `${i + 1}. ${f}${size(f)}: ${f === 'summary.md' ? 'this file' : FILES[f]}`), '', '## Personal data', '',
    'These files may contain personal data: names, messages, addresses, tokens. PhoneLab does not write down what was typed, but the app under test may: its lines in the phone logs are as it wrote them. Look through the files, also for passwords, before you give them to anyone.', '');
  return lines.join('\n');
}

// One save at a time. info(p) gives [name, value] pairs, screenshot(p, check) a PNG buffer or null, or throws
// why there is none. check throws if nobody waits for the answer any more: then the phone is not asked.
function createSaver({ downloads, sources, feed, info, screenshot, now = Date.now }) {
  let tail = Promise.resolve();

  async function write(p, taken) {
    const { around, spans, at, errors, since } = taken;
    const dir = downloads.unique(p, around ? 'bug' : 'logs');
    fs.mkdirSync(dir);
    const saved = [];
    const sizes = {};
    let left = 0;
    let mixed = false;
    const seen = {}; // of the phone log
    // A source is a list of files, or {from, filter}.
    for (const [file, source] of Object.entries(taken.sources)) {
      const to = path.join(dir, file);
      const { from, filter } = Array.isArray(source) ? { from: source } : source;
      const some = await writeLog(to, from, around || spans, filter, file === 'phone-app.log' ? seen : {});
      left = Math.max(left, (filter && filter.left && filter.left()) || 0);
      if (!some) continue;
      saved.push(file);
      mixed = mixed || !!(filter && filter.mixed);
      if (file === 'phone-full.log') sizes[file] = fs.statSync(to).size;
    }
    const { png, why } = await taken.picture;
    if (png) {
      fs.writeFileSync(path.join(dir, 'screenshot.png'), png);
      saved.push('screenshot.png');
    }
    fs.writeFileSync(path.join(dir, 'summary.md'), summary({ p, info: taken.info, errors, since, saved, sizes, around, spans, at, why, left, mixed, seen }));
    return dir;
  }

  // What the save is about is taken when it is asked for: the queue and the logs take long, and the phone
  // may be another one by then.
  function take(p, eventId, check, short) {
    let event = null;
    if (eventId !== null) {
      event = feed.get(eventId);
      if (!event) throw Object.assign(new Error('this event is not known any more'), { reason: 'failed' });
      // The logs, the info and the picture are of the phone of now.
      if (!feed.isOfNow(p, event)) throw Object.assign(new Error('this error is of another phone'), { reason: 'other-phone' });
    }
    const around = event && event.at;
    const { list, since, runs } = feed.errors(p);
    // A merged error lasts from its first time to its latest.
    const errors = list.filter((e) => !around || (e.at >= around - BEFORE && (e.first || e.at) <= around + AFTER)).map((e) => ({ ...e }));
    // The one that was asked about is listed, also if it is not among the errors that are kept.
    if (event && !errors.some((e) => e.id === event.id)) errors.push({ ...event });
    const at = now();
    const taken = { around, spans: null, at, errors, since, sources: sources(p), info: info(p) };
    if (short && !around) {
      taken.spans = runs.length ? runs.map(([from, to]) => [from - BEFORE, to + AFTER]) : [[at - BEFORE - AFTER, at]];
      // Of all programs of the phone, tens of megabytes even for one error.
      delete taken.sources['phone-full.log'];
    }
    taken.picture = Promise.resolve().then(() => screenshot(p, check))
      .then((png) => (png ? { png } : { why: 'the phone gave none' }), (err) => ({ why: err.message }));
    return taken;
  }

  return {
    // short: only what is around the errors.
    save(p, eventId = null, { check, short = false } = {}) {
      let taken;
      try { taken = take(p, eventId, check, short); } catch (err) { return Promise.reject(err); }
      const result = tail.then(() => write(p, taken));
      tail = result.catch(() => {});
      return result;
    },
    idle: () => tail,
  };
}

module.exports = { createDownloads, createSaver, writeLog, lineTime };
