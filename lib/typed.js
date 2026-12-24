// What was typed, kept so that PhoneLab does not write it down or tell it afterwards. One register for all
// phones, for as long as PhoneLab runs: nothing says for sure which phone a name or a message is of.
// The log of a phone does not pass here: what the app under test writes into it stays as it is.
const { clean } = require('./util');

const PART = 500; // a longer text is kept in parts, of keys pressed one after another the first ones
const ANYWHERE = 6; // characters: a shorter text is hidden only as a whole word
const START = 4; // characters: from here on a value that is all a start of a text is hidden
const CAP = 5000; // texts, the oldest are forgotten
const PER_TEXT = 200; // texts that one typed text adds at most, so that it cannot push out the rest
const PAUSE = 60000; // keys pressed this far apart are not one text
// The start of a line of a log: its time, process and tag. It is never changed.
const HEADS = [
  /^[A-Z][a-z]{2} +\d{1,2} [\d:.]+ [^[\]]+?(?:\([^[\]]*\))?\[\d+\] (?:<\w+>: )?/, // iPhone
  /^\d\d-\d\d [\d:.]+ [VDIWEF]\/.*?\(\s*\d+\): /, // Android
  /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d[:.]\d{3}(?: - )?/, // Appium
];
const LETTER = /[\p{L}\p{N}]/u;
// Keys that are held while others are pressed, as WebDriver writes them: they neither write nor separate.
const HELD = /[\ue008\ue009\ue00a\ue03d\ue050-\ue053]/g;
// A text ends at line ends, control characters and the special keys of WebDriver. Backspace takes a
// character away.
const TOKENS = /[\b\ue003]|[\u0000-\u0007\u0009-\u001f\u007f-\u009f\u2028\u2029\ue000-\ue002\ue004-\uf8ff]+|[^\u0000-\u001f\u007f-\u009f\u2028\u2029\ue000-\uf8ff]+/g;
const BACKSPACE = /^[\b\ue003]$/;
const SEPARATOR = /^[\u0000-\u001f\u007f-\u009f\u2028\u2029\ue000-\uf8ff]/;

// Lower case that keeps every character in its place.
function lower(text) {
  const out = text.toLowerCase();
  if (out.length === text.length) return out;
  return Array.from(text, (c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c)).join('');
}

// The second half of a character outside the BMP: nothing is cut in front of it.
const isLow = (text, at) => (text.charCodeAt(at) & 0xfc00) === 0xdc00 && (text.charCodeAt(at - 1) & 0xfc00) === 0xd800;

const XML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const json = (s) => JSON.stringify(s).slice(1, -1);
const url = (s) => encodeURIComponent(s);
// As a log may write it: as typed, in JSON, in XML, in a URL or a form. Each writes a text character by character.
const WRITERS = [(s) => s, json, (s) => json(s).replace(/'/g, '\\u0027'), (s) => s.replace(/[&<>"']/g, (c) => XML[c]),
  url, (s) => url(s).replace(/%20/g, '+'), (s) => new URLSearchParams({ a: s }).toString().slice(2)];

// Each form of a text, in lower case -> how long a start of it has to be: into its fourth character.
function forms(text) {
  const chars = Array.from(text);
  const first = chars.slice(0, START - 1).join('');
  const out = new Map();
  for (const write of WRITERS) {
    try {
      const form = lower(write(text));
      const min = chars.length < START ? Infinity : lower(write(first)).length + 1;
      out.set(form, min);
    } catch {} // half of a surrogate pair
  }
  return out;
}

// The texts to keep for one that was typed: the text itself, or the parts of a long one, at most "room".
function pieces(text, room = PER_TEXT) {
  const out = new Set();
  for (const one of [text.trim(), clean(text, text.length)]) {
    const last = one.length - PART;
    if (last <= 0) {
      if (out.size < room && Array.from(one).length > 1) out.add(one); // one character is not hidden
      continue;
    }
    for (let at = 0; at < one.length && out.size < room; at += PART) {
      let from = Math.min(at, last);
      let to = from + PART;
      if (isLow(one, from)) from -= 1;
      if (isLow(one, to)) to += 1;
      out.add(one.slice(from, to));
    }
  }
  return out;
}

function letter(text, at) {
  const code = text.charCodeAt(at);
  if (code < 128) return (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
  return LETTER.test(String.fromCodePoint(text.codePointAt(isLow(text, at) ? at - 1 : at)));
}

// May a word end here, and another one start?
const boundary = (text, at) => at <= 0 || at >= text.length || (!isLow(text, at) && !(letter(text, at - 1) && letter(text, at)));

// The forms of the kept texts. A form of START characters and more is found by its first ones and its
// length: many texts with the same start cost no more than others.
function createIndex() {
  const known = new Map(); // form -> [{size: characters of its text, min}], one for each text that has it
  const buckets = new Map(); // the first characters -> [{length, set of forms}], the longest first
  let tiny = 0; // forms shorter than START

  function file(form, by) {
    if (form.length < START) {
      tiny += by;
      return;
    }
    const key = form.slice(0, START);
    if (!buckets.has(key)) buckets.set(key, []);
    const bucket = buckets.get(key);
    let at = 0;
    while (at < bucket.length && bucket[at].length > form.length) at += 1;
    if (bucket[at]?.length !== form.length) bucket.splice(at, 0, { length: form.length, set: new Set() });
    if (by > 0) bucket[at].set.add(form);
    else bucket[at].set.delete(form);
    if (!bucket[at].set.size) bucket.splice(at, 1);
    if (!bucket.length) buckets.delete(key);
  }

  function count(text, by) {
    const size = Array.from(text).length;
    for (const [form, min] of forms(text)) {
      const list = known.get(form) || [];
      if (by > 0) {
        list.push({ size, min });
        if (list.length > 1) continue;
        known.set(form, list);
      } else {
        list.splice(list.findIndex((one) => one.size === size && one.min === min), 1);
        if (list.length) continue;
        known.delete(form);
      }
      file(form, by);
    }
  }

  // Is the whole text that stands here to be hidden? Two characters stand in too many lines of a log.
  function hidden(list, low, at, to, line) {
    const size = list && Math.max(...list.map((one) => one.size));
    if (!size || (line && size < 3)) return false;
    return size >= ANYWHERE || (boundary(low, at) && boundary(low, to));
  }

  // Where the longest text that starts here ends, or 0.
  function longest(low, at, line) {
    for (const { length } of buckets.get(low.slice(at, at + START)) || []) {
      if (at + length <= low.length && hidden(known.get(low.slice(at, at + length)), low, at, at + length, line)) return at + length;
    }
    if (tiny) {
      for (let to = Math.min(low.length, at + START - 1); to > at + 1; to -= 1) {
        if (hidden(known.get(low.slice(at, to)), low, at, to, line)) return to;
      }
    }
    return 0;
  }

  // Is all of it the start of a text?
  function starts(low) {
    return (buckets.get(low.slice(0, START)) || []).some(({ length, set }) => length > low.length
      && [...set].some((form) => form.startsWith(low) && known.get(form).some((one) => low.length >= one.min)));
  }

  return { count, longest, starts, get empty() { return !known.size; } };
}

// A key names a phone. It only keeps apart what is being typed right now: what was typed is hidden everywhere.
function createTyped({ now = Date.now, cap = CAP } = {}) {
  const index = createIndex();
  const texts = new Set(); // the oldest first
  const runs = new Map(); // key -> what is being typed there

  function keep(text) {
    if (texts.delete(text)) return texts.add(text);
    texts.add(text);
    index.count(text, 1);
    if (texts.size <= cap) return;
    const [oldest] = texts;
    texts.delete(oldest);
    index.count(oldest, -1);
  }

  const runOf = (key) => {
    // run: what was typed with nothing in between; growing: its pieces; over: characters after the run that
    // are not kept; loose: it grew by keys or fragments since the last whole text, so it is kept nowhere else;
    // erasing: the last key took a character away.
    if (!runs.has(key)) runs.set(key, { run: '', growing: new Set(), over: 0, loose: false, erasing: false, at: 0 });
    return runs.get(key);
  };

  function grow(one, run) {
    const before = one.growing;
    one.growing = pieces(run);
    for (const text of one.growing) index.count(text, 1);
    for (const text of before) index.count(text, -1);
    one.run = run;
  }

  // What has grown so far stays; the next text starts anew.
  function next(key) {
    const one = runOf(key);
    for (const text of one.growing) keep(text);
    grow(one, '');
    one.over = 0;
    one.loose = false;
    one.erasing = false;
  }

  // A key that takes a character away. What was there before the first of them stays; what each of them leaves
  // does not, or a held key would hide every word that the text starts with.
  function erase(key) {
    const one = runOf(key);
    if (one.over) {
      one.over -= 1;
      return;
    }
    const left = Array.from(one.run).slice(0, -1).join('');
    if (!one.erasing) next(key);
    grow(one, left);
    one.loose = true;
    one.erasing = true;
  }

  // Characters without a key in between that would separate or erase. fragment: they are a part of what is
  // typed by hand, not a text of their own.
  function write(key, text, fragment, room) {
    const one = runOf(key);
    const length = Array.from(text).length;
    let added = 0;
    one.erasing = false;
    if (length > 1 && !fragment) {
      if (one.loose) for (const part of one.growing) keep(part);
      const parts = pieces(text, room);
      for (const part of parts) keep(part);
      added = parts.size;
      one.loose = false;
    } else one.loose = true;
    if (one.over) one.over += length;
    else {
      const all = Array.from(one.run + text);
      one.over = Math.max(0, all.length - PART);
      grow(one, all.slice(0, PART).join(''));
    }
    return Math.max(added, 1);
  }

  function add(key, value, { fragment = false } = {}) {
    if (!value) return;
    const time = now();
    if (time - runOf(key).at > PAUSE) next(key);
    runOf(key).at = time;
    let room = PER_TEXT;
    for (const token of String(value).replace(HELD, '').match(TOKENS) || []) {
      if (BACKSPACE.test(token)) erase(key);
      else if (SEPARATOR.test(token)) next(key);
      else if (room > 0) room -= write(key, token, fragment, room);
    }
  }

  // The whole texts in "body" become "…". line: it is of a line of a log, where two characters stay.
  function replace(body, line) {
    const low = lower(body);
    let out = '';
    let done = 0; // of body, up to here it is in "out"
    let from = 0;
    let to = 0; // the match that is being put together, from overlapping ones
    for (let at = 0; at < low.length - 1; at += 1) {
      const end = index.longest(low, at, line);
      if (!end) continue;
      if (at >= to) {
        if (to) {
          out += `${body.slice(done, from)}…`;
          done = to;
        }
        from = at;
      }
      to = Math.max(to, end);
    }
    if (to) {
      out += `${body.slice(done, from)}…`;
      done = to;
    }
    return out + body.slice(done);
  }

  // A name, a message or a note: it may have been cut, so all of it may be the start of a text. starts false:
  // of what is known not to be cut, whole texts only.
  function hide(value, { starts = true } = {}) {
    const all = String(value);
    if (index.empty || !all) return all;
    return starts && index.starts(lower(all.trim().replace(/(…|\.\.\.)$/, ''))) ? '…' : replace(all, false);
  }

  // A line of a log: whole texts only.
  function hideLine(line) {
    const all = String(line);
    if (index.empty) return all;
    const head = HEADS.reduce((found, one) => found || (all.match(one) || [''])[0], '');
    return head + replace(all.slice(head.length), true);
  }

  return { add, next, erase, hide, hideLine };
}

module.exports = { createTyped };
