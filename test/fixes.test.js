// Parts of the fixes that need no server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createPhoneLogs, createAppErrors, appLines } = require('../lib/phone-logs');
const { createLogWriter, logFiles } = require('../lib/log-writer');
const { createAndroidCheck } = require('../lib/android');
const { createAppNames } = require('../lib/app-names');
const { createWatcher } = require('../lib/actions');
const { createTyped } = require('../lib/typed');
const { createFeed } = require('../lib/feed');
const { createInput, commands } = require('../lib/input');
const { createLives } = require('../lib/life');
const { createChildren } = require('../lib/children');
const { createPhoneLink } = require('../lib/phone-link');
const { pickIphone } = require('../lib/iphone');
const { clean, platformOfName } = require('../lib/util');

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EL = 'element-6066-11e4-a52e-4f735466cecf';

test('a drag with hold waits after the press, then moves; hold is limited', () => {
  const size = { width: 400, height: 800 };
  const steps = (body) => commands('ios', { type: 'drag', x: 0, y: 0, x2: 0.5, y2: 0, ms: 300, ...body }, size)[0][1].actions[0].actions
    .map((a) => (a.type === 'pause' || a.type === 'pointerMove' ? `${a.type} ${a.duration}` : a.type));
  assert.deepStrictEqual(steps({}), ['pointerMove 0', 'pointerDown', 'pointerMove 300', 'pointerUp']);
  assert.deepStrictEqual(steps({ hold: 700 }), ['pointerMove 0', 'pointerDown', 'pause 700', 'pointerMove 300', 'pointerUp']);
  assert.strictEqual(steps({ hold: 99999 })[2], 'pause 3000');
  assert.strictEqual(steps({ hold: -5 })[2], 'pointerMove 300');
});

test('what the user types is told to the watcher, so it stays out of names', async () => {
  const told = [];
  const lives = createLives();
  lives.see('android', 'SERIAL');
  const input = createInput({
    lives,
    control: { owns: () => true, turn: () => 0 },
    sessions: { current: () => ({ id: 's1' }) },
    request: async () => ({ code: 200 }),
    typed: (p, text) => told.push([p, text]),
  });
  await input('android', 'a', { type: 'text', text: 'hunter2' });
  assert.deepStrictEqual(told, [['android', 'hunter2']]);
});

test('iPhone errors: only the app in front and crash reports that name it', () => {
  let time = 0;
  const got = [];
  const line = createAppErrors({ emit: (p, text) => got.push(text.message), now: () => time });
  const app = { id: 'com.cafe.order', name: 'Coffee bar', pid: 81 };
  const say = (text) => { time += 10000; line('ios', text, app); };
  const head = (who, pid, text) => say(`Dec 22 12:12:14.091567 ${who}[${pid}] <Error>: ${text}`);
  head('CoffeeBar(FrontBoard)', 81, 'scene update watchdog transgression');
  head('SpringBoard(FrontBoard)', 34, 'fatal error in com.cafe.order');
  head('runningboardd', 35, 'com.cafe.order crashed');
  head('ReportCrash(OSAnalytics)', 99, 'Formulating report for corpse of Other[7]');
  say('    a line that goes on: fatal error'); // of the report above
  assert.deepStrictEqual(got, []);
  head('CoffeeBar(CoreFoundation)', 81, 'Terminating app due to uncaught exception');
  head('CoffeeBar', 81, 'all good');
  say('    NSInvalidArgumentException');
  head('ReportCrash(OSAnalytics)', 99, 'Formulating report for corpse of CoffeeBar[81]');
  head('osanalyticsd', 98, 'saved a report of com.cafe.order');
  assert.deepStrictEqual(got.length, 4, got.join(' | '));
});

test('the log of the apps that were in front: their messages whole, and crash reports', () => {
  const keep = appLines('ios', new Set([81]));
  const lines = ['Dec 22 12:00:00.000000 App[81] <Debug>: a', '    a2', 'Dec 22 12:00:00.000000 Other(X)[9] <Debug>: b', '    b2',
    'Dec 22 12:00:00.000000 ReportCrash(Y)[5] <Error>: c', '    c2'];
  assert.deepStrictEqual(lines.filter(keep).map((l) => l.slice(-2).trim()), ['a', 'a2', 'c', 'c2']);
  const droid = appLines('android', new Set([7]));
  assert.deepStrictEqual(['12-22 10:00:00.000 I/A( 7): x', '12-22 10:00:00.000 I/B( 8): x', '12-22 10:00:00.000 E/AndroidRuntime( 9): x'].map(droid), [true, false, true]);
});

test('the full log keeps four previous files, oldest first', async (t) => {
  const file = path.join(temp(t), 'full.log');
  const procs = [];
  const logs = createPhoneLogs({
    spawn: () => { const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => {} }); procs.push(p); return p; },
    full: file, panel: `${file}.panel`, fresh: () => {}, wants: () => false, onLine: () => {}, max: 100,
  });
  logs.start({ key: 'a', title: 't' });
  for (let i = 0; i < 40; i += 1) { procs[0].stdout.emit('data', Buffer.from(`line ${String(i).padStart(3, '0')} ${'x'.repeat(40)}\n`)); await sleep(5); }
  await logs.close();
  await sleep(100);
  const files = logFiles(file, 4).filter((f) => fs.existsSync(f));
  assert.strictEqual(files.length, 5);
  const numbers = files.map((f) => fs.readFileSync(f, 'utf8')).join('').match(/line \d+/g);
  assert.deepStrictEqual(numbers, [...numbers].sort());
  const two = createLogWriter(`${file}.two`, 100);
  assert.strictEqual(logFiles(`${file}.two`).length, 2);
  await two.close();
});

test('a reader that stops is started again, later each time, and goes on from its last line', async (t) => {
  const dir = temp(t);
  const runs = [];
  let fresh = 0;
  const logs = createPhoneLogs({
    spawn: (cmd, args) => {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
      runs.push({ args, proc, at: Date.now() });
      return proc;
    },
    full: path.join(dir, 'full.log'), panel: path.join(dir, 'panel.log'), fresh: () => { fresh += 1; },
    wants: () => false, onLine: () => {}, retry: 40, retryMax: 160,
  });
  const target = { key: 'a', title: 't', args: ['all'], resume: (time) => ['from', time] };
  logs.start(target);
  runs[0].proc.stdout.emit('data', Buffer.from('12-22 10:11:12.345 I/A( 1): x\n'));
  for (let i = 0; i < 5; i += 1) {
    const before = runs.length;
    const at = Date.now();
    runs.at(-1).proc.emit('close');
    while (runs.length === before && Date.now() - at < 2000) await sleep(5);
    assert.ok(runs.length > before, `try ${i}: not started again`);
    const waited = Date.now() - at;
    const want = Math.min(160, 40 * 2 ** i);
    assert.ok(waited >= want - 5 && waited < want + 120, `try ${i}: ${waited} ms, want ${want}`);
  }
  assert.deepStrictEqual(runs.at(-1).args, ['from', '12-22 10:11:12.345']);
  logs.stop();
  logs.start(target);
  assert.strictEqual(fresh, 1, 'the same phone: the panel log stays');
  assert.deepStrictEqual(runs.at(-1).args, ['all']);
  logs.start({ ...target, key: 'b' });
  assert.strictEqual(fresh, 2);
  runs.at(-1).proc.emit('close');
  logs.stop();
  const count = runs.length;
  await sleep(120);
  assert.strictEqual(runs.length, count, 'stopped: no new try');
  await logs.close();
});

test('a reader without output pipes, or without its program, throws nothing', async (t) => {
  const dir = temp(t);
  let missing = 0;
  const procs = [];
  const logs = createPhoneLogs({
    spawn: () => { const p = Object.assign(new EventEmitter(), { kill: () => {} }); procs.push(p); return p; },
    full: path.join(dir, 'full.log'), panel: path.join(dir, 'panel.log'), fresh: () => {}, wants: () => false, onLine: () => {},
    onMissing: () => { missing += 1; }, retry: 10,
  });
  logs.start({ key: 'a', title: 't' });
  procs[0].emit('error', Object.assign(new Error('no'), { code: 'ENOENT' }));
  await sleep(60);
  assert.deepStrictEqual([missing, procs.length], [1, 1]);
  await logs.close();
});

test('odd JSON and an iproxy without a stderr pipe throw nothing', async (t) => {
  const file = path.join(temp(t), 'children.json');
  fs.writeFileSync(file, '[null, 5, "x"]');
  createChildren(file).cleanup();
  assert.strictEqual(pickIphone([null]), null);
  assert.strictEqual(platformOfName({ toString: 1 }), null);
  assert.strictEqual(clean({ toString: 1 }), '');
  let processes = [null];
  const link = createPhoneLink({
    spawn: () => Object.assign(new EventEmitter(), { kill: () => {} }),
    execFile: (cmd, args, options, done) => { setImmediate(done, null, '', ''); return { kill() {} }; },
    probe: async () => 'ok', now: () => 0, log: () => {}, env: {}, jsonFile: (name) => name,
    readFile: () => JSON.stringify({ result: { runningProcesses: processes } }),
  });
  for (const odd of [[null], { a: 1 }, 7]) {
    processes = odd;
    link.tick({ udid: 'U', bundleId: 'b' });
    await link.stop();
  }
});

test('adb: two bad answers change nothing, the third does, a missing adb tells at once', () => {
  let answer = null;
  let got = null;
  const check = createAndroidCheck({ list: (done) => done(...answer), apply: (a) => { got = a; } });
  const say = (err, text) => { answer = [err, text]; check(); return got.state; };
  const good = 'List of devices attached\nSERIAL-1 device model:P';
  const empty = 'List of devices attached\n';
  assert.strictEqual(say(null, good), 'device');
  assert.deepStrictEqual([say(new Error('x')), say(null, empty), say(null, good)], ['device', 'device', 'device']);
  assert.deepStrictEqual([say(null, empty), say(null, empty), say(null, empty)], ['device', 'device', null]);
  assert.strictEqual(say(null, good), 'device');
  assert.deepStrictEqual([say(new Error('x')), say(new Error('x')), say(new Error('x'))], ['device', 'device', 'no-adb']);
  say(null, good);
  assert.strictEqual(say(Object.assign(new Error('x'), { code: 'ENOENT' })), 'no-adb');
});

test('app names: from the list, asked at most once a minute, else the end of the bundle ID', () => {
  let time = 0;
  let asked = 0;
  let apps = [{ bundleIdentifier: 'com.cafe.order', name: 'Coffee bar' }];
  const names = createAppNames({ list: (udid, done) => { asked += 1; done(apps); }, now: () => time });
  assert.strictEqual(names.name('U', 'com.apple.mobilesafari'), 'mobilesafari');
  assert.strictEqual(names.name('U', 'com.cafe.order'), 'Coffee bar');
  assert.strictEqual(asked, 1);
  apps = [{ bundleIdentifier: 'com.new.app', name: 'New' }];
  time = 59000;
  assert.strictEqual(names.name('U', 'com.new.app'), 'app');
  assert.strictEqual(asked, 1, 'not again within a minute');
  time = 60000;
  names.name('U', 'com.new.app');
  assert.deepStrictEqual([names.name('U', 'com.new.app'), asked], ['New', 2]);
  assert.strictEqual(names.name(null, 'com.x.y'), 'y');
});

function watcher() {
  const feed = createFeed({ file: path.join(os.devNull) });
  const got = [];
  const shown = [];
  const typed = createTyped();
  const watch = createWatcher({
    typed,
    sessions: { platformOf: () => 'android', learn: () => {} },
    emit: (p, kind, text) => { got.push([kind, text]); shown.push(feed.add(p, kind, text)); },
  });
  // One exchange; returns the events it made.
  const run = (method, url, body, status = 200, value = null) => {
    const seen = watch(method, `/session/S${url}`);
    const from = got.length;
    if (body) seen.sent(Buffer.from(JSON.stringify(body)));
    seen.head(status, {});
    seen.got(Buffer.from(JSON.stringify({ value })));
    seen.end();
    return got.slice(from);
  };
  return { run, watch, typed, shown };
}

test('failed is told for actions only', () => {
  const { run } = watcher();
  const error = (name) => ({ error: name, message: 'matched a known URL but did not match an method' });
  assert.deepStrictEqual(run('GET', '', null, 404, error('unknown command')), []);
  assert.deepStrictEqual(run('GET', '/window/rect', null, 500, error('unknown error')), []);
  assert.deepStrictEqual(run('POST', '/element', { using: 'id', value: 'x' }, 400, error('invalid selector')), []);
  assert.deepStrictEqual(run('POST', '/execute/sync', { script: 'mobile: deviceInfo' }, 500, error('unknown error')), []);
  assert.deepStrictEqual(run('POST', '/element/e1/click', {}, 405, error('unknown method')), []);
  assert.strictEqual(run('POST', '/element/e1/click', {}, 404, error('stale element reference'))[0][0], 'failed');
});

test('scripts that only read are not actions', () => {
  const { isAction } = require('../lib/actions');
  const script = (name) => isAction('POST', '/execute/sync', Buffer.from(JSON.stringify({ script: `mobile: ${name}` })));
  for (const name of ['source', 'deviceInfo', 'batteryInfo', 'queryAppState', 'getCurrentActivity', 'listApps', 'viewportScreenshot']) {
    assert.strictEqual(script(name), false, name);
  }
  for (const name of ['tap', 'keys', 'activateApp', 'setPasteboard', 'shell']) assert.strictEqual(script(name), true, name);
});

test('keys that write characters are typing with no code, the others have names', () => {
  const { run, shown } = watcher();
  const press = (keycode) => run('POST', '/appium/device/press_keycode', { keycode })[0];
  assert.deepStrictEqual([press(29), press(8), press(56)], [['typed', { n: 1, keys: true }], ['typed', { n: 1, keys: true }], ['typed', { n: 1, keys: true }]]);
  assert.deepStrictEqual(press(66), ['key', { key: 'Enter' }]);
  assert.deepStrictEqual(press(67), ['key', { key: 'Delete' }]);
  assert.deepStrictEqual(run('POST', '/execute/sync', { script: 'mobile: pressKey', args: [{ keycode: 24 }] })[0], ['key', { key: 'Volume up' }]);
  const from = shown.length;
  press(30);
  press(31);
  assert.strictEqual(shown[from], shown[from + 1], 'one event');
  assert.strictEqual(shown.at(-1).text.n, 2);
});

test('a target found by a text that was typed is shown without the text', () => {
  const { run, typed } = watcher();
  const tap = (value) => {
    const id = `id${value.length}x`;
    run('POST', '/element', { using: 'xpath', value: `//*[@text="${value}"]` }, 200, { [EL]: id });
    return run('POST', `/element/${id}/click`, {})[0][1].target;
  };
  run('POST', '/element/e1/value', { text: 'sesame99' });
  assert.strictEqual(tap('sesame99'), '…');
  assert.strictEqual(tap('Hello sesame99'), 'Hello …');
  assert.strictEqual(tap('Continue'), 'Continue');
  // Key by key, and by hand on the page.
  for (const keycode of [43, 44, 45]) run('POST', '/appium/device/press_keycode', { keycode }); // o p q
  assert.strictEqual(tap('opq'), '…');
  typed.add('android', 'byhand1');
  assert.strictEqual(tap('byhand1'), '…');
});

test('opening the app starts nothing by a request: the server does it itself', () => {
  assert.ok(!fs.readFileSync(path.join(__dirname, '..', 'launcher.applescript.template'), 'utf8').includes('/api/start'));
});
