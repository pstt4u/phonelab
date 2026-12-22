// The Appium sessions, and those that are ours. A session of somebody else is never replaced.
const { platformOfName, udidOf, number } = require('./util');

const PLATFORMS = ['ios', 'android'];
const MARK = 'realtap'; // the capability that our sessions carry

// request(method, path, body, {timeout}) talks to Appium itself. capabilities(p) describes the phone,
// lives are the connections of the phones, deviceId(p) is the phone that is picked now.
function createSessions({ request, capabilities, lives, deviceId = (p) => (lives.current(p) || {}).id, onSync = () => {},
  createLimit = 180000, listLimit = 4000, deleteLimit = 20000, abortGrace = 30000, removeWait = 5000, readLimit = 15000, now = Date.now }) {
  const known = new Map(); // id -> {id, p, created, seq, udid, client}
  const mine = new Map(); // id -> {life, pending, abandoned}: our sessions
  const marks = new Map(); // the value of MARK -> the same record
  const boot = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const deleting = new Map(); // id -> {work, since}: the delete on its way
  const starting = new Set(); // POST /session of clients that are not answered yet
  const own = { ios: { state: 'none' }, android: { state: 'none' } };
  let made = 0;
  let seq = 0;
  let epoch = 0; // changes when Appium is gone
  let syncing = null;

  // A session that names no device may be of this phone.
  const belongs = (p, udid) => !udid || udid.toLowerCase() === String(deviceId(p) || '').toLowerCase();
  // Ours is good for as long as the life it was made in.
  const fit = (record) => !record.abandoned && lives.alive(record.life);
  const ofPlatform = (p) => [...known.values()].filter((s) => s.p === p);
  // Those of the phone that is here now.
  const ofPhone = (p) => ofPlatform(p).filter((s) => (mine.has(s.id) ? fit(mine.get(s.id)) : belongs(p, s.udid)));

  // A session that a client made.
  function learn(id, p, udid = null, created = now()) {
    if (typeof id !== 'string' || !id || !PLATFORMS.includes(p)) return;
    mine.delete(id);
    known.set(id, { id, p, udid, created, seq: ++seq, client: true });
  }

  function remove(id) {
    if (deleting.has(id)) return deleting.get(id).work;
    const work = request('DELETE', `/session/${encodeURIComponent(id)}`, null, { timeout: deleteLimit })
      .then((res) => { if (res && (res.code < 400 || res.code === 404)) known.delete(id); })
      .catch(() => {})
      .finally(() => deleting.delete(id));
    deleting.set(id, { work, since: Date.now() });
    return work;
  }

  // The list of Appium, or null if the call failed: then nothing is forgotten.
  async function list() {
    const started = ++seq;
    const at = epoch;
    const res = await request('GET', '/appium/sessions', null, { timeout: listLimit });
    if (at !== epoch || !res || res.code !== 200 || !Array.isArray(res.value)) return null;
    const ids = new Set();
    for (const s of res.value) {
      const caps = (s && s.capabilities) || {};
      const p = platformOfName(caps.platformName);
      if (!p || typeof s.id !== 'string') continue;
      ids.add(s.id);
      if (!known.has(s.id)) known.set(s.id, { id: s.id, p, udid: udidOf(caps), created: number(s.created) || now(), seq: started });
      const entry = known.get(s.id);
      entry.udid = entry.udid || udidOf(caps);
      // Ours, also when the answer to its creation came too late or never.
      const mark = caps[MARK] || caps[`appium:${MARK}`];
      if (typeof mark === 'string' && !entry.client && !mine.has(s.id)) mine.set(s.id, marks.get(mark) || { life: null });
    }
    // A session learned after this list was asked for may be missing from it.
    for (const [id, s] of known) if (!ids.has(id) && s.seq <= started) known.delete(id);
    for (const id of known.keys()) {
      const record = mine.get(id);
      if (record && !record.pending && !fit(record)) remove(id);
    }
    for (const p of PLATFORMS) {
      if (own[p].state === 'live' && !known.has(own[p].id)) own[p] = { state: 'none' };
      // A delete that failed: it is still there, and still ours.
      if (own[p].state === 'none') {
        const left = ofPlatform(p).find((s) => mine.has(s.id) && !mine.get(s.id).pending && !deleting.has(s.id) && fit(mine.get(s.id)));
        if (left) own[p] = { state: 'live', id: left.id };
      }
    }
    onSync();
    return res.value;
  }

  function sync() {
    syncing = syncing || list().catch(() => null).finally(() => { syncing = null; });
    return syncing;
  }

  // A session of a client comes before ours, the newest first.
  function current(p) {
    // Not one that is being deleted: it must not be handed out again.
    const all = ofPhone(p).filter((s) => !deleting.has(s.id))
      .sort((a, b) => b.created - a.created || b.seq - a.seq);
    const found = all.find((s) => !mine.has(s.id)) || all[0];
    return found ? { id: found.id, owner: mine.has(found.id) ? 'realtap' : 'client' } : null;
  }

  // A client is making a session: until it is answered we make none for that phone.
  function clientStarting() {
    const ticket = { p: null };
    starting.add(ticket);
    return {
      platform: (p) => { ticket.p = p; },
      // Aborted: Appium still goes on creating it for a while.
      done: (aborted) => {
        if (!aborted) return starting.delete(ticket);
        setTimeout(() => starting.delete(ticket), abortGrace).unref();
      },
    };
  }

  const blocked = (p) => [...starting].some((t) => t.p === null || t.p === p);

  // Ends everything of ours for this phone, and what is being made.
  function removeOwn(p) {
    const o = own[p];
    if (o.state === 'creating') o.cancelled = true;
    const ids = ofPlatform(p).filter((s) => mine.has(s.id) && !mine.get(s.id).pending).map((s) => s.id);
    const work = Promise.all([...ids.map(remove), o.promise && o.promise.catch(() => {})]).then(() => {});
    if (o.state !== 'live') return work;
    const next = { state: 'removing' };
    own[p] = next;
    next.promise = work.then(() => { if (own[p] === next) own[p] = { state: 'none' }; });
    return next.promise;
  }

  const no = (message) => Promise.reject(new Error(message));

  // An earlier session of ours is still on its way out: waited for, but not for ever.
  async function after(p, life, o) {
    let timer;
    await Promise.race([o.promise.catch(() => {}), new Promise((resolve) => { timer = setTimeout(resolve, removeWait); })]);
    clearTimeout(timer);
    if (!lives.alive(life)) throw new Error('the phone was reconnected, try again');
    if (own[p] === o) {
      // Two creations for one phone would end each other.
      if (o.state === 'creating' && o.life.id === life.id) throw new Error('the previous session is still being closed, try again in a moment');
      own[p] = { state: 'none' };
    }
    return ensure(p);
  }

  // A session of this phone that is on its way out still holds it: waited for, until removeWait has
  // passed since its delete was sent.
  async function gone(p) {
    const going = ofPlatform(p).filter((s) => deleting.has(s.id) && (mine.has(s.id) || belongs(p, s.udid))).map((s) => deleting.get(s.id));
    const left = Math.max(0, ...going.map((d) => d.since + removeWait - Date.now()));
    if (!left) return;
    let timer;
    await Promise.race([Promise.all(going.map((d) => d.work)), new Promise((resolve) => { timer = setTimeout(resolve, left); })]);
    clearTimeout(timer);
  }

  // Ours may not work any more, after the cable was out for a moment: one read tells. A dead one is
  // removed. The session of a client is not asked and never removed.
  async function dropDead(p) {
    for (let found = current(p); found && mine.has(found.id); found = current(p)) {
      const res = await request('GET', `/session/${encodeURIComponent(found.id)}/window/rect`, null, { timeout: readLimit });
      if (res && res.code < 400) return;
      const record = mine.get(found.id);
      if (!record) return; // Appium is gone
      record.abandoned = true;
      remove(found.id);
    }
  }

  // The id of a session for this phone: the one that exists, or a new one of ours.
  function ensure(p) {
    const life = lives.current(p);
    if (!life) return no('the phone is not connected');
    const o = own[p];
    if (o.state === 'creating' && o.life === life && !o.cancelled) return o.promise;
    if (o.state === 'creating' || o.state === 'removing') return after(p, life, o);
    if (blocked(p)) return no('another client is starting a session');
    const next = { state: 'creating', life, cancelled: false };
    own[p] = next;
    const over = () => next.cancelled || own[p] !== next || !lives.alive(life);
    next.promise = (async () => {
      if (!await list()) throw new Error('Appium does not give the list of sessions');
      await dropDead(p);
      await gone(p);
      if (over() || blocked(p)) throw new Error('cancelled');
      const found = current(p);
      if (found) {
        own[p] = mine.has(found.id) ? { state: 'live', id: found.id } : { state: 'none' };
        return found.id;
      }
      const at = epoch;
      const mark = `${boot}-${++made}`;
      const record = { life, pending: true, abandoned: false };
      marks.set(mark, record);
      const asked = { ...capabilities(p), [`appium:${MARK}`]: mark };
      const res = await request('POST', '/session', { capabilities: { alwaysMatch: asked, firstMatch: [{}] } }, { timeout: createLimit });
      record.pending = false;
      const id = res && res.code < 400 && res.value && res.value.sessionId;
      if (!id) {
        record.abandoned = true;
        throw new Error((res && res.value && res.value.message) || 'the session did not start');
      }
      if (at !== epoch) throw new Error('Appium stopped');
      mine.set(id, record);
      known.set(id, { id, p, udid: udidOf(res.value.capabilities) || udidOf(asked), created: now(), seq: ++seq });
      if (over()) {
        record.abandoned = true;
        await remove(id);
        throw new Error('cancelled');
      }
      next.state = 'live';
      next.id = id;
      return id;
    })().finally(() => { if (own[p] === next && next.state === 'creating') own[p] = { state: 'none' }; });
    return next.promise;
  }

  // Disconnect: every session of this phone, ours and the AI's.
  async function removeAll(p) {
    const asked = now();
    const theirs = () => ofPlatform(p).filter((s) => !mine.has(s.id) && belongs(p, s.udid)).map((s) => s.id);
    // Those we know of go at once, so that none of them is handed out meanwhile.
    const before = theirs();
    const work = [removeOwn(p), ...before.map(remove)];
    const fresh = await list() || [];
    // Also those we have not heard of yet, but not one made after the button was pressed.
    const early = new Set(fresh.filter((s) => s && number(s.created) <= asked).map((s) => s.id));
    const more = theirs().filter((id) => early.has(id) && !before.includes(id));
    await Promise.all([...work, ...more.map(remove)]);
  }

  // Appium is gone, and its sessions with it.
  function reset() {
    epoch += 1;
    known.clear();
    mine.clear();
    deleting.clear();
    for (const p of PLATFORMS) {
      own[p].cancelled = true;
      own[p] = { state: 'none' };
    }
  }

  // The platform of a session; 'other' if it is on another device, null if we do not know it.
  function where(id) {
    const s = known.get(id);
    if (!s) return null;
    return mine.has(id) || belongs(s.p, s.udid) ? s.p : 'other';
  }

  return {
    sync, list, current, ensure, removeOwn, removeAll, reset, learn, clientStarting, belongs, where,
    platformOf: (id) => (PLATFORMS.includes(where(id)) ? where(id) : null),
    createLimit,
    // Is there any session of this phone, or one on its way?
    inUse: (p) => ofPlatform(p).some((s) => deleting.has(s.id)) || !!current(p) || own[p].state !== 'none' || blocked(p),
    // Is there anything of ours, or on its way?
    busy: () => PLATFORMS.some((p) => own[p].state !== 'none') || [...known.keys()].some((id) => mine.has(id)),
    ownState: (p) => own[p].state,
  };
}

module.exports = { createSessions, PLATFORMS, MARK };
