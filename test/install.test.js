// Where install.command puts Appium: the lines of the installer itself, with a fake npm.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SOURCE = fs.readFileSync(path.join(__dirname, '../install.command'), 'utf8');
const PART = SOURCE.slice(SOURCE.indexOf('OWN_NPM='), SOURCE.indexOf('if ! appium driver list'));

test('Appium goes into the folder of npm, or into ours if npm may not write there', { skip: process.getuid() === 0 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-install-'));
  t.after(() => {
    execFileSync('/bin/chmod', ['-R', 'u+w', dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin/npm'), `#!/bin/sh
[ "$1" = prefix ] && { echo "$FAKE_PREFIX"; exit; }
echo "$*" >> "$HOME/npm-calls"
to="$FAKE_PREFIX"; [ "$3" = --prefix ] && to="$4"
mkdir -p "$to/bin" && printf '#!/bin/sh\\necho 9.9.9\\n' > "$to/bin/appium" && chmod +x "$to/bin/appium"
`, { mode: 0o755 });
  const install = (home, prefix) => execFileSync('/bin/zsh', ['-f', '-c', PART], { encoding: 'utf8',
    env: { HOME: home, FAKE_PREFIX: prefix, PATH: `${path.join(dir, 'bin')}:${prefix}/bin:/usr/bin:/bin` } });
  // locked: the folder of npm that cannot be written to.
  for (const [name, locked, own] of [['mine', null, false], ['modules', 'lib/node_modules', true], ['programs', 'bin', true], ['new', '', true]]) {
    const home = path.join(dir, `home ${name}`);
    const prefix = path.join(dir, name);
    fs.mkdirSync(home);
    fs.mkdirSync(prefix);
    if (locked !== '') for (const d of ['lib/node_modules', 'bin']) fs.mkdirSync(path.join(prefix, d), { recursive: true });
    if (locked !== null) fs.chmodSync(path.join(prefix, locked), 0o555);
    const calls = () => fs.readFileSync(path.join(home, 'npm-calls'), 'utf8');
    assert.match(install(home, prefix), /Appium 9\.9\.9 found/, name);
    assert.strictEqual(calls(), own ? `install -g --prefix ${home}/.phonelab/npm appium\n` : 'install -g appium\n', name);
    // The next run finds it there.
    assert.doesNotMatch(install(home, prefix), /Installing/, name);
    assert.strictEqual(calls().split('\n').length, 2, name);
  }
});
