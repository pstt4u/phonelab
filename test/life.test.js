const test = require('node:test');
const assert = require('node:assert');
const { createLives, follow, ending } = require('../lib/life');
const { createSessions, MARK } = require('../lib/sessions');
const { createControl } = require('../lib/control');
const { createInput } = require('../lib/input');
const { createGate } = require('../lib/gate');
const { createWanted, iosState, androidState, iosPresent, androidPresent } = require('../lib/phones');
const { createIphoneCheck } = require('../lib/iphone');
const { createAndroidCheck } = require('../lib/android');

const NAMES = { ios: 'iOS', android: 'Android' };
const P = ['ios', 'android'];
const tick = () => new Promise(setImmediate);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('lives: the same phone is one life, a new one or a start anew is another', () => {
  const log = [];
  const lives = createLives({ start: (l) => log.push(`+${l.id}`), end: (l) => log.push(`-${l.id}`) });
  lives.see('ios', 'A');
  const first = lives.current('ios');
  lives.see('ios', 'A');
  assert.ok(lives.alive(first));
  lives.renew('ios');
  assert.ok(!lives.alive(first) && lives.current('ios').id === 'A' && lives.current('ios').n > first.n);
  lives.see('ios', 'B');
  lives.see('ios', null);
  lives.renew('ios');
  assert.deepStrictEqual(log, ['+A', '-A', '+A', '-A', '+B', '-B']);
  follow(lives, 'ios', { wanted: true, present: true, id: 'A' });
  follow(lives, 'ios', { wanted: true, present: null, id: null });
  assert.strictEqual(lives.current('ios').id, 'A', 'unknown: stays');
  follow(lives, 'ios', { wanted: false, present: true, id: 'A' });
  assert.strictEqual(lives.current('ios'), null);
});

// The server's parts put together as server.js does it, with an Appium that answers when the test says.
function world(random) {
  const w = { plugged: { ios: 'ios-1', android: 'android-1' }, hiccup: {}, linkBusy: false, linkUdid: 'ios-1', appium: new Map(), queue: [], born: new Map(),
    controlBorn: {}, allowed: new Set(), ai: new Set(), problems: [], seen: {}, made: 0, slow: true };
  const count = (name) => { w.seen[name] = (w.seen[name] || 0) + 1; };
  const rnd = (n) => Math.floor(random() * n);
  w.count = count;
  w.rnd = rnd;
  let device = { udid: null, connected: false, checkedAt: null };
  let android = { serial: null, state: null, checkedAt: null };
  const idOf = (p) => (p === 'ios' ? device.udid : android.serial);
  const wanted = createWanted();
  for (const p of P) wanted.want(p);
  const front = {};
  const screen = { end: () => {} };
  let sessions;
  let control;
  const lives = createLives({ end: (life) => ending({ control, screen, sessions, front })(life) });

  // As the server does it: nothing is asked of a phone that is not ready.
  const stateOf = (p) => (p === 'ios'
    ? iosState({ wanted: wanted.is(p), device, wdaBundleId: 'x', link: w.linkUdid ? { state: 'ready', reason: w.linkBusy ? 'busy' : null, udid: w.linkUdid } : { state: 'off', reason: null, udid: null } })
    : androidState({ wanted: wanted.is(p), android }));
  const stale = () => !!device.udid && w.linkUdid !== device.udid;

  const add = (p, udid, more = {}) => {
    const id = `s${++w.made}`;
    w.appium.set(id, { id, p, created: w.made, capabilities: { platformName: NAMES[p], udid, ...more } });
    return id;
  };
  w.add = add;

  const request = (method, url, body) => new Promise((resolve) => {
    const [, , sid, what] = url.split('/');
    const life = {};
    // Input: looked at when it is sent.
    if (what && method === 'POST') {
      const s = w.appium.get(sid);
      if (s) {
        count('input sent');
        const now = lives.current(s.p);
        if (!now || now.id !== s.capabilities.udid) w.problems.push(`input to ${s.capabilities.udid} while the phone is ${now && now.id}`);
        if (!control.held(s.p)) w.problems.push('input without control');
        if (s.p === 'ios' && stale()) w.problems.push('input through the link of another phone');
      }
    }
    if (method === 'POST' && url === '/session') for (const p of P) life[p] = lives.current(p);
    w.queue.push({ post: method === 'POST' && url === '/session', run() {
      if (url === '/appium/sessions') return resolve({ code: 200, value: [...w.appium.values()] });
      if (method === 'DELETE') {
        if (w.slow && !rnd(10)) { count('delete failed'); return resolve(null); }
        const s = w.appium.get(sid);
        if (s && w.ai.has(sid) && !w.allowed.has(sid)) w.problems.push(`the AI session ${sid} was deleted without Disconnect`);
        if (s && w.ai.has(sid)) count('AI session deleted by Disconnect');
        w.appium.delete(sid);
        return resolve({ code: s ? 200 : 404, value: null });
      }
      if (url === '/session') {
        const asked = body.capabilities.alwaysMatch;
        const p = asked.platformName === 'iOS' ? 'ios' : 'android';
        const id = add(p, asked.udid, { [MARK]: asked[`appium:${MARK}`] });
        w.born.set(id, life[p]);
        // Too late: Appium made it, we have given up.
        if (w.slow && !rnd(6)) { count('creation answered too late'); return resolve(null); }
        return resolve({ code: 200, value: { sessionId: id, capabilities: w.appium.get(id).capabilities } });
      }
      if (!w.appium.has(sid)) return resolve({ code: 404, value: null });
      return resolve({ code: 200, value: { width: 400, height: 800 } });
    } });
  });

  sessions = createSessions({ request, lives, deviceId: idOf, removeWait: 3, abortGrace: 5, now: () => w.made,
    capabilities: (p) => ({ platformName: NAMES[p], udid: idOf(p) }),
    onSync: () => { for (const p of P) if (control.held(p) && !sessions.current(p)) control.release(p); } });
  control = createControl({
    ensure: (p) => (stateOf(p).state !== 'ready' ? Promise.reject(new Error('the phone is not ready')) : sessions.ensure(p)).then((id) => {
      count('session ensured');
      if (w.born.has(id) && !lives.alive(w.born.get(id))) w.problems.push(`ensure gave ${id} of an ended life`);
      return id;
    }),
    emit: (p, on) => { if (on) { count('control held'); w.controlBorn[p] = lives.current(p); } },
  });
  const input = createInput({ control, sessions, request, lives });

  function syncPhones() {
    const seen = { ios: iosPresent(device), android: androidPresent(android) };
    for (const p of P) {
      wanted.present(p, seen[p]);
      follow(lives, p, { wanted: wanted.is(p), present: seen[p], id: idOf(p) });
      if (stateOf(p).state !== 'ready') control.release(p);
    }
  }
  // The next tick of the link: now it leads to the phone that is there.
  w.linkTick = () => { if (stale()) count('link of the old phone'); w.linkUdid = device.udid; syncPhones(); };
  w.stale = stale;
  const phone = (udid) => ({ connectionProperties: { pairingState: 'paired', transportType: 'wired' }, deviceProperties: { name: udid },
    hardwareProperties: { platform: 'iOS', reality: 'physical', udid } });
  const check = {
    ios: createIphoneCheck({ list: (done) => { const bad = w.hiccup.ios; w.hiccup.ios = false; done(bad ? null : [w.plugged.ios].filter(Boolean).map(phone)); },
      apply: (d) => { device = d; syncPhones(); } }),
    android: createAndroidCheck({ list: (done) => {
      const bad = w.hiccup.android;
      w.hiccup.android = false;
      done(bad ? new Error('adb') : null, `List\n${w.plugged.android ? `${w.plugged.android} device` : ''}`);
    }, apply: (a) => { android = a; syncPhones(); } }),
  };
  check.ios();
  check.android();

  const gate = createGate({ sessions, control, wait: 3, watch: (method, url) => ({ platform: () => url.p, udid: () => url.udid }) });
  Object.assign(w, { lives, sessions, control, input, check, wanted, syncPhones, idOf });
  // A client asks for a session through the gate; returns what is left to do when Appium answers it.
  w.aiStart = (p) => {
    const udid = idOf(p);
    const res = { on: (event, done) => { res.close = done; }, writableFinished: true };
    const url = Object.assign(new String('/session'), { p, udid, split: () => ['/session'] });
    const rule = gate({ method: 'POST', url: '/session', on: () => {} }, res);
    return { p, udid, rule, res, url };
  };
  return w;
}

test('random events: control, sessions and input never outlive the life they belong to', async () => {
  const total = {};
  for (let seed = 1; seed <= 400; seed += 1) {
    const random = mulberry32(seed);
    const w = world(random);
    const { rnd, count } = w;
    const other = (p, id) => (id === `${p}-1` ? `${p}-2` : `${p}-1`);
    const last = { ios: 'ios-1', android: 'android-1' };
    const trail = [];
    const lifeEvent = () => { if (w.queue.some((q) => q.post)) count('slow creation across a life event'); };
    for (let step = 0; step < 90; step += 1) {
      const p = rnd(2) ? 'ios' : 'android';
      const events = {
        hiccup: () => { const before = w.lives.current(p); if (!before) return; w.hiccup[p] = true; w.check[p](); w.check[p](); count('hiccup');
          assert.strictEqual(w.lives.current(p), before, `seed ${seed}: a hiccup ended a life: ${trail.join(' ')}`); },
        unplug: () => { if (!w.plugged[p]) return; lifeEvent(); w.plugged[p] = null; for (let i = 0; i < 3; i += 1) w.check[p](); count('unplug'); },
        plugSame: () => { if (w.plugged[p]) return; w.plugged[p] = last[p]; w.check[p](); count('plug same'); },
        plugOther: () => { if (w.plugged[p]) return; w.plugged[p] = last[p] = other(p, last[p]); w.check[p](); count('plug other'); },
        swap: () => { if (!w.plugged[p]) return; lifeEvent(); w.plugged[p] = last[p] = other(p, last[p]); w.check[p](); count('swap without a gap'); },
        renew: () => { if (!w.lives.current('ios')) return; lifeEvent(); w.lives.renew('ios'); count('WDA restart'); },
        linkTick: () => w.linkTick(),
        busy: () => { const before = w.lives.current('ios'); w.linkBusy = !w.linkBusy; w.syncPhones(); count('busy');
          assert.strictEqual(w.lives.current('ios'), before); },
        take: () => { w.control.take(p, 'a').catch(() => {}); count('take control'); },
        give: () => { w.control.giveBack(p, 'a'); count('give control'); },
        aiStart: () => { if (!w.plugged[p] || w.pendingAi) return; w.pendingAi = w.aiStart(p); count('AI session start'); },
        aiEnd: () => { const mine = [...w.ai].filter((id) => w.appium.has(id)); if (!mine.length) return; w.appium.delete(mine[rnd(mine.length)]); count('AI session end'); },
        disconnect: () => { if (rnd(3)) return; lifeEvent(); w.wanted.release(p);
          for (const s of w.appium.values()) if (w.ai.has(s.id) && s.p === p) w.allowed.add(s.id);
          w.sessions.removeAll(p).catch(() => {}); w.syncPhones(); count('Disconnect'); },
        connect: () => { w.wanted.want(p); w.syncPhones(); },
        sync: () => { w.sessions.sync(); },
        input: () => { w.input(p, 'a', rnd(2) ? { type: 'tap', x: 0.5, y: 0.5 } : { type: 'text', text: 'ab' }); },
      };
      const names = Object.keys(events);
      // Mostly Appium answers, so that things get far.
      const what = rnd(names.length * 2 + 6);
      const name = what < names.length ? names[what] : what < names.length + 5 ? ['take', 'input', 'sync', 'connect', 'input'][what - names.length] : 'answer';
      trail.push(`${name}:${p[0]}`);
      if (name === 'answer') {
        if (w.queue.length) w.queue.splice(rnd(w.queue.length), 1)[0].run();
        if (w.pendingAi && !rnd(3)) {
          const { p: of, udid, rule, res } = w.pendingAi;
          w.pendingAi = null;
          if (rule.hold) await Promise.race([rule.hold(), sleep(8)]);
          const id = w.add(of, udid);
          w.ai.add(id);
          w.sessions.learn(id, of, udid);
          res.close();
        }
      } else events[name]();
      if (!rnd(25)) await sleep(5);
      await tick();
      for (const q of ['ios', 'android']) {
        if (w.control.held(q)) assert.ok(w.lives.current(q) && w.controlBorn[q] === w.lives.current(q), `seed ${seed}: control on an ended life: ${trail.join(' ')}`);
      }
      assert.ok(!(w.control.held('ios') && w.stale()), `seed ${seed}: control over the link of another phone: ${trail.join(' ')}`);
      assert.deepStrictEqual(w.problems, [], `seed ${seed}: ${trail.join(' ')}`);
    }
    // All is answered and listed: of ours only what belongs to the lives of now is left, one per phone at most.
    w.slow = false;
    if (w.pendingAi) { w.pendingAi.res.close(); w.pendingAi = null; }
    for (let round = 0; round < 8; round += 1) {
      for (let i = 0; i < 200 && w.queue.length; i += 1) { w.queue.shift().run(); await tick(); }
      await sleep(4);
      w.sessions.sync();
      await tick();
    }
    const ours = [...w.appium.values()].filter((s) => s.capabilities[MARK]);
    for (const s of ours) assert.ok(w.lives.alive(w.born.get(s.id)), `seed ${seed}: a session of an ended life is left: ${trail.join(' ')}`);
    for (const p of ['ios', 'android']) assert.ok(ours.filter((s) => s.p === p).length <= 1, `seed ${seed}: two of ours: ${trail.join(' ')}`);
    assert.deepStrictEqual(w.problems, [], `seed ${seed}`);
    for (const [name, n] of Object.entries(w.seen)) total[name] = (total[name] || 0) + n;
  }
  for (const name of ['hiccup', 'unplug', 'plug same', 'plug other', 'swap without a gap', 'WDA restart', 'busy', 'take control', 'give control',
    'AI session start', 'AI session end', 'Disconnect', 'slow creation across a life event', 'creation answered too late', 'delete failed',
    'session ensured', 'control held', 'input sent', 'link of the old phone', 'AI session deleted by Disconnect']) assert.ok(total[name] > 20, `${name}: ${total[name] || 0}`);
});
