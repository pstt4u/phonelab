// Keeps WebDriverAgent (WDA) on a cabled iPhone reachable on 127.0.0.1:8110, without the Mac password.
const http = require('http');

const WDA_PORT = 8110;
const LAUNCH_LIMIT = 90000;
const RETRY = 10000;
const STOP_LIMIT = 8000; // per devicectl command during Stop
const QUICK_EXIT = 2000;
const QUICK_EXITS = 3;
const REFUSED_LIMIT = 10000;
const BUSY_AFTER = 60000;
const DEAD_LIMIT = 3;
// Failures of iproxy itself: it is started again only after the retry delay.
const PROXY_FAILS = ['port-busy', 'no-iproxy', 'iproxy-broken'];
const REASONS = {
  locked: 'the iPhone is locked, unlock it',
  'not-installed': 'WebDriverAgent is not installed on the iPhone',
  untrusted: 'the developer is not trusted on the iPhone',
  expired: 'the WebDriverAgent signature expired',
  other: 'WebDriverAgent did not start',
  timeout: 'no answer in 90 seconds (is the iPhone waiting for its passcode?)',
  'port-busy': `port ${WDA_PORT} or 9110 is taken by another program`,
  'no-iproxy': 'iproxy is not installed, run install.command again',
  'iproxy-broken': 'iproxy does not work, run install.command again',
};

function classify(text) {
  if (/\blocked\b|could not be, unlocked/i.test(text)) return 'locked';
  if (/expired|0xe8008011/i.test(text)) return 'expired';
  if (/trust|invalid code signature/i.test(text)) return 'untrusted';
  if (/not installed|no application|ApplicationVerificationFailed/i.test(text)) return 'not-installed';
  return 'other';
}

// 'ok', 'timeout' (WDA is busy), 'dead' (reset: nothing listens on the phone) or 'refused' (iproxy does not listen).
function probeStatus(port = WDA_PORT, limit = 3000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/status', agent: false }, (res) => {
      res.resume();
      done(res.statusCode === 200 ? 'ok' : 'timeout');
    });
    const timer = setTimeout(() => { done('timeout'); req.destroy(); }, limit);
    function done(result) { clearTimeout(timer); resolve(result); }
    req.on('error', (e) => {
      if (e.code === 'ECONNREFUSED') return done('refused');
      done(['ECONNRESET', 'EPIPE'].includes(e.code) ? 'dead' : 'timeout');
    });
  });
}

function createPhoneLink({ spawn, execFile, probe, now, log, readFile, jsonFile, env, port = WDA_PORT, mjpegPort = 9110, onLaunch = () => {} }) {
  let state = 'off';
  let reason = null;
  let current = null; // {udid, bundleId} we are working on
  let proxy = null; // our iproxy child
  let generation = 0;
  let attempt = null; // the latest launch
  const pending = new Set(); // launches not finished yet
  const commands = new Set(); // devicectl processes on their way
  const running = new Map(); // udid -> WDA pid (null if unknown), for stop()
  let probing = false;
  let dead = 0; // resets in a row
  let refusedSince = null;
  let busySince = null;
  let quickExits = 0;
  let startedAt = 0; // of our iproxy
  let stopping = null; // the Stop in progress
  let launchedAt = 0;
  let retryAt = 0;

  function set(next, why = null) {
    if (next === state && why === reason) return;
    state = next;
    reason = why;
    if (state === 'ready') log('iPhone link is ready.');
    if (state === 'failed') log(`iPhone link failed: ${REASONS[why]}. Trying again in 10 seconds.`);
  }

  function fail(why) {
    retryAt = now() + RETRY;
    set('failed', why);
  }

  function killProxy() {
    const old = proxy;
    proxy = null;
    if (old) old.kill();
  }

  function reset() {
    generation += 1;
    killProxy();
    // The devicectl command only: WDA itself is left alone.
    for (const a of pending) if (a.child) a.child.kill('SIGKILL');
    current = null;
    attempt = null;
    probing = false;
    dead = 0;
    busySince = null;
    quickExits = 0;
    retryAt = 0;
    set('off');
  }

  function startProxy() {
    const child = spawn('iproxy', ['-u', current.udid, `${port}:8100`, `${mjpegPort}:9100`], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    proxy = child;
    startedAt = now();
    dead = 0;
    refusedSince = null;
    child.stderr?.on('data', (chunk) => {
      said = (said + String(chunk)).slice(-2000);
      if (proxy !== child || !/error creating socket for listen|address already in use/i.test(String(chunk))) return;
      // Someone else holds the port, so a probe would reach a stranger.
      killProxy();
      fail('port-busy');
    });
    child.on('error', () => {
      if (proxy !== child) return;
      proxy = null;
      fail('no-iproxy');
    });
    child.on('close', () => {
      if (proxy !== child) return;
      proxy = null;
      quickExits = now() - startedAt < QUICK_EXIT ? quickExits + 1 : 0;
      if (quickExits < QUICK_EXITS) return log('iproxy stopped, starting it again.');
      if (said.trim()) log(`iproxy said: ${said.trim()}`);
      fail('iproxy-broken');
    });
  }

  function devicectl(args, name, timeout, done) {
    const file = name && jsonFile(name);
    const all = ['devicectl', ...args, ...(file ? ['--json-output', file] : [])];
    let child;
    child = execFile('xcrun', all, { timeout, env }, (err, stdout, stderr) => {
      commands.delete(child);
      let result = null;
      if (!err && file) { try { result = JSON.parse(readFile(file)).result; } catch {} }
      done(err, result, `${stderr || ''}\n${(err && err.message) || ''}`);
    });
    if (child) commands.add(child);
    return child;
  }

  function terminatePid(udid, pid) {
    return new Promise((resolve) => {
      devicectl(['device', 'process', 'terminate', '--device', udid, '--pid', String(pid), '--kill'], null, STOP_LIMIT, (err) => resolve(!err));
    });
  }

  function findAndTerminate(udid) {
    return new Promise((resolve) => {
      devicectl(['device', 'info', 'processes', '--device', udid], `wda-processes-${udid}`, STOP_LIMIT, (err, result) => {
        const found = [].concat((result && result.runningProcesses) || [])
          .filter((p) => p && /WebDriverAgentRunner[^/]*-Runner\.app\//i.test(p.executable || ''));
        resolve(Promise.all(found.map((p) => terminatePid(udid, p.processIdentifier))));
      });
    });
  }

  function launch() {
    // One launch at a time: they share a result file. A killed one ends in a moment.
    if (pending.size) return;
    const { udid, bundleId } = current;
    const a = { child: null };
    attempt = a;
    dead = 0;
    busySince = null;
    launchedAt = now();
    running.set(udid, null);
    set('launching');
    onLaunch(); // a new WDA knows nothing of the old one
    log('Starting WebDriverAgent on the iPhone…');
    log('If the iPhone asks for its passcode, enter it.');
    const app = `${bundleId}.xctrunner`;
    pending.add(a);
    a.done = new Promise((resolve) => {
      a.child = devicectl(['device', 'process', 'launch', '--terminate-existing', '--environment-variables', '{"USE_PORT":"8100"}',
        '--device', udid, app], 'wda-launch', 100000, (err, result, text) => {
        pending.delete(a);
        resolve();
        if (a !== attempt) return; // an older phone or try, or Stop
        const pid = (result && result.process && result.process.processIdentifier) || null;
        if (pid) running.set(udid, pid);
        if (err && state === 'launching') fail(classify(text));
      });
    });
  }

  // Keeps the phone in mind, so that Stop ends a WDA that we did not start.
  function seen() {
    if (!running.has(current.udid)) running.set(current.udid, null);
  }

  function onProbe(result) {
    if (result === 'refused') {
      // Our iproxy does not listen: this says nothing about WDA.
      if (refusedSince === null) refusedSince = now();
      if (now() - refusedSince < REFUSED_LIMIT) return;
      killProxy();
      log('iproxy does not accept connections.');
      return fail('iproxy-broken');
    }
    refusedSince = null;
    if (result === 'ok') {
      dead = 0;
      busySince = null;
      seen();
      return set('ready');
    }
    if (state === 'failed' && now() < retryAt) return;
    // iproxy listens again, so its old failure is over.
    if (state === 'failed' && PROXY_FAILS.includes(reason)) set('off');
    if (result === 'timeout') {
      // A timeout means busy, never kill that.
      dead = 0;
      seen();
      if ((state === 'ready' || state === 'off') && busySince === null) busySince = now();
      if (state === 'failed') retryAt = now() + RETRY;
      return;
    }
    busySince = null;
    if (state === 'launching') return;
    dead += 1;
    if (dead >= DEAD_LIMIT) launch();
  }

  function runProbe() {
    const g = generation;
    const child = proxy;
    probing = true;
    probe().then((result) => {
      if (g !== generation) return;
      probing = false;
      if (proxy === child) onProbe(result);
    });
  }

  // Called once a second. want is {udid, bundleId} or null.
  function tick(want) {
    if (stopping) return;
    if (current && (!want || want.udid !== current.udid || want.bundleId !== current.bundleId)) return reset();
    if (!want) return;
    current = want;
    if (!proxy) {
      if (PROXY_FAILS.includes(reason) && now() < retryAt) return;
      // The first probe waits for the next tick, when iproxy listens.
      return startProxy();
    }
    if (proxy.exitCode != null || proxy.signalCode != null) return;
    if (state === 'launching' && now() - launchedAt >= LAUNCH_LIMIT) {
      if (attempt && attempt.child) attempt.child.kill('SIGKILL');
      return fail('timeout');
    }
    if (state === 'failed' && now() < retryAt) return;
    if (!probing) runProbe();
  }

  // Stop, Restart and Quit: also ends WDA on the phone. Resolves when that is done.
  function stop() {
    const launches = [...pending].map((a) => a.done);
    const targets = [...running];
    running.clear();
    reset(); // also kills a launch on its way
    if (stopping && !launches.length && !targets.length) return stopping;
    const work = Promise.all([stopping, ...launches]).then(() => Promise.all(targets.map(([udid, pid]) => (
      pid ? terminatePid(udid, pid).then((ok) => ok || findAndTerminate(udid)) : findAndTerminate(udid)))));
    const mine = work.then(() => { if (stopping === mine) stopping = null; });
    stopping = mine;
    return mine;
  }

  function status() {
    const busy = (state === 'ready' || state === 'off') && busySince !== null && now() - busySince >= BUSY_AFTER;
    return { state, reason: busy ? 'busy' : reason, udid: current && current.udid };
  }

  // When the server ends: nothing of ours may stay, a hanging devicectl neither.
  function kill() {
    killProxy();
    for (const child of commands) child.kill('SIGKILL');
  }

  return { tick, stop, kill, status };
}

module.exports = { createPhoneLink, probeStatus, classify, WDA_PORT };
