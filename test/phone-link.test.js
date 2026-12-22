const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const { createPhoneLink, probeStatus, classify } = require('../lib/phone-link');

const PHONE = { udid: 'UDID-A', bundleId: 'com.x.Runner' };
const OTHER = { udid: 'UDID-B', bundleId: 'com.x.Runner' };
const flush = () => new Promise((r) => setImmediate(r));

function rig() {
  // hold: devicectl commands of Stop wait for done(). lateKill: a killed launch does not close at once.
  const r = { time: 0, proxies: [], launches: [], terminated: [], lists: 0, probes: [], logs: [], files: {}, processes: [],
    hold: false, held: [], lateKill: false, terminateFails: false, timeouts: [] };
  const spawn = (cmd, args) => {
    assert.strictEqual(cmd, 'iproxy');
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.args = args;
    child.alive = true;
    child.kill = () => { child.alive = false; };
    child.die = () => { child.alive = false; child.emit('close', 1); };
    r.proxies.push(child);
    return child;
  };
  const execFile = (cmd, args, opts, cb) => {
    const file = args.includes('--json-output') ? args[args.indexOf('--json-output') + 1] : null;
    const udid = args[args.indexOf('--device') + 1];
    if (args[3] === 'launch') {
      const launch = { udid, args, done: false,
        ok(pid = 42) { this.done = true; r.files[file] = { result: { process: { processIdentifier: pid } } }; cb(null, '', ''); },
        fail(stderr) { this.done = true; cb(new Error('Command failed'), '', stderr); },
        kill() { this.killed = true; if (!r.lateKill) setImmediate(() => { if (!this.done) this.fail('killed'); }); } };
      r.launches.push(launch);
      return launch;
    }
    let failed = null;
    r.timeouts.push(opts.timeout);
    if (args[3] === 'terminate') {
      r.terminated.push([udid, Number(args[args.indexOf('--pid') + 1])]);
      if (r.terminateFails) failed = new Error('Command failed');
    } else { r.lists += 1; r.files[file] = { result: { runningProcesses: r.processes } }; }
    if (r.hold) r.held.push(() => cb(failed, '', ''));
    else setImmediate(cb, failed, '', '');
    return { kill() {} };
  };
  r.link = createPhoneLink({
    spawn, execFile,
    probe: () => new Promise((resolve) => r.probes.push(resolve)),
    now: () => r.time,
    log: (line) => r.logs.push(line),
    readFile: (file) => JSON.stringify(r.files[file]),
    jsonFile: (name) => `/fake/${name}.json`,
    env: {},
  });
  r.tick = async (want = PHONE) => { r.link.tick(want); await flush(); };
  r.answer = async (result) => { r.probes.shift()(result); await flush(); };
  // One tick and the answer to the probe it sends.
  r.step = async (result, want = PHONE) => { await r.tick(want); assert.strictEqual(r.probes.length, 1, 'a probe is expected'); await r.answer(result); };
  r.state = () => r.link.status().state;
  r.reason = () => r.link.status().reason;
  r.dead = async (times = 3, want = PHONE) => { for (let i = 0; i < times; i += 1) await r.step('dead', want); };
  r.toLaunching = async () => { await r.tick(); await r.dead(); assert.strictEqual(r.state(), 'launching'); };
  r.toReady = async () => { await r.tick(); await r.step('ok'); assert.strictEqual(r.state(), 'ready'); };
  return r;
}

test('desired null: iproxy killed, state off, WDA not touched', async () => {
  const r = rig();
  await r.toReady();
  await r.tick(null);
  assert.strictEqual(r.state(), 'off');
  assert.strictEqual(r.proxies[0].alive, false);
  assert.strictEqual(r.terminated.length + r.lists, 0);
});

test('another udid: starts over for the new phone', async () => {
  const r = rig();
  await r.toReady();
  await r.tick(OTHER);
  assert.strictEqual(r.state(), 'off');
  assert.strictEqual(r.proxies[0].alive, false);
  await r.tick(OTHER);
  assert.deepStrictEqual(r.proxies[1].args, ['-u', 'UDID-B', '8110:8100', '9110:9100']);
});

test('off: no probe before iproxy, a running WDA is reused', async () => {
  const r = rig();
  await r.tick();
  assert.strictEqual(r.proxies.length, 1);
  assert.strictEqual(r.probes.length, 0);
  await r.step('ok');
  assert.strictEqual(r.state(), 'ready');
  assert.strictEqual(r.launches.length, 0);
});

test('off: 3 resets in a row mean launch, a busy WDA does not', async () => {
  const r = rig();
  await r.tick();
  await r.step('timeout');
  await r.dead(2);
  await r.step('timeout');
  await r.dead(2);
  assert.strictEqual(r.launches.length, 0);
  await r.step('dead');
  assert.strictEqual(r.state(), 'launching');
  assert.deepStrictEqual(r.launches[0].args.slice(0, 11), ['devicectl', 'device', 'process', 'launch', '--terminate-existing',
    '--environment-variables', '{"USE_PORT":"8100"}', '--device', 'UDID-A', 'com.x.Runner.xctrunner', '--json-output']);
  assert.ok(r.logs.some((l) => l.includes('passcode')));
});

test('iproxy exited: started again', async () => {
  const r = rig();
  await r.toReady();
  r.proxies[0].die();
  await r.tick();
  assert.strictEqual(r.proxies.length, 2);
  assert.strictEqual(r.probes.length, 0);
  assert.strictEqual(r.state(), 'ready');
});

test('port taken: port-busy, no probe, retry after 10 s', async () => {
  const r = rig();
  await r.tick();
  r.proxies[0].stderr.emit('data', 'Error creating socket for listen port 8110: Address already in use\n');
  assert.strictEqual(r.reason(), 'port-busy');
  assert.strictEqual(r.proxies[0].alive, false);
  r.time = 9999;
  await r.tick();
  assert.strictEqual(r.proxies.length, 1);
  r.time = 10000;
  await r.tick();
  assert.strictEqual(r.proxies.length, 2);
  await r.step('ok');
  assert.strictEqual(r.state(), 'ready');
});

test('iproxy missing: says so', async () => {
  const r = rig();
  await r.tick();
  r.proxies[0].emit('error', new Error('ENOENT'));
  assert.strictEqual(r.reason(), 'no-iproxy');
});

test('launching: probe ok means ready', async () => {
  const r = rig();
  await r.toLaunching();
  await r.step('dead');
  assert.strictEqual(r.state(), 'launching');
  assert.strictEqual(r.launches.length, 1);
  await r.step('ok');
  assert.strictEqual(r.state(), 'ready');
});

test('launching: a failed command gives the reason, retried after 10 s', async () => {
  const r = rig();
  await r.toLaunching();
  r.launches[0].fail('Unable to launch because the device was not, or could not be, unlocked. Locked');
  await flush();
  assert.deepStrictEqual(r.link.status(), { state: 'failed', reason: 'locked', udid: 'UDID-A' });
  r.time = 5000;
  await r.tick();
  assert.strictEqual(r.probes.length, 0);
  r.time = 10000;
  await r.dead(2);
  assert.strictEqual(r.launches.length, 1);
  await r.step('dead');
  assert.strictEqual(r.launches.length, 2);
});

test('reasons from devicectl errors', () => {
  assert.strictEqual(classify('The requested application com.x is not installed.'), 'not-installed');
  assert.strictEqual(classify('its profile has not been explicitly trusted by the user'), 'untrusted');
  assert.strictEqual(classify('A provisioning profile has expired'), 'expired');
  assert.strictEqual(classify('something else'), 'other');
});

test('launching: 90 s passed means timeout', async () => {
  const r = rig();
  await r.toLaunching();
  r.time = 89999;
  await r.step('dead');
  assert.strictEqual(r.state(), 'launching');
  r.time = 90000;
  await r.tick();
  assert.deepStrictEqual(r.link.status(), { state: 'failed', reason: 'timeout', udid: 'UDID-A' });
  assert.strictEqual(r.launches[0].killed, true);
});

test('ready: timeouts never relaunch', async () => {
  const r = rig();
  await r.toReady();
  for (let i = 0; i < 50; i += 1) await r.step('timeout');
  assert.strictEqual(r.state(), 'ready');
  assert.strictEqual(r.launches.length, 0);
});

test('ready: 3 resets in a row relaunch', async () => {
  const r = rig();
  await r.toReady();
  for (const x of ['dead', 'dead', 'timeout', 'dead', 'dead', 'ok', 'dead', 'dead']) await r.step(x);
  assert.strictEqual(r.launches.length, 0);
  await r.step('dead');
  assert.strictEqual(r.state(), 'launching');
  assert.strictEqual(r.launches.length, 1);
});

test('failed: at retry time probe first', async () => {
  const r = rig();
  await r.toLaunching();
  r.launches[0].fail('other');
  await flush();
  r.time = 10000;
  await r.step('timeout');
  assert.strictEqual(r.launches.length, 1);
  r.time = 20000;
  await r.step('ok');
  assert.strictEqual(r.state(), 'ready');
  assert.strictEqual(r.launches.length, 1);
});

test('a late launch result of an older phone is ignored', async () => {
  const r = rig();
  await r.toLaunching();
  r.lateKill = true;
  await r.tick(null);
  assert.strictEqual(r.launches[0].killed, true);
  await r.tick(OTHER);
  await r.dead(4, OTHER);
  assert.strictEqual(r.launches.length, 1, 'no launch while the old one has not closed');
  r.launches[0].fail('Locked');
  await flush();
  await r.step('dead', OTHER);
  assert.strictEqual(r.launches.length, 2);
  await flush();
  assert.deepStrictEqual(r.link.status(), { state: 'launching', reason: null, udid: 'UDID-B' });
});

test('a late probe result of an older phone is ignored', async () => {
  const r = rig();
  await r.tick();
  await r.tick();
  const stale = r.probes.shift();
  await r.tick(OTHER);
  await r.tick(OTHER);
  await r.tick(OTHER);
  stale('ok');
  await flush();
  assert.strictEqual(r.state(), 'off');
  await r.tick(OTHER);
  assert.strictEqual(r.probes.length, 1, 'still one probe in flight');
});

test('stop: terminates the launched pid, kills iproxy', async () => {
  const r = rig();
  await r.toLaunching();
  r.launches[0].ok(77);
  await r.step('ok');
  await r.link.stop();
  assert.deepStrictEqual(r.terminated, [['UDID-A', 77]]);
  assert.strictEqual(r.proxies[0].alive, false);
  assert.strictEqual(r.state(), 'off');
});

test('stop: a reused WDA is found in the process list', async () => {
  const r = rig();
  r.processes = [
    { processIdentifier: 5, executable: 'file:///x/Other.app/Other' },
    { processIdentifier: 9, executable: 'file:///x/WebDriverAgentRunner-Runner.app/WebDriverAgentRunner-Runner' },
  ];
  await r.toReady();
  await r.link.stop();
  assert.deepStrictEqual(r.terminated, [['UDID-A', 9]]);
});

test('stop during a launch: kills it, waits until it closed, then ends WDA', async () => {
  const r = rig();
  r.processes = [{ processIdentifier: 9, executable: 'file:///x/WebDriverAgentRunner-Runner.app/WebDriverAgentRunner-Runner' }];
  await r.toLaunching();
  r.lateKill = true;
  let done = false;
  const stopped = r.link.stop().then(() => { done = true; });
  await flush();
  assert.strictEqual(r.launches[0].killed, true);
  assert.strictEqual(done, false);
  assert.strictEqual(r.lists, 0);
  r.launches[0].fail('killed');
  await stopped;
  assert.deepStrictEqual(r.terminated, [['UDID-A', 9]]);
});

test('stop: every devicectl command gets 8 s', async () => {
  const r = rig();
  r.processes = [{ processIdentifier: 9, executable: 'file:///x/WebDriverAgentRunner-Runner.app/WebDriverAgentRunner-Runner' }];
  await r.toReady();
  await r.link.stop();
  assert.deepStrictEqual(r.timeouts, [8000, 8000]);
});

test('stop: when terminate by pid fails, the process list is used', async () => {
  const r = rig();
  await r.toLaunching();
  r.launches[0].ok(77);
  await r.step('ok');
  r.terminateFails = true;
  await r.link.stop();
  assert.strictEqual(r.lists, 1);
});

test('stop: one operation, everybody waits for it, nothing is started meanwhile', async () => {
  const r = rig();
  await r.toReady();
  r.hold = true;
  const done = [];
  r.link.stop().then(() => done.push('first'));
  r.link.stop().then(() => done.push('second'));
  await flush();
  for (let i = 0; i < 5; i += 1) await r.tick();
  assert.strictEqual(r.proxies.length, 1);
  assert.strictEqual(r.probes.length, 0);
  assert.strictEqual(r.lists, 1);
  assert.deepStrictEqual(done, []);
  r.held.shift()();
  await flush();
  assert.deepStrictEqual(done, ['first', 'second']);
  await r.tick();
  assert.strictEqual(r.proxies.length, 2);
});

test('stop: a WDA that only timed out is ended too', async () => {
  const r = rig();
  await r.tick();
  await r.step('timeout');
  await r.link.stop();
  assert.strictEqual(r.lists, 1);
});

test('a probe answer from a dead iproxy is ignored', async () => {
  const r = rig();
  await r.tick();
  await r.tick();
  const stale = r.probes.shift();
  r.proxies[0].die();
  await r.tick();
  stale('ok');
  await flush();
  assert.strictEqual(r.state(), 'off');
});

test('failed: a timeout at retry time waits 10 s again', async () => {
  const r = rig();
  await r.toLaunching();
  r.launches[0].fail('other');
  await flush();
  r.time = 10000;
  await r.step('timeout');
  r.time = 19999;
  await r.tick();
  assert.strictEqual(r.probes.length, 0);
  r.time = 20000;
  await r.dead();
  assert.strictEqual(r.launches.length, 2);
});

test('refused is not dead: it neither counts nor clears the count', async () => {
  const r = rig();
  await r.tick();
  for (let i = 0; i < 20; i += 1) await r.step('refused');
  assert.strictEqual(r.launches.length, 0);
  await r.dead(2);
  await r.step('refused');
  assert.strictEqual(r.launches.length, 0);
  await r.step('dead');
  assert.strictEqual(r.launches.length, 1);
});

test('iproxy that refuses for 10 s is broken, then started again', async () => {
  const r = rig();
  await r.toReady();
  await r.step('refused');
  r.time = 5000;
  await r.step('dead');
  r.time = 6000;
  await r.step('refused');
  r.time = 15999;
  await r.step('refused');
  assert.strictEqual(r.state(), 'ready');
  r.time = 16000;
  await r.step('refused');
  assert.deepStrictEqual(r.link.status(), { state: 'failed', reason: 'iproxy-broken', udid: 'UDID-A' });
  assert.strictEqual(r.proxies[0].alive, false);
  r.time = 25999;
  await r.tick();
  assert.strictEqual(r.proxies.length, 1);
  r.time = 26000;
  await r.tick();
  assert.strictEqual(r.proxies.length, 2);
  await r.step('dead');
  assert.deepStrictEqual(r.link.status(), { state: 'off', reason: null, udid: 'UDID-A' });
  await r.dead(2);
  assert.strictEqual(r.launches.length, 1);
});

test('iproxy that exits at once 3 times is broken, also when ready', async () => {
  const r = rig();
  await r.toReady();
  const quick = async () => {
    await r.tick();
    const child = r.proxies[r.proxies.length - 1];
    child.stderr.emit('data', 'dyld: Library not loaded');
    r.time += 1999;
    child.die();
  };
  r.proxies[0].die(); // the first quick exit
  await quick();
  r.time += 1;
  await r.tick();
  r.time += 2000; // lived long enough: the count starts over
  r.proxies[r.proxies.length - 1].die();
  await quick();
  await quick();
  assert.strictEqual(r.state(), 'ready');
  await quick();
  assert.deepStrictEqual(r.link.status(), { state: 'failed', reason: 'iproxy-broken', udid: 'UDID-A' });
  assert.ok(r.logs.some((l) => l.includes('Library not loaded')));
  const count = r.proxies.length;
  r.time += 9999;
  await r.tick();
  assert.strictEqual(r.proxies.length, count);
  r.time += 1;
  await r.tick();
  assert.strictEqual(r.proxies.length, count + 1);
});

test('off: a WDA that hung before we started says busy after 60 s', async () => {
  const r = rig();
  await r.tick();
  await r.step('timeout');
  r.time = 59999;
  await r.step('timeout');
  assert.deepStrictEqual(r.link.status(), { state: 'off', reason: null, udid: 'UDID-A' });
  r.time = 60000;
  assert.deepStrictEqual(r.link.status(), { state: 'off', reason: 'busy', udid: 'UDID-A' });
  assert.strictEqual(r.launches.length, 0);
  await r.step('ok');
  assert.deepStrictEqual(r.link.status(), { state: 'ready', reason: null, udid: 'UDID-A' });
});

test('ready: only timeouts for 60 s say busy, ok clears it, nothing is killed', async () => {
  const r = rig();
  await r.toReady();
  await r.step('timeout');
  r.time = 59999;
  await r.step('timeout');
  assert.strictEqual(r.reason(), null);
  r.time = 60000;
  assert.deepStrictEqual(r.link.status(), { state: 'ready', reason: 'busy', udid: 'UDID-A' });
  assert.strictEqual(r.proxies[0].alive, true);
  assert.strictEqual(r.launches.length + r.terminated.length, 0);
  await r.step('ok');
  assert.strictEqual(r.reason(), null);
  r.time = 200000;
  await r.step('timeout');
  assert.strictEqual(r.reason(), null);
});

test('probeStatus: ok, busy, refused, reset', async () => {
  const listen = (s) => new Promise((res) => s.listen(0, '127.0.0.1', () => res(s.address().port)));
  const good = http.createServer((q, s) => s.end('{}'));
  const busy = http.createServer(() => {});
  const reset = net.createServer((c) => c.destroy());
  const [g, b, x] = [await listen(good), await listen(busy), await listen(reset)];
  assert.strictEqual(await probeStatus(g), 'ok');
  assert.strictEqual(await probeStatus(b, 100), 'timeout');
  assert.strictEqual(await probeStatus(x), 'dead');
  good.close(); busy.closeAllConnections(); busy.close(); reset.close();
  assert.strictEqual(await probeStatus(g), 'refused');
});

function mulberry32(a) {
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('random sequences keep the guarantees', async () => {
  const seen = new Set();
  for (let seed = 1; seed <= 400; seed += 1) {
    const rnd = mulberry32(seed);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const r = rig();
    r.hold = true;
    let want = PHONE;
    let onlyTimeouts = false; // since the link became ready
    let resets = 0; // in a row, through the live iproxy
    let stopping = false;
    let stopId = 0;
    const owners = []; // which iproxy each open probe went through
    const trail = [];
    for (let i = 0; i < 300; i += 1) {
      const events = ['tick', 'tick', 'tick', 'tick', 'tick', 'time'];
      if (rnd() < 0.1) events.push('want');
      if (rnd() < 0.04) events.push('stop', 'restart');
      if (r.probes.length) events.push('ok', 'dead', 'timeout', 'refused', 'dead', 'timeout', 'dead', 'dead');
      const open = r.launches.filter((l) => !l.done);
      if (open.length) events.push('launch-ok', 'launch-fail');
      if (r.held.length) events.push('command-done', 'command-done');
      const live = r.proxies.filter((p) => p.alive);
      if (live.length && rnd() < 0.2) events.push('exit', 'port-busy');
      const event = pick(events);
      trail.push(event);
      seen.add(event);
      const launches = r.launches.length;
      const proxies = r.proxies.length;
      const probes = r.probes.length;
      const before = r.state();
      const where = () => `seed ${seed}: ${trail.slice(-12).join(' ')}`;
      let answered = false;
      if (event === 'time') r.time += pick([1000, 1000, 10000, 90000]);
      else if (event === 'want') want = pick([PHONE, OTHER, null]);
      else if (event === 'stop' || event === 'restart') {
        const mine = ++stopId;
        stopping = true;
        r.link.stop().then(() => { if (mine === stopId) stopping = false; });
        if (event === 'stop') want = null;
      }
      else if (event === 'command-done') r.held.shift()();
      else if (event === 'launch-ok') pick(open).ok();
      else if (event === 'launch-fail') pick(open).fail(pick(['Locked', 'not installed', 'boom']));
      else if (event === 'exit') { if (rnd() < 0.5) r.time += 2000; live[0].die(); }
      else if (event === 'port-busy') live[0].stderr.emit('data', 'Address already in use');
      else if (event === 'tick') r.link.tick(want);
      else {
        answered = true;
        const owner = owners.shift();
        if (owner === r.proxies[r.proxies.length - 1] && owner.alive) {
          if (event === 'dead') resets += 1;
          else if (event !== 'refused') resets = 0;
        }
        r.probes.shift()(event);
      }
      await flush();
      if (r.proxies.length > proxies) resets = 0;
      if (r.probes.length > probes - (answered ? 1 : 0)) owners.push(r.proxies[r.proxies.length - 1]);

      assert.ok(r.proxies.filter((p) => p.alive).length <= 1, `two iproxy, ${where()}`);
      assert.ok(r.launches.filter((l) => !l.done && !l.killed).length <= 1, `two launches, ${where()}`);
      if (r.launches.length > launches) {
        assert.ok(event === 'dead' && resets >= 3, `launch after ${resets} resets, ${where()}`);
        resets = 0;
      }
      if (stopping && event === 'tick') {
        assert.strictEqual(r.proxies.length, proxies, `iproxy during Stop, ${where()}`);
        assert.strictEqual(r.probes.length, probes, `probe during Stop, ${where()}`);
        seen.add('tick-during-stop');
      }
      if (before === 'ready' && onlyTimeouts && event !== 'dead') assert.strictEqual(r.launches.length, launches, `launch while busy, ${where()}`);
      if (event === 'tick' && !want && !stopping) {
        assert.strictEqual(r.launches.length, launches, `launch without a phone, ${where()}`);
        assert.strictEqual(r.proxies.filter((p) => p.alive).length, 0, `iproxy without a phone, ${where()}`);
        assert.strictEqual(r.state(), 'off', where());
      }
      if (r.state() !== 'ready' || event === 'ok') onlyTimeouts = true;
      else if (event === 'dead') onlyTimeouts = false;
      if (r.state() === 'ready') seen.add('was-ready');
      if (r.launches.length > 1) seen.add('relaunched');
      if (r.reason() === 'iproxy-broken') seen.add('broken');
    }
  }
  for (const e of ['tick', 'time', 'want', 'ok', 'dead', 'timeout', 'refused', 'stop', 'restart', 'command-done', 'tick-during-stop',
    'launch-ok', 'launch-fail', 'exit', 'port-busy', 'was-ready', 'relaunched', 'broken']) {
    assert.ok(seen.has(e), `never happened: ${e}`);
  }
});
