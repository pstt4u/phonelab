// Reads what clients do through the proxy and says it in events. It only ever sees copies.
const zlib = require('zlib');
const { clean, plain, udidOf, platformOfName } = require('./util');
const { createTyped } = require('./typed');

const LIMIT = 64 * 1024;
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';

// A copy of at most "limit" bytes.
function copy(limit = LIMIT) {
  const chunks = [];
  let size = 0;
  let whole = true;
  return {
    push(chunk) {
      const room = limit - size;
      if (chunk.length > room) whole = false;
      if (room <= 0) return;
      const part = Buffer.from(chunk.subarray(0, room));
      chunks.push(part);
      size += part.length;
    },
    get whole() { return whole; },
    read: () => Buffer.concat(chunks),
  };
}

function parse(buffer) {
  try {
    const value = JSON.parse(buffer.toString('utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch { return null; }
}

function unpack(buffer, encoding) {
  const how = { gzip: zlib.gunzipSync, deflate: zlib.inflateSync, br: zlib.brotliDecompressSync }[encoding];
  if (!how) return buffer;
  try { return how(buffer, { maxOutputLength: 16 * LIMIT }); } catch { return Buffer.alloc(0); }
}

function sessionPlatform(body) {
  const caps = (body && body.capabilities) || {};
  for (const one of [caps.alwaysMatch, ...(Array.isArray(caps.firstMatch) ? caps.firstMatch : []), body && body.desiredCapabilities]) {
    const p = one && platformOfName(one.platformName);
    if (p) return p;
  }
  return null;
}

// The udid that a request for a new session asks for.
function sessionUdid(body) {
  const caps = (body && body.capabilities) || {};
  for (const one of [caps.alwaysMatch, ...(Array.isArray(caps.firstMatch) ? caps.firstMatch : []), body && body.desiredCapabilities]) {
    const udid = udidOf(one);
    if (udid) return udid;
  }
  return null;
}

const decoded = (text) => { try { return decodeURIComponent(text); } catch { return text; } };

// Read as Appium's router reads it: an absolute URL too, the words in any case, the session id decoded.
// The path comes back in lower case, but for the ids of elements.
function route(url) {
  let parts;
  try { parts = new URL(String(url).startsWith('/') ? `http://local${url}` : url).pathname.split('/'); } catch { return null; }
  const path = parts.map((part, i) => (/^(session|element|shadow)$/i.test(parts[i - 1]) ? part : part.toLowerCase())).join('/');
  const m = path.match(/^\/session(?:\/([^/]+)(\/.*?)?)?\/?$/);
  return m && { sid: m[1] ? decoded(m[1]) : null, path: m[2] || '' };
}

const READ_POSTS = /^\/(elements?|element\/[^/]+\/elements?|shadow\/[^/]+\/elements?|timeouts|log|se\/log|appium\/(getperformancedata|performancedata\/types|compare_images|device\/(app_state|app_installed|is_locked|get_clipboard)))$/;
// The "mobile:" commands of both drivers that only read.
const READ_SCRIPTS = new Set(['activeAppInfo', 'source', 'queryAppState', 'isAppInstalled', 'deviceInfo', 'deviceScreenInfo',
  'batteryInfo', 'isLocked', 'isKeyboardShown', 'listApps', 'getContexts', 'getCurrentActivity', 'getCurrentPackage', 'getPerformanceData',
  'getPerformanceDataTypes', 'getDeviceTime', 'viewportScreenshot', 'viewportRect', 'viewportElementRect', 'screenshots', 'listDisplays',
  'listWindows', 'getDeclaredOrientation', 'getActionHistory', 'getPasteboard', 'getClipboard', 'getAppStrings', 'getPressableButtons',
  'getPermission', 'getPermissions', 'getAppearance', 'getIncreaseContrast', 'contentSize', 'isBiometricEnrolled', 'listCertificates',
  'listXCTestBundles', 'getXCTestScreenRecordingInfo', 'getMediaStreamCapabilities', 'listConditionInducers', 'isVoiceOverEnabled',
  'voiceOverCurrentSpeech', 'getSimulatedHingeAngle', 'getSimulatedLocation', 'pullFile', 'pullFolder', 'getNotifications', 'listSms',
  'getChromeCapabilities', 'isMediaProjectionRecordingRunning', 'getConnectivity', 'getUiMode', 'isGpsEnabled', 'getDisplayDensity',
  'getSystemBars', 'getGeolocation']);
const isScript = (path) => /^\/execute(\/sync|\/async)?$/.test(path);

// Does this request change the phone? body is needed for scripts only.
function isAction(method, path, body) {
  if (method === 'DELETE') return true;
  if (method !== 'POST' || READ_POSTS.test(path)) return false;
  if (!isScript(path)) return true;
  const data = body && parse(body);
  const script = data && typeof data.script === 'string' ? data.script : '';
  return !(script.startsWith('mobile:') && READ_SCRIPTS.has(script.slice(7).trim()));
}

// The name of an element, from the way it was looked for. Not cut yet.
function namedBy(using, value) {
  const text = String(value || '');
  let m = null;
  if (using === 'id') return text.split('/').pop();
  if (using === 'xpath') m = text.match(/@(?:name|label|text|content-desc|value)\s*=\s*(["'])(.*?)\1/) || text.match(/text\(\)\s*=\s*(["'])(.*?)\1/);
  if (/predicate|class chain|uiautomator/i.test(using || '')) {
    m = text.match(/(?:name|label|value)\s*(?:==|CONTAINS(?:\[c\])?|BEGINSWITH)\s*(["'])(.*?)\1/i)
      || text.match(/\.(?:text|description|resourceId)\w*\(\s*(["'])(.*?)\1/);
  }
  return m ? m[2] : text;
}

const nameOf = (using, value) => clean(namedBy(using, value), 60);

function direction(x, y, x2, y2) {
  const dx = x2 - x;
  const dy = y2 - y;
  if (Math.abs(dx) > Math.abs(dy)) return dx < 0 ? 'left' : 'right';
  return dy < 0 ? 'up' : 'down';
}

// W3C actions: a tap, a swipe or typing.
function fromActions(data) {
  const sources = Array.isArray(data && data.actions) ? data.actions : [];
  const events = [];
  for (const source of sources) {
    const steps = source && Array.isArray(source.actions) ? source.actions : [];
    if (source && source.type === 'key') {
      const n = steps.filter((s) => s && s.type === 'keyDown').length;
      if (n) events.push(['typed', { n }]);
    } else if (source && source.type === 'pointer') {
      let at = { x: 0, y: 0 };
      let from = null;
      for (const s of steps) {
        if (!s) continue;
        if (s.type === 'pointerMove') {
          const relative = s.origin === 'pointer';
          at = { x: (relative ? at.x : 0) + (Number(s.x) || 0), y: (relative ? at.y : 0) + (Number(s.y) || 0) };
        } else if (s.type === 'pointerDown') from = at;
        else if (s.type === 'pointerUp' && from) {
          if (Math.hypot(at.x - from.x, at.y - from.y) < 10) events.push(['tapped', { x: Math.round(from.x), y: Math.round(from.y) }]);
          else events.push(['swiped', { dir: direction(from.x, from.y, at.x, at.y) }]);
          from = null;
        }
      }
    }
  }
  return events;
}

const joined = (text) => (Array.isArray(text) ? text.filter((one) => typeof one === 'string').join('') : typeof text === 'string' || typeof text === 'number' ? String(text) : '');
const length = (text) => Array.from(Array.isArray(text) ? text.join('') : String(text == null ? '' : text)).length;

// Android key codes. The ones that write a character are typing: which one is never told.
const KEY_NAMES = { 19: 'Up', 20: 'Down', 21: 'Left', 22: 'Right', 23: 'OK', 24: 'Volume up', 25: 'Volume down', 26: 'Power',
  61: 'Tab', 66: 'Enter', 67: 'Delete', 82: 'Menu', 84: 'Search', 111: 'Escape', 112: 'Forward delete', 160: 'Enter', 164: 'Mute', 187: 'Recent apps' };
const KEY_CHARS = new Map();
for (const [from, chars] of [[7, '0123456789*#'], [29, 'abcdefghijklmnopqrstuvwxyz,.'], [62, ' '], [68, "`-=[]\\;'/@"], [81, '+'],
  [144, '0123456789/*-+.,'], [161, '=()']]) Array.from(chars).forEach((c, i) => KEY_CHARS.set(from + i, c));

function keyEvent(code) {
  const n = Number(code);
  if (n === 3) return ['home', {}];
  if (n === 4) return ['back', {}];
  return KEY_CHARS.has(n) ? ['typed', { n: 1, keys: true }] : ['key', { key: KEY_NAMES[n] || String(n) }];
}

// The requests that may carry a text, and how much of one is read for it: a larger body is not looked at.
const TYPES = /^\/((appium\/)?element\/[^/]+\/(value|replace_value)|keys|alert\/text|actions|execute(\/sync|\/async)?|appium\/device\/((long_)?press_keycode|set_clipboard))$/;
const TEXT_LIMIT = 1024 * 1024;

// A compressed body, as Appium takes it. Throws while it has not arrived whole.
function unzipped(buffer) {
  if (/^\s*[{[]|^\s*$/.test(buffer.subarray(0, 16).toString('latin1'))) return buffer;
  const how = buffer[0] === 0x1f ? zlib.gunzipSync : buffer[0] === 0x78 ? zlib.inflateSync : zlib.brotliDecompressSync;
  return how(buffer, { maxOutputLength: 16 * TEXT_LIMIT });
}

const decodedText = (content) => (typeof content === 'string' ? Buffer.from(content, 'base64').toString('utf8') : '');

// The text of "input text" in a shell, where %s is a space.
function shellText(a) {
  const line = [a.command, ...[].concat(a.args || [])].filter((one) => typeof one === 'string').join(' ');
  const m = line.match(/(?:^|\s)input\s+(?:[a-z]+\s+)?text\s+([\s\S]*)$/);
  return m ? m[1].replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/%s/g, ' ') : '';
}

// The keys of "mobile: keys": characters, or {key} with its modifiers. A named key writes no text: Delete
// takes a character away, a modifier does nothing to the text, any other ends it.
function namedKey(key) {
  if (typeof key !== 'string' || !key.startsWith('XCUIKeyboardKey')) return key;
  const name = key.slice('XCUIKeyboardKey'.length);
  if (name === 'Delete') return '\b';
  return /Shift|Control|Option|Command|CapsLock/.test(name) ? '' : '\n';
}
const keysText = (keys) => joined([].concat(keys || []).map((one) => namedKey(one && typeof one === 'object' ? one.key : one)));

// What a key code of Android does to the text: writes a character, takes one away (67), or nothing.
const keyText = (code) => (Number(code) === 67 ? '\b' : KEY_CHARS.get(Number(code)) || '');

// The text that one command writes on the phone, with its special keys, or ''.
function textOf(method, path, data) {
  const body = data || {};
  if (method !== 'POST') return '';
  if (/^\/(appium\/)?element\/[^/]+\/(value|replace_value)$/.test(path) || path === '/keys') return joined(body.text || body.value);
  if (path === '/alert/text') return joined(body.text || body.value);
  if (/press_keycode$/.test(path)) return keyText(body.keycode);
  if (path === '/appium/device/set_clipboard') return decodedText(body.content);
  if (path === '/actions') {
    return [].concat(body.actions || []).filter((s) => s && s.type === 'key')
      .flatMap((s) => [].concat(s.actions || []).filter((a) => a && a.type === 'keyDown').map((a) => joined(a.value))).join('');
  }
  if (!isScript(path)) return '';
  const a = [].concat(body.args || [])[0] || {};
  const script = typeof body.script === 'string' ? body.script.replace(/^mobile:/, '').trim() : '';
  if (script === 'keys') return keysText(a.keys);
  if (script === 'type' || script === 'replaceElementValue') return joined(a.text);
  if (script === 'pressKey') return keyText(a.keycode);
  if (script === 'setClipboard') return decodedText(a.content);
  if (script === 'setPasteboard') return joined(a.content);
  if (script === 'shell') return shellText(a);
  return '';
}

function fromScript(name, a, target) {
  const point = () => {
    if (a.elementId || a.element) return { target: target(a.elementId || a.element) };
    return { x: Math.round(Number(a.x) || 0), y: Math.round(Number(a.y) || 0) };
  };
  if (/^(tap|clickGesture|longClickGesture|doubleTap|doubleClickGesture|touchAndHold)$/.test(name)) return [['tapped', point()]];
  if (/^(swipe|swipeGesture|flingGesture|scroll|scrollGesture)$/.test(name)) return [['swiped', { dir: clean(a.direction, 10) }]];
  if (/^dragFromTo/.test(name)) return [['swiped', { dir: direction(a.fromX, a.fromY, a.toX, a.toY) }]];
  if (name === 'dragGesture') return [['swiped', { dir: direction(a.startX, a.startY, a.endX, a.endY) }]];
  if (name === 'pressButton') return [String(a.name).toLowerCase() === 'home' ? ['home', {}] : ['key', { key: a.name }]];
  if (name === 'pressKey') return [keyEvent(a.keycode)];
  if (name === 'keys') return [['typed', { n: Array.isArray(a.keys) ? a.keys.length : 0 }]];
  if (name === 'type' || name === 'replaceElementValue') return [['typed', { n: length(a.text) }]];
  if (name === 'activateApp' || name === 'launchApp') return [['opened', { app: a.bundleId || a.appId }]];
  if (name === 'startActivity') return [['opened', { app: a.component || a.intent || a.package }]];
  if (name === 'terminateApp') return [['closed', { app: a.bundleId || a.appId }]];
  if (/^(source|viewportScreenshot|screenshots)$/.test(name)) return [['looked', {}]];
  return [];
}

// typed is the register of the typed texts, keyOf(p) names the phone of a platform in it. phoneOf(p) is the
// id of the phone of now: an event is of the phone that was there when its request arrived.
function createWatcher({ sessions, emit, typed = createTyped(), keyOf = (p) => p, phoneOf = () => undefined }) {
  const names = new Map(); // session and element id -> name
  // The platform of a session is not always known. What is typed is hidden everywhere either way.
  const keyFor = (p) => (p ? keyOf(p) : null);
  function remember(sid, id, name) {
    if (typeof id !== 'string') return;
    names.set(`${sid} ${id}`, name);
    if (names.size > 2000) names.delete(names.keys().next().value);
  }

  // What one finished exchange means. data: the request, answer: the answer, both may be null.
  function events(method, sid, path, data, status, answer, acts) {
    const failed = status >= 400;
    const value = answer && answer.value;
    const target = (id) => names.get(`${sid} ${id}`) || '';
    const body = data || {};
    let m;
    let found = [];
    let command = path.replace(/^\/(element|shadow)\/[^/]+/, '/$1').slice(1) || 'session';

    if (method === 'POST' && /^(\/element\/[^/]+)?\/elements?$/.test(path)) {
      const name = namedBy(body.using, body.value).slice(0, 500);
      if (failed && value && value.error === 'no such element') return [['notFound', { target: name }]];
      if (!failed) for (const e of [].concat(value || [])) if (e) remember(sid, e[ELEMENT] || e.ELEMENT, name);
    } else if (method === 'GET' && (path === '/screenshot' || path === '/source' || /^\/element\/[^/]+\/screenshot$/.test(path))) {
      found = [['looked', {}]];
    } else if (method === 'POST' && (m = path.match(/^\/(?:appium\/)?element\/([^/]+)\/(click|value|replace_value)$/))) {
      found = m[2] === 'click' ? [['tapped', { target: target(m[1]) }]] : [['typed', { n: length(body.text || body.value), target: target(m[1]) }]];
    } else if (method === 'POST' && path === '/keys') found = [['typed', { n: length(body.value || body.text) }]];
    else if (method === 'POST' && path === '/actions') found = fromActions(body);
    else if (method === 'POST' && path === '/back') found = [['back', {}]];
    else if (method === 'POST' && /^\/appium\/device\/(long_)?press_keycode$/.test(path)) found = [keyEvent(body.keycode)];
    else if (method === 'POST' && (m = path.match(/^\/appium\/device\/(activate|terminate)_app$/))) {
      found = [[m[1] === 'activate' ? 'opened' : 'closed', { app: body.appId || body.bundleId }]];
    } else if (method === 'POST' && isScript(path) && String(body.script).startsWith('mobile:')) {
      const name = String(body.script).slice(7).trim();
      command = `mobile: ${clean(name, 40)}`;
      found = fromScript(name, [].concat(body.args || [])[0] || {}, target);
    }

    if (!failed) return found;
    const error = (value && value.error) || '';
    // Only actions are told: a failed read, or a route that Appium does not have, is not a failed step.
    // Asking for a popup that is not there is how scripts wait.
    if (!acts || /^(no such alert|unknown command|unknown method)$/.test(error)) return [];
    // The message of a command that types may repeat the text.
    const typing = /value|keys|type|clipboard|clear|actions|alert/i.test(command) || found.some(([kind]) => kind === 'typed');
    const message = typing ? error : plain((value && value.message) || error).split('\n')[0];
    return [['failed', { command: clean(command, 60), message }]];
  }

  // Returns the collectors for one request, or null if it is not about a session.
  function watch(method, url) {
    const r = route(url);
    if (!r || method === 'OPTIONS' || method === 'HEAD') return null;
    const creating = method === 'POST' && !r.sid;
    if (!creating && !r.sid) return null;
    const phones = { ios: phoneOf('ios'), android: phoneOf('android') };
    const sent = copy();
    const got = copy();
    let status = 0;
    let encoding = '';
    // A text is known as soon as its body is here whole, which is before Appium has run the command.
    const typing = method === 'POST' && r.sid && TYPES.test(r.path) ? copy(TEXT_LIMIT) : null;
    let known = false;
    const note = (chunk) => {
      typing.push(chunk);
      if (known || !typing.whole) return;
      let data = null;
      // An object ends with "}", and only the whole of it can be read.
      try {
        const body = unzipped(typing.read());
        if (body.subarray(-16).toString('latin1').trimEnd().endsWith('}')) data = parse(body);
      } catch {}
      if (!data) return;
      known = true;
      typed.add(keyFor(sessions.platformOf(r.sid)), textOf(method, r.path, data));
    };
    const platform = () => sessionPlatform(parse(sent.read()));
    const udid = () => sessionUdid(parse(sent.read()));
    return {
      creating,
      platform,
      udid,
      sent: (chunk) => {
        sent.push(chunk);
        if (typing) note(chunk);
      },
      head: (code, headers) => { status = code; encoding = String(headers['content-encoding'] || '').toLowerCase(); },
      got: (chunk) => got.push(chunk),
      end() {
        const data = sent.whole ? parse(sent.read()) : null;
        let answer = got.whole ? parse(unpack(got.read(), encoding)) : null;
        // A long list of elements is cut: the first ids are enough.
        if (!answer && !got.whole && /elements$/.test(r.path)) {
          const ids = got.read().toString('latin1').match(new RegExp(`${ELEMENT}":\\s*"[^"]+`, 'g')) || [];
          answer = { value: ids.map((s) => ({ [ELEMENT]: s.slice(s.lastIndexOf('"') + 1) })) };
        }
        if (creating) {
          const value = (answer && answer.value) || {};
          const caps = value.capabilities || {};
          const created = platformOfName(caps.platformName) || platform();
          if (!created) return;
          const device = udidOf(caps) || udid();
          if (status < 400 && value.sessionId) sessions.learn(value.sessionId, created, device);
          // A simulator, or another device: not ours to tell about.
          if (!sessions.belongs(created, device)) return;
          if (status < 400 && value.sessionId) {
            emit(created, 'session', { app: caps.bundleId || caps.appPackage || caps['appium:bundleId'] || caps['appium:appPackage'] || '' }, phones[created]);
          } else if (status >= 400) emit(created, 'failed', { command: 'session', message: plain(value.message).split('\n')[0] }, phones[created]);
          return;
        }
        // A session that Appium does not know any more is not picked until its client uses it with success.
        if (answer && answer.value && answer.value.error === 'invalid session id') sessions.doubt?.(r.sid);
        const p = sessions.platformOf(r.sid);
        if (!p) return;
        const key = keyOf(p);
        const acts = isAction(method, r.path, sent.read());
        for (const [kind, text] of events(method, r.sid, r.path, data, status, answer, acts)) {
          // Delete does not end what is typed: the register has taken the character away.
          if (kind !== 'typed' && kind !== 'looked' && text.key !== 'Delete') typed.next(key);
          if (text.target) text.target = clean(typed.hide(text.target), 60);
          if (text.message) text.message = typed.hide(text.message);
          emit(p, kind, text, phones[p]);
        }
      },
    };
  }
  // Does this request type? body is the whole of it, unpacked.
  watch.types = (method, url, body) => {
    const r = route(url);
    return !!(r && r.sid && TYPES.test(r.path) && textOf(method, r.path, parse(body)));
  };
  return watch;
}

module.exports = { createWatcher, isAction, route, nameOf, sessionPlatform, fromActions, LIMIT };
