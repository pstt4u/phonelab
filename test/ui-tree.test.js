// The screen list, on small trees of the shapes that the phones give.
const test = require('node:test');
const assert = require('node:assert');
const { parse, format, find, partial, look, keyboardTop, spot, named } = require('../lib/ui-tree');

const PHONE = { width: 390, height: 844 };
const DROID = { width: 1080, height: 2340 };

const ios = (tag, attrs, inner = '') => `<XCUIElementType${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ')}>${inner}</XCUIElementType${tag}>`;
const at = (x, y, width, height) => ({ x, y, width, height });
const app = (inner) => `<?xml version="1.0" encoding="UTF-8"?><AppiumAUT>${ios('Application', { name: 'Shop', ...at(0, 0, 390, 844) }, inner)}</AppiumAUT>`;

const droid = (cls, bounds, attrs = {}, inner = '') => `<android.widget.${cls} class="android.widget.${cls}" package="${attrs.package || 'com.shop'}" bounds="${bounds}" ${
  Object.entries(attrs).filter(([k]) => k !== 'package').map(([k, v]) => `${k}="${v}"`).join(' ')}>${inner}</android.widget.${cls}>`;
const hierarchy = (inner) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy width="1080" height="2340">${inner}</hierarchy>`;

test('iPhone: repeats, wrappers, hidden and far away elements are not listed', () => {
  const xml = app(ios('Window', at(0, 0, 390, 844), ios('Other', at(0, 0, 390, 844), [
    ios('Cell', at(16, 100, 358, 52), ios('Other', at(16, 100, 358, 52), ios('Button', { name: 'General, more', label: 'General, more', ...at(16, 100, 358, 52) },
      ios('StaticText', { label: 'General', ...at(70, 115, 80, 22) }) + ios('Image', { name: 'chevron', ...at(340, 120, 8, 12) })))),
    ios('Cell', at(16, 160, 358, 52), ios('StaticText', { label: 'Version', ...at(30, 175, 80, 22) }) + ios('StaticText', { label: '18 &amp; &#x41;', ...at(280, 175, 60, 22) })),
    ios('Switch', { name: 'com.shop.air', label: 'Airplane', value: '1', ...at(16, 220, 358, 52) }, ios('Switch', { value: '1', ...at(293, 232, 63, 28) })),
    ios('StaticText', { label: 'Far above', ...at(20, -900, 100, 20) }),
    ios('StaticText', { label: 'Invisible', visible: 'false', ...at(20, 300, 100, 20) }),
    ios('StaticText', { label: 'Nothing', ...at(20, 320, 0, 0) }),
  ].join(''))));
  const elements = parse('ios', xml, PHONE);
  assert.deepStrictEqual(format(elements), [
    'Button "General, more" @195,126',
    'Row "Version, 18 & A" @195,186',
    'Switch "Airplane" id=com.shop.air @325,246 on',
  ]);
  assert.strictEqual(find(elements, { text: 'Far above' })[0].offscreen, true);
});

test('iPhone: a field shows its value, a secure one only how long it is', () => {
  const xml = app(ios('TextField', { label: 'Email', value: 'a@b.co', ...at(20, 100, 300, 40) })
    + ios('SecureTextField', { value: '•••••', placeholderValue: 'Password', ...at(20, 160, 300, 40) })
    + ios('SecureTextField', { label: 'topsecret', value: 'topsecret', placeholderValue: 'PIN', ...at(20, 220, 300, 40) })
    + ios('SecureTextField', { value: 'Code', placeholderValue: 'Code', ...at(20, 280, 300, 40) }));
  const elements = parse('ios', xml, PHONE);
  assert.deepStrictEqual(format(elements), [
    'Field "Email" @170,120 = "a@b.co"', 'SecureField "Password" @170,180 filled, 5 characters', 'SecureField "PIN" @170,240 filled, 9 characters', 'SecureField "Code" @170,300 empty',
  ]);
  assert.ok(!JSON.stringify(elements).match(/topsecret|•/));
});

test('Android: a password is never kept, a hint is not a value', () => {
  const xml = hierarchy(droid('EditText', '[0,100][500,200]', { text: 'hunter2', password: 'true', 'content-desc': 'Password' })
    + droid('EditText', '[0,300][500,400]', { text: 'Email', hint: 'Email', 'showing-hint': 'true' }));
  const elements = parse('android', xml, DROID);
  assert.deepStrictEqual(format(elements), ['SecureField "Password" @250,150 filled, 7 characters', 'Field "Email" @250,350 empty']);
  assert.ok(!JSON.stringify(elements).includes('hunter2'));
});

test('Android: a row is named by its texts, its switch keeps its own state', () => {
  const xml = hierarchy(droid('FrameLayout', '[0,0][1080,2340]', {}, droid('LinearLayout', '[0,0][1080,200]', { clickable: 'true' },
    droid('TextView', '[50,20][500,90]', { text: 'Wi-Fi', 'resource-id': 'android:id/title' })
    + droid('TextView', '[50,100][500,160]', { text: 'Home net' })
    + droid('Switch', '[900,70][1000,130]', { clickable: 'true', checkable: 'true', checked: 'true' }))
    + droid('LinearLayout', '[0,300][1080,400]', { 'resource-id': 'com.shop:id/wrapper' })));
  const elements = parse('android', xml, DROID);
  assert.deepStrictEqual(format(elements), ['Row "Wi-Fi, Home net" @540,100', 'Switch of "Wi-Fi, Home net" @950,100 on']);
  assert.strictEqual(find(elements, { text: 'wi-fi' }).length, 1);
});

const keys = ios('Window', at(0, 0, 390, 844), ios('Other', at(0, 543, 390, 301), ios('Keyboard', at(0, 560, 390, 226),
  ios('Key', { label: 'q', ...at(4, 567, 39, 54) })) + ios('Button', { label: 'Dictate', ...at(300, 790, 40, 40) })));

test('the keyboard is not listed, what is under it is covered', () => {
  const xml = app(ios('Window', at(0, 0, 390, 844), ios('Button', { label: 'Up', ...at(20, 100, 100, 40) }) + ios('Button', { label: 'Down', ...at(20, 600, 100, 40) })) + keys);
  const elements = parse('ios', xml, PHONE);
  assert.deepStrictEqual(elements.keyboard, { top: 543 });
  assert.deepStrictEqual(format(elements), ['Button "Up" @70,120', 'Button "Down" @70,620 (covered)']);

  const main = droid('Button', '[0,2000][500,2100]', { text: 'Send', clickable: 'true' });
  const board = droid('FrameLayout', '[0,1332][1080,2340]', { package: 'com.samsung.android.honeyboard' }, droid('TextView', '[0,1400][100,1500]', { text: 'q', package: 'com.samsung.android.honeyboard' }));
  assert.strictEqual(keyboardTop('android', hierarchy(main + board), DROID), 1332);
  assert.deepStrictEqual(format(parse('android', hierarchy(main), DROID, { keyboard: { top: 1332 } })), ['Button "Send" @250,2050 (covered)']);
  // Nobody knows where it is: the lower half counts.
  assert.ok(parse('android', hierarchy(main), DROID, { keyboard: true })[0].covered);
  assert.deepStrictEqual(format(parse('android', hierarchy(main + board), DROID)), ['Button "Send" @250,2050 (covered)']);
});

test('behind a dialog nothing can be tapped', () => {
  const xml = app(ios('Button', { label: 'Buy', ...at(20, 100, 100, 40) })
    + ios('Alert', { label: 'Sure?', ...at(50, 300, 290, 200) }, ios('Button', { label: 'OK', ...at(60, 450, 100, 40) })));
  assert.deepStrictEqual(format(parse('ios', xml, PHONE)), ['Button "Buy" @70,120 (covered)', 'Button "OK" @110,470 (dialog)']);
});

test('a dialog that repeats what lies exactly under it keeps its own button and text', () => {
  const same = ios('Button', { label: 'OK', ...at(60, 450, 100, 40) }) + ios('StaticText', { label: 'Sure?', ...at(60, 320, 200, 20) });
  const xml = app(ios('Other', at(0, 0, 390, 844), same)
    + ios('Alert', { label: 'Sure?', ...at(50, 300, 290, 200) }, same + ios('Button', { label: 'No', ...at(180, 450, 100, 40) })));
  const elements = parse('ios', xml, PHONE);
  assert.deepStrictEqual(format(elements).filter((line) => /OK|Sure/.test(line)).sort(), ['Button "OK" @110,470 (covered)',
    'Button "OK" @110,470 (dialog)', 'Text "Sure?" @160,330 (covered)', 'Text "Sure?" @160,330 (dialog)']);
  const [ok, ...others] = find(elements, { text: 'OK' });
  assert.deepStrictEqual([ok.modal, ok.covered, others.length], [true, false, 0]);
  assert.deepStrictEqual(reach(elements, ok), { x: 110, y: 470 });
});

test('find: equal only, same case before any case; one target counts once', () => {
  const xml = app(['Log in', 'log in', 'Log in with Google'].map((label, i) => ios('Button', { label, name: `b${i}`, ...at(20, 100 + i * 60, 200, 40) })).join('')
    + ios('Button', { label: 'Pay', ...at(20, 400, 200, 40) }, ios('Link', { label: 'Pay', ...at(20, 400, 200, 40) })));
  const elements = parse('ios', xml, PHONE);
  assert.deepStrictEqual(find(elements, { text: 'Log in' }).map((e) => e.id), ['b0']);
  assert.deepStrictEqual(find(elements, { text: 'LOG IN' }).map((e) => e.id), ['b0', 'b1']);
  assert.deepStrictEqual(find(elements, { text: 'google' }), []);
  assert.strictEqual(partial(elements, { text: 'google' }).length, 1);
  assert.strictEqual(look(elements, { text: 'with google' }).length, 1);
  assert.deepStrictEqual(look(elements, { text: 'goo' }), []);
  assert.strictEqual(find(elements, { text: 'Pay' }).length, 1);
  assert.deepStrictEqual(find(elements, { id: 'b2' }).map((e) => e.text), ['Log in with Google']);
  assert.deepStrictEqual(find(elements, { text: 'nothing' }), []);
});

test('a very deep tree and a long list: no overflow, a limit that says what was left out', () => {
  const deep = 30000;
  const xml = app(`${'<XCUIElementTypeOther x="0" y="0" width="390" height="844">'.repeat(deep)}${ios('Button', { label: 'a > b', ...at(10, 10, 50, 20) })}${'</XCUIElementTypeOther>'.repeat(deep)}`);
  assert.deepStrictEqual(format(parse('ios', xml, PHONE)), ['Button "a > b" @35,20']);
  const many = app(Array.from({ length: 120 }, (_, i) => ios('Button', { label: `n${i}`, ...at(10, i * 5, 50, 4) })).join(''));
  const lines = format(parse('ios', many, PHONE), 80);
  assert.strictEqual(lines.length, 81);
  assert.strictEqual(lines[80], '(40 more elements not shown)');
});

test('control characters of others do not break the lines', () => {
  const xml = app(ios('Button', { label: 'a&#10;b‮c', ...at(10, 10, 50, 20) }));
  assert.deepStrictEqual(format(parse('ios', xml, PHONE)), ['Button "a b c" @35,20']);
});

test('iPhone: an image without a label is not named after its file', () => {
  const xml = app(ios('Image', { name: 'chevron.forward', ...at(340, 100, 10, 12) }) + ios('Image', { name: 'logo', label: 'Shop', ...at(20, 100, 40, 40) }));
  assert.deepStrictEqual(format(parse('ios', xml, PHONE)), ['Image "Shop" id=logo @40,120']);
});

test('a text of an iPhone that is called something else than what it shows tells both', () => {
  const text = (label, value) => `<XCUIElementTypeStaticText type="XCUIElementTypeStaticText" value="${value}" name="${label}" label="${label}" enabled="true" visible="true" x="20" y="100" width="200" height="48"/>`;
  const lines = (node) => format(parse('ios', `<XCUIElementTypeApplication type="XCUIElementTypeApplication" name="Calc" label="Calc" x="0" y="0" width="390" height="844">${node}</XCUIElementTypeApplication>`, { width: 390, height: 844 }));
  assert.deepStrictEqual(lines(text('Result', '42')), ['Text "Result" = "42" @120,124']);
  assert.deepStrictEqual(lines(text('Total', 'Total')), ['Text "Total" @120,124']);
});

test('F9: a button of the app far above the keys does not close the keyboard', () => {
  const at = (y) => `<AppiumAUT><XCUIElementTypeApplication x="0" y="0" width="390" height="844"><XCUIElementTypeWindow x="0" y="0" width="390" height="844"><XCUIElementTypeOther x="0" y="400" width="390" height="444">`
    + `<XCUIElementTypeButton name="Done" label="Done" x="300" y="${y}" width="80" height="36"/><XCUIElementTypeKeyboard x="0" y="560" width="390" height="226"></XCUIElementTypeKeyboard>`
    + `</XCUIElementTypeOther></XCUIElementTypeWindow></XCUIElementTypeApplication></AppiumAUT>`;
  const size = { width: 390, height: 844 };
  assert.strictEqual(parse('ios', at(440), size).dismiss, null);
  assert.strictEqual(parse('ios', at(520), size).dismiss.name, 'Done');
});

const { reach } = require('../lib/ui-tree');

// Where a tap on the element that is called so would go: a point, or {by} with what is in the way.
const tapAt = (elements, query) => reach(elements, find(elements, query)[0]);
const view = (bounds, attrs = {}, inner = '') => droid('View', bounds, attrs, inner);

test('A1: fields beside each other are never one, whatever their ids; a field in a field is part of it', () => {
  const field = (id, inner = '') => ios('TextField', { label: 'Email', ...(id && { name: id }), ...at(20, 100, 300, 40) }, inner);
  for (const pair of [['work', 'personal'], ['', 'work'], ['work', ''], ['work', 'work'], ['', '']]) {
    const two = parse('ios', app(pair.map((id) => field(id)).join('')), PHONE);
    assert.deepStrictEqual(two.map((e) => [e.type, e.id]), pair.map((id) => ['Field', id]), `${pair}`);
    assert.deepStrictEqual(two.fields, [...two]);
    assert.strictEqual(find(two.fields, { text: 'Email' }).length, 2, `${pair}`);
  }
  assert.strictEqual(parse('ios', app(field('work', field('work'))), PHONE).fields.length, 1);
  // Also those off the screen, so that a second field of a name still counts.
  const far = parse('ios', app(field('work') + ios('TextField', { label: 'Email', ...at(20, 2000, 300, 40) }) + ios('Button', { label: 'Go', ...at(20, 200, 90, 40) })), PHONE);
  assert.deepStrictEqual(far.fields.map((e) => e.offscreen), [false, true]);
});

test('A2: what is the element itself does not cover it', () => {
  const click = { clickable: 'true' };
  // A wrapper that is found by its id, and filled by a button.
  const wrapper = parse('android', hierarchy(view('[0,100][400,200]', { ...click, 'resource-id': 'a:id/buy_box' }, droid('Button', '[0,100][400,200]', { ...click, text: 'Buy' }))), DROID);
  assert.ok(!tapAt(wrapper, { id: 'buy_box' }).by);
  // A long name filled by the short one.
  const long = parse('android', hierarchy(droid('Button', '[0,100][400,200]', { ...click, text: 'Buy now, $5' }, droid('Button', '[0,100][400,200]', { ...click, text: 'Buy now' }))), DROID);
  assert.ok(!tapAt(long, { text: 'Buy now, $5' }).by);
  // An icon button with only an id that is in the tree twice.
  const icon = droid('ImageButton', '[0,100][100,200]', { ...click, 'resource-id': 'a:id/cart' });
  assert.ok(!tapAt(parse('android', hierarchy(icon + icon), DROID), { id: 'cart' }).by);
  // A button of an iPhone that a link or a search field fills.
  for (const inner of ['Link', 'SearchField']) {
    const xml = app(ios('Button', { label: 'Find', ...at(20, 100, 300, 40) }, ios(inner, { label: 'Shops', ...at(20, 100, 300, 40) })));
    assert.ok(!tapAt(parse('ios', xml, PHONE), { text: 'Find' }).by, inner);
  }
  // Nested wrappers without a name, smaller than the element, and one with its name.
  const nested = parse('android', hierarchy(droid('Button', '[0,100][400,200]', { ...click, text: 'Pay' }, view('[50,110][350,190]', click, view('[60,120][340,180]', { ...click, text: 'Pay' })))), DROID);
  assert.ok(!tapAt(nested, { text: 'Pay' }).by);
});

test('A2: what only has the same size, or the same name elsewhere, is in the way', () => {
  const click = { clickable: 'true' };
  const button = (text, bounds, more) => droid('Button', bounds, { ...click, text, ...more });
  const next = button('Next', '[0,100][400,200]');
  // A sibling of equal size with another name, and one with none.
  for (const over of [button('Offer', '[0,100][400,200]'), view('[0,100][400,200]', { ...click, 'resource-id': 'a:id/veil' }), view('[0,100][400,200]', click)]) {
    const elements = parse('android', hierarchy(droid('Button', '[0,100][400,200]', { ...click, text: 'Next', 'resource-id': 'a:id/next' }) + over), DROID);
    assert.ok(tapAt(elements, { text: 'Next' }).by, over);
  }
  // The same name on a larger thing that lies over all of it: their centres are not in each other.
  const elsewhere = parse('android', hierarchy(next + button('Next', '[0,0][1080,1000]')), DROID);
  assert.strictEqual(reach(elsewhere, elsewhere[0]).by, 'Next');
  // A nameless switch of a row is not the row: the touch goes beside it.
  const row = parse('android', hierarchy(droid('LinearLayout', '[0,100][400,200]', click, droid('TextView', '[0,100][100,200]', { text: 'Wi-Fi' })
    + droid('Switch', '[150,100][250,200]', { ...click, checkable: 'true' }))), DROID);
  const point = tapAt(row, { text: 'Wi-Fi' });
  assert.ok(point.x < 150 || point.x > 250, JSON.stringify(point));
});

test('A3: what a password field holds is in no text that leaves parse', () => {
  const secret = 'Zx9!q';
  const droidXml = hierarchy(droid('EditText', '[0,100][500,200]', { text: secret, password: 'true', 'content-desc': `was ${secret}`, hint: `not ${secret}`, 'resource-id': `a:id/${secret}` })
    + droid('TextView', '[0,300][500,400]', { text: `You typed ${secret} twice ${secret}`, 'content-desc': secret })
    + droid('Button', '[0,500][500,600]', { 'content-desc': secret, clickable: 'true' }));
  const found = parse('android', droidXml, DROID);
  assert.ok(!JSON.stringify([found, found.blockers, format(found)]).includes(secret), JSON.stringify(format(found)));
  assert.match(format(found)[0], /filled, 5 characters/);
  const iosXml = app(ios('SecureTextField', { label: `label ${secret}`, name: secret, value: secret, ...at(20, 100, 300, 40) })
    + ios('TextField', { label: 'Mirror', value: `${secret}!`, ...at(20, 160, 300, 40) })
    + ios('StaticText', { label: `echo ${secret}`, ...at(20, 220, 300, 40) })
    + ios('StaticText', { label: `gone ${secret}`, ...at(20, 280, 300, 40) }));
  // What cannot be seen is still told apart by what the tree said.
  const phone = parse('ios', iosXml, PHONE, { invisible: [{ type: 'XCUIElementTypeStaticText', label: `gone ${secret}`, rect: { x: 20, y: 280, width: 300, height: 40 } }] });
  assert.ok(!JSON.stringify([phone, phone.blockers, format(phone)]).includes(secret));
  assert.strictEqual(format(phone).length, 3, format(phone).join('\n'));
  // Two characters stand in many words: they are taken from the field itself only. Mask characters are no secret.
  const short = parse('android', hierarchy(droid('EditText', '[0,100][500,200]', { text: 'on', password: 'true', 'content-desc': 'Pin on file' })
    + droid('EditText', '[0,300][500,400]', { text: '•••', password: 'true' }) + droid('TextView', '[0,500][500,600]', { text: 'London •••' })), DROID);
  assert.deepStrictEqual(format(short), ['SecureField "Pin … file" @250,150 filled, 2 characters', 'SecureField @250,350 filled, 3 characters', 'Text "London •••" @250,550']);
});

// Where a tap by name goes, as the tool does it: the named part first, then the whole element.
function aim(elements, text) {
  const matches = find(elements, { text });
  assert.strictEqual(matches.length, 1, `${text}: ${format(elements).join(' | ')}`);
  const [found] = matches;
  const at = reach(elements, found, spot(found, { text }));
  return at.by ? reach(elements, found, found) : at;
}
const within = (at, [x1, y1, x2, y2]) => at.x >= x1 && at.x <= x2 && at.y >= y1 && at.y <= y2;

// A card of 0,200..1000,500 on Android, its centre is 500,350.
const box = (x1, y1, x2, y2) => `[${x1},${y1}][${x2},${y2}]`;
const thing = (cls, place, attrs = {}, inner = '') => droid(cls, box(...place), { clickable: 'true', ...attrs }, inner);
const words = (text, place) => droid('TextView', box(...place), { text });
const CARD = [0, 200, 1000, 500];
const card = (inner, attrs = { 'content-desc': 'My video, 3:45' }) => hierarchy(thing('FrameLayout', CARD, attrs, inner));
const MIDDLE = [440, 290, 560, 410];
const CENTRE = { x: 500, y: 350 };

test('Android: a button in a card never gets the tap meant for the card', () => {
  const buttons = {
    'an icon with only an id': thing('ImageButton', MIDDLE, { 'resource-id': 'com.shop:id/btn_delete' }),
    'a large one with only an id that leaves the edges free': thing('ImageButton', [200, 230, 800, 470], { 'resource-id': 'com.shop:id/btn_play' }),
    'an image with no name and no id': thing('ImageView', MIDDLE),
    'a Compose button with no name and no id': thing('View', MIDDLE),
    'a Compose button named by its icon': thing('View', MIDDLE, {}, droid('View', box(470, 320, 530, 380), { 'content-desc': 'Play' })),
    'an image with a description': thing('ImageView', MIDDLE, { 'content-desc': 'Close' }),
  };
  for (const [what, inner] of Object.entries(buttons)) {
    const at = aim(parse('android', card(inner), DROID), 'My video, 3:45');
    assert.ok(!at.by, `${what}: covered by ${at.by}`);
    const b = inner.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/).slice(1).map(Number);
    // The large one leaves only the edges.
    assert.ok(within(at, CARD) && !within(at, b), `${what}: ${at.x},${at.y}`);
  }
  // A card that is named by its texts, with the icon over the title.
  const named = card(words('My video', [300, 320, 700, 380]) + thing('ImageButton', MIDDLE, { 'resource-id': 'com.shop:id/btn_delete' }), {});
  const at = aim(parse('android', named, DROID), 'My video');
  assert.ok(!at.by && !within(at, MIDDLE), JSON.stringify(at));
});

test('Android: ordinary rows and wrappers are tapped in the middle', () => {
  const trailing = [880, 300, 980, 400];
  const rows = {
    'a trailing icon with an id': thing('ImageButton', trailing, { 'resource-id': 'com.shop:id/more' }),
    'a trailing icon without one': thing('ImageView', trailing),
    'a favourite icon in the corner': thing('ImageView', [890, 210, 990, 310], { 'content-desc': 'Add to favourites' }),
    'a checkbox': thing('CheckBox', trailing, { checkable: 'true' }),
    'a wrapper inside the padding': thing('LinearLayout', [20, 220, 980, 480]),
    'two nested wrappers': thing('LinearLayout', [20, 220, 980, 480], {}, thing('View', [40, 240, 960, 460])),
    'a wrapper with an id that fills it': thing('LinearLayout', CARD, { 'resource-id': 'com.shop:id/content' }),
    'the card once more': thing('FrameLayout', CARD, { 'content-desc': 'My video' }),
  };
  for (const [what, inner] of Object.entries(rows)) {
    assert.deepStrictEqual(aim(parse('android', card(inner), DROID), 'My video, 3:45'), CENTRE, what);
  }
  const bought = card(thing('Button', CARD, { text: 'Buy now' }), { 'content-desc': 'Buy now, $5' });
  assert.deepStrictEqual(aim(parse('android', bought, DROID), 'Buy now, $5'), CENTRE);
  // Found by its id and filled by a button.
  const wrapper = parse('android', card(thing('Button', CARD, { text: 'Buy' }), { 'resource-id': 'com.shop:id/buy_box' }), DROID);
  const [found] = find(wrapper, { id: 'buy_box' });
  assert.deepStrictEqual(reach(wrapper, found), CENTRE);
  // An icon with only an id, twice in the tree.
  const icon = thing('ImageButton', MIDDLE, { 'resource-id': 'com.shop:id/play' });
  const twice = parse('android', hierarchy(icon + icon), DROID);
  assert.deepStrictEqual(reach(twice, find(twice, { id: 'play' })[0]), CENTRE);
});

test('Android: a card that nothing is free of is not tapped', () => {
  // A wrapper with an id of its own, a little smaller than the card: it takes every point that is tried.
  const inner = thing('LinearLayout', [20, 220, 980, 480], { 'resource-id': 'com.shop:id/content' });
  assert.deepStrictEqual(aim(parse('android', card(inner), DROID), 'My video, 3:45'), { by: 'content' });
});

test('a small button whose name starts the name of its card is no second form of the card', () => {
  // Only rows and buttons have two forms.
  const xml = hierarchy(thing('Button', CARD, { text: 'Play, episode 5' }, thing('Button', [380, 300, 620, 400], { text: 'Play' })));
  const at = aim(parse('android', xml, DROID), 'Play, episode 5');
  assert.ok(!at.by && !within(at, [380, 300, 620, 400]), JSON.stringify(at));
});

test('iPhone: a button in a cell or a card never gets the tap meant for it', () => {
  const page = (inner) => app(ios('Window', at(0, 0, 390, 844), inner));
  const button = (place, label, inner = '') => ios('Button', { ...(label && { name: label, label }), ...at(...place) }, inner);
  const cell = (inner) => page(ios('Cell', { name: 'John', label: 'John', ...at(0, 100, 390, 80) }, inner));
  const video = (inner) => page(ios('Button', { name: 'My video, 3:45', label: 'My video, 3:45', ...at(0, 100, 390, 200) }, inner));
  const clear = (xml, text, avoid) => {
    const to = aim(parse('ios', xml, PHONE), text);
    assert.ok(!to.by && !within(to, avoid), `${text}: ${JSON.stringify(to)}`);
    return to;
  };
  // Beside the middle: the middle is tapped.
  const accessory = [340, 120, 370, 160];
  for (const label of ['More info', null]) assert.deepStrictEqual(clear(cell(button([340, 120, 30, 40], label)), 'John', accessory), { x: 195, y: 140 });
  // In the middle: another point.
  clear(cell(button([170, 120, 50, 40], 'Call')), 'John', [170, 120, 220, 160]);
  clear(video(button([165, 170, 60, 60], 'Play')), 'My video, 3:45', [165, 170, 225, 230]);
  clear(video(button([165, 170, 60, 60], null)), 'My video, 3:45', [165, 170, 225, 230]);
  // A button that a link or a search field fills, and the same button once more in the cell.
  for (const inner of [ios('Link', { name: 'Find', label: 'Find', ...at(0, 100, 390, 80) }), ios('SearchField', { ...at(0, 100, 390, 80) })]) {
    const filled = page(button([0, 100, 390, 80], 'Search shops', inner));
    assert.deepStrictEqual(aim(parse('ios', filled, PHONE), 'Search shops'), { x: 195, y: 140 });
  }
  assert.deepStrictEqual(aim(parse('ios', cell(button([0, 100, 390, 80], 'John')), PHONE), 'John'), { x: 195, y: 140 });
});

test('iPhone: the page under a navigation bar does not cover its buttons, anything else over them does', () => {
  const full = at(0, 0, 390, 844);
  const bar = ios('NavigationBar', at(0, 47, 390, 54), ios('Button', { label: 'Done', ...at(334, 51, 36, 36) }));
  // As in Notes: the field fills the screen, and comes after the bar.
  const note = ios('Other', full, ios('TextView', { label: 'Note', value: 'text', ...full }));
  const veil = ios('Button', { label: 'dismiss popup', ...full });
  const tree = (inner, after = '') => parse('ios', app(ios('Window', full, ios('Other', full, inner) + after)), PHONE);
  assert.deepStrictEqual(tapAt(tree(bar + note), { text: 'Done' }), { x: 352, y: 69 });
  // The bar may hold containers of its own.
  const deep = ios('NavigationBar', at(0, 47, 390, 54), ios('Other', at(0, 47, 390, 54), ios('Button', { label: 'Done', ...at(334, 51, 36, 36) })));
  assert.deepStrictEqual(tapAt(tree(deep + note), { text: 'Done' }), { x: 352, y: 69 });
  // Outside the container of the bar, or in the bar itself, it is over the button.
  assert.strictEqual(tapAt(tree(bar + note, veil), { text: 'Done' }).by, 'dismiss popup');
  const crowded = ios('NavigationBar', at(0, 47, 390, 54), ios('Button', { label: 'Done', ...at(334, 51, 36, 36) }) + ios('Button', { label: 'Offer', ...at(300, 47, 90, 54) }));
  assert.strictEqual(tapAt(tree(crowded + note), { text: 'Done' }).by, 'Offer');
  // A button of the page itself is covered as before.
  assert.strictEqual(tapAt(tree(bar + ios('Button', { label: 'Pay', ...at(20, 300, 100, 40) }) + note), { text: 'Pay' }).by, 'Note');
});

test('Android: a window that does not fill the screen is told, with its place', () => {
  const window = (bounds) => parse('android', hierarchy(droid('FrameLayout', bounds, {}, droid('Button', '[700,100][800,200]', { text: 'A', clickable: 'true' }))), DROID).window;
  assert.strictEqual(window('[0,0][1080,2340]'), null);
  assert.strictEqual(window('[671,98][1080,2241]'), '671,98,409,2143');
  assert.strictEqual(window('[1080,0][2160,2340]'), '1080,0,1080,2340', 'of full size, beside the screen');
  assert.strictEqual(window('[0,1][1079,2339]'), '0,1,1079,2338');
  assert.strictEqual(parse('ios', app(''), PHONE).window, null);
});

const { sameField, mayBe, line } = require('../lib/ui-tree');

test('R1: two things are one only if the phone tells them exactly alike', () => {
  const click = { clickable: 'true' };
  const pay = (text, id, more = {}, bounds = '[0,100][400,200]') => droid('Button', bounds, { ...click, text, ...(id && { 'resource-id': `a:id/${id}` }), ...more });
  const COVERED = 'Pay';
  // lower, upper, tap id=first, tap "Pay": how many candidates, and where the tap goes
  const rows = [
    ['Pay #first', 'Pay #second', pay('Pay', 'first') + pay('Pay', 'second'), { by: 'second' }, 2],
    ['Pay now #first', 'Pay #second', pay('Pay now', 'first') + pay('Pay', 'second'), { by: 'Pay' }, 1],
    ['Pay #first', 'Pay, no id', pay('Pay', 'first') + pay('Pay'), { by: COVERED }, 2],
    ['Pay', 'Pay, all equal', pay('Pay', 'first') + pay('Pay', 'first'), null, 1],
    ['Pay', 'Pay, all equal without ids', pay('Pay') + pay('Pay'), null, 1],
    ['a rectangle 1 unit off', '', pay('Pay') + pay('Pay', '', {}, '[1,100][400,201]'), null, 1],
    ['a rectangle 2 units off', '', pay('Pay') + pay('Pay', '', {}, '[2,100][400,200]'), null, 2],
    ['one is of another type', '', pay('Pay') + droid('ImageView', '[0,100][400,200]', { ...click, text: 'Pay' }), null, 2],
    ['one is disabled', '', pay('Pay') + pay('Pay', '', { enabled: 'false' }), null, 2],
    ['one is checked', '', pay('Pay', '', { checkable: 'true' }) + pay('Pay', '', { checkable: 'true', checked: 'true' }), null, 2],
  ];
  for (const [lower, upper, inner, byId, candidates] of rows) {
    const what = `${lower} / ${upper}`;
    const elements = parse('android', hierarchy(inner), DROID);
    assert.strictEqual(find(elements, { text: 'Pay' }).length, candidates, what);
    assert.strictEqual(elements.length, candidates === 2 || /now/.test(lower) ? 2 : 1, `${what}: ${format(elements)}`);
    const [first] = find(elements, { id: 'first' });
    if (byId) {
      const at = reach(elements, first);
      assert.ok(at.by, `${what}: ${JSON.stringify(at)}`);
    } else if (first) assert.ok(!reach(elements, first).by, what);
  }
  // "Pay" taps the upper one, "Pay now" is refused.
  const now = parse('android', hierarchy(pay('Pay now', 'first') + pay('Pay', 'second')), DROID);
  assert.ok(!tapAt(now, { text: 'Pay' }).by);
  assert.deepStrictEqual(tapAt(now, { text: 'Pay now' }), { by: 'Pay' });
  // Equal nodes under different parents are one too: listed once, and tapped.
  const apart = parse('android', hierarchy(view('[0,0][600,600]', {}, pay('Pay', 'first')) + view('[0,0][600,600]', {}, pay('Pay', 'first'))), DROID);
  assert.strictEqual(apart.length, 1, `${format(apart)}`);
  assert.ok(!tapAt(apart, { text: 'Pay' }).by && !tapAt(apart, { id: 'first' }).by);
  // Fields never are.
  const fields = parse('android', hierarchy([1, 2].map(() => view('[0,0][600,600]', {}, droid('EditText', '[0,100][400,200]', { ...click, hint: 'Pay' }))).join('')), DROID);
  assert.strictEqual(find(fields, { text: 'Pay' }).length, 2);
  // With one id, another text or another value still makes them two.
  const slider = (text) => droid('SeekBar', '[0,100][400,200]', { ...click, text, 'resource-id': 'a:id/volume' });
  assert.strictEqual(find(parse('android', hierarchy(slider('1') + slider('2')), DROID), { id: 'volume' }).length, 2);
  assert.strictEqual(find(parse('android', hierarchy(pay('Pay', 'first') + pay('Buy', 'first')), DROID), { id: 'first' }).length, 2);
});

test('R1: a text on the thing of its name is no second target; what takes no touch is shown once', () => {
  const click = { clickable: 'true' };
  const words = (text, bounds, attrs = {}) => droid('TextView', bounds, { text, ...attrs });
  const on = parse('android', hierarchy(droid('Button', '[0,100][400,200]', { ...click, text: 'Pay' }) + words('Pay', '[100,120][300,180]')), DROID);
  assert.strictEqual(on.length, 2);
  assert.deepStrictEqual(find(on, { text: 'Pay' }).map((e) => e.type), ['Button']);
  const beside = parse('android', hierarchy(droid('Button', '[0,100][400,200]', { ...click, text: 'Pay' }) + words('Pay', '[0,900][400,980]')), DROID);
  assert.strictEqual(find(beside, { text: 'Pay' }).length, 2);
  // Two texts of different containers, one over the other: one line, and both ids are still found.
  const twice = parse('android', hierarchy(view('[0,0][600,600]', {}, words('Total', '[0,100][400,200]', { 'resource-id': 'a:id/old' }))
    + view('[0,0][600,600]', {}, words('Total', '[0,100][400,200]', { 'resource-id': 'a:id/new' }))), DROID);
  assert.deepStrictEqual(format(twice), ['Text "Total" id=old @200,150']);
  // What is merged is found by looking for it, and is not acted on by its id.
  assert.strictEqual(find(twice, { id: 'old' }).length, 1);
  assert.strictEqual(find(twice, { id: 'new' }).length, 0);
  assert.strictEqual(look(twice, { id: 'new' }).length, 1);
});

test('R1: what is merged keeps the ids of what was dropped, so that it is never "gone"', () => {
  const click = { clickable: 'true' };
  const found = (xml, id) => look(parse('android', hierarchy(xml), DROID), { id }).map((e) => e.text);
  const button = (text, id, inner = '', bounds = '[0,100][400,200]') => droid('Button', bounds, { ...click, text, 'resource-id': `a:id/${id}` }, inner);
  // Equal siblings, a name repeated inside, two forms of a card, a text and an image of an owner, a row.
  assert.deepStrictEqual(found(droid('Button', '[0,100][400,200]', { ...click, text: 'Pay' }) + droid('Button', '[0,100][400,200]', { ...click, text: 'Pay' }), 'x'), []);
  assert.deepStrictEqual(found(button('Pay', 'outer', button('Pay', 'inner')), 'inner'), ['Pay']);
  assert.deepStrictEqual(found(button('Today, Tuesday', 'long', button('Today', 'short')), 'short'), ['Today, Tuesday']);
  assert.deepStrictEqual(found(button('Pay now', 'outer', droid('TextView', '[0,100][400,200]', { text: 'Pay', 'resource-id': 'a:id/label' })), 'label'), ['Pay now']);
  assert.deepStrictEqual(found(button('Pay', 'outer', droid('ImageView', '[0,100][40,140]', { 'content-desc': 'card', 'resource-id': 'a:id/icon' })), 'icon'), ['Pay']);
  assert.deepStrictEqual(found(droid('LinearLayout', '[0,100][400,200]', click, droid('TextView', '[0,100][100,200]', { text: 'Wi-Fi', 'resource-id': 'a:id/title' })), 'title'), ['Wi-Fi']);
  // Siblings that differ in nothing but their place among each other have one id: it is kept.
  const cell = app(ios('Cell', { name: 'row_1', label: 'Wi-Fi', ...at(0, 100, 390, 60) }, ios('Switch', { label: 'Wi-Fi', value: '1', ...at(300, 110, 60, 30) })));
  assert.deepStrictEqual(look(parse('ios', cell, PHONE), { id: 'row_1' }).map((e) => e.type), ['Switch']);
});

test('R1: an iPhone tells the invisible by its name too, when it gives it', () => {
  const xml = app(['a', 'b'].map((name) => ios('Button', { name, label: 'Buy', ...at(20, 100, 100, 40) })).join(''));
  const hidden = (name) => parse('ios', xml, PHONE, { invisible: [{ type: 'XCUIElementTypeButton', label: 'Buy', ...(name !== undefined && { name }), rect: { x: 20, y: 100, width: 100, height: 40 } }] }).map((e) => e.id);
  assert.deepStrictEqual(hidden('a'), ['b']);
  assert.deepStrictEqual(hidden('b'), ['a']);
  assert.deepStrictEqual(hidden(undefined), ['b']);
  // A name that no node has is no reason to list what cannot be seen.
  assert.deepStrictEqual(hidden('XCUIElementTypeButton'), ['b']);
  const all = (...list) => parse('ios', xml, PHONE, { invisible: list.map((name) => ({ type: 'XCUIElementTypeButton', label: 'Buy', name, rect: { x: 20, y: 100, width: 100, height: 40 } })) }).map((e) => e.id);
  assert.deepStrictEqual(all('a', 'unknown'), [], 'each hides another node');
  // The one of that name has moved: it is not the one that is here now.
  const moved = app(ios('Button', { name: 'a', label: 'Buy', ...at(20, 100, 100, 40) }) + ios('Button', { name: 'c', label: 'Buy', ...at(20, 300, 100, 40) }));
  const told = [{ type: 'XCUIElementTypeButton', label: 'Buy', name: 'c', rect: { x: 20, y: 100, width: 100, height: 40 } }];
  assert.ok(parse('ios', moved, PHONE, { invisible: told }).some((e) => e.id === 'a'));
});

test('R1: is the field of now the one of before', () => {
  const f = (more = {}) => ({ type: 'Field', text: 'Email', id: '', x: 0, y: 100, w: 300, h: 40, ...more });
  const work = f({ id: 'work' });
  const moved = f({ id: 'work', y: 500 });
  // before: the confirmed field first; now: the one with the focus first; the rest of each were seen with them.
  const rows = [
    ['id work, the same place', [work], [f({ id: 'work' })], true],
    ['id work, alone elsewhere', [work], [moved], true],
    ['id work, several, another place', [work], [moved, f({ id: 'work' })], false],
    ['id work, several before, another place', [work, moved], [moved], false],
    ['id work, several, the same place, no name', [work], [f({ id: 'work', text: '' }), f({ id: 'work', y: 500 })], false],
    ['id work, several, the same place, the others named otherwise', [work], [f({ id: 'work' }), f({ id: 'work', y: 500, text: 'Card' })], true],
    ['id home, the same name', [work], [f({ id: 'home' })], false],
    ['no id now', [work], [f()], false],
    ['no id, no name now, the same place', [f()], [f({ text: '' })], true],
    ['no id, another place', [f()], [f({ y: 500 })], false],
    ['no id, another name', [f()], [f({ text: 'Card' })], false],
    ['no id, another type', [f()], [f({ type: 'SecureField' })], false],
    ['no id before, another field could be meant', [f(), f({ y: 500, text: '' })], [f()], false],
    ['no id now, another field could be meant', [f()], [f(), f({ y: 500 })], false],
    ['no id, another field of another name', [f()], [f(), f({ y: 500, text: 'Card' })], true],
    ['has an id now', [f()], [f({ id: 'mail' })], false],
    ['no id, a field of another type and the same name appeared', [f()], [f(), f({ y: 500, type: 'SecureField' })], true],
    ['id work, another with it stayed, the one with the focus is elsewhere', [work, f({ id: 'work', y: 500 })], [f({ id: 'work', y: 900 }), f({ id: 'work', y: 500 })], false],
    ['id work, another with it stayed, the focus at the place', [work, f({ id: 'work', y: 500 })], [f({ id: 'work' }), f({ id: 'work', y: 500 })], true],
  ];
  for (const [what, before, after, same] of rows) {
    assert.strictEqual(sameField({ field: before[0], fields: before }, { field: after[0], fields: after }), same, what);
  }
  assert.strictEqual(sameField({ field: work, fields: [work], element: 'e1' }, { field: f({ id: 'home', y: 500 }), fields: [], element: 'e1' }), true, 'the very element');
  assert.strictEqual(sameField({ element: 'e1' }, { element: 'e2' }), false);
  assert.strictEqual(sameField({}, {}), false);
  assert.strictEqual(mayBe(work, moved), true);
  assert.strictEqual(mayBe(f(), f({ text: '' })), true);
  assert.strictEqual(mayBe(f(), f({ y: 500 })), false);
});

test('R4: a line is made of the element as it is given', () => {
  assert.strictEqual(line({ type: 'Button', text: 'a', id: 'b', x: 0, y: 0, w: 10, h: 10, enabled: true }), 'Button "a" id=b @5,5');
});

// Outer takes touches, so does what is inside: what a tap on each reaches.
test('R1: a tap goes to what it names, through whatever takes the touch', () => {
  const click = { clickable: 'true' };
  const box = (cls, bounds, attrs = {}, inner = '') => droid(cls, bounds, { ...click, ...(attrs.id && { 'resource-id': `a:id/${attrs.id}` }),
    ...(attrs.text && { text: attrs.text }) }, inner);
  const read = (inner) => parse('android', hierarchy(inner), DROID);
  const inRect = (p, [x1, y1, x2, y2]) => p.x >= x1 && p.x <= x2 && p.y >= y1 && p.y <= y2;
  // The one that is called so, and where its tap goes.
  const tapped = (elements, query) => {
    const found = find(elements, query);
    assert.strictEqual(found.length, 1, `${JSON.stringify(query)}: ${format(elements).join(' | ')}`);
    return reach(elements, found[0]);
  };
  const ICON = [850, 130, 950, 230];
  const words = (text) => droid('TextView', '[20,120][400,220]', { text });
  // row Anna with an icon #delete
  for (const cls of ['ImageView', 'ImageButton', 'View']) {
    const row = read(box('LinearLayout', '[0,100][1000,300]', { id: 'row' }, words('Anna') + box(cls, '[850,130][950,230]', { id: 'delete' })));
    for (const query of [{ text: 'Anna' }, { id: 'row' }]) assert.ok(!inRect(tapped(row, query), ICON), cls);
    assert.ok(inRect(tapped(row, { id: 'delete' }), ICON), cls);
  }
  // row Wi-Fi with a switch Wi-Fi, also one over the middle of the row
  for (const [place, at] of [['[850,130][950,230]', ICON], ['[400,130][700,270]', [400, 130, 700, 270]]]) {
    const row = read(box('LinearLayout', '[0,100][1000,300]', { id: 'row' }, words('Wi-Fi') + box('Switch', place, { text: 'Wi-Fi', id: 'sw' })));
    assert.strictEqual(find(row, { text: 'Wi-Fi' }).length, 2);
    assert.ok(!inRect(tapped(row, { id: 'row' }), at));
    assert.ok(inRect(tapped(row, { id: 'sw' }), at));
  }
  // wrapper #buy, no name; button Buy fills it
  const buy = read(box('FrameLayout', '[0,100][400,200]', { id: 'buy' }, box('Button', '[0,100][400,200]', { text: 'Buy' })));
  assert.ok(!tapped(buy, { id: 'buy' }).by && !tapped(buy, { text: 'Buy' }).by);
  // wrapper Pay with Pay #first and Pay #second
  const [FIRST, SECOND] = [[0, 100, 400, 200], [600, 100, 1000, 200]];
  const two = (bottom) => read(box('Button', `[0,100][1000,${bottom}]`, { text: 'Pay', id: 'wrap' },
    box('Button', '[0,100][400,200]', { text: 'Pay', id: 'first' }) + box('Button', '[600,100][1000,200]', { text: 'Pay', id: 'second' })));
  assert.strictEqual(find(two(400), { text: 'Pay' }).length, 3);
  const free = tapped(two(400), { id: 'wrap' });
  assert.ok(!inRect(free, FIRST) && !inRect(free, SECOND), JSON.stringify(free));
  for (const [id, at] of [['first', FIRST], ['second', SECOND]]) assert.ok(inRect(tapped(two(400), { id }), at), id);
  const full = read(box('Button', '[0,100][400,200]', { id: 'wrap', text: 'Pay' }, box('Button', '[0,100][200,200]', { text: 'Pay', id: 'first' })
    + box('Button', '[200,100][400,200]', { text: 'Pay', id: 'second' })));
  assert.ok(tapped(full, { id: 'wrap' }).by);
  // chip Red with a small icon Red
  const chip = read(box('Button', '[0,100][400,200]', { text: 'Red' }, box('ImageView', '[320,120][380,180]', { text: 'Red' })));
  assert.strictEqual(find(chip, { text: 'Red' }).length, 2);
  // iPhone: an "Other" around a real control of its name is nothing itself
  const other = (label, inner, id = 'wrap') => ios('Other', { name: id, label, ...at(0, 100, 390, 100) }, inner);
  const button = (label, id, x = 20) => ios('Button', { name: id, label, ...at(x, 120, 150, 60) });
  const phone = (inner) => parse('ios', app(inner), PHONE);
  const one = phone(other('Buy', button('Buy', 'buy.button')));
  assert.deepStrictEqual(format(one), ['Button "Buy" id=buy.button @95,150']);
  assert.ok(!tapped(one, { text: 'Buy' }).by);
  assert.deepStrictEqual(find(one, { id: 'wrap' }), []);
  assert.deepStrictEqual(look(one, { id: 'wrap' }).map((e) => e.id), ['buy.button']);
  // also in two wrappers, and in a cell of the name
  const deep = phone(other('Buy', other('Buy', button('Buy', 'buy.button'), 'inner')));
  assert.deepStrictEqual(deep.map((e) => e.id), ['buy.button']);
  for (const id of ['wrap', 'inner']) assert.strictEqual(look(deep, { id }).length, 1, id);
  const inCell = phone(ios('Cell', at(0, 100, 390, 100), other('Buy', button('Buy', 'buy.button'))));
  assert.strictEqual(find(inCell, { text: 'Buy' }).length, 1);
  assert.strictEqual(look(inCell, { id: 'wrap' }).length, 1);
  // two such controls: two candidates
  const pair = phone(other('Buy', button('Buy', 'left.buy') + button('Buy', 'right.buy', 200)));
  assert.deepStrictEqual(find(pair, { text: 'Buy' }).map((e) => e.id), ['left.buy', 'right.buy']);
  assert.strictEqual(look(pair, { id: 'wrap' }).length, 2);
  // another name: both stay
  const now = phone(other('Buy now, $5', button('Buy now', 'buy.button')));
  assert.strictEqual(now.length, 2);
  assert.ok(!tapped(now, { text: 'Buy now' }).by && !tapped(now, { text: 'Buy now, $5' }).by);
  // no control, a text of the name or a control that cannot be seen: the wrapper is the button
  for (const inner of [ios('StaticText', { label: 'Buy', ...at(20, 120, 80, 20) }), ios('Button', { label: 'Buy', visible: 'false', ...at(20, 120, 150, 60) })]) {
    assert.deepStrictEqual(find(phone(other('Buy', inner)), { id: 'wrap' }).map((e) => e.type), ['Button']);
  }
  // no line of its own also where its id holds the name; a control of no size is none
  assert.strictEqual(phone(other('Buy', button('Buy', 'buy.button'), 'Buy_wrap')).length, 1);
  const flat = phone(other('Buy', ios('Button', { label: 'Buy', ...at(20, 120, 0, 0) })));
  assert.strictEqual(find(flat, { id: 'wrap' }).length, 1);
  // a control that is one with the button around the wrapper: that one answers to the wrapper's id
  const same = (inner) => ios('Button', { label: 'Buy', ...at(0, 100, 390, 100) }, inner);
  const outer = phone(same(other('Buy', same(''))));
  assert.strictEqual(outer.length, 1);
  assert.strictEqual(look(outer, { id: 'wrap' }).length, 1);
  // drawn twice under different parents: one
  const holder = (inner) => droid('View', '[0,0][1080,900]', {}, inner);
  const twice = droid('Button', '[0,100][400,200]', { text: 'Buy', clickable: 'true', 'resource-id': 'a:id/buy' });
  const drawn = read(holder(twice) + holder(twice));
  assert.strictEqual(drawn.length, 1);
  assert.ok(!tapped(drawn, { text: 'Buy' }).by && !tapped(drawn, { id: 'buy' }).by);
  // iPhone cell #wifi_cell with a switch of the same name
  const cell = parse('ios', app(ios('Cell', { name: 'wifi_cell', label: 'Wi-Fi', ...at(0, 100, 390, 60) }, ios('Switch', { label: 'Wi-Fi', value: '1', ...at(320, 110, 51, 31) }))), PHONE);
  assert.deepStrictEqual(find(cell, { text: 'Wi-Fi' }).map((e) => e.type), ['Switch']);
  assert.deepStrictEqual(find(cell, { id: 'wifi_cell' }), []);
  assert.deepStrictEqual(look(cell, { id: 'wifi_cell' }).map((e) => e.type), ['Switch']);
  // What takes no touch is tapped through the thing around it, and not through one that lies over it.
  const label = droid('TextView', '[0,100][400,200]', { text: 'Terms' });
  assert.ok(!tapped(read(box('LinearLayout', '[0,100][400,200]', { id: 'r' }, label)), { text: 'Terms' }).by);
  assert.strictEqual(tapped(read(box('View', '[0,0][1080,900]', { id: 'backdrop' }) + label), { text: 'Terms' }).by, 'backdrop');
});

// Random trees of both phones. Whatever is tapped by a text or an id, the node that gets the touch is found
// here from the tree alone.
test('R1: property: a tap by name never reaches what was not named', () => {
  let seed = 20261223;
  const rnd = (n) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const NAMES = ['', 'Pay', 'Edit'];
  const counts = {};
  const count = (what) => { counts[what] = (counts[what] || 0) + 1; };
  const holds = (n, p) => p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + n.h;
  for (const platform of ['android', 'ios']) {
    const size = platform === 'ios' ? PHONE : DROID;
    const kinds = platform === 'ios' ? ['Button', 'Cell', 'Switch', 'TextField', 'StaticText', 'Image'] : ['Button', 'LinearLayout', 'ImageView', 'Switch', 'TextView', 'ImageButton', 'EditText'];
    for (let round = 0; round < 3000; round += 1) {
      // First what is to be drawn, so that a part of it can be drawn again, also under another parent.
      const plain = platform === 'ios' ? 'Other' : 'View';
      const make = (spec, deep) => {
        const { kind, x, y, w, h } = spec;
        spec.children = [];
        // At times a field holds an icon that takes its own touch, or a picture that takes none.
        if (kind === 'EditText' && !rnd(2)) {
          spec.children.push({ kind: 'ImageView', name: NAMES[rnd(3)], id: ['', `n${(made += 1)}`][rnd(2)], click: rnd(4) > 0,
            x: x + rnd(Math.max(1, w - 40)), y: y + rnd(Math.max(1, h - 30)), w: Math.min(w, 40), h: Math.min(h, 30), children: [] });
        }
        if (spec.leaf || ['TextView', 'EditText', 'StaticText', 'TextField', 'Switch', 'Image'].includes(kind)) return spec;
        let before = null;
        for (let i = rnd(4); i > 0; i -= 1) {
          const part = [1, 0.9, 0.2][rnd(3)];
          const [cw, ch] = [Math.round(w * part), Math.round(h * (part === 0.2 ? 0.5 : part))];
          const child = make({ kind: kinds[rnd(kinds.length)], name: NAMES[rnd(3)], id: ['', 'a', 'b', `n${(made += 1)}`][rnd(4)],
            click: rnd(3) > 0, x: x + rnd(w - cw + 1), y: y + rnd(h - ch + 1), w: cw, h: ch, leaf: deep > 0 || cw < 60 }, deep + 1);
          // At times the sibling before, once more, at times in a parent of its own.
          if (before && !rnd(5)) spec.children.push(rnd(2) ? before : { kind: plain, name: '', id: '', click: false, x, y, w, h, children: [before] });
          // At times an iPhone wraps it, or two of it, in an "Other" with a name, of theirs or another one.
          else if (platform === 'ios' && !rnd(4)) {
            const inner = rnd(3) ? [child] : [child, { ...child, id: `n${(made += 1)}`, x: x + rnd(w - cw + 1) }];
            spec.children.push({ kind: 'Other', name: rnd(4) ? child.name : NAMES[rnd(3)], id: `n${(made += 1)}`, x, y, w, h, children: inner });
          } else spec.children.push(child);
          before = child;
        }
        return spec;
      };
      let made = 0;
      const nodes = []; // in the order they are drawn
      const draw = (spec, parent, order = 0) => {
        const node = { ...spec, parent, order };
        nodes.push(node);
        if (parent) parent.kids.push(node);
        const { kind, name, id, x, y, w, h } = node;
        node.drawn = spec.children.map(() => 0);
        // At times Android paints the children of a node in another order than the tree lists them.
        if (platform === 'android' && spec.children.length > 1 && !rnd(3)) {
          node.drawn = node.drawn.map((none, i) => i + 1);
          for (let i = node.drawn.length - 1; i > 0; i -= 1) {
            const j = rnd(i + 1);
            [node.drawn[i], node.drawn[j]] = [node.drawn[j], node.drawn[i]];
          }
        }
        node.kids = [];
        const inner = spec.children.map((child, i) => draw(child, node, node.drawn[i])).join('');
        if (platform === 'ios') {
          node.takes = ['Button', 'Switch', 'TextField'].includes(kind);
          return ios(kind, { ...(name && { label: name }), ...(id && { name: `i_${id}` }), ...at(x, y, w, h) }, inner);
        }
        node.takes = node.click;
        const how = ['TextView', 'Button', 'ImageButton'].includes(kind) ? 'text' : kind === 'EditText' ? 'hint' : 'content-desc';
        return droid(kind, `[${x},${y}][${x + w},${y + h}]`, { [how]: name, clickable: String(node.click), ...(id && { 'resource-id': `a:id/i_${id}` }),
          ...(order && { 'drawing-order': order }) }, inner);
      };
      // At times the outer one is most of the screen, like a list of a web page that takes every touch.
      const large = !rnd(5);
      const top = { kind: platform === 'ios' ? 'Cell' : 'LinearLayout', name: large ? '' : NAMES[rnd(3)], id: 'top', click: large || rnd(2) > 0, x: 0, y: 100,
        w: large ? size.width : 390, h: large ? Math.round(size.height * 0.8) : 300 };
      const body = draw(make(top, 0), null);
      const elements = parse(platform, platform === 'ios' ? app(body) : hierarchy(body), size);
      const above = (n) => { let a = n.parent; while (a && !a.takes) a = a.parent; return a; };
      const inside = (n, of) => { for (let a = n.parent; a; a = a.parent) if (a === of) return true; return false; };
      // A named "Other" whose texts say no more than its name is guessed to take touches. Around a real control of
      // its name the guess is wrong, and then it answers to nothing.
      const wrappers = new Set(); // those that are nothing themselves
      // The text of a node for this: without a label an iPhone tells the identifier, but of an "Other" or an image.
      const says = (t) => t.name || (['Other', 'Image'].includes(t.kind) || !t.id ? '' : `i_${t.id}`);
      const control = (t) => ['Button', 'Switch', 'TextField'].includes(t.kind);
      // In a cell with no name and no named control, what is no control is read as text of the cell.
      const rows = nodes.filter((n) => n.kind === 'Cell' && !says(n) && !nodes.some((t) => inside(t, n) && control(t) && says(t)));
      for (const n of nodes) {
        if (n.kind !== 'Other' || !n.name || n.w * n.h > 0.4 * size.width * size.height || rows.some((row) => inside(n, row))) continue;
        const under = nodes.filter((t) => inside(t, n));
        if (!under.every((t) => n.name.includes(says(t)))) continue;
        if (under.some((t) => control(t) && says(t) === n.name)) wrappers.add(n);
        else n.takes = true;
      }
      // What a field shows and takes no touch is its content: it is called by nothing.
      const content = (n) => !n.takes && nodes.some((f) => f.kind === 'EditText' && inside(n, f));
      // What a node is called: by itself, or a small one with no name of its own that can be a row by the texts in
      // it. A large one is no row: its texts stay on their own.
      const small = (n) => n.w * n.h <= 0.4 * size.width * size.height;
      // What a row is made of, or what only repeats the thing it is in, is part of that one: its id is for
      // looking only.
      const part = (n) => !n.takes && !!n.name && !/Switch|EditText|TextField/.test(n.kind)
        && nodes.some((r) => inside(n, r) && (r.name ? r.name === n.name && (r.takes || r.kind === 'Cell') && (r.kind === n.kind || /Text$|Image/.test(n.kind)) : small(r)
          && (platform === 'ios' ? rows.includes(r) : r.takes && above(n) === r)));
      const called = (n, q) => !wrappers.has(n) && !content(n) && !(q.id !== undefined && part(n))
        && (q.id !== undefined ? n.id && `i_${n.id}` === q.id
          : n.name ? n.name === q.text : small(n) && (platform === 'ios' ? ['Button', 'Cell'].includes(n.kind) : n.takes) && nodes.some((t) => !t.takes && !content(t) && t.name === q.text && inside(t, n)));
      // The order of painting: depth first, the children by their drawing-order where all have one.
      const painted = [];
      const paint = (n) => {
        painted.push(n);
        const kids = n.kids.every((k) => k.order) ? [...n.kids].sort((a, b) => a.order - b.order) : n.kids;
        kids.forEach(paint);
      };
      paint(nodes[0]);
      const centreIn = (a, b) => holds(b, { x: a.x + a.w / 2, y: a.y + a.h / 2 });
      const ownJob = (outer, n) => !(n.x <= outer.x && n.y <= outer.y && n.x + n.w >= outer.x + outer.w && n.y + n.h >= outer.y + outer.h)
        && (/Switch|EditText|TextField/.test(n.kind) || (!!n.name && !called(outer, { text: n.name })) || (!!n.id && n.id !== outer.id) || 2 * n.w * n.h < outer.w * outer.h);
      const equal = (a, b) => !inside(a, b) && !inside(b, a) && !/EditText|TextField/.test(a.kind)
        && ['kind', 'name', 'id', 'takes'].every((key) => a[key] === b[key]) && ['x', 'y', 'w', 'h'].every((key) => Math.abs(a[key] - b[key]) <= 1);
      const queries = [...NAMES.filter(Boolean).map((text) => ({ text })), ...new Set(nodes.filter((n) => n.id).map((n) => n.id))].map((q) => (typeof q === 'string' ? { id: `i_${q}` } : q));
      for (const query of queries) {
        if (!nodes.some((n) => called(n, query))) continue;
        const found = find(elements, query);
        const point = found.length === 1 && !found[0].covered && !found[0].offscreen ? reach(elements, found[0]) : null;
        if (!point || point.by) {
          count(`${platform} refused`);
          continue;
        }
        count(`${platform} done`);
        const hit = [...painted].reverse().find((n) => n.takes && holds(n, point));
        const named = nodes.filter((n) => called(n, query));
        let how = null;
        if (!hit) how = named.some((n) => !n.takes && !above(n)) && 'nothing takes it';
        else if (named.includes(hit)) how = 'itself';
        else if (named.some((n) => !n.takes && above(n) === hit)) {
          // Through the thing around them: only one thing may be meant, so they lie on each other.
          const under = named.filter((n) => !n.takes && above(n) === hit);
          how = under.every((a) => under.every((b) => centreIn(a, b))) && 'around';
        }
        else if (named.some((n) => inside(hit, n) && !ownJob(n, hit))) how = 'inside without a job';
        else if (named.some((n) => equal(n, hit))) how = named.some((n) => equal(n, hit) && n.parent === hit.parent) ? 'equal sibling' : 'equal elsewhere';
        assert.ok(how, `${platform} ${JSON.stringify(query)} at ${point.x},${point.y} hits ${hit && `${hit.kind} "${hit.name}" #${hit.id}`}: ${body}`);
        count(`${platform} ${how}`);
        if (hit !== [...nodes].reverse().find((n) => n.takes && holds(n, point))) count('android painted over the order of the tree');
        if (hit && !small(hit) && how === 'around') count('around a large one');
        if (hit && hit.kind === 'EditText' && hit.kids.some((k) => k.takes)) count('android field with an icon');
        if (hit && hit.parent && hit.parent.kind === 'EditText') count('android icon in a field');
        // Both new kinds: the same drawn under another parent, and a control in a wrapper that is nothing.
        if (hit && nodes.some((n) => n !== hit && equal(n, hit) && n.parent !== hit.parent)) count(`${platform} drawn under two parents`);
        if (hit && wrappers.has(hit.parent) && hit.name === hit.parent.name) count('ios control of a wrapper');
      }
    }
  }
  // Each case happened, so none of them passed unseen.
  for (const platform of ['android', 'ios']) {
    for (const what of ['done', 'refused', 'itself', 'inside without a job']) assert.ok(counts[`${platform} ${what}`] > 50, `${platform} ${what}: ${JSON.stringify(counts)}`);
  }
  for (const what of ['android around', 'ios nothing takes it', 'android drawn under two parents', 'ios drawn under two parents', 'ios control of a wrapper',
    'android painted over the order of the tree', 'around a large one', 'android field with an icon', 'android icon in a field']) assert.ok(counts[what] > 50, `${what}: ${JSON.stringify(counts)}`);
});

test('R1: an iPhone button that is listed as a row takes the touch like any button', () => {
  const inner = ios('StaticText', { label: 'Offer', ...at(30, 110, 80, 20) });
  const xml = app(ios('Button', { label: 'Pay', ...at(0, 100, 390, 100) }) + ios('Button', at(0, 100, 390, 100), inner));
  const elements = parse('ios', xml, PHONE);
  assert.strictEqual(reach(elements, find(elements, { text: 'Pay' })[0]).by, 'Offer');
});

test('R1: what is listed, what is one, and who is asked for a point', () => {
  const click = { clickable: 'true' };
  const read = (inner) => parse('android', hierarchy(inner), DROID);
  const button = (text, bounds, attrs = {}, inner = '') => droid('Button', bounds, { ...click, text, ...attrs }, inner);
  // A large picture that takes touches is listed too.
  const picture = read(button('Card', '[0,100][1080,1600]', {}, droid('ImageView', '[0,400][1080,1500]', { ...click, 'resource-id': 'a:id/photo' })));
  assert.strictEqual(find(picture, { id: 'photo' }).length, 1, format(picture).join(' | '));
  // Under the keyboard a button and what fills it are one, which is then said to be covered.
  const low = parse('android', hierarchy(droid('FrameLayout', '[0,2000][400,2100]', { ...click, 'resource-id': 'a:id/buy' }, button('Buy', '[0,2000][400,2100]', { 'resource-id': 'a:id/buy' }))), DROID, { keyboard: { top: 1300 } });
  assert.strictEqual(find(low, { id: 'buy' }).length, 1);
  // In a dialog what is not of the dialog does not count, also when the tree draws it later.
  const dialog = read(droid('LinearLayout', '[100,900][900,1500]', { 'resource-id': 'android:id/parentPanel' }, button('OK', '[200,1200][600,1300]'))
    + button('Behind', '[0,0][1080,2340]'));
  assert.ok(!tapAt(dialog, { text: 'OK' }).by);
  // A text of a row that lies outside the row: its place is not the row's, and what is around the row is not it.
  const outside = read(droid('FrameLayout', '[0,0][1080,900]', { ...click, 'resource-id': 'a:id/page' }, droid('LinearLayout', '[0,100][400,200]', click,
    droid('TextView', '[0,120][100,180]', { text: 'Name' }) + droid('TextView', '[600,120][900,180]', { text: 'Price' }))));
  const [row] = find(outside, { text: 'Price' });
  assert.ok(reach(outside, row, spot(row, { text: 'Price' })).by);
});

test('R1: two forms of a card that takes no touch are one only one in the other and of a size', () => {
  const cell = (label, place, inner = '') => ios('Cell', { name: label, label, ...at(...place) }, inner);
  const listed = (xml) => parse('ios', app(xml), PHONE).map((e) => e.text);
  const [long, place] = ['Today, Tuesday', [0, 100, 300, 100]];
  assert.deepStrictEqual(listed(cell(long, place, cell('Today', [50, 125, 200, 50]))), [long]);
  assert.deepStrictEqual(listed(cell(long, place, cell('Today', [125, 140, 50, 20]))), [long, 'Today']);
  assert.deepStrictEqual(listed(cell('Today', place) + cell(long, place)), ['Today', long]);
});

test('R4: looking finds what was merged by its id, before what only holds the word', () => {
  const click = { clickable: 'true' };
  const words = (text, id, bounds) => droid('TextView', bounds, { text, 'resource-id': `a:id/${id}` });
  const box = (inner) => droid('View', '[0,0][600,600]', {}, inner);
  const twice = parse('android', hierarchy(box(words('Total', 'old', '[0,100][400,200]')) + box(words('Total', 'sum', '[0,100][400,200]'))
    + droid('Button', '[0,900][400,980]', { ...click, text: 'More', 'resource-id': 'a:id/sum.more' })), DROID);
  assert.deepStrictEqual(look(twice, { id: 'sum' }).map((e) => e.text), ['Total']);
  const merged = parse('android', hierarchy(box(words('Total', 'old', '[0,100][400,200]')) + box(words('Total', 'sum_cell', '[0,100][400,200]'))), DROID);
  assert.deepStrictEqual(look(merged, { id: 'sum' }).map((e) => e.text), ['Total']);
});

test('R1: the receiver is the taker painted last, which drawing-order tells and the tree does not', () => {
  const click = { clickable: 'true' };
  const overlay = (order) => droid('FrameLayout', '[0,0][1080,2340]', { ...click, 'resource-id': 'a:id/loading', ...(order && { 'drawing-order': order }) });
  const pay = (order) => droid('Button', '[40,1500][1040,1650]', { ...click, text: 'Pay', ...(order && { 'drawing-order': order }) });
  // the two, in the order of the tree: what is on top of "Pay"
  for (const [what, inner, by] of [
    ['on top, first in the tree', overlay(2) + pay(1), 'loading'],
    ['below, last in the tree', pay(2) + overlay(1), null],
    ['not told of one: the order of the tree', overlay(2) + pay(), null],
    ['not told: the order of the tree', pay() + overlay(), 'loading'],
    ['not told of a third one: the order of the tree for all', overlay(2) + pay(1) + droid('View', '[0,0][10,10]'), null],
  ]) {
    assert.strictEqual(tapAt(parse('android', hierarchy(inner), DROID), { text: 'Pay' }).by || null, by, what);
  }
  // Inside is still told by the tree: what is in a thing lies on it, whatever the orders around say.
  const inner = parse('android', hierarchy(droid('View', '[0,0][600,600]', { ...click, 'drawing-order': 2 },
    droid('Button', '[0,100][400,200]', { ...click, text: 'Pay', 'drawing-order': 1 })) + droid('View', '[700,0][900,600]', { 'drawing-order': 1 })), DROID);
  assert.ok(!tapAt(inner, { text: 'Pay' }).by);
});

test('R1: two names in one thing that takes the touch are two, unless they lie on each other', () => {
  const list = (inner) => parse('android', hierarchy(droid('View', '[0,200][1080,1900]', { clickable: 'true' }, inner)), DROID);
  const words = (bounds) => droid('TextView', bounds, { text: 'Delete' });
  assert.strictEqual(find(list(words('[900,240][1040,300]') + words('[900,440][1040,500]')), { text: 'Delete' }).length, 2);
  // one over the other, in two containers
  const box = (inner) => droid('View', '[0,200][1080,1900]', {}, inner);
  assert.strictEqual(find(list(box(words('[900,240][1040,300]')) + box(words('[905,245][1045,305]'))), { text: 'Delete' }).length, 1);
});

test('R4: every node that is seen has its id for looking, and an id may be whole', () => {
  const xml = hierarchy(droid('ProgressBar', '[480,1100][600,1220]', { 'resource-id': 'com.shop:id/progressBar' })
    + droid('View', '[0,0][10,10]', { 'resource-id': 'com.shop:id/hidden', displayed: 'false' })
    + droid('View', '[0,3000][10,3100]', { 'resource-id': 'com.shop:id/below' })
    + droid('View', '[5,5][5,5]', { 'resource-id': 'com.shop:id/flat' })
    + droid('Button', '[40,1500][1040,1650]', { clickable: 'true', text: 'Pay', 'resource-id': 'com.shop:id/pay' }));
  const elements = parse('android', xml, DROID);
  assert.deepStrictEqual(elements.ids.map((e) => e.id), ['progressBar', 'pay']);
  assert.strictEqual(named(elements.ids, { id: 'progressBar' }).length, 1);
  assert.strictEqual(named(elements.ids, { id: 'com.shop:id/progressBar' }).length, 1);
  assert.strictEqual(find(elements, { id: 'com.shop:id/pay' }).length, 1);
  assert.strictEqual(find(elements, { id: 'com.other:id/pay' }).length, 0);
  assert.ok(!format(elements).join().includes('com.shop'));
  const iphone = parse('ios', app(ios('ActivityIndicator', { name: 'spinner', label: 'In progress', ...at(10, 10, 20, 20) })), PHONE);
  assert.strictEqual(named(iphone.ids, { id: 'spinner' }).length, 1);
});

test('R1: an iPhone "Other" guessed to be a button around another guess of its name: the inner one is the target', () => {
  const words = ios('StaticText', { label: 'Pay', ...at(180, 640, 30, 20) });
  const inner = ios('Other', { name: 'pay_btn', label: 'Pay', ...at(95, 630, 200, 44) }, words);
  const middle = ios('Other', { name: 'mid', label: 'Pay', ...at(20, 620, 350, 60) }, inner);
  const elements = parse('ios', app(ios('Other', { name: 'outer', label: 'Pay', ...at(0, 600, 390, 100) }, middle)), PHONE);
  assert.deepStrictEqual(format(elements), ['Button "Pay" id=pay_btn @195,652']);
  assert.ok(!tapAt(elements, { text: 'Pay' }).by);
  for (const id of ['outer', 'mid', 'pay_btn']) assert.strictEqual(look(elements, { id }).length, 1, id);
});

test('R1: in a field only what takes no touch is part of it', () => {
  const click = { clickable: 'true' };
  const field = (inner, attrs = {}) => parse('android', hierarchy(droid('EditText', '[40,500][1040,650]', { ...click, hint: 'Password', ...attrs }, inner)), DROID);
  const icon = (more) => droid('ImageView', '[480,520][600,630]', { 'content-desc': 'Show password', ...more });
  const shown = field(icon(click), { password: 'true', text: '•••' });
  assert.deepStrictEqual(shown.map((e) => e.type), ['SecureField', 'Image']);
  assert.ok(!tapAt(shown, { text: 'Show password' }).by);
  // The icon lies over the middle: the field is tapped beside it.
  const free = tapAt(shown, { text: 'Password' });
  assert.ok(!free.by && (free.x < 480 || free.x > 600), JSON.stringify(free));
  assert.deepStrictEqual(field(icon()).map((e) => e.type), ['Field']);
  // What is called what the field holds is its content, also if it takes a touch.
  const echo = field(droid('TextView', '[60,520][400,630]', { ...click, text: 'secret words' }), { text: 'secret words' });
  assert.deepStrictEqual(echo.map((e) => e.type), ['Field']);
  assert.ok(!format(echo, 80).join().includes('TextView'));
});

test('R1: an iPhone field without a label is called by its placeholder', () => {
  const field = (attrs) => parse('ios', app(ios('TextField', { ...attrs, ...at(20, 300, 300, 40) })), PHONE)[0];
  const both = field({ name: 'email', placeholderValue: 'Your email' });
  assert.deepStrictEqual([both.text, both.id], ['Your email', 'email']);
  assert.strictEqual(field({ name: 'email', placeholderValue: 'Your email', value: 'a@b.c' }).text, 'Your email');
  assert.strictEqual(field({ name: 'email' }).text, 'email');
  assert.strictEqual(field({ label: 'Email', name: 'email', placeholderValue: 'Your email' }).text, 'Email');
});

test('S3: the depth of an iPhone tree counts from the application, whatever wraps the XML', () => {
  const inner = ios('Window', at(0, 0, 390, 844), ios('Other', at(0, 0, 390, 844), ios('Button', { label: 'Pay', ...at(20, 100, 100, 40) })));
  assert.strictEqual(parse('ios', app(inner), PHONE).depth, 4);
  assert.strictEqual(parse('ios', ios('Application', at(0, 0, 390, 844), inner), PHONE).depth, 4);
  assert.strictEqual(parse('ios', app(''), PHONE).depth, 1);
  assert.strictEqual(parse('android', hierarchy(droid('Button', '[0,0][100,100]', { text: 'a' })), DROID).depth, 0);
});

test('iPhone: what is scrolled out of its list covers nothing and is not tapped there', () => {
  const card = (name, y) => ios('Button', { name, label: name, ...at(16, y, 358, 160) });
  const icon = ios('Other', { name: 'searchIcon', label: 'searchIcon', accessible: 'true', ...at(310, 55, 24, 24) });
  const screen = (inner) => parse('ios', app(ios('Window', at(0, 0, 390, 844), icon + ios('ScrollView', at(0, 100, 390, 650), inner))), PHONE);
  // The card goes on under the header, in the tree and after it, but it is cut at the top of the list.
  const under = screen(card('First', 20) + card('Second', 200));
  const point = (elements, name) => reach(elements, find(elements, { text: name })[0]);
  assert.deepStrictEqual(point(under, 'searchIcon'), { x: 322, y: 67 });
  const first = point(under, 'First');
  assert.ok(first.y >= 100 && first.y < 180, JSON.stringify(first));
  // All of the points that could be tapped are above the list.
  assert.match(String(point(screen(card('Gone', -70)), 'Gone').by), /its list/);
  // Without a list the card does cover the icon.
  const over = parse('ios', app(ios('Window', at(0, 0, 390, 844), icon + card('First', 20))), PHONE);
  assert.strictEqual(point(over, 'searchIcon').by, 'First');
  // A list in a list: both cut.
  const nested = screen(ios('ScrollView', at(0, 40, 390, 200), card('Slide', 30)));
  assert.deepStrictEqual(point(nested, 'searchIcon'), { x: 322, y: 67 });
});

test('iPhone: a thing without a name is listed by its place, when the phone counts it as one', () => {
  const other = (attrs, inner) => ios('Other', { ...attrs }, inner);
  const one = { accessible: 'true' };
  const list = (inner) => format(parse('ios', app(ios('Window', at(0, 0, 390, 844), inner)), PHONE));
  assert.deepStrictEqual(list(other({ ...one, ...at(340, 47, 34, 34) }, ios('Image', at(345, 52, 24, 24)))), ['Other @357,64']);
  assert.deepStrictEqual(list(other({ ...one, ...at(16, 357, 358, 121) })), ['Other @195,418']);
  // Only a wrapper; one that is not seen; the whole screen; one that something in it says more about; a part of a button.
  assert.deepStrictEqual(list(other(at(340, 47, 34, 34))), []);
  assert.deepStrictEqual(list(other({ ...one, visible: 'false', ...at(340, 47, 34, 34) })), []);
  assert.deepStrictEqual(list(other({ ...one, ...at(0, 0, 390, 844) })), []);
  assert.deepStrictEqual(list(other({ ...one, ...at(16, 357, 358, 121) }, ios('StaticText', { label: 'Hello', ...at(20, 360, 80, 20) }))), ['Text "Hello" @60,370']);
  assert.deepStrictEqual(list(ios('Button', { label: 'Pay', ...at(16, 357, 358, 60) }, other({ ...one, ...at(20, 360, 30, 30) }))), ['Button "Pay" @195,387']);
  // It covers nothing: that it takes touches is not known.
  const under = parse('ios', app(ios('Window', at(0, 0, 390, 844), ios('Button', { label: 'Pay', ...at(16, 357, 358, 60) }) + other({ ...one, ...at(16, 357, 358, 60) }))), PHONE);
  assert.deepStrictEqual(reach(under, find(under, { text: 'Pay' })[0]), { x: 195, y: 387 });
});

test('iPhone: a thing without a name that is scrolled out of its list is not listed, Android is not cut', () => {
  const hide = (y) => ios('Other', { accessible: 'true', ...at(335, y, 34, 34) });
  const list = (y) => format(parse('ios', app(ios('Window', at(0, 0, 390, 844), ios('ScrollView', at(0, 100, 390, 650), hide(y)))), PHONE));
  assert.deepStrictEqual([list(55), list(200)], [[], ['Other @352,217']]);
  const cut = parse('android', hierarchy(droid('ScrollView', '[0,300][1080,2000]', { scrollable: 'true' }, droid('Button', '[0,100][500,200]', { text: 'Up', clickable: 'true' }))), DROID);
  assert.ok(cut.every((e) => !e.clip));
  assert.deepStrictEqual(reach(cut, find(cut, { text: 'Up' })[0]), { x: 250, y: 150 });
});
