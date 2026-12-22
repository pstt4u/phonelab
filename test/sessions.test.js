const test = require('node:test');
const assert = require('node:assert');
const { createSessions } = require('../lib/sessions');
const { createLives } = require('../lib/life');

const NAMES = { ios: 'iOS', android: 'Android' };

// An Appium whose answers wait until the test lets them go.
function fakeAppium() {
  const f = { sessions: new Map(), calls: [], queue: [], made: 0, listFails: false, createFails: false, deleteFails: false };
  f.add = (p, owner) => { const id = `${owner}-${++f.made}`; f.sessions.set(id, { id, capabilities: { platformName: NAMES[p] }, created: f.made }); return id; };
  f.request = (method, url, body) => new Promise((resolve) => {
    f.calls.push(`${method} ${url}`);
    f.queue.push({ method, url, body, run() {
      const rect = method === 'GET' && url.match(/^\/session\/([^/]+)\/window\/rect$/);
      if (rect) return resolve((f.dead || []).includes(rect[1]) ? { code: 500, value: { message: 'dead' } } : { code: 200, value: {} });
      if (method === 'GET') return resolve(f.listFails ? null : { code: 200, value: [...f.sessions.values()] });
      if (method === 'DELETE') {
        if (f.deleteFails) return resolve(null);
        const had = f.sessions.delete(url.split('/').pop());
        return resolve({ code: had ? 200 : 404, value: null });
      }
      if (f.createFails) return resolve({ code: 500, value: { message: 'no' } });
      const p = body.capabilities.alwaysMatch.platformName === 'iOS' ? 'ios' : 'android';
      resolve({ code: 200, value: { sessionId: f.add(p, 'ours') } });
    } });
  });
  f.settle = async (pick = () => 0) => {
    for (let i = 0; i < 500; i += 1) {
      await new Promise(setImmediate);
      if (!f.queue.length) return;
      f.queue.splice(pick(f.queue.length), 1)[0].run();
    }
    throw new Error('never settles');
  };
  return f;
}

const connected = () => {
  const lives = createLives();
  lives.see('ios', 'UDID');
  lives.see('android', 'SERIAL');
  return lives;
};
const make = (f, extra) => createSessions({ request: f.request, capabilities: (p) => ({ platformName: NAMES[p] }), lives: connected(), abortGrace: 20, now: () => f.made, ...extra });
const posts = (f) => f.calls.filter((c) => c === 'POST /session').length;
const settleWith = async (f, promise) => { const out = promise.then((v) => ({ v }), (e) => ({ e: e.message })); await f.settle(); return out; };

test('none + ensure: lists first, then creates ours', async () => {
  const f = fakeAppium();
  const s = make(f);
  const { v } = await settleWith(f, s.ensure('ios'));
  assert.deepStrictEqual(f.calls, ['GET /appium/sessions', 'POST /session']);
  assert.deepStrictEqual(s.current('ios'), { id: v, owner: 'realtap' });
  assert.strictEqual(s.ownState('ios'), 'live');
  assert.strictEqual(s.current('android'), null);
});

test('none + ensure with a session of a client: it is used, none is created', async () => {
  const f = fakeAppium();
  const theirs = f.add('ios', 'client');
  const s = make(f);
  assert.deepStrictEqual(await settleWith(f, s.ensure('ios')), { v: theirs });
  assert.strictEqual(posts(f), 0);
  assert.strictEqual(s.current('ios').owner, 'client');
  assert.strictEqual(s.ownState('ios'), 'none');
});

test('none + ensure when the list fails: nothing is created', async () => {
  const f = fakeAppium();
  f.listFails = true;
  const s = make(f);
  assert.match((await settleWith(f, s.ensure('ios'))).e, /list/);
  assert.strictEqual(posts(f), 0);
  assert.strictEqual(s.ownState('ios'), 'none');
});

test('a client is starting a session: ensure creates nothing for that phone, or for any while the phone is unknown', async () => {
  const f = fakeAppium();
  const s = make(f);
  const ticket = s.clientStarting();
  for (const p of ['ios', 'android']) assert.match((await settleWith(f, s.ensure(p))).e, /another client/);
  ticket.platform('android');
  assert.ok((await settleWith(f, s.ensure('ios'))).v);
  assert.ok((await settleWith(f, s.ensure('android'))).e);
  ticket.done(false);
  assert.ok((await settleWith(f, s.ensure('android'))).v);
});

test('an aborted client request keeps the phone blocked for a while', async () => {
  const f = fakeAppium();
  const s = make(f);
  s.clientStarting().done(true);
  assert.ok((await settleWith(f, s.ensure('ios'))).e);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok((await settleWith(f, s.ensure('ios'))).v);
});

test('creating + ensure joins; creating + removeOwn cancels, and a late session is deleted', async () => {
  const f = fakeAppium();
  const s = make(f, { removeWait: 10 });
  const one = s.ensure('ios').then(() => 'made', (e) => e.message);
  const two = s.ensure('ios').then(() => 'made', (e) => e.message);
  await new Promise(setImmediate);
  f.queue.shift().run(); // the list
  await new Promise(setImmediate);
  let removed = false;
  s.removeOwn('ios').then(() => { removed = true; });
  // Asked again meanwhile: not two creations at once, and not a wait without an end.
  assert.match(await s.ensure('ios').catch((e) => e.message), /still being closed/);
  await new Promise(setImmediate);
  assert.strictEqual(removed, false, 'waits for the creation');
  await f.settle();
  assert.deepStrictEqual([await one, await two, removed, f.sessions.size, posts(f)], ['cancelled', 'cancelled', true, 0, 1]);
  assert.strictEqual(s.ownState('ios'), 'none');
});

test('creating + removeOwn before the list answered: nothing is created', async () => {
  const f = fakeAppium();
  const s = make(f);
  const made = s.ensure('ios').catch((e) => e.message);
  s.removeOwn('ios');
  await f.settle();
  assert.strictEqual(await made, 'cancelled');
  assert.strictEqual(posts(f), 0);
});

test('creating + the creation fails: back to none', async () => {
  const f = fakeAppium();
  f.createFails = true;
  const s = make(f);
  assert.strictEqual((await settleWith(f, s.ensure('ios'))).e, 'no');
  assert.strictEqual(s.ownState('ios'), 'none');
});

test('live + removeOwn deletes ours only; removing + ensure waits for it, then creates', async () => {
  const f = fakeAppium();
  const s = make(f);
  const first = (await settleWith(f, s.ensure('ios'))).v;
  const done = s.removeOwn('ios');
  assert.strictEqual(s.ownState('ios'), 'removing');
  const next = s.ensure('ios');
  s.removeOwn('ios');
  await new Promise(setImmediate);
  assert.strictEqual(posts(f), 1, 'not before the old one is gone');
  const { v } = await settleWith(f, next);
  await done;
  assert.notStrictEqual(v, first);
  assert.deepStrictEqual([s.ownState('ios'), [...f.sessions.keys()]], ['live', [v]]);
});

test('a delete that hangs is waited for only so long', async () => {
  const f = fakeAppium();
  const s = make(f, { removeWait: 10 });
  const first = (await settleWith(f, s.ensure('ios'))).v;
  s.removeOwn('ios');
  const hanging = f.queue.shift(); // the delete never answers
  const next = s.ensure('ios');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const { v } = await settleWith(f, next);
  assert.ok(v && v !== first);
  assert.strictEqual(s.current('ios').id, v);
  assert.ok(hanging);
});

test('a delete that failed leaves the session ours, to be removed again', async () => {
  const f = fakeAppium();
  const s = make(f);
  await settleWith(f, s.ensure('ios'));
  f.deleteFails = true;
  s.removeOwn('ios');
  await f.settle();
  await settleWith(f, s.sync());
  assert.deepStrictEqual([s.ownState('ios'), s.current('ios').owner], ['live', 'realtap']);
});

test('live + gone from the list: none; a failed list forgets nothing', async () => {
  const f = fakeAppium();
  const s = make(f);
  await settleWith(f, s.ensure('ios'));
  f.listFails = true;
  await settleWith(f, s.sync());
  assert.strictEqual(s.ownState('ios'), 'live');
  f.listFails = false;
  f.sessions.clear();
  await settleWith(f, s.sync());
  assert.deepStrictEqual([s.ownState('ios'), s.current('ios')], ['none', null]);
});

test('a session learned while a list was on its way stays', async () => {
  const f = fakeAppium();
  const s = make(f);
  const listed = s.sync();
  await new Promise(setImmediate);
  s.learn('new-one', 'ios');
  await f.settle();
  await listed;
  assert.strictEqual(s.current('ios').id, 'new-one');
});

test('removeAll deletes every session of one phone, never of the other', async () => {
  const f = fakeAppium();
  const s = make(f);
  await settleWith(f, s.ensure('ios'));
  f.add('ios', 'client');
  const droid = f.add('android', 'client');
  await settleWith(f, s.removeAll('ios'));
  assert.deepStrictEqual([...f.sessions.keys()], [droid]);
});

test('reset (Appium gone) forgets everything, and a late answer changes nothing', async () => {
  const f = fakeAppium();
  const s = make(f);
  const made = s.ensure('ios').catch((e) => e.message);
  await new Promise(setImmediate);
  f.queue.shift().run();
  await new Promise(setImmediate);
  s.reset();
  await f.settle();
  assert.strictEqual(await made, 'Appium stopped');
  assert.deepStrictEqual([s.ownState('ios'), s.current('ios'), s.busy()], ['none', null, false]);
});

test('random order of events: a client session is deleted by Disconnect only', async () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    let x = seed;
    const rnd = (n) => { x = (x * 48271) % 2147483647; return x % n; };
    const f = fakeAppium();
    const s = make(f);
    const tickets = [];
    const released = new Set(); // client sessions that a Disconnect was allowed to delete
    const theirs = new Set();
    const trail = [];
    for (let step = 0; step < 60; step += 1) {
      const p = rnd(2) ? 'ios' : 'android';
      const what = rnd(9);
      trail.push(`${what}${p[0]}`);
      if (what === 0 || what === 1) {
        const open = tickets.some((t) => t.p === p);
        const before = posts(f);
        s.ensure(p).catch(() => {});
        if (open) assert.strictEqual(posts(f), before, `seed ${seed}`);
      } else if (what === 2) {
        const t = s.clientStarting();
        t.platform(p);
        tickets.push({ p, t });
        s.removeOwn(p);
      } else if (what === 3 && tickets.length) {
        const [{ p: of, t }] = tickets.splice(rnd(tickets.length), 1);
        theirs.add(f.add(of, 'client'));
        t.done(false);
      } else if (what === 4) s.removeOwn(p);
      else if (what === 5 && !rnd(3)) {
        for (const id of theirs) if (f.sessions.get(id)?.capabilities.platformName === NAMES[p]) released.add(id);
        s.removeAll(p);
      } else if (what === 6) s.sync();
      else {
        await new Promise(setImmediate);
        if (f.queue.length) f.queue.splice(rnd(f.queue.length), 1)[0].run();
      }
      const gone = [...theirs].filter((id) => !f.sessions.has(id) && !released.has(id));
      assert.deepStrictEqual(gone, [], `seed ${seed}: ${trail.join(' ')}`);
    }
    for (const { t } of tickets.splice(0)) t.done(false);
    await f.settle((n) => rnd(n));
    await settleWith(f, s.sync());
    for (const p of ['ios', 'android']) {
      const ours = [...f.sessions.values()].filter((v) => v.id.startsWith('ours') && v.capabilities.platformName === NAMES[p]);
      assert.ok(ours.length <= 1, `seed ${seed}: ${ours.length} sessions of ours`);
      assert.strictEqual(s.ownState(p), ours.length ? 'live' : 'none', `seed ${seed}: ${trail.join(' ')}`);
    }
  }
});

test('a session that is being deleted is not handed out, the one of a client neither; it still counts as in use', async () => {
  const f = fakeAppium();
  const theirs = f.add('ios', 'client');
  const s = make(f);
  await settleWith(f, s.sync());
  const removed = s.removeAll('ios');
  assert.strictEqual(s.current('ios'), null);
  assert.ok(s.inUse('ios'));
  const next = s.ensure('ios');
  // Every answer but that of the delete.
  for (let i = 0; i < 20; i += 1) {
    await new Promise(setImmediate);
    const at = f.queue.findIndex((q) => q.method !== 'DELETE');
    if (at >= 0) f.queue.splice(at, 1)[0].run();
  }
  assert.strictEqual(posts(f), 0, 'waits for the delete');
  const { v } = await settleWith(f, next);
  await removed;
  assert.ok(v && v !== theirs);
});

test('ours that does not answer is replaced before it is handed out; the one of a client is not asked', async () => {
  const f = fakeAppium();
  const s = make(f);
  const first = (await settleWith(f, s.ensure('ios'))).v;
  assert.deepStrictEqual(await settleWith(f, s.ensure('ios')), { v: first }, 'it answers: kept');
  f.dead = [first];
  const { v } = await settleWith(f, s.ensure('ios'));
  assert.ok(v && v !== first);
  assert.deepStrictEqual([...f.sessions.keys()], [v]);
  const theirs = f.add('android', 'client');
  f.dead = [theirs];
  f.calls.length = 0;
  assert.deepStrictEqual(await settleWith(f, s.ensure('android')), { v: theirs });
  assert.ok(f.sessions.has(theirs) && !f.calls.some((c) => c.includes('window/rect') || c.startsWith('DELETE')));
});
