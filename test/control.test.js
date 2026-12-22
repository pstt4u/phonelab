const test = require('node:test');
const assert = require('node:assert');
const { createControl } = require('../lib/control');
const { createInput, commands } = require('../lib/input');
const { createLives } = require('../lib/life');

const command = (p, body, size) => {
  const list = commands(p, body, size);
  assert.strictEqual(list.length, 1);
  return list[0];
};
const connected = () => {
  const lives = createLives();
  lives.see('ios', 'UDID');
  return lives;
};

function make() {
  const f = { events: [], waiting: [], time: 1000 };
  f.control = createControl({
    ensure: (p) => new Promise((resolve, reject) => f.waiting.push({ p, resolve, reject })),
    emit: (p, on) => f.events.push(`${p} ${on ? 'on' : 'off'}`),
    now: () => f.time,
    silent: 100,
    closed: 20,
  });
  f.tick = () => new Promise(setImmediate);
  return f;
}

test('off + take: taking, then on; a failure goes back to off', async () => {
  const f = make();
  const taken = f.control.take('ios', 'a');
  assert.strictEqual(f.control.held('ios'), false);
  await f.tick();
  f.waiting.shift().resolve('s');
  await taken;
  assert.deepStrictEqual([f.control.view('ios', 'a'), f.control.view('ios', 'b'), f.control.view('android', 'a')], ['me', 'other', null]);
  f.control.release('ios');
  const failed = f.control.take('ios', 'a').catch((e) => e.message);
  await f.tick();
  f.waiting.shift().reject(new Error('nope'));
  assert.strictEqual(await failed, 'nope');
  assert.strictEqual(f.control.held('ios'), false);
  assert.deepStrictEqual(f.events, ['ios on', 'ios off']);
});

test('taking + release: the session that comes later gives no control', async () => {
  const f = make();
  const taken = f.control.take('ios', 'a');
  await f.tick();
  f.control.release('ios');
  f.waiting.shift().resolve('s');
  await taken;
  assert.strictEqual(f.control.held('ios'), false);
  assert.deepStrictEqual(f.events, []);
});

test('the last page that takes control has it, during taking too', async () => {
  const f = make();
  f.control.take('ios', 'a');
  f.control.take('ios', 'b');
  await f.tick();
  assert.strictEqual(f.waiting.length, 1);
  f.waiting.shift().resolve('s');
  await f.tick();
  assert.ok(f.control.owns('ios', 'b'));
  await f.control.take('ios', 'a');
  assert.ok(f.control.owns('ios', 'a') && !f.control.owns('ios', 'b'));
  assert.deepStrictEqual(f.events, ['ios on']);
});

test('a page that asks for nothing any more loses control, another one keeps it', async () => {
  const f = make();
  f.control.take('ios', 'a');
  f.control.take('android', 'b');
  await f.tick();
  f.waiting.splice(0).forEach((w) => w.resolve('s'));
  await f.tick();
  f.time += 90;
  f.control.seen('b');
  f.time += 20;
  f.control.check();
  assert.deepStrictEqual([f.control.held('ios'), f.control.held('android')], [false, true]);
});

test('the last event stream of a page closed: control ends, unless it comes back', async () => {
  const f = make();
  const first = f.control.attach('a');
  f.control.take('ios', 'a');
  await f.tick();
  f.waiting.shift().resolve('s');
  await f.tick();
  first();
  const again = f.control.attach('a');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(f.control.held('ios'), 'a reload of the stream');
  again();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.strictEqual(f.control.held('ios'), false);
});

test('random order: control belongs to the last taker, on and off alternate', async () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    let x = seed;
    const rnd = (n) => { x = (x * 48271) % 2147483647; return x % n; };
    const f = make();
    const last = {};
    for (let step = 0; step < 50; step += 1) {
      const p = rnd(2) ? 'ios' : 'android';
      const page = rnd(2) ? 'a' : 'b';
      const what = rnd(5);
      if (what === 0) { f.control.take(p, page).catch(() => {}); last[p] = page; }
      else if (what === 1) { f.control.release(p); delete last[p]; }
      else if (what === 2 && f.waiting.length) {
        const w = f.waiting.splice(rnd(f.waiting.length), 1)[0];
        if (rnd(3)) w.resolve('s'); else w.reject(new Error('no'));
      } else if (what === 3) f.control.releaseAll(), delete last.ios, delete last.android;
      else await f.tick();
      for (const q of ['ios', 'android']) {
        if (f.control.held(q)) assert.ok(f.control.owns(q, last[q]), `seed ${seed}`);
        const of = f.events.filter((e) => e.startsWith(q));
        of.forEach((e, i) => assert.ok(e.endsWith(i % 2 ? 'off' : 'on'), `seed ${seed}: ${of}`));
        assert.strictEqual(of.length % 2 === 1, f.control.held(q), `seed ${seed}`);
      }
    }
  }
});

test('input: 0..1 become window points, text and buttons per platform', () => {
  const size = { width: 400, height: 800 };
  const [path, data] = command('ios', { type: 'tap', x: 0.5, y: 1 }, size);
  assert.strictEqual(path, '/actions');
  assert.deepStrictEqual(data.actions[0].actions[0], { type: 'pointerMove', duration: 0, x: 200, y: 799, origin: 'viewport' });
  const drag = command('ios', { type: 'drag', x: 0, y: 0, x2: 0.25, y2: 0.5, ms: 400 }, size)[1].actions[0].actions;
  assert.deepStrictEqual(drag[2], { type: 'pointerMove', duration: 400, x: 100, y: 400, origin: 'viewport' });
  // Not "mobile: keys": it presses outer keyboard keys, about a second each.
  assert.deepStrictEqual(command('ios', { type: 'text', text: 'aя😀' }, size), ['/keys', { value: ['a', 'я', '😀'] }]);
  assert.deepStrictEqual(command('ios', { type: 'button', name: 'enter' }, size), ['/keys', { value: ['\n'] }]);
  assert.deepStrictEqual(command('ios', { type: 'button', name: 'delete' }, size), ['/keys', { value: ['\b'] }]);
  // Not "mobile: type": adb would write the text into the Appium log.
  const key = (keycode, metastate) => ['/execute/sync', { script: 'mobile: pressKey', args: [metastate ? { keycode, metastate, source: 257 } : { keycode, source: 257 }] }];
  assert.deepStrictEqual(commands('android', { type: 'text', text: 'aB1!.' }, size), [key(29), key(30, 1), key(8), key(8, 1), key(56)]);
  // Pasted text, and text with a character without a key: the clipboard, whole. /keys would replace the field.
  const pasted = (text) => [['/execute/sync', { script: 'mobile: setClipboard',
    args: [{ content: Buffer.from(text).toString('base64'), contentType: 'plaintext' }] }], key(279)];
  assert.deepStrictEqual(commands('android', { type: 'text', text: 'hi', paste: true }, size), pasted('hi'));
  assert.deepStrictEqual(commands('android', { type: 'text', text: 'aя😀.' }, size), pasted('aя😀.'));
  assert.strictEqual(commands('android', { type: 'text', text: '`~-_=+[{]}\\|;:\'",<.>/? 0)9(@#$%^&*' }, size).filter(([, data]) => data.script !== 'mobile: pressKey').length, 0);
  assert.deepStrictEqual(command('android', { type: 'button', name: 'back' }, size)[1], { script: 'mobile: pressKey', args: [{ keycode: 4, source: 257 }] });
  assert.deepStrictEqual(command('ios', { type: 'button', name: 'home' }, size)[1], { script: 'mobile: pressButton', args: [{ name: 'home' }] });
});

test('input: only the page in control, only valid bodies, one after another', async () => {
  let owner = 'a';
  const sent = [];
  const input = createInput({
    lives: connected(),
    control: { owns: (p, page) => page === owner },
    sessions: { current: () => ({ id: 's1' }) },
    request: async (method, url, body, options) => {
      sent.push({ method, url, body, options });
      return { code: 200, value: { width: 100, height: 100 } };
    },
  });
  assert.strictEqual(await input('ios', 'b', { type: 'tap', x: 0, y: 0 }), 'no-control');
  for (const bad of [null, { type: 'tap', x: 2, y: 0 }, { type: 'text', text: '' }, { type: 'button', name: 'power' }]) {
    assert.strictEqual(await input('ios', 'a', bad), 'failed');
  }
  assert.strictEqual(sent.length, 0);
  const results = Promise.all([input('ios', 'a', { type: 'tap', x: 0, y: 0 }), input('ios', 'a', { type: 'text', text: 'z' })]);
  assert.deepStrictEqual(await results, [null, null]);
  assert.deepStrictEqual(sent.map((s) => s.url), ['/session/s1/window/rect', '/session/s1/actions', '/session/s1/keys']);
  assert.strictEqual(sent[2].options.headers['X-Appium-Is-Sensitive'], 'true');
  const late = input('ios', 'a', { type: 'text', text: 'y' });
  owner = 'b';
  assert.strictEqual(await late, 'no-control', 'taken over while it waited');
  sent.length = 0;
  const tapped = createInput({
    lives: connected(),
    control: { owns: (p, page) => page === owner },
    sessions: { current: () => ({ id: 's1' }) },
    request: async (method, url) => {
      sent.push(url);
      owner = 'a'; // another page takes over while the window size is asked
      return { code: 200, value: { width: 100, height: 100 } };
    },
  })('ios', 'b', { type: 'tap', x: 0, y: 0 });
  assert.strictEqual(await tapped, 'no-control');
  assert.deepStrictEqual(sent, ['/session/s1/window/rect']);
});

test('an open event stream keeps control, however long the page asks for nothing', async () => {
  const f = make();
  f.control.attach('a');
  f.control.take('ios', 'a');
  await f.tick();
  f.waiting.shift().resolve('s');
  await f.tick();
  f.time += 100000;
  f.control.check();
  assert.ok(f.control.held('ios'));
});

test('Give back works for the page that holds the control only', async () => {
  const f = make();
  assert.strictEqual(f.control.giveBack('ios', 'a'), false);
  f.control.take('ios', 'a');
  await f.tick();
  f.waiting.shift().resolve('s');
  await f.tick();
  assert.deepStrictEqual([f.control.giveBack('ios', 'b'), f.control.giveBack('ios', null), f.control.held('ios')], [false, false, true]);
  await f.control.take('ios', 'b');
  assert.strictEqual(f.control.giveBack('ios', 'a'), false, 'the old page lost it');
  assert.deepStrictEqual([f.control.giveBack('ios', 'b'), f.control.held('ios')], [true, false]);
});

test('a stream that comes back gets the whole grace period again', async () => {
  const f = make(); // the grace period is 20 ms
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const first = f.control.attach('a');
  f.control.take('ios', 'a');
  await f.tick();
  f.waiting.shift().resolve('s');
  await f.tick();
  first();
  await wait(12);
  f.control.attach('a')();
  await wait(12);
  assert.ok(f.control.held('ios'), 'the first timer is gone');
  await wait(40);
  assert.strictEqual(f.control.held('ios'), false);
});
