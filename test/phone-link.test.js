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
    hold: false, held: [], lateKill: false, terminateFails: false, listFails: false, timeouts: [], removed: [], dir: [] };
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
      launch.fail = function fail(stderr) { this.done = true; cb(Object.assign(new Error('Command failed'), { killed: !!this.killed }), '', stderr); };
      r.launches.push(launch);
      r.onSend?.(udid);
      return launch;
    }
    let failed = null;
    r.timeouts.push(opts.timeout);
    if (args[3] === 'terminate') {
      r.terminated.push([udid, Number(args[args.indexOf('--pid') + 1])]);
      r.onTerminate?.(udid, r.terminated.at(-1)[1]);
      if (r.terminateFails) failed = new Error('Command failed');
    } else {
      // The list that every launch reads first is not counted.
      if (String(file).includes('wda-before')) r.before = [...r.processes];
      else r.lists += 1;
      r.files[file] = { result: { runningProcesses: r.processesOf ? r.processesOf(udid) : r.processes } };
      if (r.listFails) failed = new Error('Command failed');
    }
    if (r.holdBefore && String(file).includes('wda-before')) r.heldBefore = () => cb(failed, '', '');
    else if (r.hold && !String(file).includes('wda-before')) r.held.push(() => cb(failed, '', ''));
    else setImmediate(cb, failed, '', '');
    return { kill() {} };
  };
  r.make = () => createPhoneLink({
    spawn, execFile,
    writeFile: (file, text) => { r.files[file] = JSON.parse(text); },
    probe: (check) => new Promise((resolve) => { r.checked = check; r.probes.push(resolve); }),
    now: () => r.time,
    log: (line) => r.logs.push(line),
    readFile: (file) => JSON.stringify(r.files[file]),
    jsonFile: (name) => `/fake/${name}.json`,
    env: {},
    onLaunch: () => { r.renewed = (r.renewed || 0) + 1; },
    removeFile: (file) => { r.removed.push(file); delete r.files[file]; },
    listDir: () => r.dir,
  });
  r.link = r.make();
  r.record = () => (r.files['/fake/wda-launched.json'] || {}).launched;
  // Twice: a launch reads the list of processes before it is sent.
  r.tick = async (want = PHONE) => { r.link.tick(want); await flush(); await flush(); };
  r.answer = async (result) => { r.probes.shift()(result); await flush(); await flush(); };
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

test('untrusted: the iPhone is asked, but nothing is launched again until Retry', async () => {
  const r = rig();
  const refuse = async () => { r.launches.at(-1).fail('its profile has not been explicitly trusted by the user'); await flush(); };
  await r.toLaunching();
  await refuse();
  assert.strictEqual(r.reason(), 'untrusted');
  let asked = 0;
  for (let i = 0; i < 120; i += 1) {
    r.time += 1000;
    await r.tick();
    if (r.probes.length) { asked += 1; await r.answer('dead'); }
  }
  assert.ok(asked >= 10, String(asked));
  assert.strictEqual(r.launches.length, 1);
  assert.strictEqual(r.reason(), 'untrusted');
  assert.ok(r.logs.at(-1).endsWith('Waiting for Retry or Check again on the page.'), r.logs.at(-1));
  // Retry launches once, and an answer that is still no keeps it quiet again.
  r.link.retry();
  await r.tick();
  await r.step('dead');
  assert.strictEqual(r.launches.length, 2);
  await refuse();
  r.time += 60000;
  for (let i = 0; i < 5; i += 1) { await r.tick(); if (r.probes.length) await r.answer('dead'); r.time += 10000; }
  assert.strictEqual(r.launches.length, 2);
  // Started by hand on the phone: that is seen.
  await r.step('ok');
  assert.strictEqual(r.state(), 'ready');
});

test('untrusted: a failure of iproxy does not bring the launches back', async () => {
  const no = 'its profile has not been explicitly trusted by the user';
  const wait = async (r, times, answer) => { for (let i = 0; i < times; i += 1) { r.time += 1000; await r.tick(); if (r.probes.length) await r.answer(answer); } };
  const failures = {
    'port-busy': async (r) => { r.proxies.at(-1).stderr.emit('data', 'Error creating socket for listen port 8110: Address already in use\n'); },
    'no-iproxy': async (r) => { r.proxies.at(-1).emit('error', new Error('ENOENT')); },
    'iproxy-broken': async (r) => { for (let i = 0; i < 4 && r.reason() !== 'iproxy-broken'; i += 1) { r.proxies.at(-1).die(); await r.tick(); } },
    refused: async (r) => { r.time += 10000; await wait(r, 25, 'refused'); },
  };
  for (const [name, breaks] of Object.entries(failures)) {
    const r = rig();
    await r.toLaunching();
    r.launches[0].fail(no);
    await flush();
    await breaks(r);
    assert.strictEqual(r.reason(), name === 'refused' ? 'iproxy-broken' : name, name);
    await wait(r, 60, 'dead');
    assert.strictEqual(r.reason(), 'untrusted', name);
    assert.strictEqual(r.launches.length, 1, name);
    r.link.retry();
    await r.tick();
    await r.step('dead');
    assert.strictEqual(r.launches.length, 2, name);
  }
  // iproxy fails first, while the launch is on its way.
  const r = rig();
  await r.toLaunching();
  await failures['port-busy'](r);
  r.launches[0].fail(no);
  await flush();
  assert.strictEqual(r.reason(), 'port-busy');
  await wait(r, 60, 'dead');
  assert.deepStrictEqual([r.reason(), r.launches.length], ['untrusted', 1]);
});

test('untrusted: a refusal that comes late is told all the same, whatever the state is by then', async () => {
  const no = 'its profile has not been explicitly trusted by the user';
  // iproxy failed and works again before the refusal.
  const a = rig();
  await a.toLaunching();
  a.proxies.at(-1).stderr.emit('data', 'Error creating socket for listen port 8110: Address already in use\n');
  a.time += 10000;
  await a.tick();
  await a.step('dead');
  assert.strictEqual(a.state(), 'off');
  a.launches[0].fail(no);
  await flush();
  // An older WDA answered before the refusal, and is gone after it.
  const b = rig();
  await b.toLaunching();
  await b.step('ok');
  b.launches[0].fail(no);
  await flush();
  assert.strictEqual(b.state(), 'ready');
  for (const r of [a, b]) {
    for (let i = 0; i < 40; i += 1) { r.time += 1000; await r.tick(); if (r.probes.length) await r.answer('dead'); }
    assert.deepStrictEqual([r.state(), r.reason(), r.launches.length], ['failed', 'untrusted', 1]);
    r.link.retry();
    await r.tick();
    await r.step('dead');
    assert.strictEqual(r.launches.length, 2);
  }
});

test('untrusted: the phone plugged in again is tried again', async () => {
  const r = rig();
  await r.toLaunching();
  r.launches[0].fail('its profile has not been explicitly trusted by the user');
  await flush();
  await r.tick(null);
  await r.toLaunching();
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

const RUNNER = 'file:///x/WebDriverAgentRunner-Runner.app/WebDriverAgentRunner-Runner';
const OTHER_APP = { processIdentifier: 5, executable: 'file:///x/Other.app/Other' };
const runner = (pid) => ({ processIdentifier: pid, executable: RUNNER });
// A link that launched its WDA and reached it.
async function launched(r, pid) {
  await r.toLaunching();
  r.launches[0].ok(pid);
  await r.step('ok');
}

test('stop: a WDA that PhoneLab did not launch is left alone', async () => {
  const r = rig();
  r.processes = [OTHER_APP, runner(9)];
  await r.toReady();
  await r.link.stop();
  assert.deepStrictEqual([r.terminated, r.lists], [[], 0]);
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
  r.processes = [...r.processes, runner(77)];
  r.launches[0].fail('killed');
  await stopped;
  assert.deepStrictEqual(r.terminated, [['UDID-A', 77]], '9 was there before the launch');
});

test('stop: every devicectl command gets 8 s', async () => {
  const r = rig();
  r.processes = [runner(9)];
  await launched(r, 9);
  r.terminateFails = true;
  await r.link.stop();
  assert.deepStrictEqual(r.timeouts, [8000, 8000, 8000, 8000]);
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
  await launched(r, 9);
  r.hold = true;
  const done = [];
  r.link.stop().then(() => done.push('first'));
  r.link.stop().then(() => done.push('second'));
  await flush();
  for (let i = 0; i < 5; i += 1) await r.tick();
  assert.strictEqual(r.proxies.length, 1);
  assert.strictEqual(r.probes.length, 0);
  assert.strictEqual(r.terminated.length, 1);
  assert.deepStrictEqual(done, []);
  r.held.shift()();
  await flush();
  assert.deepStrictEqual(done, ['first', 'second']);
  await r.tick();
  assert.strictEqual(r.proxies.length, 2);
});

test('stop: a WDA that only timed out is not ours either', async () => {
  const r = rig();
  r.processes = [runner(9)];
  await r.tick();
  await r.step('timeout');
  await r.link.stop();
  assert.deepStrictEqual([r.terminated, r.lists], [[], 0]);
});

test('stop: by pid fails, only the same pid of the list is ended', async () => {
  const r = rig();
  await launched(r, 77);
  r.terminateFails = true;
  r.processes = [OTHER_APP, runner(9)];
  await r.link.stop();
  assert.deepStrictEqual(r.terminated, [['UDID-A', 77]], 'another WDA is not ours');
  assert.deepStrictEqual(r.record(), {}, 'ours is gone');
});

test('the record: a new server ends what a killed one left, after looking it up', async () => {
  const r = rig();
  await launched(r, 77);
  assert.deepStrictEqual(r.record(), { 'UDID-A': 77 });
  r.processes = [OTHER_APP, runner(77)];
  await r.make().stop();
  assert.deepStrictEqual([r.lists, r.terminated], [1, [['UDID-A', 77]]]);
  assert.deepStrictEqual(r.record(), {});
});

test('the record: a pid that is no WDA of the list any more is not ended', async () => {
  const r = rig();
  await launched(r, 77);
  r.processes = [{ ...OTHER_APP, processIdentifier: 77 }, runner(9)];
  await r.make().stop();
  assert.deepStrictEqual([r.lists, r.terminated], [1, []]);
  assert.deepStrictEqual(r.record(), {});
});

test('the record: the entry of an unplugged phone stays until it is there again', async () => {
  const r = rig();
  await launched(r, 77);
  r.terminateFails = true;
  r.listFails = true;
  await r.link.stop();
  assert.deepStrictEqual(r.record(), { 'UDID-A': 77 });
  r.terminateFails = false;
  r.listFails = false;
  r.terminated.length = 0;
  await r.link.stop();
  assert.deepStrictEqual(r.terminated, [['UDID-A', 77]]);
  assert.deepStrictEqual(r.record(), {});
});

test('a launch that ended with an error and was not killed by us is not ours, whatever it says', async () => {
  for (const said of ['the application is not installed', 'some error nobody knows', 'killed']) {
    const r = rig();
    r.processes = [runner(9)];
    await r.toLaunching();
    assert.deepStrictEqual(r.record(), {}, 'no pid, no record');
    r.launches[0].fail(said);
    // Somebody else starts one at that moment.
    r.processes = [runner(9), runner(31)];
    await flush();
    assert.deepStrictEqual(r.record(), {}, said);
    await r.link.stop();
    assert.deepStrictEqual([r.terminated, r.lists], [[], 0], said);
  }
});

test('a launch that was cut off by Stop is ours: found by the list', async () => {
  const r = rig();
  await r.toLaunching();
  r.processes = [runner(9)];
  await r.link.stop();
  assert.deepStrictEqual(r.terminated, [['UDID-A', 9]]);
});

// The launch runs into the 90 s limit; "after" is what runs on the phone then.
async function overLimit(before, after) {
  const r = rig();
  r.processes = before;
  await r.toLaunching();
  r.processes = after;
  r.time += 90000;
  await r.tick();
  await flush();
  assert.strictEqual(r.state(), 'failed');
  assert.strictEqual(r.lists, 1, 'read once');
  return r;
}

test('after the 90 s limit a WDA that was not there before is ours by its pid', async () => {
  const r = await overLimit([runner(9)], [runner(9), runner(31)]);
  assert.deepStrictEqual(r.record(), { 'UDID-A': 31 });
  r.processes = [runner(9), runner(31)];
  await r.link.stop();
  assert.deepStrictEqual(r.terminated, [['UDID-A', 31]]);
});

test('after the 90 s limit with no new WDA the entry is dropped', async () => {
  for (const after of [[runner(9)], [OTHER_APP], [runner(31), runner(32)]]) {
    const r = await overLimit([runner(9)], after);
    assert.deepStrictEqual(r.record(), {});
    await r.link.stop();
    assert.deepStrictEqual(r.terminated, []);
  }
});

test('Stop while the list before a launch is read: nothing is launched', async () => {
  const r = rig();
  r.holdBefore = true;
  await r.tick();
  await r.dead();
  assert.deepStrictEqual([r.state(), r.launches.length, r.record()], ['launching', 0, undefined]);
  let done = false;
  const stopped = r.link.stop().then(() => { done = true; });
  await flush();
  assert.strictEqual(done, false, 'waits for the command');
  r.heldBefore();
  await stopped;
  assert.deepStrictEqual([r.launches.length, r.terminated], [0, []]);
});

// Turns of the event loop until the condition holds.
async function until(done, what) {
  for (let i = 0; i < 100 && !done(); i += 1) await flush();
  assert.ok(done(), what);
}

// The launch is decided on, the list before it is not read yet. r.heldBefore() lets it arrive.
async function beforeList(r, first = async () => { await r.tick(); await r.dead(); }) {
  r.holdBefore = true;
  await first();
  assert.deepStrictEqual([r.state(), r.launches.length], ['launching', 0]);
}

async function listArrives(r) {
  r.holdBefore = false;
  r.heldBefore();
  await flush();
  await flush();
}

test('the list before a launch: a probe that says ok, or busy, in the meantime means nothing is sent', async () => {
  for (const [answer, state] of [['ok', 'ready'], ['timeout', 'off']]) {
    const r = rig();
    await beforeList(r);
    await r.step(answer);
    assert.strictEqual(r.state(), state, answer);
    await listArrives(r);
    assert.deepStrictEqual([r.launches.length, r.record(), r.renewed, r.state()], [0, {}, undefined, state], answer);
    // Dead later: one launch.
    await r.dead();
    assert.strictEqual(r.launches.length, 1, answer);
  }
});

test('the list before a launch: a probe that says dead changes nothing, the launch is sent once', async () => {
  const r = rig();
  await beforeList(r);
  await r.dead(4);
  await listArrives(r);
  assert.deepStrictEqual([r.launches.length, r.renewed], [1, 1]);
});

test('the list before a launch: Retry on a busy WDA still launches, on one that answers ok it does not', async () => {
  for (const [answer, count] of [['timeout', 1], ['ok', 0]]) {
    const r = rig();
    await r.toReady();
    r.link.retry();
    await beforeList(r, async () => { await r.tick(); await r.step('timeout'); });
    await r.step(answer);
    await listArrives(r);
    assert.strictEqual(r.launches.length, count, answer);
  }
});

test('the list before a launch: nothing is sent after the 90 s limit, another phone, unplugged or Retry', async () => {
  const events = {
    limit: async (r) => { r.time += 90000; await r.tick(); },
    other: (r) => r.tick(OTHER),
    unplugged: (r) => r.tick(null),
    retry: async (r) => r.link.retry(),
    kill: async (r) => r.link.kill(),
  };
  for (const [name, event] of Object.entries(events)) {
    const r = rig();
    await beforeList(r);
    await event(r);
    await listArrives(r);
    assert.deepStrictEqual([r.launches.length, r.record()], [0, {}], name);
  }
});

test('a launch ended by the limit of execFile, ready meanwhile: no entry without a pid', async () => {
  for (const [fresh, record] of [[[], {}], [[runner(31)], { 'UDID-A': 31 }]]) {
    const r = rig();
    r.processes = [runner(9)];
    await r.toLaunching();
    await r.step('ok');
    r.processes = [runner(9), ...fresh];
    r.launches[0].killed = true; // by execFile itself
    r.launches[0].fail('');
    await until(() => r.lists === 1, 'the list is read');
    await flush();
    assert.deepStrictEqual([r.record(), r.state()], [record, 'ready']);
    await r.link.stop();
    assert.deepStrictEqual(r.terminated, fresh.map((p) => ['UDID-A', p.processIdentifier]));
  }
});

test('a launch cut off by another phone, unplugged or Retry leaves no entry without a pid', async () => {
  for (const event of [(r) => r.tick(OTHER), (r) => r.tick(null), async (r) => r.link.retry()]) {
    const r = rig();
    r.processes = [runner(9)];
    await r.toLaunching();
    await event(r);
    await until(() => r.lists === 1, 'the list is read');
    await flush();
    assert.deepStrictEqual(r.record(), {});
    await r.link.stop();
    assert.deepStrictEqual(r.terminated, []);
  }
});

test('the end of the server during a launch: no list is read, the pid of the one before stays on record', async () => {
  for (const older of [null, 77]) {
    const r = rig();
    if (older) {
      await launched(r, older);
      await r.dead();
    } else await r.toLaunching();
    r.link.kill();
    await flush();
    await flush();
    assert.deepStrictEqual([r.record(), r.lists], [older ? { 'UDID-A': 77 } : {}, 0]);
  }
});

test('a renewal while Stop reads the list: nothing is ended and nothing comes back', async () => {
  for (const fails of [false, true]) {
    const r = rig();
    await launched(r, 77);
    r.terminateFails = true;
    r.processes = [runner(77)];
    r.hold = true;
    r.listFails = fails;
    const stopped = r.link.stop();
    await until(() => r.held.length === 1, 'terminate');
    r.held.shift()();
    await until(() => r.held.length === 1, 'the list');
    r.link.forget('UDID-A');
    r.held.shift()();
    await stopped;
    assert.deepStrictEqual([r.terminated.length, r.record()], [1, {}]);
  }
});

test('a renewal while Stop ends the WDA of the list, which fails: the entry does not come back', async () => {
  const r = rig();
  await launched(r, 77);
  r.terminateFails = true;
  r.processes = [runner(77)];
  r.hold = true;
  const stopped = r.link.stop();
  for (const what of ['terminate', 'the list']) {
    await until(() => r.held.length === 1, what);
    r.held.shift()();
  }
  await until(() => r.held.length === 1, 'terminate again');
  r.link.forget('UDID-A');
  r.held.shift()();
  await stopped;
  assert.deepStrictEqual(r.record(), {});
});

test('the lists of processes are removed once read, also when the command failed or the server ends', async () => {
  const lists = (r) => r.removed.filter((f) => !f.includes('wda-launch.')).map((f) => f.slice('/fake/'.length));
  for (const fails of [false, true]) {
    const r = rig();
    r.listFails = fails;
    await r.toLaunching();
    r.time = 90000;
    await r.tick();
    await until(() => r.removed.length === (fails ? 2 : 3), 'removed');
    assert.deepStrictEqual(lists(r), fails ? ['wda-before-UDID-A.json'] : ['wda-before-UDID-A.json', 'wda-after-UDID-A.json']);
    r.removed.length = 0;
    await r.link.stop();
  }
  const r = rig();
  await launched(r, 77);
  r.terminateFails = true;
  r.removed.length = 0;
  await r.link.stop();
  assert.deepStrictEqual(lists(r), ['wda-processes-UDID-A.json']);
  const k = rig();
  await beforeList(k);
  k.link.kill();
  assert.deepStrictEqual(lists(k), ['wda-before-UDID-A.json']);
});

test('the lists an older run left are removed at the first tick, other files are not', async () => {
  const r = rig();
  r.dir = ['wda-before-X.json', 'wda-after-X.json', 'wda-processes-X.json', 'wda-launched.json', 'wda-launch.json', 'devices.json', 'children.json'];
  assert.deepStrictEqual(r.removed, [], 'a second server gets no tick');
  await r.tick(null);
  await r.tick(null);
  assert.deepStrictEqual(r.removed, ['/fake/wda-before-X.json', '/fake/wda-after-X.json', '/fake/wda-processes-X.json']);
});

test('a renewal drops the entry', async () => {
  const r = rig();
  await launched(r, 77);
  r.link.forget('UDID-A');
  await r.link.stop();
  assert.deepStrictEqual([r.terminated, r.record()], [[], {}]);
});

test('retry: a healthy WDA is left alone', async () => {
  const r = rig();
  await r.toReady();
  r.link.retry();
  await r.tick();
  assert.strictEqual(r.proxies.length, 2, 'a new iproxy');
  await r.step('ok');
  assert.deepStrictEqual([r.state(), r.launches.length, r.terminated.length], ['ready', 0, 0]);
});

test('retry: a WDA that is busy or gone is launched again at once', async () => {
  for (const answer of ['timeout', 'dead']) {
    const r = rig();
    await r.toReady();
    r.link.retry();
    await r.tick();
    await r.step(answer);
    assert.deepStrictEqual([r.state(), r.launches.length], ['launching', 1], answer);
  }
});

test('retry: an iproxy that does not listen yet says nothing about the WDA', async () => {
  const r = rig();
  await r.toReady();
  r.link.retry();
  await r.tick();
  await r.step('refused');
  assert.strictEqual(r.launches.length, 0);
  await r.step('timeout');
  assert.strictEqual(r.launches.length, 1);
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

test('probeStatus: a WDA that iOS does not let act any more is told only when asked, and only when proven', async (t) => {
  // As WDA 17.6.1 answers on iOS 27.3 after the cable was out.
  const LOST = { '/wda/activeAppInfo': [200, { name: 'unknown', pid: 0, bundleId: 'local.pid.0' }], '/screenshot': [500, { error: 'unable to capture screen',
    message: 'Error Domain=XCTDaemonErrorDomain Code=41 "Not authorized for performing UI testing actions."' }] };
  let answers;
  let asked = [];
  const wda = http.createServer((q, s) => {
    asked.push(q.url);
    const [code, value] = answers[q.url] || [200, {}];
    if (code === null) return;
    s.writeHead(code).end(typeof value === 'string' ? value : JSON.stringify({ value }));
  });
  const port = await new Promise((res) => wda.listen(0, '127.0.0.1', () => res(wda.address().port)));
  t.after(() => { wda.closeAllConnections(); wda.close(); });
  const probe = async (a, check = true) => { answers = a; asked = []; return [await probeStatus(port, 200, check), asked.length]; };
  assert.deepStrictEqual(await probe(LOST), ['unauthorized', 3]);
  assert.deepStrictEqual(await probe(LOST, false), ['ok', 1]);
  // An app in front is enough: no picture is taken.
  assert.deepStrictEqual(await probe({ ...LOST, '/wda/activeAppInfo': [200, { pid: 37, bundleId: 'com.apple.springboard' }] }), ['ok', 2]);
  // A picture is proof of the right. What tells nothing is a WDA that does not get to its answer.
  assert.deepStrictEqual(await probe({ ...LOST, '/screenshot': [200, '{"value":"iVBO"}'] }), ['ok', 3]);
  for (const shot of [[500, { error: 'x', message: 'timed out' }], [500, { message: { toString: 1 } }], [500, 'no JSON'], [200, 'iVBO'], [500, null], [null]]) {
    assert.deepStrictEqual(await probe({ ...LOST, '/screenshot': shot }), ['timeout', 3], JSON.stringify(shot));
  }
  for (const front of [[200, 'no JSON'], [404, null], [null]]) assert.deepStrictEqual(await probe({ ...LOST, '/wda/activeAppInfo': front }), ['timeout', 2], JSON.stringify(front));
  for (const front of [null, { pid: { toString: 1 } }]) assert.deepStrictEqual(await probe({ ...LOST, '/wda/activeAppInfo': [200, front] }), ['ok', 2], JSON.stringify(front));
  assert.deepStrictEqual(await probe({ ...LOST, '/status': [500, {}] }), ['timeout', 1]);
});

test('unauthorized: launched anew at once, and what the old one says meanwhile changes nothing', async () => {
  const r = rig();
  await r.tick();
  await r.step('unauthorized');
  assert.deepStrictEqual([r.state(), r.launches.length], ['launching', 1]);
  await r.step('unauthorized');
  assert.deepStrictEqual([r.state(), r.launches.length], ['launching', 1]);
  r.launches[0].ok();
  await r.step('ok');
  assert.strictEqual(r.state(), 'ready');
});

test('unauthorized: looked for until the link is ready, and again after any gap in the answers', async () => {
  const r = rig();
  await r.toReady();
  assert.strictEqual(r.checked, true);
  await r.step('ok');
  assert.strictEqual(r.checked, false);
  for (const gap of ['dead', 'timeout', 'refused']) {
    await r.step(gap);
    await r.step('ok');
    assert.strictEqual(r.checked, true, gap);
    await r.step('ok');
    assert.strictEqual(r.checked, false, gap);
  }
  // Also when the check itself met the break.
  r.time += 5000;
  r.link.suspect();
  await r.step('dead');
  await r.step('unauthorized');
  assert.strictEqual(r.checked, true);
  assert.deepStrictEqual([r.state(), r.launches.length], ['launching', 1]);
  // Unplugged and plugged in again.
  const other = rig();
  await other.toReady();
  await other.tick(null);
  await other.tick();
  await other.step('ok');
  assert.strictEqual(other.checked, true);
});

test('unauthorized: a check that told nothing is not ready, and in a ready link it is made again after 5 s', async () => {
  const r = rig();
  await r.tick();
  await r.step('timeout');
  assert.deepStrictEqual([r.state(), r.launches.length], ['off', 0]);
  await r.step('ok');
  assert.deepStrictEqual([r.state(), r.checked], ['ready', true]);
  await r.step('timeout');
  await r.step('timeout');
  assert.deepStrictEqual([r.state(), r.checked], ['ready', true]);
  await r.step('ok');
  assert.strictEqual(r.checked, false, 'not at once');
  r.time += 5000;
  await r.step('timeout');
  assert.strictEqual(r.checked, true, 'an ok without a check does not end the doubt');
  r.time += 5000;
  await r.step('unauthorized');
  assert.deepStrictEqual([r.checked, r.state(), r.launches.length], [true, 'launching', 1]);
  // While the launch waits, for a passcode for example, the old WDA makes nothing of it ready.
  for (const said of ['timeout', 'unauthorized', 'timeout']) { await r.step(said); assert.strictEqual(r.state(), 'launching', said); }
  assert.strictEqual(r.launches.length, 1);
});

test('unauthorized: looked for after a sign from outside, and with a new iproxy', async () => {
  const r = rig();
  await r.toReady();
  r.time += 5000;
  r.link.suspect();
  assert.strictEqual(r.state(), 'ready'); // a sign is no proof
  await r.step('ok');
  assert.strictEqual(r.checked, true);
  await r.step('ok');
  assert.strictEqual(r.checked, false);
  // However often it is told, one check in 5 s.
  r.link.suspect();
  await r.step('ok');
  assert.strictEqual(r.checked, false);
  r.time += 5000;
  await r.step('ok');
  assert.strictEqual(r.checked, true);
  // It ends while a probe is out, whose answer is not used any more.
  await r.tick();
  r.time += 5000;
  r.proxies.at(-1).die();
  await r.answer('dead');
  await r.tick();
  await r.step('ok');
  assert.strictEqual(r.checked, true);
});

test('unauthorized: Retry replaces such a WDA, a developer that is not trusted is not asked about again', async () => {
  const r = rig();
  await r.toReady();
  r.link.retry();
  await r.tick();
  await r.step('unauthorized');
  assert.strictEqual(r.launches.length, 1);
  r.launches[0].fail('invalid code signature, not trusted');
  await flush();
  assert.strictEqual(r.reason(), 'untrusted');
  // A check that told nothing does not bring the alert back either.
  for (const said of ['unauthorized', 'timeout', 'unauthorized']) {
    r.time += 10000;
    await r.step(said);
    assert.deepStrictEqual([r.reason(), r.launches.length], ['untrusted', 1], said);
  }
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
      if (r.probes.length) events.push('ok', 'dead', 'timeout', 'refused', 'dead', 'timeout', 'dead', 'dead', ...(rnd() < 0.2 ? ['unauthorized'] : []));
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
      await flush();
      if (r.proxies.length > proxies) resets = 0;
      if (r.probes.length > probes - (answered ? 1 : 0)) owners.push(r.proxies[r.proxies.length - 1]);

      assert.ok(r.proxies.filter((p) => p.alive).length <= 1, `two iproxy, ${where()}`);
      assert.ok(r.launches.filter((l) => !l.done && !l.killed).length <= 1, `two launches, ${where()}`);
      if (r.launches.length > launches) {
        assert.ok((event === 'dead' && resets >= 3) || event === 'unauthorized', `launch after ${resets} resets, ${where()}`);
        resets = 0;
      }
      if (stopping && event === 'tick') {
        assert.strictEqual(r.proxies.length, proxies, `iproxy during Stop, ${where()}`);
        assert.strictEqual(r.probes.length, probes, `probe during Stop, ${where()}`);
        seen.add('tick-during-stop');
      }
      if (before === 'ready' && onlyTimeouts && event !== 'dead' && event !== 'unauthorized') assert.strictEqual(r.launches.length, launches, `launch while busy, ${where()}`);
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
  for (const e of ['tick', 'time', 'want', 'ok', 'unauthorized', 'dead', 'timeout', 'refused', 'stop', 'restart', 'command-done', 'tick-during-stop',
    'launch-ok', 'launch-fail', 'exit', 'port-busy', 'was-ready', 'relaunched', 'broken']) {
    assert.ok(seen.has(e), `never happened: ${e}`);
  }
});

test('a launch that failed gives the older entry back: its pid is looked up before it is ended', async () => {
  const r = rig();
  await r.toLaunching();
  r.launches[0].ok(77);
  await flush();
  await r.step('ok');
  // The phone was started over, and is locked. 77 is something else now.
  await r.dead();
  assert.strictEqual(r.launches.length, 2);
  r.launches[1].fail('Unable to launch because the device was not, or could not be, unlocked. Locked');
  await flush();
  assert.strictEqual(r.reason(), 'locked');
  await r.link.stop();
  assert.deepStrictEqual([r.lists, r.terminated], [1, []]);
});

// The table of R3. A launch ends in one of these ways; "told" is the pid that it names.
const ENDS = {
  'by itself, well': async (r, told) => { r.launches.at(-1).ok(told); },
  'by itself, with an error': async (r) => { r.launches.at(-1).fail('boom'); },
  'the 90 s limit': async (r) => { r.time += 90000; await r.tick(); },
  Stop: async (r) => { r.link.stop(); },
  'another phone': async (r) => { await r.tick(OTHER); },
  unplugged: async (r) => { await r.tick(null); },
  Retry: async (r) => { r.link.retry(); },
};
const ROWS = [
  // told, before, after (null: unreadable), ended by Stop
  { told: 77, before: [], after: [], ended: [77] },
  { told: 77, before: null, after: [9], ended: [77] },
  { before: [9], after: [9, 77], ended: [77] },
  { before: [9], after: [9], ended: [] },
  { before: [], after: [9], ended: [9] },
  { before: null, after: [9], ended: [] },
  { before: [9], after: [77, 78], ended: [] },
  { before: [9], after: null, ended: [] },
];

test('R3: whose WDA it is, for every row of the table and every end of a launch', async () => {
  for (const [name, finish] of Object.entries(ENDS)) {
    for (const row of ROWS) {
      // A launch that tells a pid does it by ending well.
      if (row.told && name !== 'by itself, well') continue;
      const what = `${name}: ${JSON.stringify(row)}`;
      const r = rig();
      const show = (pids) => { r.listFails = pids === null; r.processes = (pids || []).map(runner); };
      show(row.before);
      r.holdBefore = true;
      await r.tick();
      await r.dead();
      r.holdBefore = false;
      r.heldBefore();
      await flush();
      await flush();
      assert.strictEqual(r.launches.length, 1, what);
      show(row.after);
      await finish(r, row.told || null);
      for (let i = 0; i < 5; i += 1) await flush();
      // What the phone has when Stop looks.
      show(row.told ? [row.told] : row.after);
      await r.link.stop();
      // A launch that failed by itself started nothing: what is new is of somebody else.
      assert.deepStrictEqual(r.terminated.map(([, pid]) => pid), name === 'by itself, with an error' ? [] : row.ended, what);
    }
  }
});

test('R3: during a launch the pid of the one before is on record, and it is looked up before it is ended', async () => {
  const r = rig();
  await launched(r, 77);
  await r.dead();
  assert.deepStrictEqual([r.launches.length, r.record()], [2, { 'UDID-A': 77 }]);
  r.processes = [{ ...OTHER_APP, processIdentifier: 77 }];
  r.launches[1].fail('boom');
  await flush();
  assert.deepStrictEqual(r.record(), { 'UDID-A': 77 }, 'the older entry stays');
  await r.link.stop();
  assert.deepStrictEqual([r.lists, r.terminated], [1, []], '77 is another program now');
});

test('R3: after the phone went away a pid is looked up first, also one that came after a Stop', async () => {
  for (const [name, away] of [['unplugged', (r) => r.tick(null)], ['another phone', (r) => r.tick(OTHER)]]) {
    const r = rig();
    await launched(r, 77);
    r.processes = [{ ...OTHER_APP, processIdentifier: 77 }];
    await away(r);
    await r.link.stop();
    assert.deepStrictEqual([r.lists, r.terminated], [1, []], name);
  }
  // The phone goes away while the Stop that could not end it runs.
  const r = rig();
  await launched(r, 77);
  r.terminateFails = true;
  r.listFails = true;
  r.hold = true;
  const stopped = r.link.stop();
  await until(() => r.held.length === 1, 'terminate');
  await r.tick(null);
  r.held.shift()();
  await until(() => r.held.length === 1, 'the list');
  r.held.shift()();
  await stopped;
  Object.assign(r, { hold: false, terminateFails: false, listFails: false, terminated: [] });
  r.processes = [{ ...OTHER_APP, processIdentifier: 77 }];
  await r.link.stop();
  assert.deepStrictEqual(r.terminated, []);
});

test('R3: a launch that was cut off because the phone went away: its pid is looked up before it is ended', async () => {
  for (const [name, away] of [['unplugged', (r) => r.tick(null)], ['another phone', (r) => r.tick(OTHER)]]) {
    const r = rig();
    await r.toLaunching();
    r.processes = [runner(31)];
    await away(r);
    await until(() => r.record()['UDID-A'] === 31, 'found by the list');
    r.processes = [{ ...OTHER_APP, processIdentifier: 31 }];
    await r.link.stop();
    assert.deepStrictEqual([r.lists, r.terminated], [2, []], name);
  }
});

test('R3: a record without a pid of an older version is dropped', async () => {
  const r = rig();
  r.files['/fake/wda-launched.json'] = { launched: { 'UDID-A': null, 'UDID-B': 5 } };
  r.processes = [runner(9), runner(5)];
  await r.make().stop();
  assert.deepStrictEqual([r.terminated, r.record()], [[['UDID-B', 5]], {}]);
  assert.strictEqual(r.lists, 1, 'the phone of the dropped entry is not asked');
});

test('R3: a renewal during a launch: what it tells afterwards is not kept', async () => {
  for (const told of [31, null]) {
    const r = rig();
    await r.toLaunching();
    r.link.forget('UDID-A');
    r.processes = [runner(31)];
    r.launches[0].ok(told);
    for (let i = 0; i < 5; i += 1) await flush();
    await r.link.stop();
    assert.deepStrictEqual([r.terminated, r.record()], [[], {}], String(told));
  }
});

test('R3: random order: what was there before a launch, or is of somebody else, is never ended', async () => {
  const seen = new Set();
  for (let seed = 1; seed <= 600; seed += 1) {
    const rnd = mulberry32(seed);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const r = rig();
    r.hold = true;
    // What runs on each phone: pid -> {ours, app}.
    const phones = { 'UDID-A': new Map(), 'UDID-B': new Map() };
    const trail = [];
    let pid = 100;
    const bad = [];
    const freed = []; // pids of ours that are free again
    r.processesOf = (udid) => [...phones[udid]].map(([id, one]) => (one.app ? { ...OTHER_APP, processIdentifier: id } : runner(id)));
    r.onSend = (udid) => {
      // --terminate-existing: ours ends, and another program may get its pid.
      for (const [id, one] of phones[udid]) {
        if (!one.ours) continue;
        phones[udid].delete(id);
        if (rnd() < 0.5) { phones[udid].set(id, { app: true }); seen.add('pid-reused'); }
      }
    };
    r.onTerminate = (udid, id) => {
      const one = phones[udid].get(id);
      if (one && !one.ours) bad.push(id);
      if (one && one.ours) seen.add('ended-ours');
      if (!r.terminateFails) phones[udid].delete(id);
    };
    const start = (udid) => { phones[udid].set(pid += 1, { ours: true }); return pid; };
    let want = PHONE;
    for (let i = 0; i < 250; i += 1) {
      const events = ['tick', 'tick', 'tick', 'tick', 'time'];
      const open = r.launches.filter((l) => !l.done);
      if (rnd() < 0.08) events.push('want');
      if (rnd() < 0.08) events.push('stop', 'retry');
      if (rnd() < 0.1) events.push('lists-fail', 'lists-work', 'terminate-fails', 'terminate-works', 'lists-work', 'terminate-works');
      if (r.probes.length) events.push('ok', 'timeout', 'dead', 'dead', 'dead');
      if (open.length) events.push('told', 'silent-started', 'silent-nothing', 'fail-nothing');
      if (r.held.length) events.push('command-done', 'command-done', 'command-done');
      // Nobody else starts one while a launch may still be looked for (that is the limit of the rule).
      if (!open.length && !r.held.length && r.state() !== 'launching') events.push('foreign');
      const event = pick(events);
      trail.push(event);
      seen.add(event);
      const lists = r.lists;
      if (event === 'time') r.time += pick([1000, 10000, 90000]);
      else if (event === 'want') {
        want = pick([PHONE, OTHER, null]);
        // Unplugged and plugged in again: the pids start over. Not while a command is on its way: that one would
        // fail, and this rig answers it with what was there when it was sent.
        if (!want && !r.held.length) {
          for (const udid of Object.keys(phones)) {
            for (const id of phones[udid].keys()) phones[udid].set(id, { app: true });
          }
          seen.add('restarted');
        }
        r.link.tick(want);
      } else if (event === 'stop') r.link.stop();
      else if (event === 'retry') r.link.retry();
      else if (event === 'lists-fail') r.listFails = true;
      else if (event === 'lists-work') r.listFails = false;
      else if (event === 'terminate-fails') r.terminateFails = true;
      else if (event === 'terminate-works') r.terminateFails = false;
      else if (event === 'foreign') phones[pick(Object.keys(phones))].set(pid += 1, {});
      else if (event === 'command-done') r.held.shift()();
      else if (event === 'tick') r.link.tick(want);
      else if (event === 'told') { const l = pick(open); l.ok(start(l.udid)); }
      else if (event === 'silent-started') { const l = pick(open); start(l.udid); l.fail('killed'); }
      else if (event === 'silent-nothing') pick(open).ok(null);
      else if (event === 'fail-nothing') pick(open).fail('Locked');
      else r.probes.shift()(event);
      await flush();
      await flush();
      if (r.lists > lists) seen.add(r.listFails ? 'unreadable' : 'read');
      assert.deepStrictEqual(bad, [], `seed ${seed}: ended ${bad} after ${trail.slice(-15).join(' ')}`);
    }
  }
  for (const e of ['time', 'want', 'stop', 'retry', 'lists-fail', 'terminate-fails', 'foreign', 'command-done', 'told',
    'silent-started', 'silent-nothing', 'fail-nothing', 'pid-reused', 'restarted', 'ended-ours', 'unreadable', 'read']) {
    assert.ok(seen.has(e), `never happened: ${e}`);
  }
});
