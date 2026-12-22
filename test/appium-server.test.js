const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { createAppiumServer } = require('../lib/appium-server');

const flush = () => new Promise((r) => setImmediate(r));

function rig(options = {}) {
  const r = { prepares: [], procs: [], exits: [] };
  r.server = createAppiumServer({
    prepare: () => new Promise((resolve, reject) => r.prepares.push({ resolve, reject })),
    launch: (port) => {
      const proc = new EventEmitter();
      proc.pid = 100 + r.procs.length;
      proc.port = port;
      proc.signals = [];
      proc.alive = true;
      proc.kill = (signal) => proc.signals.push(signal);
      proc.die = (code = 0) => { proc.alive = false; proc.emit('exit', code); };
      r.procs.push(proc);
      return proc;
    },
    onExit: (code) => r.exits.push(code),
    ...options,
  });
  r.alive = () => r.procs.filter((p) => p.alive);
  r.ready = async (port = 5000) => { r.prepares.shift().resolve(port); await flush(); };
  r.die = async (code) => { r.alive()[0].die(code); await flush(); };
  r.to = async (state) => {
    if (state === 'idle') return;
    r.server.start();
    if (state !== 'preparing') await r.ready();
    if (state === 'stopping') r.server.stop();
    assert.strictEqual(r.server.status, state);
  };
  return r;
}

test('idle: start and restart launch, stop does nothing', async () => {
  for (const button of ['start', 'restart']) {
    const r = rig();
    r.server.stop();
    assert.strictEqual(r.prepares.length, 0);
    r.server[button]();
    assert.strictEqual(r.server.status, 'preparing');
    await r.ready(5001);
    assert.strictEqual(r.server.status, 'running');
    assert.strictEqual(r.server.port, 5001);
  }
});

test('preparing: start and restart keep one launch, stop abandons it', async () => {
  const r = rig();
  await r.to('preparing');
  r.server.start();
  r.server.restart();
  assert.strictEqual(r.prepares.length, 1);
  r.server.stop();
  assert.strictEqual(r.server.status, 'idle');
  await r.ready();
  assert.strictEqual(r.procs.length, 0);
});

test('preparing: stop then start launches only the new attempt', async () => {
  const r = rig();
  await r.to('preparing');
  r.server.stop();
  r.server.start();
  await r.ready(1);
  assert.strictEqual(r.procs.length, 0);
  await r.ready(2);
  assert.deepStrictEqual(r.procs.map((p) => p.port), [2]);
});

test('preparing: a problem or an error leaves it idle', async () => {
  const r = rig();
  r.server.start();
  r.prepares.shift().resolve(null);
  await flush();
  assert.strictEqual(r.server.status, 'idle');
  r.server.start();
  r.prepares.shift().reject(new Error('x'));
  await flush();
  assert.strictEqual(r.server.status, 'idle');
  assert.strictEqual(r.procs.length, 0);
});

test('running: stop sends SIGINT, a crash is not restarted', async () => {
  const r = rig();
  await r.to('running');
  r.server.start();
  assert.strictEqual(r.prepares.length, 0);
  r.server.stop();
  assert.deepStrictEqual(r.procs[0].signals, ['SIGINT']);
  await r.die(0);
  assert.strictEqual(r.server.status, 'idle');
  r.server.start();
  await r.ready();
  await r.die(1);
  assert.strictEqual(r.server.status, 'idle');
  assert.strictEqual(r.server.port, null);
  assert.strictEqual(r.prepares.length, 0);
  assert.deepStrictEqual(r.exits, [0, 1]);
});

test('running: SIGKILL after 5 s', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const r = rig();
  await r.to('running');
  r.server.stop();
  t.mock.timers.tick(4999);
  assert.deepStrictEqual(r.procs[0].signals, ['SIGINT']);
  t.mock.timers.tick(1);
  assert.deepStrictEqual(r.procs[0].signals, ['SIGINT', 'SIGKILL']);
});

test('running: restart ends it and launches again', async () => {
  const r = rig();
  await r.to('running');
  r.server.restart();
  assert.strictEqual(r.server.status, 'stopping');
  assert.strictEqual(r.prepares.length, 0, 'not before the old one is gone');
  await r.die();
  await r.ready(2);
  assert.strictEqual(r.alive()[0].port, 2);
});

test('stopping: the last button wins', async () => {
  for (const [buttons, running] of [[['start'], true], [['restart'], true], [['start', 'stop'], false], [['restart', 'stop'], false], [['stop', 'start'], true]]) {
    const r = rig();
    await r.to('stopping');
    buttons.forEach((b) => r.server[b]());
    assert.strictEqual(r.prepares.length, 0);
    await r.die();
    assert.strictEqual(r.server.status, running ? 'preparing' : 'idle', buttons.join(' '));
  }
});

test('quit wins in every state, and gone waits for the process', async () => {
  for (const state of ['idle', 'preparing', 'running', 'stopping']) {
    const r = rig();
    await r.to(state);
    r.server.restart();
    let gone = false;
    r.server.quit().then(() => { gone = true; });
    r.server.start();
    r.server.restart();
    r.server.stop();
    await flush();
    const running = r.alive().length > 0;
    assert.strictEqual(gone, !running, state);
    if (running) await r.die();
    assert.strictEqual(gone, true, state);
    r.server.start();
    r.server.restart();
    for (const p of r.prepares.splice(0)) p.resolve(9);
    await flush();
    assert.strictEqual(r.alive().length, 0, state);
    assert.strictEqual(r.server.status, 'idle', state);
  }
});

test('a child that never started counts as gone', async () => {
  const r = rig();
  await r.to('running');
  r.procs[0].pid = undefined;
  r.procs[0].emit('error', new Error('ENOENT'));
  assert.strictEqual(r.server.status, 'idle');
});

function mulberry32(a) {
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('random button orders end in what the last button says', async () => {
  const seen = new Set();
  for (let seed = 1; seed <= 500; seed += 1) {
    const rnd = mulberry32(seed);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const r = rig();
    let want = false;
    let quit = false;
    const trail = [];
    const where = () => `seed ${seed}: ${trail.join(' ')}`;
    for (let i = 0; i < 60; i += 1) {
      const events = ['start', 'stop', 'restart'];
      if (rnd() < 0.05) events.push('quit');
      if (r.prepares.length) events.push('ready', 'ready', 'ready', 'no-port');
      if (r.alive().length) events.push('exit', 'exit');
      const event = pick(events);
      trail.push(event);
      seen.add(`${event} ${r.server.status}`);
      if (event === 'start' || event === 'restart') { want = !quit; r.server[event](); }
      else if (event === 'stop') { want = false; r.server.stop(); }
      else if (event === 'quit') { want = false; quit = true; r.server.quit(); }
      else if (event === 'ready') r.prepares.shift().resolve(1);
      else if (event === 'no-port') { const latest = r.prepares.length === 1 && r.server.status === 'preparing'; r.prepares.shift().resolve(null); if (latest) want = false; }
      else { if (r.server.status === 'running') want = false; r.alive()[0].die(); }
      const procs = r.procs.length;
      await flush();
      assert.ok(r.alive().length <= 1, `two Appium, ${where()}`);
      if (quit) assert.strictEqual(r.procs.length, procs, `launch after Quit, ${where()}`);
    }
    // Let everything that is on its way finish.
    for (let i = 0; i < 10; i += 1) {
      r.prepares.splice(0).forEach((p) => p.resolve(1));
      if (r.server.status === 'stopping') r.alive()[0].die();
      await flush();
    }
    assert.strictEqual(r.server.status, want ? 'running' : 'idle', where());
    assert.strictEqual(r.alive().length, want ? 1 : 0, where());
  }
  for (const e of ['start idle', 'stop idle', 'restart idle', 'start preparing', 'stop preparing', 'restart preparing', 'start running',
    'stop running', 'restart running', 'exit running', 'start stopping', 'stop stopping', 'restart stopping', 'exit stopping',
    'quit idle', 'quit preparing', 'quit running', 'quit stopping', 'ready preparing', 'no-port preparing']) {
    assert.ok(seen.has(e), `never happened: ${e}`);
  }
});
