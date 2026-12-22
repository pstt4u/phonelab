// The events of the action feed: kept in memory, written to actions.log, sent as they happen.
const { clean } = require('./util');
const { createLogWriter } = require('./log-writer');

const KEEP = 500;
const MERGE_WITHIN = 60000;
const REPEATS = ['looked', 'waited'];
const ERRORS = ['appError', 'failed', 'notFound'];
const KEEP_ERRORS = 200;

function createFeed({ file, now = Date.now, keep = KEEP, keepErrors = KEEP_ERRORS }) {
  const log = createLogWriter(file, 10 * 1024 * 1024);
  const events = [];
  // Kept apart, so that many other events do not push an error out of the summary.
  const errors = { ios: [], android: [] };
  const lost = {}; // p -> the time of the newest error that was dropped
  const changed = {}; // p -> the time when another phone took the place
  const started = now();
  const streams = new Map(); // answer -> how it wants an event
  // Ids of a new server start after those of the old one, so a page that reconnects does not mix them.
  let last = now();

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

  function append(event) {
    events.push(event);
    if (events.length > keep) events.shift();
  }

  // The list is ordered by the time of the latest occurrence. An app error is in it as the event itself.
  // The others repeat while a client waits for something: a repeat becomes one entry of this list only,
  // with its own count, the id of the latest event and the time of the first.
  function keepError(p, event, same) {
    const list = errors[p];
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
    lost[p] = Math.max(lost[p] || 0, gone.at);
  }

  function add(p, kind, fields = {}) {
    const text = {};
    for (const [name, value] of Object.entries(fields)) {
      if (typeof value === 'number' || typeof value === 'boolean') text[name] = value;
      else if (value != null) text[name] = clean(value, name === 'message' ? 200 : 80);
    }
    const at = now();
    const same = (e) => e.p === p && e.kind === kind && JSON.stringify(e.text) === JSON.stringify(text);
    let found = null;
    // Keys pressed one by one are one typing.
    const before = kind === 'typed' && text.keys ? events.findLast((e) => e.p === p) : null;
    if (before && before.kind === kind && before.text.keys && at - before.at < MERGE_WITHIN) {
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
      const shape = (s) => String(s).replace(/0x[0-9a-f]+|\d+/gi, '#');
      found = errors[p].findLast((e) => e.kind === kind && e.text.app === text.app && shape(e.text.message) === shape(text.message));
    }
    if (found) {
      found.count += 1;
      found.at = at;
      // One that had left the last events is told again: a new page gets only those.
      if (!events.includes(found)) append(found);
    } else {
      last += 1;
      found = { id: last, p, at, kind, text, count: 1 };
      append(found);
    }
    if (ERRORS.includes(kind)) keepError(p, found, same);
    write(at, p, kind, text);
    for (const [res, wrap] of streams) send(res, found, wrap);
    return found;
  }

  function stream(req, res, wrap = (event) => event) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': actions\n\n');
    for (const event of events) send(res, event, wrap);
    streams.set(res, wrap);
    res.on('close', () => streams.delete(res));
  }

  return {
    add, stream,
    get: (id) => events.find((e) => e.id === id) || [...errors.ios, ...errors.android].find((e) => e.id === id) || null,
    // The errors of one phone. since: from when they are all there, null if for the whole day.
    errors: (p) => {
      const today = new Date(now()).setHours(0, 0, 0, 0);
      const from = changed[p] || started;
      return { list: errors[p], since: lost[p] || (from > today ? from : null) };
    },
    // Another phone: the errors so far are not its own. The events stay.
    forgetErrors: (p) => {
      errors[p] = [];
      delete lost[p];
      changed[p] = now();
    },
    all: () => events,
    // The phone of the latest event: a note names none.
    latest: () => (events.length ? events[events.length - 1].p : 'ios'),
    close: () => log.close(),
  };
}

module.exports = { createFeed };
