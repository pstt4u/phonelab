// Who controls a phone by hand: nobody, or one page. The last button wins.
const PLATFORMS = ['ios', 'android'];

// ensure(p) resolves when there is a session to send the input to.
function createControl({ ensure, emit, now = Date.now, silent = 75000, closed = 8000 }) {
  const state = { ios: { name: 'off' }, android: { name: 'off' } };
  const seenAt = new Map(); // page -> the last time it asked for something
  const open = new Map(); // page -> open event streams
  const leaving = new Map(); // page -> the grace period after its last stream

  function release(p) {
    const was = state[p];
    state[p] = { name: 'off' };
    if (was.name === 'on') emit(p, false);
  }

  function seen(page) {
    if (page) seenAt.set(page, now());
  }

  function take(p, page) {
    seen(page);
    const s = state[p];
    if (s.name !== 'off') {
      s.page = page;
      return s.promise;
    }
    const next = { name: 'taking', page };
    state[p] = next;
    next.promise = Promise.resolve().then(() => ensure(p)).then(() => {
      if (state[p] !== next) return;
      next.name = 'on';
      emit(p, true);
    }, (err) => {
      if (state[p] !== next) return;
      state[p] = { name: 'off' };
      throw err;
    });
    return next.promise;
  }

  function leave(page) {
    for (const p of PLATFORMS) if (state[p].page === page) release(p);
  }

  // The page keeps an event stream open: when the last one is gone and none comes back soon, the page is closed.
  function attach(page) {
    seen(page);
    clearTimeout(leaving.get(page));
    leaving.delete(page);
    open.set(page, (open.get(page) || 0) + 1);
    return () => {
      open.set(page, open.get(page) - 1);
      if (open.get(page)) return;
      open.delete(page);
      const timer = setTimeout(() => { leaving.delete(page); leave(page); }, closed);
      timer.unref();
      leaving.set(page, timer);
    };
  }

  // The Give back button: only the page that holds the control gives it back.
  function giveBack(p, page) {
    if (!page || state[p].page !== page) return false;
    release(p);
    return true;
  }

  // Called now and then: a page that asks for nothing any more is closed.
  function check() {
    for (const p of PLATFORMS) {
      const { page } = state[p];
      // With an open event stream the page is there, even if its timers are slowed down.
      if (page !== undefined && !open.get(page) && !leaving.has(page) && now() - seenAt.get(page) > silent) release(p);
    }
    for (const [page, at] of seenAt) if (now() - at > silent && !open.get(page)) seenAt.delete(page);
  }

  return {
    take, release, giveBack, seen, attach, check,
    releaseAll: () => PLATFORMS.forEach(release),
    held: (p) => state[p].name === 'on',
    any: () => PLATFORMS.some((p) => state[p].name === 'on'),
    owns: (p, page) => state[p].name === 'on' && state[p].page === page,
    view: (p, page) => (state[p].name === 'on' ? (state[p].page === page ? 'me' : 'other') : null),
  };
}

module.exports = { createControl };
