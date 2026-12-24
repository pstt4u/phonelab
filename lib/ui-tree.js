// The screen as a short list of elements, made from the XML tree of the phone. Pure: no phone, no files.
// All texts come from the phone and are data of others: they are cleaned and never read as anything else.
const { clean } = require('./util');

// Names are cut only where they are shown: typed text is hidden in them before that.
const TEXT_MAX = 4000;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, name) => {
  if (name[0] !== '#') return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : all;
  const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});

// Comments, declarations and text between tags are skipped. A quoted value may hold ">".
const TOKEN = /<!--[\s\S]*?-->|<[?!][^>]*>|<(\/?)([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
const ATTRIBUTE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

// The tree of the XML. No recursion, here and below: a screen can be very deep.
function readXml(xml) {
  const root = { tag: '', attrs: {}, children: [] };
  const stack = [root];
  for (const m of String(xml).matchAll(TOKEN)) {
    const [, close, tag, attrs, self] = m;
    if (!tag) continue;
    if (close) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node = { tag, attrs: {}, children: [], parent: stack[stack.length - 1] };
    for (const a of attrs.matchAll(ATTRIBUTE)) node.attrs[a[1]] = decode(a[2] === undefined ? a[3] : a[2]);
    node.parent.children.push(node);
    if (!self) stack.push(node);
  }
  return root;
}

// Every node below, parents before their children.
function walk(node) {
  const all = [];
  const stack = [...node.children].reverse();
  while (stack.length) {
    const next = stack.pop();
    all.push(next);
    for (let i = next.children.length - 1; i >= 0; i -= 1) stack.push(next.children[i]);
  }
  return all;
}

const say = (value) => clean(value || '', TEXT_MAX);
const KEYBOARD_PACKAGE = /inputmethod|honeyboard|keyboard|swiftkey|touchtype/i;

function rectOf(platform, attrs) {
  if (platform === 'ios') {
    const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((name) => Number(attrs[name]) || 0);
    return { x, y, w, h };
  }
  const m = String(attrs.bounds || '').match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
  return m ? { x: Number(m[1]), y: Number(m[2]), w: m[3] - m[1], h: m[4] - m[2] } : { x: 0, y: 0, w: 0, h: 0 };
}

const overlap = (a, b) => {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
  return { x, y, w: Math.min(a.x + a.w, b.x + b.w) - x, h: Math.min(a.y + a.h, b.y + b.h) - y };
};

const centre = (e) => ({ x: Math.round(e.x + e.w / 2), y: Math.round(e.y + e.h / 2) });

const IOS_TYPES = { StaticText: 'Text', TextField: 'Field', TextView: 'Field', SecureTextField: 'SecureField', Cell: 'Row' };
const IOS_CONTAINERS = ['Application', 'Window', 'ScrollView', 'CollectionView', 'Table', 'NavigationBar', 'Toolbar', 'TabBar', 'WebView', 'Alert', 'Sheet'];
const IOS_SCROLLS = ['ScrollView', 'CollectionView', 'Table', 'WebView'];
const FIELDS = ['Field', 'SecureField', 'SearchField'];
const SWITCHES = ['Switch', 'CheckBox', 'RadioButton', 'Toggle'];
const INTERACTIVE = [...FIELDS, ...SWITCHES, 'Button', 'Link', 'Slider', 'PickerWheel', 'SegmentedControl'];
// Bars that lie over a list: what is under them cannot be tapped.
const IOS_BARS = ['TabBar', 'Toolbar', 'NavigationBar'];
const length = (value) => Array.from(value || '').length;
const VALUE_MAX = 60; // characters of the content of a field that a line shows
const NUMBER = /^-?\d+(\.\d+)?(E-?\d+)?$/i;
// A button that does nothing but close the keyboard: by its name, or by its id in any language.
const CLOSES = /^(done|hide keyboard|dismiss keyboard|dismiss|готово|скрыть клавиатуру|убрать клавиатуру)$/i;
const CLOSES_ID = /(hide|dismiss|close)[-_. ]?keyboard|keyboard[-_. ]?(hide|dismiss|close)/i;

// The scroll bar of an iPhone fades in and out. Its name is in the language of the phone, so it is told
// by its shape: thin, long, with no name but its own label, and a value in percent.
function scrollBar(node) {
  const a = node.attrs;
  const w = Number(a.width) || 0;
  const h = Number(a.height) || 0;
  return node.tag === 'XCUIElementTypeOther' && Math.min(w, h) <= 34 && Math.max(w, h) >= 2 * Math.min(w, h)
    && /^\s*(\d{1,3}\s?%|%\s?\d{1,3})\s*$/.test(a.value || '') && (!a.name || a.name === a.label);
}

// What a query for the invisible answers, and what a node of the tree says, to tell that they are one. The
// name too, when the answer gives it: two nodes with one label at one place may differ by it.
const spotKey = (type, label, x, y, w, h, name) => [type, label || '', ...[x, y, w, h].map((v) => Math.round(Number(v) || 0)),
  ...(typeof name === 'string' ? [name] : [])].join('\u0000');

// The id of what is merged into an element: a search by id still finds it, so it is never "gone".
const alias = (into, ...ids) => {
  for (const id of ids) if (id && id !== into.id && !(into.aliases || []).includes(id)) into.aliases = [...(into.aliases || []), id];
};

// The size of the screen as the tree itself tells it, or null.
function sizeOf(platform, xml) {
  const tag = String(xml).match(platform === 'ios' ? /<XCUIElementTypeApplication\b[^>]*>/ : /<hierarchy\b[^>]*>/);
  const of = (name) => Number((tag && tag[0].match(new RegExp(`\\s${name}="(\\d+)"`)) || [])[1]);
  if (of('width') > 0 && of('height') > 0) return { width: of('width'), height: of('height') };
  const bounds = platform === 'android' && String(xml).match(/bounds="\[0,0\]\[(\d+),(\d+)\]"/);
  return bounds ? { width: Number(bounds[1]), height: Number(bounds[2]) } : null;
}

// Whose "visible" of an iPhone counts: the types that a list shows, never a key. The question for the invisible
// (phone-driver.js) and a full tree of our own session go by the same rule, so that a list and a tap count the same.
// Of a wrapper without a label it does not count: a phone calls many of them invisible though what is in them is
// seen. So one that has only an identifier counts as seen.
const VISIBILITY = {
  nameless: ['TextField', 'SecureTextField', 'SearchField', 'TextView', 'Button', 'Switch',
    'Slider', 'PickerWheel', 'CheckBox', 'RadioButton', 'Toggle', 'Link', 'ActivityIndicator', 'ProgressIndicator'],
  types: ['Button', 'StaticText', 'Cell', 'Switch', 'TextField', 'SecureTextField', 'SearchField', 'TextView', 'Link', 'Alert', 'Sheet', 'Image', 'Other',
    'Slider', 'PickerWheel', 'SegmentedControl', 'CheckBox', 'RadioButton', 'Toggle', 'ScrollView', 'CollectionView', 'Table', 'WebView',
    'TabBar', 'Toolbar', 'NavigationBar', 'ActivityIndicator', 'ProgressIndicator'],
};
const counts = (raw, a) => VISIBILITY.types.includes(raw) && (!!a.label || VISIBILITY.nameless.includes(raw));

// What one node says about itself. text is what it is called. What a field holds is never part of it: only
// whether there is something, how long it is, and (held) what it is, to tell that it changed.
function iosNode(node) {
  const a = node.attrs;
  const raw = node.tag.replace(/^XCUIElementType/, '');
  const type = IOS_TYPES[raw] || raw;
  const out = { raw, type, text: '', value: '', id: '', secure: type === 'SecureField', clickable: INTERACTIVE.includes(type),
    scrollable: IOS_SCROLLS.includes(raw), modal: raw === 'Alert' || raw === 'Sheet', hidden: a.visible === 'false' };
  // An image without a label is named after its file, and an "Other" without one has only the identifier that
  // a developer gave it: nobody sees either.
  let name = a.label || (raw === 'Image' || raw === 'Other' ? '' : a.name) || '';
  let { name: ident = '' } = a;
  if (FIELDS.includes(type)) {
    const hint = a.placeholderValue || '';
    out.filled = !!a.value && a.value !== hint;
    out.chars = out.filled ? length(a.value) : 0;
    out.held = a.value || '';
    // A field without a label is sometimes called by what it holds.
    if (out.filled && name === a.value) name = '';
    if (out.filled && ident === a.value) ident = '';
    // Without a label the placeholder names it, and the identifier only if it has none.
    name = a.label && name ? name : hint || name;
    out.text = say(name);
  } else {
    out.text = say(name || (raw === 'StaticText' ? a.value : ''));
    if (SWITCHES.includes(type)) out.checked = a.value === '1';
    else if (type === 'Slider' || type === 'PickerWheel') out.value = say(a.value);
    // A text that is called something else than what it shows: the result of a calculator, a counter.
    else if (raw === 'StaticText' && a.value && say(a.value) !== out.text) out.value = say(a.value);
  }
  out.res = say(ident);
  if (ident && (ident !== name || (/^[\w.-]+$/.test(ident) && /[._]/.test(ident)))) out.id = say(ident);
  return out;
}

function androidNode(node) {
  const a = node.attrs;
  const raw = String(a.class || node.tag).split(/[.$]/).pop();
  const secure = a.password === 'true';
  const field = /EditText|AutoCompleteTextView/.test(raw);
  const checkable = a.checkable === 'true';
  let type = raw.replace(/[^\w-]/g, '') || 'View';
  if (field) type = secure ? 'SecureField' : 'Field';
  else if (SWITCHES.includes(raw) || /Switch$/.test(raw)) type = 'Switch';
  else if (raw === 'TextView') type = a.clickable === 'true' ? 'Button' : 'Text';
  else if (/Button$/.test(raw)) type = 'Button';
  else if (raw === 'ImageView') type = 'Image';
  const resource = String(a['resource-id'] || '');
  const out = { raw, type, text: '', value: '', secure, clickable: a.clickable === 'true' || a['long-clickable'] === 'true',
    scrollable: a.scrollable === 'true', modal: /(^|\/)parentPanel$/.test(resource), hidden: a.displayed === 'false',
    // The ids of Android itself (title, summary) name nothing.
    id: resource.startsWith('android:id/') ? '' : say(resource.slice(resource.indexOf('/') + 1)) };
  const hinted = a['showing-hint'] === 'true';
  if (field || secure) {
    out.filled = !hinted && !!a.text && a.text !== a.hint;
    out.chars = out.filled ? length(a.text) : 0;
    out.held = a.text || '';
    // The name is compared between an empty and a filled field: it is never what the field holds, and what
    // it shows while empty counts only if nothing else names it.
    out.text = say(a.hint || (out.filled && a['content-desc'] === a.text ? '' : a['content-desc']) || (hinted ? a.text : ''));
  } else out.text = say(a.text || a['content-desc']);
  // The number of a slider is where it stands, not what it is called.
  if (/SeekBar|ProgressBar/.test(raw) && NUMBER.test(out.text)) {
    out.value = out.text;
    out.text = '';
  }
  out.res = say(resource);
  if (checkable) out.checked = a.checked === 'true';
  out.focused = a.focused === 'true' && (field || secure);
  return out;
}

// Where the keyboard starts, from a tree that holds it, or null.
function keyboardTop(platform, xml, size) {
  return findKeyboard(platform, walk(typeof xml === 'string' ? readXml(xml) : xml), size).top;
}

// top: where the area of the keyboard starts. skip: the nodes that belong to it. moving: an iPhone has it
// below the screen, on its way in or out, and what is above it has not got its place yet.
function findKeyboard(platform, nodes, size) {
  const skip = new Set();
  let top = null;
  if (platform === 'android') {
    for (const node of nodes) {
      if (!KEYBOARD_PACKAGE.test(node.attrs.package || '')) continue;
      skip.add(node);
      const r = rectOf(platform, node.attrs);
      if (r.w > 0 && r.h > 0 && r.h < size.height * 0.8) top = top === null ? r.y : Math.min(top, r.y);
    }
    return { top, skip };
  }
  const keyboard = nodes.find((node) => node.tag === 'XCUIElementTypeKeyboard');
  if (!keyboard) return { top, skip };
  for (const node of walk(keyboard)) skip.add(node);
  skip.add(keyboard);
  const own = rectOf(platform, keyboard.attrs);
  top = own.y;
  // The bar above the keys and the row below them are around it, in containers lower than the screen.
  // The highest of those is the frame of the keyboard.
  let window = keyboard;
  let frame = keyboard;
  while (window.parent && window.tag !== 'XCUIElementTypeWindow') {
    window = window.parent;
    const r = rectOf(platform, window.attrs);
    if (r.y > 0 && r.h > 0 && r.h < size.height * 0.7) {
      top = Math.min(top, r.y);
      frame = window;
    }
  }
  const moving = own.y >= size.height;
  // In the window of the keyboard everything from the keys down is its own.
  if (window.tag === 'XCUIElementTypeWindow') {
    for (const node of walk(window)) if (centre(rectOf(platform, node.attrs)).y >= own.y) skip.add(node);
  }
  return { top: moving ? null : top, skip, moving, keys: own, frame };
}

// The order in which the nodes are painted. Android sorts the tree by place, and tells by drawing-order which of
// some siblings lies on top; an iPhone paints as its tree goes.
function painted(root) {
  const order = new Map();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    order.set(node, order.size);
    const children = [...node.children];
    if (children.every((c) => Number(c.attrs['drawing-order']) > 0)) children.sort((a, b) => a.attrs['drawing-order'] - b.attrs['drawing-order']);
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return order;
}

const inside = (point, r) => point.x >= r.x && point.x <= r.x + r.w && point.y >= r.y && point.y <= r.y + r.h;
const holds = (outer, part) => outer.toLowerCase().includes(part.toLowerCase());
const interactive = (info) => INTERACTIVE.includes(info.type);

// The attributes that become text of an element, and the one that holds what a field holds.
const TEXTS = { ios: ['label', 'name', 'value', 'placeholderValue'], android: ['text', 'content-desc', 'hint', 'resource-id'] };
const CONTENT = { ios: 'value', android: 'text' };
const MASK = /^[\s*•●∙⦁·・]*$/;

// What a password field holds is taken out of every attribute before the tree is read, so that no later use
// of a name or an id can tell it: all of it from the field itself, from the others what is long enough to
// mean it. Only the content of the field stays, which is never shown: its length is told by it.
function hidePasswords(platform, nodes) {
  const held = new Map(); // node -> what it holds
  for (const node of nodes) {
    const a = node.attrs;
    if (platform === 'ios' ? node.tag !== 'XCUIElementTypeSecureTextField' : a.password !== 'true') continue;
    const value = a[CONTENT[platform]];
    const hint = platform === 'ios' ? a.placeholderValue : a.hint;
    if (value && value !== hint && a['showing-hint'] !== 'true' && !MASK.test(value)) held.set(node, value);
  }
  if (!held.size) return;
  // The longest first: a part of it must not leave the rest.
  const secrets = [...new Set(held.values())].sort((a, b) => b.length - a.length);
  for (const node of nodes) {
    const own = held.get(node);
    for (const name of TEXTS[platform]) {
      let value = node.attrs[name];
      if (!value || (own && name === CONTENT[platform])) continue;
      for (const secret of secrets) {
        if (secret === own || Array.from(secret).length >= 3) value = value === secret ? '' : value.split(secret).join('…');
      }
      node.attrs[name] = value;
    }
  }
}

// The id as Android tells it, with its package: it may be asked for by that too. It is never shown.
const wholly = (element, res) => Object.defineProperty(element, 'whole', { value: element.id && res && res.endsWith(element.id) ? res : '' });

// size is {width, height} of the screen in the units of the tree. keyboard, for Android, whose tree does not
// hold it: {top}, or true if it is open and nobody knows where.
// invisible: what an iPhone says cannot be seen, for a tree that does not tell. blind: take no notice of
// what the tree says about that, so that two kinds of read can be compared. ours: a tree of our own session, where
// only VISIBILITY counts. On the session of a client all counts that the tree calls invisible.
function parse(platform, xml, size, { keyboard = null, invisible = [], blind = false, ours = false } = {}) {
  const root = readXml(xml);
  const nodes = walk(root);
  const top = root.children[0];
  const found = findKeyboard(platform, nodes, size);
  let limit = found.top;
  if (limit === null && keyboard) limit = keyboard.top > 0 ? keyboard.top : Math.round(size.height * 0.5);
  const read = platform === 'ios' ? iosNode : androidNode;
  // The status bar is left out, unless there is nothing else: then the user looks at it.
  const others = platform === 'android' && nodes.some((n) => n.attrs.package && n.attrs.package !== 'com.android.systemui');
  // Told apart by what the tree says, before anything is taken out of it.
  const unseenNodes = new Set();
  if (platform === 'ios' && !blind && invisible.length) {
    // Two nodes may say the same, one of them invisible. As many are hidden as the phone told of, the first in
    // the tree first: what comes later is drawn on top.
    // By the name too; then without it what has a name that no node has: a name that is told in another way must
    // not make the invisible seen.
    const names = new Set(nodes.map((node) => node.attrs.name || ''));
    let left = invisible;
    for (const byName of [true, false]) {
      const unseen = new Map();
      for (const e of left) {
        const key = spotKey(e.type, e.label, e.rect.x, e.rect.y, e.rect.width, e.rect.height, byName ? e.name : undefined);
        unseen.set(key, [...(unseen.get(key) || []), e]);
      }
      for (const node of nodes) {
        if (unseenNodes.has(node)) continue;
        const a = node.attrs;
        const told = unseen.get(spotKey(node.tag, a.label, a.x, a.y, a.width, a.height, byName ? a.name || '' : undefined));
        if (told && told.pop()) unseenNodes.add(node);
      }
      left = [...unseen.values()].flat().filter((e) => !names.has(e.name));
    }
  }
  hidePasswords(platform, nodes);
  const infos = new Map(nodes.map((n) => [n, read(n)]));
  if (platform === 'ios') {
    for (const [node, info] of infos) {
      if (blind || (ours && !counts(info.raw, node.attrs))) info.hidden = false;
      else if (unseenNodes.has(node)) info.hidden = true;
    }
  }
  // How deep the tree of an iPhone goes, the Application being 1: a phone cuts it at a limit without saying so.
  const depths = new Map();
  let depth = 0;
  if (platform === 'ios') {
    for (const node of nodes) {
      const at = (depths.get(node.parent) || 0) + (node.tag.startsWith('XCUIElementType') ? 1 : 0);
      depths.set(node, at);
      depth = Math.max(depth, at);
    }
  }
  // How many nodes each one holds: they follow it.
  const sizes = new Map();
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const { parent } = nodes[i];
    sizes.set(parent, (sizes.get(parent) || 0) + (sizes.get(nodes[i]) || 0) + 1);
  }
  const below = (node) => walk(node).map((n) => infos.get(n));
  // An "Other" of an iPhone is guessed to be a touchable of its own if nothing in it says more than its name does.
  // Asked only of a named one: a screen has hundreds of nameless wrappers.
  const guessed = (node) => {
    const { raw, text } = infos.get(node);
    const r = raw === 'Other' && text ? rectOf(platform, node.attrs) : null;
    return !!r && r.w * r.h <= size.width * size.height * 0.4 && below(node).every((c) => !c.text || c.hidden || holds(text, c.text));
  };

  const elements = [];
  const blockers = []; // what takes a touch, in the order it is painted
  const paint = painted(root);
  const ids = []; // every node with an id of its own that meets the screen, also one without a line: for waiting only
  const screenArea = size.width * size.height;
  const seen = new Map(); // what an element says -> the elements that say it
  const quiet = new Set(); // elements that take no touch
  const order = new Map(nodes.map((n, i) => [n, i]));
  const up = (node) => (order.has(node.parent) ? order.get(node.parent) : -1);
  const state = new Map(); // node -> what its children inherit: {owner, modal, consumed, row}
  state.set(root, { owner: null, modal: false, consumed: new Set(), row: '' });
  const gone = new Set();
  const passed = new Map(); // control of an iPhone -> the ids of the wrappers that stood for it
  for (const [at, node] of nodes.entries()) {
    const from = state.get(node.parent);
    const info = infos.get(node);
    const modal = from.modal || info.modal;
    const next = { ...from, modal };
    state.set(node, next);
    // What is scrolled out of an iPhone list keeps its place in the tree, under a header or a bar. It is not seen
    // there and takes no touch. Android cuts the places itself.
    const { clip } = from;
    if (platform === 'ios' && info.scrollable) {
      const list = rectOf(platform, node.attrs);
      if (list.w > 0 && list.h > 0) next.clip = clip ? overlap(clip, list) : list;
    }
    // The page that an iPhone shows under a navigation bar follows the bar in the tree, in the same container.
    if (platform === 'ios' && info.raw === 'NavigationBar') {
      next.above = { from: at + (sizes.get(node) || 0), to: up(node) + (sizes.get(node.parent) || 0) };
    }
    const aside = found.skip.has(node) || (others && node.attrs.package === 'com.android.systemui');
    // Without an identifier an iPhone calls a node by its label, and the application by the name of the app:
    // neither is an id.
    const named = platform === 'android' || (info.res !== say(node.attrs.label) && info.raw !== 'Application');
    if (info.res && named && !info.hidden && !aside) {
      const r = rectOf(platform, node.attrs);
      // A tall one with only its top in view is there, too.
      if (r.w > 0 && r.h > 0 && r.x < size.width && r.y < size.height && r.x + r.w > 0 && r.y + r.h > 0) {
        // The ids of Android itself stay whole: the app did not give them.
        const id = platform === 'ios' || info.res.startsWith('android:id/') ? info.res : info.res.slice(info.res.indexOf('/') + 1);
        ids.push(wholly({ type: info.type, text: '', id, ...r, enabled: node.attrs.enabled !== 'false' }, info.res));
      }
    }
    if (aside || gone.has(node) || (platform === 'ios' && scrollBar(node))) continue;
    if (info.hidden || from.consumed.has(node)) continue;
    const rect = rectOf(platform, node.attrs);
    if (!(rect.w > 0 && rect.h > 0) || node === top && platform === 'android') continue;

    let { type, text } = info;
    let { checked } = info;
    let shape = rect;
    let of = '';
    const container = platform === 'ios' ? IOS_CONTAINERS.includes(info.raw) : info.scrollable;

    // A row: something to tap that is named by what is in it.
    const row = !text && !container && !info.scrollable && !FIELDS.includes(type) && !SWITCHES.includes(type)
      && (platform === 'ios' ? info.raw === 'Cell' || type === 'Button' : info.clickable)
      // A large one is the page or a sheet: its texts stay on their own.
      && rect.w * rect.h <= screenArea * 0.4;
    let ownParts = null;
    const merged = []; // the ids of what is merged into this one
    if (row) {
      const parts = [];
      const consumed = new Set();
      const named = platform === 'ios' && below(node).some((c) => interactive(c) && c.text && !c.hidden);
      if (!named) {
        // Not what is in something else that is tapped by itself.
        const stack = [...node.children];
        stack.reverse();
        while (stack.length) {
          const child = stack.pop();
          const c = infos.get(child);
          if (c.clickable || SWITCHES.includes(c.type) || FIELDS.includes(c.type) || c.scrollable) continue;
          // What a text shows as its value is one of the texts of the row too.
          const shows = c.hidden || c.type === 'Image' ? [] : [c.text, c.type === 'Text' && c.value].filter(Boolean);
          if (shows.length) {
            for (const one of shows) parts.push({ text: one, value: one !== c.text, ...rectOf(platform, child.attrs) });
            consumed.add(child);
            merged.push(c.id);
          }
          for (let i = child.children.length - 1; i >= 0; i -= 1) stack.push(child.children[i]);
        }
      }
      if (parts.length) {
        type = 'Row';
        text = say([...new Set(parts.map((part) => part.text))].join(', '));
        ownParts = parts;
        next.consumed = new Set([...from.consumed, ...consumed]);
        next.row = text;
      }
    }

    const wrappers = passed.get(node) || [];
    if (platform === 'ios' && info.raw === 'Other') {
      if (!guessed(node)) text = '';
      else {
        // That it takes touches is only a guess, and a wrong one around a real control of its name, or around
        // another such guess of its name: then it is nothing itself, and what is inside answers to its id.
        const controls = walk(node).filter((n) => {
          const c = infos.get(n);
          const r = rectOf(platform, n.attrs);
          return (interactive(c) || guessed(n)) && c.text === text && !c.hidden && r.w > 0 && r.h > 0;
        });
        if (controls.length) {
          for (const n of controls) passed.set(n, [...(passed.get(n) || []), info.id]);
          continue;
        }
        type = 'Button';
      }
    }
    if (container) text = '';
    if (SWITCHES.includes(type)) {
      // An iPhone switch holds the knob as a second switch: that is where a tap works.
      const knob = platform === 'ios' && walk(node).find((n) => SWITCHES.includes(infos.get(n).type) && !infos.get(n).text);
      if (knob) {
        shape = rectOf(platform, knob.attrs);
        for (const n of walk(node)) gone.add(n);
      }
      if (!text) of = from.row;
    }

    const takes = platform === 'android' ? node.attrs.clickable === 'true'
      // A button that is listed as a row, for want of a name of its own, takes them all the same.
      : INTERACTIVE.includes(type) || INTERACTIVE.includes(info.type) || (IOS_BARS.includes(info.raw) && rect.h < size.height / 4);
    const enabled = node.attrs.enabled !== 'false';
    const end = at + (sizes.get(node) || 0);
    const self = { at, end, ...shape, text, id: info.id, type, value: info.value, checked, enabled };
    if (takes) blockers.push({ ...self, name: text || info.id || type, modal, clip, paint: paint.get(node) });

    // What a field shows inside itself is its content. What takes a touch there is a thing of its own, like the
    // icon that shows a password, unless it is called what the field holds.
    if (FIELDS.includes(type)) {
      const holdsNow = info.filled ? say(info.held) : '';
      for (const n of walk(node)) {
        const c = infos.get(n);
        const own = platform === 'android' && c.clickable;
        if (FIELDS.includes(c.type) || (holdsNow && c.text === holdsNow) || (['Text', 'Image'].includes(c.type) && !own)) gone.add(n);
      }
    }

    // What only repeats the name of the thing it is in: that one is called by it too.
    const { owner } = from;
    let replaced = null;
    // What takes touches is left out of the list only if the touch cannot tell it from what stays.
    const spare = owner && (!takes || oneThing(owner, self));
    if (owner && text) {
      const value = type === 'Text' ? info.value : '';
      if (spare && (type === 'Text' || type === 'Image') && holds(owner.text, text) && holds(owner.text, value)) {
        if (type === 'Text') for (const one of [text, value]) if (one) (owner.parts || (owner.parts = [])).push({ text: one, value: one === value, ...rect });
        alias(owner, info.id, ...wrappers);
        continue;
      }
      if (spare && type === owner.type && text === owner.text && inside(centre(rect), owner)) {
        alias(owner, info.id, ...wrappers);
        continue;
      }
      // An iPhone cell and the button, switch or slider in it that have one name are one thing.
      if (platform === 'ios' && owner.type === 'Row' && INTERACTIVE.includes(type) && text === owner.text) {
        const i = elements.indexOf(owner);
        if (i >= 0) [replaced] = elements.splice(i, 1);
      }
    }
    if (spare && type === 'Image') {
      alias(owner, info.id, ...wrappers);
      continue;
    }

    // On the home screen of an iPhone: the place of the name under an icon. It has only an identifier, and a touch
    // there is one of the icon.
    if (from.icon && info.raw === 'Other' && !text && !info.value) {
      alias(from.icon, info.id, ...wrappers);
      continue;
    }

    const scrollable = info.scrollable;
    // An id alone names a wrapper, unless it is tapped and is not most of the screen. An iPhone "Other" with an
    // identifier is found by it only if nothing in it says more: around texts of its own it has no line.
    const lone = () => platform === 'ios' && info.raw === 'Other' && below(node).every((c) => !c.text || c.hidden || holds(info.id, c.text));
    const known = text || info.value || (info.id && rect.w * rect.h <= screenArea * 0.4 && (info.clickable || lone()));
    const small = rect.w * rect.h < size.width * size.height / 8;
    // A button without any name. An iPhone does not say what takes touches, but an "Other" that it counts as one thing
    // for its user (accessible) is one, like an icon, or a wrapper that hides the field in it. It can be tapped by x,y, so not one that is scrolled out of its list.
    const bare = platform === 'android' ? info.clickable && small && !walk(node).some((n) => infos.get(n).text)
      : info.raw === 'Other' && node.attrs.accessible === 'true' && !info.hidden && !owner && (!clip || inside(centre(rect), clip)) && rect.w * rect.h <= screenArea * 0.4
        && !walk(node).some((n) => infos.get(n).text || infos.get(n).id);
    if (!(scrollable || INTERACTIVE.includes(type) || (known && !container && type !== 'Image') || (type === 'Image' && (text || takes)) || (bare && !container))) continue;

    const c = centre(shape);
    const offscreen = c.x < 0 || c.y < 0 || c.x >= size.width || c.y >= size.height;
    const element = { type, text, id: info.id, ...shape, enabled, checked,
      focused: !!info.focused, secure: info.secure, scrollable, modal, covered: limit !== null && c.y >= limit, offscreen, at, end };
    if (from.above) element.above = from.above;
    if (clip) element.clip = clip;
    if (info.value) element.value = info.value;
    if (FIELDS.includes(type)) {
      element.filled = info.filled;
      element.chars = info.chars;
      // Not enumerable: it is never shown and never copied.
      Object.defineProperty(element, 'held', { value: info.held });
    }
    wholly(element, info.res);
    if (ownParts) element.parts = ownParts;
    if (of) element.of = of;
    alias(element, ...merged, ...wrappers, ...(replaced ? [replaced.id, ...(replaced.aliases || [])] : []));
    // Drawn twice in the tree, one thing on the screen: proven by oneThing, or neither takes a touch and
    // then they are only shown as one.
    const still = !takes && type !== 'Row' && !INTERACTIVE.includes(type);
    // What is in a dialog is never one with the page under it.
    const says = [modal, type, text || (info.raw === 'Other' ? info.id : ''), element.value || ''].join('\u0000');
    const twins = seen.get(says) || [];
    const drawn = twins.find((other) => near(centre(other), c) && ((still && quiet.has(other)) || oneThing(other, element)));
    if (drawn) {
      alias(drawn, element.id, ...(element.aliases || []));
      continue;
    }
    if (still) quiet.add(element);
    seen.set(says, [...twins, element]);
    elements.push(element);
    if (text && (INTERACTIVE.includes(type) || type === 'Row')) next.owner = element;
    // Not a widget: what is in it may be of more than one thing.
    if (text && info.raw === 'Icon' && rect.w <= 110 && rect.h <= 130) next.icon = element;
  }
  blockers.sort((a, b) => a.paint - b.paint);
  elements.ids = ids;
  mergeForms(elements, blockers);
  // Behind a dialog nothing can be tapped.
  if (elements.some((e) => e.modal && !e.offscreen)) for (const e of elements) if (!e.modal) e.covered = true;
  // No two fields are merged above unless one is in the other, and that one was left out: these are all that
  // are seen, also those off the screen. What is decided about the focus is decided by them.
  elements.fields = elements.filter((e) => FIELDS.includes(e.type));
  elements.keyboard = limit === null ? null : { top: limit };
  elements.moving = Boolean(found.moving);
  elements.size = size;
  elements.depth = depth;
  elements.blockers = blockers;
  // The place of the window of Android, if it does not fill the screen: a dialog, or one that is on its way.
  const [window] = platform === 'android' && top ? top.children : [];
  const place = window && rectOf(platform, window.attrs);
  elements.window = place && !(place.x === 0 && place.y === 0 && place.w === size.width && place.h === size.height)
    ? [place.x, place.y, place.w, place.h].join() : null;
  // The packages in the raw tree of Android, but for the keyboard: whose screen it is.
  elements.packages = platform === 'android' ? [...new Set(nodes.map((n) => n.attrs.package).filter((name) => name && !KEYBOARD_PACKAGE.test(name)))] : [];
  elements.dismiss = platform === 'ios' && limit !== null && found.frame ? closer(nodes, infos, found) : null;
  // The app that the tree of an iPhone is of. Right after a change of apps it can still be the old one.
  const application = platform === 'ios' && nodes.find((n) => n.tag === 'XCUIElementTypeApplication');
  elements.app = (application && application.attrs.bundleId) || '';
  return elements;
}

// One card is at times in the tree twice, as "Today" and as "Today, Tuesday, ...", one in the other: the
// longer one stays, and is still called by the shorter.
function mergeForms(elements, blockers) {
  for (let i = elements.length - 1; i >= 0; i -= 1) {
    const short = elements[i];
    if (!card(short) || !short.text) continue;
    const takes = blockers.some((b) => b.at === short.at);
    const long = elements.find((e) => card(e) && longer(e.text, short.text) && (within(e, short) || within(short, e))
      && (takes ? oneThing(e, short) : samePlaceForms(e, short)));
    if (!long) continue;
    long.parts = [...(long.parts || []), { text: short.text, x: short.x, y: short.y, w: short.w, h: short.h }];
    alias(long, short.id, ...(short.aliases || []));
    elements.splice(i, 1);
  }
}

// The button that closes the keyboard of an iPhone: {x, y, name}, or null. Only one of the keys, of the bar
// above them or of a toolbar that sits right on them: never another button of the app. It may be the Return
// key with the word "Done", which can also send a form.
function closer(nodes, infos, { frame, keys }) {
  const own = new Set([frame, ...walk(frame)]);
  for (const node of nodes) {
    if (node.tag !== 'XCUIElementTypeToolbar') continue;
    const r = rectOf('ios', node.attrs);
    if (r.h > 0 && r.h <= 100 && r.y + r.h >= keys.y - 60 && r.y + r.h <= keys.y + 8) for (const n of walk(node)) own.add(n);
  }
  for (const node of nodes) {
    if (!own.has(node) || !/^XCUIElementType(Button|Key)$/.test(node.tag) || infos.get(node).hidden) continue;
    const rect = rectOf('ios', node.attrs);
    const c = centre(rect);
    if (!(rect.w > 0 && rect.h > 0) || c.y < keys.y - 70) continue;
    const name = node.attrs.label || node.attrs.name || '';
    if (CLOSES.test(name) || CLOSES_ID.test(node.attrs.name || '')) return { ...c, name: say(name) };
  }
  return null;
}

// A text of the app cannot end its quotes and imitate what follows.
const quoted = (text) => `"${clean(text, 80).replace(/[\\"]/g, '\\$&')}"`;
const plainId = (id) => (/^[\w.:/-]+$/.test(id) ? clean(id, 80) : quoted(id));
// Without a name, a value or an id there is nothing to say about a list or a wrapper.
const listed = (e) => !e.offscreen && !(e.scrollable && !e.text && !e.value);

// What a field holds, as a line says it. Of a password only how long it is.
function content(e) {
  if (!e.filled) return 'empty';
  if (e.type === 'SecureField' || e.secure || !e.held) return `filled, ${e.chars} characters`;
  const all = Array.from(clean(e.held, TEXT_MAX));
  return `= ${quoted(all.slice(0, VALUE_MAX).join(''))}${all.length > VALUE_MAX ? ` (${e.chars} characters)` : ''}`;
}

function line(e) {
  const c = centre(e);
  const parts = [e.type];
  if (e.text) parts.push(quoted(e.text));
  if (e.value) parts.push(`= ${quoted(e.value)}`);
  if (e.of) parts.push(`of ${quoted(e.of)}`);
  if (e.id && e.id !== e.text) parts.push(`id=${plainId(e.id)}`);
  parts.push(`@${c.x},${c.y}`);
  if (e.filled !== undefined) parts.push(content(e));
  if (e.checked !== undefined) parts.push(e.checked ? 'on' : 'off');
  if (e.focused) parts.push('focused');
  if (!e.enabled) parts.push('disabled');
  if (e.modal) parts.push('(dialog)');
  if (e.covered) parts.push('(covered)');
  return parts.join(' ');
}

// At most limit lines, and the number of those that were left out.
function format(elements, limit = 80) {
  const all = elements.filter(listed);
  const lines = all.slice(0, limit).map(line);
  if (all.length > limit) lines.push(`(${all.length - limit} more elements not shown)`);
  return lines;
}

const normal = (text) => String(text).replace(/\s+/g, ' ').trim();
// What an element is called: its name and, of a row, its own texts; or its id, whole and after the last "/".
// Of an id of Android itself only the whole counts. aliased: also the ids of what is merged into it. Those are
// for looking only.
const namesOf = (e, by, aliased) => (by === 'text' ? [e.text, ...(e.parts || []).filter((part) => !part.value).map((part) => part.text)]
  : [e.id, e.whole, ...((aliased && e.aliases) || [])].filter(Boolean).flatMap((id) => (id.startsWith('android:id/') ? [id] : [id, id.slice(id.lastIndexOf('/') + 1)]))).filter(Boolean).map(normal);
// What it shows as a value: a text its own, a row those of its texts.
const valuesOf = (e) => [e.type === 'Text' && e.value, ...(e.parts || []).filter((part) => part.value).map((part) => part.text)]
  .filter(Boolean).map(normal);
const asked = ({ text, id }) => (text !== undefined ? { by: 'text', wanted: normal(text) } : { by: 'id', wanted: normal(id) });
// Last, a long name as a list shows it: cut, with "…" at its end.
const equals = [(name, wanted) => name === wanted, (name, wanted) => name.toLowerCase() === wanted.toLowerCase(),
  (name, wanted) => wanted.endsWith('…') && clean(name, 80) === wanted];

// Of those that are called the same, one for each thing that a touch can tell apart: matches are one if their
// taps go to the same receiver, and that is one of them or they lie on each other. Two texts in one large thing
// that takes the touch are two. A text that takes no touch and lies on a match that does is that one.
// Without the blockers of a whole screen nothing is known of receivers: all are given.
function targets(screen, matches) {
  if (!screen.blockers) return matches;
  const groups = new Map(); // receiver -> the matches whose tap it takes
  // The smallest first: it is the one that reacts.
  for (const e of [...matches].sort((a, b) => a.w * a.h - b.w * b.h)) {
    const tap = touch(screen, e, e);
    const under = receiver(screen, e, centre(e));
    const onMatch = under && !takes(screen, e) && matches.some((m) => m.at === under.at);
    let hit = onMatch ? under : tap.to;
    // Under the keyboard or off the screen there is no point to try: the centre says whose it would be.
    if (!hit && under && good(screen, e, under)) hit = under;
    const key = hit ? hit.at : e.at;
    groups.set(key, [...(groups.get(key) || []), e]);
  }
  const kept = [...groups].flatMap(([key, group]) => {
    if (matches.some((m) => m.at === key)) return group.filter((e) => e.at === key);
    return group.every((a) => group.every((b) => inside(centre(a), b))) ? group.slice(0, 1) : group;
  });
  return matches.filter((e) => kept.includes(e));
}

// The elements whose name EQUALS what is asked. The same case before any case, and in each, what can be
// tapped before what is hidden, which only tells why it cannot be.
function named(elements, query, aliased) {
  const { by, wanted } = asked(query);
  if (!wanted) return [];
  const visible = (e) => !e.offscreen && !e.covered;
  for (const equal of equals) {
    for (const pool of [elements.filter(visible), elements.filter((e) => !visible(e))]) {
      const matches = pool.filter((e) => namesOf(e, by, aliased).some((name) => equal(name, wanted)));
      if (matches.length) return matches;
    }
  }
  return [];
}

// Only these may be acted on.
const find = (elements, query) => targets(elements, named(elements, query));

// Those that only contain it: to be told about, never to be tapped.
function partial(elements, query) {
  const { by, wanted } = asked(query);
  const lower = wanted.toLowerCase();
  return wanted ? elements.filter((e) => namesOf(e, by, true).some((name) => name.toLowerCase().includes(lower))) : [];
}

// For looking only (waiting, scrolling to): equal, or a part that is whole words. Here what a text shows as
// its value counts too, and comes first: it is no name, so nothing is tapped or typed into by it.
function look(elements, query) {
  const { by, wanted } = asked(query);
  const words = new RegExp(`(?<![\\p{L}\\p{N}])${wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu');
  const shows = by === 'text' && wanted ? elements.filter((e) => valuesOf(e).some((value) => words.test(value) || equals[2](value, wanted))) : [];
  let called = named(elements, query, true);
  if (!called.length) called = partial(elements, query).filter((e) => namesOf(e, by, true).some((name) => words.test(name)));
  return [...new Set([...shows, ...called])];
}

// The part of an element that the query names: its own text in a row, else all of it.
function spot(element, query) {
  const { by, wanted } = asked(query);
  if (by !== 'text') return element;
  for (const equal of equals) {
    const part = (element.parts || []).find((one) => equal(normal(one.text), wanted));
    if (part) return part;
  }
  return element;
}

const fills = (b, e) => b.x <= e.x && b.y <= e.y && b.x + b.w >= e.x + e.w && b.y + b.h >= e.y + e.h;

// A nameless thing in an element that has no id is taken for a wrapper of it only if it is at least half as
// large: a smaller one is an icon with a job of its own, and there is room beside it.
const wraps = (b, e) => 2 * b.w * b.h >= e.w * e.h;

// How far a phone may round one and the same place apart.
const near = (a, b) => ['x', 'y', 'w', 'h'].every((key) => Math.abs((a[key] || 0) - (b[key] || 0)) <= 1);

const card = (e) => e.type === 'Row' || e.type === 'Button';
const longer = (a, b) => a.length > b.length && a.startsWith(b) && !/[\p{L}\p{N}]/u.test(a[b.length]);
// Of two forms of a card that take no touch themselves: in one place, and of a size. A small row in a card
// whose name starts the same way is none.
function samePlaceForms(long, short) {
  const [c, d] = [centre(short), centre(long)];
  return Math.abs(d.x - c.x) <= 4 && Math.abs(d.y - c.y) <= 4 && 4 * short.w * short.h >= long.w * long.h;
}

const within = (inner, outer) => inner.at > outer.at && inner.at <= outer.end;

// Has what is inside no job of its own? What fills the outer takes every touch of it: there is no other way
// to reach it. Else a switch or a field has its own, also without a name, and so has what has another name
// or an id of its own, or is small, like an icon.
const noJob = (outer, inner) => fills(inner, outer) || (!SWITCHES.includes(inner.type) && !FIELDS.includes(inner.type)
  && (!inner.text || inner.text === outer.text) && (!inner.id || inner.id === outer.id) && wraps(inner, outer));

// Two that the phone tells exactly alike: the touch cannot differ. Asked only of two of which neither is in
// the other. Of two fields one would get the text.
const twins = (a, b) => !FIELDS.includes(a.type)
  && ['type', 'text', 'id', 'value', 'checked', 'enabled'].every((key) => (a[key] ?? '') === (b[key] ?? '')) && near(a, b);

// May one of the two be left out, or be taken for the other? Only the tree can prove it: an equal size, or an
// equal name somewhere else, proves nothing. A name is the text that is seen, never the id or the type.
function oneThing(a, b) {
  const [outer, inner] = a.at < b.at ? [a, b] : [b, a];
  return within(inner, outer) ? noJob(outer, inner) : twins(a, b);
}

const samePlace = (a, b) => inside(centre(a), b) || inside(centre(b), a);
// A name that is missing on one side says nothing: a placeholder comes and goes.
const alike = (a, b) => !a || !b || a === b;

// Is the field of "now" the one of "before"? Each is {field, fields, element}: a field, all that were seen
// with it, and of an iPhone the WebDriver element. Proven by that element. Else the names must be alike and
// the ids equal, and then: by an id that no other field has, else by type and place, if no other field could
// be meant. One that stands at its own place elsewhere both times is not meant.
function sameField(before, now) {
  if (before.element && before.element === now.element) return true;
  const [a, b] = [before.field, now.field];
  if (!a || !b || a.id !== b.id || !alike(a.text, b.text)) return false;
  const name = a.text || b.text;
  const kin = (f) => f.id === a.id && (!!a.id || f.type === a.type) && alike(f.text, name);
  const others = (side) => side.fields.filter((f) => f !== side.field && kin(f));
  const stayed = (f, there) => !samePlace(f, a) && !samePlace(f, b) && others(there).some((g) => g.type === f.type && samePlace(f, g));
  const rest = [...others(before).map((f) => [f, now]), ...others(now).map((f) => [f, before])];
  if (rest.some(([f, there]) => !stayed(f, there))) return false;
  if (a.id && !rest.length) return true;
  return a.type === b.type && samePlace(a, b);
}

// Could "f" still be the field "a"? Asked before another field is taken in its stead.
const mayBe = (a, f) => (a.id ? f.id === a.id : !f.id && f.type === a.type && samePlace(a, f) && alike(a.text, f.text));

// What takes the touch at a point: of the nodes that take touches the one that is painted last there. For a
// target in a dialog only those of the dialog count, and for a button of a navigation bar not the page of
// that bar: it comes later in the tree, but lies under the bar.
const over = (target, b) => (!target.modal || b.modal) && !(target.above && b.at > target.above.from && b.at <= target.above.to);
// Is this point of an element scrolled out of the list it is in?
const cut = (e, point) => !!e.clip && !inside(point, e.clip);
const receiver = (screen, target, point) => screen.blockers.findLast((b) => inside(point, b) && !cut(b, point) && over(target, b));
const takes = (screen, e) => screen.blockers.some((b) => b.at === e.at);

// May the tap meant for the target go to "hit" (undefined: nothing takes it)?
function good(screen, target, hit) {
  if (hit && hit.at === target.at) return true;
  // What takes no touch itself is tapped through the nearest thing around it that does.
  if (!takes(screen, target) && hit === screen.blockers.findLast((b) => within(target, b) && over(target, b))) return true;
  if (!hit || within(target, hit)) return false;
  return within(hit, target) ? noJob(target, hit) : twins(target, hit);
}

// A point of "rect" whose touch reaches the target, {x, y, to}, or {by} with what is in the way.
function touch(screen, target, rect) {
  const { size, keyboard } = screen;
  let by = null;
  let away = false;
  for (const fy of [0.5, 0.15, 0.85]) {
    for (const fx of [0.5, 0.15, 0.85]) {
      const at = { x: Math.round(rect.x + rect.w * fx), y: Math.round(rect.y + rect.h * fy) };
      if (at.x < 0 || at.y < 0 || at.x >= size.width || at.y >= size.height) continue;
      if (keyboard && at.y >= keyboard.top) { by = by || 'the keyboard'; continue; }
      if (cut(target, at)) { away = true; continue; }
      const hit = receiver(screen, target, at);
      if (good(screen, target, hit)) return { ...at, to: hit };
      by = by || (hit && hit.name);
    }
  }
  return { by: by || (away ? 'the edge of its list' : 'the edge of the screen') };
}

// Where to tap the element so that the touch reaches it: {x, y}, or {by} with what is in the way.
function reach(elements, element, rect = element) {
  const { to, ...at } = touch(elements, element, rect);
  return at;
}

module.exports = { VISIBILITY, parse, sizeOf, listed, format, named, find, partial, look, spot, reach, line, centre, keyboardTop, readXml, sameField, samePlace, mayBe, FIELDS };
