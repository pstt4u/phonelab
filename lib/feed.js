// The events of the action feed: kept in memory, written to actions.log, sent as they happen.
const { clean, phoneTag } = require('./util');
const { createLogWriter } = require('./log-writer');

const KEEP = 500;
const MERGE_WITHIN = 60000;
const REPEATS = ['looked', 'waited'];
const ERRORS = ['appError', 'failed', 'notFound'];
const KEEP_ERRORS = 200;
// Errors with less than this between them are one stretch of time. Save log cuts wider than this around each.
const RUN_GAP = 60000;
const KEEP_RUNS = 2000;

// phoneOf(p) gives the id of the phone of now, undefined if none is known.
function createFeed({ file, now = Date.now, keep = KEEP, keepErrors = KEEP_ERRORS, phoneOf = () => undefined }) {
  const log = createLogWriter(file, 10 * 1024 * 1024);
  const events = [];
  // Kept apart, so that many other events do not push an error out of the summary. One list for each phone:
  // an error of one is never among those of another. lost: the time of the newest error that was dropped.
  const errors = new Map(); // "p phone" -> {p, phone, list, lost, runs}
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

  const tagOf = (id) => (id ? phoneTag(id) : null);

  function errorsFor(p, phone) {
    const key = `${p} ${phone}`;
    if (!errors.has(key)) errors.set(key, { p, phone, list: [], lost: 0, runs: [] });
    return errors.get(key);
  }

  function append(event) {
    events.push(event);
    if (events.length > keep) events.shift();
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
    const text = {};
    for (const [name, value] of Object.entries(fields)) {
      if (typeof value === 'number' || typeof value === 'boolean') text[name] = value;
      else if (value != null) text[name] = clean(value, name === 'message' ? 200 : 80);
    }
    const at = now();
    const same = (e) => e.p === p && e.phone === phone && e.kind === kind && JSON.stringify(e.text) === JSON.stringify(text);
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
      const shape = (s) => String(s).replace(/0x[0-9a-f]+|\d+/gi, '#');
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
    for (const event of events) send(res, event, wrap);
    streams.set(res, wrap);
    res.on('close', () => streams.delete(res));
  }

  return {
    add, stream,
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
