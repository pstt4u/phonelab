const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { createChildren } = require('../lib/children');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const command = (pid) => execFileSync('/bin/ps', ['-o', 'command=', '-ww', '-p', String(pid)], { encoding: 'utf8' }).replace(/\n$/, '');

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'children.json');
}

test('cleanup ends only orphans with the recorded command line', async (t) => {
  const file = tempFile(t);
  // A shell that leaves a sleep behind, which then belongs to pid 1.
  const orphan = (seconds) => Number(execFileSync('/bin/sh', ['-c', `/bin/sleep ${seconds} >/dev/null 2>&1 & echo $!`], { encoding: 'utf8' }));
  const ours = orphan(61);
  const reused = orphan(62);
  const child = spawn('/bin/sleep', ['63'], { stdio: 'ignore' });
  t.after(() => { [ours, reused, child.pid].filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL')); });
  // Until the shell has become the sleep, its command line is another one.
  await until(() => command(ours) === '/bin/sleep 61' && command(reused) === '/bin/sleep 62' && command(child.pid) === '/bin/sleep 63');
  fs.writeFileSync(file, JSON.stringify([{ pid: ours, command: command(ours) }, { pid: reused, command: '/bin/sleep 99' },
    { pid: child.pid, command: command(child.pid) }]));
  createChildren(file).cleanup();
  // A killed child of this process shows up only after the event loop has run.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.strictEqual(alive(ours), false);
  assert.strictEqual(alive(reused), true);
  assert.strictEqual(child.signalCode, null);
  assert.strictEqual(alive(child.pid), true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
});

test('a child is recorded while it runs', async (t) => {
  const file = tempFile(t);
  const children = createChildren(file);
  const child = children.add(spawn('/bin/sleep', ['64'], { stdio: 'ignore' }));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [{ pid: child.pid, command: command(child.pid), group: false }]);
  const gone = new Promise((resolve) => child.on('exit', resolve));
  child.kill();
  await gone;
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);
});

// A group whose leader and child do not listen to SIGTERM, left behind by a parent that is gone.
function orphanGroup() {
  const script = `const c = require('child_process').spawn('/bin/bash', ['-c', "trap '' TERM; /bin/sleep 65 & /bin/sleep 65; :"], { detached: true, stdio: 'ignore' });`
    + `c.unref(); console.log(c.pid);`;
  return Number(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }));
}
const groupOf = (pgid) => execFileSync('/bin/ps', ['-A', '-o', 'pid=,pgid=,command='], { encoding: 'utf8' }).split('\n')
  .map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter((m) => m && Number(m[2]) === pgid).map((m) => ({ pid: Number(m[1]), command: m[3] }));
const until = async (check) => { for (let i = 0; i < 600; i += 1) { if (check()) return; await new Promise((r) => setTimeout(r, 20)); } assert.fail('waited too long'); };
const killGroup = (pgid) => { try { process.kill(-pgid, 'SIGKILL'); } catch {} };

test('a group is ended with SIGKILL when it ignores SIGTERM, and its record stays until then', async (t) => {
  const file = tempFile(t);
  const children = createChildren(file, { killAfter: 500 });
  const child = children.add(spawn('/bin/bash', ['-c', "/bin/bash -c \"trap '' TERM; /bin/sleep 66\" & wait"], { detached: true, stdio: 'ignore' }), true);
  t.after(() => killGroup(child.pid));
  await until(() => groupOf(child.pid).some((m) => m.command.startsWith('/bin/sleep')));
  let done = false;
  children.gone(child).then(() => { done = true; });
  child.kill('SIGTERM'); // the leader dies, its child does not
  await new Promise((resolve) => child.on('exit', resolve));
  assert.strictEqual(done, false);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))[0].pid, child.pid);
  await until(() => done);
  assert.deepStrictEqual([groupOf(child.pid), JSON.parse(fs.readFileSync(file, 'utf8'))], [[], []]);
});

test('cleanup ends an orphaned group, with its leader alive or dead', async (t) => {
  for (const leaderDies of [false, true]) {
    const file = tempFile(t);
    const pid = orphanGroup();
    t.after(() => killGroup(pid));
    await until(() => groupOf(pid).filter((m) => m.command.startsWith('/bin/sleep')).length === 2);
    fs.writeFileSync(file, JSON.stringify([{ pid, command: command(pid), group: true, members: groupOf(pid).filter((m) => m.pid !== pid) }]));
    if (leaderDies) { process.kill(pid, 'SIGKILL'); await until(() => !alive(pid)); }
    createChildren(file, { killAfter: 500 }).cleanup();
    assert.deepStrictEqual(groupOf(pid), [], `leader dead: ${leaderDies}`);
  }
});

test('cleanup leaves a group that it cannot prove to be ours', async (t) => {
  const file = tempFile(t);
  const pid = orphanGroup();
  t.after(() => killGroup(pid));
  await until(() => groupOf(pid).length >= 2);
  // The pid was reused by another program.
  fs.writeFileSync(file, JSON.stringify([{ pid, command: '/bin/sleep 99', group: true }]));
  createChildren(file).cleanup();
  assert.ok(alive(pid));
  // The leader is gone, and nobody in the group was ever seen by us.
  process.kill(pid, 'SIGKILL');
  await until(() => !alive(pid));
  fs.writeFileSync(file, JSON.stringify([{ pid, command: 'whatever', group: true, members: [{ pid: 1, command: 'x' }] }]));
  createChildren(file).cleanup();
  assert.ok(groupOf(pid).length >= 1);
});

test('the members of a group are recorded while it runs', async (t) => {
  const file = tempFile(t);
  const children = createChildren(file, { killAfter: 200 });
  const child = children.add(spawn('/bin/bash', ['-c', '/bin/sleep 67; :'], { detached: true, stdio: 'ignore' }), true);
  t.after(() => killGroup(child.pid));
  await until(() => (JSON.parse(fs.readFileSync(file, 'utf8'))[0].members || []).some((m) => m.command === '/bin/sleep 67'));
  await children.endGroup(child.pid);
  await children.gone(child);
});
