// What the proxy does with a request besides passing it on: refuse it while the user has control,
// or hold a new session until ours is removed.
const { isAction, route } = require('./actions');
const { PLATFORMS } = require('./sessions');

const TAKEN = 'The user took control of the phone. Wait and try again.';

// A target that route() does not understand, while Appium may still read a session in it: one that names
// a session, or one that is not a path and cannot be read as a URL.
function unclear(url) {
  if (/[\\/]session(?![\w.-])/i.test(url)) return true;
  if (url.startsWith('/')) return false;
  try { return !new URL(url); } catch { return true; }
}

function createGate({ sessions, control, watch, wait = 6000 }) {
  const within = (work, limit) => new Promise((resolve) => {
    const timer = setTimeout(resolve, limit);
    work.catch(() => {}).then(() => { clearTimeout(timer); resolve(); });
  });

  function newSession(res, seen) {
    const ticket = sessions.clientStarting();
    res.on('close', () => ticket.done(!res.writableFinished));
    // The platform, null while unknown, or false for another device: that one is none of our business.
    const named = () => {
      const p = seen.platform();
      if (!p) return null;
      if (!sessions.belongs(p, seen.udid())) { ticket.done(false); return false; }
      ticket.platform(p);
      return p;
    };
    // Nothing of ours to remove and nobody in control: the request goes straight on.
    if (!sessions.busy() && !control.any()) return { named };
    return {
      named,
      hold: async () => {
        const p = named();
        if (p === false) return null;
        if (p ? control.held(p) : control.any()) return { refuse: TAKEN };
        const phones = p ? [p] : PLATFORMS;
        // A session of ours that is still being made must be made and deleted first, however long it takes.
        const making = phones.some((one) => sessions.ownState(one) === 'creating');
        await within(Promise.all(phones.map((one) => sessions.removeOwn(one))), making ? sessions.createLimit + wait : wait);
        return null;
      },
    };
  }

  return (req, res) => {
    const r = route(req.url);
    if (!r) return control.any() && unclear(req.url) ? { refuse: TAKEN } : null;
    const seen = watch(req.method, req.url);
    if (req.method === 'POST' && !r.sid) {
      const rule = newSession(res, seen);
      // The platform is known when the whole body has passed.
      req.on('end', () => { try { rule.named(); } catch {} });
      return { seen, hold: rule.hold };
    }
    if (!r.sid) return { seen };
    // A session that we do not know may be of the phone in the user's hands.
    const held = () => {
      const p = sessions.where(r.sid);
      return p === null ? control.any() : p !== 'other' && control.held(p);
    };
    if (!held()) return { seen };
    if (/^\/execute(\/sync|\/async)?$/.test(r.path) && req.method === 'POST') {
      return { seen, hold: (body) => (held() && isAction('POST', r.path, body) ? { refuse: TAKEN } : null) };
    }
    return isAction(req.method, r.path) ? { seen, refuse: TAKEN } : { seen };
  };
}

module.exports = { createGate, TAKEN };
