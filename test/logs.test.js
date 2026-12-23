// Whose a log is, what is written into it, and what "Save log" takes.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createPhoneLogs, createAppErrors, appLines, pidOfLine, HEADS } = require('../lib/phone-logs');
const { IOS_HEAD } = require('../lib/util');
const { createSaver, createDownloads, writeLog } = require('../lib/downloads');
const { createFeed } = require('../lib/feed');
const { createRedactor, createIphoneRedactor } = require('../lib/redact');
const { createLogWriter } = require('../lib/log-writer');

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const until = async (check) => { for (let i = 0; i < 1000; i += 1) { if (check()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail('waited too long'); };
const tag = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
const mark = (key, text = 'Log of a phone') => `[Phone Lab] 2026-12-22T10:00:00.000Z ${text} #${tag(key)}`;
const line = (pid, text) => `12-22 10:00:00.000 I/App(  ${pid}): ${text}`;

function reader(t, options = {}) {
  const dir = temp(t);
  const spawned = [];
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1, exitCode: null, signalCode: null });
    child.kill = () => { setImmediate(() => child.emit('exit')); };
    spawned.push(child);
    return child;
  };
  const seen = [];
  const full = path.join(dir, 'full.log');
  const panel = path.join(dir, 'panel.log');
  const logs = createPhoneLogs({ spawn, full, panel, fresh: () => {}, onLine: (l) => seen.push(l), wants: (l) => /password=/.test(l), ...options });
  t.after(() => logs.close());
  const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  return { logs, spawned, seen, full: () => read(full), panel: () => read(panel) };
}

test('what the app writes is written as it is, typed text and all, on both phones', async (t) => {
  const app = [line(5, 'password=hunter2 sent'), 'Dec 22 10:00:00.000000 Shop(Lib)[5] <Error>: password=hunter2  "hunter2"\t', '    at hunter2'];
  const driver = '12-22 10:00:00.000 I/appium  (  9): '.concat("Cannot set the element to 'hunter2'. Did you interact with the correct element?");
  for (const redactor of [undefined, createRedactor]) {
    const r = reader(t, { ...(redactor && { redactor }) });
    r.logs.start({ key: 'A', command: 'x', args: [], title: 'Log' });
    r.spawned[0].stdout.emit('data', Buffer.from(`${app.join('\n')}\n${driver}\n`));
    r.spawned[0].stderr.emit('data', Buffer.from('error: password=hunter2\n'));
    await until(() => r.full().includes('error:') && r.panel().includes('error:') && r.full().includes('Did you'));
    const written = r.full();
    assert.ok(written.includes(`\n${app.join('\n')}\n`), written);
    for (const one of [app[0], app[1], 'error: password=hunter2']) assert.ok(r.panel().includes(`${one}\n`), one);
    // Only the driver of Android has a redactor: its own line about typing loses the text.
    assert.strictEqual(written.includes(`\n${driver}\n`), !redactor);
    assert.ok(r.seen.includes(app[0]));
  }
});

test('the full log repeats its mark, so a reading from the middle soon knows the phone', async (t) => {
  const r = reader(t, { markEvery: 200 });
  r.logs.start({ key: 'A', command: 'x', args: [], title: 'Log' });
  for (let i = 0; i < 4; i += 1) r.spawned[0].stdout.emit('data', Buffer.from(`${line(5, `${i} ${'y'.repeat(120)}`)}\n`));
  await until(() => r.full().includes(' 3 yy'));
  assert.strictEqual(r.full().split('\n').filter((l) => l.endsWith(`The log goes on. #${tag('A')}`)).length, 2);
});

test('stderr of a replaced reader is dropped like its stdout, and a new reader starts no message', async (t) => {
  const r = reader(t, { wants: (l) => l.includes('wanted') });
  r.logs.start({ key: 'A', command: 'x', args: [], title: 'Log A' });
  r.spawned[0].stdout.emit('data', Buffer.from(`${line(5, 'wanted')}\n`));
  r.logs.start({ key: 'B', command: 'x', args: [], title: 'Log B' });
  r.spawned[0].stderr.emit('data', Buffer.from('late from A\n'));
  r.spawned[1].stdout.emit('data', Buffer.from('    goes on from nothing\nmarker\n'));
  await until(() => r.full().includes('marker'));
  assert.ok(!(r.full() + r.panel()).includes('late from A'));
  assert.ok(!r.panel().includes('goes on from nothing'));
});

test('a line is of a phone only if a mark proves it; what is left out is counted', () => {
  const filter = appLines('android', new Set([5]), 'A');
  assert.strictEqual(filter(line(5, 'before any mark')), false);
  assert.strictEqual(filter(line(5, 'another')), false);
  assert.strictEqual(filter.left(), 2);
  filter(mark('B'));
  assert.strictEqual(filter(line(5, 'of B')), false);
  assert.strictEqual(filter.left(), 2, 'known to be of another phone');
  filter(mark('A'));
  assert.strictEqual(filter(line(5, 'of A')), true);
  const all = appLines('android', null, 'A');
  assert.deepStrictEqual([line(9, 'x'), mark('A'), line(9, 'y'), 'tail', mark('B'), line(9, 'z')].map(all), [false, false, true, true, false, false]);
  const from = appLines('android', new Set([5]), 'A');
  from.restore(filter.state());
  assert.strictEqual(from(line(5, 'on')), true);
});

test('errors forget a message and a process name of the phone that went', () => {
  const got = [];
  let time = 0;
  const errors = createAppErrors({ emit: (p, e) => got.push(e.message), now: () => (time += 10000) });
  const app = { id: 'com.x', name: 'x', pid: 7 };
  errors('android', '12-22 10:00:00.000 E/AndroidRuntime(  7): boom', app);
  errors.forget('android');
  errors('android', ' E/AndroidRuntime(  7): a line that goes on', app);
  assert.deepStrictEqual(got, ['boom']);
});

function saving(t, over = {}) {
  const dir = temp(t);
  const file = path.join(dir, 'full.log');
  fs.writeFileSync(file, [line(5, 'unknown'), mark('A'), line(5, 'mine'), line(6, 'other app'), ''].join('\n'));
  const now = { phone: 'A', pids: new Set([5]), name: 'Phone A', errors: [{ at: Date.now(), kind: 'appError', count: 1, text: { message: 'first error' } }] };
  const saver = createSaver({
    downloads: createDownloads({ root: path.join(dir, 'Downloads') }),
    feed: { errors: () => ({ list: now.errors, since: null }), get: () => null },
    sources: () => ({
      'phone-app.log': { from: [file], filter: appLines('android', new Set(now.pids), now.phone) },
      'phone-full.log': { from: [file], filter: appLines('android', null, now.phone) },
    }),
    info: () => [['Phone', now.name]],
    screenshot: async () => null,
    ...over,
  });
  return { saver, now };
}

test('save takes phone, apps, errors, info and picture when it is asked for, and says what it left out', async (t) => {
  let asked = 0;
  const holder = {};
  const { saver, now } = saving(t, { screenshot: async () => { asked += 1; return Buffer.from(holder.now.phone); } });
  holder.now = now;
  const first = saver.save('android');
  const second = saver.save('android');
  await until(() => asked === 2); // the second does not wait in the queue for its picture
  now.phone = 'B';
  now.name = 'Phone B';
  now.pids.clear();
  now.errors.push({ at: Date.now(), kind: 'appError', count: 1, text: { message: 'error of B' } });
  await first;
  const dir = await second;
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  assert.strictEqual(read('phone-app.log'), `${line(5, 'mine')}\n`);
  assert.strictEqual(read('phone-full.log'), `${line(5, 'mine')}\n${line(6, 'other app')}\n`);
  assert.strictEqual(read('screenshot.png'), 'A');
  assert.match(read('summary.md'), /Phone: Phone A/);
  assert.ok(read('summary.md').includes('first error') && !read('summary.md').includes('error of B'));
  assert.match(read('summary.md'), /1 lines of the phone log were left out/);
});

test('save gives the check to the picture, and says why there is none', async (t) => {
  const check = () => { throw new Error('nobody waits'); };
  const { saver } = saving(t, { screenshot: async (p, stillWanted) => stillWanted() });
  const dir = await saver.save('android', null, { check });
  assert.match(fs.readFileSync(path.join(dir, 'summary.md'), 'utf8'), /No screenshot: nobody waits\./);
});

test('a start mark is on a line of its own, also after a torn last line', async (t) => {
  const file = path.join(temp(t), 'full.log');
  for (const [before, after] of [['torn li', 'torn li\nmark\n'], ['whole\n', 'whole\nmark\n'], ['', 'mark\n']]) {
    fs.writeFileSync(file, before);
    const writer = createLogWriter(file);
    writer.write('mark\n');
    await writer.close();
    assert.strictEqual(fs.readFileSync(file, 'utf8'), after);
  }
});

test('save with no phone known since the start keeps the phone logs and says they may be of several', async (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'full.log');
  fs.writeFileSync(file, [line(5, 'before'), mark('A'), line(5, 'of A'), mark('B'), line(5, 'of B'), ''].join('\n'));
  let phone;
  const saver = createSaver({ downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed: { errors: () => ({ list: [], since: null }) },
    sources: () => ({ 'appium.log': [file], 'phone-full.log': { from: [file], filter: appLines('android', null, phone) } }),
    info: () => [], screenshot: async () => null });
  const read = async (name) => fs.readFileSync(path.join(await saver.save('android'), name), 'utf8');
  assert.match(await read('phone-full.log'), /before[\s\S]*of A[\s\S]*of B/);
  const summary = await read('summary.md');
  assert.match(summary, /may be of several phones/);
  assert.match(summary, /appium\.log.*Typed text that realtap knows of is hidden/);
  phone = 'A';
  assert.doesNotMatch(await read('summary.md'), /several phones/);
});

test('iPhone: the test service of the phone names what it types, and that is cut; lines of the apps stay', () => {
  const head = (who, text) => `Dec 23 09:40:11.691249 ${who}[2145] <Notice>: ${text}`;
  const app = [head('Shop(UIKit)', "field text = 'hunter2'"), "\tType string 'hunter2'", head('Shop', "Typing 'hunter2'")];
  const lines = [head('testmanagerd', 'Synthesizing event with implicit confirmation interval 5: '), "<XCSynthesizedEventRecord 'Type 'hunter2' display 0'>",
    'Path 1:', "\tType string 'hunter2'", head('testmanagerd', "Typing 'hunter2"), 'hunter2 second line', "hunter2'", ...app,
    head('testmanagerd(XCTest)', "Waiting up to 55.0s for completion of Synthesize type text event for 'hunter2'."), head('testmanagerd', 'Typing complete, replying to client.')];
  const expected = [lines[0], "<XCSynthesizedEventRecord 'Type '…", '…', '…', head('testmanagerd', "Typing '…"), '…', '…', ...app,
    head('testmanagerd(XCTest)', "Waiting up to 55.0s for completion of Synthesize type text event for '…"), lines.at(-1)];
  assert.deepStrictEqual(createIphoneRedactor()(lines), expected);
  // With the name of the phone, and with a text that holds an odd end of a line.
  const named = "Dec 23 09:40:11 My iPhone testmanagerd(XCTest)[21] <Notice>: Typing '";
  assert.deepStrictEqual(createIphoneRedactor()([`${named}hunter2'`, `${named}a\rhunter2'`, `${named}a\u2028hunter2'`]), Array(3).fill(`${named}…`));
  const other = "Dec 23 09:40:11 My iPhone Shop[21] <Notice>: testmanagerd[9] Typing 'x'";
  assert.deepStrictEqual(createIphoneRedactor()([other]), [other]);
  // Also when they come one by one.
  const redact = createIphoneRedactor();
  assert.deepStrictEqual(lines.flatMap((line) => redact([line])), expected);
});

// Small seeded random numbers: a run that fails can be run again.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

test('readers in random orders: a line of a replaced reader is never written, and never passed on', async (t) => {
  const happened = {};
  const count = (what) => { happened[what] = (happened[what] || 0) + 1; };
  for (let seed = 1; seed <= 60; seed += 1) {
    const random = mulberry32(seed);
    const pick = (n) => Math.floor(random() * n);
    const passed = [];
    const r = reader(t, { retry: 1, retryMax: 1, wants: () => true, onLine: (l, key) => passed.push([l, key]) });
    const keys = []; // of each reader
    const allowed = []; // [line, key] that must be written and passed on
    const late = [];
    const pending = []; // of each reader and stream: a line that has no end yet
    const newest = () => r.spawned.length - 1;
    let made = 0;
    let started = null; // the key of the target
    const start = (key) => {
      const before = r.spawned.length;
      r.logs.start({ key, command: 'x', args: [], title: `Log ${key}` });
      started = key;
      if (r.spawned.length > before) keys.push(key);
    };
    const say = (i, name, whole) => {
      const stream = r.spawned[i][name];
      const id = `${i} ${name}`;
      made += 1;
      const text = `s${seed} r${i} n${made};`;
      const begun = pending[id] || '';
      pending[id] = whole ? '' : begun + text;
      stream.emit('data', Buffer.from(whole ? `${text}\n` : text));
      if (!whole) return;
      const full = begun + text;
      if (i === newest()) allowed.push([full, keys[i], name]);
      else late.push(full);
    };
    // The end of a stream gives what has no line end.
    const close = (i) => {
      for (const name of ['stdout', 'stderr']) {
        const text = pending[`${i} ${name}`];
        if (!text) continue;
        pending[`${i} ${name}`] = '';
        if (i === newest()) { allowed.push([text, keys[i], name]); count('tail'); } else { late.push(text); count('late tail'); }
      }
      r.spawned[i].closed = true;
      r.spawned[i].emit('close');
    };
    start('A');
    for (let step = 0; step < 40; step += 1) {
      const roll = pick(10);
      if (roll === 0) { const key = pick(2) ? 'A' : 'B'; count(`start ${key}`); start(key); } else if (roll === 1) {
        count('stop');
        r.logs.stop();
        started = null;
      } else if (roll === 2) {
        const i = pick(r.spawned.length);
        if (r.spawned[i].closed) continue;
        count(i === newest() ? 'close newest' : 'close old');
        close(i);
      } else if (roll === 3) {
        // The reader ends by itself and is tried again.
        const i = newest();
        if (!started || r.spawned[i].closed) continue;
        const before = r.spawned.length;
        close(i);
        await until(() => r.spawned.length > before);
        keys.push(started);
        count('retry');
      } else {
        const i = roll < 7 ? newest() : pick(r.spawned.length);
        if (r.spawned[i].closed) continue;
        const name = pick(2) ? 'stdout' : 'stderr';
        const whole = pick(3) > 0;
        if (whole) count(`${i === newest() ? (started ? 'new' : 'stopped') : 'late'} ${name}`);
        say(i, name, whole);
      }
      // After each step.
      const seen = passed.map(([l]) => l);
      for (const line of late) assert.ok(!seen.includes(line), `seed ${seed}: passed on ${line}`);
      assert.deepStrictEqual(passed, allowed.filter((one) => one[2] === 'stdout').map(([l, key]) => [l, key]), `seed ${seed}`);
    }
    await r.logs.close();
    const written = r.full().split('\n');
    const shown = r.panel().split('\n');
    for (const line of late) assert.ok(!written.includes(line) && !shown.includes(line), `seed ${seed}: wrote ${line}`);
    for (const [line] of allowed) assert.ok(written.includes(line), `seed ${seed}: lost ${line}`);
  }
  for (const what of ['start A', 'start B', 'stop', 'close newest', 'close old', 'retry', 'late stdout', 'late stderr',
    'new stdout', 'new stderr', 'stopped stdout', 'stopped stderr', 'tail', 'late tail']) assert.ok(happened[what] > 5, `${what}: ${happened[what]}`);
});

test('readers: only the newest notes that it stopped; a replaced one that is missing stops nothing', async (t) => {
  let missing = 0;
  const r = reader(t, { onMissing: () => { missing += 1; } });
  const stopped = () => r.panel().split('Log stopped.').length - 1;
  r.logs.start({ key: 'A', command: 'x', args: [], title: 'Log A' });
  r.logs.stop();
  r.logs.start({ key: 'A', command: 'x', args: [], title: 'Log A' });
  r.spawned[0].emit('error', Object.assign(new Error('no'), { code: 'ENOENT' }));
  r.spawned[0].emit('close');
  assert.deepStrictEqual([missing, r.logs.on], [0, true]);
  r.logs.stop();
  r.spawned[1].emit('close');
  await until(() => stopped() === 1);
  await r.logs.close();
  assert.strictEqual(stopped(), 1);
});

// One phone at a time, as server.js tells the feed.
function phones(t, options = {}) {
  const dir = temp(t);
  const now = { ios: undefined, android: undefined, at: Date.now() };
  const feed = createFeed({ file: path.join(dir, 'actions.log'), now: () => (now.at += 1), phoneOf: (p) => now[p], ...options });
  t.after(() => feed.close());
  const names = (p, id) => feed.errors(p, id).list.map((e) => e.text.message || e.text.target);
  return { dir, now, feed, names };
}
const crash = (feed, message, id) => feed.add('android', 'appError', { app: 'Shop', message }, { id });

test('feed: every event carries its phone, of its source or else of now', (t) => {
  const { now, feed } = phones(t);
  const rows = [
    // phone of now, id of the source, phone of the event
    [undefined, undefined, null],
    [undefined, 'A', tag('A')],
    ['A', undefined, tag('A')],
    ['B', 'A', tag('A')],
    ['A', 'B', tag('B')],
  ];
  for (const [of, id, expected] of rows) {
    now.android = of;
    assert.strictEqual(feed.add('android', 'tapped', { x: 1 }, { id }).phone, expected, `${of} ${id}`);
  }
});

test('feed: A, then B, then A again: each has its own errors, and a late one of A is not among those of B', (t) => {
  const { now, feed, names } = phones(t);
  crash(feed, 'before any phone');
  now.android = 'A';
  crash(feed, 'of A');
  assert.deepStrictEqual(names('android'), ['before any phone', 'of A']);
  now.android = 'B';
  crash(feed, 'of B');
  crash(feed, 'late of A', 'A');
  assert.deepStrictEqual(names('android'), ['before any phone', 'of B']);
  assert.deepStrictEqual(names('android', 'A'), ['before any phone', 'of A', 'late of A'], 'asked for by its phone');
  now.android = 'A';
  assert.deepStrictEqual(names('android'), ['before any phone', 'of A', 'late of A']);
  now.android = undefined;
  assert.strictEqual(names('android').length, 4, 'no phone known: all of them');
});

test('feed: repeats merge only for one phone', (t) => {
  const rows = [
    ['looked', {}],
    ['waited', {}],
    ['typed', { n: 1, keys: true }],
    ['appError', { app: 'Shop', message: 'boom 1' }],
    ['failed', { command: 'click', message: 'no' }],
    ['notFound', { target: 'Pay' }],
  ];
  for (const [kind, fields] of rows) {
    const { feed } = phones(t);
    const add = (id) => feed.add('android', kind, fields, { id });
    const first = add('A');
    const other = add('B');
    assert.notStrictEqual(other.id, first.id, kind);
    const count = (id) => feed.errors('android', id).list.map((e) => e.count);
    if (['appError', 'failed', 'notFound'].includes(kind)) assert.deepStrictEqual([count('A'), count('B')], [[1], [1]], kind);
    add('B');
    if (['looked', 'waited', 'appError'].includes(kind)) assert.strictEqual(other.count, 2, kind);
    if (kind === 'typed') assert.strictEqual(other.text.n, 2);
    if (['failed', 'notFound'].includes(kind)) assert.deepStrictEqual([count('A'), count('B')], [[1], [2]], kind);
  }
});

test('feed: what one phone drops does not make the list of another incomplete', (t) => {
  const { now, feed, names } = phones(t, { keepErrors: 1 });
  now.android = 'A';
  crash(feed, 'one');
  now.android = 'B';
  crash(feed, 'other');
  const start = feed.errors('android').since; // of the server: today
  crash(feed, 'another');
  assert.deepStrictEqual(names('android'), ['another']);
  assert.ok(feed.errors('android').since > start);
  assert.deepStrictEqual([names('android', 'A'), feed.errors('android', 'A').since], [['one'], start]);
});

test('Save: only around an event of the platform and the phone of now, and the event is in the summary', async (t) => {
  const rows = [
    // platform of the event, its phone, phone of now, asked for, saved
    ['android', 'A', 'A', 'android', true],
    ['android', 'A', 'B', 'android', false],
    ['android', 'A', undefined, 'android', true],
    ['android', undefined, undefined, 'android', true],
    ['ios', 'A', 'A', 'android', false],
    ['android', 'A', 'A', 'ios', false],
  ];
  for (const [p, of, later, asked, saved] of rows) {
    const { dir, now, feed } = phones(t);
    const saver = createSaver({ downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed, sources: () => ({}), info: () => [], screenshot: async () => null });
    now[p] = of;
    const event = feed.add(p, 'appError', { app: 'Shop', message: 'the crash' });
    now[p] = later;
    if (asked !== p) now[asked] = 'A';
    const row = `${p} ${of} ${later} ${asked}`;
    if (!saved) {
      await assert.rejects(saver.save(asked, event.id), { reason: 'other-phone', message: /another phone/ }, row);
      assert.ok(!fs.existsSync(path.join(dir, 'Downloads')), row);
      continue;
    }
    const summary = fs.readFileSync(path.join(await saver.save(asked, event.id), 'summary.md'), 'utf8');
    assert.strictEqual(summary.split('the crash').length, 2, row);
  }
  // An event that the errors do not hold: of another kind, or pushed out of them.
  const { dir, feed } = phones(t, { keepErrors: 1 });
  const saver = createSaver({ downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed, sources: () => ({}), info: () => [], screenshot: async () => null });
  const tapped = feed.add('android', 'tapped', { target: 'the button' });
  const pushed = crash(feed, 'pushed out');
  crash(feed, 'stays');
  assert.ok(!feed.errors('android').list.includes(pushed));
  for (const [event, text] of [[tapped, 'tapped: the button'], [pushed, 'appError: pushed out']]) {
    assert.ok(fs.readFileSync(path.join(await saver.save('android', event.id), 'summary.md'), 'utf8').includes(text), text);
  }
});

test('the head of a line of the iPhone log is the whole head', () => {
  const rows = [
    // line, pid if it is a head
    ['Dec 22 12:12:14.091567 Shop(UIKit)[5] <Error>: x', 5],
    ['Dec 22 12:12:14 Shop[5] <Notice>: x', 5],
    ['Dec  2 12:12:14.1 My iPhone testmanagerd(XCTest)[21] <Notice>: x', 21],
    ['Dec 22 12:12:14 kernel[0] <>: x', null],
    ['Dec 22 12:12:14 Shop[5] <User Notice>: x', 5],
    ['Dec 22 12:12:14 call Bob', null],
    ['Dec 22 12:12:14 list[5] of things', null],
    ['Dec 22 12:12:14 <Error>: x', null],
    ['Shop[5] <Error>: x', null],
    ['12-22 12:12:14.000 x', null],
    ['2026-12-22 12:12:14.000 x', null],
  ];
  for (const [line, pid] of rows) {
    assert.strictEqual(HEADS.ios.test(line), pid !== null, line);
    assert.strictEqual(pidOfLine('ios', line), pid, line);
  }
});

const DATED = ['Dec 22 10:00:00 call Bob', 'Dec 22 10:00:00.000000 Shop again', '12-22 10:00:00.000 x', '2026-12-22 10:00:00.000 x'];
const ios = (who, text, time = '10:00:00') => `Dec 22 ${time}.000000 ${who}[5] <Error>: ${text}`;

test('iPhone: a line of a message that begins with a date is still of the message', async (t) => {
  // The redactor of typed text goes on cutting.
  const typing = [ios('testmanagerd', "Typing 'one"), ...DATED, "hunter2'"];
  assert.deepStrictEqual(createIphoneRedactor()(typing), [ios('testmanagerd', "Typing '…"), ...DATED.map(() => '…'), '…']);
  // The chosen lines of one app keep the whole message.
  const filter = appLines('ios', new Set([5]));
  assert.deepStrictEqual([ios('Shop', 'start'), ...DATED].map(filter), Array(1 + DATED.length).fill(true));
  // And the panel does.
  const r = reader(t, { head: HEADS.ios, wants: (l) => /wanted/.test(l) });
  r.logs.start({ key: 'A', command: 'x', args: [], title: 'Log' });
  r.spawned[0].stdout.emit('data', Buffer.from(`${[ios('Shop', 'wanted'), ...DATED, ios('Shop', 'other')].join('\n')}\n`));
  await r.logs.close();
  assert.ok(r.panel().endsWith(`${[ios('Shop', 'wanted'), ...DATED].join('\n')}\n`), r.panel());
  // An error of an app is told from the head of its message.
  const got = [];
  const errors = createAppErrors({ emit: (p, text, id) => got.push([text.message, id]), now: () => 10000 });
  const app = { id: 'com.shop', name: 'Shop', pid: 5 };
  errors('ios', ios('Shop', 'start'), app, 'A');
  errors('ios', 'Dec 22 10:00:00 fatal error in the second line', app, 'A');
  assert.deepStrictEqual(got, [['Dec 22 10:00:00 fatal error in the second line', 'A']]);
});

test('Save around an event: only a line with a whole head says its time in a phone log', async (t) => {
  const dir = temp(t);
  const source = path.join(dir, 'full.log');
  const late = DATED.map((l) => l.replace(/10:00:00/, '23:00:00'));
  const lines = [ios('Shop', 'early', '09:00:00'), ios('Shop', 'at', '10:00:00'), ...late, 'goes on', ios('Shop', 'late', '11:00:00')];
  fs.writeFileSync(source, `${lines.join('\n')}\n`);
  const to = path.join(dir, 'cut.log');
  const near = new Date(new Date().getFullYear(), 11, 22, 10, 0, 0).getTime();
  await writeLog(to, [source], near, appLines('ios', null));
  assert.strictEqual(fs.readFileSync(to, 'utf8'), `${lines.slice(1, -1).join('\n')}\n`);
});

test('the reader of a log says whose each line is', async (t) => {
  const got = [];
  const r = reader(t, { onLine: (l, key) => got.push(key) });
  r.logs.start({ key: 'A', command: 'x', args: [], title: 'Log A' });
  r.spawned[0].stdout.emit('data', Buffer.from('one\n'));
  r.logs.start({ key: 'B', command: 'x', args: [], title: 'Log B' });
  r.spawned[1].stdout.emit('data', Buffer.from('two\n'));
  assert.deepStrictEqual(got, ['A', 'B']);
});

test('iPhone: a process name with brackets has a head, and the pid is the one before the level', () => {
  const head = (who, text = 'x') => `Dec 23 09:40:11.691249 ${who} <Error>: ${text}`;
  const rows = [
    [head('Shop [QA](UIKit)[512]'), 'Shop [QA]', 512],
    [head('Shop [1][512]'), 'Shop [1]', 512],
    [head('My iPhone Shop[21]', 'seen [12] <x>: there'), 'My iPhone Shop', 21],
    [head('testmanagerd(XCTest)[7]'), 'testmanagerd', 7],
  ];
  for (const [line, name, pid] of rows) {
    assert.strictEqual(line.match(IOS_HEAD)[1], name, line);
    assert.strictEqual(pidOfLine('ios', line), pid, line);
  }
  // Long lines that are nearly heads are told at once.
  const started = Date.now();
  for (const part of ['(', '[1] <', '[', 'a(', '(x)[', 'word ']) IOS_HEAD.test(`Dec 23 09:40:11 ${part.repeat(200000)}`);
  assert.ok(Date.now() - started < 500, `${Date.now() - started} ms`);
});

test('iPhone: the head that is cut off an app error is the head that lines are read by', () => {
  const got = [];
  const errors = createAppErrors({ emit: (p, e) => got.push(e.message) });
  errors('ios', 'Dec 23 09:40:11.691249 Shop [QA](UIKit)[512] <User Fault>: fatal error: boom <x>: y', { id: 'com.x', name: 'Shop', pid: 512 });
  assert.deepStrictEqual(got, ['fatal error: boom <x>: y']);
});
