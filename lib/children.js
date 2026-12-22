// Remembers our long-lived processes, so the next server can end the ones a dead server left behind.
const fs = require('fs');
const { execFile, execFileSync } = require('child_process');

const KILL_AFTER = 4000;
const GIVE_UP = 8000;
const STEP = 100;

function ps(pid, field) {
  try { return execFileSync('/bin/ps', ['-o', `${field}=`, '-ww', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n$/, ''); } catch { return ''; }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Anything left of this process group? Only "no such process" means no.
function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

const PS_ALL = ['-A', '-ww', '-o', 'pid=,pgid=,command='];

function members(pgid, table) {
  return table.split('\n').map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter((m) => m && Number(m[2]) === pgid)
    .map((m) => ({ pid: Number(m[1]), command: m[3] }));
}

// Ends a whole group: asks, then kills. Each call of the step says whether nothing is left.
function groupEnder(pgid, killAfter = KILL_AFTER) {
  let waited = 0;
  let killed = false;
  const signal = (name) => { try { process.kill(-pgid, name); } catch {} };
  signal('SIGTERM');
  return () => {
    if (!groupAlive(pgid)) return true;
    waited += STEP;
    if (waited >= killAfter && !killed) { killed = true; signal('SIGKILL'); }
    return waited >= killAfter + GIVE_UP;
  };
}

function createChildren(file, { killAfter = KILL_AFTER } = {}) {
  const list = new Map(); // pid -> {command, group, members}
  const ending = new Map(); // pgid -> promise
  const gone = new WeakMap(); // child -> promise that its whole group is gone
  let closed = false;

  function save() {
    if (closed) return;
    const data = [...list].map(([pid, c]) => ({ pid, ...c }));
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data));
      fs.renameSync(`${file}.tmp`, file);
    } catch {}
  }

  function record(child, group) {
    const command = ps(child.pid, 'command');
    if (!command || child.exitCode != null || child.signalCode != null) return;
    list.set(child.pid, { ...list.get(child.pid), command, group });
    save();
  }

  // Resolves when nothing is left of the group.
  function endGroup(pgid) {
    if (ending.has(pgid)) return ending.get(pgid);
    const promise = new Promise((resolve) => {
      if (!groupAlive(pgid)) return resolve();
      const done = groupEnder(pgid, killAfter);
      const timer = setInterval(() => { if (done()) { clearInterval(timer); resolve(); } }, STEP);
    }).finally(() => ending.delete(pgid));
    ending.set(pgid, promise);
    return promise;
  }

  // Who is in the group now: the proof of ownership if the leader dies before us.
  function note(pid) {
    execFile('/bin/ps', PS_ALL, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (err, table) => {
      const entry = list.get(pid);
      if (err || !entry) return;
      const found = members(pid, table).filter((m) => m.pid !== pid);
      if (!found.length) return;
      entry.members = found.slice(0, 50);
      save();
    });
  }

  // group: the child leads its own process group, and all of it must end.
  function add(child, group = false) {
    if (!child.pid) return child;
    record(child, group);
    // A program may rename itself while it starts.
    const again = setTimeout(() => record(child, group), 2000);
    again.unref();
    const watch = group ? setInterval(() => note(child.pid), 500) : null;
    if (watch) watch.unref();
    const left = new Promise((resolve) => child.on('exit', () => {
      clearTimeout(again);
      clearInterval(watch);
      // The record stays until the whole group is gone.
      resolve((group ? endGroup(child.pid) : Promise.resolve()).then(() => { list.delete(child.pid); save(); }));
    }));
    gone.set(child, left);
    return child;
  }

  // Blocking on purpose: nothing may start before the old processes are gone.
  function cleanup() {
    let old = [];
    try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (!Array.isArray(old)) old = [];
    old = old.filter((c) => c && typeof c === 'object');
    // The same command line: ours and not a reused pid. Parent pid 1: orphaned.
    const same = ({ pid, command }) => pid > 1 && !!command && ps(pid, 'command') === command;
    const orphan = (c) => same(c) && ps(c.pid, 'ppid').trim() === '1';
    const kill = ({ pid }, signal) => { try { process.kill(pid, signal); } catch {} };

    let left = old.filter((c) => !c.group && orphan(c));
    left.forEach((c) => kill(c, 'SIGTERM'));
    for (let i = 0; i < 30 && left.length; i += 1) {
      sleep(STEP);
      left = left.filter(orphan);
    }
    left.forEach((c) => kill(c, 'SIGKILL'));
    if (left.length) sleep(STEP);

    for (const c of old.filter((one) => one.group && one.pid > 1)) {
      // A server that is still quitting ends its group itself.
      for (let i = 0; i < 60 && same(c) && !orphan(c); i += 1) sleep(STEP);
      if (!groupAlive(c.pid)) continue;
      let ours = orphan(c);
      // The leader is dead: a member that we saw in this group proves it is ours.
      if (!ours && !ps(c.pid, 'pid')) {
        const known = c.members || [];
        let now = '';
        try { now = execFileSync('/bin/ps', PS_ALL, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }); } catch {}
        ours = members(c.pid, now).some((m) => known.some((k) => k.pid === m.pid && k.command === m.command));
      }
      if (!ours) continue;
      const done = groupEnder(c.pid, killAfter);
      while (!done()) sleep(STEP);
    }
    save();
  }

  return {
    add, cleanup, endGroup,
    gone: (child) => gone.get(child) || Promise.resolve(),
    close: () => { closed = true; },
  };
}

module.exports = { createChildren, groupAlive };
