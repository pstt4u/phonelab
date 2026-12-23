const test = require('node:test');
const assert = require('node:assert');
const { createTyped } = require('../lib/typed');
const { clean } = require('../lib/util');

const K = 'android SERIAL';
const make = (...texts) => {
  const typed = createTyped();
  for (const text of texts) typed.add(K, text);
  return typed;
};

test('from 6 characters anywhere, 2 to 5 as a whole word, one not at all', () => {
  const typed = make('hunter2', '4821', 'q');
  assert.strictEqual(typed.hide('xxHUNTER2yy'), 'xx…yy');
  assert.strictEqual(typed.hide('pin 4821, id 948210 and 4821x; q'), 'pin …, id 948210 and 4821x; q');
});

test('a line of a log keeps its start, and two characters stay in it', () => {
  const typed = make('42', 'Shop', 'secretword');
  const android = '12-22 10:00:00.000 D/Shop(   42): Shop 42 secretword';
  assert.strictEqual(typed.hideLine(android), '12-22 10:00:00.000 D/Shop(   42): … 42 …');
  const ios = 'Dec 22 10:00:00.000000 Shop(Lib)[42] <Error>: field Shop 42';
  assert.strictEqual(typed.hideLine(ios), 'Dec 22 10:00:00.000000 Shop(Lib)[42] <Error>: field … 42');
  assert.strictEqual(typed.hide('the code is 42'), 'the code is …');
  assert.strictEqual(typed.hideLine('    at secretword'), '    at …');
});

test('the forms a log writes: JSON, URL and form, XML', () => {
  const secret = 'a b&c"d\\é';
  const typed = make(secret, "it's-me<1>");
  for (const form of [JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), encodeURIComponent(secret).toLowerCase(),
    new URLSearchParams({ a: secret }).toString().slice(2), 'a b&amp;c&quot;d\\é', 'it&apos;s-me&lt;1&gt;', 'it\\u0027s-me<1>']) {
    assert.strictEqual(typed.hide(`v=${form};`), 'v=…;', form);
  }
});

test('the longest is replaced whole', () => {
  const typed = make('password', 'password123456');
  assert.strictEqual(typed.hide('x password123456 y'), 'x … y');
  assert.strictEqual(typed.hide('Continue'), 'Continue');
});

test('a start of a text counts only when it is all of a value, from 4 characters on', () => {
  const typed = make('https://shop.example/login', 'error-code-77', 'correcthorse', 'a&b&cdef');
  for (const value of ['corr', 'correct', ' Correcthor ', 'correcthor…', 'correcthor...', 'http', 'a&amp;b&', 'a%26b%2']) {
    assert.strictEqual(typed.hide(value), '…', value);
  }
  // Inside a longer value or line a start stays: an ordinary word is not eaten.
  for (const value of ['https', 'error']) {
    assert.strictEqual(typed.hide(`an ${value} happened`), `an ${value} happened`);
    assert.strictEqual(typed.hideLine(`12-22 10:00:00.000 I/x( 1): ${value}: 5 of them`), `12-22 10:00:00.000 I/x( 1): ${value}: 5 of them`);
    assert.strictEqual(typed.hideLine(value), value, 'a line of a log is never a cut value');
  }
  for (const value of ['cor', 'orrect', 'correctness', 'a&amp;b', 'a%26b', 'got corr']) assert.strictEqual(typed.hide(value), value, value);
});

test('a run of single keys grows into one text, the next one keeps it', () => {
  const typed = createTyped();
  for (const c of 'correcthorse') typed.add(K, c);
  assert.strictEqual(typed.hide('[correcthorse] [corr]'), '[…] [corr]');
  typed.next(K);
  for (const c of 'abz') typed.add(K, c);
  assert.strictEqual(typed.hide('[correcthorse] [abz] [ab]'), '[…] […] [ab]', 'the grown entry is replaced, the one before it stays');
  typed.erase(K);
  typed.add(K, 'y');
  assert.strictEqual(typed.hide('[aby] [abz]'), '[…] […]');
});

test('fragments of typing by hand only grow the run, a paste is a text of its own', () => {
  const typed = createTyped();
  const hand = (text) => typed.add(K, text, { fragment: true });
  hand('s');
  hand('ecr');
  hand('et-word');
  assert.strictEqual(typed.hide('[secret-word] [ecr] [et-word]'), '[…] [ecr] [et-word]', 'the parts that happened to be sent are no texts');
  typed.next(K);
  hand('ab');
  typed.add(K, 'pasted-one');
  assert.strictEqual(typed.hide('[secret-word] [pasted-one] [abpasted-one]'), '[…] […] […]');
});

test('a text is split at line ends, control characters and special keys; Backspace takes a character away', () => {
  const typed = createTyped();
  typed.add(K, 'user-one\tpass-two\ue007code-three\u0085four-four\nfive-five');
  typed.add(K, ['six-', '\ue008', 'Six', '\ue008'].join(''));
  assert.strictEqual(typed.hide('[user-one] [pass-two] [code-three] [four-four] [five-five] [six-Six]'), '[…] […] […] […] […] […]');
  typed.next(K);
  for (const key of ['k', 'e', 'y', 'x', '\ue003', '1', '\b', '2', '3']) typed.add(K, key);
  assert.strictEqual(typed.hide('[key23]'), '[…]');
  typed.add(K, '\ue007');
  for (const key of ['n', 'e', 'w', '!']) typed.add(K, key);
  assert.strictEqual(typed.hide('[new!] [key23new!]'), '[…] [key23new!]');
});

test('a run longer than 500 characters keeps its beginning, Delete takes first what is not kept', () => {
  const typed = createTyped();
  const start = `BEGIN-${'q'.repeat(494)}`;
  typed.add(K, start, { fragment: true });
  typed.add(K, 'tail', { fragment: true });
  typed.next(K);
  assert.strictEqual(typed.hide(`<${start}>`), '<…>');
  typed.add(K, `${start.toLowerCase().replace('begin', 'again')}xy`, { fragment: true });
  for (let i = 0; i < 2; i += 1) typed.erase(K);
  assert.strictEqual(typed.hide(`<${start.replace('BEGIN', 'again')}>`), '<…>');
  // The two keys took away what was never kept: the next one does not stand inside the kept beginning.
  typed.add(K, 'z');
  const inside = `<${start.replace('BEGIN', 'again').slice(0, 498)}z>`;
  assert.strictEqual(typed.hide(inside), inside);
});

test('what two phones are typing right now is kept apart', () => {
  const typed = createTyped();
  for (const [x, y] of [['w', 'q'], ['x', 'r'], ['z', 's']]) {
    typed.add(K, x);
    typed.add('ios UDID', y);
  }
  assert.strictEqual(typed.hide('[wxz] [qrs]'), '[…] […]');
  typed.next(K);
  typed.add('ios UDID', 't');
  assert.strictEqual(typed.hide('[qrst] [wxz]'), '[…] […]');
});

test('keys far apart are two texts', () => {
  let time = 0;
  const typed = createTyped({ now: () => time });
  for (const c of 'john') typed.add(K, c);
  time += 61000;
  for (const c of 'pw77') typed.add(K, c);
  assert.strictEqual(typed.hide('[john] [pw77] [johnpw77]'), '[…] […] [johnpw77]');
});

test('lines of a text and a long text are kept in parts', () => {
  const long = `${'ab'.repeat(400)}THE-END`;
  const typed = make('first line\nsecond line', long);
  assert.strictEqual(typed.hide('got second line'), 'got …');
  assert.strictEqual(typed.hide(`cut ${long.slice(-500)}`), 'cut …');
  assert.strictEqual(typed.hide(`cut ${long.slice(0, 500)}`), 'cut …');
});

test('one register for all phones: what was typed anywhere is hidden everywhere', () => {
  const typed = createTyped();
  typed.add(K, 'droidsecret');
  typed.add('ios UDID', 'applesecret');
  typed.add(null, 'nobodyssecret');
  assert.strictEqual(typed.hide('droidsecret applesecret nobodyssecret'), '… … …');
});

test('the register has a cap: the oldest are forgotten', () => {
  const typed = createTyped({ cap: 2 });
  for (const text of ['first-one', 'second-one', 'third-one']) { typed.add(K, text); typed.next(K); }
  assert.strictEqual(typed.hide('[first-one] [second-one] [third-one]'), '[first-one] […] […]');
});

test('whole texts typed one after another are each hidden', () => {
  const typed = createTyped();
  typed.add(K, 'firstword');
  typed.add(K, 'second99');
  assert.strictEqual(typed.hide('[firstword] [second99]'), '[…] […]');
});

test('one key and then a fragment, as the page sends it: what the field holds is hidden', () => {
  const typed = createTyped();
  typed.add(K, 'p');
  typed.add(K, 'assword', { fragment: true });
  typed.add(K, '1', { fragment: true });
  typed.add(K, 'unrelated text');
  assert.strictEqual(typed.hide('[password1] [assword]'), '[…] [assword]');
  // What the field showed before the last key: a start of it, hidden when it is all of a value.
  assert.strictEqual(typed.hide('password'), '…');
});

test('a short text typed key by key stays hidden after a whole text follows it', () => {
  const typed = createTyped();
  for (const c of 'xyz') typed.add(K, c);
  typed.add(K, 'something else');
  assert.strictEqual(typed.hide('pin xyz.'), 'pin ….');
});

test('characters outside the BMP: counted as one, and never cut in two', () => {
  const typed = make('😀😀', 'ab𝒳cd', 'zz𝒳𝒳');
  assert.strictEqual(typed.hide('a 😀😀 b x😀😀y'), 'a … b …'.replace('b …', 'b x…y'));
  assert.strictEqual(typed.hide('𝒳😀😀'), '𝒳…', 'a letter outside the BMP is a letter');
  assert.strictEqual(typed.hide('ab𝒳c'), '…');
  assert.strictEqual(typed.hide('ab𝒳c, ab𝒳, ab\ud835'), 'ab𝒳c, ab𝒳, ab\ud835');
  assert.strictEqual(typed.hide('[ab𝒳cd]').isWellFormed(), true);
  const long = make(`${'x'.repeat(499)}𝒳${'y'.repeat(600)}`);
  const out = long.hide(`<${'x'.repeat(499)}𝒳${'y'.repeat(600)}>`);
  assert.deepStrictEqual([out, out.isWellFormed()], ['<…>', true]);
});

test('the parts of a long text are whole in every form', () => {
  const long = `${'x'.repeat(499)}𝒳${'y'.repeat(600)}`;
  assert.strictEqual(make(long).hide(`q=${encodeURIComponent(long)}&`), 'q=…&');
});

test('a longer short text that does not fit leaves the shorter one', () => {
  assert.strictEqual(make('a&', 'a&b').hide('v a&amp;bz'), 'v …bz');
});

test('one text adds at most 200 entries, lines first: it cannot push out the rest', () => {
  const typed = createTyped({ cap: 300 });
  typed.add(K, 'keepme-one');
  typed.add(K, Array.from({ length: 1000 }, (_, i) => `row${i}-data`).join('\n'));
  assert.strictEqual(typed.hide('[keepme-one] [row0-data] [row199-data] [row200-data]'),
    '[…] […] […] [row200-data]');
  typed.add(K, 'p'.repeat(200000));
  assert.strictEqual(typed.hide('[keepme-one]'), '[…]');
});

test('equal forms of different texts: forgetting one leaves the other', () => {
  const typed = createTyped({ cap: 2 });
  const add = (text) => { typed.add(K, text); typed.next(K); };
  add('a&b-long');
  add('a%26b-long'); // the URL form of the first
  add('other-text');
  assert.strictEqual(typed.hide('[a%26b-long] [a&b-long]'), '[…] [a&b-long]');
  add('one-more-text');
  assert.strictEqual(typed.hide('[a%26b-long]'), '[a%26b-long]');
});

// The same rules, written the slow way: every form of every text at every place of the line.
function slow(texts, line, isLine) {
  const json = (s) => JSON.stringify(s).slice(1, -1);
  const xml = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
  const writers = [(s) => s, json, (s) => json(s).replace(/'/g, '\\u0027'), (s) => s.replace(/[&<>"']/g, (c) => xml[c]),
    encodeURIComponent, (s) => encodeURIComponent(s).replace(/%20/g, '+'), (s) => new URLSearchParams({ a: s }).toString().slice(2)];
  const low = line.toLowerCase();
  const points = Array.from(low);
  const places = new Map([[0, 0]]); // unit -> character, for the places between two characters
  for (let i = 0, at = 0; i < points.length; i += 1) places.set((at += points[i].length), i + 1);
  const letter = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  const boundary = (at) => places.has(at) && !(letter(points[places.get(at) - 1]) && letter(points[places.get(at)]));
  const all = [];
  for (const text of texts) {
    const size = Array.from(text).length;
    if (size < 2) continue;
    for (const write of writers) {
      const min = size < 4 ? Infinity : write(Array.from(text).slice(0, 3).join('')).length + 1;
      all.push({ form: write(text).toLowerCase(), size, min });
    }
  }
  const trimmed = low.trim().replace(/(…|\.\.\.)$/, '');
  if (!isLine && all.some(({ form, min }) => trimmed.length >= min && form.length > trimmed.length && form.startsWith(trimmed))) {
    return { out: '…', whole: 0, start: 1 };
  }
  const found = { whole: 0, start: 0 };
  const hidden = new Array(low.length).fill(0); // the number of the span that covers the unit
  let span = 0;
  let to = 0;
  for (let at = 0; at < low.length; at += 1) {
    let end = 0;
    for (const { form, size } of all) {
      if (low.startsWith(form, at) && at + form.length > end && (!isLine || size > 2)
        && (size >= 6 || (boundary(at) && boundary(at + form.length)))) end = at + form.length;
    }
    if (!end) continue;
    found.whole += 1;
    if (at >= to) span += 1;
    to = Math.max(to, end);
    hidden.fill(span, at, end);
  }
  let out = '';
  for (let i = 0; i < line.length; i += 1) {
    if (!hidden[i]) out += line[i];
    else if (hidden[i] !== hidden[i - 1]) out += '…';
  }
  return { out, ...found };
}

function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('random texts and lines: the same as the slow way', () => {
  const rnd = mulberry32(7);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const SIGNS = ['a', 'a', 'a', 'b', 'b', 'c', 'C', ' ', '&', '"', "'", '\\', '%', '2', '6', ';', '<', '.', '-', 'é', '𝒳', '😀'];
  const word = (max) => Array.from({ length: 1 + Math.floor(rnd() * max) }, () => pick(SIGNS)).join('');
  const writers = [(s) => s, (s) => JSON.stringify(s).slice(1, -1), encodeURIComponent, (s) => new URLSearchParams({ a: s }).toString().slice(2),
    (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;'), (s) => s.toUpperCase()];
  const seen = { whole: 0, start: 0, miss: 0 };
  for (let round = 0; round < 300; round += 1) {
    const typed = createTyped();
    const stem = word(6);
    const texts = [];
    for (let i = 0; i < 1 + Math.floor(rnd() * 12); i += 1) {
      // Many start alike; some have several lines.
      const text = `${rnd() < 0.5 ? stem : ''}${word(9)}${rnd() < 0.1 ? `\n${word(8)}` : ''}`;
      typed.add(K, text);
      typed.next(K);
      if (Array.from(text).length > 1) {
        for (const line of text.split('\n')) texts.push(line.trim(), clean(line, line.length));
      }
    }
    for (let i = 0; i < 20; i += 1) {
      let line = '';
      for (let n = 0; n < 1 + Math.floor(rnd() * 5); n += 1) {
        const written = pick(writers)(pick(texts) || 'zz');
        line += pick([written, written, written.slice(0, Math.floor(rnd() * written.length)), word(5), ' ', '=']);
      }
      line = line.replace(/\n/g, ' ').toWellFormed();
      const isLine = rnd() < 0.5;
      const want = slow(texts, line, isLine);
      assert.strictEqual(isLine ? typed.hideLine(line) : typed.hide(line), want.out, JSON.stringify({ round, texts, line, isLine }));
      seen.whole += want.whole;
      seen.start += want.start;
      if (!want.whole && !want.start) seen.miss += 1;
    }
  }
  for (const [what, times] of Object.entries(seen)) assert.ok(times > 50, `${what}: ${times}`);
});

test('speed: 1000 lines with 5000 addresses that start alike', () => {
  const typed = createTyped();
  // Each a text of its own, up to the cap: what a line costs must not grow with them.
  for (let i = 0; i < 5000; i += 1) { typed.add(K, `test.user${i}@example.com`); typed.next(K); }
  const lines = Array.from({ length: 1000 }, (_, i) => `12-22 10:00:00.000 D/Shop(  42): test.user test.user${i * 7}@example.com tried to sign in, request ${i} of the test run`
    .padEnd(150, ' test.').slice(0, 150));
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const from = performance.now();
    for (const line of lines) typed.hideLine(line);
    best = Math.min(best, performance.now() - from);
  }
  assert.match(typed.hideLine(lines[1]), /D\/Shop\(  42\): test.user … tried/);
  // The goal is 30 ms for 1000 addresses; the margin is for a loaded machine.
  assert.ok(best < 80, `${best.toFixed(0)} ms`);
});

test('deleting a text does not hide the words that it starts with', () => {
  const typed = createTyped();
  typed.add(K, 'https://shop.example');
  for (let i = 0; i < 20; i += 1) typed.erase(K);
  typed.next(K);
  typed.add(K, 'error-code', { fragment: true });
  for (let i = 0; i < 10; i += 1) typed.erase(K);
  typed.next(K);
  for (const line of ['error: 5 of them', 'open https now']) assert.strictEqual(typed.hide(line), line);
  assert.strictEqual(typed.hide('[https://shop.example] [error-code]'), '[…] […]', 'what stood there is still hidden');
  // Shortened and gone on: both are hidden.
  typed.add(K, 'passwrd', { fragment: true });
  for (let i = 0; i < 2; i += 1) typed.erase(K);
  typed.add(K, 'ord99', { fragment: true });
  // Deleted again: what it had become stays hidden too.
  typed.erase(K);
  assert.strictEqual(typed.hide('[passwrd] [password99]'), '[…] […]');
});

test('without starts, only whole texts are hidden, also the short ones', () => {
  const typed = make('correcthorse', '42');
  assert.strictEqual(typed.hide('correct'), '…');
  assert.strictEqual(typed.hide('correct', { starts: false }), 'correct');
  assert.strictEqual(typed.hide('[correcthorse] 42', { starts: false }), '[…] …');
});
