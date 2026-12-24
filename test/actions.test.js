const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { createWatcher, isAction, nameOf, sessionPlatform, LIMIT } = require('../lib/actions');
const { createFeed } = require('../lib/feed');
const { createTyped } = require('../lib/typed');

const EL = 'element-6066-11e4-a52e-4f735466cecf';

function make() {
  const events = [];
  const learned = [];
  const watch = createWatcher({
    sessions: { platformOf: (id) => (id === 'S' ? 'ios' : null), belongs: () => true, learn: (id, p) => learned.push(`${id} ${p}`) },
    emit: (p, kind, text) => events.push([p, kind, text]),
  });
  // One exchange as the proxy would show it.
  const run = (method, url, body, status = 200, value = null, encoding) => {
    const seen = watch(method, url);
    if (!seen) return [];
    const from = events.length;
    if (body) seen.sent(Buffer.from(JSON.stringify(body)));
    seen.head(status, encoding ? { 'content-encoding': encoding } : {});
    const text = Buffer.from(JSON.stringify({ value }));
    seen.got(encoding === 'gzip' ? zlib.gzipSync(text) : text);
    seen.end();
    return events.slice(from).map(([, kind, t]) => [kind, t]);
  };
  return { run, events, learned, watch };
}

test('an element keeps the name of its locator for taps and typing', () => {
  const { run } = make();
  run('POST', '/session/S/element', { using: 'accessibility id', value: 'Log in' }, 200, { [EL]: 'e1' });
  assert.deepStrictEqual(run('POST', '/session/S/element/e1/click', {}), [['tapped', { target: 'Log in' }]]);
  assert.deepStrictEqual(run('POST', '/session/S/element/e1/value', { text: 'hunter2' }), [['typed', { n: 7, target: 'Log in' }]]);
  run('POST', '/session/S/elements', { using: 'id', value: 'com.x:id/send' }, 200, [{ [EL]: 'e2' }]);
  assert.deepStrictEqual(run('POST', '/session/S/element/e2/click', {}), [['tapped', { target: 'send' }]]);
});

test('typed text is never in an event, also when the command failed', () => {
  const { run, events } = make();
  const secret = 'S3CRET-TEXT';
  const failure = { error: 'invalid element state', message: `cannot type ${secret}` };
  run('POST', '/session/S/element/e/value', { text: secret }, 500, failure);
  run('POST', '/session/S/keys', { value: [...secret] }, 500, failure);
  run('POST', '/session/S/execute/sync', { script: 'mobile: keys', args: [{ keys: [...secret] }] }, 500, failure);
  run('POST', '/session/S/execute/sync', { script: 'mobile: type', args: [{ text: secret }] });
  run('POST', '/session/S/execute/sync', { script: 'mobile:setClipboard', args: [{ content: secret }] }, 500, failure);
  run('POST', '/session/S/actions', { actions: [{ type: 'key', actions: [{ type: 'keyDown', value: 'S' }, { type: 'keyUp', value: 'S' }] }] }, 500, failure);
  run('POST', '/session/S/alert/text', { text: secret }, 500, failure);
  // The same commands when they work: only the length is told.
  run('POST', '/session/S/element/e/value', { text: secret });
  run('POST', '/session/S/keys', { value: [...secret] });
  run('POST', '/session/S/execute/sync', { script: 'mobile: keys', args: [{ keys: [...secret] }] });
  assert.deepStrictEqual(events.slice(-3).map(([, kind, text]) => [kind, text.n]), [['typed', 11], ['typed', 11], ['typed', 11]]);
  assert.ok(events.length >= 9);
  assert.ok(!JSON.stringify(events).includes('S3CRET'), JSON.stringify(events));
});

test('the other commands', () => {
  const { run } = make();
  const script = (name, args) => run('POST', '/session/S/execute/sync', { script: `mobile: ${name}`, args: [args] });
  assert.deepStrictEqual(script('activateApp', { bundleId: 'com.x' }), [['opened', { app: 'com.x' }]]);
  assert.deepStrictEqual(script('terminateApp', { appId: 'com.x' }), [['closed', { app: 'com.x' }]]);
  assert.deepStrictEqual(script('pressButton', { name: 'home' }), [['home', {}]]);
  assert.deepStrictEqual(script('swipe', { direction: 'up' }), [['swiped', { dir: 'up' }]]);
  assert.deepStrictEqual(script('tap', { x: 3.4, y: 5 }), [['tapped', { x: 3, y: 5 }]]);
  assert.deepStrictEqual(script('activeAppInfo', {}), []);
  const pointer = (to) => ({ actions: [{ type: 'pointer', actions: [{ type: 'pointerMove', x: 10, y: 10 }, { type: 'pointerDown' }, { type: 'pointerMove', ...to }, { type: 'pointerUp' }] }] });
  assert.deepStrictEqual(run('POST', '/session/S/actions', pointer({ x: 12, y: 11 })), [['tapped', { x: 10, y: 10 }]]);
  assert.deepStrictEqual(run('POST', '/session/S/actions', pointer({ x: 10, y: 300 })), [['swiped', { dir: 'down' }]]);
  assert.deepStrictEqual(run('POST', '/session/S/back', {}), [['back', {}]]);
  assert.deepStrictEqual(run('POST', '/session/S/appium/device/press_keycode', { keycode: 66 }), [['key', { key: 'Enter' }]]);
  assert.deepStrictEqual(run('GET', '/session/S/screenshot', null, 200, 'AAAA'), [['looked', {}]]);
  assert.deepStrictEqual(run('GET', '/session/S/source', null, 200, '<a/>', 'gzip'), [['looked', {}]]);
  assert.deepStrictEqual(run('POST', '/session/S/element', { using: 'xpath', value: '//*[@name="Pay"]' }, 404, { error: 'no such element' }, 'gzip'),
    [['notFound', { target: 'Pay' }]]);
  assert.deepStrictEqual(run('POST', '/session/S/element/e/click', {}, 500, { error: 'unknown error', message: 'boom\nstack' }),
    [['failed', { command: 'element/click', message: 'boom' }]]);
  assert.deepStrictEqual(run('GET', '/session/S/alert/text', null, 404, { error: 'no such alert' }), []);
  assert.deepStrictEqual(run('GET', '/session/unknown/screenshot', null, 200, 'AAAA'), []);
});

test('a new session is learned with its phone and app', () => {
  const { run, learned } = make();
  const caps = { capabilities: { alwaysMatch: {}, firstMatch: [{ platformName: 'Android' }] } };
  assert.deepStrictEqual(run('POST', '/session', caps, 200, { sessionId: 'n1', capabilities: { platformName: 'Android', appPackage: 'com.shop' } }),
    [['session', { app: 'com.shop' }]]);
  assert.deepStrictEqual(learned, ['n1 android']);
  assert.deepStrictEqual(run('POST', '/session', caps, 500, { message: 'no device' }), [['failed', { command: 'session', message: 'no device' }]]);
  assert.strictEqual(sessionPlatform({ desiredCapabilities: { platformName: 'iOS' } }), 'ios');
  assert.strictEqual(sessionPlatform(null), null);
});

test('garbage and big bodies are tolerated, copies stay bounded', () => {
  const { watch, events } = make();
  assert.strictEqual(watch('GET', '/status'), null);
  assert.strictEqual(watch('GET', '/appium/sessions'), null);
  for (const [method, url] of [['POST', '/session/S/actions'], ['POST', '/session/S/element'], ['POST', '/session'], ['POST', '/session/S/execute/sync']]) {
    const seen = watch(method, url);
    seen.sent(Buffer.from('{not json'));
    seen.head(200, { 'content-encoding': 'br' });
    seen.got(Buffer.from('garbage'));
    seen.end();
  }
  const big = watch('POST', '/session/S/elements');
  big.sent(Buffer.from(JSON.stringify({ using: 'id', value: 'row' })));
  big.head(200, {});
  big.got(Buffer.from(`{"value":[{"${EL}":"first"},`));
  big.got(Buffer.alloc(3 * LIMIT, 'x'));
  big.end();
  const click = watch('POST', '/session/S/element/first/click');
  click.head(200, {});
  click.end();
  assert.deepStrictEqual(events.at(-1), ['ios', 'tapped', { target: 'row' }]);
});

test('which requests act on the phone', () => {
  const script = (s) => Buffer.from(JSON.stringify({ script: s }));
  for (const p of ['/element', '/elements', '/element/e/elements', '/timeouts', '/log']) assert.strictEqual(isAction('POST', p), false, p);
  for (const p of ['/element/e/click', '/actions', '/back', '/url', '/appium/device/activate_app', '/context']) assert.strictEqual(isAction('POST', p), true, p);
  assert.strictEqual(isAction('DELETE', ''), true);
  assert.strictEqual(isAction('GET', '/screenshot'), false);
  assert.strictEqual(isAction('POST', '/execute/sync', script('mobile: source')), false);
  assert.strictEqual(isAction('POST', '/execute/sync', script('mobile: tap')), true);
  assert.strictEqual(isAction('POST', '/execute/sync', script('source')), true, 'JavaScript in a web view may do anything');
  assert.strictEqual(isAction('POST', '/execute/sync', null), true);
});

test('names of locators are cut and cleaned', () => {
  assert.strictEqual(nameOf('-ios predicate string', 'type == "B" AND name == "Save"'), 'Save');
  assert.strictEqual(nameOf('-android uiautomator', 'new UiSelector().text("Ok")'), 'Ok');
  assert.strictEqual(nameOf('accessibility id', `a\u0000\n\u202eb${'c'.repeat(200)}`).length, 60);
  assert.ok(!/[\u0000-\u001f\u202e]/.test(nameOf('accessibility id', 'a\u0000\n\u202eb')));
});

test('feed: repeats merge, errors merge, 500 are kept, everything new goes to actions.log', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = 1e12;
  const feed = createFeed({ file: path.join(dir, 'actions.log'), now: () => time });
  const first = feed.add('ios', 'looked');
  feed.add('android', 'home');
  assert.strictEqual(feed.add('ios', 'looked').id, first.id, 'the other phone does not break a run');
  assert.strictEqual(first.count, 2);
  feed.add('ios', 'home');
  assert.notStrictEqual(feed.add('ios', 'looked').id, first.id);
  time += 70000;
  assert.strictEqual(feed.add('ios', 'looked').count, 1);
  const error = feed.add('ios', 'appError', { app: 'A', message: 'crash at 0x1f, pid 12' });
  feed.add('ios', 'home');
  assert.strictEqual(feed.add('ios', 'appError', { app: 'A', message: 'crash at 0x2a, pid 99' }).id, error.id);
  assert.strictEqual(feed.add('ios', 'note', { message: 'x'.repeat(500) }).text.message.length, 200);
  for (let i = 0; i < 600; i += 1) feed.add('ios', 'home');
  assert.deepStrictEqual(['ios', 'android'].map((p) => feed.all().filter((e) => e.p === p).length), [500, 1], 'each phone has its own 500');
  await feed.close();
  const lines = fs.readFileSync(path.join(dir, 'actions.log'), 'utf8').trim().split('\n');
  assert.ok(lines.length > 600);
  assert.match(lines[0], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} ios looked \{\}$/);
});

// A register, and a watcher that writes into it.
function registering() {
  const typed = createTyped();
  const doubted = [];
  const watch = createWatcher({
    typed,
    keyOf: (p) => `${p} PHONE`,
    sessions: { platformOf: (id) => (id === 'S' ? 'ios' : null), belongs: () => true, learn: () => {}, doubt: (id) => doubted.push(id) },
    emit: () => {},
  });
  return { typed, watch, doubted, hidden: (text) => typed.hide(text) };
}

test('a text is known when its body is here whole, before any answer', () => {
  const { watch, hidden } = registering();
  const seen = watch('POST', '/session/S/element/e1/value');
  const body = Buffer.from(JSON.stringify({ text: 'hunter2 {x}' }));
  const cut = body.indexOf('}') + 1;
  seen.sent(body.subarray(0, cut));
  assert.strictEqual(hidden('hunter2 {x}'), 'hunter2 {x}');
  seen.sent(body.subarray(cut));
  assert.strictEqual(hidden('[hunter2 {x}]'), '[…]');
});

test('a compressed body and one of more than 64 KB are read too; of an unknown session for every phone', () => {
  const { watch, hidden } = registering();
  for (const [word, pack] of [['gzipped1', zlib.gzipSync], ['deflated1', zlib.deflateSync], ['brotlied1', zlib.brotliCompressSync]]) {
    watch('POST', '/session/S/keys').sent(pack(Buffer.from(JSON.stringify({ value: [...word] }))));
    assert.strictEqual(hidden(`[${word}]`), '[…]', word);
  }
  watch('POST', '/session/S/keys').sent(Buffer.from(JSON.stringify({ padding: 'x'.repeat(200000), text: 'farbehind1' })));
  assert.strictEqual(hidden('[farbehind1]'), '[…]');
  watch('POST', '/session/nobody/keys').sent(Buffer.from(JSON.stringify({ text: 'strayword' })));
  assert.strictEqual(hidden('[strayword]'), '[…]');
});

test('clipboard and shell commands type too', () => {
  const { watch, hidden } = registering();
  const base64 = (text) => Buffer.from(text).toString('base64');
  const script = (name, args) => ['/execute/sync', { script: `mobile: ${name}`, args: [args] }];
  const cases = {
    'clip-android': script('setClipboard', { content: base64('clip-android') }),
    'clip-iphone': script('setPasteboard', { content: 'clip-iphone' }),
    'clip-old': ['/appium/device/set_clipboard', { content: base64('clip-old') }],
    'shell words': script('shell', { command: 'input', args: ['text', 'shell%swords'] }),
    'shell-line': script('shell', { command: 'input keyboard text "shell-line"' }),
  };
  for (const [word, [path, body]] of Object.entries(cases)) {
    const data = Buffer.from(JSON.stringify(body));
    assert.strictEqual(watch.types('POST', `/session/S${path}`, data), true, word);
    watch('POST', `/session/S${path}`).sent(data);
    assert.strictEqual(hidden(`[${word}]`), '[…]', word);
  }
  const no = (path, body) => watch.types('POST', `/session/S${path}`, Buffer.from(JSON.stringify(body)));
  assert.deepStrictEqual([no('/actions', { actions: [{ type: 'pointer', actions: [] }] }), no(...script('shell', { command: 'ls' })),
    no('/element/e1/click', {})], [false, false, false]);
});

test('an answer "invalid session id" makes the session doubted', () => {
  const { watch, doubted } = registering();
  const seen = watch('GET', '/session/S/source');
  seen.head(404, {});
  seen.got(Buffer.from(JSON.stringify({ value: { error: 'invalid session id' } })));
  seen.end();
  assert.deepStrictEqual(doubted, ['S']);
});

test('"mobile: keys" with {key} objects is typing: known before it is sent, a named key writes nothing', () => {
  const { watch, hidden } = registering();
  const body = Buffer.from(JSON.stringify({ script: 'mobile: keys', args: [{ keys: [...'obj', { key: 'e' }, { key: 'c', modifierFlags: 2 },
    'XCUIKeyboardKeyReturn', { key: 'XCUIKeyboardKeyTab' }] }] }));
  assert.strictEqual(watch.types('POST', '/session/S/execute/sync', body), true);
  watch('POST', '/session/S/execute/sync').sent(body);
  assert.strictEqual(hidden('[objec] [obje]'), '[…] [obje]');
  watch('POST', '/session/S/execute/sync').sent(Buffer.from(JSON.stringify({ script: 'mobile: keys', args: [{ keys: [{ key: 'q' }, 'z', 'XCUIKeyboardKeyReturn'] }] })));
  assert.strictEqual(hidden('[qz]'), '[…]');
});

const keyActions = (...values) => ['/actions', { actions: [{ type: 'key', id: 'k', actions: values.map((value) => ({ type: 'keyDown', value })) }] }];
const send = (watch, [url, body]) => {
  const seen = watch('POST', `/session/S${url}`);
  seen.sent(Buffer.from(JSON.stringify(body)));
  seen.head(200, {});
  seen.got(Buffer.from(JSON.stringify({ value: null })));
  seen.end();
};

test('special keys in /actions separate texts, a held Shift does not', () => {
  const { watch, hidden } = registering();
  send(watch, keyActions(...'login', '\ue004', ...'pa', '\ue008', 'S', '\ue008', 'sw'));
  assert.strictEqual(hidden('[login] [paSsw]'), '[…] […]');
});

test('Backspace and Android key 67 take a character away, and do not end what is typed', () => {
  const press = (keycode) => ['/appium/device/press_keycode', { keycode }];
  const script = (name, args) => ['/execute/sync', { script: `mobile: ${name}`, args: [args] }];
  const ways = {
    keycode: press(67),
    pressKey: script('pressKey', { keycode: 67 }),
    keys: ['/keys', { value: ['\ue003'] }],
    'mobile: keys': script('keys', { keys: ['XCUIKeyboardKeyDelete'] }),
    actions: keyActions('\ue003'),
  };
  for (const [way, del] of Object.entries(ways)) {
    const { watch, hidden } = registering();
    for (const value of 'wordX') send(watch, ['/keys', { value: [value] }]);
    send(watch, del);
    for (const value of 'ab') send(watch, ['/keys', { value: [value] }]);
    assert.strictEqual(hidden('[wordab]'), '[…]', way);
  }
});

test('an event is of the phone that was there when its request arrived', () => {
  let phone = 'A';
  const got = [];
  const watch = createWatcher({ sessions: { platformOf: () => 'ios', learn: () => {}, belongs: () => true },
    phoneOf: () => phone, emit: (p, kind, text, id) => got.push([kind, id]) });
  const rows = [
    ['/session/S/back', {}, 200, { value: null }, 'back'],
    ['/session/S/element/e1/click', {}, 500, { value: { error: 'unknown error', message: 'no' } }, 'failed'],
    ['/session', { capabilities: { alwaysMatch: { platformName: 'iOS' } } }, 200, { value: { sessionId: 'N', capabilities: {} } }, 'session'],
    ['/session', { capabilities: { alwaysMatch: { platformName: 'iOS' } } }, 500, { value: { message: 'no' } }, 'failed'],
  ];
  for (const [url, body, status, answer, kind] of rows) {
    phone = 'A';
    const one = watch('POST', url);
    one.sent(Buffer.from(JSON.stringify(body)));
    phone = 'B';
    one.head(status, {});
    one.got(Buffer.from(JSON.stringify(answer)));
    got.length = 0;
    one.end();
    assert.strictEqual(got.at(-1)[0], kind, url);
    assert.ok(got.every(([, id]) => id === 'A'), `${url} ${JSON.stringify(got)}`);
  }
});

test('feed: after a restart the last actions are shown again, marked as old, and are only shown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'actions.log');
  let time = new Date(2026, 11, 24, 9, 0, 0, 5).getTime();
  const start = (keep) => createFeed({ file, now: () => time, ...(keep && { keep }) });
  // What a page gets when it connects.
  const page = (feed) => {
    const got = [];
    feed.stream({}, { writeHead() {}, write: (s) => { if (s.startsWith('data: ')) got.push(JSON.parse(s.slice(6))); }, on() {}, writableLength: 0 });
    return [...got];
  };
  const seen = (feed) => page(feed).map((e) => [e.p, e.kind, e.text, e.count, e.at]);

  const first = start();
  first.add('ios', 'looked');
  first.add('ios', 'looked');
  time += 1000;
  first.add('android', 'tapped', { target: 'Pay "now"' });
  first.add('ios', 'typed', { n: 1, keys: true });
  first.add('ios', 'typed', { n: 2, keys: true });
  first.add('ios', 'appError', { app: 'A', message: 'crash 12' });
  time += 1000;
  first.add('ios', 'home');
  first.add('ios', 'appError', { app: 'A', message: 'crash 99' });
  const byKind = (list) => list.map((one) => JSON.stringify(one)).sort();
  const was = seen(first);
  await first.close();
  // A line that was cut off, and one that is none.
  fs.appendFileSync(file, 'nonsense\n2026-12-24 09:00:03.000 ios tapped {"target":"cu\n');

  time += 60000;
  const second = start();
  assert.deepStrictEqual(byKind(seen(second)), byKind(was), 'as it was shown, repeats are one');
  const old = page(second);
  assert.ok(old.every((e) => e.old && e.id < time), JSON.stringify(old));
  assert.strictEqual(new Set(old.map((e) => e.id)).size, old.length);
  // Nothing is reported on it: the logs of that time are gone.
  assert.deepStrictEqual([second.all().length, second.errors('ios').list.length, second.get(old[0].id)], [0, 0, null]);
  const fresh = second.add('ios', 'looked');
  assert.ok(!fresh.old && fresh.id > old.at(-1).id && fresh.count === 1);
  assert.strictEqual(page(second).at(-1).id, fresh.id);
  await second.close();

  // Also from the file before this one, and each phone up to its number.
  fs.renameSync(file, `${file}.1`);
  const rolled = start();
  assert.ok(page(rolled).some((e) => e.kind === 'tapped' && e.p === 'android'));
  await rolled.close();
  fs.renameSync(`${file}.1`, file);

  // The old ones give way to the new ones, each phone for itself.
  const third = start(3);
  for (const target of ['x', 'y']) third.add('ios', 'tapped', { target });
  const of = (p) => page(third).filter((e) => e.p === p).map((e) => !!e.old);
  assert.deepStrictEqual([of('ios'), of('android')], [[true, false, false], [true]]);
  third.add('ios', 'back');
  third.add('ios', 'home');
  assert.deepStrictEqual([of('ios'), of('android')], [[false, false, false], [true]]);
  await third.close();
});

test('feed: a damaged log, or one full of different errors, does not stop or hold up the start', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'actions.log');
  const old = () => {
    const got = [];
    const feed = createFeed({ file });
    feed.stream({}, { writeHead() {}, write: (s) => { if (s.startsWith('data: ')) got.push(JSON.parse(s.slice(6))); }, on() {}, writableLength: 0 });
    return feed.close().then(() => got);
  };
  const line = (text, kind = 'appError') => `2026-12-24 09:00:00.000 ios ${kind} ${JSON.stringify(text)}\n`;
  fs.writeFileSync(file, line({ app: 'A', message: { toString: 1 } }) + line({ app: 'A', message: { toString: 1 } }) + line({ app: 'A', message: 'real' })
    + line({ app: ['x'] }) + line({ n: null, target: 'Pay' }, 'tapped') + '2026-12-24 09:00:00.000 ios tapped {"__proto__":{"x":1}}\n');
  assert.deepStrictEqual((await old()).map((e) => e.text), [{ app: 'A', message: 'real' }, { target: 'Pay' }]);
  // Letters of an id tell two errors apart, so none of these are one.
  const word = (i) => Array.from(String(i), (d) => 'abcdefghij'[d]).join('');
  fs.writeFileSync(file, Array.from({ length: 10000 }, (_, i) => line({ app: 'A', message: `Request ${word(i)} failed after 1234567890 of 0x12345` })).join(''));
  const from = Date.now();
  assert.strictEqual((await old()).length, 500);
  assert.ok(Date.now() - from < 1000, `${Date.now() - from} ms`);
});
