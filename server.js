// PhoneLab: a local page with the live screen, the AI's actions and logs of an iPhone and an Android phone.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');
const { createPhoneLink, probeStatus, WDA_PORT } = require('./lib/phone-link');
const { createGuard } = require('./lib/guard');
const { createProxy, freePort } = require('./lib/appium-proxy');
const { createAppiumServer } = require('./lib/appium-server');
const { createIphoneCheck } = require('./lib/iphone');
const { createChildren } = require('./lib/children');
const { clean, number, requestJson, phoneTag } = require('./lib/util');
const { createLives, follow, ending } = require('./lib/life');
const { createRedactor, createIphoneRedactor } = require('./lib/redact');
const { createAndroidCheck } = require('./lib/android');
const { createAppNames } = require('./lib/app-names');
const { createSessions, PLATFORMS } = require('./lib/sessions');
const { createControl } = require('./lib/control');
const { createInput } = require('./lib/input');
const { createScreen, mjpegSource, shotSource, isPng } = require('./lib/screen');
const { createFeed } = require('./lib/feed');
const { createWatcher } = require('./lib/actions');
const { createTyped } = require('./lib/typed');
const { createGate, TAKEN } = require('./lib/gate');
const { createPhoneLogs, createAppErrors, panelWants, appLines, FULL_KEEP, HEADS } = require('./lib/phone-logs');
const { createLogWriter, logFiles, lineSplitter, appendLog, writeLogFile, childOutput, closeOutput } = require('./lib/log-writer');
const { iosState, androidState, iosPresent, androidPresent, createWanted } = require('./lib/phones');
const { createDownloads, createSaver } = require('./lib/downloads');
const { aiApps } = require('./lib/ai-apps');
const { iphoneSetup, seenIphone, xcodeTeams, xcodeAccount, newBundle, signFailure } = require('./lib/setup');
const { createMcp } = require('./lib/mcp');
const { createTools, createScaler } = require('./lib/mcp-tools');

const DIR = __dirname;
const LOGS = path.join(DIR, 'logs');
const RUN = path.join(DIR, 'run');
for (const dir of [LOGS, RUN]) { try { fs.mkdirSync(dir, { recursive: true }); } catch {} }

const config = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
let VERSION = null;
try { VERSION = JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8')).version || null; } catch {}
const PORT = config.port || 4800;
const APPIUM_PORT = config.appiumPort || 4723;
const PHONE_PORT = config.wdaPort || WDA_PORT; // the Mac side of the phone link
const MJPEG_PORT = config.mjpegPort || 9110;
const timing = { front: 3000, sync: 2000, keep: 20000, silent: 75000, closed: 8000, hold: 6000, setup: 4000, helper: 60 * 1000, profiles: 60 * 60 * 1000,
  prune: 24 * 60 * 60 * 1000, ...config.timing };
const children = createChildren(path.join(RUN, 'children.json'));
const LOG_FILES = {
  link: path.join(LOGS, 'link.log'),
  appium: path.join(LOGS, 'appium.log'),
  android: path.join(LOGS, 'android.log'),
  iphone: path.join(LOGS, 'iphone.log'),
  wda: path.join(LOGS, 'wda.log'),
};
const FULL_LOGS = { ios: path.join(LOGS, 'iphone-full.log'), android: path.join(LOGS, 'android-full.log') };
const ACTIONS_LOG = path.join(LOGS, 'actions.log');
const PANEL = { ios: 'iphone', android: 'android' };
const ADB = config.adbBin || 'adb';
const HISTORY = path.join(LOGS, 'history');
const DAY = 24 * 60 * 60 * 1000;
const HISTORY_MAX = config.historyMax || 500 * 1024 * 1024;
const SECURITY = config.securityBin || '/usr/bin/security';

let quitting = false;
let device = { name: null, udid: null, os: null, connected: false, checkedAt: null };
let android = { name: null, serial: null, os: null, state: null, checkedAt: null };
let wda = { expires: null, team: null, checkedAt: null };
let wdaRenew = null;
let wdaReading = false; // a renewal is over, its new date is being read
let wdaLast = null; // how the last renewal ended: {at, result: renewed | same | failed}
let autoRenewed = false;
let helperAskAt = 0; // when the iPhone may be asked again whether the helper is on it
let syslogMissing = false;
let appiumProblem = null;
let appiumAnswered = false; // the Appium of now has answered at least once
const wanted = createWanted();
const logMode = { ios: 'errors', android: 'errors' };
const SETTINGS = path.join(RUN, 'settings.json');
let saveMode = 'errors'; // what Save log keeps: errors | full
try { if (JSON.parse(fs.readFileSync(SETTINGS, 'utf8')).saveMode === 'full') saveMode = 'full'; } catch {}
const front = { ios: null, android: null }; // the app on the screen
const lastApp = { ios: null, android: null }; // errors belong to it, also after it has crashed
const shownState = { ios: null, android: null };
const used = { ios: new Set(), android: new Set() }; // pids of the apps in front since the phone was connected
// What "Clear" hid from a panel. The file keeps it.
const cleared = {};
const appiumLog = createLogWriter(LOG_FILES.appium, config.appiumLogMax);
const met = {}; // p -> the phone that lastApp, used and the errors are of
const lastPhone = {}; // p -> {name, os} of the latest connection
const ANDROID_SKIP = /launcher|systemui|^com\.android\.settings|^com\.samsung\.android\.app\.settings|^io\.appium|permissioncontroller|packageinstaller/i;
const androidVersions = {};

function stamp(date) {
  const d = date || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

// "2026-12-22 14:03:05.120", local time.
function logTime(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function archiveLog(file, name) {
  try {
    const st = fs.statSync(file);
    if (!st.size) return;
    fs.mkdirSync(HISTORY, { recursive: true });
    fs.copyFileSync(file, path.join(HISTORY, `${stamp(st.mtime)}-${name}.log`));
  } catch {}
}

function freshLog(name, firstLine) {
  const file = LOG_FILES[name];
  archiveLog(`${file}.1`, `${name}-older`);
  archiveLog(file, name);
  // A new file, so that nothing still on its way to the old one lands in it.
  for (const old of logFiles(file)) { try { fs.rmSync(old, { force: true }); } catch {} }
  writeLogFile(file, firstLine || '');
  delete cleared[name];
  pruneHistory();
}

// Limited by age and by size, the oldest go first.
function pruneHistory() {
  const limit = Date.now() - 14 * DAY;
  try {
    const files = fs.readdirSync(HISTORY).map((f) => path.join(HISTORY, f))
      .map((file) => ({ file, stat: fs.statSync(file) })).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    let size = 0;
    for (const { file, stat } of files) {
      size += stat.size;
      if (stat.mtimeMs < limit || size > HISTORY_MAX) fs.unlinkSync(file);
    }
  } catch {}
}

// Homebrew may have chosen the Command Line Tools, which have no iPhone tools, though Xcode is there. Then Xcode is
// named to what we start, and only to that. Looked up each time: Xcode may be installed while we run.
function developerDir() {
  const xcode = path.join(config.xcodeApp || '/Applications/Xcode.app', 'Contents/Developer');
  let chosen = '';
  try { chosen = fs.readlinkSync(config.xcodeLink || '/var/db/xcode_select_link'); } catch {}
  return !process.env.DEVELOPER_DIR && chosen.includes('CommandLineTools') && fs.existsSync(xcode) ? xcode : null;
}

function toolEnv() {
  const extra = [path.dirname(config.nodeBin)];
  if (config.androidHome) extra.push(path.join(config.androidHome, 'platform-tools'));
  const env = { ...process.env, PATH: `${extra.join(':')}:${process.env.PATH || '/usr/bin:/bin'}:/opt/homebrew/bin:/usr/local/bin` };
  if (config.androidHome) { env.ANDROID_HOME = config.androidHome; env.ANDROID_SDK_ROOT = config.androidHome; }
  if (config.javaHome) env.JAVA_HOME = config.javaHome;
  const xcode = developerDir();
  if (xcode) env.DEVELOPER_DIR = xcode;
  return env;
}

// Commands that end by themselves. Quit does not wait for them.
const short = new Set();
function run(command, args, options, done) {
  // Nothing new starts after Quit: it would outlive us.
  if (quitting) { process.nextTick(done, new Error('quitting')); return null; }
  const child = execFile(command, args, options, (...result) => { short.delete(child); done(...result); });
  short.add(child);
  return child;
}

// Straight to Appium on its private port, past the proxy.
const appium = async (method, urlPath, body, options = {}) => {
  const res = await requestJson({ ...options, port: appiumServer.port, method, path: urlPath, body });
  // A session that Appium does not know any more is not picked again until its client uses it.
  const id = res && res.value && res.value.error === 'invalid session id' && urlPath.split('/')[2];
  if (id) sessions.doubt?.(decodeURIComponent(id));
  return res;
};

const idOf = (p) => (p === 'ios' ? device.udid : android.serial);

// What was typed, of all phones: a name or a message repeats a text long after, also after the phone was
// plugged in again. The log of a phone is written as it is.
const typed = createTyped();
const typedKey = (p) => `${p} ${idOf(p) || met[p] || ''}`;
// p null: it is not known which phone. What was typed is hidden everywhere either way.
const remember = (p, text, options) => typed.add(p ? typedKey(p) : null, text, options);

// lastApp, used and the errors of the summary are of one phone: another one starts with none.
function meet(p, id) {
  if (met[p] === id) return;
  if (met[p] !== undefined) {
    shownState[p] = null; // "connected" is told again
  }
  met[p] = id;
  appError.forget(p);
  lastApp[p] = null;
  used[p].clear();
}

const lives = createLives({
  start: (life) => meet(life.p, life.id),
  // The parts are made further down.
  end: (life) => ending({ control, screen, sessions, front })(life),
});

const sessions = createSessions({
  request: appium,
  capabilities: (p) => capabilities()[p],
  lives,
  deviceId: idOf,
  onSync: () => { for (const p of PLATFORMS) if (control.held(p) && !sessions.current(p)) control.release(p); },
});

// The phone of now is met[p]: it stays when the cable is pulled, until another one is seen.
const feed = createFeed({ file: ACTIONS_LOG, phoneOf: (p) => met[p] });

const control = createControl({
  ensure: (p) => ensureSession(p),
  emit: (p, on) => {
    // What goes over an open socket is not looked at. This reaches the sockets that go through the proxy:
    // a client that uses Appium's own webSocketUrl goes past it.
    if (on) appiumProxy.closeSockets?.(p);
    // Other hands type now: what they type does not go on the text of those before.
    typed.next(typedKey(p));
    feed.add(p, 'control', { on });
  },
  silent: timing.silent,
  closed: timing.closed,
});

// The apps of an iPhone, or null if they cannot be read. name: of the file, one for each who asks.
function listApps(udid, name, done) {
  const out = path.join(RUN, `${name}-${udid}.json`);
  run('xcrun', ['devicectl', 'device', 'info', 'apps', '--device', udid, '--json-output', out, '-q'], { timeout: 60000, env: toolEnv() }, (err) => {
    let apps = null;
    if (!err) { try { apps = JSON.parse(fs.readFileSync(out, 'utf8')).result.apps; } catch {} }
    try { fs.rmSync(out, { force: true }); } catch {} // the list of installed apps is not to be kept
    done(apps);
  });
}

const appNames = createAppNames({ list: (udid, done) => listApps(udid, 'apps', done) });

// The events of the clients: an iPhone app is told by its name.
const watch = createWatcher({
  sessions,
  typed,
  keyOf: typedKey,
  phoneOf: (p) => met[p],
  emit: (p, kind, text, id) => feed.add(p, kind, p === 'ios' && text.app ? { ...text, app: appNames.name(device.udid, String(text.app)) } : text, { id }),
});
// What the user types by hand is hidden like what is typed by an AI.
const input = createInput({ control, sessions, request: appium, lives, typed: remember, picture: (p) => screen.orientation(p) });

// options.wanted() says whether somebody still waits for the session.
function ensureSession(p, options) {
  if (!wanted.is(p) || phoneState(p).state !== 'ready' || appiumServer.status !== 'running') return Promise.reject(new Error('the phone is not ready'));
  return sessions.ensure(p, options);
}

const pageGuard = createGuard([PORT, APPIUM_PORT], ['/', '/guide']);
const appiumProxy = createProxy({
  guard: createGuard([PORT, APPIUM_PORT]),
  getPort: () => appiumServer.port,
  gate: createGate({ sessions, control, watch, typed: watch.types, wait: timing.hold }),
  where: (id) => sessions.where(id),
  locked: () => (control.any() ? TAKEN : null),
});

let proxyOpening = null;
// Resolves to an error text if the public port cannot be opened.
function listenProxy() {
  if (appiumProxy.listening) return Promise.resolve(null);
  proxyOpening = proxyOpening || new Promise((resolve) => {
    const failed = (err) => {
      appiumProxy.off('listening', opened);
      resolve(err.code === 'EADDRINUSE'
        ? `port ${APPIUM_PORT} is taken by another program (another Appium server?). Close it, then press Restart.`
        : err.message);
    };
    const opened = () => { appiumProxy.off('error', failed); resolve(null); };
    appiumProxy.once('error', failed);
    appiumProxy.once('listening', opened);
    appiumProxy.listen(APPIUM_PORT, '127.0.0.1');
  }).finally(() => { proxyOpening = null; });
  return proxyOpening;
}

const appiumServer = createAppiumServer({
  prepare: async () => {
    appiumLog.close();
    freshLog('appium', '');
    appiumProblem = await listenProxy();
    if (!appiumProblem) return freePort();
    appiumLog.write(`[PhoneLab] Appium not started: ${appiumProblem}\n`);
    return null;
  },
  launch: (port) => {
    appiumAnswered = false;
    const proc = spawn(config.nodeBin, [config.appiumJs, '--address', '127.0.0.1', '--port', String(port),
      '--use-plugins=inspector', '--allow-insecure=*:session_discovery', '--log-timestamp', '--local-timezone', '--log-no-colors'],
    { env: toolEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    // Through our writer, which limits the size.
    for (const stream of [proc.stdout, proc.stderr]) {
      const redact = createRedactor({ commands: true });
      // The Appium server is of both phones.
      const lines = lineSplitter((all) => appiumLog.write(`${redact(all).map((line) => typed.hideLine(line)).join('\n')}\n`));
      stream?.on('data', lines.push);
      stream?.on('end', lines.end);
    }
    return children.add(proc);
  },
  onExit: (code) => {
    // Not stopped by us: the page says so.
    if (appiumServer.status === 'running') appiumProblem = `the Appium server stopped (exit code ${code})`;
    sessions.reset();
    control.releaseAll();
    appiumLog.write(`\n[PhoneLab] Appium server stopped (exit code ${code}).\n`);
  },
});

const checkIphone = createIphoneCheck({
  list: (done) => {
    const out = path.join(RUN, 'devices.json');
    run('xcrun', ['devicectl', 'list', 'devices', '--json-output', out, '-q'], { timeout: 20000, env: toolEnv() }, (err) => {
      let devices = null;
      if (!err) { try { devices = JSON.parse(fs.readFileSync(out, 'utf8')).result.devices; } catch {} }
      if (devices) setup.devices = devices;
      done(devices);
    });
  },
  apply: (found) => { device = found; syncPhones(); syncLogs(); },
});

const checkAndroid = createAndroidCheck({
  list: (done) => run(ADB, ['devices', '-l'], { timeout: 10000, env: toolEnv() }, done),
  apply: (found) => {
    if (quitting) return;
    android = { ...found, os: androidVersions[found.serial] || null };
    if (found.state === 'device' && !androidVersions[found.serial]) {
      run(ADB, ['-s', found.serial, 'shell', 'getprop', 'ro.build.version.release'], { timeout: 10000, env: toolEnv() },
        (e, out) => {
          if (e) return;
          androidVersions[found.serial] = clean(out, 20);
          if (android.serial === found.serial) android.os = androidVersions[found.serial];
        });
    }
    syncPhones();
    syncLogs();
  },
});

function setFront(p, app) {
  front[p] = app;
  if (!app) return;
  if (app.pid) used[p].add(app.pid);
  const before = lastApp[p];
  const same = before && before.id === app.id;
  const previous = same ? (before.pid === app.pid ? before.previous : before.pid) : null;
  const changed = !same || before.pid !== app.pid;
  lastApp[p] = { ...app, previous };
  if (changed && logMode[p] === 'app') phoneLogs[p].note(`Now showing the whole log of ${app.id} (pid ${app.pid})`);
}

let checkingAndroidApp = false;
function checkAndroidApp() {
  if (quitting || checkingAndroidApp || !wanted.is('android') || android.state !== 'device') return;
  checkingAndroidApp = true;
  const { serial } = android;
  const life = lives.current('android');
  const adb = (args, done) => run(ADB, ['-s', serial, 'shell', ...args], { timeout: 10000, env: toolEnv(), maxBuffer: 32 * 1024 * 1024 }, done);
  adb(['dumpsys', 'activity', 'activities'], (err, out) => {
    const pkg = !err && (out.match(/(?:topResumedActivity|mResumedActivity)[^\n]*? u\d+ ([\w.]+)\//) || [])[1];
    if (!pkg || ANDROID_SKIP.test(pkg)) {
      if (pkg && lives.alive(life)) setFront('android', null);
      checkingAndroidApp = false;
      return;
    }
    if (quitting) return;
    adb(['pidof', pkg], (e2, pids) => {
      checkingAndroidApp = false;
      if (!lives.alive(life)) return;
      setFront('android', { id: pkg, name: pkg, realName: pkg, pid: e2 ? null : Number(String(pids).trim().split(/\s+/)[0]) || null });
    });
  });
}

let checkingIosApp = false;
// WebDriverAgent answers this without a session.
async function checkIosApp() {
  if (checkingIosApp || phoneState('ios').state !== 'ready') return;
  checkingIosApp = true;
  const life = lives.current('ios');
  try {
    const res = await requestJson({ port: PHONE_PORT, path: '/wda/activeAppInfo', timeout: 3000, max: 64 * 1024 });
    const info = res && res.code === 200 && res.value;
    if (!info || !info.bundleId || !lives.alive(life)) return;
    // No app has pid 0 ("local.pid.0"): so it is when WDA has lost its right to act.
    if (info.pid === 0) return link.suspect();
    if (info.bundleId === 'com.apple.springboard') return setFront('ios', null);
    const id = clean(info.bundleId);
    const realName = clean(info.name) || appNames.real(life.id, id);
    setFront('ios', { id, name: realName || appNames.name(life.id, id), realName, pid: number(info.pid) || null });
  } finally {
    checkingIosApp = false;
  }
}

// What was typed is taken out of an error before the feed cuts it.
const appError = createAppErrors({ emit: (p, text, id) => feed.add(p, 'appError', { ...text, message: typed.hide(text.message) }, { id }) });

const phoneLogs = {};
for (const p of PLATFORMS) {
  const name = PANEL[p];
  phoneLogs[p] = createPhoneLogs({
    spawn: (command, args) => children.add(spawn(command, args, { env: toolEnv(), stdio: ['ignore', 'pipe', 'pipe'] })),
    full: FULL_LOGS[p],
    panel: LOG_FILES[name],
    fresh: () => freshLog(name, ''),
    // What types on the phone for us writes the text into the log of the phone: that is cut, the apps' lines are not.
    redactor: () => (p === 'android' ? createRedactor() : createIphoneRedactor()),
    wants: (line) => panelWants(p, line, logMode[p], lastApp[p] && lastApp[p].pid),
    head: HEADS[p],
    onLine: (line, key) => appError(p, line, lastApp[p], key),
    onMissing: () => {
      if (p !== 'ios') return;
      syslogMissing = true;
      phoneLogs.ios.note('idevicesyslog is not installed. Run install.command again to add it.');
    },
  });
}

function syncLogs() {
  if (quitting) return;
  // Over Wi-Fi it is not the phone in use, and the reader needs the cable.
  const ios = wanted.is('ios') && device.connected && !overWifi() && device.udid && !syslogMissing;
  phoneLogs.ios.start(ios ? { key: device.udid, command: 'idevicesyslog', args: ['-u', device.udid, '--no-colors'], title: `Log of ${clean(device.name)}` } : null);
  const droid = wanted.is('android') && android.state === 'device';
  const logcat = (from) => ['-s', android.serial, 'logcat', '-v', 'time', '-T', from];
  phoneLogs.android.start(droid ? { key: android.serial, command: ADB, args: logcat('1'), resume: logcat, title: `Log of ${android.name}` } : null);
}

function setLogMode(p, mode) {
  const value = mode === 'crashes' ? 'errors' : mode;
  if (!PLATFORMS.includes(p) || (value !== 'errors' && value !== 'app')) return;
  logMode[p] = value;
  phoneLogs[p].note(value === 'app' ? 'Whole-app mode: all lines of the app open on the phone.' : 'Errors only.');
  if (value === 'app' && lastApp[p]) phoneLogs[p].note(`Now showing the whole log of ${lastApp[p].id} (pid ${lastApp[p].pid})`);
}

function profileDirs() {
  const home = os.homedir();
  return [
    path.join(home, 'Library/Developer/Xcode/UserData/Provisioning Profiles'),
    path.join(home, 'Library/MobileDevice/Provisioning Profiles'),
    path.join(DIR, 'run/wda-profiles'), // set aside by wda-renew.sh until it is done
  ];
}

function readProfile(file) {
  return new Promise((resolve) => {
    run(SECURITY, ['cms', '-D', '-i', file], { timeout: 10000 }, (err, xml) => {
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

// A renewal that was killed left the profiles of the app on the iPhone aside, and maybe a newer one that is not on it.
function restoreProfiles() {
  if (!fs.existsSync(path.join(DIR, 'run/wda-profiles'))) return;
  try {
    execFileSync('/bin/bash', [path.join(DIR, 'wda-renew.sh'), '--restore', '', config.wdaBundleId || ''],
      { env: toolEnv(), stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL' }); // it ignores SIGTERM while it puts back
  } catch {} // the next renewal does it
}

async function checkWda() {
  const bundle = config.wdaBundleId;
  if (!bundle) { wda.checkedAt = new Date().toISOString(); return; }
  const files = [];
  for (const dir of profileDirs()) {
    try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.mobileprovision')) files.push(path.join(dir, f)); } catch {}
  }
  let best = null;
  for (const file of files) {
    if (quitting) return;
    const p = await readProfile(file);
    if (!p || !p.appId || !p.expires) continue;
    if (config.wdaTeam && p.team !== config.wdaTeam) continue; // a profile for all apps of another team is not ours
    const id = p.appId.slice(p.appId.indexOf('.') + 1);
    const matches = id === `${bundle}.xctrunner` || id === bundle || (id.endsWith('*') && bundle.startsWith(id.slice(0, -1)));
    if (!matches) continue;
    if (!best || new Date(p.expires) > new Date(best.expires)) best = p;
  }
  // Another date: how the last renewal ended no longer says anything about it.
  if ((best ? best.expires : null) !== wda.expires) wdaLast = null;
  wda = { expires: best ? best.expires : null, team: best ? best.team : null, checkedAt: new Date().toISOString() };
}

// Counted at the time of asking: the server runs for days. Rounded up: 0 or less only once it has expired.
const daysLeft = () => (wda.expires ? Math.ceil(((new Date(wda.expires) - Date.now()) / DAY) * 10) / 10 : null);

// By itself once per run, and never under a session.
function renewDue() {
  const left = daysLeft();
  return !quitting && !autoRenewed && left !== null && left <= 1 && wanted.is('ios') && device.connected && !overWifi() && !sessions.inUse('ios');
}

// Only a helper that is on this very iPhone: to install it for the first time, or again, is for the user to say.
function autoRenew() {
  if (Date.now() < helperAskAt || !renewDue()) return;
  helperAskAt = Infinity;
  const { udid } = device;
  const app = `${config.wdaBundleId}.xctrunner`;
  listApps(udid, 'installed', (apps) => {
    helperAskAt = Date.now() + timing.helper;
    if (!Array.isArray(apps) || !apps.some((a) => a && a.bundleIdentifier === app)) return;
    // The list took a while: another iPhone may be there by now.
    if (device.udid === udid && `${config.wdaBundleId}.xctrunner` === app && renewDue()) autoRenewed = renewWda() === 'started';
  });
}

// first: { team, bundle, done(code) }, the first signing. Without it: the app that is there is signed again.
function renewWda(first) {
  if (wdaRenew || wdaReading) return 'busy';
  if (!first && !config.wdaBundleId) return 'no-wda';
  if (!device.udid || !device.connected || overWifi()) return 'no-iphone';
  freshLog('wda', '[PhoneLab] Renewing WebDriverAgent. Keep the iPhone unlocked and on the cable.\n');
  const out = childOutput(LOG_FILES.wda);
  const proc = children.add(spawn('/bin/bash', [path.join(DIR, 'wda-renew.sh'), device.udid, first ? first.team : config.wdaTeam || wda.team || '', first ? first.bundle : config.wdaBundleId || ''],
    { env: { ...toolEnv(), NODE_BIN: config.nodeBin, WDA_FIRST: first ? '1' : '' }, stdio: ['ignore', out, out], detached: true }), true);
  closeOutput(out);
  wdaRenew = proc;
  const { udid } = device;
  const before = wda.expires;
  const ended = (code) => {
    // Until the whole group is gone the build may still use the phone.
    children.gone(proc).then(() => {
      if (wdaRenew !== proc) return;
      appendLog(LOG_FILES.wda, code === 0
        ? '\n[PhoneLab] Done. WebDriverAgent is renewed.\n'
        : `\n[PhoneLab] ${first ? 'Signing' : 'Renewal'} failed (exit code ${code}). Read the lines above. Often the Apple ID in Xcode has to sign in again: Xcode, Settings, Apple Accounts.\n`);
      if (first) { try { first.done(code); } catch { setup.failed = 'other'; } }
      wdaRenew = null;
      if (code === 0) link.forget(udid);
      wdaReading = true;
      checkWda().catch(() => {}).then(() => {
        wdaReading = false;
        // The first signing is told of by its step.
        if (!first) wdaLast = { at: Date.now(), result: code !== 0 ? 'failed' : (before && wda.expires === before ? 'same' : 'renewed') };
      });
    });
  };
  proc.on('exit', ended);
  proc.on('error', () => {
    if (proc.pid !== undefined) return;
    if (first) setup.failed = 'other';
    wdaRenew = null;
    if (!first) wdaLast = { at: Date.now(), result: 'failed' };
  });
  return 'started';
}

const link = createPhoneLink({
  spawn: (file, args, options) => children.add(spawn(file, args, { ...options, env: toolEnv() })),
  execFile: (file, args, options, done) => execFile(file, args, { ...options, env: toolEnv() }, done),
  probe: (check) => probeStatus(PHONE_PORT, undefined, check),
  port: PHONE_PORT,
  mjpegPort: MJPEG_PORT,
  now: Date.now,
  log: (line) => appendLog(LOG_FILES.link, `${logTime()} ${line}\n`),
  readFile: (file) => fs.readFileSync(file, 'utf8'),
  jsonFile: (name) => path.join(RUN, `${name}.json`),
  writeFile: writeLogFile,
  env: toolEnv(),
  onLaunch: () => lives.renew('ios'),
});

/* ---------- the first setup of the iPhone ---------- */

// Kept beside what the installer wrote. A value of null takes the key out.
function saveConfig(changes) {
  const file = path.join(DIR, 'config.json');
  const all = { ...JSON.parse(fs.readFileSync(file, 'utf8')), ...changes };
  for (const k of Object.keys(all)) if (all[k] === null && k in changes) delete all[k];
  fs.writeFileSync(`${file}.new`, JSON.stringify(all, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
  for (const k of Object.keys(changes)) config[k] = changes[k];
}

const setup = { tools: null, teams: null, account: false, devices: null, failed: null, looking: false };
// Until a helper app is signed, and then until it has started for the first time.
const inSetup = () => !config.wdaBundleId || !!config.wdaSetup;
const setupPhone = () => seenIphone(setup.devices, device.udid);

function setupView() {
  if (!inSetup()) return null;
  const { steps, now, done } = iphoneSetup({ tools: setup.tools, phone: setupPhone(), teams: setup.teams, account: setup.account,
    signing: { running: !!wdaRenew || wdaReading, failed: setup.failed }, bundle: config.wdaBundleId || null, link: linkStatus() });
  return { steps, now, done, teams: setup.teams || [] };
}

const answers = (command, args) => new Promise((resolve) => {
  run(command, args, { timeout: 15000, env: toolEnv() }, (err, out, errOut) => resolve({ ok: !err, code: err && err.code, out: String(out || ''), err: String(errOut || '') }));
});

// Looks only while the setup is not finished, and only at what is still missing.
async function lookSetup() {
  if (quitting || !inSetup() || setup.looking) return;
  setup.looking = true;
  try {
    const t = setup.tools || {};
    if (t.xcode !== 'ok') {
      const x = await answers('xcodebuild', ['-version']);
      const before = t.xcode;
      t.xcode = x.ok ? 'ok' : /license/i.test(x.err + x.out) ? 'license' : 'none';
      // The Appium of now was started without it.
      if (x.ok && before && developerDir() && appiumServer.status === 'running' && !PLATFORMS.some((p) => sessions.inUse(p))) appiumServer.restart();
    }
    if (!t.project) t.project = !!(await answers('find', [path.join(os.homedir(), '.appium'), '-maxdepth', '8', '-name', 'WebDriverAgent.xcodeproj', '-type', 'd'])).out.trim();
    // -h ends with 0 or a small number; 126 and up, or a signal, is a program that is missing or cannot start.
    const starts = async (name) => { const r = await answers(name, ['-h']); return r.ok || (typeof r.code === 'number' && r.code < 126); };
    if (!t.iproxy) t.iproxy = await starts('iproxy');
    if (!t.syslog) t.syslog = await starts('idevicesyslog');
    setup.tools = t;
    // Other accounts may be added or removed in Xcode at any time.
    const read = (key) => answers('/bin/sh', ['-c', 'defaults export com.apple.dt.Xcode - | plutil -extract "$0" json -o - -', key]);
    let teams = await read('IDEProvisioningTeamByIdentifier');
    if (!teams.ok) teams = await read('IDEProvisioningTeams'); // older Xcode
    const list = teams.ok ? xcodeTeams(teams.out) : [];
    if (!list.length) {
      const ids = await read('DVTDeveloperAccountManagerAppleIDLists');
      setup.account = ids.ok && xcodeAccount(ids.out);
    }
    setup.teams = list;
    const view = setupView();
    if (view && view.done && config.wdaSetup) saveConfig({ wdaSetup: null });
  } catch {} finally { setup.looking = false; }
}
setInterval(lookSetup, timing.setup).unref();
lookSetup();

// The first signing: with an id of our own, which stays the same when it is tried again. One for each team: Apple
// gives an id to one team only.
function signFirst(team) {
  if (wdaRenew || wdaReading) return 'busy';
  if (!inSetup()) return 'not-now';
  const known = setup.teams || [];
  const chosen = team ? known.find((x) => x.id === team) : known.length === 1 && known[0];
  if (!chosen) return 'choose-team';
  const bundle = (config.wdaIds || {})[chosen.id] || newBundle();
  saveConfig({ wdaIds: { ...config.wdaIds, [chosen.id]: bundle } });
  want('ios');
  setup.failed = null;
  return renewWda({ team: chosen.id, bundle, done: (code) => {
    if (code === 0) saveConfig({ wdaBundleId: bundle, wdaTeam: chosen.id, wdaSetup: true });
    else { let log = ''; try { log = fs.readFileSync(LOG_FILES.wda, 'utf8'); } catch {} setup.failed = signFailure(log); }
  } });
}

function overWifi() {
  return device.transport === 'localNetwork';
}

function linkWanted() {
  if (!wanted.is('ios') || !device.connected || !device.udid || overWifi() || wdaRenew || !config.wdaBundleId) return null;
  return { udid: device.udid, bundleId: config.wdaBundleId };
}

function linkStatus() {
  const status = link.status();
  if (status.state === 'off' && wanted.is('ios') && device.connected) {
    if (!config.wdaBundleId) status.reason = 'no-wda';
    else if (overWifi()) status.reason = 'wifi';
  }
  return status;
}

function phoneState(p) {
  return p === 'ios'
    ? iosState({ wanted: wanted.is(p), device, wdaBundleId: config.wdaBundleId, link: linkStatus(), renewing: !!wdaRenew })
    : androidState({ wanted: wanted.is(p), android });
}

const screen = createScreen({
  sources: {
    ios: mjpegSource({ port: MJPEG_PORT }),
    android: shotSource({
      run: (done) => run(ADB, ['-s', android.serial, 'exec-out', 'screencap', '-p'],
        { env: toolEnv(), encoding: 'buffer', timeout: 10000, maxBuffer: 64 * 1024 * 1024 }, done),
    }),
  },
});

// Follows the cables and the states: what appears in the feed, and what ends when a phone is gone.
function syncPhones() {
  if (quitting) return;
  const seen = { ios: iosPresent(device), android: androidPresent(android) };
  for (const p of PLATFORMS) {
    if (wanted.present(p, seen[p])) want(p);
    follow(lives, p, { wanted: wanted.is(p), present: seen[p], id: idOf(p) });
    const phone = p === 'ios' ? device : android;
    if (lives.current(p)) lastPhone[p] = { name: phone.name, os: phone.os };
    const { state } = phoneState(p);
    // A busy phone is still ready: control stays.
    if (state !== 'ready') {
      screen.end(p);
      control.release(p);
    }
    if (state === 'ready' && shownState[p] !== 'ready') {
      feed.add(p, 'connected', { name: p === 'ios' ? device.name : android.name });
      if (p === 'ios') appNames.refresh(device.udid);
    }
    shownState[p] = state;
  }
}

function want(p) {
  if (p === 'ios' && !wanted.is('ios')) freshLog('link', '');
  wanted.want(p);
  appiumServer.start();
}

function connect(p) {
  want(p);
  syncPhones(); // first: a new phone must not be read with what was known of the old one
  syncLogs();
}

// Lets one phone go: our session and the AI's, the link and the logs of this phone only.
function disconnect(p) {
  wanted.release(p);
  if (appiumServer.status === 'running') sessions.removeAll(p).catch(() => {});
  if (p === 'ios') link.stop();
  syncPhones();
  syncLogs();
}

function retry(p) {
  if (!wanted.is(p)) return connect(p);
  appiumServer.start();
  if (p === 'ios') { link.retry(); return; } // the next ticks start it again
  phoneLogs.android.stop();
  screen.end(p);
  run(ADB, ['reconnect', 'offline'], { timeout: 10000, env: toolEnv() }, () => checkAndroid());
}

function startLab(target) {
  for (const p of PLATFORMS) if (!target || target === p) connect(p);
}

function restartLab(target) {
  if (PLATFORMS.includes(target)) connect(target);
  if (target === 'ios') link.retry(); // the next ticks start it again
  appiumServer.restart();
}

function stopLab() {
  for (const p of PLATFORMS) wanted.release(p);
  link.stop();
  appiumServer.stop();
  syncPhones();
  syncLogs();
}

function capabilities() {
  return {
    ios: {
      platformName: 'iOS',
      'appium:automationName': 'XCUITest',
      'appium:udid': device.udid || 'PASTE-YOUR-UDID',
      'appium:webDriverAgentUrl': `http://127.0.0.1:${PHONE_PORT}`,
      'appium:noReset': true,
      'appium:newCommandTimeout': 3600,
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

async function appiumReady() {
  if (appiumServer.status !== 'running' || !appiumProxy.listening) return false;
  const { port } = appiumServer;
  const res = await requestJson({ port, path: '/status', timeout: 1500 });
  const ready = !!res && res.code === 200;
  if (ready && appiumServer.port === port) appiumAnswered = true;
  return ready;
}

const downloads = createDownloads({ root: path.join(os.homedir(), 'Downloads') });
const aiCommands = new Set(); // on their way
const ai = aiApps({
  home: os.homedir(),
  appDirs: config.appDirs || ['/Applications', path.join(os.homedir(), 'Applications')],
  binDirs: [...new Set([path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.claude/local'), ...(toolEnv().PATH || '').split(':').filter(path.isAbsolute), '/opt/homebrew/bin', '/usr/local/bin'])],
  url: `http://localhost:${PORT}/mcp`,
  nodeBin: config.nodeBin,
  bridge: path.join(DIR, 'lib/stdio-bridge.mjs'),
  // In the home folder: Claude Code has settings for each folder too.
  run: (file, args) => new Promise((resolve, reject) => {
    // Nor the second command of a change that Quit came into.
    if (quitting) return reject(new Error('quitting'));
    const child = children.add(spawn(file, args, { cwd: os.homedir(), env: toolEnv(), stdio: 'ignore', detached: true }), true);
    aiCommands.add(child);
    const late = setTimeout(() => children.endGroup(child.pid), 20000);
    const over = (err) => {
      clearTimeout(late);
      aiCommands.delete(child);
      if (err) reject(err); else resolve();
    };
    child.on('error', (err) => { if (child.pid === undefined) over(err); });
    // The next one waits until nothing is left of it.
    child.on('exit', (code) => children.gone(child).then(() => over(code === 0 ? null : new Error(`exit code ${code}`))));
  }),
});
let counted = null;
function fileCounts() {
  if (!counted || Date.now() - counted.at > 3000) counted = { at: Date.now(), value: downloads.counts() };
  return counted.value;
}

// {png} or {error}. The phone is asked directly, a session is only the second way.
// check() throws if nobody waits for the picture any more: nothing more is asked then.
async function picture(p, check = () => {}) {
  let direct = false;
  if (wanted.is(p) && phoneState(p).state === 'ready') {
    direct = true;
    check();
    if (p === 'ios') {
      const res = await requestJson({ port: PHONE_PORT, path: '/screenshot', timeout: 10000 });
      if (res && res.code === 200 && typeof res.value === 'string' && res.value) return { png: Buffer.from(res.value, 'base64') };
    } else {
      const png = await new Promise((resolve) => run(ADB, ['-s', android.serial, 'exec-out', 'screencap', '-p'],
        { env: toolEnv(), encoding: 'buffer', timeout: 10000, maxBuffer: 64 * 1024 * 1024 }, (err, out) => resolve(err ? null : out)));
      if (isPng(png)) return { png };
    }
  }
  check();
  if (appiumServer.status === 'running') await sessions.sync();
  const session = sessions.current(p);
  if (!session) {
    // Without a cable way (Wi-Fi, no WebDriverAgent) only a session could give the picture.
    const needed = !direct && ['wifi', 'no-wda'].includes(phoneState(p).reason);
    return { error: needed ? 'no-session' : 'no-picture' };
  }
  check();
  const res = await appium('GET', `/session/${encodeURIComponent(session.id)}/screenshot`, null, { timeout: 15000 });
  if (!res || res.code >= 400 || typeof res.value !== 'string' || !res.value) return { error: 'no-picture' };
  return { png: Buffer.from(res.value, 'base64') };
}

async function takeScreenshot(p, check) {
  const { png, error } = await picture(p, check);
  if (error) return { error, message: error === 'no-session' ? 'start a session first' : 'the phone gives no picture' };
  const target = downloads.unique(p, `${p === 'ios' ? 'iPhone' : 'Android'}.png`);
  fs.writeFileSync(target, png);
  counted = null;
  return { ok: true, file: target, png };
}

function appiumVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(config.appiumJs), 'package.json'), 'utf8')).version; } catch { return 'unknown'; }
}

const saver = createSaver({
  downloads,
  feed,
  sources: (p) => ({
    'actions.log': logFiles(ACTIONS_LOG),
    // The apps and the phone of now: both may change while the logs are written.
    'phone-app.log': { from: logFiles(FULL_LOGS[p], FULL_KEEP), filter: appLines(p, new Set(used[p]), met[p]) },
    'phone-full.log': { from: logFiles(FULL_LOGS[p], FULL_KEEP), filter: appLines(p, null, met[p]) },
    'appium.log': logFiles(LOG_FILES.appium),
    ...(p === 'ios' ? { 'link.log': [LOG_FILES.link] } : {}),
  }),
  info: (p) => {
    const now = p === 'ios' ? device : android;
    // After the cable is pulled, the summary still names the phone it is about, also if another one is seen.
    const phone = now.name && idOf(p) === met[p] ? now : lastPhone[p] || now;
    const { state, reason } = phoneState(p);
    const app = lastApp[p];
    return [['PhoneLab', VERSION || 'unknown'], ['macOS (Darwin)', os.release()], ['Node', process.version], ['Appium', appiumVersion()],
      ['Phone', clean(phone.name) || 'none'], ['Phone system', phone.os || 'unknown'], ['State', reason ? `${state} (${reason})` : state],
      ['App', app ? app.id : 'unknown']];
  },
  // Only of the connection that the save was asked for.
  screenshot: async (p, check = () => {}) => {
    const life = lives.current(p);
    const same = () => {
      check();
      // Also when there was no phone at the start and one has come.
      if (lives.current(p) !== life) throw new Error('the phone was disconnected or reconnected meanwhile');
    };
    const { png } = await picture(p, same);
    same();
    return png || null;
  },
});

// The smaller pictures of the tools, made by sips.
const scale = createScaler({ execFile: run, dir: RUN });

// What a request may do is fixed when it arrives, before its body is read: the turn of control, whether the
// user holds it, and the connection of each phone.
const arrival = () => Object.fromEntries(PLATFORMS.map((p) => [p, { turn: control.turn(p), held: control.held(p), life: lives.current(p) }]));

// The tools of an AI that connects with MCP. They go to Appium past the proxy, each call under the same rules.
const aiAt = {}; // phone -> the last tool call of an AI on it
const { tools, instructions, settleStuck } = createTools({
  worked: (p) => { aiAt[p] = Date.now(); },
  state: phoneState,
  phone: (p) => (p === 'ios' ? device : android),
  front: (p) => front[p],
  appium: () => ({ status: appiumServer.status, problem: appiumProblem }),
  ensure: (p, options) => ensureSession(p, options),
  current: (p) => sessions.current(p),
  held: (p) => control.held(p),
  turn: (p) => control.turn(p),
  lives,
  arrival,
  quitting: () => quitting,
  request: appium,
  typed: remember,
  hide: typed.hide,
  hideWhole: (value) => typed.hide(value, { starts: false }),
  hideLine: typed.hideLine,
  feed,
  appName: (p, id) => (p === 'ios' ? appNames.name(device.udid, id) : id),
  logs: (p) => ({ files: logFiles(FULL_LOGS[p], FULL_KEEP), filter: appLines(p, new Set(used[p]), met[p]), apps: used[p].size,
    reader: (p === 'ios' ? syslogMissing : android.state === 'no-adb') ? 'missing' : (phoneLogs[p].on ? 'on' : 'off') }),
  screenshot: picture,
  scale,
  saveScreenshot: takeScreenshot,
  saveLogs: async (p, check) => {
    const dir = await saver.save(p, null, { check, short: saveMode === 'errors' });
    counted = null;
    return dir;
  },
});
const mcp = createMcp({ tools, instructions, arrive: arrival, info: { name: 'phonelab', title: 'PhoneLab', version: VERSION || '0' }, log: (line) => console.error(`mcp ${typed.hideLine(line)}`) });

// A tool call that ended while a session still showed all windows leaves it so: it is put right here.
const settle = () => Promise.resolve().then(() => settleStuck?.()).catch(() => {});

function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const ok = (res, more) => sendJson(res, 200, { ok: true, ...more });
const fail = (res, error, message) => sendJson(res, 200, { error, message });

// null if the body is not JSON or is too big.
function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      if (text !== null) text += c;
      if (text && text.length > limit) text = null;
    });
    req.on('end', () => { try { resolve(JSON.parse(text)); } catch { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

// Sends what is in a log of the panel and what comes after. Returns the function that stops it.
function followLog(name, send, reset) {
  const file = LOG_FILES[name];
  let offset = 0;
  let inode = null;
  let mark;
  const tick = () => {
    let fd = null;
    try {
      const st = fs.statSync(file);
      const changed = inode !== null && (st.ino !== inode || st.size < offset);
      const hidden = cleared[name] && cleared[name].ino === st.ino && cleared[name].size <= st.size ? cleared[name] : null;
      if (changed || (inode !== null && hidden !== mark)) { offset = 0; reset(); }
      inode = st.ino;
      mark = hidden;
      if (hidden && offset < hidden.size) offset = hidden.size;
      if (st.size <= offset) return;
      const start = Math.max(offset, st.size - 200000);
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      offset = st.size;
      send(buf.toString('utf8'));
    } catch {} finally {
      if (fd !== null) fs.closeSync(fd);
    }
  };
  tick();
  const timer = setInterval(tick, 500);
  return () => clearInterval(timer);
}

function streamLog(req, res, name) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.flushHeaders();
  const send = (text) => res.write(`data: ${JSON.stringify(text)}\n\n`);
  res.on('close', followLog(name, send, () => send('\u0000RESET')));
}

// The actions and the logs on the panel in one stream: a browser has few connections per host.
function streamEvents(req, res, names) {
  feed.stream(req, res, (event) => ({ type: 'action', run: feed.run, event }));
  const send = (message) => {
    if (res.writableLength > 4 * 1024 * 1024) return res.destroy();
    res.write(`data: ${JSON.stringify(message)}\n\n`);
  };
  const stops = names.map((name) => followLog(name, (text) => send({ type: 'log', name, text }), () => send({ type: 'log', name, reset: true })));
  res.on('close', () => stops.forEach((stop) => stop()));
}

function clearLog(name) {
  try {
    const st = fs.statSync(LOG_FILES[name]);
    cleared[name] = { ino: st.ino, size: st.size };
  } catch {}
}

function phoneView(p, page) {
  const { state, reason } = phoneState(p);
  const phone = p === 'ios' ? device : android;
  const here = state !== 'none' && state !== 'released';
  const app = here && front[p] ? { id: front[p].id, name: front[p].name } : null;
  // tag: the page compares it with the phone of an event.
  return { name: phone.name ? clean(phone.name) : null, os: phone.os || null, state, reason, app, tag: met[p] ? phoneTag(met[p]) : null,
    session: sessions.current(p), control: control.view(p, page), logMode: logMode[p] };
}

function status(req, res, page) {
  control.seen(page);
  appiumReady().then((ready) => sendJson(res, 200, {
    phones: { ios: phoneView('ios', page), android: phoneView('android', page) },
    inspector: { port: APPIUM_PORT, path: '/inspector' },
    files: fileCounts(),
    version: VERSION,
    appium: { running: appiumServer.status !== 'idle', ready, problem: ready ? null : appiumProblem,
      // It answered before and does not now.
      silent: !ready && appiumAnswered && appiumServer.status === 'running' },
    wda: { ...wda, daysLeft: daysLeft(), renewing: !!wdaRenew || wdaReading, last: wdaLast },
    // Seconds since the last tool call over MCP. Null: none since the start.
    ai: Object.fromEntries(PLATFORMS.map((p) => [p, { ago: aiAt[p] ? Math.max(0, Math.round((Date.now() - aiAt[p]) / 1000)) : null }])),
    // For launchers and scripts written for the first page.
    labOn: wanted.any(),
    link: linkStatus(),
    device,
    android,
    iphoneLog: syslogMissing ? 'missing' : (phoneLogs.ios.on ? 'on' : 'off'),
    logMode,
    saveMode,
    setup: setupView(),
    // Same host name as this page, or the browser counts the Inspector frame as another site.
    inspectorUrl: `http://${req.headers.host.split(':')[0]}:${APPIUM_PORT}/inspector`,
    capabilities: capabilities(),
  }));
}

function shutdown() {
  if (quitting) return;
  quitting = true;
  for (const p of PLATFORMS) wanted.release(p);
  control.releaseAll();
  screen.endAll();
  for (const child of short) child.kill('SIGKILL');
  const appiumGone = appiumServer.quit();
  const logsClosed = PLATFORMS.map((p) => phoneLogs[p].close());
  // The whole group: the script alone would go on to the next command.
  const renewGone = wdaRenew ? children.endGroup(wdaRenew.pid) : null;
  const aiGone = [...aiCommands].map((child) => children.endGroup(child.pid));
  const done = Promise.all([link.stop(), appiumGone, renewGone, ...aiGone, saver.idle(), ...logsClosed]);
  // Free the ports at once, so PhoneLab can be opened again while the phone is still answering.
  setTimeout(() => {
    for (const s of [server, appiumProxy]) { s.close(); s.closeAllConnections(); }
    children.close(); // the record belongs to the next server now
  }, 300);
  const limit = new Promise((resolve) => setTimeout(resolve, 15000));
  Promise.race([done, limit]).then(() => Promise.all([feed.close(), appiumLog.close()])).then(() => setTimeout(() => process.exit(0), 500));
}

function sendFile(res, name, type, cache) {
  let body;
  try { body = fs.readFileSync(path.join(DIR, 'public', name)); } catch { return sendJson(res, 404, { error: 'not found' }); }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache || 'no-store' });
  res.end(body);
}

// Downloads may be closed to us by macOS, or the disk may be full.
function answerSaved(res, work) {
  Promise.resolve().then(work).then((r) => sendJson(res, 200, r), (err) => fail(res, err.reason || 'not-saved', err.message));
}

function get(req, res, url) {
  const name = url.pathname;
  if (name === '/' || name === '/index.html') return sendFile(res, 'index.html', 'text/html; charset=utf-8');
  if (name === '/guide' || name === '/guide.html') return sendFile(res, 'guide.html', 'text/html; charset=utf-8');
  if (name === '/icon.png') return sendFile(res, 'icon.png', 'image/png', 'max-age=3600');
  // The font of the pages, with the licence it comes under.
  if (name === '/fonts/onest.woff2') return sendFile(res, 'fonts/onest.woff2', 'font/woff2', 'max-age=3600');
  if (name === '/fonts/OFL.txt') return sendFile(res, 'fonts/OFL.txt', 'text/plain; charset=utf-8');
  if (name === '/api/ping') return ok(res);
  const page = pageId(url);
  if (name === '/api/status') return status(req, res, page);
  if (name === '/api/ai-apps') return sendJson(res, 200, { apps: ai.states() });
  if (name === '/api/screen') {
    const p = url.searchParams.get('p');
    control.seen(page);
    if (!PLATFORMS.includes(p) || phoneState(p).state !== 'ready') return screen.refuse(res);
    return screen.view(p, res);
  }
  if (name === '/api/actions') {
    if (page) res.on('close', control.attach(page));
    return feed.stream(req, res);
  }
  if (name === '/api/events') {
    const logs = [...new Set((url.searchParams.get('logs') || '').split(',').filter(Boolean))];
    if (logs.some((log) => !Object.hasOwn(LOG_FILES, log))) return sendJson(res, 404, { error: 'no such log' });
    if (page) res.on('close', control.attach(page));
    return streamEvents(req, res, logs);
  }
  if (name.startsWith('/api/logs/')) {
    const log = name.slice('/api/logs/'.length);
    if (!Object.hasOwn(LOG_FILES, log)) return sendJson(res, 404, { error: 'no such log' });
    return streamLog(req, res, log);
  }
  sendJson(res, 404, { error: 'not found' });
}

const pageId = (url) => {
  const page = url.searchParams.get('page');
  return page && /^[\w-]{1,64}$/.test(page) ? page : null;
};

// Routes that act on one phone, ?p=ios|android.
const phoneRoutes = {
  '/api/connect': (req, res, p) => { connect(p); ok(res); },
  '/api/disconnect': (req, res, p) => { disconnect(p); ok(res); },
  '/api/retry': (req, res, p) => { retry(p); ok(res); },
  '/api/control': (req, res, p, url) => {
    const page = pageId(url);
    if (url.searchParams.get('on') !== '1') {
      control.seen(page);
      return control.giveBack(p, page) ? ok(res) : fail(res, 'no-control', 'this page does not control the phone');
    }
    if (!page) return fail(res, 'failed', 'no page id');
    // The phone may have stopped being ready while the session was made.
    control.take(p, page).then(() => (control.held(p) ? ok(res) : fail(res, 'no-session', 'the phone is not ready')),
      (err) => fail(res, 'no-session', clean(err.message, 200)));
  },
  '/api/input': (req, res, p, url) => {
    const page = pageId(url);
    control.seen(page);
    const arrived = input.arrive(p, page); // before the body: it may take long
    readJson(req).then((body) => input(p, page, body, arrived).then((error) => {
      // Anything but text ends what was typed by hand so far; Delete takes its last character.
      if (!error && body.type === 'button' && body.name === 'delete') typed.erase(typedKey(p));
      else if (!error && body.type !== 'text') typed.next(typedKey(p));
      return error;
    })).then((error) => (error ? fail(res, error, 'the phone did not take it') : ok(res)));
  },
  '/api/elements': (req, res, p) => {
    ensureSession(p).then((sessionId) => settle().then(() => ok(res, { sessionId })), (err) => fail(res, 'no-session', clean(err.message, 200)));
  },
  '/api/screenshot': (req, res, p) => answerSaved(res, async () => {
    const { png, ...shot } = await takeScreenshot(p);
    return shot;
  }),
  '/api/save-logs': (req, res, p, url) => answerSaved(res, async () => {
    const around = url.searchParams.get('around');
    const dir = await saver.save(p, around === null || around === '' ? null : Number(around), { short: saveMode === 'errors' });
    counted = null;
    return { ok: true, dir };
  }),
  '/api/open-folder': (req, res, p) => answerSaved(res, () => {
    const dir = downloads.day(p);
    execFile('/usr/bin/open', [dir], () => {});
    return { ok: true, dir };
  }),
  '/api/log-mode': (req, res, p, url) => { setLogMode(p, url.searchParams.get('mode')); ok(res, { logMode }); },
};

const changeAi = (what) => (req, res, url) => {
  ai[what](url.searchParams.get('app')).then((state) => ok(res, { state }), (err) => fail(res, err.reason || 'failed', clean(err.message, 200)));
};

const routes = {
  '/api/setup/sign': (req, res, url) => {
    let result;
    try { result = signFirst(url.searchParams.get('team')); } catch { return fail(res, 'failed', 'config.json cannot be written'); }
    if (result === 'started') ok(res); else fail(res, result, 'the signing did not start');
  },
  '/api/setup/pair': (req, res) => {
    const seen = setupPhone();
    if (!inSetup() || !seen || !seen.udid) return fail(res, 'no-iphone', 'no iPhone');
    run('xcrun', ['devicectl', 'manage', 'pair', '--device', seen.udid], { timeout: 60000, env: toolEnv() }, () => {});
    ok(res);
  },
  '/api/ai-apps/connect': changeAi('connect'),
  '/api/ai-apps/disconnect': changeAi('disconnect'),
  '/api/save-mode': (req, res, url) => {
    const mode = url.searchParams.get('mode');
    if (mode !== 'errors' && mode !== 'full') return fail(res, 'failed', 'mode must be errors or full');
    saveMode = mode;
    let kept = true; // else it holds until Quit
    try { fs.writeFileSync(SETTINGS, JSON.stringify({ saveMode })); } catch { kept = false; }
    ok(res, { saveMode, kept });
  },
  '/api/start': (req, res, url) => { startLab(url.searchParams.get('for')); ok(res); },
  '/api/stop': (req, res) => { stopLab(); ok(res); },
  '/api/clear-log': (req, res, url) => {
    const name = url.searchParams.get('name');
    if (!Object.hasOwn(LOG_FILES, name)) return fail(res, 'failed', 'no such log');
    clearLog(name);
    ok(res);
  },
  '/api/note': (req, res) => {
    readJson(req).then((body) => {
      // Hidden before it is cut: a cut text would not be found. A note names no phone.
      const message = body && typeof body.text === 'string' ? clean(typed.hide(body.text), 200) : '';
      if (!message) return fail(res, 'failed', 'send {"text": "..."}');
      feed.add(feed.latest(), 'note', { message });
      ok(res);
    });
  },
  '/api/wda/renew': (req, res) => {
    const result = renewWda();
    if (result === 'started') return ok(res, { result });
    sendJson(res, 200, { error: result, result, message: result === 'busy' ? 'already running' : 'no iPhone on the cable' });
  },
  '/api/wda/open': (req, res) => {
    // The project matters only to those who signed it by hand, and to an Xcode that has not written its teams yet.
    const noTeam = inSetup() && setup.teams && !setup.teams.length;
    const [file, ...args] = config.wdaTeam && !noTeam ? ['/usr/bin/open', '-a', 'Xcode'] : [config.nodeBin, config.appiumJs, 'driver', 'run', 'xcuitest', 'open-wda'];
    const child = spawn(file, args, { env: toolEnv(), stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    ok(res);
  },
  '/api/appium/start': (req, res) => { appiumServer.start(); ok(res); },
  '/api/appium/stop': (req, res) => { appiumServer.stop(); ok(res); },
  '/api/appium/restart': (req, res, url) => { restartLab(url.searchParams.get('for')); ok(res); },
  '/api/quit': (req, res) => { ok(res); shutdown(); },
};

const server = http.createServer((req, res) => {
  if (!pageGuard(req)) return sendJson(res, 403, { error: 'forbidden' });
  let url;
  try { url = new URL(req.url, `http://localhost:${PORT}`); } catch { return sendJson(res, 400, { error: 'bad request' }); }
  // Its clients cannot all set a header of ours: a JSON type, which a page of another origin cannot send
  // without asking first, is asked for instead.
  if (url.pathname === '/mcp') {
    if (quitting) return sendJson(res, 503, { error: 'quitting' });
    if (req.method === 'POST') return mcp.handler(req, res);
    res.writeHead(405, { Allow: 'POST' });
    return res.end();
  }
  if (req.method === 'GET') return get(req, res, url);
  if (req.method !== 'POST') return sendJson(res, 404, { error: 'not found' });
  if (req.headers['x-phone-lab'] !== '1') return sendJson(res, 403, { error: 'forbidden' });
  // Quit wins over every button pressed after it.
  if (quitting) return ok(res);
  if (Object.hasOwn(phoneRoutes, url.pathname)) {
    const p = url.searchParams.get('p') || (/screenshot|save-logs/.test(url.pathname) ? 'ios' : null);
    if (!PLATFORMS.includes(p)) return fail(res, 'failed', 'p must be ios or android');
    return phoneRoutes[url.pathname](req, res, p, url);
  }
  if (Object.hasOwn(routes, url.pathname)) return routes[url.pathname](req, res, url);
  sendJson(res, 404, { error: 'not found' });
});

// Every second: the link, the phones, and a page that has gone away.
function tick() {
  if (quitting) return;
  control.check();
  syncPhones();
  link.tick(linkWanted());
  autoRenew();
}

// Any command restarts the timeout of a session, so it does not end under the user's hands.
function keepSessions() {
  for (const p of PLATFORMS) {
    const session = control.held(p) && sessions.current(p);
    if (session) appium('GET', `/session/${encodeURIComponent(session.id)}/window/rect`);
  }
}

// Another PhoneLab already runs: its processes must not be touched.
server.once('error', (err) => {
  console.error(`PhoneLab not started: ${err.code === 'EADDRINUSE' ? `port ${PORT} is taken (is PhoneLab already running?)` : err.message}`);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  children.cleanup();
  restoreProfiles();
  scale.clean();
  console.log(`PhoneLab is running on http://localhost:${PORT}`);
  // Opening the app is enough: everything is wanted from the start.
  startLab();
  checkIphone();
  checkAndroid();
  checkWda();
  pruneHistory();
  listenProxy().then((problem) => {
    if (problem) appiumLog.write(`[PhoneLab] ${problem}\n`);
  });
  setInterval(tick, 1000);
  setInterval(() => { if (!quitting) { checkIphone(); checkAndroid(); checkAndroidApp(); } }, 5000);
  setInterval(() => { if (!quitting) checkIosApp(); }, timing.front);
  setInterval(() => { if (appiumServer.status === 'running') sessions.sync().then(settle); }, timing.sync);
  setInterval(keepSessions, timing.keep);
  setInterval(() => { if (!quitting) checkWda(); }, timing.profiles);
  setInterval(pruneHistory, timing.prune);
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Closing the Terminal window must not stop a server started by start-server.sh. Node drops what nohup sets.
process.on('SIGHUP', () => {});
process.on('exit', () => link.kill());
