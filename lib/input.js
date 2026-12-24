// The user's taps and keys, turned into Appium commands. x and y come as 0..1 of the screen.
const ANDROID_KEYS = { home: 3, back: 4, enter: 66, delete: 67 };
const IOS_KEYS = { enter: '\n', delete: '\b' };
const QUEUE_LIMIT = 20;

const unit = (n) => typeof n === 'number' && n >= 0 && n <= 1;

function valid(body) {
  if (!body || typeof body !== 'object') return false;
  if (body.type === 'tap') return unit(body.x) && unit(body.y);
  if (body.type === 'drag') return unit(body.x) && unit(body.y) && unit(body.x2) && unit(body.y2);
  if (body.type === 'text') return typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 1000;
  return body.type === 'button' && ['home', 'back', 'enter', 'delete'].includes(body.name);
}

// rest: how long the finger stays before it is lifted, so that the list does not fly on.
function pointer(x, y, x2, y2, ms, hold, rest) {
  const move = (px, py, duration) => ({ type: 'pointerMove', duration, x: px, y: py, origin: 'viewport' });
  const actions = [move(x, y, 0), { type: 'pointerDown', button: 0 }];
  if (x2 === undefined) actions.push({ type: 'pause', duration: 60 });
  // A drag that does not move is a long press.
  else if (x === x2 && y === y2) actions.push({ type: 'pause', duration: ms });
  else {
    if (hold) actions.push({ type: 'pause', duration: hold });
    actions.push(move(x2, y2, ms));
    if (rest) actions.push({ type: 'pause', duration: rest });
  }
  actions.push({ type: 'pointerUp', button: 0 });
  return { actions: [{ type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' }, actions }] };
}

// Android key codes of the characters of a US keyboard, without and with Shift.
const SHIFT = 1; // KeyEvent.META_SHIFT_ON
const KEYS = new Map([['#', { keycode: 18 }], ['*', { keycode: 17 }], ['@', { keycode: 77 }], ['+', { keycode: 81 }], [' ', { keycode: 62 }]]);
const row = (from, chars) => Array.from(chars).forEach((c, i) => KEYS.set(c, { keycode: from + i }));
row(7, '0123456789');
row(29, 'abcdefghijklmnopqrstuvwxyz,.');
row(68, "`-=[]\\;'/");
const shifted = (chars, bases) => Array.from(chars).forEach((c, i) => KEYS.set(c, { ...KEYS.get(bases[i]), metastate: SHIFT }));
shifted('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz');
shifted(')!$%^&(~_{}|:"<>?', "014567 9`-[]\\;',./".replace(' ', ''));

const script = (name, args) => ['/execute/sync', { script: `mobile: ${name}`, args: [args] }];
// With a source (keyboard) the phone server injects the key event itself. Without one it goes through
// UiDevice, which writes every key code into logcat.
const pressKey = (key) => script('pressKey', { ...key, source: 257 });

// Android: typed characters are pressed key by key. Pasted text, and text with a character without a key
// code, is put on the clipboard of the phone and pasted. Not /keys: it replaces what the field had and
// fails on web pages. Not "mobile: type": adb writes its command line, with the text, into the Appium log.
const PASTE = 279; // KeyEvent.KEYCODE_PASTE
function androidText(text, paste) {
  const keys = Array.from(text, (c) => KEYS.get(c));
  if (!paste && keys.every(Boolean)) return keys.map(pressKey);
  const content = Buffer.from(text, 'utf8').toString('base64');
  return [script('setClipboard', { content, contentType: 'plaintext' }), pressKey({ keycode: PASTE })];
}

// A text as an iPhone gets it: its first character as a person sees it (an emoji may be of several), and the rest.
const characters = new Intl.Segmenter('en', { granularity: 'grapheme' });
function iosParts(text) {
  const [first] = characters.segment(text);
  if (!first || first.segment.length === text.length) return [text];
  return [first.segment, text.slice(first.segment.length)];
}

// size is {width, height} of the window. Returns the commands, each [path under the session, body].
function commands(p, body, size) {
  if (p === 'android' && body.type === 'text') return androidText(body.text, body.paste);
  // iPhone: a field may draw itself again at its first character, and the next ones, sent at once, are lost: "seeding"
  // became "sg". So the first one goes alone. Not for what is typed by hand on the page: it comes in small pieces.
  if (body.type === 'text' && (body.paste || body.whole)) return iosParts(body.text).map((text) => ['/keys', { value: Array.from(text) }]);
  return [command(p, body, size)];
}

function command(p, body, size) {
  const x = (n) => Math.min(size.width - 1, Math.round(n * size.width));
  const y = (n) => Math.min(size.height - 1, Math.round(n * size.height));
  if (body.type === 'tap') return ['/actions', pointer(x(body.x), y(body.y))];
  if (body.type === 'drag') {
    const ms = Math.min(5000, Math.max(50, Math.round(Number(body.ms) || 300)));
    const hold = Math.min(3000, Math.max(0, Math.round(Number(body.hold) || 0)));
    return ['/actions', pointer(x(body.x), y(body.y), x(body.x2), y(body.y2), ms, hold)];
  }
  // iPhone: not "mobile: keys", it presses the keys of an outer keyboard one by one, about a second each.
  if (body.type === 'text') return ['/keys', { value: Array.from(body.text) }];
  if (p === 'android') return pressKey({ keycode: ANDROID_KEYS[body.name] });
  if (body.name === 'home') return script('pressButton', { name: 'home' });
  // An iPhone has no Back button: the swipe from the left edge.
  if (body.name === 'back') return ['/actions', pointer(1, y(0.5), x(0.85), y(0.5), 250)];
  return ['/keys', { value: [IOS_KEYS[body.name]] }];
}

// Sends one command after another, so that typed text keeps its order. A queue belongs to one life of
// the phone: what waits in it never reaches a later one.
// picture(p) says {key, landscape} of the screen as it is now, or null if it cannot tell its orientation.
function createInput({ control, sessions, request, lives, typed = () => {}, picture = () => null }) {
  const queues = new WeakMap(); // life -> {tail, waiting, size}

  // The window size is asked once and kept while the picture stays as it was. Without a picture that
  // tells, it is asked every time: an old size would put a tap in the wrong place.
  async function windowSize(queue, p, session) {
    const before = picture(p);
    const key = before && `${session} ${before.key}`;
    if (key && queue.size && queue.size.key === key) return queue.size.value;
    const rect = await request('GET', `/session/${encodeURIComponent(session)}/window/rect`);
    const value = rect && rect.code === 200 && rect.value;
    if (!value || !(value.width > 0) || !(value.height > 0)) return null;
    const after = picture(p);
    // Not while the screen is turning.
    const same = key && after && after.key === before.key && (value.width > value.height) === before.landscape;
    queue.size = same ? { key, value } : null;
    return value;
  }

  async function run(queue, p, body, { life, page, turn }) {
    // Not one that waited while the user gave the phone back, or while another page had it.
    const ours = () => lives.alive(life) && control.owns(p, page) && control.turn(p) === turn;
    if (!ours()) return 'no-control';
    const session = sessions.current(p);
    if (!session) return 'no-session';
    let size = { width: 1, height: 1 };
    if (body.type === 'tap' || body.type === 'drag' || body.name === 'back') {
      size = await windowSize(queue, p, session.id);
      if (!size) return 'failed';
    }
    for (const [i, [path, data]] of commands(p, body, size).entries()) {
      if (!ours()) return 'no-control';
      // Hidden from here on, before it is sent. Typed by hand it comes in fragments; a paste is a text of its own.
      if (!i && body.type === 'text') {
        // A message of the iPhone driver may hold the second part alone. Not under the key of the phone: it is not typed after the first.
        if (p === 'ios' && body.paste) for (const part of iosParts(body.text).slice(1)) typed(null, part, { fragment: false });
        typed(p, body.text, { fragment: !body.paste });
      }
      // Appium then keeps the body out of its log.
      const res = await request('POST', `/session/${encodeURIComponent(session.id)}${path}`, data,
        { timeout: 30000, headers: { 'X-Appium-Is-Sensitive': 'true' } });
      if (!res || res.code >= 400) return 'failed';
    }
    return null;
  }

  // Taken when a request arrives, before its body is read: the turn, the page and the connection it is for.
  const arrive = (p, page) => ({ page, turn: control.turn(p), life: lives.current(p) });

  // Resolves to null, or to an error code.
  function input(p, page, body, token = arrive(p, page)) {
    const { life } = token;
    if (!lives.alive(life) || !control.owns(p, page)) return Promise.resolve('no-control');
    if (!queues.has(life)) queues.set(life, { tail: Promise.resolve(), waiting: 0, size: null });
    const queue = queues.get(life);
    if (!valid(body) || queue.waiting >= QUEUE_LIMIT) return Promise.resolve('failed');
    queue.waiting += 1;
    const done = queue.tail.then(() => run(queue, p, body, token)).catch(() => 'failed').finally(() => { queue.waiting -= 1; });
    queue.tail = done;
    return done;
  }
  input.arrive = arrive;
  return input;
}

// Two taps with one finger, close enough in time to be one gesture.
function twice(x, y) {
  const one = pointer(x, y);
  const [finger] = one.actions;
  const [, ...tap] = finger.actions; // the finger is there already for the second one
  return { actions: [{ ...finger, actions: [...finger.actions, { type: 'pause', duration: 80 }, ...tap] }] };
}

module.exports = { createInput, commands, iosParts, characters, valid, pointer, twice };
