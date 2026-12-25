// The real server.js in a temp copy, with its own ports and fake xcrun, iproxy, adb, idevicesyslog and Appium.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// Every fake writes "start <name> <pid> <args>" to the events file, so a test can see what is left running.
const HEAD = `#!${process.execPath}
const fs = require('fs');
const dir = process.env.FAKE_DIR;
const args = process.argv.slice(2);
const has = (f) => fs.existsSync(dir + '/' + f);
const num = (f, d) => (has(f) ? Number(fs.readFileSync(dir + '/' + f, 'utf8')) : d);
const note = (line) => fs.appendFileSync(dir + '/events', line + '\\n');
const name = require('path').basename(process.argv[1]);
if (args[0] === '-h') process.exit(0);
note(['start', name, process.pid, ...args].join(' '));
// Prints what a test appends to the file, in the pieces it appends.
function tail(file) {
  let at = 0;
  setInterval(() => {
    if (!has(file)) return;
    const all = fs.readFileSync(dir + '/' + file);
    if (all.length > at) process.stdout.write(all.subarray(at));
    at = all.length;
  }, 30);
}
`;

const FAKES = {
  'bin/xcrun': `
const out = args.includes('--json-output') ? args[args.indexOf('--json-output') + 1] : null;
const answer = (result) => out && fs.writeFileSync(out, JSON.stringify({ result }));
const wda = [{ processIdentifier: 4242, executable: 'file:///p/WebDriverAgentRunner-Runner.app/WebDriverAgentRunner-Runner' }];
if (args[1] === 'list' && has('devicectl-fail')) { note('devicectl failed'); fs.rmSync(dir + '/devicectl-fail'); process.exit(1); }
else if (args[1] === 'list') answer({ devices: JSON.parse(fs.readFileSync(dir + '/devices.json', 'utf8')) });
else if (args[3] === 'launch' && has('launch-fails')) process.exit(1);
else if (args[3] === 'launch') { note('launch'); setTimeout(() => { fs.writeFileSync(dir + '/wda-alive', ''); fs.rmSync(dir + '/wda-lost', { force: true }); answer({ process: { processIdentifier: 4242 } }); note('launched'); }, num('launch-ms', 100)); }
else if (args[3] === 'terminate') setTimeout(() => { fs.rmSync(dir + '/wda-alive', { force: true }); note('terminated'); }, num('terminate-ms', 100));
else if (args[3] === 'apps') { note('apps'); answer({ apps: has('apps.json') ? JSON.parse(fs.readFileSync(dir + '/apps.json', 'utf8')) : [{ bundleIdentifier: 'com.x.WebDriverAgentRunner.xctrunner', name: 'WebDriverAgentRunner-Runner' }] }); }
else if (args[2] === 'info') { note('processes'); answer({ runningProcesses: has('wda-alive') ? wda : [] }); }
`,
  'bin/iproxy': `
const net = require('net');
const http = require('http');
const port = Number(args[2].split(':')[0]);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
// WebDriverAgent: resets while it does not run.
const wda = http.createServer((q, s) => {
  if (q.url !== '/status') note('wda ' + q.url);
  if (q.url === '/status' && has('wda-busy')) return note('wda busy');
  let value = {};
  // A test may give each phone, by its udid, an app of its own.
  const front = has('front-' + args[1]) ? 'front-' + args[1] : 'front.json';
  if (q.url === '/wda/activeAppInfo') value = has(front) ? JSON.parse(fs.readFileSync(dir + '/' + front, 'utf8')) : null;
  if (q.url === '/screenshot') value = has('no-shot') ? null : PNG.toString('base64');
  // After the cable was out: it runs and says ready, but iOS lets it do nothing.
  if (has('wda-lost') && q.url === '/wda/activeAppInfo') value = { name: 'unknown', pid: 0, bundleId: 'local.pid.0' };
  if (has('wda-lost') && q.url === '/screenshot') {
    s.statusCode = 500;
    value = { error: 'unable to capture screen', message: 'Error Domain=XCTDaemonErrorDomain Code=41 "Not authorized for performing UI testing actions."' };
  }
  s.end(JSON.stringify({ value }));
});
net.createServer((c) => {
  c.on('error', () => {});
  if (!has('wda-alive')) return c.destroy();
  wda.emit('connection', c);
}).listen(port, '127.0.0.1');
net.createServer((c) => {
  c.on('error', () => {});
  c.once('data', () => {
    c.write('HTTP/1.0 200 OK\\r\\nContent-Type: multipart/x-mixed-replace; boundary=B\\r\\n\\r\\n');
    const timer = setInterval(() => c.write('--B\\r\\nContent-Length: 4\\r\\n\\r\\nJPEG\\r\\n'), 30);
    c.on('close', () => { clearInterval(timer); note('mjpeg closed'); });
  });
}).listen(Number(args[3].split(':')[0]), '127.0.0.1');
`,
  'bin/adb': `
if (args[0] === 'reconnect' && has('reconnect-hang')) {
  note('reconnect hang');
  setInterval(() => {}, 1000);
} else if (args[0] === 'devices' && has('android-list')) {
  console.log('List of devices attached\\n' + fs.readFileSync(dir + '/android-list', 'utf8'));
} else if (args[0] === 'devices' && has('list-hang')) {
  note('list hang');
  setInterval(() => {}, 1000);
} else if (args[0] === 'devices' && has('adb-fail')) {
  note('adb failed');
  fs.rmSync(dir + '/adb-fail');
  process.exit(1);
} else if (args[0] === 'devices' && has('adb-empty')) {
  note('adb empty');
  fs.rmSync(dir + '/adb-empty');
  console.log('List of devices attached');
} else if (args[0] === 'devices') {
  const state = has('android-state') ? fs.readFileSync(dir + '/android-state', 'utf8') : 'device';
  console.log('List of devices attached' + (state ? '\\nSERIAL-1 ' + state + ' model:Test_Phone' : ''));
} else if (args[2] === 'exec-out' && has('shot-ms')) {
  note('shot waits');
  setTimeout(() => process.stdout.write(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 3])), num('shot-ms', 0));
} else if (args[2] === 'exec-out') {
  if (has('shot.png')) process.stdout.write(fs.readFileSync(dir + '/shot.png'));
  else if (!has('no-shot')) process.stdout.write(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 2]));
  else process.exit(1);
} else if (args[3] === 'dumpsys' && !has('no-front')) console.log('  mResumedActivity: ActivityRecord{1 u0 com.droid.shop/.Main t1}');
else if (args[3] === 'pidof') console.log('555');
else if (args[2] === 'shell') console.log('14');
else if (args[2] === 'logcat') tail('logcat.in');
`,
  'bin/idevicesyslog': `
if (has('deaf-syslog')) process.on('SIGINT', () => note('syslog ignored'));
tail('syslog.in');
`,
  'bin/xcodebuild': `
if (has('stubborn')) process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
  'bin/security': `
note('security');
process.stdout.write(fs.readFileSync(args[args.length - 1], 'utf8'));
`,
  'bin/install-wda': `
note('installed');
`,
  'appium.js': `
if (args[0] === 'driver') process.exit(0);
const port = Number(args[args.indexOf('--port') + 1]);
const sessions = new Map();
let made = 0;
require('http').createServer().on('upgrade', (q, socket) => {
  socket.on('error', () => {});
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n');
}).on('request', (q, s) => {
  let body = '';
  q.on('data', (c) => { body += c; });
  q.on('end', () => {
    const send = (code, value) => { s.writeHead(code, { 'Content-Type': 'application/json' }); s.end(JSON.stringify({ value })); };
    if (q.url === '/status') return send(200, {});
    const m = q.url.match(/^\\/session(?:\\/([^/]+)(\\/.*)?)?$/);
    if (q.url === '/appium/sessions') return setTimeout(() => (has('list-fails') ? send(500, {}) : send(200, [...sessions.values()])), num('list-ms', 0));
    if (!m) return send(200, {});
    note('appium ' + q.method + ' ' + q.url + (q.headers['x-appium-is-sensitive'] ? ' sensitive' : ''));
    if (body) fs.appendFileSync(dir + '/bodies', body + '\\n');
    if (q.method === 'POST' && !m[1]) {
      const caps = JSON.parse(body).capabilities.alwaysMatch;
      return setTimeout(() => {
        made += 1;
        const id = (caps['appium:phonelab'] ? 'ours-' : 'client-') + made;
        sessions.set(id, { id, created: Date.now(), capabilities: caps });
        note('created ' + id);
        send(200, { sessionId: id, capabilities: caps });
      }, num('create-ms', 0));
    }
    // 'dead-<id>': the session does not answer any more, though it is still in the list.
    if (!sessions.has(m[1]) || has('dead-' + m[1])) return send(404, { error: 'invalid session id', message: 'gone' });
    if (q.method === 'DELETE' && !m[2]) {
      return setTimeout(() => { sessions.delete(m[1]); note('deleted ' + m[1]); send(200, null); }, num('delete-ms', 0));
    }
    if (m[2] === '/back' && has('back-ms')) return setTimeout(() => send(200, null), num('back-ms', 0));
    if (m[2] === '/window/rect') return send(200, { x: 0, y: 0, width: 400, height: 800 });
    if (m[2] === '/screenshot') return send(200, 'iVBORw0KGgo=');
    if (has('keyboard') && body.includes('isKeyboardShown')) return send(200, true);
    if (m[2] === '/appium/settings' && body.includes('"enableMultiWindows":false')) {
      if (has('restore-fails')) { note('restore failed'); return send(500, { error: 'unknown error', message: 'no' }); }
      note('one window');
    }
    if (m[2] === '/element') {
      if (body.includes('missing')) return send(404, { error: 'no such element', message: 'none' });
      return send(200, { 'element-6066-11e4-a52e-4f735466cecf': 'e1' });
    }
    // The screen, for the MCP tools, only where a test gives one.
    if (has('source.xml') && m[2] === '/source') return send(200, fs.readFileSync(dir + '/source.xml', 'utf8'));
    if (has('source.xml') && body.includes('mobile: getCurrentPackage')) return send(200, 'com.droid.shop');
    send(200, null);
  });
}).listen(port, '127.0.0.1');
setInterval(() => { if (num('chatter', 0)) console.log('chatter ' + 'x'.repeat(num('chatter', 0))); }, 100);
process.on('SIGINT', () => setTimeout(() => process.exit(0), num('appium-exit-ms', 200)));
`,
};

const phone = (udid, transport) => ({
  connectionProperties: { pairingState: 'paired', transportType: transport },
  deviceProperties: { name: udid, osVersionNumber: '27' },
  hardwareProperties: { platform: 'iOS', reality: 'physical', udid },
});

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const commandOf = (pid) => { try { return execFileSync('/bin/ps', ['-o', 'command=', '-ww', '-p', String(pid)], { encoding: 'utf8' }); } catch { return ''; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, limit = 30000) {
  const end = Date.now() + limit;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`waited too long for: ${what}`);
    await sleep(50);
  }
}

async function lab(t, { devices = [phone('UDID-A', 'wired')], config = {}, errorsOnly = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  const app = path.join(dir, 'app');
  for (const d of ['app', 'bin', 'home']) fs.mkdirSync(path.join(dir, d));
  for (const f of ['server.js', 'lib', 'public', 'package.json']) fs.cpSync(path.join(ROOT, f), path.join(app, f), { recursive: true });
  for (const [name, body] of Object.entries(FAKES)) fs.writeFileSync(path.join(dir, name), HEAD + body, { mode: 0o755 });
  fs.writeFileSync(path.join(app, 'wda-renew.sh'), 'xcodebuild | cat\ninstall-wda\n');
  fs.symlinkSync(process.execPath, path.join(dir, 'bin/node'));
  // Most tests look at the full log.
  fs.mkdirSync(path.join(app, 'run'));
  if (!errorsOnly) fs.writeFileSync(path.join(app, 'run/settings.json'), '{"saveMode":"full"}');
  fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify(devices));
  const port = await freePort();
  const appiumPort = await freePort();
  const wdaPort = await freePort();
  const mjpegPort = await freePort();
  fs.writeFileSync(path.join(app, 'config.json'), JSON.stringify({ port, appiumPort, wdaPort, mjpegPort, nodeBin: path.join(dir, 'bin/node'),
    appiumJs: path.join(dir, 'appium.js'), adbBin: path.join(dir, 'bin/adb'), wdaBundleId: 'com.x.WebDriverAgentRunner',
    securityBin: path.join(dir, 'bin/security'), ...config,
    timing: { front: 200, sync: 200, keep: 300, closed: 300, setup: 200, ...config.timing } }));
  const r = { dir, port, appiumPort, wdaPort, mjpegPort, servers: [] };

  r.set = (name, value = '') => fs.writeFileSync(path.join(dir, name), String(value));
  r.events = () => { try { return fs.readFileSync(path.join(dir, 'events'), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  r.started = (name) => r.events().filter((l) => l.startsWith(`start ${name} `)).map((l) => Number(l.split(' ')[2]));
  r.pids = () => r.events().filter((l) => l.startsWith('start ')).map((l) => Number(l.split(' ')[2]));
  r.running = (name) => r.started(name).filter(alive);
  r.count = (line) => r.events().filter((l) => l === line).length;
  r.logcat = () => r.events().filter((l) => l.startsWith('start adb ') && l.includes(' logcat ')).map((l) => Number(l.split(' ')[2])).filter(alive);

  r.run = () => {
    const env = { HOME: path.join(dir, 'home'), PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`, FAKE_DIR: dir };
    const proc = spawn(process.execPath, [path.join(app, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    proc.output = '';
    for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => { proc.output += d; });
    proc.done = new Promise((resolve) => proc.on('close', (code, signal) => resolve({ code, signal })));
    r.servers.push(proc);
    return proc;
  };

  r.request = (to, urlPath, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: to, path: urlPath, method, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ code: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  r.post = async (name) => {
    const res = await r.request(port, `/api/${name}`, { method: 'POST', headers: { 'X-Phone-Lab': '1' } });
    assert.strictEqual(res.code, 200, name);
  };
  r.status = async () => { try { return JSON.parse((await r.request(port, '/api/status')).text); } catch { return null; } };
  r.until = (check, what) => until(async () => { const s = await r.status(); return s && check(s); }, what);

  r.open = async () => {
    const proc = r.run();
    await r.until((s) => s.device.checkedAt, 'the server and its first device check');
    return proc;
  };
  r.ready = () => r.until((s) => s.link.state === 'ready' && s.appium.ready, 'link and Appium ready');
  r.startIos = async () => { await r.post('start?for=ios'); await r.ready(); };
  // Nothing that any fake started may stay.
  r.noneLeft = () => until(() => !r.pids().some(alive), `no child left, still: ${r.pids().filter(alive).map(commandOf)}`, 8000);
  r.quit = async (proc) => {
    await r.post('quit');
    assert.deepStrictEqual(await proc.done, { code: 0, signal: null });
    await r.noneLeft();
  };

  t.after(async () => {
    for (const s of r.servers) if (s.exitCode === null && s.signalCode === null) { s.kill('SIGKILL'); await s.done; }
    // Only processes that are still ours: a pid can be reused.
    for (const pid of r.pids()) if (alive(pid) && commandOf(pid).includes(dir)) process.kill(pid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return r;
}

test.describe('the server', { concurrency: 6, timeout: 300000 }, () => {
  test('Start, then Restart and at once Stop: everything stays off', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    r.set('appium-exit-ms', 1000);
    await r.post('appium/restart?for=ios');
    await r.post('stop');
    await r.until((s) => !s.appium.running && s.link.state === 'off' && !s.labOn, 'stopped');
    await until(() => !r.running('appium.js').length && !r.running('iproxy').length && r.count('terminated'), 'processes gone');
    await sleep(1500); // nothing may come back
    assert.strictEqual(r.started('appium.js').length, 1);
    assert.strictEqual(r.running('iproxy').length + r.running('idevicesyslog').length, 0);
    assert.ok(!fs.existsSync(path.join(r.dir, 'wda-alive')));
    await r.quit(server);
  });

  test('Restart brings up a new Appium and a new link, Stop then Restart ends running', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    await r.post('appium/restart?for=ios');
    await until(() => r.started('iproxy').length === 2 && r.started('appium.js').length === 2, 'a new link and Appium');
    await r.ready();
    assert.deepStrictEqual([r.count('launch'), r.count('terminated')], [1, 0], 'a healthy WDA is left alone');
    r.set('wda-busy');
    await r.post('appium/restart?for=ios');
    await until(() => r.count('launch') === 2, 'a hanging one is launched over');
    fs.rmSync(path.join(r.dir, 'wda-busy'));
    await until(() => r.count('launched') === 2, 'launched');
    await r.ready();
    await r.post('appium/stop');
    await r.post('appium/restart?for=ios');
    await until(() => r.started('appium.js').length === 4, 'running again');
    await r.ready();
    assert.strictEqual(r.running('appium.js').length, 1);
    await r.quit(server);
  });

  test('Restart and at once Quit: Quit wins, and buttons pressed after it do nothing', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    r.set('appium-exit-ms', 1500);
    await r.post('appium/restart?for=ios');
    await r.post('quit');
    await r.post('start?for=ios');
    await r.post('appium/restart?for=ios');
    assert.deepStrictEqual(await server.done, { code: 0, signal: null });
    assert.deepStrictEqual(r.running('appium.js'), [], 'the server left only after Appium');
    await r.noneLeft();
    assert.strictEqual(r.started('idevicesyslog').length, 1);
    assert.strictEqual(r.started('appium.js').length, 1);
    assert.strictEqual(r.count('launch'), 1);
    assert.ok(!fs.existsSync(path.join(r.dir, 'wda-alive')));
  });

  test('Retry leaves a healthy WDA alone', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    await r.post('retry?p=ios');
    await until(() => r.started('iproxy').length === 2, 'a new iproxy');
    await r.ready();
    assert.deepStrictEqual([r.count('launch'), r.count('terminated')], [1, 0]);
    await r.quit(server);
  });

  test('Stop then Start: the new launch waits until Stop ended', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    r.set('terminate-ms', 2500);
    await r.post('stop');
    await r.post('start?for=ios');
    await until(() => r.count('terminated'), 'terminate');
    const events = r.events();
    const before = events.slice(0, events.indexOf('terminated'));
    assert.strictEqual(before.filter((l) => l.startsWith('start iproxy')).length, 1, 'no new iproxy during Stop');
    assert.strictEqual(before.filter((l) => l === 'launch').length, 1);
    await until(() => r.count('launched') === 2, 'the second launch');
    await r.ready();
    r.set('terminate-ms', 100);
    await r.quit(server);
  });

  test('Quit during a launch: the launch is killed and WDA ended', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    r.set('launch-ms', 60000);
    await r.post('start?for=ios');
    await until(() => r.count('launch'), 'launch');
    const at = Date.now();
    await r.quit(server);
    assert.ok(Date.now() - at < 8000, 'did not wait for the launch');
    assert.strictEqual(r.count('processes'), 2); // one before the launch, one to find what it started
    assert.strictEqual(r.count('launched'), 0);
  });

  test('Stop then Quit with a reused WDA: it is not ours and is left running', async (t) => {
    const r = await lab(t);
    r.set('wda-alive');
    const server = await r.open();
    await r.startIos();
    assert.strictEqual(r.count('launch'), 0);
    await r.post('stop');
    await r.quit(server);
    assert.strictEqual(r.count('terminated'), 0);
    assert.ok(fs.existsSync(path.join(r.dir, 'wda-alive')));
  });

  test('Stop then Quit: Quit waits until our WDA is ended', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    r.set('terminate-ms', 2000);
    await r.post('stop');
    await r.post('quit');
    await server.done;
    assert.strictEqual(r.count('terminated'), 1);
    await r.noneLeft();
  });

  test('kill -9, then a new start ends what the dead server left', async (t) => {
    const r = await lab(t);
    const first = await r.open();
    await r.startIos();
    const names = ['appium.js', 'iproxy', 'idevicesyslog'];
    await until(() => names.every((n) => r.running(n).length) && r.logcat().length, 'all long-lived children');
    const old = [...names.flatMap((n) => r.running(n)), ...r.logcat()];
    first.kill('SIGKILL');
    await first.done;
    assert.deepStrictEqual(old.filter(alive), old, 'they survive the server');
    const second = await r.open();
    assert.deepStrictEqual(old.filter(alive), []);
    await r.startIos();
    await r.quit(second);
    // Looked at before the launch; then the WDA of the dead server, which is on record: looked up, then ended.
    assert.deepStrictEqual([r.count('launch'), r.count('processes'), r.count('terminated')], [1, 2, 1]);
  });

  test('a WDA renewal: the link waits, and Quit ends the build and the install after it', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    await r.post('wda/renew');
    await until(() => r.running('xcodebuild').length && !r.running('iproxy').length, 'build running, link closed');
    const launches = r.count('launch');
    await sleep(2500); // more than two ticks
    assert.strictEqual(r.running('iproxy').length, 0);
    assert.strictEqual(r.count('launch'), launches);
    await r.quit(server);
    assert.strictEqual(r.count('installed'), 0);
  });

  test('a renewal left by a killed server is ended by the next one', async (t) => {
    const r = await lab(t);
    const first = await r.open();
    await r.post('wda/renew');
    await until(() => r.running('xcodebuild').length, 'build running');
    first.kill('SIGKILL');
    await first.done;
    const build = r.running('xcodebuild');
    const second = await r.open();
    await until(() => !build.some(alive), 'old build gone');
    assert.strictEqual(r.count('installed'), 0);
    await r.quit(second);
  });

  test('Downloads closed: saving says so, the server lives', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    fs.writeFileSync(path.join(r.dir, 'home/Downloads'), 'not a folder');
    for (const name of ['save-logs', 'open-folder']) {
      const res = await r.request(r.port, `/api/${name}?p=ios`, { method: 'POST', headers: { 'X-Phone-Lab': '1' } });
      assert.strictEqual(JSON.parse(res.text).error, 'not-saved', name);
    }
    await r.quit(server);
  });

  test('Quit, then a new server at once: the old one leaves the new record alone', async (t) => {
    const r = await lab(t);
    const first = await r.open();
    await r.startIos();
    r.set('appium-exit-ms', 4000);
    await r.post('quit');
    await until(async () => { try { await r.request(r.port, '/api/ping'); return false; } catch { return true; } }, 'port free');
    r.set('appium-exit-ms', 100);
    const second = await r.open();
    await r.startIos();
    await first.done;
    const recorded = JSON.parse(fs.readFileSync(path.join(r.dir, 'app/run/children.json'), 'utf8')).map((c) => c.pid);
    const mine = r.running('iproxy').concat(r.running('appium.js'));
    assert.ok(mine.length >= 2 && mine.every((pid) => recorded.includes(pid)));
    await r.quit(second);
  });

  test('SIGHUP (Terminal closed) changes nothing', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    const running = ['appium.js', 'iproxy'].flatMap((n) => r.running(n));
    assert.ok(running.length >= 2);
    server.kill('SIGHUP');
    server.kill('SIGHUP');
    assert.strictEqual((await r.status()).link.state, 'ready');
    assert.deepStrictEqual(running.filter(alive), running);
    await r.quit(server);
  });

  test('a second server on a taken port says so and touches nothing', async (t) => {
    const r = await lab(t);
    const first = await r.open();
    await r.startIos();
    const record = path.join(r.dir, 'app/run/children.json');
    const recorded = fs.readFileSync(record, 'utf8');
    // Long-lived ones only: the device checks come and go.
    const running = ['appium.js', 'iproxy', 'idevicesyslog'].flatMap((n) => r.running(n));
    assert.ok(running.length >= 3);
    const starts = r.events().length;
    const second = r.run();
    assert.strictEqual((await second.done).code, 1);
    assert.match(second.output, /^PhoneLab not started: port \d+ is taken.*\n$/);
    assert.strictEqual(fs.readFileSync(record, 'utf8'), recorded);
    assert.deepStrictEqual(running.filter(alive), running);
    assert.ok(!r.events().slice(starts).some((l) => /^start (appium|iproxy)/.test(l)));
    await r.quit(first);
  });

  test('both ports: bad addresses and foreign pages', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    assert.strictEqual((await r.request(r.port, '//')).code, 400);
    assert.strictEqual((await r.request(r.port, '/api/ping')).code, 200);
    const link = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    assert.strictEqual((await r.request(r.port, '/', { headers: link })).code, 200);
    for (const p of ['/', '/inspector?autoStart=1', '/status']) {
      assert.strictEqual((await r.request(r.appiumPort, p, { headers: link })).code, 403, p);
    }
    for (const headers of [{ Origin: 'http://evil.example' }, { Host: `evil.example:${r.port}` }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      assert.strictEqual((await r.request(r.port, '/api/status', { headers })).code, 403, JSON.stringify(headers));
    }
    const own = { Origin: `http://localhost:${r.appiumPort}`, 'Sec-Fetch-Site': 'cross-site' };
    assert.strictEqual((await r.request(r.port, '/api/ping', { headers: own })).code, 200);
    assert.strictEqual((await r.request(r.port, '/api/stop', { method: 'POST' })).code, 403);
    await r.quit(server);
  });

  test('a Wi-Fi phone first in the list, the cabled one is used', async (t) => {
    const r = await lab(t, { devices: [phone('UDID-WIFI', 'localNetwork'), phone('UDID-CABLE', 'wired')] });
    const server = await r.open();
    await r.startIos();
    const status = await r.status();
    assert.strictEqual(status.device.udid, 'UDID-CABLE');
    assert.strictEqual(status.capabilities.ios['appium:webDriverAgentUrl'], `http://127.0.0.1:${r.wdaPort}`);
    assert.ok(r.events().some((l) => l.startsWith('start iproxy ') && l.includes('-u UDID-CABLE ')));
    await r.quit(server);
  });

  test('no WDA bundle ID: no link, and the status says why', async (t) => {
    const r = await lab(t, { config: { wdaBundleId: '' } });
    const server = await r.open();
    await r.post('start?for=ios');
    await r.until((s) => s.appium.ready && s.link.reason === 'no-wda', 'the reason');
    await sleep(1500);
    assert.strictEqual(r.started('iproxy').length, 0);
    await r.quit(server);
  });
});

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

// A lab with both phones ready, and helpers to act like the page and like an AI.
async function both(t, options) {
  const r = await lab(t, options);
  r.server = await r.open();
  r.api = async (name, body) => {
    const res = await r.request(r.port, `/api/${name}`, { method: 'POST', headers: { 'X-Phone-Lab': '1' }, body: body && JSON.stringify(body) });
    return JSON.parse(res.text);
  };
  r.ai = async (method, url, body) => {
    const res = await r.request(r.appiumPort, url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { code: res.code, value: JSON.parse(res.text).value };
  };
  r.aiSession = async (platformName = 'iOS') => (await r.ai('POST', '/session', { capabilities: { alwaysMatch: { platformName }, firstMatch: [{}] } })).value.sessionId;
  r.phones = (check, what, page = 'p1') => until(async () => {
    const res = await r.request(r.port, `/api/status?page=${page}`);
    const status = JSON.parse(res.text);
    return check(status.phones, status) && status;
  }, what);
  r.bothReady = () => r.phones((p, s) => p.ios.state === 'ready' && p.android.state === 'ready' && s.appium.ready, 'both phones ready');
  r.file = (name) => read(path.join(r.dir, name));
  r.log = (name) => read(path.join(r.dir, 'app/logs', name));
  r.calls = (start) => r.events().filter((l) => l.startsWith(start));
  // The events of the feed so far, merged by id.
  r.feed = () => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: r.port, path: '/api/actions', agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      setTimeout(() => {
        req.destroy();
        const list = text.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
        resolve([...new Map(list.map((e) => [e.id, e])).values()]);
      }, 150);
    });
    req.on('error', reject);
  });
  r.sees = (check, what) => until(async () => (await r.feed()).find(check), what);
  // An open picture or event stream.
  r.stream = (url) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: r.port, path: url, agent: false }, (res) => {
      const stream = { code: res.statusCode, type: res.headers['content-type'], text: '', ended: false, close: () => req.destroy() };
      res.on('data', (c) => { if (stream.text.length < 100000) stream.text += c.toString('latin1'); });
      res.on('close', () => { stream.ended = true; });
      resolve(stream);
    });
    req.on('error', reject);
  });
  await r.bothReady();
  return r;
}

const TAKEN = 'The user took control of the phone. Wait and try again.';

test.describe('the new page', { concurrency: 4, timeout: 300000 }, () => {
  test('opening is enough: both phones become ready, no session is made', async (t) => {
    const r = await both(t);
    const status = await r.phones(() => true, 'status');
    // Which phone an error is of, for the page; never the UDID itself.
    const { tag, ...ios } = status.phones.ios;
    assert.match(tag, /^[0-9a-f]{8}$/);
    assert.notStrictEqual(tag, status.phones.android.tag);
    assert.deepStrictEqual(ios, { name: 'UDID-A', os: '27', state: 'ready', reason: null, app: null, session: null, control: null, logMode: 'errors' });
    assert.strictEqual(status.phones.android.name, 'Test Phone');
    assert.deepStrictEqual(status.inspector, { port: r.appiumPort, path: '/inspector' });
    assert.deepStrictEqual(status.files, { ios: { screenshots: 0, logs: 0 }, android: { screenshots: 0, logs: 0 } });
    assert.strictEqual(status.version, require('../package.json').version);
    assert.strictEqual(r.calls('appium POST /session').length, 0);
    await r.sees((e) => e.kind === 'connected' && e.p === 'ios' && e.text.name === 'UDID-A', 'connected');
    await r.quit(r.server);
  });

  test('Take control: our session, input, the AI is refused, the other phone is free', async (t) => {
    const r = await both(t);
    const droid = await r.aiSession('Android');
    assert.deepStrictEqual(await r.api('input?p=ios&page=p1', { type: 'tap', x: 0.5, y: 0.5 }), { error: 'no-control', message: 'the phone did not take it' });
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    let status = await r.phones((p) => p.ios.control === 'me', 'control');
    assert.strictEqual(status.phones.ios.session.owner, 'phonelab');
    assert.strictEqual(status.phones.android.control, null);
    await r.phones((p) => p.ios.control === 'other', 'another page', 'p2');
    const { id } = status.phones.ios.session;
    for (const body of [{ type: 'tap', x: 0.5, y: 0.5 }, { type: 'text', text: 'USER-SECRET' }, { type: 'button', name: 'home' }]) {
      assert.deepStrictEqual(await r.api('input?p=ios&page=p1', body), { ok: true }, body.type);
    }
    assert.strictEqual(r.calls(`appium POST /session/${id}/keys sensitive`).length, 1);
    assert.strictEqual(r.calls(`appium POST /session/${id}/execute/sync sensitive`).length, 1);
    assert.strictEqual(r.calls(`appium POST /session/${id}/actions sensitive`).length, 1);
    await until(() => r.calls(`appium GET /session/${id}/window/rect`).length > 3, 'keep-alive');
    // The AI, attached to the same session or starting its own.
    for (const [method, url, body] of [['POST', `/session/${id}/element/e1/click`, {}], ['DELETE', `/session/${id}`],
      ['POST', `/session/${id}/execute/sync`, { script: 'mobile: tap', args: [{}] }]]) {
      const res = await r.ai(method, url, body);
      assert.deepStrictEqual([res.code, res.value.message], [500, TAKEN], `${method} ${url}`);
    }
    const again = await r.ai('POST', '/session', { capabilities: { alwaysMatch: { platformName: 'iOS' } } });
    assert.strictEqual(again.value.message, TAKEN);
    assert.strictEqual((await r.ai('GET', `/session/${id}/screenshot`)).code, 200);
    assert.strictEqual((await r.ai('POST', `/session/${id}/element`, { using: 'id', value: 'x' })).code, 200);
    assert.strictEqual((await r.ai('POST', `/session/${id}/execute/sync`, { script: 'mobile: activeAppInfo' })).code, 200);
    assert.strictEqual((await r.ai('POST', `/session/${droid}/element/e1/click`, {})).code, 200);
    assert.strictEqual(r.calls(`appium POST /session/${id}/element/e1/click`).length, 0);
    assert.strictEqual(r.calls('deleted').length, 0);
    assert.strictEqual((await r.api('control?p=ios&on=0&page=p2')).error, 'no-control');
    await r.phones((p) => p.ios.control === 'me', 'still ours');
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p2'), { ok: true });
    await r.phones((p) => p.ios.control === 'other', 'taken over');
    assert.strictEqual((await r.api('control?p=ios&on=0&page=p1')).error, 'no-control');
    assert.strictEqual((await r.api('input?p=ios&page=p1', { type: 'button', name: 'home' })).error, 'no-control');
    assert.deepStrictEqual(await r.api('control?p=ios&on=0&page=p2'), { ok: true });
    assert.strictEqual((await r.ai('POST', `/session/${id}/element/e1/click`, {})).code, 200);
    const feed = await r.feed();
    assert.deepStrictEqual(feed.filter((e) => e.kind === 'control').map((e) => [e.p, e.text.on]), [['ios', true], ['ios', false]]);
    assert.ok(!JSON.stringify(feed).includes('SECRET') && !r.log('actions.log').includes('SECRET') && !r.server.output.includes('SECRET'));
    await r.quit(r.server);
  });

  test('a session of the AI removes ours first, and is used from then on', async (t) => {
    const r = await both(t);
    const { sessionId: ours } = await r.api('elements?p=ios');
    assert.match(ours, /^ours-/);
    r.set('delete-ms', 800); // the new session must wait for this
    const theirs = await r.aiSession();
    const events = r.events();
    assert.ok(events.indexOf(`deleted ${ours}`) > 0 && events.indexOf(`deleted ${ours}`) < events.indexOf(`created ${theirs}`), 'ours went first');
    const status = await r.phones((p) => p.ios.session && p.ios.session.id === theirs, 'their session');
    assert.strictEqual(status.phones.ios.session.owner, 'client');
    assert.deepStrictEqual(await r.api('elements?p=ios'), { ok: true, sessionId: theirs });
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    assert.deepStrictEqual(await r.api('control?p=ios&on=0&page=p1'), { ok: true });
    await r.aiSession('Android');
    assert.deepStrictEqual(r.calls('deleted'), [`deleted ${ours}`]);
    await r.quit(r.server);
  });

  test('the AI starts a session while ours is still being made: the AI wins', async (t) => {
    const r = await both(t);
    r.set('create-ms', 1500);
    const taking = r.api('control?p=ios&on=1&page=p1');
    await until(() => r.calls('appium POST /session').length === 1, 'our request');
    r.set('create-ms', 0);
    const theirs = await r.aiSession();
    assert.strictEqual((await taking).error, 'no-session');
    const ours = r.calls('created ours-').map((l) => l.split(' ')[1]);
    assert.strictEqual(ours.length, 1);
    await until(() => r.calls(`deleted ${ours[0]}`).length, 'ours removed');
    assert.strictEqual(r.calls(`deleted ${theirs}`).length, 0);
    await r.phones((p) => p.ios.control === null && p.ios.session.id === theirs, 'theirs stays');
    await r.quit(r.server);
  });

  test('the list of sessions fails: we create none', async (t) => {
    const r = await both(t);
    r.set('list-fails');
    assert.strictEqual((await r.api('control?p=ios&on=1&page=p1')).error, 'no-session');
    assert.strictEqual((await r.api('elements?p=android')).error, 'no-session');
    assert.strictEqual(r.calls('appium POST /session').length, 0);
    await r.quit(r.server);
  });

  test('the page that took control is closed: control ends', async (t) => {
    const r = await both(t, { config: { timing: { silent: 2500 } } });
    const actions = await r.stream('/api/actions?page=p1');
    await r.api('control?p=ios&on=1&page=p1');
    await r.api('control?p=android&on=1&page=p9');
    await r.phones((p) => p.ios.control === 'me', 'held');
    // p9 asks for nothing any more.
    await r.phones((p) => p.android.control === null, 'silent page', 'p1');
    assert.strictEqual((await r.phones(() => true, 'status')).phones.ios.control, 'me');
    actions.close();
    await r.phones((p) => p.ios.control === null, 'its stream closed', 'p2');
    await r.quit(r.server);
  });

  test('unplugged while in control: control ends and our session is removed; the other phone stays', async (t) => {
    const r = await both(t);
    await r.api('control?p=ios&on=1&page=p1');
    await r.api('control?p=android&on=1&page=p1');
    const { phones } = await r.phones(() => true, 'status');
    r.set('devices.json', '[]');
    await r.phones((p) => p.ios.state === 'none' && p.ios.control === null, 'gone');
    await until(() => r.calls(`deleted ${phones.ios.session.id}`).length, 'our session removed');
    const after = await r.phones((p) => p.ios.session === null, 'no session');
    assert.deepStrictEqual([after.phones.android.state, after.phones.android.control], ['ready', 'me']);
    r.set('devices.json', JSON.stringify([phone('UDID-A', 'wired')]));
    await r.phones((p) => p.ios.state === 'ready', 'back');
    await r.quit(r.server);
  });

  test('Disconnect releases one phone: all its sessions, its link and its logs; Connect brings it back', async (t) => {
    const r = await both(t);
    const theirs = await r.aiSession();
    const droid = await r.aiSession('Android');
    const picture = await r.stream('/api/screen?p=ios');
    const syslog = r.running('idevicesyslog');
    const logcat = r.logcat(); // the short adb commands come and go
    assert.deepStrictEqual(await r.api('disconnect?p=ios'), { ok: true });
    await r.phones((p) => p.ios.state === 'released' && p.ios.session === null, 'released');
    await until(() => r.calls(`deleted ${theirs}`).length && !r.running('iproxy').length && r.count('terminated') && !syslog.some(alive), 'all of the iPhone ended');
    await until(() => picture.ended, 'picture ended');
    assert.strictEqual((await r.request(r.port, '/api/screen?p=ios')).code, 503);
    const status = await r.phones(() => true, 'status');
    assert.deepStrictEqual([status.phones.android.state, status.phones.android.session.id], ['ready', droid]);
    assert.ok(logcat.every(alive) && r.running('appium.js').length === 1);
    assert.strictEqual(r.calls(`deleted ${droid}`).length, 0);
    await sleep(2500); // nothing may come back
    assert.strictEqual(r.running('iproxy').length + r.running('idevicesyslog').length, 0);
    await r.api('connect?p=ios');
    await r.phones((p) => p.ios.state === 'ready', 'connected again');
    // Disconnect and at once Connect: the last one wins.
    await r.api('disconnect?p=ios');
    await r.api('connect?p=ios');
    await r.phones((p) => p.ios.state === 'ready', 'the last button');
    await until(() => r.running('iproxy').length === 1 && r.running('idevicesyslog').length === 1, 'one of each');
    await r.api('disconnect?p=android');
    await until(() => !logcat.some(alive), 'logcat ended');
    assert.strictEqual((await r.phones((p) => p.android.state === 'released', 'released')).phones.ios.state, 'ready');
    await r.quit(r.server);
  });

  test('a released phone comes back when the cable is plugged in again', async (t) => {
    const r = await both(t);
    await r.api('disconnect?p=android');
    r.set('android-state', '');
    // Three empty answers, or adb may only have hiccuped.
    await r.until((s) => s.android.state === null, 'unplugged');
    assert.strictEqual((await r.phones(() => true, 'status')).phones.android.state, 'released');
    r.set('android-state', 'device');
    await r.phones((p) => p.android.state === 'ready', 'wanted again');
    r.set('android-state', 'unauthorized');
    await r.phones((p) => p.android.state === 'attention' && p.android.reason === 'unauthorized', 'unauthorized');
    await r.quit(r.server);
  });

  test('the live screen: iPhone relay and Android screenshots, only while watched', async (t) => {
    const r = await both(t);
    const ios = await r.stream('/api/screen?p=ios');
    const droid = await r.stream('/api/screen?p=android');
    await until(() => ios.text.split('JPEG').length > 2 && droid.text.split('image/png').length > 2, 'pictures');
    assert.match(ios.type, /^multipart\/x-mixed-replace; boundary=frame$/);
    assert.ok(ios.text.startsWith('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\nJPEG\r\n'));
    ios.close();
    droid.close();
    const shots = () => r.calls('start adb ').filter((l) => l.includes('screencap')).length;
    await until(() => r.count('mjpeg closed') === 1, 'the source closed');
    await sleep(500);
    const taken = shots();
    await sleep(1000);
    assert.strictEqual(shots(), taken, 'nobody watches');
    assert.strictEqual((await r.request(r.port, '/api/screen?p=x')).code, 503);
    await r.quit(r.server);
  });

  test('what the AI does is told, a note is shown, the proxy changes nothing', async (t) => {
    const r = await both(t);
    const id = await r.aiSession();
    await r.ai('POST', `/session/${id}/element`, { using: 'accessibility id', value: 'Pay' });
    await r.ai('POST', `/session/${id}/element/e1/click`, {});
    await r.ai('POST', `/session/${id}/element/e1/value`, { text: 'AI-SECRET' });
    const missing = await r.ai('POST', `/session/${id}/element`, { using: 'id', value: 'missing' });
    assert.deepStrictEqual(missing, { code: 404, value: { error: 'no such element', message: 'none' } });
    await r.ai('GET', `/session/${id}/screenshot`);
    await r.ai('GET', `/session/${id}/screenshot`);
    assert.ok(r.file('bodies').includes('AI-SECRET'), 'Appium got the text');
    assert.deepStrictEqual(await r.api('note', { text: 'Checking <b>payment</b>\u0007' }), { ok: true });
    assert.strictEqual((await r.api('note', {})).error, 'failed');
    const feed = await r.feed();
    const of = (kind) => feed.find((e) => e.kind === kind);
    assert.deepStrictEqual(of('tapped').text, { target: 'Pay' });
    assert.deepStrictEqual(of('typed').text, { n: 9, target: 'Pay' });
    assert.deepStrictEqual(of('notFound').text, { target: 'missing' });
    // Two lines instead of one if the phone tells something of its own between the two looks.
    const looks = feed.filter((e) => e.kind === 'looked').reduce((n, e) => n + e.count, 0);
    assert.strictEqual(looks, 2, JSON.stringify(feed.map((e) => [e.p, e.phone, e.kind, e.count])));
    assert.strictEqual(of('note').text.message, 'Checking <b>payment</b>');
    assert.ok(!JSON.stringify(feed).includes('SECRET') && !r.log('actions.log').includes('SECRET'));
    assert.strictEqual((await r.request(r.port, '/api/note', { method: 'POST', body: '{}' })).code, 403);
    await r.quit(r.server);
  });

  test('logs: all to the full file, errors to the panel and the feed, app mode, clear, save', async (t) => {
    const r = await both(t);
    r.set('front.json', JSON.stringify({ bundleId: 'com.shop', name: 'Shop', pid: 77 }));
    await r.phones((p) => p.ios.app && p.ios.app.id === 'com.shop' && p.android.app && p.android.app.id === 'com.droid.shop', 'the apps in front');
    const add = (file, text) => fs.appendFileSync(path.join(r.dir, file), text);
    add('syslog.in', 'Dec 22 10:00:00.000000 Shop(CoreFoundation)[77] <Notice>: plain li');
    add('syslog.in', 'ne one\nDec 22 10:00:00.000000 Shop[77] <Error>: fatal error: boom\nDec 22 10:00:00.000000 Other[5] <Error>: fatal error: not ours\n');
    add('logcat.in', '12-22 10:00:00.000 E/AndroidRuntime( 555): java.lang.Boom\n12-22 10:00:00.000 I/x( 1): droid noise\n');
    await until(() => r.log('iphone.log').includes('not ours') && r.log('android.log').includes('java.lang.Boom'), 'the panel');
    assert.ok(r.log('iphone-full.log').includes('plain line one\n') && !r.log('iphone.log').includes('plain line one'));
    assert.ok(r.log('android-full.log').includes('droid noise') && !r.log('android.log').includes('droid noise'));
    await r.sees((e) => e.kind === 'appError' && e.p === 'android', 'android error');
    const errors = (await r.feed()).filter((e) => e.kind === 'appError').map((e) => `${e.p} ${e.text.app} ${e.text.message}`);
    assert.deepStrictEqual(errors.sort(), ['android com.droid.shop java.lang.Boom', 'ios Shop fatal error: boom']);
    await r.api('log-mode?p=ios&mode=app');
    add('syslog.in', 'Dec 22 10:00:01 iPhone Shop[77] <Notice>: now shown\n');
    await until(() => r.log('iphone.log').includes('now shown'), 'whole app');

    const panel = await r.stream('/api/logs/iphone');
    await until(() => panel.text.includes('now shown'), 'the panel stream');
    assert.deepStrictEqual(await r.api('clear-log?name=iphone'), { ok: true });
    await until(() => panel.text.includes('\\u0000RESET'), 'reset');
    const again = await r.stream('/api/logs/iphone');
    add('syslog.in', 'Dec 22 10:00:02 iPhone Shop[77] <Notice>: after clear\n');
    await until(() => again.text.includes('after clear'), 'new lines');
    assert.ok(!again.text.includes('now shown') && r.log('iphone.log').includes('now shown'), 'hidden, not deleted');
    panel.close();
    again.close();

    const saved = await r.api('save-logs?p=ios');
    assert.match(saved.dir, /Downloads\/PhoneLab iPhone \d{4}-\d\d-\d\d\/\d\d-\d\d-\d\d logs$/);
    assert.deepStrictEqual(fs.readdirSync(saved.dir).sort(), ['actions.log', 'appium.log', 'link.log', 'phone-app.log', 'phone-full.log', 'screenshot.png', 'summary.md'].filter((f) => f !== 'appium.log' || r.log('appium.log')));
    assert.ok(read(path.join(saved.dir, 'phone-full.log')).includes('plain line one'));
    assert.match(read(path.join(saved.dir, 'summary.md')), /appError: fatal error: boom/);
    const event = (await r.feed()).find((e) => e.kind === 'appError' && e.p === 'ios');
    const bug = await r.api(`save-logs?p=ios&around=${event.id}`);
    assert.match(bug.dir, / bug$/);
    const shot = await r.api('screenshot?p=android');
    assert.match(shot.file, /PhoneLab Android \d{4}-\d\d-\d\d\/\d\d-\d\d-\d\d Android\.png$/);
    assert.strictEqual(fs.readFileSync(shot.file).subarray(0, 4).toString('latin1'), '\x89PNG');
    assert.ok((await r.api('screenshot?p=ios')).ok);
    await r.phones((p, s) => s.files.ios.screenshots === 1 && s.files.ios.logs === 2 && s.files.android.screenshots === 1 && s.files.android.logs === 0, 'the counts');
    assert.strictEqual(r.calls('appium POST /session').length, 0, 'pictures need no session');
    await r.quit(r.server);
  });

  test('screenshot errors: no picture, no session, not saved', async (t) => {
    const r = await both(t);
    r.set('no-shot');
    for (const p of ['ios', 'android']) assert.strictEqual((await r.api(`screenshot?p=${p}`)).error, 'no-picture', p);
    r.set('devices.json', JSON.stringify([phone('UDID-A', 'localNetwork')]));
    await r.phones((p) => p.ios.reason === 'wifi', 'wifi');
    assert.strictEqual((await r.api('screenshot?p=ios')).error, 'no-session');
    fs.rmSync(path.join(r.dir, 'no-shot'));
    fs.writeFileSync(path.join(r.dir, 'home/Downloads'), 'not a folder');
    const res = await r.api('screenshot?p=android');
    assert.strictEqual(res.error, 'not-saved');
    assert.ok(res.message);
    await r.quit(r.server);
  });

  test('log files that cannot be written: the server lives', async (t) => {
    const r = await lab(t);
    const logs = path.join(r.dir, 'app/logs');
    fs.mkdirSync(logs);
    const names = ['link', 'appium', 'android', 'iphone', 'wda', 'iphone-full', 'android-full', 'actions'].map((n) => `${n}.log`);
    for (const name of names) fs.writeFileSync(path.join(logs, name), '', { mode: 0o444 });
    fs.chmodSync(logs, 0o555);
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'install-wda\n');
    const server = await r.open();
    await r.ready();
    r.set('syslog.in', 'Dec 22 10:00:00 iPhone A[1] <Error>: fatal error\n');
    r.set('logcat.in', 'x\n');
    for (const name of ['wda/renew', 'note', 'log-mode?p=ios&mode=app', 'log-mode?p=android&mode=app', 'clear-log?name=link',
      'save-logs?p=ios', 'appium/restart?for=ios']) await r.post(name);
    await until(() => r.count('installed'), 'the renewal ran');
    await r.ready();
    await r.post('disconnect?p=android');
    await r.post('appium/stop');
    await r.until((s) => !s.appium.running, 'stopped');
    assert.strictEqual(server.exitCode, null, server.output);
    await r.quit(server);
    fs.chmodSync(logs, 0o755); // the temp folder is removed after the test
  });

  test('Appium dies while in control: control ends, the status says why, the screen stays', async (t) => {
    const r = await both(t);
    await r.api('control?p=ios&on=1&page=p1');
    process.kill(r.running('appium.js')[0], 'SIGKILL');
    const status = await r.phones((p, s) => !s.appium.running && p.ios.control === null && p.ios.session === null, 'ended');
    assert.match(status.appium.problem, /stopped/);
    assert.strictEqual(status.phones.ios.state, 'ready');
    const picture = await r.stream('/api/screen?p=ios');
    await until(() => picture.text.includes('JPEG'), 'the screen works without Appium');
    picture.close();
    await r.api('retry?p=ios');
    await r.phones((p, s) => s.appium.ready && !s.appium.problem && p.ios.state === 'ready', 'retried');
    await r.quit(r.server);
  });

  test('Quit while in control, with watchers, leaves nothing', async (t) => {
    const r = await both(t);
    await r.api('control?p=ios&on=1&page=p1');
    const streams = [await r.stream('/api/screen?p=ios'), await r.stream('/api/screen?p=android'), await r.stream('/api/actions?page=p1')];
    await r.quit(r.server);
    assert.ok(streams.every((s) => s.ended));
  });

  test('a renewal gets the bundle ID, and what a killed one left is put back at the start', async (t) => {
    const r = await lab(t);
    const kept = path.join(r.dir, 'app/run/wda-profiles');
    const profiles = path.join(r.dir, 'home/Library/Developer/Xcode/UserData/Provisioning Profiles');
    for (const d of [kept, profiles]) fs.mkdirSync(d, { recursive: true });
    const profile = (days) => `<plist version="1.0"><dict><key>IsXcodeManaged</key><true/><key>Entitlements</key><dict><key>application-identifier</key>
      <string>T.com.x.WebDriverAgentRunner.xctrunner</string></dict><key>ExpirationDate</key><date>${new Date(Date.now() + days * 864e5).toISOString().slice(0, 19)}Z</date></dict></plist>`;
    fs.writeFileSync(path.join(kept, 'old.mobileprovision'), profile(3));
    fs.writeFileSync(path.join(kept, 'before'), 'old.mobileprovision\n');
    fs.writeFileSync(path.join(profiles, 'new.mobileprovision'), profile(7));
    fs.copyFileSync(path.join(ROOT, 'wda-renew.sh'), path.join(r.dir, 'app/wda-renew.sh'));
    const server = await r.open();
    await r.until((s) => s.wda.daysLeft !== null, 'the date');
    assert.ok((await r.status()).wda.daysLeft <= 3);
    assert.deepStrictEqual(fs.readdirSync(profiles), ['old.mobileprovision']);
    assert.ok(!fs.existsSync(kept));
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'echo "$3" > "$FAKE_DIR/bundle"\n');
    await r.post('wda/renew');
    await until(() => fs.existsSync(path.join(r.dir, 'bundle')), 'the renewal ran');
    await until(() => fs.readFileSync(path.join(r.dir, 'bundle'), 'utf8') === 'com.x.WebDriverAgentRunner\n', 'bundle ID');
    await r.quit(server);
  });

  test('listing the phones is no work with one: the AI lamp stays off', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    const ask = (method, params) => r.request(r.port, '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    await ask('tools/list', {});
    await ask('tools/call', { name: 'phones', arguments: {} });
    assert.deepStrictEqual((await r.status()).ai, { ios: { ago: null }, android: { ago: null } });
    await r.quit(server);
  });

  test('the status says how the last renewal ended, and Appium that fell silent is not starting', async (t) => {
    const r = await lab(t, { config: { timing: { profiles: 300 } } });
    const profiles = path.join(r.dir, 'home/Library/Developer/Xcode/UserData/Provisioning Profiles');
    fs.mkdirSync(profiles, { recursive: true });
    const date = (days) => `<key>application-identifier</key><string>T.com.x.WebDriverAgentRunner</string><key>ExpirationDate</key><date>${new Date(Date.now() + days * 864e5).toISOString()}</date>`;
    const file = path.join(profiles, 'a.mobileprovision');
    fs.writeFileSync(file, date(3));
    fs.writeFileSync(path.join(r.dir, 'next'), date(7));
    const server = await r.open();
    await r.ready();
    await r.until((s) => s.wda.daysLeft !== null, 'the date');
    assert.strictEqual((await r.status()).wda.last, null);
    const renew = async (script) => {
      const at = ((await r.status()).wda.last || {}).at;
      fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), script);
      await r.post('wda/renew');
      let end;
      await r.until((s) => { end = s.wda; return s.wda.last && s.wda.last.at !== at; }, 'the end');
      assert.strictEqual(end.renewing, false);
      return [end.last.result, end.daysLeft > 6];
    };
    assert.deepStrictEqual(await renew('exit 4\n'), ['failed', false]);
    assert.deepStrictEqual(await renew('exit 0\n'), ['same', false]);
    await sleep(1000); // read again, the same date: it stays
    assert.strictEqual((await r.status()).wda.last.result, 'same');
    fs.writeFileSync(file, date(4)); // signed in Xcode
    await r.until((s) => s.wda.last === null, 'another date: the old result is gone');
    assert.deepStrictEqual(await renew(`cp "$FAKE_DIR/next" "${file}"\n`), ['renewed', true]);
    await r.ready();
    assert.strictEqual((await r.status()).appium.silent, false);
    const [pid] = r.running('appium.js');
    process.kill(pid, 'SIGSTOP');
    await r.until((s) => s.appium.silent && s.appium.running && !s.appium.ready, 'silent');
    process.kill(pid, 'SIGCONT');
    await r.until((s) => s.appium.ready && !s.appium.silent, 'answers again');
    await r.quit(server);
  });

  test('what Save log keeps is a setting: errors only at first, and it outlives the server', async (t) => {
    const r = await lab(t, { errorsOnly: true });
    let server = await r.open();
    await r.ready();
    r.set('syslog.in', 'Dec 22 10:00:00 iPhone A[1] <Notice>: plain\n');
    await until(() => { try { return fs.readFileSync(path.join(r.dir, 'app/logs/iphone-full.log'), 'utf8').includes('plain'); } catch { return false; } }, 'the log');
    const files = async () => fs.readdirSync(JSON.parse((await r.request(r.port, '/api/save-logs?p=ios', { method: 'POST', headers: { 'X-Phone-Lab': '1' } })).text).dir);
    assert.strictEqual((await r.status()).saveMode, 'errors');
    assert.ok(!(await files()).includes('phone-full.log'));
    const bad = await r.request(r.port, '/api/save-mode?mode=x', { method: 'POST', headers: { 'X-Phone-Lab': '1' } });
    assert.match(bad.text, /mode must be/);
    const forbidden = await r.request(r.port, '/api/save-mode?mode=full', { method: 'POST' });
    assert.strictEqual(forbidden.code, 403);
    // A setting that cannot be written holds until Quit, and the answer says so.
    const file = path.join(r.dir, 'app/run/settings.json');
    fs.rmSync(file, { force: true });
    fs.mkdirSync(file);
    const set = async (mode) => JSON.parse((await r.request(r.port, `/api/save-mode?mode=${mode}`, { method: 'POST', headers: { 'X-Phone-Lab': '1' } })).text);
    assert.deepStrictEqual(await set('full'), { ok: true, saveMode: 'full', kept: false });
    fs.rmdirSync(file);
    assert.deepStrictEqual(await set('full'), { ok: true, saveMode: 'full', kept: true });
    assert.ok((await files()).includes('phone-full.log'));
    await r.quit(server);
    server = await r.open();
    assert.strictEqual((await r.status()).saveMode, 'full');
    await r.quit(server);
    for (const bad of ['{"saveMode":"fu', 'null', '{"saveMode":"x"}']) {
      fs.writeFileSync(file, bad);
      server = await r.open();
      assert.strictEqual((await r.status()).saveMode, 'errors', bad);
      await r.quit(server);
    }
  });

  test('putting the profiles back cannot hold the start', async (t) => {
    const r = await lab(t);
    const kept = path.join(r.dir, 'app/run/wda-profiles');
    fs.mkdirSync(kept, { recursive: true });
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), "trap '' TERM\nfor i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do sleep 1; done\n");
    const from = Date.now();
    const server = await r.open();
    assert.ok(Date.now() - from < 11000, `${Date.now() - from} ms`);
    await r.quit(server);
  });

  test('the date is read while the profile is set aside', async (t) => {
    const r = await lab(t, { config: { timing: { profiles: 300 } } });
    const server = await r.open();
    await sleep(500);
    assert.strictEqual((await r.status()).wda.daysLeft, null);
    const kept = path.join(r.dir, 'app/run/wda-profiles');
    fs.mkdirSync(kept, { recursive: true });
    fs.writeFileSync(path.join(kept, 'old.mobileprovision'), `<key>application-identifier</key><string>T.com.x.WebDriverAgentRunner</string>
      <key>ExpirationDate</key><date>${new Date(Date.now() + 3 * 864e5).toISOString()}</date>`);
    await r.until((s) => s.wda.daysLeft !== null, 'the date');
    await r.quit(server);
  });

  test('a renewal that ignores SIGTERM: Quit ends the whole group', async (t) => {
    const r = await both(t);
    r.set('stubborn');
    await r.api('wda/renew');
    await until(() => r.running('xcodebuild').length, 'build');
    await r.quit(r.server);
    assert.strictEqual(r.count('installed'), 0);
  });

  test('a renewal that ignores SIGTERM, left by a killed server: the next one ends it before the link starts', async (t) => {
    for (const leaderDies of [false, true]) {
      const r = await lab(t);
      const first = await r.open();
      await r.ready();
      r.set('stubborn');
      await r.post('wda/renew');
      await until(() => r.running('xcodebuild').length, 'build');
      const build = r.running('xcodebuild');
      const record = () => JSON.parse(fs.readFileSync(path.join(r.dir, 'app/run/children.json'), 'utf8')).find((c) => c.group);
      await until(() => ((record() || {}).members || []).some((m) => m.pid === build[0]), 'the build is on record');
      const leader = record().pid;
      first.kill('SIGKILL');
      await first.done;
      if (leaderDies) process.kill(leader, 'SIGKILL');
      const before = r.events().length;
      const second = await r.open();
      assert.deepStrictEqual(build.filter(alive), [], `leader dead: ${leaderDies}`);
      await r.ready();
      assert.ok(r.events().slice(before).some((l) => l.startsWith('start iproxy ')));
      await r.quit(second);
    }
  });

  test('a renewal whose script ends but leaves a build: the link waits for the whole group', async (t) => {
    const r = await both(t);
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'xcodebuild >/dev/null 2>&1 &\nsleep 1\n');
    r.set('stubborn'); // only SIGKILL ends it
    await r.api('wda/renew');
    await until(() => r.running('xcodebuild').length, 'build');
    const build = r.running('xcodebuild');
    await until(() => !r.running('iproxy').length, 'link closed');
    await until(() => r.running('iproxy').length, 'link again');
    assert.deepStrictEqual(build.filter(alive), [], 'not while the group lives');
    await r.quit(r.server);
  });
});

test.describe('one stream for the page', { timeout: 120000 }, () => {
  test('actions and logs together, reset, unknown names, and the page that goes away', async (t) => {
    const r = await both(t, { config: { timing: { closed: 1500 } } });
    assert.strictEqual((await r.request(r.port, '/api/events?page=p1&logs=iphone,../x')).code, 404);
    assert.strictEqual((await r.request(r.port, '/api/events?logs=constructor')).code, 404);
    const messages = (stream) => stream.text.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    fs.appendFileSync(path.join(r.dir, 'syslog.in'), 'Dec 22 10:00:00 iPhone A[1] <Error>: fatal error one\n');
    await until(() => r.log('iphone.log').includes('one'), 'the panel file');
    const bare = await r.stream('/api/events?page=p2&logs=');
    const stream = await r.stream('/api/events?page=p1&logs=iphone,link');
    const has = (s, check) => until(() => messages(s).some(check), 'a message');
    await has(stream, (m) => m.type === 'log' && m.name === 'iphone' && m.text.includes('fatal error one'));
    await has(stream, (m) => m.type === 'log' && m.name === 'link');
    await has(stream, (m) => m.type === 'action' && m.event.kind === 'connected');
    await has(bare, (m) => m.type === 'action');
    await r.api('control?p=ios&on=1&page=p1');
    await has(stream, (m) => m.type === 'action' && m.event.kind === 'control');
    await r.api('clear-log?name=iphone');
    await has(stream, (m) => m.name === 'iphone' && m.reset === true);
    assert.ok(!messages(bare).some((m) => m.type === 'log'));
    // The page reopens the stream when its set of logs changes.
    stream.close();
    await sleep(300);
    const reopened = await r.stream('/api/events?page=p1&logs=appium');
    await sleep(2000);
    await r.phones((p) => p.ios.control === 'me', 'still held');
    reopened.close();
    await r.phones((p) => p.ios.control === null, 'the page is gone', 'p2');
    bare.close();
    await r.quit(r.server);
  });
});

// A provisioning profile of WebDriverAgent that runs out in this many days.
function profile(r, days) {
  const dir = path.join(r.dir, 'home/Library/MobileDevice/Provisioning Profiles');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.mobileprovision'), `<key>application-identifier</key><string>TEAM.com.x.WebDriverAgentRunner.xctrunner</string>
<key>ExpirationDate</key><date>${new Date(Date.now() + days * 86400000).toISOString()}</date>`);
}

test.describe('fixes after the review and the real phone', { concurrency: 4, timeout: 300000 }, () => {
  test('a frozen Appium: the status answers once and the server lives', async (t) => {
    const r = await both(t);
    const [pid] = r.running('appium.js');
    process.kill(pid, 'SIGSTOP');
    t.after(() => { if (alive(pid)) process.kill(pid, 'SIGCONT'); });
    for (let i = 0; i < 2; i += 1) {
      const res = await r.request(r.port, '/api/status');
      assert.strictEqual(JSON.parse(res.text).appium.ready, false);
    }
    await sleep(500);
    assert.strictEqual(r.server.exitCode, null, r.server.output);
    process.kill(pid, 'SIGCONT');
    await r.quit(r.server);
  });

  test('a phone that stops being ready releases control, so the AI is let in again', async (t) => {
    const r = await both(t);
    // The AI's own sessions: ours would end with the new WDA.
    await r.aiSession();
    await r.aiSession('Android');
    await r.api('control?p=ios&on=1&page=p1');
    await r.api('control?p=android&on=1&page=p1');
    const { phones } = await r.phones((p) => p.ios.control === 'me' && p.android.control === 'me', 'held');
    r.set('android-state', 'unauthorized');
    r.set('launch-fails');
    fs.rmSync(path.join(r.dir, 'wda-alive'));
    await r.phones((p) => p.android.state === 'attention' && p.android.control === null, 'Android released');
    await r.phones((p) => p.ios.state !== 'ready' && p.ios.control === null, 'iPhone released');
    for (const p of ['ios', 'android']) assert.strictEqual((await r.ai('POST', `/session/${phones[p].session.id}/element/e1/click`, {})).code, 200, p);
    await r.quit(r.server);
  });

  test('the phone stops being ready while control is being taken: the page is told', async (t) => {
    const r = await both(t);
    r.set('create-ms', 8000);
    const taking = r.api('control?p=android&on=1&page=p1');
    await until(() => r.calls('appium POST /session').length === 1, 'our request');
    r.set('android-state', 'unauthorized');
    assert.strictEqual((await taking).error, 'no-session');
    await r.quit(r.server);
  });

  test('the AI waits for our session to be made and deleted, longer than for a plain delete', async (t) => {
    const r = await both(t, { config: { timing: { hold: 300 } } });
    r.set('create-ms', 1500);
    r.set('delete-ms', 1000);
    const taking = r.api('control?p=ios&on=1&page=p1');
    await until(() => r.calls('appium POST /session').length === 1, 'our request');
    r.set('create-ms', 0);
    const theirs = await r.aiSession();
    const order = r.events().filter((l) => /^(created|deleted)/.test(l)).map((l) => l.replace(/-\d+$/, ''));
    assert.deepStrictEqual(order, ['created ours', 'deleted ours', 'created client'], theirs);
    assert.strictEqual((await taking).error, 'no-session');
    await r.quit(r.server);
  });

  test('a plain delete holds the AI for a short time only', async (t) => {
    const r = await both(t, { config: { timing: { hold: 300 } } });
    await r.api('elements?p=ios');
    r.set('delete-ms', 3000);
    await r.aiSession();
    assert.strictEqual(r.calls('deleted').length, 0, 'did not wait for the whole delete');
    await until(() => r.calls('deleted ours').length, 'deleted later');
    await r.quit(r.server);
  });

  test('by default control outlives a reload of the event stream and ends 8 s after the page is gone', async (t) => {
    const r = await both(t, { config: { timing: { closed: undefined } } });
    const actions = await r.stream('/api/actions?page=p1');
    await r.api('control?p=android&on=1&page=p1');
    actions.close();
    const at = Date.now();
    await sleep(5000); // a browser comes back after about 3 s
    assert.strictEqual((await r.phones(() => true, 'status', 'p2')).phones.android.control, 'other');
    await r.phones((p) => p.android.control === null, 'released', 'p2');
    assert.ok(Date.now() - at >= 7900 && Date.now() - at < 14000, `${Date.now() - at}`);
    await r.quit(r.server);
  });

  test('one failed and one empty answer of adb change nothing', async (t) => {
    const r = await both(t);
    await r.api('control?p=android&on=1&page=p1');
    await until(() => r.logcat().length, 'logcat');
    const logcat = r.logcat();
    for (const [flag, line] of [['adb-fail', 'adb failed'], ['adb-empty', 'adb empty']]) {
      r.set(flag);
      await until(() => r.count(line), line);
      await sleep(1500);
      const { android } = (await r.phones(() => true, 'status')).phones;
      assert.deepStrictEqual([android.state, android.control], ['ready', 'me'], flag);
    }
    assert.deepStrictEqual(r.logcat(), logcat);
    assert.strictEqual(r.calls('deleted').length, 0);
    await r.quit(r.server);
  });

  test('the days left are counted anew, the profile is read again, renewal by itself happens once', async (t) => {
    const r = await lab(t, { config: { timing: { profiles: 700 } } });
    profile(r, 3);
    const server = await r.open();
    await r.until((s) => s.wda.daysLeft !== null && s.wda.daysLeft <= 3, 'three days');
    assert.strictEqual(r.count('installed'), 0);
    const first = (await r.status()).wda.daysLeft;
    profile(r, 0.5);
    await r.until((s) => s.wda.daysLeft !== null && s.wda.daysLeft < first - 1, 'read again');
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'install-wda\n');
    await until(() => r.count('installed') === 1, 'renewed');
    for (let i = 0; i < 2; i += 1) await r.post('start?for=ios');
    await sleep(3000);
    assert.strictEqual(r.count('installed'), 1, 'once per run, and /api/start does not renew');
    await r.quit(server);
  });

  test('renewal by itself never installs the helper on an iPhone that does not have it', async (t) => {
    const helper = JSON.stringify([{ bundleIdentifier: 'com.x.WebDriverAgentRunner.xctrunner', name: 'WebDriverAgentRunner-Runner' }]);
    const other = JSON.stringify([{ bundleIdentifier: 'com.x.WebDriverAgentRunner', name: 'x' }, null]);
    const r = await lab(t, { config: { timing: { profiles: 300, helper: 200 } } });
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'echo "renew $1" >> "$FAKE_DIR/events"\n');
    const renewed = () => r.events().filter((l) => l.startsWith('renew '));
    const asked = async (what) => { const n = r.count('apps'); await until(() => r.count('apps') >= n + 3, what); };
    r.set('apps.json', other);
    profile(r, 0.5);
    const server = await r.open();
    await asked('the helper was removed');
    assert.deepStrictEqual(renewed(), []);
    r.set('apps.json', 'no list');
    await asked('the list cannot be read');
    assert.deepStrictEqual(renewed(), []);
    r.set('apps.json', other);
    r.set('devices.json', JSON.stringify([phone('UDID-B', 'wired')]));
    await r.until((s) => s.device.udid === 'UDID-B', 'another iPhone');
    await r.post('start?for=ios');
    await asked('it has no helper');
    assert.deepStrictEqual(renewed(), []);
    // The button installs it, and that is not the one time by itself.
    await r.post('wda/renew');
    await until(() => renewed().length === 1, 'the button');
    r.set('apps.json', helper);
    await until(() => renewed().length === 2, 'by itself, now that it is there');
    await sleep(1500);
    assert.deepStrictEqual(renewed(), ['renew UDID-B', 'renew UDID-B']);
    await r.quit(server);
  });

  test('renewal by itself: the iPhone is swapped while its apps are listed', async (t) => {
    const r = await lab(t, { config: { timing: { profiles: 300, helper: 60000 } } });
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'install-wda\n');
    const file = path.join(r.dir, 'bin/xcrun');
    const list = "else if (args[3] === 'apps') {";
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes(list));
    fs.writeFileSync(file, text.replace(list, `${list} if (args.some((x) => x.includes('/installed-'))) note('listing'); while (!has('go')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);`));
    profile(r, 0.5);
    const server = await r.open();
    await until(() => r.count('listing'), 'the list of the first one');
    r.set('devices.json', JSON.stringify([phone('UDID-B', 'wired')]));
    await r.until((s) => s.device.udid === 'UDID-B', 'another iPhone');
    await r.post('start?for=ios');
    r.set('go');
    await until(() => r.count('apps'), 'the list is there');
    await sleep(1500);
    assert.strictEqual(r.count('installed'), 0);
    await r.quit(server);
  });

  test('renewal by itself: a session begins while the apps are listed', async (t) => {
    const r = await lab(t, { config: { timing: { profiles: 300, helper: 60000 } } });
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'install-wda\n');
    const file = path.join(r.dir, 'bin/xcrun');
    const list = "else if (args[3] === 'apps') {";
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(list, `${list} if (args.some((x) => x.includes('/installed-'))) note('listing'); while (!has('go')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);`));
    profile(r, 5);
    const server = await r.open();
    await r.ready();
    profile(r, 0.5);
    await until(() => r.count('listing'), 'the list');
    await r.request(r.appiumPort, '/session', { method: 'POST', body: JSON.stringify({ capabilities: { alwaysMatch: { platformName: 'iOS' } } }) });
    r.set('go');
    await until(() => r.count('apps') && !r.running('xcrun').length, 'the list is there');
    await sleep(1500);
    assert.strictEqual(r.count('installed'), 0);
    await r.quit(server);
  });

  test('a profile that runs out is not renewed under a session, only after it', async (t) => {
    const r = await lab(t, { config: { timing: { profiles: 500 } } });
    profile(r, 5);
    const server = await r.open();
    await r.ready();
    const made = await r.request(r.appiumPort, '/session', { method: 'POST', body: JSON.stringify({ capabilities: { alwaysMatch: { platformName: 'iOS' } } }) });
    const { sessionId } = JSON.parse(made.text).value;
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'install-wda\n');
    profile(r, 0.5);
    await r.until((s) => s.wda.daysLeft !== null && s.wda.daysLeft <= 1, 'runs out');
    await sleep(2500);
    assert.strictEqual(r.count('installed'), 0);
    assert.strictEqual(r.running('iproxy').length, 1);
    await r.request(r.appiumPort, `/session/${sessionId}`, { method: 'DELETE' });
    await until(() => r.count('installed') === 1, 'renewed after the session');
    await r.quit(server);
  });

  test('a fresh log forgets what Clear hid', async (t) => {
    const r = await both(t);
    const add = (text) => fs.appendFileSync(path.join(r.dir, 'syslog.in'), `Dec 22 10:00:00.000000 App[1] <Error>: fatal error ${text}\n`);
    for (let i = 0; i < 20; i += 1) add('OLD');
    await until(() => r.log('iphone.log').split('OLD').length === 21, 'old lines');
    await r.api('clear-log?name=link');
    await r.api('disconnect?p=ios');
    fs.writeFileSync(path.join(r.dir, 'syslog.in'), '');
    // Another phone: the panel log starts again in the same file name.
    r.set('devices.json', JSON.stringify([phone('UDID-B', 'wired')]));
    await r.api('clear-log?name=iphone');
    await r.api('connect?p=ios');
    await until(() => !r.log('iphone.log').includes('OLD') && r.log('iphone.log').includes('UDID-B'), 'a fresh log');
    add('NEW-FIRST');
    for (let i = 0; i < 30; i += 1) add('later');
    await until(() => r.log('iphone.log').includes('later'), 'new lines');
    const panel = await r.stream('/api/logs/iphone');
    await until(() => panel.text.includes('later'), 'the panel');
    assert.ok(panel.text.includes('NEW-FIRST'), panel.text.slice(0, 300));
    panel.close();
    await r.quit(r.server);
  });

  test('appium.log has a size limit, Save log takes both files, history is pruned as the server runs', async (t) => {
    const r = await both(t, { config: { appiumLogMax: 4000, timing: { prune: 500 } } });
    r.set('chatter', 1500);
    await until(() => r.log('appium.log.1').includes('chatter') && r.log('appium.log').includes('chatter'), 'rotated');
    r.set('chatter', 0);
    assert.ok(r.log('appium.log').length <= 4000 && r.log('appium.log.1').length <= 4000);
    const saved = await r.api('save-logs?p=android');
    assert.ok(read(path.join(saved.dir, 'appium.log')).length > 4000, 'both files');
    const history = path.join(r.dir, 'app/logs/history');
    fs.mkdirSync(history, { recursive: true });
    const old = path.join(history, 'old.log');
    fs.writeFileSync(old, 'x');
    const then = new Date(Date.now() - 20 * 86400000);
    fs.utimesSync(old, then, then);
    await until(() => !fs.existsSync(old), 'pruned');
    await r.quit(r.server);
  });

  test('app names come from the phone; the saved folder has the log of the apps that were in front', async (t) => {
    const r = await lab(t);
    r.set('apps.json', JSON.stringify([{ bundleIdentifier: 'com.cafe.order', name: 'Coffee bar' }, null]));
    r.set('front.json', JSON.stringify({ bundleId: 'com.cafe.order', name: '', pid: 81 }));
    const server = await r.open();
    await r.until((s) => s.phones.ios.app && s.phones.ios.app.name === 'Coffee bar', 'the name');
    const add = (text) => fs.appendFileSync(path.join(r.dir, 'syslog.in'), text);
    r.log = (name) => read(path.join(r.dir, 'app/logs', name));
    add('Dec 22 12:12:14.091567 CoffeeBar(Foundation)[81] <Notice>: {\n    "kept": "continuation"\n}\n'
      + 'Dec 22 12:12:14.100000 SpringBoard(FrontBoard)[34] <Notice>: left out of the app log\n    dropped too\n'
      + 'Dec 22 12:12:14.200000 ReportCrash(OSAnalytics)[99] <Error>: Formulating report for corpse of other[7]\n');
    await until(() => r.log('iphone-full.log').includes('corpse'), 'the full log');
    // Another app, system one: not in the list, the last part of the bundle ID.
    r.set('front.json', JSON.stringify({ bundleId: 'com.apple.mobilesafari', name: '', pid: 90 }));
    await r.until((s) => s.phones.ios.app && s.phones.ios.app.name === 'mobilesafari', 'the short name');
    const res = await r.request(r.port, '/api/save-logs?p=ios', { method: 'POST', headers: { 'X-Phone-Lab': '1' } });
    const { dir } = JSON.parse(res.text);
    const app = read(path.join(dir, 'phone-app.log'));
    assert.ok(app.includes('continuation') && app.includes('corpse') && !app.includes('left out') && !app.includes('dropped'), app);
    const summary = read(path.join(dir, 'summary.md'));
    assert.match(summary, /1\. summary\.md[^\n]*\n2\. (actions\.log[^\n]*\n3\. )?phone-app\.log/);
    assert.match(summary, /phone-full\.log \(\d+\.\d MB\): [^\n]*search/);
    await r.quit(server);
  });

  test('Quit ends the short commands that have not answered', async (t) => {
    const r = await both(t);
    r.set('list-hang');
    await until(() => r.count('list hang'), 'a device check that hangs');
    await r.post('quit');
    await r.server.done;
    await until(() => !r.pids().some(alive), 'nothing left', 3000);
  });

  test('the font of the pages and its licence are served, nothing else from the folder', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    const get = (urlPath, headers) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: r.port, path: urlPath, headers, agent: false }, (res) => {
        res.resume();
        resolve([res.statusCode, res.headers['content-type']]);
      }).on('error', reject);
    });
    assert.deepStrictEqual(await get('/fonts/onest.woff2'), [200, 'font/woff2']);
    assert.deepStrictEqual(await get('/fonts/OFL.txt'), [200, 'text/plain; charset=utf-8']);
    for (const other of ['/fonts/../server.js', '/fonts/%2e%2e/server.js', '/fonts/..%2fserver.js', '/fonts/', '/fonts/other.woff2']) {
      assert.strictEqual((await get(other))[0], 404, other);
    }
    assert.strictEqual((await get('/fonts/onest.woff2', { Host: `evil.example:${r.port}` }))[0], 403);
    await r.quit(server);
  });
});

// ---------- the life of a connection: one test per row of its table ----------

const droid = (...lines) => lines.map(([serial, state]) => `${serial} ${state} model:Test_Phone`).join('\n');
const input = (r, p, body = { type: 'tap', x: 0.5, y: 0.5 }) => r.api(`input?p=${p}&page=p1`, body);
const tapsOn = (r, sid) => r.events().filter((l) => l.startsWith(`appium POST /session/${sid}/actions`)).length;

// Both phones in the user's hands on sessions of ours, apps on their screens, and an AI session nowhere near them.
async function inHand(t, options) {
  const r = await both(t, options);
  r.set('front.json', JSON.stringify({ bundleId: 'com.ios.shop', name: 'Shop', pid: 41 }));
  for (const p of ['ios', 'android']) assert.deepStrictEqual(await r.api(`control?p=${p}&on=1&page=p1`), { ok: true });
  const at = await r.phones((p) => p.ios.control === 'me' && p.android.control === 'me' && p.ios.app && p.android.app, 'both in hand, apps known');
  r.sid = { ios: at.phones.ios.session.id, android: at.phones.android.session.id };
  r.saved = async (p) => {
    const { dir } = await r.api(`save-logs?p=${p}`);
    return read(path.join(dir, 'summary.md'));
  };
  return r;
}

test.describe('the life of a connection', { concurrency: 4, timeout: 300000 }, () => {
  test('a hiccup of adb or devicectl: nothing changes', async (t) => {
    const r = await inHand(t);
    const before = (await r.phones(() => true, 'status')).phones;
    r.set('adb-fail');
    r.set('devicectl-fail');
    await until(() => r.count('adb failed') && r.count('devicectl failed'), 'both failed');
    r.set('adb-empty');
    await until(() => r.count('adb empty'), 'an empty list');
    await sleep(1200);
    const after = (await r.phones(() => true, 'status')).phones;
    for (const p of ['ios', 'android']) assert.deepStrictEqual([after[p].control, after[p].session, after[p].app], ['me', before[p].session, before[p].app], p);
    assert.strictEqual(r.calls('deleted').length, 0);
    assert.match(await r.saved('android'), /App: com\.droid\.shop/);
    await r.quit(r.server);
  });

  test('unplugged: control and our session end, the AI session stays, Save log still knows the phone and app', async (t) => {
    const r = await inHand(t);
    const theirs = await r.aiSession();
    fs.appendFileSync(path.join(r.dir, 'logcat.in'), '12-22 10:00:00.000 E/AndroidRuntime(  555): FATAL EXCEPTION: main\n');
    await until(() => r.log('android-full.log').includes('FATAL'), 'the crash is logged');
    r.set('android-state', '');
    r.set('devices.json', '[]');
    await r.phones((p) => p.ios.state === 'none' && p.android.state === 'none', 'both gone');
    await until(() => r.calls(`deleted ${r.sid.ios}`).length && r.calls(`deleted ${r.sid.android}`).length, 'ours removed');
    const { phones } = await r.phones(() => true, 'status');
    for (const p of ['ios', 'android']) assert.deepStrictEqual([phones[p].control, phones[p].app, phones[p].session && phones[p].session.owner], [null, null, null], p);
    assert.strictEqual(r.calls(`deleted ${theirs}`).length, 0);
    const { dir } = await r.api('save-logs?p=android');
    const summary = read(path.join(dir, 'summary.md'));
    assert.match(summary, /Phone: Test Phone/);
    assert.match(summary, /App: com\.droid\.shop/);
    assert.match(read(path.join(dir, 'phone-app.log')), /FATAL EXCEPTION/);
    await r.quit(r.server);
  });

  test('iPhone plugged in again: a WDA that may not act any more is started anew before the phone is ready', async (t) => {
    const r = await inHand(t);
    const launched = r.count('launched');
    const plugged = read(path.join(r.dir, 'devices.json'));
    r.set('devices.json', '[]');
    await r.phones((p) => p.ios.state === 'none', 'gone');
    r.set('wda-lost');
    r.set('devices.json', plugged);
    await r.phones((p) => p.ios.state === 'ready', 'back');
    assert.strictEqual(r.count('launched'), launched + 1);
    assert.ok(!fs.existsSync(path.join(r.dir, 'wda-lost')));
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    // One that kept its right is left alone.
    r.set('devices.json', '[]');
    await r.phones((p) => p.ios.state === 'none', 'gone again');
    r.set('devices.json', plugged);
    await r.phones((p) => p.ios.state === 'ready', 'back again');
    assert.strictEqual(r.count('launched'), launched + 1);
    await r.quit(r.server);
  });

  test('a cable that was out so shortly that no probe missed it: the app with pid 0 tells, WDA is started anew', async (t) => {
    const r = await inHand(t, { config: { timing: { front: 50 } } });
    const launched = r.count('launched');
    r.set('wda-lost');
    await until(() => r.count('launched') === launched + 1, 'launched again');
    const { phones } = await r.phones((p) => p.ios.state === 'ready', 'ready again');
    assert.notStrictEqual(phones.ios.app && phones.ios.app.id, 'local.pid.0');
    assert.match(await r.saved('ios'), /App: com\.ios\.shop/);
    await r.quit(r.server);
  });

  test('plugged in again: off and without our session; the same phone keeps its last app, another one does not', async (t) => {
    const r = await inHand(t);
    r.set('no-front');
    r.set('android-state', '');
    await r.phones((p) => p.android.state === 'none', 'gone');
    r.set('android-state', 'device');
    const back = await r.phones((p) => p.android.state === 'ready', 'back');
    assert.deepStrictEqual([back.phones.android.control, back.phones.android.session, back.phones.android.app], [null, null, null]);
    assert.match(await r.saved('android'), /App: com\.droid\.shop/);
    r.set('android-state', '');
    await r.phones((p) => p.android.state === 'none', 'gone again');
    r.set('android-list', droid(['SERIAL-2', 'device']));
    await r.phones((p) => p.android.state === 'ready', 'another');
    assert.match(await r.saved('android'), /App: unknown/);
    await r.quit(r.server);
  });

  test('Android: the phone in use stays picked; another one in its place starts over (guarantee 3)', async (t) => {
    const r = await inHand(t);
    // A second device is listed first: nothing moves.
    r.set('android-list', droid(['emulator-5554', 'device'], ['SERIAL-1', 'device']));
    await sleep(6000);
    assert.strictEqual((await r.phones(() => true, 'status')).phones.android.control, 'me');
    r.set('no-front');
    r.set('android-list', droid(['emulator-5554', 'device']));
    await r.phones((p) => p.android.control === null && p.android.app === null, 'released');
    await until(() => r.calls(`deleted ${r.sid.android}`).length, 'ours removed');
    assert.strictEqual((await input(r, 'android')).error, 'no-control');
    assert.strictEqual(tapsOn(r, r.sid.android), 0);
    assert.match(await r.saved('android'), /App: unknown/);
    assert.deepStrictEqual(await r.api('control?p=android&on=1&page=p1'), { ok: true });
    assert.match(r.file('bodies'), /"appium:udid":"emulator-5554"/);
    assert.deepStrictEqual(await input(r, 'android'), { ok: true });
    assert.strictEqual((await r.phones(() => true, 'status')).phones.ios.control, 'me');
    await r.quit(r.server);
  });

  test('iPhone: swapped for another without an empty moment: control and our session end', async (t) => {
    const r = await inHand(t);
    r.set('front.json', 'null');
    r.set('devices.json', JSON.stringify([phone('UDID-B', 'wired')]));
    await r.phones((p) => p.ios.name === 'UDID-B' && p.ios.control === null, 'released');
    await until(() => r.calls(`deleted ${r.sid.ios}`).length, 'ours removed');
    assert.strictEqual((await input(r, 'ios')).error, 'no-control');
    await r.phones((p) => p.ios.state === 'ready', 'the new one');
    assert.match(await r.saved('ios'), /App: unknown/);
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    assert.match(r.file('bodies'), /"appium:udid":"UDID-B"/);
    await r.quit(r.server);
  });

  test('WDA started anew by Retry: our old session is not used again, the AI session is left alone', async (t) => {
    const r = await inHand(t);
    const theirs = await r.aiSession('Android');
    r.set('front.json', 'null');
    fs.rmSync(path.join(r.dir, 'wda-alive'));
    await r.api('retry?p=ios');
    await until(() => r.calls(`deleted ${r.sid.ios}`).length, 'ours removed');
    await r.phones((p) => p.ios.state === 'ready' && p.ios.control === null && p.ios.app === null, 'ready again');
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    const next = (await r.phones(() => true, 'status')).phones.ios.session;
    assert.strictEqual(next.owner, 'phonelab');
    assert.notStrictEqual(next.id, r.sid.ios);
    assert.match(await r.saved('ios'), /App: com\.ios\.shop/);
    assert.strictEqual(r.calls(`deleted ${theirs}`).length, 0);
    await r.quit(r.server);
  });

  test('WDA that died by itself: a delete that hangs does not hang Take control', async (t) => {
    const r = await inHand(t);
    r.set('delete-ms', 15000);
    fs.rmSync(path.join(r.dir, 'wda-alive'));
    await until(() => r.count('launched') === 2, 'launched again');
    await r.phones((p) => p.ios.state === 'ready' && p.ios.control === null, 'ready again');
    const from = Date.now();
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    assert.ok(Date.now() - from < 12000, 'waited about 5 s, not for the delete');
    assert.notStrictEqual((await r.phones(() => true, 'status')).phones.ios.session.id, r.sid.ios);
    await r.quit(r.server);
  });

  test('another iPhone takes the place at once: nothing of the old one goes to it', async (t) => {
    const r = await inHand(t, { config: { timing: { front: 50 } } });
    r.set('front-UDID-A', JSON.stringify({ bundleId: 'com.app.of.a', name: 'A', pid: 41 }));
    r.set('front-UDID-B', JSON.stringify({ bundleId: 'com.apple.springboard' }));
    await r.phones((p) => p.ios.app && p.ios.app.id === 'com.app.of.a', 'the app of A');
    fs.appendFileSync(path.join(r.dir, 'syslog.in'), 'Dec 22 10:00:00.000000 A[41] <Error>: fatal error: of A\n');
    await r.sees((e) => e.kind === 'appError', 'the error of A');
    r.set('devices.json', JSON.stringify([phone('UDID-B', 'wired')]));
    const first = await r.phones((p) => p.ios.name === 'UDID-B', 'the other phone');
    assert.strictEqual(first.phones.ios.state, 'connecting', 'the link is still of the old phone');
    await r.phones((p) => p.ios.state === 'ready', 'its own link');
    await sleep(300);
    const summary = await r.saved('ios');
    assert.match(summary, /Phone: UDID-B[\s\S]*App: unknown[\s\S]*None seen/);
    await r.quit(r.server);
  });

  test('another iPhone on Wi-Fi, while the cable of the first one is out, takes nothing from it', async (t) => {
    const r = await inHand(t, { config: { timing: { front: 50 } } });
    r.set('front-UDID-A', JSON.stringify({ bundleId: 'com.app.of.a', name: 'A', pid: 41 }));
    await r.phones((p) => p.ios.app && p.ios.app.id === 'com.app.of.a', 'the app of A');
    fs.appendFileSync(path.join(r.dir, 'syslog.in'), 'Dec 22 10:00:00.000000 A[41] <Error>: fatal error: of A\n');
    await r.sees((e) => e.kind === 'appError', 'the error of A');
    r.set('devices.json', JSON.stringify([phone('UDID-B', 'localNetwork')]));
    await r.phones((p) => p.ios.reason === 'wifi', 'B on Wi-Fi');
    await sleep(300);
    const about = /Phone: UDID-A[\s\S]*App: com\.app\.of\.a[\s\S]*fatal error: of A/;
    assert.match(await r.saved('ios'), about);
    r.set('devices.json', JSON.stringify([phone('UDID-A', 'wired')]));
    await r.phones((p) => p.ios.state === 'ready', 'A again');
    assert.match(await r.saved('ios'), about);
    await r.quit(r.server);
  });

  test('every event is of a phone, and a report is made only about one of the phone of now', async (t) => {
    const r = await both(t);
    await r.phones((p) => p.android.app, 'the app in front');
    const tagNow = async () => (await r.phones(() => true, 'status')).phones.android.tag;
    const first = await tagNow();
    assert.match(first, /^[0-9a-f]{8}$/);
    fs.appendFileSync(path.join(r.dir, 'logcat.in'), '12-22 10:00:00.000 E/AndroidRuntime(  555): CRASH-OF-ONE\n');
    const event = await r.sees((e) => e.kind === 'appError' && e.p === 'android', 'the error');
    assert.strictEqual(event.phone, first);
    // A request that the phone answers only after another one has taken its place.
    const sid = await r.aiSession('Android');
    r.set('back-ms', 9000);
    const back = r.ai('POST', `/session/${sid}/back`, {});
    await until(() => r.calls(`appium POST /session/${sid}/back`).length, 'sent');
    r.set('android-list', droid(['emulator-5554', 'device']));
    await r.phones((p) => p.android.state === 'ready' && p.android.tag !== first, 'another phone');
    await back;
    assert.strictEqual((await r.sees((e) => e.kind === 'back', 'the late answer')).phone, first);
    assert.deepStrictEqual(await r.api(`save-logs?p=android&around=${event.id}`), { error: 'other-phone', message: 'this error is of another phone' });
    assert.strictEqual((await r.api(`save-logs?p=ios&around=${event.id}`)).error, 'other-phone');
    r.set('android-list', droid(['SERIAL-1', 'device']));
    await r.phones((p) => p.android.state === 'ready' && p.android.tag === first, 'the first one again');
    const { dir } = await r.api(`save-logs?p=android&around=${event.id}`);
    assert.match(read(path.join(dir, 'summary.md')), /appError: CRASH-OF-ONE/);
    await r.quit(r.server);
  });

  test('Save without a phone takes no picture of one that comes while it waits', async (t) => {
    const r = await lab(t);
    r.set('android-state', '');
    const server = await r.open();
    await r.ready();
    r.set('list-ms', 3000);
    const saving = r.request(r.port, '/api/save-logs?p=android', { method: 'POST', headers: { 'X-Phone-Lab': '1' } });
    await sleep(500);
    r.set('android-state', 'device');
    await r.post('retry?p=android');
    let ended = false;
    saving.then(() => { ended = true; });
    await r.until((s) => s.phones.android.state === 'ready', 'the phone is there');
    assert.ok(!ended, 'it came during the wait');
    const { dir } = JSON.parse((await saving).text);
    assert.match(read(path.join(dir, 'summary.md')), /No screenshot: the phone was disconnected or reconnected meanwhile\./);
    await r.quit(server);
  });

  test('input is of the turn of control in which it arrived, not of when its body is read', async (t) => {
    const r = await both(t);
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    const body = JSON.stringify({ type: 'button', name: 'home' });
    let req;
    const answer = new Promise((resolve, reject) => {
      req = http.request({ host: '127.0.0.1', port: r.port, path: '/api/input?p=ios&page=p1', method: 'POST', agent: false,
        headers: { 'X-Phone-Lab': '1', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve(JSON.parse(text)));
      });
      req.on('error', reject);
    });
    req.write(body.slice(0, 5));
    await sleep(300);
    assert.deepStrictEqual(await r.api('control?p=ios&on=0&page=p1'), { ok: true });
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    req.end(body.slice(5));
    assert.strictEqual((await answer).error, 'no-control');
    assert.strictEqual(r.calls('appium POST /session/').filter((l) => l.includes('/execute/sync')).length, 0);
    await r.quit(r.server);
  });

  test('a tool call is of the turn of control in which it arrived, not of when its body is read', async (t) => {
    const r = await both(t);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tap', arguments: { phone: 'ios', x: 10, y: 10 } } });
    let req;
    const answer = new Promise((resolve, reject) => {
      req = http.request({ host: '127.0.0.1', port: r.port, path: '/mcp', method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve(JSON.parse(text).result));
      });
      req.on('error', reject);
    });
    req.write(body.slice(0, 5));
    await sleep(300);
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    assert.deepStrictEqual(await r.api('control?p=ios&on=0&page=p1'), { ok: true });
    req.end(body.slice(5));
    const result = await answer;
    assert.ok(result.isError);
    assert.match(result.content[0].text, /had the control of the phone after this call arrived/);
    await r.quit(r.server);
  });

  test('another Android phone takes the place: its own errors, its own log, and it is told as connected', async (t) => {
    const r = await inHand(t);
    const log = (text) => fs.appendFileSync(path.join(r.dir, 'logcat.in'), `12-22 10:00:00.000 E/AndroidRuntime(  555): ${text}\n`);
    const connected = async () => (await r.feed()).filter((e) => e.p === 'android' && e.kind === 'connected').length;
    log('CRASH-OF-SERIAL-1');
    await r.sees((e) => e.kind === 'appError', 'the crash');
    // The same phone out and in again keeps it.
    r.set('android-state', '');
    await r.phones((p) => p.android.state === 'none', 'out');
    r.set('android-state', 'device');
    await r.phones((p) => p.android.state === 'ready', 'in again');
    assert.match(await r.saved('android'), /appError[^:]*: CRASH-OF-SERIAL-1/);
    assert.strictEqual(await connected(), 2);
    fs.rmSync(path.join(r.dir, 'logcat.in'));
    r.set('android-list', droid(['emulator-5554', 'device']));
    await until(async () => (await connected()) === 3, 'connected, told again');
    log('line-of-the-new-one');
    await until(() => r.log('android-full.log').includes('line-of-the-new-one'), 'read');
    const { dir } = await r.api('save-logs?p=android');
    assert.match(read(path.join(dir, 'summary.md')), /None seen/);
    const app = read(path.join(dir, 'phone-app.log'));
    assert.ok(app.includes('line-of-the-new-one') && !app.includes('CRASH-OF-SERIAL-1'), app);
    const full = read(path.join(dir, 'phone-full.log'));
    assert.ok(full.includes('line-of-the-new-one') && !full.includes('CRASH-OF-SERIAL-1'), full);
    await r.quit(r.server);
  });

  test('a busy iPhone keeps everything', async (t) => {
    const r = await inHand(t);
    r.set('wda-busy');
    await until(() => r.count('wda busy') >= 3, 'three probes without an answer');
    const { phones } = await r.phones(() => true, 'status');
    assert.deepStrictEqual([phones.ios.control, phones.ios.session.id], ['me', r.sid.ios]);
    assert.strictEqual(r.calls('deleted').length, 0);
    await r.quit(r.server);
  });

  test('Disconnect: control and every session of the phone end, the last app is kept', async (t) => {
    const r = await inHand(t);
    await r.api('disconnect?p=android');
    const { phones } = await r.phones((p) => p.android.state === 'released', 'released');
    assert.deepStrictEqual([phones.android.control, phones.android.app, phones.ios.control], [null, null, 'me']);
    await until(() => r.calls(`deleted ${r.sid.android}`).length, 'ours removed');
    assert.match(await r.saved('android'), /App: com\.droid\.shop/);
    await r.quit(r.server);
  });

  test('a simulator session is not the phone: not its owner, not gated, not deleted, not in the feed', async (t) => {
    const r = await both(t);
    const sim = (await r.ai('POST', '/session', { capabilities: { alwaysMatch: { platformName: 'iOS', 'appium:udid': 'SIM-1' } } })).value.sessionId;
    assert.strictEqual((await r.phones(() => true, 'status')).phones.ios.session, null);
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    const ours = (await r.phones(() => true, 'status')).phones.ios.session.id;
    assert.strictEqual((await r.ai('POST', `/session/${sim}/element/e1/click`, {})).code, 200, 'not refused');
    // A new simulator session neither waits for the user nor ends our session.
    const more = await r.ai('POST', '/session', { capabilities: { alwaysMatch: { platformName: 'iOS', 'appium:udid': 'SIM-2' } } });
    assert.strictEqual(more.code, 200);
    assert.strictEqual(r.calls(`deleted ${ours}`).length, 0);
    assert.ok(!(await r.feed()).some((e) => e.kind === 'tapped' || e.kind === 'session'));
    await r.api('disconnect?p=ios');
    await until(() => r.calls(`deleted ${ours}`).length, 'ours removed');
    await sleep(500);
    assert.strictEqual(r.calls(`deleted ${sim}`).length, 0);
    await r.quit(r.server);
  });

  test('while control is held, other spellings of an action are refused too, and unknown sessions may only read', async (t) => {
    const r = await both(t);
    await r.api('control?p=ios&on=1&page=p1');
    const sid = (await r.phones(() => true, 'status')).phones.ios.session.id;
    const code = async (method, url) => (await r.request(r.appiumPort, url, { method, body: method === 'POST' ? '{}' : undefined })).text;
    const encoded = `%${sid.charCodeAt(0).toString(16)}${sid.slice(1)}`;
    for (const url of [`/Session/${sid}/element/e1/Click`, `http://127.0.0.1:${r.appiumPort}/session/${sid}/element/e1/click`,
      `/session/${encoded}/element/e1/click`, '/session/nobody-knows/element/e1/click', '/SESSION/nobody-knows/execute/Sync',
      // Forms that Appium reads and URL does not, or reads as another path: an impossible port, no host.
      `http://127.0.0.1:99999/session/${sid}/execute/sync`, `http:///session/${sid}/execute/sync`, 'http://127.0.0.1:99999/session', 'http:///session']) {
      assert.ok((await code('POST', url)).includes(TAKEN), url);
    }
    assert.ok(!(await code('GET', '/session/nobody-knows/source')).includes(TAKEN));
    assert.ok(!(await code('GET', `http://127.0.0.1:${r.appiumPort}/status`)).includes(TAKEN), 'a proxy asks in this form');
    assert.ok(!(await code('POST', '/session/nobody-knows/element')).includes(TAKEN));
    const upgrade = () => new Promise((resolve) => {
      const socket = net.connect(r.appiumPort, '127.0.0.1', () => socket.write(`GET /bidi/${sid} HTTP/1.1\r\nHost: 127.0.0.1:${r.appiumPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
      let text = '';
      socket.on('data', (d) => { text += d; });
      socket.on('close', () => resolve(text));
      setTimeout(() => socket.destroy(), 1500);
    });
    assert.ok((await upgrade()).includes(TAKEN), 'no socket is opened');
    await r.quit(r.server);
  });

  test('a refused text is in no log file of ours', async (t) => {
    const r = await both(t);
    const refused = "Cannot set the element to 'hunter2";
    fs.appendFileSync(path.join(r.dir, 'logcat.in'), `12-22 10:00:00.000 I/appium  (  555): ${refused}\n`);
    fs.appendFileSync(path.join(r.dir, 'logcat.in'), "12-22 10:00:00.001 I/appium  (  555): second-line'. Did you interact with the correct element?\n");
    await until(() => r.log('android-full.log').includes('Did you'), 'written');
    assert.ok(!/hunter2|second-line/.test(r.log('android-full.log')));
    // The crash of an app that says something alike is whole, in the file and in the panel.
    const crash = ["E/AndroidRuntime(  777): Cannot convert 'abc' to Date", 'E/AndroidRuntime(  777): \tat com.shop.Dates.parse', 'E/AndroidRuntime(  777): \tat com.shop.Main']
      .map((l) => `12-22 10:00:02.000 ${l}\n`).join('');
    fs.appendFileSync(path.join(r.dir, 'logcat.in'), crash);
    for (const name of ['android-full.log', 'android.log']) await until(() => r.log(name).includes(crash), `whole in ${name}`);
    // Nothing is cut out of the log of an iPhone: a crash after such words is still there.
    fs.appendFileSync(path.join(r.dir, 'syslog.in'), "Dec 22 10:00:00.000000 Shop[41] <Error>: Cannot convert 'abc' to Date\nDec 22 10:00:01.000000 Shop[41] <Error>: Terminating app\n");
    await until(() => r.log('iphone.log').includes('Terminating app'), 'the crash in the panel');
    await r.quit(r.server);
    const again = await lab(t);
    const script = fs.readFileSync(path.join(again.dir, 'appium.js'), 'utf8');
    fs.writeFileSync(path.join(again.dir, 'appium.js'), `${script}\nconsole.log("x ${refused}'. Did you interact with the correct element?");\n`);
    const server = await again.open();
    await until(() => read(path.join(again.dir, 'app/logs/appium.log')).includes('Did you'), 'written by Appium');
    assert.ok(!read(path.join(again.dir, 'app/logs/appium.log')).includes('hunter2'));
    await again.quit(server);
  });

  test('what was typed is in nothing that we write; what the apps log is written as it is', async (t) => {
    const r = await lab(t);
    const script = fs.readFileSync(path.join(r.dir, 'appium.js'), 'utf8');
    const echoes = script.replace("if (body) fs.appendFileSync", "if (body) console.log('[HTTP] ' + body);\n    if (body) fs.appendFileSync");
    assert.notStrictEqual(echoes, script);
    fs.writeFileSync(path.join(r.dir, 'appium.js'), echoes);
    r.server = await r.open();
    await r.startIos();
    await r.until((s) => s.phones.android.state === 'ready', 'Android');
    // With an app in front, an error of it is told in the feed.
    r.set('front.json', JSON.stringify({ bundleId: 'com.shop', name: 'Shop', pid: 77 }));
    await r.until((s) => s.phones.ios.app && s.phones.ios.app.id === 'com.shop', 'the app in front');
    const post = async (name, body) => JSON.parse((await r.request(r.port, `/api/${name}`, { method: 'POST', headers: { 'X-Phone-Lab': '1' }, body: body && JSON.stringify(body) })).text);
    const ai = (url, body) => r.request(r.appiumPort, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const log = (name) => read(path.join(r.dir, 'app/logs', name));
    // By hand on the page.
    assert.deepStrictEqual(await post('control?p=android&on=1&page=p1'), { ok: true });
    assert.deepStrictEqual(await post('input?p=android&page=p1', { type: 'text', text: 'HandSecret7' }), { ok: true });
    await post('control?p=android&on=0&page=p1');
    // By an Appium client.
    const id = JSON.parse((await ai('/session', { capabilities: { alwaysMatch: { platformName: 'Android' }, firstMatch: [{}] } })).text).value.sessionId;
    await ai(`/session/${id}/element/e1/value`, { text: 'AiSecret8' });
    assert.ok(r.events().includes(`appium POST /session/${id}/element/e1/value sensitive`), 'the proxy marks it');
    const said = '12-22 10:00:00.000 E/AndroidRuntime(  555): FATAL EXCEPTION typed HandSecret7 and AiSecret8';
    const apple = 'Dec 22 10:00:00.000000 Shop(Lib)[77] <Error>: fatal error: HandSecret7 and AiSecret8';
    fs.appendFileSync(path.join(r.dir, 'logcat.in'), `${said}\n`);
    fs.appendFileSync(path.join(r.dir, 'syslog.in'), `${apple}\n`);
    // The test service of the iPhone is no app: it types for us.
    fs.appendFileSync(path.join(r.dir, 'syslog.in'), `Dec 22 10:00:01.000000 testmanagerd[9] <Notice>: Typing 'AiSecret8'\n`);
    await until(() => log('iphone-full.log').includes("testmanagerd[9] <Notice>: Typing '…"), 'the line of the test service, cut');
    const theirs = { 'android.log': said, 'android-full.log': said, 'iphone.log': apple, 'iphone-full.log': apple };
    await until(() => Object.entries(theirs).every(([name, line]) => log(name).includes(`\n${line}\n`)) && log('appium.log').includes('"text":"…"'), 'written, as the app wrote it');
    await r.request(r.port, '/api/note', { method: 'POST', headers: { 'X-Phone-Lab': '1' }, body: JSON.stringify({ text: 'it was AiSecret8 again' }) });
    // A note that was cut: all of it is the start of a typed text.
    await r.request(r.port, '/api/note', { method: 'POST', headers: { 'X-Phone-Lab': '1' }, body: JSON.stringify({ text: 'HandSec' }) });
    const { dir } = await post('save-logs?p=android');
    const saved = (name) => read(path.join(dir, name));
    const ours = [log('appium.log'), log('actions.log'), ...fs.readdirSync(dir).filter((f) => !f.startsWith('phone-')).map(saved)];
    for (const one of ours) assert.ok(!/HandSec|AiSecret8/.test(one), one.match(/.{0,60}(HandSec|AiSecret8).{0,60}/)?.[0]);
    assert.match(log('actions.log'), /note \{"message":"it was … again"\}[\s\S]*note \{"message":"…"\}/);
    assert.ok(saved('phone-full.log').split('\n').includes(said), 'the saved log of the phone too');
    // The same line as an error of the app in the feed: that is ours.
    const errors = await until(() => log('actions.log').split('\n').filter((l) => / appError /.test(l) && l.includes('fatal error')).join('\n'), 'the error in the feed');
    assert.ok(errors.includes('…') && !/HandSecret7|AiSecret8/.test(errors), errors);
    await r.quit(r.server);
  });

  test('Save log takes a picture only of the connection it was asked for', async (t) => {
    const r = await both(t);
    await r.bothReady();
    r.set('shot-ms', 1500);
    const saving = r.api('save-logs?p=android');
    await until(() => r.count('shot waits'), 'the picture is being taken');
    await r.api('disconnect?p=android');
    const { dir } = await saving;
    assert.match(read(path.join(dir, 'summary.md')), /No screenshot: the phone was disconnected or reconnected meanwhile\./);
    assert.ok(!fs.existsSync(path.join(dir, 'screenshot.png')));
    await r.quit(r.server);
  });

  test('taking control closes the BiDi socket of that phone, not one of the other', async (t) => {
    const r = await both(t);
    await r.bothReady();
    const sockets = {};
    for (const platform of ['iOS', 'Android']) {
      const sid = await r.aiSession(platform);
      const socket = net.connect(r.appiumPort, '127.0.0.1', () => socket.write(`GET /bidi/${sid} HTTP/1.1\r\nHost: 127.0.0.1:${r.appiumPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`));
      sockets[platform] = { socket, open: false, closed: false };
      socket.on('data', (d) => { if (String(d).includes('101')) sockets[platform].open = true; });
      socket.on('error', () => {});
      socket.on('close', () => { sockets[platform].closed = true; });
      t.after(() => socket.destroy());
      await until(() => sockets[platform].open, `socket of ${platform}`);
    }
    assert.deepStrictEqual(await r.api('control?p=android&on=1&page=p1'), { ok: true });
    await until(() => sockets.Android.closed, 'closed');
    assert.strictEqual(sockets.iOS.closed, false);
    await r.quit(r.server);
  });

  test('a picture that tells its orientation spares the size request; a turn asks again', async (t) => {
    const r = await both(t, { config: { timing: { keep: 600000 } } }); // keeping the session asks for the size too
    const png = (w, h) => {
      const data = Buffer.alloc(33);
      data.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
      data.write('IHDR', 12);
      data.writeUInt32BE(w, 16);
      data.writeUInt32BE(h, 20);
      fs.writeFileSync(path.join(r.dir, 'shot.png'), data);
    };
    png(400, 800);
    const sizes = () => r.events().filter((l) => l.includes('/window/rect')).length;
    const picture = await r.stream('/api/screen?p=android&page=p1');
    await r.api('control?p=android&on=1&page=p1');
    await until(() => picture.text.length, 'a frame');
    await input(r, 'android');
    const once = sizes();
    assert.deepStrictEqual(await input(r, 'android'), { ok: true });
    assert.strictEqual(sizes(), once, 'the second tap asks nothing');
    png(800, 400);
    const seen = picture.text.length;
    await until(() => picture.text.length > seen + 200, 'turned frames');
    await input(r, 'android');
    assert.strictEqual(sizes(), once + 1);
    picture.close();
    await r.quit(r.server);
  });

  test('odd JSON from WDA about the app does not end the server', async (t) => {
    const r = await both(t);
    r.set('front.json', '{"bundleId":"com.odd.app","pid":{"toString":1,"valueOf":1},"name":{"toString":1}}');
    await r.phones((p) => p.ios.app && p.ios.app.id === 'com.odd.app', 'seen');
    await sleep(600);
    assert.strictEqual(r.server.exitCode, null);
    await r.quit(r.server);
  });

  test('over Wi-Fi nothing is renewed; a signature with hours left has not expired', async (t) => {
    const r = await lab(t, { devices: [phone('UDID-A', 'localNetwork')] });
    const profiles = path.join(r.dir, 'home/Library/MobileDevice/Provisioning Profiles');
    fs.mkdirSync(profiles, { recursive: true });
    fs.writeFileSync(path.join(profiles, 'a.mobileprovision'), '<key>application-identifier</key><string>T.com.x.WebDriverAgentRunner.xctrunner</string>'
      + `<key>ExpirationDate</key><date>${new Date(Date.now() + 2 * 3600000).toISOString()}</date>`);
    const server = await r.open();
    await r.until((s) => s.wda.checkedAt, 'the profiles');
    const status = await r.status();
    assert.ok(status.wda.daysLeft > 0, `${status.wda.daysLeft}`);
    await sleep(2500);
    const after = await r.status();
    assert.deepStrictEqual([after.wda.renewing, after.phones.ios.reason], [false, 'wifi']);
    const res = await r.request(r.port, '/api/wda/renew', { method: 'POST', headers: { 'X-Phone-Lab': '1' } });
    assert.strictEqual(JSON.parse(res.text).result, 'no-iphone');
    assert.strictEqual(r.started('xcodebuild').length, 0);
    await r.quit(server);
  });

  test('Quit leaves nothing: a frozen adb and Retry', async (t) => {
    const r = await both(t);
    r.set('list-hang');
    r.set('reconnect-hang');
    await r.post('retry?p=android');
    await until(() => r.count('reconnect hang'), 'adb reconnect hangs');
    await r.quit(r.server);
    await sleep(500);
    await r.noneLeft();
  });

  test('Quit leaves nothing: a devicectl that hangs on Stop', async (t) => {
    const r = await both(t);
    await r.bothReady();
    r.set('terminate-ms', 600000);
    await r.quit(r.server);
  });

  test('a log reader that ignores the signal is killed, on Disconnect and on Quit', async (t) => {
    const r = await lab(t);
    r.set('deaf-syslog');
    const server = await r.open();
    await until(() => r.running('idevicesyslog').length, 'reading');
    const first = r.running('idevicesyslog')[0];
    await sleep(500);
    await r.post('disconnect?p=ios');
    await until(() => !alive(first), 'killed', 8000);
    await r.post('connect?p=ios');
    await until(() => r.running('idevicesyslog').length, 'reading again');
    await sleep(500);
    await r.quit(server);
  });

  test('a screenshot that is not a PNG is not saved; link.log has dates; history is limited by size; the port text names real buttons', async (t) => {
    const r = await lab(t, { config: { historyMax: 3000 } });
    fs.writeFileSync(path.join(r.dir, 'shot.png'), 'error: device offline');
    const history = path.join(r.dir, 'app/logs/history');
    fs.mkdirSync(history, { recursive: true });
    for (let i = 0; i < 5; i += 1) {
      fs.writeFileSync(path.join(history, `old-${i}.log`), 'x'.repeat(1000));
      fs.utimesSync(path.join(history, `old-${i}.log`), new Date(), new Date(Date.now() - (5 - i) * 60000));
    }
    const blocker = net.createServer().listen(r.appiumPort, '127.0.0.1');
    t.after(() => blocker.close());
    const server = await r.open();
    await r.until((s) => s.appium.problem && s.android.state === 'device', 'the port is taken');
    assert.match((await r.status()).appium.problem, /press Restart/);
    await until(() => /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3} /.test(read(path.join(r.dir, 'app/logs/link.log'))), 'a dated line');
    assert.deepStrictEqual(fs.readdirSync(history).filter((f) => f.startsWith('old-')).sort(), ['old-2.log', 'old-3.log', 'old-4.log']);
    const res = await r.request(r.port, '/api/screenshot?p=android', { method: 'POST', headers: { 'X-Phone-Lab': '1' } });
    assert.strictEqual(JSON.parse(res.text).error, 'no-picture');
    await r.quit(server);
  });
});

// ---------- MCP: an AI that connects to the page server ----------

const SHOP = '<hierarchy width="400" height="800"><android.widget.Button class="android.widget.Button" package="com.droid.shop" text="Log in" clickable="true" bounds="[100,100][300,160]" /><android.widget.EditText class="android.widget.EditText" package="com.droid.shop" focused="true" bounds="[100,300][300,360]" /></hierarchy>';

async function mcpLab(t, options) {
  const r = await lab(t, options);
  r.set('source.xml', SHOP);
  r.server = await r.open();
  await r.until((s) => s.android.state === 'device' && s.appium.ready, 'the Android phone and Appium ready');
  r.api = async (name) => JSON.parse((await r.request(r.port, `/api/${name}`, { method: 'POST', headers: { 'X-Phone-Lab': '1' } })).text);
  r.mcp = async (method, params, { headers, verb = 'POST' } = {}) => {
    const body = verb === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) : undefined;
    const res = await r.request(r.port, '/mcp', { method: verb, headers: { 'Content-Type': 'application/json', ...headers }, body });
    let json = null;
    try { json = JSON.parse(res.text); } catch {}
    return { code: res.code, ...json };
  };
  r.tool = async (name, args = {}) => {
    const { result } = await r.mcp('tools/call', { name, arguments: args });
    return { text: result.content[0].text, isError: result.isError };
  };
  return r;
}

const commanded = (r) => r.events().filter((l) => /^appium (POST|DELETE) /.test(l));

test.describe('MCP on the page server', { concurrency: 3, timeout: 300000 }, () => {
  test('the first setup of the iPhone: from nothing to a phone that works, on the page server', async (t) => {
    const r = await lab(t, { config: { wdaBundleId: '' }, devices: [] });
    const own = JSON.parse(fs.readFileSync(path.join(r.dir, 'app/config.json'), 'utf8'));
    fs.writeFileSync(path.join(r.dir, 'app/config.json'), JSON.stringify({ ...own, wdaTeam: 'OLDTEAM000', xcodeApp: path.join(r.dir, 'Xcode.app'), xcodeLink: path.join(r.dir, 'xcode-link') }));
    fs.symlinkSync('/Library/Developer/CommandLineTools', path.join(r.dir, 'xcode-link'));
    const bin = (name, body) => fs.writeFileSync(path.join(r.dir, 'bin', name), body, { mode: 0o755 });
    const file = () => JSON.parse(fs.readFileSync(path.join(r.dir, 'app/config.json'), 'utf8'));
    const step = (want) => r.until((s) => s.setup && s.setup.now && `${s.setup.now.id} ${s.setup.now.reason}` === want, want);
    const sign = async (q = '') => JSON.parse((await r.request(r.port, `/api/setup/sign${q}`, { method: 'POST', headers: { 'X-Phone-Lab': '1' } })).text);
    bin('xcodebuild', '#!/bin/sh\necho "You have not agreed to the Xcode license agreements" >&2\nexit 69\n');
    bin('defaults', '#!/bin/sh\ncat "$FAKE_DIR/teams" 2>/dev/null || exit 1\n');
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'echo "sign $2 $3" >> "$FAKE_DIR/events"\n[ -f "$FAKE_DIR/sign-fails" ] && { echo "error: No Accounts: Add a new account"; exit 2; }\nexit 0\n');
    const proc = await r.open();
    await r.post('start?for=ios');
    await step('tools xcode-license');
    // Xcode is there, but the Command Line Tools are chosen.
    bin('xcodebuild', '#!/bin/sh\n[ "$DEVELOPER_DIR" = "$FAKE_DIR/Xcode.app/Contents/Developer" ] && echo Xcode 27 || exit 1\n');
    await step('tools no-xcode');
    fs.mkdirSync(path.join(r.dir, 'Xcode.app/Contents/Developer'), { recursive: true });
    await step('tools install');
    fs.mkdirSync(path.join(r.dir, 'home/.appium/x/WebDriverAgent.xcodeproj'), { recursive: true });
    await step('cable no-phone');
    // From here on every xcrun, also that of the phone link, works only with Xcode.
    const xcrun = fs.readFileSync(path.join(r.dir, 'bin/xcrun'), 'utf8');
    bin('xcrun', xcrun.replace('const fs =', 'if (!process.env.DEVELOPER_DIR) process.exit(72);\nconst fs ='));
    r.set('devices.json', JSON.stringify([phone('UDID-A', 'wired')]));
    await step('sign no-account');
    assert.strictEqual((await sign()).error, 'choose-team');
    // An Apple ID was added, its teams are not written yet: the project is opened, and nothing else.
    r.set('teams', '<?xml version="1.0"?><plist version="1.0"><dict><key>DVTDeveloperAccountManagerAppleIDLists</key><dict><key>IDE.Identifiers.Prod</key><array><dict><key>identifier</key><string>A8B1</string></dict></array></dict></dict></plist>');
    await step('sign no-team');
    assert.strictEqual((await sign()).error, 'choose-team');
    await r.post('wda/open');
    await until(() => r.events().some((l) => l.endsWith(' driver run xcuitest open-wda')), 'the project is opened');
    const team = (id) => `<dict><key>teamID</key><string>${id}</string><key>teamName</key><string>T ${id}</string></dict>`;
    const teams = (key, ...ids) => r.set('teams', `<?xml version="1.0"?><plist version="1.0"><dict><key>${key}</key><dict><key>me@mail.example</key><array>${ids.map(team).join('')}</array></dict></dict></plist>`);
    teams('IDEProvisioningTeams', 'AAAAAAAAAA');
    await step('sign sign-ready');
    teams('IDEProvisioningTeamByIdentifier', 'AAAAAAAAAA', 'BBBBBBBBBB');
    await step('sign choose-team');
    assert.strictEqual(JSON.parse((await r.request(r.port, '/api/wda/renew', { method: 'POST', headers: { 'X-Phone-Lab': '1' } })).text).error, 'no-wda');
    assert.ok(!(await r.request(r.port, '/api/status')).text.includes('mail.example'));
    assert.strictEqual((await sign('?team=CCCCCCCCCC')).error, 'choose-team');
    r.set('sign-fails');
    // A team that does not work can be left for another one, and each keeps its id.
    assert.strictEqual((await sign('?team=AAAAAAAAAA')).ok, true);
    await step('sign sign-account');
    assert.strictEqual((await sign('?team=BBBBBBBBBB')).ok, true);
    await r.until((s) => s.setup.now.reason === 'sign-account' && file().wdaIds.BBBBBBBBBB, 'the second failure');
    const planned = file().wdaIds.BBBBBBBBBB;
    assert.notStrictEqual(planned, file().wdaIds.AAAAAAAAAA);
    assert.match(planned, /^com\.phonelab\./);
    assert.strictEqual(file().wdaBundleId, '');
    fs.rmSync(path.join(r.dir, 'sign-fails'));
    await sign('?team=BBBBBBBBBB');
    // Signed and started: the setup ends by itself, and is not there after a restart.
    await r.until((s) => s.setup === null && s.link.state === 'ready', 'the end of the setup');
    assert.deepStrictEqual(r.events().filter((l) => l.startsWith('sign B')), [`sign BBBBBBBBBB ${planned}`, `sign BBBBBBBBBB ${planned}`]);
    assert.strictEqual(file().wdaBundleId, planned);
    assert.ok(!('wdaSetup' in file()) && file().wdaTeam === 'BBBBBBBBBB');
    assert.strictEqual(file().port, r.port);
    assert.strictEqual((await sign()).error, 'not-now');
    // Renewing keeps to the team that was chosen, though another one has a longer profile for all apps.
    const profiles = path.join(r.dir, 'home/Library/Developer/Xcode/UserData/Provisioning Profiles');
    fs.mkdirSync(profiles, { recursive: true });
    fs.writeFileSync(path.join(profiles, 'a.mobileprovision'), `<key>application-identifier</key><string>AAAAAAAAAA.*</string><key>ExpirationDate</key><date>2099-01-01T00:00:00Z</date><key>TeamIdentifier</key><array><string>AAAAAAAAAA</string></array>`);
    await r.post('wda/renew');
    await until(() => r.events().filter((l) => l.startsWith('sign B')).length === 3, 'a renewal with the same team');
    await r.until((s) => !s.wda.renewing, 'the end of the renewal');
    assert.strictEqual((await r.status()).wda.team, null);
    await r.quit(proc);
  });
  test('AI apps: the page connects and disconnects one, and nobody else can', async (t) => {
    const apps = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-apps-'));
    t.after(() => fs.rmSync(apps, { recursive: true, force: true }));
    fs.mkdirSync(path.join(apps, 'Cursor.app'));
    fs.mkdirSync(path.join(apps, 'Claude.app'));
    const r = await lab(t, { config: { appDirs: [apps] } });
    const proc = await r.open();
    const state = async (id) => JSON.parse((await r.request(r.port, '/api/ai-apps')).text).apps.find((a) => a.id === id).state;
    const post = (url, headers = { 'X-Phone-Lab': '1' }) => r.request(r.port, `/api/ai-apps/${url}`, { method: 'POST', headers });
    const file = path.join(r.dir, 'home/.cursor/mcp.json');
    for (const headers of [{}, { 'X-Phone-Lab': '1', Origin: 'http://evil.example' }]) assert.strictEqual((await post('connect?app=cursor', headers)).code, 403);
    assert.strictEqual(fs.existsSync(file), false);
    assert.strictEqual(await state('cursor'), 'off');
    assert.strictEqual(JSON.parse((await post('connect?app=cursor')).text).state, 'on');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.phonelab, { url: `http://localhost:${r.port}/mcp` });
    assert.strictEqual(JSON.parse((await post('disconnect?app=cursor')).text).state, 'off');
    assert.strictEqual(JSON.parse((await post('connect?app=codex')).text).error, 'absent');
    // The bridge that Claude Desktop is told to start works as it is written there.
    await post('connect?app=claude-desktop');
    const { command, args } = JSON.parse(fs.readFileSync(path.join(r.dir, 'home/Library/Application Support/Claude/claude_desktop_config.json'), 'utf8')).mcpServers.phonelab;
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => child.kill());
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } })}\n${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    const answers = await until(() => { const l = text.split('\n').filter(Boolean); return l.length === 2 && l.map((x) => JSON.parse(x)); }, 'two answers of the bridge');
    assert.strictEqual(answers.find((a) => a.id === 2).result.tools.length, 11);
    child.stdin.end();
    await r.quit(proc);
  });
  test('AI apps: Quit ends the claude command with all it started, and the next one does not start', async (t) => {
    const entry = (url) => JSON.stringify({ mcpServers: { phonelab: { type: 'http', url } } });
    // before: the settings; hangs: at which command Quit comes.
    for (const [what, hangs, before, stubborn] of [['connect', 'add', null, false], ['connect', 'remove', entry('http://localhost:1/mcp'), true], ['disconnect', 'remove', 'ours', false]]) {
      const r = await lab(t);
      const settings = path.join(r.dir, 'home/.claude.json');
      if (before) fs.writeFileSync(settings, before === 'ours' ? entry(`http://localhost:${r.port}/mcp`) : before);
      // It ends well when it is told to, as a command that was just done would.
      fs.writeFileSync(path.join(r.dir, 'bin/claude'), `${HEAD}
note('claude ' + args[1]);
process.on('SIGTERM', () => { if (!${stubborn}) process.exit(0); });
if (args[1] === '${hangs}') { require('child_process').spawn(dir + '/bin/helper', [], { stdio: 'ignore' }); setInterval(() => {}, 1000); }
`, { mode: 0o755 });
      fs.writeFileSync(path.join(r.dir, 'bin/helper'), `${HEAD}setInterval(() => {}, 1000);\n`, { mode: 0o755 });
      const server = await r.open();
      const pressed = r.request(r.port, `/api/ai-apps/${what}?app=claude-code`, { method: 'POST', headers: { 'X-Phone-Lab': '1' } }).catch(() => null);
      // A second change waits for the first.
      await until(() => r.count(`claude ${hangs}`) && r.running('helper').length, `${what}: ${hangs}`);
      const waits = r.request(r.port, '/api/ai-apps/connect?app=claude-code', { method: 'POST', headers: { 'X-Phone-Lab': '1' } }).catch(() => null);
      await sleep(200);
      await r.quit(server);
      await Promise.all([pressed, waits]);
      assert.deepStrictEqual(r.events().filter((l) => l.startsWith('claude ')), [`claude ${hangs}`], what);
    }
  });
  test('G4: another origin, another host or a request without a JSON type cannot call a tool', async (t) => {
    const r = await mcpLab(t);
    const tap = { name: 'tap', arguments: { x: 10, y: 10 } };
    for (const [headers, code] of [[{ Origin: 'http://evil.example' }, 403], [{ Host: `evil.example:${r.port}` }, 403], [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
      [{ 'Content-Type': 'text/plain' }, 415], [{ 'Content-Type': 'application/jsonx' }, 415], [{ 'Content-Type': '' }, 415]]) {
      assert.strictEqual((await r.mcp('tools/call', tap, { headers })).code, code, JSON.stringify(headers));
    }
    for (const verb of ['GET', 'DELETE', 'PUT']) assert.strictEqual((await r.mcp('ping', {}, { verb })).code, 405, verb);
    assert.deepStrictEqual(commanded(r), []);
    assert.strictEqual((await r.mcp('tools/list')).result.tools.length, 11);
    await r.quit(r.server);
  });

  test('a screen and a tap go to the phone on our own session, the feed gets one line each, the user can stop it', async (t) => {
    const r = await mcpLab(t);
    assert.deepStrictEqual((await r.status()).ai, { ios: { ago: null }, android: { ago: null } });
    assert.match((await r.tool('screen')).text, /Button "Log in" @200,130/);
    const { ai } = await r.status();
    assert.ok(ai.ios.ago === null && ai.android.ago < 60, 'the lamp is of the phone the AI works with');
    const tapped = await r.tool('tap', { text: 'Log in' });
    assert.ok(!tapped.isError, tapped.text);
    assert.strictEqual(r.events().filter((l) => /^appium POST \/session\/ours-1\/actions sensitive$/.test(l)).length, 1);
    assert.strictEqual(r.events().filter((l) => l.includes('/appium/settings')).length, 1);
    await r.tool('type', { text: 'hunter2' });
    assert.deepStrictEqual(await r.api('control?p=android&on=1&page=p1'), { ok: true });
    const taps = commanded(r).filter((l) => l.includes('/actions')).length;
    assert.match((await r.tool('tap', { x: 10, y: 10 })).text, /user has the phone/);
    assert.strictEqual(commanded(r).filter((l) => l.includes('/actions')).length, taps);
    const feed = read(path.join(r.dir, 'app/logs/actions.log'));
    assert.match(feed, /android tapped \{"target":"Log in"\}/);
    assert.match(feed, /android typed \{"n":7/);
    assert.ok(!feed.includes('hunter2'));
    await r.quit(r.server);
  });

  test('G10: without a call of MCP nothing is new for the page, the API and Appium', async (t) => {
    const r = await mcpLab(t);
    assert.deepStrictEqual(commanded(r), []);
    for (const name of ['stop', 'start', 'note', 'control?p=android&on=1&page=p1']) {
      assert.strictEqual((await r.request(r.port, `/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' } })).code, 403, name);
    }
    const res = await r.request(r.appiumPort, '/status');
    assert.strictEqual(res.code, 200);
    await r.quit(r.server);
  });
});

// ---------- wiring of server.js ----------

// A screen read on Android with the keyboard open, after which the session is left showing all windows.
async function leftWithAllWindows(r) {
  r.set('keyboard');
  r.set('restore-fails');
  await r.tool('screen', { phone: 'android' });
  assert.ok(r.count('restore failed'), 'the session shows all windows');
  assert.strictEqual(r.count('one window'), 0);
  fs.rmSync(path.join(r.dir, 'restore-fails'));
}

test.describe('wiring of server.js', { concurrency: 4, timeout: 300000 }, () => {
  test('a client session that answers "invalid session id" is not handed out any more, and is not ended', async (t) => {
    const r = await both(t);
    const theirs = await r.aiSession();
    assert.deepStrictEqual(await r.api('control?p=ios&on=1&page=p1'), { ok: true });
    await r.phones((p) => p.ios.session && p.ios.session.id === theirs, 'control on the session of the client');
    r.set(`dead-${theirs}`); // keeping the session alive is what finds out
    await r.phones((p) => !p.ios.session, 'not handed out');
    const next = await r.api('elements?p=ios');
    assert.ok(next.ok && next.sessionId !== theirs, JSON.stringify(next));
    assert.strictEqual(r.count(`deleted ${theirs}`), 0);
    await r.quit(r.server);
  });

  test('a session left showing all windows is put right by the periodic sync', async (t) => {
    const r = await mcpLab(t);
    await leftWithAllWindows(r);
    await until(() => r.count('one window'), 'put right with no other call');
    await r.quit(r.server);
  });

  test('a session left showing all windows is put right before /api/elements answers', async (t) => {
    const r = await mcpLab(t, { config: { timing: { sync: 600000 } } });
    await leftWithAllWindows(r);
    assert.strictEqual((await r.api('elements?p=android')).ok, true);
    assert.strictEqual(r.count('one window'), 1);
    await r.quit(r.server);
  });

  test('after a WDA renewal Quit does not end the WDA of before it by its old pid', async (t) => {
    const r = await lab(t);
    const server = await r.open();
    await r.startIos();
    assert.strictEqual(r.count('launch'), 1);
    fs.writeFileSync(path.join(r.dir, 'app/wda-renew.sh'), 'install-wda\n');
    await r.post('wda/renew');
    await until(() => read(path.join(r.dir, 'app/logs/wda.log')).includes('WebDriverAgent is renewed'), 'renewed');
    await r.ready();
    await r.quit(server);
    assert.deepStrictEqual([r.count('launch'), r.count('terminated')], [1, 0]);
  });

  test('another iPhone: a line with no head is not taken for one of the process of the old phone', async (t) => {
    const r = await inHand(t, { config: { timing: { front: 50 } } });
    for (const udid of ['UDID-A', 'UDID-B']) r.set(`front-${udid}`, JSON.stringify({ bundleId: `com.app.of.${udid.slice(-1).toLowerCase()}`, name: udid, pid: 41 }));
    await r.phones((p) => p.ios.app && p.ios.app.id === 'com.app.of.a', 'the app of A');
    const log = (text) => fs.appendFileSync(path.join(r.dir, 'syslog.in'), `${text}\n`);
    log('Dec 22 10:00:00.000000 A[41] <Error>: fatal error: of A');
    await r.sees((e) => e.kind === 'appError', 'the error of A');
    fs.rmSync(path.join(r.dir, 'syslog.in'));
    r.set('devices.json', JSON.stringify([phone('UDID-B', 'wired')]));
    await r.phones((p) => p.ios.state === 'ready' && p.ios.app && p.ios.app.id === 'com.app.of.b', 'the app of B');
    log('fatal error: ORPHAN');
    log('Dec 22 10:00:01.000000 B[41] <Error>: fatal error: of B');
    const first = await r.sees((e) => e.kind === 'appError' && /ORPHAN|of B/.test(e.text.message), 'an error on B');
    assert.match(first.text.message, /of B/);
    await r.quit(r.server);
  });

  test('typed by hand: Delete takes the last character away, a tap ends what was typed, a paste is one text', async (t) => {
    const r = await both(t);
    assert.deepStrictEqual(await r.api('control?p=android&on=1&page=p1'), { ok: true });
    const keys = async (text) => { for (const c of text) assert.deepStrictEqual(await input(r, 'android', { type: 'text', text: c, paste: false }), { ok: true }); };
    const press = async (body) => assert.deepStrictEqual(await input(r, 'android', body), { ok: true });
    // A note passes the register: what it says of the text tells what is kept.
    const noted = async (text) => {
      await r.request(r.port, '/api/note', { method: 'POST', headers: { 'X-Phone-Lab': '1' }, body: JSON.stringify({ text }) });
      const end = text.split(' ').pop();
      return until(() => r.log('actions.log').split('\n').find((l) => l.endsWith(`${end}"}`)), `the note ${end}`);
    };
    await keys('mnbv');
    await press({ type: 'tap', x: 0.5, y: 0.5 });
    await keys('cx');
    // Two fields: their texts are not one.
    assert.match(await noted('word mnbvcx END-1'), /word mnbvcx END-1/);
    await press({ type: 'tap', x: 0.5, y: 0.5 });
    await keys('qwerX');
    await press({ type: 'button', name: 'delete' });
    await keys('ty');
    assert.match(await noted('field is qwerty END-2'), /field is … END-2/);
    await press({ type: 'button', name: 'enter' });
    await press({ type: 'text', text: 'z', paste: false });
    await press({ type: 'text', text: 'xcvbn', paste: false });
    await press({ type: 'text', text: 'pasted-word', paste: true });
    assert.match(await noted('zxcvbn pasted-word xcvbn END-3'), /"… … xcvbn END-3/);
    // An AI types, then the user takes the control and types into the next field: two texts.
    assert.deepStrictEqual(await r.api('control?p=android&page=p1'), { ok: true });
    await r.request(r.port, '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'type', arguments: { phone: 'android', text: 'robot-text' } } }) });
    assert.deepStrictEqual(await r.api('control?p=android&on=1&page=p1'), { ok: true });
    await press({ type: 'text', text: 'v', paste: false });
    await press({ type: 'text', text: 'fr47', paste: false });
    assert.match(await noted('login robot-text vfr47 END-4'), /login … … END-4/);
    await r.quit(r.server);
  });
});
