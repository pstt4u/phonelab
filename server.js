// Phone Lab: a local page with Appium Inspector and live logs, for an iPhone or an Android phone on a cable.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const DIR = __dirname;
const LOGS = path.join(DIR, 'logs');
const RUN = path.join(DIR, 'run');
fs.mkdirSync(LOGS, { recursive: true });
fs.mkdirSync(RUN, { recursive: true });

const config = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
const PORT = config.port || 4800;
const APPIUM_PORT = 4723;
const LOG_FILES = {
  tunnel: path.join(LOGS, 'tunnel.log'),
  appium: path.join(LOGS, 'appium.log'),
  android: path.join(LOGS, 'android.log'),
  iphone: path.join(LOGS, 'iphone.log'),
  wda: path.join(LOGS, 'wda.log'),
};
const ADB = config.adbBin || 'adb';
const HISTORY = path.join(LOGS, 'history');
const IOS_ISSUE = /ReportCrash|Terminating app|crashed|EXC_[A-Z_]+|fatal error|Fatal Exception|Unhandled JS Exception|ReactNativeJS.*(error|exception)|NSInvalidArgumentException|NSRangeException|SIGABRT|SIGSEGV|watchdog/i;
const DAY = 24 * 60 * 60 * 1000;

fs.writeFileSync(path.join(RUN, 'server.pid'), String(process.pid));

let labOn = false;
let appium = null;
let device = { name: null, udid: null, os: null, connected: false, checkedAt: null };
let android = { name: null, serial: null, os: null, state: null, checkedAt: null };
let wda = { expires: null, daysLeft: null, team: null, checkedAt: null };
let wdaRenew = null;
let logcat = null;
let syslog = null;
let syslogUdid = null;
let syslogMissing = false;
let logcatKey = null;
const logMode = { ios: 'crashes', android: 'crashes' };
let androidApp = { pkg: null, pid: null };
let iosApp = { bundleId: null, pid: null };
const ANDROID_SKIP = /launcher|systemui|^com\.android\.settings|^com\.samsung\.android\.app\.settings|^io\.appium|permissioncontroller|packageinstaller/i;
const androidVersions = {};

function stamp(date) {
  const d = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function archiveLog(name) {
  const file = LOG_FILES[name];
  try {
    const st = fs.statSync(file);
    if (!st.size) return;
    fs.mkdirSync(HISTORY, { recursive: true });
    fs.copyFileSync(file, path.join(HISTORY, `${stamp(st.mtime)}-${name}.log`));
  } catch {}
}

function freshLog(name, firstLine) {
  archiveLog(name);
  fs.writeFileSync(LOG_FILES[name], firstLine || '');
}

function pruneHistory() {
  const limit = Date.now() - 14 * DAY;
  try {
    for (const f of fs.readdirSync(HISTORY)) {
      const file = path.join(HISTORY, f);
      if (fs.statSync(file).mtimeMs < limit) fs.unlinkSync(file);
    }
  } catch {}
}

const LOG_TITLES = { iphone: 'iPhone log', android: 'Android log', appium: 'Appium server', tunnel: 'iPhone tunnel', wda: 'WebDriverAgent renewal' };

const PLATFORM_TITLES = { ios: 'iPhone', android: 'Android' };

function two(n) { return String(n).padStart(2, '0'); }

function dayFolder(platformName) {
  const now = new Date();
  const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  const dir = path.join(os.homedir(), 'Downloads', `Phone Lab ${PLATFORM_TITLES[platformName] || 'iPhone'} ${day}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function uniquePath(dir, suffix) {
  const now = new Date();
  const base = `${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}`;
  let target = path.join(dir, `${base} ${suffix}`);
  for (let n = 2; fs.existsSync(target); n += 1) target = path.join(dir, `${base} ${n} ${suffix}`);
  return target;
}

function saveLogs(platformName) {
  const p = platformName === 'android' ? 'android' : 'ios';
  const target = uniquePath(dayFolder(p), 'logs.txt');
  const order = p === 'android' ? ['android', 'appium'] : ['iphone', 'appium', 'tunnel', 'wda'];
  const parts = [];
  for (const key of order) {
    let text = '';
    try { text = fs.readFileSync(LOG_FILES[key], 'utf8'); } catch {}
    if (!text.trim()) continue;
    parts.push(`===== ${LOG_TITLES[key]} =====\n${text.replace(/\u001b\[[0-9;]*m/g, '')}`);
  }
  fs.writeFileSync(target, parts.join('\n\n') || 'No logs yet.\n');
  return target;
}

async function takeScreenshot(platformName) {
  const p = platformName === 'android' ? 'android' : 'ios';
  const sessions = await getJson('GET', '/appium/sessions');
  const want = p === 'android' ? /android/i : /ios/i;
  const session = Array.isArray(sessions) && sessions.find((x) => want.test((x.capabilities || {}).platformName || ''));
  if (!session) return { error: 'no-session' };
  const png = await getJson('GET', `/session/${session.id}/screenshot`);
  if (typeof png !== 'string') return { error: 'failed' };
  const target = uniquePath(dayFolder(p), `${PLATFORM_TITLES[p]}.png`);
  fs.writeFileSync(target, Buffer.from(png, 'base64'));
  return { file: target };
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function tunnelPid() {
  try { return Number(fs.readFileSync(path.join(RUN, 'tunnel.pid'), 'utf8').trim()); } catch { return null; }
}

function tunnelRunning() { return isAlive(tunnelPid()); }

function tunnelReady() {
  if (!tunnelRunning()) return false;
  try { return fs.readFileSync(LOG_FILES.tunnel, 'utf8').includes('Published tunnels:'); } catch { return false; }
}

function toolEnv() {
  const extra = [path.dirname(config.nodeBin)];
  if (config.androidHome) extra.push(path.join(config.androidHome, 'platform-tools'));
  const env = { ...process.env, PATH: `${extra.join(':')}:${process.env.PATH || '/usr/bin:/bin'}` };
  if (config.androidHome) { env.ANDROID_HOME = config.androidHome; env.ANDROID_SDK_ROOT = config.androidHome; }
  if (config.javaHome) env.JAVA_HOME = config.javaHome;
  return env;
}

function startAppium() {
  if (appium) return;
  archiveLog('appium');
  const out = fs.openSync(LOG_FILES.appium, 'w');
  appium = spawn(config.nodeBin, [config.appiumJs, '--address', '127.0.0.1', '--port', String(APPIUM_PORT),
    '--use-plugins=inspector', '--allow-insecure=*:cors,*:session_discovery'], { env: toolEnv(), stdio: ['ignore', out, out] });
  appium.on('exit', (code) => {
    fs.appendFileSync(LOG_FILES.appium, `\n[Phone Lab] Appium server stopped (exit code ${code}).\n`);
    appium = null;
  });
}

function stopAppium() {
  if (!appium) return;
  const proc = appium;
  proc.kill('SIGINT');
  setTimeout(() => { if (appium === proc) proc.kill('SIGKILL'); }, 5000);
}

function checkDeviceXctrace() {
  execFile('xcrun', ['xctrace', 'list', 'devices'], { timeout: 20000 }, (err, stdout) => {
    device.checkedAt = new Date().toISOString();
    if (err) { device = { ...device, connected: false }; return; }
    let section = '';
    let found = null;
    for (const line of stdout.split('\n')) {
      if (line.startsWith('==')) { section = line; continue; }
      const m = line.match(/^(.*) \(([\d.]+)\) \(([0-9A-Fa-f-]{20,})\)\s*$/);
      if (!m || section.includes('Simulator')) continue;
      if (!/iPhone|iPad/i.test(m[1])) continue;
      found = { name: m[1], os: m[2], udid: m[3], connected: !section.includes('Offline') };
      if (found.connected) break;
    }
    device = found ? { ...found, checkedAt: device.checkedAt }
      : { name: null, udid: null, os: null, connected: false, checkedAt: device.checkedAt };
  });
}

function checkIphone() {
  const out = path.join(RUN, 'devices.json');
  execFile('xcrun', ['devicectl', 'list', 'devices', '--json-output', out, '-q'], { timeout: 20000 }, (err) => {
    let list;
    try { list = JSON.parse(fs.readFileSync(out, 'utf8')).result.devices; } catch { list = null; }
    if (err || !Array.isArray(list)) return checkDeviceXctrace();
    let found = null;
    for (const d of list) {
      const hw = d.hardwareProperties || {};
      const props = d.deviceProperties || {};
      const conn = d.connectionProperties || {};
      if (hw.platform !== 'iOS' || hw.reality !== 'physical' || !hw.udid) continue;
      const connected = conn.pairingState === 'paired' && (!!conn.transportType || conn.tunnelState === 'connected');
      found = { name: props.name, os: props.osVersionNumber, udid: hw.udid, connected };
      if (connected) break;
    }
    device = found ? { ...found, checkedAt: new Date().toISOString() }
      : { name: null, udid: null, os: null, connected: false, checkedAt: new Date().toISOString() };
    if (tunnelWhenIphone && labOn && device.connected) { tunnelWhenIphone = false; startTunnel(); }
    syncSyslog();
  });
}

function checkAndroid() {
  execFile(ADB, ['devices', '-l'], { timeout: 10000, env: toolEnv() }, (err, stdout) => {
    const checkedAt = new Date().toISOString();
    if (err) { android = { name: null, serial: null, os: null, state: 'no-adb', checkedAt }; return syncLogcat(); }
    let found = null;
    for (const line of stdout.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const [serial, state] = parts;
      const model = (parts.find((p) => p.startsWith('model:')) || '').slice(6).replace(/_/g, ' ');
      const candidate = { serial, state, name: model || serial };
      if (!found || (state === 'device' && found.state !== 'device')) found = candidate;
    }
    if (!found) { android = { name: null, serial: null, os: null, state: null, checkedAt }; return syncLogcat(); }
    android = { ...found, os: androidVersions[found.serial] || null, checkedAt };
    if (found.state === 'device' && !androidVersions[found.serial]) {
      execFile(ADB, ['-s', found.serial, 'shell', 'getprop', 'ro.build.version.release'], { timeout: 10000, env: toolEnv() },
        (e, out) => { if (!e) { androidVersions[found.serial] = out.trim(); android.os = out.trim(); } });
    }
    syncLogcat();
  });
}

function checkAndroidApp() {
  if (logMode.android !== 'app' || !labOn || android.state !== 'device') return;
  const serial = android.serial;
  execFile(ADB, ['-s', serial, 'shell', 'dumpsys', 'activity', 'activities'], { timeout: 10000, env: toolEnv(), maxBuffer: 32 * 1024 * 1024 }, (err, out) => {
    const m = !err && (out.match(/(?:topResumedActivity|mResumedActivity)[^\n]*? u\d+ ([\w.]+)\//) || []);
    if (m && m[1] && !ANDROID_SKIP.test(m[1])) androidApp.pkg = m[1];
    if (!androidApp.pkg) return syncLogcat();
    execFile(ADB, ['-s', serial, 'shell', 'pidof', androidApp.pkg], { timeout: 10000, env: toolEnv() }, (e2, pids) => {
      androidApp.pid = e2 ? null : (pids || '').trim().split(/\s+/)[0] || null;
      syncLogcat();
    });
  });
}

function syncLogcat() {
  const serial = labOn && android.state === 'device' ? android.serial : null;
  const app = logMode.android === 'app';
  const key = serial ? `${serial}|${logMode.android}|${app ? androidApp.pid : ''}` : null;
  if (logcatKey === key) return;
  if (logcat) { const old = logcat; logcat = null; old.kill('SIGINT'); }
  logcatKey = key;
  if (!serial) return;
  if (app && !androidApp.pid) {
    freshLog('android', `[Phone Lab] Whole-app log on ${android.name}: open the app you test on the phone.\n`);
    return;
  }
  const args = app
    ? ['-s', serial, 'logcat', '-v', 'time', '-T', '1', `--pid=${androidApp.pid}`]
    : ['-s', serial, 'logcat', '-v', 'time', '-T', '1', 'AndroidRuntime:E', 'ReactNativeJS:E', 'ReactNative:E', 'DEBUG:F', 'libc:F', '*:S'];
  freshLog('android', app
    ? `[Phone Lab] Whole log of ${androidApp.pkg} (pid ${androidApp.pid}) on ${android.name}\n`
    : `[Phone Lab] Crashes and app errors from ${android.name}\n`);
  const out = fs.openSync(LOG_FILES.android, 'a');
  const proc = spawn(ADB, args, { env: toolEnv(), stdio: ['ignore', out, out] });
  logcat = proc;
  proc.on('exit', () => {
    if (logcat === proc) { logcat = null; logcatKey = null; }
    fs.appendFileSync(LOG_FILES.android, '[Phone Lab] Log stopped.\n');
  });
}

function getJson(method, urlPath, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: APPIUM_PORT, path: urlPath, method, timeout: 8000,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { try { resolve(JSON.parse(text).value); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    if (data) req.write(data);
    req.end();
  });
}

async function checkIosApp() {
  if (logMode.ios !== 'app' || !labOn || !appium) return;
  const sessions = await getJson('GET', '/appium/sessions');
  const session = Array.isArray(sessions) && sessions.find((x) => /ios/i.test((x.capabilities || {}).platformName || ''));
  if (!session) return;
  const info = await getJson('POST', `/session/${session.id}/execute/sync`, { script: 'mobile: activeAppInfo', args: [] });
  if (!info || !info.pid || info.bundleId === 'com.apple.springboard') return;
  if (info.pid === iosApp.pid) return;
  iosApp = { bundleId: info.bundleId, pid: info.pid };
  fs.appendFileSync(LOG_FILES.iphone, `[Phone Lab] Now showing the whole log of ${info.bundleId} (pid ${info.pid})\n`);
}

function iosLineWanted(line) {
  if (IOS_ISSUE.test(line)) return true;
  if (logMode.ios !== 'app' || !iosApp.pid) return false;
  const m = line.match(/\[(\d+)\]/);
  return !!m && Number(m[1]) === Number(iosApp.pid);
}

function setLogMode(platformName, mode) {
  if (!logMode[platformName] || (mode !== 'crashes' && mode !== 'app')) return;
  logMode[platformName] = mode;
  if (platformName === 'android') { androidApp = { pkg: null, pid: null }; logcatKey = '-'; checkAndroidApp(); syncLogcat(); }
  if (platformName === 'ios') {
    fs.appendFileSync(LOG_FILES.iphone, mode === 'app'
      ? '[Phone Lab] Whole-app mode: start a session in the Inspector, Phone Lab follows the app open on the iPhone.\n'
      : '[Phone Lab] Crashes only.\n');
    if (mode === 'app') { iosApp = { bundleId: null, pid: null }; checkIosApp(); }
  }
}

function syncSyslog() {
  const want = labOn && device.connected && device.udid && !syslogMissing ? device.udid : null;
  if (syslog && syslogUdid === want) return;
  if (syslog) { syslog.kill('SIGINT'); syslog = null; syslogUdid = null; }
  if (!want) return;
  freshLog('iphone', `[Phone Lab] Crashes and app errors from ${device.name}\n`);
  const proc = spawn('idevicesyslog', ['-u', want, '--no-colors'], { env: toolEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  syslog = proc;
  syslogUdid = want;
  let rest = '';
  proc.stdout.on('data', (chunk) => {
    const lines = (rest + chunk.toString('utf8')).split('\n');
    rest = lines.pop();
    const hits = lines.filter(iosLineWanted);
    if (hits.length) fs.appendFileSync(LOG_FILES.iphone, hits.join('\n') + '\n');
  });
  proc.stderr.on('data', (chunk) => fs.appendFileSync(LOG_FILES.iphone, chunk.toString('utf8')));
  proc.on('error', (err) => {
    if (err.code === 'ENOENT') {
      syslogMissing = true;
      fs.appendFileSync(LOG_FILES.iphone, '[Phone Lab] idevicesyslog is not installed. Run install.command again to add it.\n');
    }
  });
  proc.on('exit', () => {
    if (syslog === proc) { syslog = null; syslogUdid = null; }
    fs.appendFileSync(LOG_FILES.iphone, '[Phone Lab] Log stopped.\n');
  });
}

function profileDirs() {
  const home = os.homedir();
  return [
    path.join(home, 'Library/Developer/Xcode/UserData/Provisioning Profiles'),
    path.join(home, 'Library/MobileDevice/Provisioning Profiles'),
  ];
}

function readProfile(file) {
  return new Promise((resolve) => {
    execFile('/usr/bin/security', ['cms', '-D', '-i', file], { timeout: 10000 }, (err, xml) => {
      if (err) return resolve(null);
      const pick = (re) => (xml.match(re) || [])[1] || null;
      resolve({
        appId: pick(/<key>application-identifier<\/key>\s*<string>([^<]+)<\/string>/),
        expires: pick(/<key>ExpirationDate<\/key>\s*<date>([^<]+)<\/date>/),
        team: pick(/<key>TeamIdentifier<\/key>\s*<array>\s*<string>([^<]+)<\/string>/),
      });
    });
  });
}

async function checkWda() {
  const bundle = config.wdaBundleId;
  if (!bundle) return;
  const files = [];
  for (const dir of profileDirs()) {
    try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.mobileprovision')) files.push(path.join(dir, f)); } catch {}
  }
  let best = null;
  for (const file of files) {
    const p = await readProfile(file);
    if (!p || !p.appId || !p.expires) continue;
    const id = p.appId.slice(p.appId.indexOf('.') + 1);
    const matches = id === `${bundle}.xctrunner` || id === bundle || (id.endsWith('*') && bundle.startsWith(id.slice(0, -1)));
    if (!matches) continue;
    if (!best || new Date(p.expires) > new Date(best.expires)) best = p;
  }
  const checkedAt = new Date().toISOString();
  if (!best) { wda = { expires: null, daysLeft: null, team: null, checkedAt }; return; }
  const left = (new Date(best.expires) - Date.now()) / DAY;
  wda = { expires: best.expires, daysLeft: Math.floor(left * 10) / 10, team: best.team, checkedAt };
}

function renewWda() {
  if (wdaRenew) return 'busy';
  if (!device.udid || !device.connected) return 'no-iphone';
  freshLog('wda', '[Phone Lab] Renewing WebDriverAgent. Keep the iPhone unlocked and on the cable.\n');
  const out = fs.openSync(LOG_FILES.wda, 'a');
  wdaRenew = spawn('/bin/bash', [path.join(DIR, 'wda-renew.sh'), device.udid, wda.team || ''],
    { env: toolEnv(), stdio: ['ignore', out, out] });
  wdaRenew.on('exit', (code) => {
    fs.appendFileSync(LOG_FILES.wda, code === 0
      ? '\n[Phone Lab] Done. WebDriverAgent is renewed.\n'
      : `\n[Phone Lab] Renewal failed (exit code ${code}). Read the lines above, or open the project in Xcode and sign it there.\n`);
    wdaRenew = null;
    checkWda();
  });
  return 'started';
}

let askingPassword = false;
let tunnelAsker = null;
function startTunnel() {
  if (tunnelRunning() || tunnelAsker) return;
  try { fs.unlinkSync(path.join(RUN, 'stop-tunnel')); } catch {}
  freshLog('tunnel', '[Phone Lab] Waiting for the Mac password…\n');
  const script = `do shell script "/bin/bash " & quoted form of "${path.join(DIR, 'tunnel.sh')}" `
    + 'with prompt "Phone Lab needs your Mac password to open the connection to the iPhone." with administrator privileges';
  askingPassword = true;
  tunnelAsker = execFile('/usr/bin/osascript', ['-e', script], (err) => {
    askingPassword = false;
    tunnelAsker = null;
    if (err) fs.appendFileSync(LOG_FILES.tunnel, `[Phone Lab] Tunnel not started: ${(err.stderr || err.message || '').toString().trim()}\n`);
  });
  const watch = setInterval(() => { if (tunnelRunning() || !tunnelAsker) { askingPassword = false; clearInterval(watch); } }, 1000);
}

function stopTunnel() {
  try { fs.writeFileSync(path.join(RUN, 'stop-tunnel'), '1'); } catch {}
}

let tunnelWhenIphone = false;
function startLab(target) {
  labOn = true;
  tunnelWhenIphone = !target && !device.connected;
  if (target === 'ios' || (!target && device.connected)) {
    startTunnel();
    if (wda.daysLeft !== null && wda.daysLeft <= 1 && device.connected) renewWda();
  }
  startAppium();
  syncLogcat();
  syncSyslog();
}

function stopLab() {
  labOn = false;
  tunnelWhenIphone = false;
  stopAppium();
  stopTunnel();
  syncLogcat();
  syncSyslog();
}

function capabilities() {
  return {
    ios: {
      platformName: 'iOS',
      'appium:automationName': 'XCUITest',
      'appium:udid': device.udid || 'PASTE-YOUR-UDID',
      'appium:usePreinstalledWDA': true,
      'appium:updatedWDABundleId': config.wdaBundleId,
      'appium:noReset': true,
      'appium:newCommandTimeout': 3600,
      'appium:wdaLaunchTimeout': 120000,
      'appium:includeSafariInWebviews': true,
      'appium:connectHardwareKeyboard': true,
    },
    android: {
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:udid': android.serial || 'PASTE-YOUR-SERIAL',
      'appium:noReset': true,
      'appium:newCommandTimeout': 3600,
      'appium:uiautomator2ServerLaunchTimeout': 120000,
      'appium:uiautomator2ServerInstallTimeout': 120000,
    },
  };
}

function appiumReady(cb) {
  const req = http.get({ host: '127.0.0.1', port: APPIUM_PORT, path: '/status', timeout: 1500 }, (res) => {
    res.resume(); cb(res.statusCode === 200);
  });
  req.on('error', () => cb(false));
  req.on('timeout', () => { req.destroy(); cb(false); });
}

function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function streamLog(req, res, name) {
  const file = LOG_FILES[name];
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  let offset = 0;
  let inode = null;
  const send = (text) => res.write(`data: ${JSON.stringify(text)}\n\n`);
  const tick = () => {
    let st;
    try { st = fs.statSync(file); } catch { return; }
    if (inode !== null && (st.ino !== inode || st.size < offset)) { offset = 0; send('\u0000RESET'); }
    inode = st.ino;
    if (st.size === offset) return;
    const start = offset === 0 && st.size > 200000 ? st.size - 200000 : offset;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    offset = st.size;
    send(buf.toString('utf8'));
  };
  tick();
  const timer = setInterval(tick, 500);
  req.on('close', () => clearInterval(timer));
}

function shutdown() {
  labOn = false;
  stopAppium();
  stopTunnel();
  if (logcat) logcat.kill('SIGINT');
  if (syslog) syslog.kill('SIGINT');
  if (wdaRenew) wdaRenew.kill('SIGINT');
  setTimeout(() => process.exit(0), 1500);
}

function sendFile(res, name, type, cache) {
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache || 'no-store' });
  res.end(fs.readFileSync(path.join(DIR, 'public', name)));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return sendFile(res, 'index.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && (url.pathname === '/guide' || url.pathname === '/guide.html')) return sendFile(res, 'guide.html', 'text/html; charset=utf-8');
  if (req.method === 'GET' && url.pathname === '/icon.png') return sendFile(res, 'icon.png', 'image/png', 'max-age=3600');
  if (url.pathname === '/api/ping') return sendJson(res, 200, { ok: true });
  if (url.pathname === '/api/tunnel-running') { res.writeHead(200); return res.end(tunnelRunning() ? 'yes' : 'no'); }
  if (url.pathname === '/api/status') {
    return appiumReady((ready) => sendJson(res, 200, {
      labOn,
      tunnel: tunnelRunning(),
      tunnelReady: tunnelReady(),
      askingPassword,
      appium: { running: !!appium, ready },
      device,
      android,
      wda: { ...wda, renewing: !!wdaRenew },
      iphoneLog: syslogMissing ? 'missing' : (syslog ? 'on' : 'off'),
      logMode,
      androidApp,
      iosApp,
      inspectorUrl: `http://localhost:${APPIUM_PORT}/inspector`,
      capabilities: capabilities(),
    }));
  }
  if (url.pathname.startsWith('/api/logs/')) {
    const name = url.pathname.split('/').pop();
    if (!LOG_FILES[name]) return sendJson(res, 404, { error: 'no such log' });
    return streamLog(req, res, name);
  }
  if (req.method === 'POST' && req.headers['x-phone-lab'] !== '1') return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'POST' && url.pathname === '/api/start') { startLab(url.searchParams.get('for')); return sendJson(res, 200, { ok: true }); }
  if (req.method === 'POST' && url.pathname === '/api/stop') { stopLab(); return sendJson(res, 200, { ok: true }); }
  if (req.method === 'POST' && url.pathname === '/api/tunnel/start') { startTunnel(); return sendJson(res, 200, { ok: true }); }
  if (req.method === 'POST' && url.pathname === '/api/log-mode') {
    setLogMode(url.searchParams.get('p'), url.searchParams.get('mode'));
    return sendJson(res, 200, { logMode });
  }
  if (req.method === 'POST' && url.pathname === '/api/save-logs') return sendJson(res, 200, { file: saveLogs(url.searchParams.get('p')) });
  if (req.method === 'POST' && url.pathname === '/api/screenshot') {
    takeScreenshot(url.searchParams.get('p')).then((r) => sendJson(res, 200, r));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/open-folder') {
    const dir = dayFolder(url.searchParams.get('p') === 'android' ? 'android' : 'ios');
    execFile('/usr/bin/open', [dir], () => {});
    return sendJson(res, 200, { dir });
  }
  if (req.method === 'POST' && url.pathname === '/api/wda/renew') return sendJson(res, 200, { result: renewWda() });
  if (req.method === 'POST' && url.pathname === '/api/wda/open') {
    spawn(config.nodeBin, [config.appiumJs, 'driver', 'run', 'xcuitest', 'open-wda'], { env: toolEnv(), stdio: 'ignore', detached: true }).unref();
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/api/appium/start') { startAppium(); return sendJson(res, 200, { ok: true }); }
  if (req.method === 'POST' && url.pathname === '/api/appium/stop') { stopAppium(); return sendJson(res, 200, { ok: true }); }
  if (req.method === 'POST' && url.pathname === '/api/appium/restart') {
    labOn = true;
    if (url.searchParams.get('for') === 'ios') startTunnel();
    stopAppium();
    const wait = setInterval(() => { if (!appium) { clearInterval(wait); startAppium(); syncLogcat(); } }, 300);
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/api/quit') { sendJson(res, 200, { ok: true }); return shutdown(); }
  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Phone Lab is running on http://localhost:${PORT}`);
  checkIphone();
  checkAndroid();
  checkWda();
  pruneHistory();
  setInterval(() => { checkIphone(); checkAndroid(); checkAndroidApp(); }, 5000);
  setInterval(checkIosApp, 10000);
  setInterval(checkWda, 10 * 60 * 1000);
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
