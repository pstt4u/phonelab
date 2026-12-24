const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const { logFiles } = require('../lib/log-writer');
const { createLives, ending } = require('../lib/life');
const { createSessions, MARK } = require('../lib/sessions');
const { createInput } = require('../lib/input');
const { orientationOf } = require('../lib/screen');
const { createRedactor } = require('../lib/redact');
const { createFeed } = require('../lib/feed');
const { lineTime, createSaver, createDownloads } = require('../lib/downloads');
const { createAppErrors, createPhoneLogs, appLines } = require('../lib/phone-logs');
const { pickAndroid } = require('../lib/android');
const { createPhoneLink } = require('../lib/phone-link');
const { route } = require('../lib/actions');

const tick = () => new Promise(setImmediate);
const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const connected = () => {
  const lives = createLives();
  lives.see('ios', 'UDID');
  lives.see('android', 'SERIAL');
  return lives;
};

// An Appium that answers at once; it keeps what it was told.
function appium() {
  const f = { sessions: new Map(), calls: [], made: 0, lose: false };
  f.add = (p, capabilities = {}, created = ++f.made) => {
    const id = `s${f.sessions.size}-${++f.made}`;
    f.sessions.set(id, { id, created, capabilities: { platformName: p === 'ios' ? 'iOS' : 'Android', ...capabilities } });
    return id;
  };
  f.request = async (method, url, body) => {
    f.calls.push(`${method} ${url}`);
    if (url === '/appium/sessions') return { code: 200, value: [...f.sessions.values()] };
    if (method === 'DELETE') return { code: f.sessions.delete(url.split('/').pop()) ? 200 : 404, value: null };
    const asked = body.capabilities.alwaysMatch;
    // As Appium does: the prefix is gone from what it keeps.
    const kept = Object.fromEntries(Object.entries(asked).map(([k, v]) => [k.replace('appium:', ''), v]));
    const id = f.add(asked.platformName === 'iOS' ? 'ios' : 'android', kept);
    return f.lose ? null : { code: 200, value: { sessionId: id, capabilities: kept } };
  };
  return f;
}
const make = (f, lives = connected()) => createSessions({ request: f.request, lives,
  capabilities: (p) => ({ platformName: p === 'ios' ? 'iOS' : 'Android', 'appium:udid': lives.current(p).id }) });

test('a creation that was answered too late is still ours, and is removed', async () => {
  const f = appium();
  f.lose = true;
  const s = make(f);
  const theirs = f.add('android');
  await assert.rejects(s.ensure('ios'), /did not start/);
  await s.sync();
  await tick();
  assert.deepStrictEqual([...f.sessions.keys()], [theirs]);
  assert.strictEqual(s.current('ios'), null);
});

test('a session with the mark of an earlier server is ours to remove, never the one of a client', async () => {
  const f = appium();
  const old = f.add('ios', { [MARK]: 'earlier-1' });
  const prefixed = f.add('android', { [`appium:${MARK}`]: 'earlier-2' });
  const theirs = f.add('ios');
  const s = make(f);
  await s.sync();
  await tick();
  assert.deepStrictEqual([...f.sessions.keys()], [theirs]);
  assert.ok(f.calls.includes(`DELETE /session/${old}`) && f.calls.includes(`DELETE /session/${prefixed}`));
});

test('a session that names another device is not this phone\'s; one that names none is', async () => {
  const f = appium();
  const sim = f.add('ios', { udid: 'SIM' });
  const emulator = f.add('android', { deviceUDID: 'emulator-5554', udid: 'SERIAL' });
  const s = make(f);
  await s.sync();
  assert.deepStrictEqual([s.current('ios'), s.current('android')], [null, null]);
  assert.deepStrictEqual([s.where(sim), s.platformOf(sim), s.where(emulator), s.where('nobody')], ['other', null, 'other', null]);
  const nameless = f.add('ios');
  const same = f.add('android', { udid: 'serial' });
  await s.sync();
  assert.deepStrictEqual([s.current('ios').id, s.current('android').id], [nameless, same]);
  await s.removeAll('ios');
  await s.removeAll('android');
  assert.deepStrictEqual([...f.sessions.keys()], [sim, emulator]);
});

test('the end of a life deletes our session at once, without waiting for a list', async () => {
  const f = appium();
  const lives = connected();
  const s = make(f, lives);
  const id = await s.ensure('ios');
  f.calls.length = 0;
  ending({ control: { release: () => {} }, screen: { end: () => {} }, sessions: s, front: {} })(lives.current('ios'));
  assert.deepStrictEqual(f.calls, [`DELETE /session/${id}`]);
});

test('ours of an ended life is not handed out, also while it could not be deleted', async () => {
  const f = appium();
  const real = f.request;
  f.request = async (method, ...rest) => (method === 'DELETE' ? null : real(method, ...rest));
  const lives = connected();
  const s = make(f, lives);
  const id = await s.ensure('ios');
  lives.renew('ios');
  await s.sync();
  await tick();
  assert.ok(f.sessions.has(id));
  assert.strictEqual(s.current('ios'), null);
});

test('odd "created" of a session does not throw', async () => {
  const f = appium();
  f.add('ios', {}, { toString: 1, valueOf: 1 });
  const s = make(f);
  assert.ok(await s.sync());
});

function typist(lives, picture) {
  const f = { sent: [], size: { width: 400, height: 800 }, gate: null, owner: true };
  f.input = createInput({ lives, picture, control: { owns: () => f.owner, turn: () => 0 }, sessions: { current: () => ({ id: 's1' }) },
    request: async (method, url) => {
      f.sent.push(url.replace('/session/s1', ''));
      if (f.gate) await f.gate;
      return { code: 200, value: { ...f.size } };
    } });
  f.sizes = () => f.sent.filter((u) => u === '/window/rect').length;
  return f;
}
const TAP = { type: 'tap', x: 0.5, y: 0.5 };

test('input that waited through a change of the connection goes nowhere, though control is held again', async () => {
  const lives = connected();
  const f = typist(lives);
  let open;
  f.gate = new Promise((resolve) => { open = resolve; });
  const first = f.input('ios', 'a', { type: 'text', text: 'one' });
  const second = f.input('ios', 'a', { type: 'text', text: 'two' });
  await tick();
  lives.renew('ios');
  const later = f.input('ios', 'a', { type: 'text', text: 'new' });
  f.gate = null;
  open();
  assert.deepStrictEqual(await Promise.all([first, second, later]), [null, 'no-control', null]);
  assert.strictEqual(f.sent.length, 2, 'the one that was on its way, and the new one');
});

test('the window size is asked once, and again after a turn, a new life, or without a sign', async () => {
  const lives = connected();
  let now = { key: '400x800', landscape: false };
  const f = typist(lives, () => now);
  await f.input('ios', 'a', TAP);
  await f.input('ios', 'a', TAP);
  assert.strictEqual(f.sizes(), 1, 'the second tap asks nothing');
  now = { key: '800x400', landscape: true };
  f.size = { width: 800, height: 400 };
  await f.input('ios', 'a', TAP);
  await f.input('ios', 'a', TAP);
  assert.strictEqual(f.sizes(), 2, 'the turn');
  lives.renew('ios');
  await f.input('ios', 'a', TAP);
  assert.strictEqual(f.sizes(), 3, 'a new life');
  // The picture is turned already, the window not yet: not to be kept.
  now = { key: '400x800', landscape: false };
  await f.input('ios', 'a', TAP);
  await f.input('ios', 'a', TAP);
  assert.strictEqual(f.sizes(), 5);
  now = null;
  await f.input('ios', 'a', TAP);
  await f.input('ios', 'a', TAP);
  assert.strictEqual(f.sizes(), 7);
});

test('a tap after a turn lands by the new size', async () => {
  const bodies = [];
  let now = { key: 'tall', landscape: false };
  let size = { width: 400, height: 800 };
  const input = createInput({ lives: connected(), picture: () => now, control: { owns: () => true, turn: () => 0 }, sessions: { current: () => ({ id: 's' }) },
    request: async (method, url, body) => { if (body) bodies.push(body); return { code: 200, value: size }; } });
  await input('ios', 'a', TAP);
  now = { key: 'wide', landscape: true };
  size = { width: 800, height: 400 };
  await input('ios', 'a', TAP);
  const at = bodies.map((b) => b.actions[0].actions[0]).map((m) => [m.x, m.y]);
  assert.deepStrictEqual(at, [[200, 400], [400, 200]]);
});

test('a picture tells its orientation by its own size (PNG) or by its Exif tag (JPEG), or not at all', () => {
  const png = Buffer.alloc(33);
  png.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  png.writeUInt32BE(1080, 16);
  png.writeUInt32BE(2400, 20);
  assert.deepStrictEqual(orientationOf(png), { key: '1080x2400', landscape: false });
  const segment = (marker, data) => Buffer.concat([Buffer.from([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255]), data]);
  const sof = segment(0xc0, Buffer.from([8, 0x09, 0x60, 0x04, 0x38, 3])); // 2400 high, 1080 wide
  const exif = (turn, little) => {
    const tiff = Buffer.alloc(26);
    tiff.write(little ? 'II' : 'MM');
    const w16 = (v, at) => (little ? tiff.writeUInt16LE(v, at) : tiff.writeUInt16BE(v, at));
    const w32 = (v, at) => (little ? tiff.writeUInt32LE(v, at) : tiff.writeUInt32BE(v, at));
    w16(42, 2); w32(8, 4); w16(1, 8); w16(0x0112, 10); w16(3, 12); w32(1, 14); w16(turn, 18);
    return segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), tiff]));
  };
  const jpeg = (...parts) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...parts]);
  assert.deepStrictEqual(orientationOf(jpeg(exif(1, false), sof)), { key: '1080x2400:1', landscape: false });
  assert.deepStrictEqual(orientationOf(jpeg(exif(6, true), sof)), { key: '1080x2400:6', landscape: true });
  assert.strictEqual(orientationOf(jpeg(sof)), null, 'no tag: a turn would not show');
  for (const bad of [Buffer.from('JPEG'), jpeg(), png.subarray(0, 9), jpeg(segment(0xe1, Buffer.from('Exif\0\0MM')), sof)]) assert.strictEqual(orientationOf(bad), null);
});

test('the refused text is taken out: plain, as JSON writes it, over lines and over streams', () => {
  const hide = createRedactor();
  const head = '12-22 10:00:00.000 I/AppiumResponse(  42): ';
  const out = hide([
    "Encountered internal error running command: Cannot set the element to 'pa'ss'. Did you interact with the correct element?",
    `${head}{"message":"Cannot set the element to \\u0027pa\\u0027ss\\u0027. Did you interact","stacktrace":"x: Cannot set the element to 'pass'. Did you"}`,
    "NumberFormatException: Cannot convert 'secret' to float",
    `${head}Cannot set the element to 'first`, `${head}middle`]).concat(hide([`${head}last'. Did you interact with the correct element?`, `${head}after`]));
  assert.ok(!/pa.?ss|secret|first|middle|last/.test(out.join('\n')), out.join('\n'));
  assert.ok(out[3].startsWith(head) && out[4].startsWith(head), 'the lines keep their headers');
  assert.match(out[0], /Cannot set the element to '…'\. Did you/);
  assert.strictEqual(out.at(-1), `${head}after`);
  // An end that never comes must not hide the log for ever.
  const cut = createRedactor()(["Cannot set the element to 'cut", ...Array(60).fill('later')]);
  assert.strictEqual(cut.at(-1), 'later');
});

test('errors stay for the summary however much happens after them; the log has every count', async (t) => {
  const dir = temp(t);
  let now = new Date(2026, 11, 22, 9, 0, 0).getTime();
  const feed = createFeed({ file: path.join(dir, 'actions.log'), now: () => now, keep: 5, keepErrors: 3 });
  const first = feed.add('ios', 'appError', { app: 'Shop', message: 'boom 1' });
  feed.add('ios', 'appError', { app: 'Shop', message: 'boom 2' });
  for (let i = 0; i < 20; i += 1) feed.add('android', 'tapped', { x: i, y: 0 });
  assert.deepStrictEqual([feed.errors('ios').list.length, feed.errors('ios').list[0].count, feed.get(first.id)], [1, 2, first]);
  assert.strictEqual(feed.errors('ios').since, now, 'the server started today');
  for (let i = 0; i < 8; i += 1) feed.add('android', 'typed', { n: 1, keys: true });
  now += 1000;
  for (const name of ['a', 'b', 'c', 'd']) feed.add('android', 'notFound', { target: name });
  assert.deepStrictEqual([feed.errors('android').list.length, feed.errors('android').since], [3, now]);
  now += 24 * 3600000;
  assert.strictEqual(feed.errors('ios').since, null, 'all of this day');
  const saver = createSaver({ downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed, sources: () => ({}), info: () => [],
    screenshot: async () => null, now: () => now });
  const summary = fs.readFileSync(path.join(await saver.save('android'), 'summary.md'), 'utf8');
  assert.match(summary, /Errors since [\d -]*\d\d:\d\d/);
  await feed.close();
  const log = fs.readFileSync(path.join(dir, 'actions.log'), 'utf8').split('\n');
  assert.strictEqual(log.filter((l) => l.includes(' typed ')).reduce((n, l) => n + JSON.parse(l.slice(l.indexOf('{'))).n, 0), 8);
  assert.strictEqual(log.filter((l) => l.includes('appError')).length, 2);
});

test('lines without a year around New Year', () => {
  const near = new Date(2027, 0, 1, 0, 0, 30).getTime();
  const before = new Date(2026, 11, 31, 23, 59, 50).getTime();
  assert.strictEqual(lineTime('12-31 23:59:50.000 I/x( 1): y', near), before);
  assert.strictEqual(lineTime('Dec 31 23:59:50 iPhone x', near), before);
  assert.strictEqual(lineTime('01-01 00:00:10.000 I/x( 1): y', before), new Date(2027, 0, 1, 0, 0, 10).getTime());
});

test('a short name that is only the end of the bundle ID does not take crash lines of others', () => {
  const found = [];
  const line = createAppErrors({ emit: (p, e) => found.push(e) });
  const app = { id: 'com.mine.app', name: 'app', realName: '', pid: 5 };
  line('ios', 'Dec 22 10:00:00.000001 ReportCrash[9] <Notice>: Terminating app com.other.thing: the app crashed', app);
  assert.deepStrictEqual(found, []);
  line('ios', 'Dec 22 10:00:01.000001 ReportCrash[9] <Notice>: Formulating report for com.mine.app: crashed', app);
  assert.strictEqual(found.length, 1);
});

test('the Android phone in use beats another of the same state', () => {
  const list = (...rows) => `List\n${rows.join('\n')}`;
  assert.strictEqual(pickAndroid(list('A device', 'B device'), 'B').serial, 'B');
  assert.strictEqual(pickAndroid(list('A offline', 'B device'), 'A').serial, 'B');
  assert.strictEqual(pickAndroid(list('A offline', 'B unauthorized'), 'B').serial, 'B');
  assert.strictEqual(pickAndroid(list('A device'), 'B').serial, 'A');
});

test('the link tells each launch of WDA, and at the end kills the devicectl that still runs', async () => {
  let launches = 0;
  const killed = [];
  const proxy = { kill: () => {}, on: () => {}, stderr: null, exitCode: null, signalCode: null };
  let probe;
  const link = createPhoneLink({ spawn: () => proxy, execFile: (c, args, options, done) => {
    // The list that is read before a launch answers; the launch hangs.
    if (args[2] === 'info') setImmediate(done, null, '', '');
    return { kill: (signal) => killed.push(`${args[2]} ${signal}`) };
  },
    probe: () => ({ then: (done) => { probe = done; } }), now: () => 0, log: () => {}, readFile: () => '', jsonFile: () => null, env: {},
    onLaunch: () => { launches += 1; } });
  const want = { udid: 'U', bundleId: 'b' };
  link.tick(want);
  for (let i = 0; i < 3; i += 1) { link.tick(want); probe('dead'); }
  // Told when it is sent, which is after the list.
  assert.strictEqual(launches, 0);
  await new Promise((r) => setImmediate(() => setImmediate(r)));
  assert.strictEqual(launches, 1);
  link.kill();
  assert.deepStrictEqual(killed, ['process SIGKILL']);
});

test('a route is read as Appium reads it, element ids keep their case', () => {
  assert.deepStrictEqual(route('/Session/AB%2Dc/Element/eLe/Click?x=1'), { sid: 'AB-c', path: '/element/eLe/click' });
  assert.deepStrictEqual(route('http://127.0.0.1:4723/SESSION/x/appium/Device/App_State/'), { sid: 'x', path: '/appium/device/app_state' });
  assert.deepStrictEqual([route('//session/x'), route('/status'), route('*')], [null, null, null]);
});

// ---------- the page ----------

const PAGE = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const between = (from, to) => PAGE.slice(PAGE.indexOf(from), PAGE.indexOf(to));

function typingPage() {
  const sent = [];
  const answers = [];
  const context = { sent, platform: 'ios' };
  vm.createContext(context);
  vm.runInContext(`let queue = Promise.resolve();
    function send(body) { const p = platform; return queue = queue.then(() => new Promise((done) => { sent.push({ p, ...body, done }); })); }
    ${between('let typed =', "$('btn-home').onclick")}`, context);
  return { context, sent, answers, type: (s) => context.typeText(s), press: (n) => context.press(n) };
}

test('the page sends the first character at once, and what is typed meanwhile as one text, in order', async () => {
  const f = typingPage();
  const shown = () => f.sent.map((s) => `${s.p} ${s.type === 'text' ? s.text : s.name}`);
  const answer = async () => { f.sent.at(-1).done(); for (let i = 0; i < 5; i += 1) await tick(); };
  f.type('a');
  await tick();
  assert.deepStrictEqual(shown(), ['ios a']);
  f.type('b');
  f.type('c');
  await tick();
  assert.strictEqual(f.sent.length, 1, 'one request at a time');
  await answer();
  assert.deepStrictEqual(shown(), ['ios a', 'ios bc']);
  f.type('d');
  f.press('enter');
  f.type('e');
  await answer();
  await answer();
  await answer();
  await answer();
  assert.deepStrictEqual(shown(), ['ios a', 'ios bc', 'ios d', 'ios enter', 'ios e']);
  // The phone is switched while a text is on its way: what was typed before goes to the phone it was typed for.
  f.type('f');
  await tick();
  f.type('g');
  f.context.flushText();
  f.context.platform = 'android';
  f.type('h');
  for (let i = 0; i < 4; i += 1) await answer();
  assert.deepStrictEqual(shown().slice(5), ['ios f', 'ios g', 'android h']);
});

test('pasted text is marked as pasted', () => {
  assert.match(PAGE, /flushText\(\); sendText\(s, true\);/);
});

test('Give back stays disabled until it is answered', async () => {
  const nodes = {};
  const node = (id) => { nodes[id] = nodes[id] || { disabled: false, focus: () => {} }; return nodes[id]; };
  let answer;
  const disabled = PAGE.match(/\$\('control'\)\.disabled = (!ready \|\| taking[^\n]*);\n/)[1];
  const context = { $: node, api: () => new Promise((resolve) => { answer = resolve; }), PAGE: 'p', platform: 'ios', status: null, elements: {},
    mine: () => true, engine: () => ({ ready: true }), flushText: () => {}, render: () => {}, holdFocus: () => () => {}, document: { body: {} }, poll: () => {}, toast: () => {}, t: (k) => k };
  vm.createContext(context);
  vm.runInContext(`let tab, taking = false; let queue = Promise.resolve();
    ${between('let wasMine = false;', "$('control').onclick = toggleControl;")}
    this.state = () => { const me = true, ready = true, d = {}; return ${disabled}; };`, context);
  const done = context.toggleControl();
  for (let i = 0; i < 5; i += 1) await tick();
  assert.strictEqual(context.state(), true, 'a poll meanwhile must not enable it');
  answer({});
  await done;
  assert.strictEqual(context.state(), false);
});

test('Keys go to the phone only while its screen has the focus', () => {
  const inside = {}, body = {}, button = {};
  const frame = { contains: (n) => n === inside };
  const doc = { body, activeElement: inside };
  const context = { $: (id) => (id === 'frame' ? frame : { open: false }), mine: () => true, tab: 'screen', document: doc };
  vm.createContext(context);
  vm.runInContext(between('function typingHere()', "document.addEventListener('keydown', (e) => {\n  if (e.metaKey"), context);
  assert.strictEqual(context.typingHere(), true);
  // The focus falls to the body when the pressed button is disabled: the next key is not for the phone.
  for (const other of [body, button]) { doc.activeElement = other; assert.strictEqual(context.typingHere(), false); }
});

// ---------- review 6 ----------

const HOUR = 3600000;

// A feed with a clock of its own, and the error part of the summary that is saved from it.
function clocked(t, options) {
  const dir = temp(t);
  const at = { now: new Date(2026, 11, 22, 9, 0, 0).getTime() };
  const feed = createFeed({ file: path.join(dir, 'actions.log'), now: () => at.now, ...options });
  const saver = createSaver({ downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed, sources: () => ({}), info: () => [],
    screenshot: async () => null, now: () => at.now });
  const errors = async (eventId) => fs.readFileSync(path.join(await saver.save('ios', eventId), 'summary.md'), 'utf8').match(/## Errors[\s\S]*?## Files/)[0];
  const replayed = () => {
    const got = [];
    feed.stream({}, { writeHead() {}, write: (line) => got.push(line), on() {} });
    return got.slice(1).map((line) => JSON.parse(line.slice(6)));
  };
  t.after(() => feed.close());
  return { at, feed, errors, replayed };
}

test('feed: an app error that left the last events is there again when it repeats', (t) => {
  const { at, feed, replayed } = clocked(t, { keep: 3 });
  const crash = feed.add('ios', 'appError', { app: 'Shop', message: 'boom' });
  for (let i = 0; i < 5; i += 1) feed.add('ios', 'tapped', { x: i, y: 0 });
  assert.ok(!replayed().some((e) => e.id === crash.id));
  at.now += HOUR;
  feed.add('ios', 'appError', { app: 'Shop', message: 'boom' });
  assert.deepStrictEqual(replayed().map((e) => e.kind), ['tapped', 'tapped', 'appError']);
  assert.deepStrictEqual([replayed()[2].id, replayed()[2].count], [crash.id, 2]);
});

test('summary: waiting for an element does not push a crash out, and the rows of the page stay one each', async (t) => {
  const { at, feed, errors, replayed } = clocked(t, { keepErrors: 3 });
  feed.add('ios', 'appError', { app: 'Shop', message: 'CRASH' });
  const misses = [];
  for (let i = 0; i < 300; i += 1) { at.now += 1000; misses.push(feed.add('ios', 'notFound', { target: i % 2 ? 'Pay' : 'OK' })); }
  assert.strictEqual(replayed().filter((e) => e.kind === 'notFound' && e.count === 1).length, 300);
  assert.deepStrictEqual(feed.errors('ios').list.map((e) => [e.kind, e.count]), [['appError', 1], ['notFound', 150], ['notFound', 150]]);
  assert.strictEqual(feed.get(misses.at(-1).id).kind, 'notFound');
  // The report of an early miss still has it, though the latest one is minutes later.
  assert.match(await errors(misses[0].id), /notFound \(150 times\): OK/);
  for (const name of ['a', 'b', 'c']) feed.add('ios', 'failed', { command: 'click', message: name });
  assert.deepStrictEqual(feed.errors('ios').list.map((e) => e.text.message || e.text.target), ['CRASH', 'b', 'c'], 'errors of the app go last');
  // Far apart they are two.
  at.now += HOUR;
  feed.add('ios', 'failed', { command: 'click', message: 'c' });
  assert.strictEqual(feed.errors('ios').list.filter((e) => e.text.message === 'c').length, 2);
});

test('summary: a merged error moves to the end, so the newest are kept', (t) => {
  const { at, feed } = clocked(t, { keepErrors: 2 });
  feed.add('ios', 'appError', { app: 'Shop', message: 'first' });
  at.now += 1000;
  feed.add('ios', 'appError', { app: 'Shop', message: 'second' });
  at.now += 1000;
  feed.add('ios', 'appError', { app: 'Shop', message: 'first' });
  at.now += 1000;
  feed.add('ios', 'appError', { app: 'Shop', message: 'third' });
  assert.deepStrictEqual(feed.errors('ios').list.map((e) => e.text.message), ['first', 'third']);
});

test('summary: what is not of the day of saving has its date', async (t) => {
  const { at, feed, errors } = clocked(t, { keepErrors: 1 });
  at.now = new Date(2026, 11, 22, 23, 10, 0).getTime();
  feed.add('ios', 'appError', { app: 'Shop', message: 'dropped' });
  feed.add('ios', 'appError', { app: 'Shop', message: 'evening' });
  assert.match(await errors(), /Errors since 23:10;[\s\S]*- 23:10:00 appError: evening/);
  at.now += 2 * HOUR;
  assert.match(await errors(), /Errors since 2026-12-22 23:10;[\s\S]*- 2026-12-22 23:10:00 appError: evening/);
});

test('summary: after another phone took the place, the errors are only its own', async (t) => {
  let phone = 'A';
  const { at, feed, errors } = clocked(t, { phoneOf: () => phone });
  const old = feed.add('ios', 'appError', { app: 'Shop', message: 'OLD' });
  at.now += 24 * HOUR;
  phone = 'B';
  assert.match(await errors(), /## Errors\n\nNone seen/);
  assert.strictEqual(feed.get(old.id), old, 'its row is still known');
  assert.notStrictEqual(feed.add('ios', 'appError', { app: 'Shop', message: 'OLD' }).id, old.id);
});

test('redaction: every copy of a refused text, also a cut one; other messages are not blanked', () => {
  const head = (tag, pid) => `12-22 10:00:00.000 ${tag}( ${pid}): `;
  const phone = head('I/AppiumResponse', 42);
  const twice = createRedactor()([`${phone}Cannot set the element to 'one'. Did you x Cannot set the element to 'tw`, `${phone}two-more`]);
  assert.ok(!/one|tw/.test(twice.join('\n')), twice.join('\n'));
  for (const other of [head('E/AndroidRuntime', 42), head('I/AppiumResponse', 43)]) {
    const out = createRedactor()([`${phone}Cannot set the element to 'cut`, `${other}FATAL EXCEPTION: main`, `${other}Process: com.shop`]);
    assert.deepStrictEqual(out.slice(1), [`${other}FATAL EXCEPTION: main`, `${other}Process: com.shop`]);
  }
  const appium = '2026-12-22 10:00:01:000 - [debug] next command';
  const out = createRedactor()(["2026-12-22 10:00:00:000 - Cannot set the element to 'cut", 'more of it', appium]);
  assert.ok(!out.join('\n').includes('more of it'));
  assert.strictEqual(out[2], appium);
  // A line of the text that starts with a date is still the text.
  const dated = createRedactor()(["2026-12-22 10:00:00:000 - Cannot set the element to 'plan", 'Dec 22 10:00 call', '2026-12-21 09:00:00 meet', "end'. Did you interact"]);
  assert.ok(!/plan|call|meet|end/.test(dated.join('\n')), dated.join('\n'));
});

test('redaction: the key codes that the phone server logs', () => {
  const lines = ['D/UiDevice( 8208): Pressing keycodes [45] with modifier 1.', 'D/UiDevice( 8208): Pressing keycodes [4] with modifier 0.',
    'x InvalidElementStateError: Cannot generate key press event for key code 45', '{"message":"Cannot inject long press event for key code 45"}', 'Cannot generate key press event for key code -1'];
  const out = createRedactor()(lines.map((l) => `12-22 10:00:00.000 ${l}`)).join('\n');
  assert.ok(!/\[\d|code -?\d|modifier \d/.test(out), out);
  assert.match(out, /Pressing keycodes \[…\]\./);
});

test('redaction: lines of an app are never cut, commands that type are, only in the log of Appium', () => {
  const app = ["E/AndroidRuntime( 7): Cannot convert 'abc' to Date", 'E/AndroidRuntime( 7): at com.shop.Dates', 'D/Shop( 7): Pressing keycodes [4]'].map((l) => `12-22 10:00:00.000 ${l}`);
  assert.deepStrictEqual(createRedactor()(app), app);
  const command = "2026-12-22 10:00:00:000 - [ADB] Running '/sdk/adb -P 5037 -s X shell input text correct%shorse%sbattery'";
  assert.strictEqual(createRedactor({ commands: true })([command])[0], "2026-12-22 10:00:00:000 - [ADB] Running '/sdk/adb -P 5037 -s X shell input text …");
  assert.strictEqual(createRedactor()([command])[0], command);
});

test('phone-app.log: nothing that was read from an earlier phone', async (t) => {
  const dir = temp(t);
  const spawn = () => ({ pid: undefined, on() {}, kill() {}, stdout: null, stderr: null });
  const logs = createPhoneLogs({ spawn, full: path.join(dir, 'full.log'), panel: path.join(dir, 'panel.log'), onLine: () => {}, wants: () => false, fresh: () => {} });
  const full = path.join(dir, 'full.log');
  const line = (text) => `12-22 10:00:00.000 E/AndroidRuntime(  555): ${text}`;
  for (const [key, text] of [['SERIAL-A', 'first of A'], ['SERIAL-B', 'of B'], ['SERIAL-A', 'again of A']]) {
    logs.start({ key, command: 'adb', args: [], title: 'Log of Test' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.appendFileSync(full, `${line(text)}\n`);
  }
  await logs.close();
  const all = fs.readFileSync(full, 'utf8');
  assert.ok(!all.includes('SERIAL'), 'no id of a phone in the file');
  const kept = (phone) => all.split('\n').filter(Boolean).filter(appLines('android', new Set([555]), phone)).map((l) => l.replace(/^.*?\): /, ''));
  assert.deepStrictEqual(kept('SERIAL-A'), ['first of A', 'again of A']);
  assert.deepStrictEqual(kept('SERIAL-B'), ['of B']);
});

test('phone-app.log: every file of a full log says whose it is, and a message that goes on in the next file stays whole', async (t) => {
  const dir = temp(t);
  const outs = [];
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: 0, kill() {}, stdout: new EventEmitter(), stderr: null });
    outs.push(child.stdout);
    return child;
  };
  const full = path.join(dir, 'full.log');
  const logs = createPhoneLogs({ spawn, full, panel: path.join(dir, 'panel.log'), onLine: () => {}, wants: () => false, fresh: () => {}, max: 2000 });
  const say = (text) => outs.at(-1).emit('data', Buffer.from(text));
  const crash = (text) => `12-22 10:00:00.000 E/AndroidRuntime(  555): ${text}\n`;
  logs.start({ key: 'SERIAL-A', command: 'adb', args: [], title: 'Log of Test' });
  for (let i = 0; i < 400; i += 1) say(crash(`of A ${i}`));
  logs.start({ key: 'SERIAL-B', command: 'adb', args: [], title: 'Log of Test' });
  say(crash('of B'));
  for (let i = 0; i < 60; i += 1) say(`  trace of B ${i} ${'.'.repeat(20)}\n`);
  await logs.close();
  const files = logFiles(full, 4).filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, 'utf8'));
  assert.strictEqual(files.length, 5);
  assert.ok(!files[0].includes('Log of Test'), 'the start of A is gone');
  assert.ok(files.every((text) => /^\[Phone Lab\] .* #[0-9a-f]{8}\n/.test(text)));
  const kept = files.join('').split('\n').filter(Boolean).filter(appLines('android', new Set(), 'SERIAL-B'));
  assert.ok(kept.length === 61 && kept.every((l) => l.includes('of B')), `${kept.length}`);
});
