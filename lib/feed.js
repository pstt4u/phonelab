// The events of the action feed: kept in memory, written to actions.log, sent as they happen.
const fs = require('fs');
const { clean, phoneTag } = require('./util');
const { createLogWriter, logFiles } = require('./log-writer');

const KEEP = 500; // of each phone
const MERGE_WITHIN = 60000;
const REPEATS = ['looked', 'waited'];
const ERRORS = ['appError', 'failed', 'notFound'];
const KEEP_ERRORS = 200;
// Errors with less than this between them are one stretch of time. Save log cuts wider than this around each.
const RUN_GAP = 60000;
const KEEP_RUNS = 2000;
const TAIL = 2 * 1024 * 1024; // of each file of the log, read at the start
const LINE = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{3}) (ios|android) (\w+) (\{.*\})$/;

const shape = (s) => String(s).replace(/0x[0-9a-f]+|\d+/gi, '#');
// Only what an event can hold: short texts, numbers, yes and no.
function fieldsOf(fields) {
  const text = {};
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === 'number' || typeof value === 'boolean') text[name] = value;
    else if (value != null) text[name] = clean(value, name === 'message' ? 200 : 80);
  }
  return text;
}
const sameText = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function tail(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, TAIL));
    return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length));
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

// What the log holds from before this start, as the feed showed it: repeats are one event again. The log does not
// say which phone it was, and the other logs of that time are gone: so these are only shown, never reported on.
function before(file, keep) {
  const lists = { ios: [], android: [] };
  const keys = new WeakMap(); // an app error -> what it is known by
  for (const line of logFiles(file).flatMap((one) => tail(one).split('\n'))) {
    const m = line.match(LINE);
    if (!m) continue;
    let text;
    // Of a line that was damaged nothing is taken.
    try { text = JSON.parse(m[10]); } catch { continue; }
    if (Object.values(text).some((value) => value !== null && typeof value === 'object')) continue;
    text = fieldsOf(text);
    const at = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime();
    const [p, kind] = [m[8], m[9]];
    const list = lists[p];
    const prev = list[list.length - 1];
    const near = prev && prev.kind === kind && at - prev.at < MERGE_WITHIN;
    if (near && kind === 'typed' && text.keys && prev.text.keys) {
      prev.text.n = (Number(prev.text.n) || 0) + (Number(text.n) || 0);
      prev.at = at;
      continue;
    }
    const key = kind === 'appError' ? `${text.app} ${shape(text.message)}` : null;
    const found = key ? list.findLast((e) => keys.get(e) === key)
      : near && REPEATS.includes(kind) && sameText(prev.text, text) ? prev : null;
    if (found) {
      found.count += 1;
      found.at = at;
      continue;
    }
    const event = { p, at, kind, phone: null, text, count: 1, old: true };
    if (key) keys.set(event, key);
    list.push(event);
    if (list.length > keep) list.shift();
  }
  return [...lists.ios, ...lists.android].sort((a, b) => a.at - b.at);
}

// phoneOf(p) gives the id of the phone of now, undefined if none is known.
function createFeed({ file, now = Date.now, keep = KEEP, keepErrors = KEEP_ERRORS, phoneOf = () => undefined }) {
  let earlier = [];
  try { earlier = before(file, keep); } catch {} // it is only shown: nothing in it may stop the start
  const log = createLogWriter(file, 10 * 1024 * 1024);
  const events = [];
  // Kept apart, so that many other events do not push an error out of the summary. One list for each phone:
  // an error of one is never among those of another. lost: the time of the newest error that was dropped.
  const errors = new Map(); // "p phone" -> {p, phone, list, lost, runs}
  const started = now();
  const streams = new Map(); // answer -> how it wants an event
  // Ids of a new server start after those of the old one, so a page that reconnects does not mix them.
  let last = now();
  const run = last; // tells this start from another one
  earlier.forEach((event, i) => { event.id = last - earlier.length + i; });

  const stamp = (at) => {
    const d = new Date(at);
    const n = (v, w = 2) => String(v).padStart(w, '0');
    return `${d.getFullYear()}-${n(d.getMonth() + 1)}-${n(d.getDate())} ${n(d.getHours())}:${n(d.getMinutes())}:${n(d.getSeconds())}.${n(d.getMilliseconds(), 3)}`;
  };

  function send(res, event, wrap) {
    // A reader that does not read is dropped, it asks again.
    if (res.writableLength > 4 * 1024 * 1024) return res.destroy();
    res.write(`data: ${JSON.stringify(wrap(event))}\n\n`);
  }

  // Every time, also when the events are merged: the counts and lengths are there.
  const write = (at, p, kind, text) => log.write(`${stamp(at)} ${p} ${kind} ${JSON.stringify(text)}\n`);

  const tagOf = (id) => (id ? phoneTag(id) : null);

  function errorsFor(p, phone) {
    const key = `${p} ${phone}`;
    if (!errors.has(key)) errors.set(key, { p, phone, list: [], lost: 0, runs: [] });
    return errors.get(key);
  }

  function append(event) {
    events.push(event);
    // Each phone has its own number: a busy one does not push out what happened on the other.
    const own = (e) => e.p === event.p;
    if (events.filter(own).length > keep) events.splice(events.findIndex(own), 1);
  }

  // The list is ordered by the time of the latest occurrence. An app error is in it as the event itself.
  // The others repeat while a client waits for something: a repeat becomes one entry of this list only,
  // with its own count, the id of the latest event and the time of the first.
  function keepError(event, same) {
    const kept = errorsFor(event.p, event.phone);
    const { list, runs } = kept;
    // Every occurrence, also of an error that is merged or dropped below: [time of the first, of the last].
    const run = runs[runs.length - 1];
    if (run && Math.abs(event.at - run[1]) < RUN_GAP) {
      run[0] = Math.min(run[0], event.at); // the clock may be set back
      run[1] = Math.max(run[1], event.at);
    }
    else runs.push([event.at, event.at]);
    if (runs.length > KEEP_RUNS) runs.shift();
    let entry = event;
    let i = list.indexOf(event);
    if (event.kind !== 'appError') {
      i = list.findLastIndex((e) => same(e) && event.at - e.at < MERGE_WITHIN);
      entry = i < 0 ? { ...event, first: event.at } : { ...list[i], id: event.id, at: event.at, count: list[i].count + 1 };
    }
    if (i >= 0) list.splice(i, 1);
    list.push(entry);
    if (list.length <= keepErrors) return;
    // Errors of the app are dropped last.
    const [gone] = list.splice(Math.max(0, list.findIndex((e) => e.kind !== 'appError')), 1);
    kept.lost = Math.max(kept.lost, gone.at);
  }

  // id: of the phone that the event is of, if its source knows it; else it is of the phone of now.
  function add(p, kind, fields = {}, { id } = {}) {
    const phone = tagOf(id || phoneOf(p));
    const text = fieldsOf(fields);
    const at = now();
    const same = (e) => e.p === p && e.phone === phone && e.kind === kind && sameText(e.text, text);
    let found = null;
    // Keys pressed one by one are one typing.
    const before = kind === 'typed' && text.keys ? events.findLast((e) => e.p === p) : null;
    if (before && before.kind === kind && before.phone === phone && before.text.keys && at - before.at < MERGE_WITHIN) {
      before.text.n += text.n;
      before.at = at;
      write(at, p, kind, text);
      for (const [res, wrap] of streams) send(res, before, wrap);
      return before;
    }
    if (REPEATS.includes(kind)) {
      // Only if nothing else happened on this phone meanwhile.
      const prev = events.findLast((e) => e.p === p);
      if (prev && same(prev) && at - prev.at < MERGE_WITHIN) found = prev;
    } else if (kind === 'appError') {
      found = errorsFor(p, phone).list.findLast((e) => e.kind === kind && e.text.app === text.app && shape(e.text.message) === shape(text.message));
    }
    if (found) {
      found.count += 1;
      found.at = at;
      // One that had left the last events is told again: a new page gets only those.
      if (!events.includes(found)) append(found);
    } else {
      last += 1;
      found = { id: last, p, at, kind, phone, text, count: 1 };
      append(found);
    }
    if (ERRORS.includes(kind)) keepError(found, same);
    write(at, p, kind, text);
    for (const [res, wrap] of streams) send(res, found, wrap);
    return found;
  }

  function stream(req, res, wrap = (event) => event) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': actions\n\n');
    // Of those from before the start as many as there is room for.
    const shown = ['ios', 'android'].flatMap((p) => {
      const room = keep - events.filter((e) => e.p === p).length;
      return room > 0 ? earlier.filter((e) => e.p === p).slice(-room) : [];
    }).sort((a, b) => a.id - b.id);
    for (const event of [...shown, ...events]) send(res, event, wrap);
    streams.set(res, wrap);
    res.on('close', () => streams.delete(res));
  }

  return {
    add, stream, run,
    get: (id) => events.find((e) => e.id === id) || [...errors.values()].flatMap((one) => one.list).find((e) => e.id === id) || null,
    // Is the event of this platform and of the phone of now? An unknown phone is not held against it.
    isOfNow: (p, event) => {
      const phone = tagOf(phoneOf(p));
      return event.p === p && (!phone || !event.phone || event.phone === phone);
    },
    // The errors of one phone, without id of the one of now; those from before a phone was known too.
    // since: from when they are all there, null if for the whole day. runs: when they happened, every time.
    errors: (p, id) => {
      const phone = tagOf(id || phoneOf(p));
      const found = [...errors.values()].filter((one) => one.p === p && (!phone || !one.phone || one.phone === phone));
      const today = new Date(now()).setHours(0, 0, 0, 0);
      const lost = Math.max(0, ...found.map((one) => one.lost));
      return { list: found.flatMap((one) => one.list).sort((a, b) => a.at - b.at), since: lost || (started > today ? started : null), runs: found.flatMap((one) => one.runs.map((run) => [...run])) };
    },
    all: () => events,
    // The phone of the latest event: a note names none.
    latest: () => (events.length ? events[events.length - 1].p : 'ios'),
    close: () => log.close(),
  };
}

module.exports = { createFeed };
