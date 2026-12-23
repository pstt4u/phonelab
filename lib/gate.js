// What the proxy does with a request besides passing it on: refuse it while the user has control,
// or hold a new session until ours is removed.
const { isAction, route, sessionPlatform } = require('./actions');
const { udidOf } = require('./util');
const { PLATFORMS } = require('./sessions');

const TAKEN = 'The user took control of the phone. Wait and try again.';
const WAS_TAKEN = 'The user took control of the phone while this command was on its way, and has given it back. '
  + 'The command was not sent. Look at the screen again.';
const TOO_LARGE = 'The request for a new session is larger than 1 MB: it was not sent.';
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

// What the held body of a new session asks for; {} if it cannot be read.
function askedFor(body) {
  let data = null;
  try { data = JSON.parse(body.toString('utf8')); } catch {}
  if (!data || typeof data !== 'object') return {};
  const caps = data.capabilities || {};
  const all = [caps.alwaysMatch, ...(Array.isArray(caps.firstMatch) ? caps.firstMatch : []), data.desiredCapabilities];
  return { p: sessionPlatform(data), udid: all.map(udidOf).find(Boolean) || null };
}

// A target that route() does not understand, while Appium may still read a session in it: one that names
// a session, or one that is not a path and cannot be read as a URL.
function unclear(url) {
  if (/[\\/]session(?![\w.-])/i.test(url)) return true;
  if (url.startsWith('/')) return false;
  try { return !new URL(url); } catch { return true; }
}

// What the proxy asks of a request:
// {refuse, code} ends it; {hold(body, complete)} has the body read first and may refuse; still() is asked again in the
// moment of sending, and for every later part of a large body; sending(body) just before it is sent,
// true if it types; answered(status) when Appium has answered.
// typed(method, url, body) says whether the request types.
function createGate({ sessions, control, watch, typed = () => false, wait = 6000 }) {
  const within = (work, limit) => new Promise((resolve) => {
    const timer = setTimeout(resolve, limit);
    work.catch(() => {}).then(() => { clearTimeout(timer); resolve(); });
  });

  // Taken now, when the request arrives. since(phones) says why it must not be sent, or null: the user
  // holds one of them, held it then, or has taken it in between.
  function mark() {
    const then = {};
    for (const p of PLATFORMS) then[p] = { held: control.held(p), turn: control.turn(p) };
    return (phones) => {
      if (phones.some((p) => control.held(p))) return TAKEN;
      return phones.some((p) => then[p].held || then[p].turn !== control.turn(p)) ? WAS_TAKEN : null;
    };
  }

  const verdict = (message) => (message ? { refuse: message } : null);

  function newSession(res) {
    const since = mark();
    const ticket = sessions.clientStarting();
    let sent = false;
    let asked = {};
    // What never reached Appium leaves nothing behind.
    res.on('close', () => ticket.done(sent && !res.writableFinished));
    // The platform, null while unknown, or false for another device: that one is none of our business.
    const named = () => {
      const { p, udid } = asked;
      if (!p) return null;
      if (!sessions.belongs(p, udid)) { ticket.done(false); return false; }
      ticket.platform(p);
      return p;
    };
    // Both phones while the platform is unknown.
    const phones = () => {
      const p = named();
      if (p === false) return [];
      return p ? [p] : PLATFORMS;
    };
    return {
      still: () => since(phones()),
      hold: async (body, complete) => {
        // It cannot be read whole, so it cannot be told whose it is: never streamed.
        if (!complete) return { refuse: TOO_LARGE, code: 413 };
        if (body) asked = askedFor(body);
        const list = phones();
        if (!list.length) return null;
        if (since(list)) return verdict(since(list));
        // A session of ours that is still being made must be made and deleted first, however long it takes.
        const making = list.some((one) => sessions.ownState(one) === 'creating');
        await within(Promise.all(list.map((one) => sessions.removeOwn(one))), making ? sessions.createLimit + wait : wait);
        return null;
      },
      sending: () => { sent = true; return false; },
    };
  }

  return (req, res) => {
    const r = route(req.url);
    if (!r) {
      if (!unclear(req.url)) return null;
      if (control.any()) return { refuse: TAKEN };
      if (READS.has(req.method)) return null;
      const since = mark();
      return { hold: () => null, still: () => since(PLATFORMS) };
    }
    const seen = watch(req.method, req.url);
    if (req.method === 'POST' && !r.sid) {
      const rule = newSession(res);
      return { seen, hold: rule.hold, still: rule.still, sending: rule.sending };
    }
    if (!r.sid) return { seen };
    // A command that worked: the session is alive again.
    const answered = (status) => { if (status < 400) sessions.trust(r.sid); };
    // By the path alone. A script also needs its body to tell.
    if (!isAction(req.method, r.path)) return { seen, answered };
    const since = mark();
    // A session that we do not know may be of the phone in the user's hands.
    const phones = () => {
      const p = sessions.where(r.sid);
      if (p === null) return PLATFORMS;
      return p === 'other' ? [] : [p];
    };
    const script = /^\/execute(\/sync|\/async)?$/.test(r.path) && req.method === 'POST';
    // Known from the start: refused without reading the body.
    if (!script && phones().some((p) => control.held(p))) return { seen, refuse: TAKEN };
    let acts = true;
    const still = () => (acts ? since(phones()) : null);
    return {
      seen,
      answered,
      still,
      // body is null when it is too large to be read whole: then it counts as an action.
      hold: (body) => {
        acts = isAction(req.method, r.path, body);
        return verdict(still());
      },
      sending: (body) => !!body && typed(req.method, req.url, body),
    };
  };
}

module.exports = { createGate, TAKEN, WAS_TAKEN };
