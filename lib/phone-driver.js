// Acts on one phone, through one session: reads the screen, sends gestures and keys, waits until the screen
// is still, says which app is in front. Every effect comes in from outside.
const tree = require('./ui-tree');
const { pointer, twice, commands } = require('./input');

const SETTLE_LIMIT = 4000;
const SETTLE_PAUSE = 150;
// A question for the invisible that failed sooner than this is asked again: after a slow one the call has no
// time to spare.
const QUICK = 1000;
// While an app opens, Android gives for almost half a second one and the same tree from the middle of the
// animation, with everything beside its place. A window that does not fill the screen counts as arrived only
// when it has stayed in one place for longer than that.
const REST = 800;
// How long a keyboard may stay below the screen before it counts as closed: the search of an iPhone puts it
// there for about two seconds after each change of the text.
const KEYBOARD_LIMIT = 3000;
// How deep an iPhone tells its tree. It cuts at 50 by default, and a screen of React Native lies deeper; at
// 100 a read during a change of screens failed. theirs: what a session of a client is taken to have.
const DEPTH = { ours: 62, theirs: 50 };
// What a phone answers while its screen is on its way: the read is made again.
const PASSING = ['stale element reference', 'no such element'];
// The body of a request and of its answer are kept out of Appium's log: they hold what is on the screen.
const SENSITIVE = { 'X-Appium-Is-Sensitive': 'true' };
// An element that a query finds is told with what it is, its name and its place.
// "name" of an answer is what an element is, its type; what it is called is the attribute of that name.
const NAME = 'attribute/name';
const SETTINGS = {
  ios: { animationCoolOffTimeout: 0, snapshotMaxDepth: DEPTH.ours, shouldUseCompactResponses: false, elementResponseAttributes: `type,label,${NAME},rect` },
  android: { waitForIdleTimeout: 0 },
};
// What of a screen cannot be seen: the types that a list shows, never a key. "visible" costs the most, so it
// is asked last, of as few as can be.
const types = (names) => `{${names.map((name) => `'XCUIElementType${name}'`).join(', ')}}`;
// Of a wrapper without a label nothing is asked: a phone calls many of them invisible though what is in them is
// seen. So one that has only an identifier counts as seen. The app itself is always in the answer: the driver tells a
// question that failed as an empty one.
const UNSEEN = `type == 'XCUIElementTypeApplication' OR ((label != nil OR type IN ${types(['TextField', 'SecureTextField', 'SearchField', 'TextView', 'Button', 'Switch',
  'Slider', 'PickerWheel', 'CheckBox', 'RadioButton', 'Toggle', 'Link', 'ActivityIndicator', 'ProgressIndicator'])}) AND type IN ${types([
  'Button', 'StaticText', 'Cell', 'Switch', 'TextField', 'SecureTextField', 'SearchField', 'TextView', 'Link', 'Alert', 'Sheet', 'Image', 'Other',
  'Slider', 'PickerWheel', 'SegmentedControl', 'CheckBox', 'RadioButton', 'Toggle', 'ScrollView', 'CollectionView', 'Table', 'WebView',
  'TabBar', 'Toolbar', 'NavigationBar', 'ActivityIndicator', 'ProgressIndicator'])} AND visible == 0)`;
const NO_CLOSE = 'no button closes this keyboard: tap an empty place, swipe the list, or press enter if that is wanted.';
const LAUNCHERS = /^(com\.apple\.springboard|com\.sec\.android\.app\.launcher|com\.google\.android\.apps\.nexuslauncher|com\.android\.launcher3?|com\.miui\.home)$/;
const SYSTEM_DIALOGS = /permissioncontroller|packageinstaller|^android$|^com\.android\.systemui$|^com\.google\.android\.gms$/;
// What can lie over an app of Android without being the app in front, like the notification shade.
const SYSTEM_WINDOWS = /permissioncontroller|^android$|^com\.android\.systemui$/;

const KNOWN = 60000; // so long the answer about the invisible may be used again

class PhoneError extends Error {}
const UNSURE = 'the phone did not answer: it may have been done. Look at the screen before you repeat it.';

// Asks Appium to end showing all windows. The session stays in stuck until it has done so.
async function restoreWindows(request, id, stuck) {
  const res = await request('POST', `/session/${encodeURIComponent(id)}/appium/settings`, { settings: { enableMultiWindows: false } }, { timeout: 5000, headers: SENSITIVE });
  // A session that is gone shows nothing any more.
  if (res && (res.code < 400 || (res.value && res.value.error === 'invalid session id'))) stuck.delete(id);
  else stuck.add(id);
}

// request is Appium: (method, path, body, {timeout, headers}) gives {code, value} or null.
// check(acting) throws if this call may not go on: it is asked before every command.
// rest: {place} where a window that does not fill the screen came to rest, kept while it stays there; {screen} the
// last settled screen of an iPhone with what of it cannot be seen, see iosTree.
// lock(work) runs one read of the connection at a time; stuck holds the sessions that still show all windows.
// taken(): the user took the control during this call: then no failed read is made again.
function createDriver({ p, session, request, check, lock = (work) => work(), stuck = new Set(), rest = { place: null, screen: null }, taken = () => false, left = () => 30000, now = Date.now, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const base = `/session/${encodeURIComponent(session.id)}`;
  let size = null;

  async function send(method, path, body, { acting = false, limit = 30000 } = {}) {
    check(acting);
    const res = await request(method, `${base}${path}`, body, { timeout: Math.max(1, Math.min(limit, left())), headers: SENSITIVE });
    if (!res) throw new PhoneError(acting ? UNSURE : 'the phone did not answer in time');
    if (res.code >= 400) {
      const error = (res.value && res.value.error) || `error ${res.code}`;
      // ended: nothing more will be answered on it.
      if (error === 'invalid session id') throw Object.assign(new PhoneError('the session of the phone ended, call again'), { ended: true });
      // What the phone says is data of others: it is kept apart, and whoever answers cleans it.
      const message = String((res.value && res.value.message) || '').split('\n')[0];
      throw Object.assign(new PhoneError('the phone did not take the command'), { error, detail: message ? `${error}: ${message}` : error });
    }
    return res.value;
  }

  const settleEnd = () => now() + Math.min(SETTLE_LIMIT, Math.max(0, left() - 3000));

  // A failure of the phone may be passed over. The end of the call may not.
  const passOver = (err) => { if (!(err instanceof PhoneError) || err.stop) throw err; };

  const script = (name, args = {}, options) => send('POST', '/execute/sync', { script: `mobile: ${name}`, args: [args] }, options);
  const settings = (values) => send('POST', '/appium/settings', { settings: values });

  // Faster reads and gestures. Only on a session of ours: a client chose its own.
  async function tune() {
    if (session.owner !== 'phonelab') return false;
    await settings(SETTINGS[p]);
    return true;
  }

  async function windowSize() {
    if (size) return size;
    const rect = await send('GET', '/window/rect');
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) throw new PhoneError('the phone does not tell its screen size');
    size = { width: rect.width, height: rect.height };
    return size;
  }

  // The next read expects one window. When nobody waits for this call any more, nothing is sent: the session
  // is noted, and the next read or the server puts it right.
  async function oneWindow() {
    try {
      check(false);
    } catch (err) {
      stuck.add(session.id);
      throw err;
    }
    await restoreWindows(request, session.id, stuck);
  }

  // The keyboard of Android is in the tree only with all windows, which only our session may ask for.
  // null: closed, {top}: open there, true: open somewhere, 'unknown': counts as open.
  async function androidKeyboard(screen) {
    let shown;
    try { shown = await script('isKeyboardShown'); } catch (err) { passOver(err); }
    if (shown === false) return null;
    if (shown !== true) return 'unknown';
    if (session.owner !== 'phonelab') return true;
    let xml;
    // Before it is asked for: else there is nothing to take back.
    check(false);
    try {
      await settings({ enableMultiWindows: true });
      xml = await send('GET', '/source');
    } catch (err) {
      passOver(err);
    } finally {
      await oneWindow();
    }
    const top = typeof xml === 'string' ? tree.keyboardTop('android', xml, screen) : null;
    return top === null ? true : { top };
  }

  const cheapSource = () => script('source', { format: 'xml', excludedAttributes: 'visible' });

  const isApp = (e) => e.type === 'XCUIElementTypeApplication';
  async function unseen() {
    const found = await send('POST', '/elements', { using: '-ios predicate string', value: UNSEEN });
    if (!Array.isArray(found) || found.some((e) => !e || !e.type || !e.rect) || !found.some(isApp)) throw new PhoneError('the phone did not tell what cannot be seen');
    // Without a name it says null. On a session of old settings it says nothing.
    return found.filter((e) => !isApp(e)).map(({ type, label, rect, [NAME]: name }) => ({ type, label, rect, ...(name !== undefined && { name: name || '' }) }));
  }

  // The tree of an iPhone without what cannot be seen. The full tree of the phone takes seconds, so on our
  // own session it is the cheap one and a question for the invisible. had: a cheap tree that was just read.
  // The question takes longer than all else before a tap. So its answer for a screen that stood still (keep) is
  // used once more, by the action that comes next (recall), if the tree is the very same: not twice, so that a
  // wrong one heals, and not after a command or a while.
  async function iosTree(full, had, { keep, recall }) {
    if (!full) return { xml: await cheapSource() };
    const known = rest.screen;
    rest.screen = null;
    // The full tree takes seconds: the two cheap ones are asked once more before it, both anew.
    for (let again = false; session.owner === 'phonelab'; again = true) {
      const asked = now();
      try {
        const xml = (!again && had) || await cheapSource();
        if (recall && known && known.session === session.id && known.xml === xml && now() - known.at < KNOWN) return { xml, invisible: known.invisible };
        const invisible = await unseen();
        if (keep && !again && !taken()) rest.screen = { session: session.id, xml, invisible, at: now() };
        return { xml, invisible };
      } catch (err) {
        passOver(err);
        if (again || taken() || now() - asked >= QUICK) break;
        await wait(SETTLE_PAUSE);
      }
    }
    return { xml: await send('GET', '/source') };
  }

  // The elements on the screen. full: on an iPhone also what is invisible is told apart, which is slower.
  // from: the result of a cheap read just made. On Android the reads of a connection take turns: none sees
  // the windows that another one asked for.
  async function attempt({ full = true, from, recall = false } = {}) {
    const get = async () => {
      if (stuck.has(session.id)) {
        await oneWindow();
        if (stuck.has(session.id)) throw new PhoneError('the phone did not end showing all windows, call again');
      }
      const { xml, invisible } = p === 'ios' ? await iosTree(full, from && from.xml, { keep: !!(from && from.still), recall }) : { xml: await send('GET', '/source') };
      if (typeof xml !== 'string') throw new PhoneError('the phone gave no screen');
      size = tree.sizeOf(p, xml) || await windowSize();
      const cover = p === 'android' ? await androidKeyboard(size) : null;
      const elements = tree.parse(p, xml, size, { keyboard: cover, invisible });
      elements.cover = cover;
      if (p === 'ios' && !full) elements.xml = xml;
      // The same screen as a cheap read gives it, to compare with one.
      elements.cheap = () => (p === 'ios' && full ? tree.parse(p, xml, size, { blind: true }) : elements);
      return elements;
    };
    return p === 'android' ? lock(get) : get();
  }

  // attempt, made again until "until" while the screen is on its way.
  async function once({ until = settleEnd(), ...how } = {}) {
    for (;;) {
      try {
        return await attempt(how);
      } catch (err) {
        if (!PASSING.includes(err.error) || now() >= until || taken()) throw err;
        await wait(SETTLE_PAUSE);
      }
    }
  }

  // once, but waits out a window of Android that is on its way. One that did not come to rest is marked: its
  // places prove nothing.
  async function read(asked) {
    const how = { until: settleEnd(), ...asked };
    let elements = await once(how);
    // As soon as another place is seen the known one counts no more: a window may pass it on its way.
    if (elements.window !== rest.place) rest.place = null;
    let since = now();
    const end = since + Math.min(SETTLE_LIMIT, Math.max(0, left() - 3000));
    while (elements.window && elements.window !== rest.place && now() < end) {
      await wait(SETTLE_PAUSE);
      // From the end of one read to the start of another: a slow answer is no time that the window stood still.
      const asked = now();
      const next = await once(how);
      if (next.window !== elements.window) since = now();
      else if (asked - since >= REST) rest.place = next.window;
      elements = next;
    }
    if (elements.window && elements.window !== rest.place) elements.unrested = true;
    return elements;
  }

  // What tells two screens apart. What the fields hold too, which no line shows.
  const key = (elements) => [...tree.format(elements, Infinity), ...elements.map((e) => e.held || '')].join('\n');

  // Reads until two reads in a row are the same and the keyboard has arrived, or the limit has passed.
  async function settle() {
    const end = settleEnd();
    const arrived = now() + KEYBOARD_LIMIT;
    let last = await read({ full: false, until: end });
    while (now() < end) {
      await wait(SETTLE_PAUSE);
      const next = await read({ full: false, until: end });
      const still = key(next) === key(last) && !(next.moving && now() < arrived);
      last = next;
      if (still) {
        last.still = true;
        break;
      }
    }
    return last;
  }

  // {id, name} of the app in front, or null if the phone does not tell.
  async function front() {
    try {
      if (p === 'android') {
        const id = await script('getCurrentPackage');
        return typeof id === 'string' && id ? { id, name: '' } : null;
      }
      const info = await script('activeAppInfo');
      return info && typeof info.bundleId === 'string' ? { id: info.bundleId, name: String(info.name || '') } : null;
    } catch (err) {
      passOver(err);
      return null;
    }
  }

  // Whether a tree and the app in front are of one moment. On Android the app in front has a part of the tree;
  // 'system': only windows of the system are in it, which is so while one of them covers the app. An iPhone
  // tree that names its app is compared with it. Else the app in front must be the one of the read before
  // (was), if that is known.
  function agrees(elements, found, was) {
    if (!found) return true;
    if (p === 'android') {
      const { packages } = elements;
      if (!packages.length || packages.includes(found.id)) return true;
      return packages.every((name) => SYSTEM_WINDOWS.test(name)) ? 'system' : false;
    }
    return elements.app ? elements.app === found.id : was === undefined || found.id === was;
  }

  // Whether what an action was to bring is there: 'home', or the app with this id. Home is a known launcher, or
  // any other app than the one before (was) that stays for two reads, as not every launcher is known. A dialog
  // of the system that came instead is shown as it is: on an iPhone it is in springboard.
  function arrived(elements, found, expected, was, previous) {
    if (!expected || !found || SYSTEM_DIALOGS.test(found.id)) return true;
    if (found.id === 'com.apple.springboard' && elements.some((e) => e.modal)) return true;
    if (expected !== 'home') return found.id === expected;
    return LAUNCHERS.test(found.id) || (found.id !== was && found.id === previous);
  }

  // agrees, where a window of the system counts only when two reads in a row show the same. before: the key
  // of the read before this one. Gives {match, seen}: seen is what to give as before the next time.
  function matching(elements, found, was, before) {
    const match = agrees(elements, found, was);
    if (match !== 'system') return { match };
    const seen = key(elements);
    return { match: elements.still || seen === before ? match : false, seen, again: before === undefined };
  }

  // Reads until the screen and the app in front agree, or the settle limit has passed: right after a change
  // of apps an iPhone still gives the tree of the old one. Where nothing changed it is one read and one
  // question, as it was. match: what agrees says, false if they never did.
  async function moment(look, { was, expected } = {}) {
    const end = settleEnd();
    let previous = was;
    let before;
    for (;;) {
      const elements = await look();
      const found = await front();
      const { match, seen } = matching(elements, found, previous, before);
      before = seen;
      if ((match && arrived(elements, found, expected, was, previous)) || now() >= end) return { elements, found, match };
      previous = found && found.id;
      await wait(SETTLE_PAUSE);
    }
  }

  const act = (path, body, options) => {
    rest.screen = null;
    return send('POST', path, body, { ...options, acting: true });
  };
  // The commands of the page's input: [path, body]. sent(n): so many characters of a text are typed for sure.
  const input = async (body, sent = () => {}) => {
    const list = commands(p, body, body.type === 'button' ? await windowSize() : null);
    const keys = list.every(([, data]) => data && data.script === 'mobile: pressKey');
    let typed = 0;
    for (const [i, [path, data]] of list.entries()) {
      await act(path, data);
      // A key, or the characters of /keys. What goes through the clipboard is all or nothing.
      if (keys) typed += 1;
      else if (data && Array.isArray(data.value)) typed += data.value.length;
      else if (i === list.length - 1) typed = Infinity;
      sent(typed);
    }
  };

  const tap = (x, y, hold) => act('/actions', hold ? pointer(x, y, x, y, 800) : pointer(x, y));
  const doubleTap = (x, y) => act('/actions', twice(x, y));
  // From point to point. hold: first a long press, then slowly, and the finger rests before it is lifted: that takes
  // a thing along and puts it down. Else it goes on by its own speed, as what is flicked away needs it.
  const drag = (from, to, hold) => act('/actions', hold ? pointer(from.x, from.y, to.x, to.y, 800, 800, 300) : pointer(from.x, from.y, to.x, to.y, 250));
  // An iPhone list goes on by itself after a quick finger, and a long way after a long one: measured, 450 points
  // took it 825 far, past what was shown. Slower and with a longer rest 350 points move it 430 to 480. Only for what is below: see swipePath.
  const swipe = (from, to) => act('/actions', p === 'ios' && from.x === to.x && to.y < from.y ? pointer(from.x, from.y, to.x, to.y, 500, 0, 250)
    : pointer(from.x, from.y, to.x, to.y, 300, 0, 100));

  // There is none, or it was drawn again while it was asked about.
  const noElement = (err) => {
    if (err.error !== 'no such element' && err.error !== 'stale element reference') throw err;
    return null;
  };

  // The element with the focus, or null.
  async function active() {
    const found = await send('GET', '/element/active').catch(noElement);
    return (found && (found['element-6066-11e4-a52e-4f735466cecf'] || found.ELEMENT)) || null;
  }

  // The element with the focus as WebDriver has it, with its place, or null.
  async function focused() {
    const id = await active();
    if (!id) return null;
    const r = await send('GET', `/element/${encodeURIComponent(id)}/rect`).catch(noElement);
    return r && r.width > 0 ? { x: r.x, y: r.y, w: r.width, h: r.height, element: id } : null;
  }

  // Where the field with the focus is, or null. The tree of an iPhone does not tell, the one of Android does.
  // Of an iPhone the element itself is told too.
  async function focus(elements) {
    return p === 'android' ? elements.find((e) => e.focused) || null : focused();
  }

  // element: the one that was confirmed, if it is known.
  async function clear(element) {
    const id = element || await active();
    if (!id) throw new PhoneError('no field has the focus: tap the field first, or give "into"');
    await act(`/element/${encodeURIComponent(id)}/clear`, {});
  }

  // false: there was none to close. A text: the name of the button that was tapped. true: closed otherwise.
  // The command of the iPhone takes seconds and fails, so there a button of
  // the keyboard is tapped.
  async function hideKeyboard() {
    if (p === 'android') {
      await act('/execute/sync', { script: 'mobile: hideKeyboard', args: [{}] });
      return true;
    }
    const seen = await read({ full: true });
    if (!seen.keyboard) return false;
    if (!seen.dismiss) throw Object.assign(new PhoneError(NO_CLOSE), { quiet: true });
    await tap(seen.dismiss.x, seen.dismiss.y);
    return seen.dismiss.name;
  }

  async function app(action, id) {
    const args = p === 'ios' ? { bundleId: id } : { appId: id };
    const run = (name) => act('/execute/sync', { script: `mobile: ${name}`, args: [args] });
    if (action !== 'open') await run('terminateApp');
    if (action !== 'close') await run('activateApp');
  }

  // What the front app means for an action: 'dialog' of the system, 'home' screen, or null.
  function away(found, elements) {
    if (!found) return null;
    const dialog = elements.some((e) => e.modal);
    if (p === 'ios') return found.id === 'com.apple.springboard' ? (dialog ? 'dialog' : 'home') : null;
    if (SYSTEM_DIALOGS.test(found.id)) return 'dialog';
    return LAUNCHERS.test(found.id) ? 'home' : null;
  }

  return { p, session, tune, windowSize, read, key, settle, front, matching, moment, away, tap, doubleTap, drag, swipe, input, clear, focus, focused, active, hideKeyboard, app };
}

module.exports = { createDriver, restoreWindows, PhoneError, SETTLE_LIMIT, SETTLE_PAUSE, DEPTH };
