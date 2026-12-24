// wda-renew.sh with fake Apple tools: which profiles it sets aside, and what is there after each way it can end.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const BUNDLE = 'com.x.WebDriverAgentRunner';
const profile = (id, note, managed = true) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Name</key><string>${note}</string>${managed ? '<key>IsXcodeManaged</key><true/>' : ''}
<key>Entitlements</key><dict><key>application-identifier</key><string>TEAM1.${id}</string></dict></dict></plist>`;

const FAKES = {
  security: 'if [ -f "$FAKE/security-fails" ] && [[ "$4" == */runner.* ]]; then rm "$FAKE/security-fails"; exit 1; fi\ncat "$4"\n',
  // Like Xcode: takes a valid profile that is there, otherwise asks Apple for a new one.
  xcodebuild: `echo "    export PRODUCT_BUNDLE_IDENTIFIER=x"
echo build >> "$FAKE/events"
echo "$*" >> "$FAKE/args"
[ -f "$FAKE/mail" ] && { echo '    Signing Identity:     "Apple Development: me.x+y@mail.example (ABC)"'; echo 'error: Unable to log in with account "me@mail.example"' >&2; }
ls "$P" > "$FAKE/seen"
if [ -f "$FAKE/hang" ]; then : > "$FAKE/hanging"; sleep 30; fi
if [ -f "$FAKE/late" ]; then rm "$FAKE/late"; cp "$FAKE/new" "$P/new.mobileprovision"; echo "error: once"; exit 65; fi
if [ -f "$FAKE/broken" ]; then echo "x.m:1: error: broken"; exit 65; fi
if ! [ -f "$P/runner.mobileprovision" ]; then
  if [ -f "$FAKE/offline" ]; then echo "error: No profiles for x"; exit 65; fi
  cp "$FAKE/new" "$P/new.mobileprovision"
fi
for a in "$@"; do [ "$last" = -derivedDataPath ] && out="$a"; last="$a"; done
mkdir -p "$out/Build/Products/Debug-iphoneos/WebDriverAgentRunner-Runner.app"
echo "** TEST BUILD SUCCEEDED **"
`,
  xcrun: 'echo install >> "$FAKE/events"\nif [ -f "$FAKE/hang-install" ]; then : > "$FAKE/hanging"; sleep 30; fi\n[ -f "$FAKE/no-install" ] && exit 1\nexit 0\n',
};

function setup(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wda renew '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profiles = path.join(dir, 'home/Library/Developer/Xcode/UserData/Provisioning Profiles');
  const kept = path.join(dir, 'app/run/wda-profiles');
  for (const d of ['bin', 'app', 'home/.appium/WebDriverAgent.xcodeproj', profiles]) fs.mkdirSync(path.resolve(dir, d), { recursive: true });
  for (const [name, body] of Object.entries(FAKES)) fs.writeFileSync(path.join(dir, 'bin', name), `#!/bin/bash\n${body}`, { mode: 0o755 });
  fs.copyFileSync(path.join(__dirname, '..', 'wda-renew.sh'), path.join(dir, 'app/wda-renew.sh'));
  fs.writeFileSync(path.join(dir, 'new'), profile(`${BUNDLE}.xctrunner`, 'new'));
  const old = {
    'runner.mobileprovision': profile(`${BUNDLE}.xctrunner`, 'old'),
    'lib.mobileprovision': profile(BUNDLE, 'old'),
    'other.mobileprovision': profile('com.x.Other', 'other'),
    'longer.mobileprovision': profile(`${BUNDLE}2`, 'other'),
    'wildcard.mobileprovision': profile('*', 'other'),
    'byhand.mobileprovision': profile(BUNDLE, 'by hand', false),
    ...files,
  };
  for (const [name, body] of Object.entries(old)) if (body) fs.writeFileSync(path.join(profiles, name), body);
  const start = (args = ['UDID', 'TEAM1', BUNDLE], env = {}) => {
    const proc = spawn('/bin/bash', [path.join(dir, 'app/wda-renew.sh'), ...args], { detached: true,
      env: { HOME: path.join(dir, 'home'), PATH: `${path.join(dir, 'bin')}:/usr/bin:/bin`, FAKE: dir, P: profiles, ...env } });
    let output = '';
    for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => { output += d; });
    proc.done = new Promise((resolve) => proc.on('close', (code) => resolve({ code, output })));
    return proc;
  };
  const read = (d) => { try { return Object.fromEntries(fs.readdirSync(d).map((f) => [f, fs.readFileSync(path.join(d, f), 'utf8')])); } catch { return null; } };
  return { dir, profiles, kept, old, start,
    set: (name) => fs.writeFileSync(path.join(dir, name), ''),
    unset: (name) => fs.rmSync(path.join(dir, name), { force: true }),
    has: (name) => fs.existsSync(path.join(dir, name)),
    lines: (name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean),
    now: () => read(profiles), aside: () => read(kept) };
}

const OTHERS = ['byhand.mobileprovision', 'longer.mobileprovision', 'other.mobileprovision', 'wildcard.mobileprovision'];

async function hanging(s, where = 'hang') {
  s.set(where);
  const proc = s.start();
  for (let i = 0; i < 200 && !s.has('hanging'); i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.ok(s.has('hanging'), 'the build runs');
  assert.deepStrictEqual(Object.keys(s.aside()).filter((f) => f.endsWith('.mobileprovision')).sort(), ['lib.mobileprovision', 'runner.mobileprovision']);
  return proc;
}

test('a renewal asks for a new profile and leaves those of others alone', async (t) => {
  const s = setup(t);
  const { code, output } = await s.start().done;
  assert.strictEqual(code, 0, output);
  assert.deepStrictEqual(s.lines('seen').sort(), OTHERS);
  assert.deepStrictEqual(Object.keys(s.now()).sort(), [...OTHERS, 'new.mobileprovision'].sort());
  for (const f of OTHERS) assert.strictEqual(s.now()[f], s.old[f]);
  assert.strictEqual(s.aside(), null);
  assert.deepStrictEqual(s.lines('events'), ['build', 'install']);
  assert.match(output, /TEST BUILD SUCCEEDED/);
  assert.doesNotMatch(output, /export /);
});

test('Apple gives no new profile: the old ones come back and sign the app', async (t) => {
  const s = setup(t);
  s.set('offline');
  const { code, output } = await s.start().done;
  assert.strictEqual(code, 0, output);
  assert.deepStrictEqual(s.now(), s.old);
  assert.strictEqual(s.aside(), null);
  assert.deepStrictEqual(s.lines('events'), ['build', 'build', 'install']);
});

test('the build is broken: a failure, everything is as before', async (t) => {
  const s = setup(t);
  s.set('broken');
  const { code, output } = await s.start().done;
  assert.strictEqual(code, 2);
  assert.match(output, /error: broken/);
  assert.deepStrictEqual(s.now(), s.old);
  assert.strictEqual(s.aside(), null);
});

test('not installed: the new profile goes, the date stays that of the app on the iPhone', async (t) => {
  const s = setup(t);
  s.set('no-install');
  assert.strictEqual((await s.start().done).code, 4);
  assert.deepStrictEqual(s.now(), s.old);
  assert.strictEqual(s.aside(), null);
});

test('ended by Quit in the middle: the old profiles come back', async (t) => {
  const s = setup(t);
  const proc = await hanging(s);
  process.kill(-proc.pid, 'SIGTERM');
  assert.notStrictEqual((await proc.done).code, 0);
  assert.deepStrictEqual(s.now(), s.old);
  assert.strictEqual(s.aside(), null);
  assert.deepStrictEqual(s.lines('events'), ['build']);
});

test('killed in the middle: the next run finds the old profiles', async (t) => {
  const s = setup(t);
  const proc = await hanging(s);
  process.kill(-proc.pid, 'SIGKILL');
  await proc.done;
  assert.ok(s.aside());
  s.unset('hang');
  s.set('offline');
  assert.strictEqual((await s.start().done).code, 0);
  assert.deepStrictEqual(s.now(), s.old);
  assert.strictEqual(s.aside(), null);
});

// The new profile is there, the app with it is not on the iPhone.
for (const how of ['--restore', 'a renewal that fails too']) {
  test(`killed while it installs: the new profile goes with ${how}`, async (t) => {
    const s = setup(t);
    const proc = await hanging(s, 'hang-install');
    process.kill(-proc.pid, 'SIGKILL');
    await proc.done;
    assert.ok(s.now()['new.mobileprovision']);
    s.unset('hang-install');
    s.set('no-install');
    const { code } = await s.start(how === '--restore' ? ['--restore', '', BUNDLE] : undefined).done;
    assert.strictEqual(code, how === '--restore' ? 0 : 4);
    assert.deepStrictEqual(s.now(), s.old);
    assert.strictEqual(s.aside(), null);
    if (how === '--restore') assert.deepStrictEqual(s.lines('events'), ['build', 'install']);
  });
}

test('the old profile signs after all, a new one came meanwhile, not installed: only the new one goes', async (t) => {
  const s = setup(t);
  s.set('late');
  s.set('no-install');
  assert.strictEqual((await s.start().done).code, 4);
  assert.deepStrictEqual(s.lines('events'), ['build', 'build', 'install']);
  assert.deepStrictEqual(s.now(), s.old);
});

test('the old profile signs after all and is installed: a new one that is not on the iPhone does not stay', async (t) => {
  const s = setup(t);
  s.set('late');
  assert.strictEqual((await s.start().done).code, 0);
  assert.deepStrictEqual(s.lines('events'), ['build', 'build', 'install']);
  assert.deepStrictEqual(s.now(), s.old);
});

test('an old profile that could not be read once is not taken for a new one', async (t) => {
  const s = setup(t);
  s.set('security-fails');
  s.set('no-install');
  assert.strictEqual((await s.start().done).code, 4);
  assert.ok(!s.has('security-fails'));
  assert.deepStrictEqual(s.now(), s.old);
});

test('no team', async (t) => {
  const s = setup(t);
  assert.strictEqual((await s.start(['UDID', '', BUNDLE]).done).code, 0);
  assert.ok(s.now()['new.mobileprovision']);
});

test('no bundle ID, or no profile yet: nothing is set aside', async (t) => {
  const s = setup(t);
  assert.strictEqual((await s.start(['UDID', 'TEAM1', '']).done).code, 0);
  assert.deepStrictEqual(s.now(), s.old);
  const fresh = setup(t, { 'runner.mobileprovision': null, 'lib.mobileprovision': null });
  assert.strictEqual((await fresh.start().done).code, 0);
  assert.ok(fresh.now()['new.mobileprovision']);
});

test('a project with another id: a copy gets ours, only for the iPhone; the project itself stays', async (t) => {
  const s = setup(t);
  const settings = (id) => ({ isa: 'XCBuildConfiguration', buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: id } });
  const target = (name, list) => ({ isa: 'PBXNativeTarget', name, buildConfigurationList: list });
  const project = JSON.stringify({ objects: { A: target('WebDriverAgentRunner', 'LA'), B: target('WebDriverAgentRunner_tvOS', 'LB'),
    LA: { buildConfigurations: ['A1', 'A2'] }, LB: { buildConfigurations: ['B1'] },
    A1: settings('com.facebook.WebDriverAgentRunner'), A2: settings('com.facebook.WebDriverAgentRunner'), B1: settings('com.facebook.WebDriverAgentRunner') } });
  const file = path.join(s.dir, 'home/.appium/WebDriverAgent.xcodeproj/project.pbxproj');
  fs.writeFileSync(file, project);
  fs.mkdirSync(path.join(s.dir, 'app/lib'));
  fs.copyFileSync(path.join(__dirname, '../lib/wda-project.js'), path.join(s.dir, 'app/lib/wda-project.js'));
  fs.symlinkSync(process.execPath, path.join(s.dir, 'bin/node'));
  const { code, output } = await s.start().done;
  assert.strictEqual(code, 0, output);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), project);
  const copy = path.join(s.dir, 'app/run/wda-project/WebDriverAgent.xcodeproj/project.pbxproj');
  const { objects } = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', copy], { encoding: 'utf8' }));
  assert.deepStrictEqual(['A1', 'A2', 'B1'].map((k) => objects[k].buildSettings.PRODUCT_BUNDLE_IDENTIFIER), [BUNDLE, BUNDLE, 'com.facebook.WebDriverAgentRunner']);
  assert.ok(s.lines('args')[0].includes('app/run/wda-project/WebDriverAgent.xcodeproj'));
  // One that holds our id already is used as it is.
  fs.writeFileSync(file, project.replace('com.facebook.WebDriverAgentRunner', BUNDLE));
  assert.strictEqual((await s.start().done).code, 0);
  assert.ok(s.lines('args')[1].includes('home/.appium/WebDriverAgent.xcodeproj'));
});

test('only the first signing registers the iPhone, and no mail gets into the log', async (t) => {
  const s = setup(t);
  s.set('mail');
  const { output } = await s.start().done;
  assert.match(output, /Signing Identity/);
  assert.match(output, /Unable to log in/);
  assert.ok(!output.includes('@'), output);
  assert.ok(!s.lines('args')[0].includes('-allowProvisioningDeviceRegistration'));
  await s.start(undefined, { WDA_FIRST: '1' }).done;
  assert.ok(s.lines('args')[1].includes('-allowProvisioningDeviceRegistration'));
});
