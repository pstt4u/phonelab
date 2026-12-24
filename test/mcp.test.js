// The MCP protocol and the tools, with a phone made of functions: the real queue of sessions, the real
// lives, feed and hiding of typed text.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createMcp } = require('../lib/mcp');
const { createTools, createScaler, INSTRUCTIONS } = require('../lib/mcp-tools');
const { createSessions } = require('../lib/sessions');
const { createLives } = require('../lib/life');
const { createTyped } = require('../lib/typed');
const { createFeed } = require('../lib/feed');
const { appLines } = require('../lib/phone-logs');

const INFO = { name: 'phonelab', version: '1' };
const node = (cls, bounds, attrs = {}, inner = '') => `<android.widget.${cls} class="android.widget.${cls}" package="com.shop" bounds="${bounds}" ${
  Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ')}>${inner}</android.widget.${cls}>`;
// A window at the place that is given: at rest it fills the screen.
const windowAt = (bounds, ...inner) => `<hierarchy width="1080" height="2340">${node('FrameLayout', bounds, {}, inner.join(''))}</hierarchy>`;
const page = (...inner) => windowAt('[0,0][1080,2340]', ...inner);
const button = (text, y, more = {}) => node('Button', `[100,${y}][500,${y + 100}]`, { text, clickable: 'true', ...more });

const until = async (check, what) => {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) assert.fail(`waited too long for: ${what}`);
    await new Promise((r) => setImmediate(r));
  }
};

// The register of typed texts of the server, as the tools see it, with what it was asked.
function recorded() {
  const real = createTyped();
  const calls = [];
  const noted = (name, ...args) => calls.push([name, ...args]);
  return {
    calls,
    add(p, text) { noted('add', p, text); real.add(p, text); },
    hide(value) { noted('hide', value); return real.hide(value); },
    hideWhole(value) { return real.hide(value, { starts: false }); },
    hideLine(line) { noted('hideLine', line); return real.hideLine(line); },
  };
}

// Appium and the phone behind it. on(call) may change them or answer in their place.
function fakePhone(xml = page(button('Log in', 100))) {
  const phone = { xml, front: 'com.shop', keyboard: false, windows: null, calls: [], sessions: new Map(), made: 0, hooks: [] };
  phone.request = async (method, url, body, options = {}) => {
    const call = { method, url, body, headers: options.headers || {}, script: body && body.script };
    phone.calls.push(call);
    for (const hook of phone.hooks) {
      const answer = await hook(call);
      if (answer !== undefined) return answer;
    }
    const ok = (value) => ({ code: 200, value });
    if (url === '/appium/sessions') return ok([...phone.sessions.values()]);
    if (url === '/session') {
      const id = `ours-${(phone.made += 1)}`;
      const caps = body.capabilities.alwaysMatch;
      phone.sessions.set(id, { id, capabilities: caps });
      return ok({ sessionId: id, capabilities: caps });
    }
    if (url.endsWith('/window/rect')) return ok({ width: 1080, height: 2340 });
    // The tree is of the app in front, unless a test keeps it behind.
    if (url.endsWith('/source')) {
      const xml = phone.multi && phone.windows ? phone.windows : phone.xml;
      return ok(phone.stale ? xml : xml.replaceAll('package="com.shop"', `package="${phone.front}"`));
    }
    if (url.endsWith('/appium/settings')) {
      if ('enableMultiWindows' in body.settings) phone.multi = body.settings.enableMultiWindows;
      return ok(null);
    }
    if (body && body.script === 'mobile: getCurrentPackage') return ok(phone.front);
    if (body && body.script === 'mobile: isKeyboardShown') return ok(phone.keyboard);
    // The active element of Android is the node that has the focus, told by which one of the nodes it is, and
    // its place is that of the moment it is asked. An iPhone tree has no bounds: its element is "e1".
    const nodes = () => phone.xml.match(/<[^<>]*bounds="[^"]*"[^<>]*>/g) || [];
    if (url.endsWith('/element/active')) {
      const at = nodes().findIndex((tag) => tag.includes('focused="true"'));
      return ok({ 'element-6066-11e4-a52e-4f735466cecf': at < 0 ? 'e1' : `el-${at}` });
    }
    const [, nth] = url.match(/\/element\/el-(\d+)\/rect$/) || [];
    if (nth !== undefined) {
      const [, x, y, x2, y2] = (nodes()[nth] || '').match(/bounds="\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]"/) || [];
      return ok(x === undefined ? null : { x: Number(x), y: Number(y), width: x2 - x, height: y2 - y });
    }
    return ok(null);
  };
  // What changed something on the phone.
  phone.actions = () => phone.calls.filter((c) => c.method === 'POST' && (c.url.endsWith('/actions') || /pressKey|activateApp|terminateApp|setClipboard|hideKeyboard/.test(c.script || '') || c.url.endsWith('/clear')));
  return phone;
}

function setup(t, { phone = fakePhone(), limits, client = false, logs = [], platform = 'android', both = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-mcp-'));
  const lives = createLives();
  lives.see(platform, 'SERIAL');
  const sessions = createSessions({ request: phone.request, capabilities: () => ({ platformName: platform === 'ios' ? 'iOS' : 'Android' }), lives });
  if (client) {
    phone.sessions.set('client-1', { id: 'client-1', capabilities: { platformName: 'Android' } });
    sessions.learn('client-1', platform);
  }
  const feed = createFeed({ file: path.join(dir, 'actions.log') });
  // What the tools say of the phone that an event is of, and ask for.
  const ofPhone = [];
  const theFeed = {
    ...feed,
    add: (p, kind, fields, more) => { ofPhone.push(['add', p, kind, more]); return feed.add(p, kind, fields, more); },
    errors: (p, id) => { ofPhone.push(['errors', p, id]); return feed.errors(p, id); },
  };
  const typed = recorded();
  const lab = { held: false, turn: 0, reader: undefined, quitting: false, logFile: path.join(dir, 'full.log'), skew: 0 };
  fs.writeFileSync(lab.logFile, logs.map((l) => `${l}\n`).join(''));
  // What the server notes of each phone when the headers of a request arrive.
  const arrival = () => Object.fromEntries(['ios', 'android'].map((p) => [p, { turn: lab.turn, held: lab.held, life: lives.current(p) }]));
  const { tools, instructions, settleStuck } = createTools({
    arrival: () => arrival(),
    state: (p) => ({ state: both || p === platform ? 'ready' : 'none', reason: null }),
    phone: () => ({ name: 'Test', os: '14' }),
    front: () => null,
    appium: () => ({ status: 'running', problem: null }),
    ensure: (p, options) => (lab.ensure || sessions.ensure)(p, options),
    current: (p) => sessions.current(p),
    held: () => lab.held,
    turn: () => lab.turn,
    lives,
    quitting: () => lab.quitting,
    request: phone.request,
    typed: typed.add,
    hide: typed.hide,
    hideWhole: typed.hideWhole,
    hideLine: typed.hideLine,
    feed: theFeed,
    appName: (p, id) => id,
    logs: (p) => ({ files: lab.files || [lab.logFile], filter: appLines(p, new Set([555]), lab.phone), apps: 1, reader: lab.reader }),
    screenshot: async (p, check) => { lab.asked = (lab.asked || 0) + 1; await lab.shooting; check(); return { png: Buffer.from('png') }; },
    scale: async (png, width) => (lab.noPicture === 'throws' ? Promise.reject(new Error('disk')) : lab.noPicture ? null : { data: Buffer.from('jpg'), type: 'image/jpeg', width }),
    saveScreenshot: async (p, check) => { if (lab.onShot) lab.onShot(); lab.check = check; return { ok: true, file: '/d/shot.png', png: Buffer.from('png') }; },
    saveLogs: async (p, check) => { await lab.saving; lab.savedLogs = true; lab.check = check; return '/d/logs'; },
    limits,
    now: () => Date.now() + lab.skew,
    // A pause moves the clock: nobody waits for real.
    wait: (ms) => new Promise((r) => { lab.skew += ms; setImmediate(r); }),
  });
  const mcp = createMcp({ tools, instructions, info: INFO });
  const call = async (name, args = {}, gone, session = 'one') => {
    const { body } = await mcp.answer({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      session ? { 'mcp-session-id': session } : {}, gone && { gone });
    if (body.error) return body.error;
    const { content, isError } = body.result;
    return { text: content[0].text, isError, content };
  };
  const written = async () => { await feed.close(); return fs.readFileSync(path.join(dir, 'actions.log'), 'utf8'); };
  t.after(async () => { await feed.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { phone, lab, lives, sessions, feed, typed, mcp, call, written, settleStuck, tools, arrival, ofPhone };
}

const told = (feed) => feed.all().map((e) => [e.kind, e.text]);

test('protocol: the era with initialize', async (t) => {
  const { mcp } = setup(t);
  const ask = (method, params, more = {}) => mcp.answer({ jsonrpc: '2.0', id: 7, method, params, ...more }, {});
  const hello = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  assert.strictEqual(hello.body.result.protocolVersion, '2025-06-18');
  assert.strictEqual(hello.body.result.instructions, INSTRUCTIONS);
  assert.ok(INSTRUCTIONS.length < 2000);
  assert.strictEqual((await ask('initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-11-25');
  assert.deepStrictEqual((await ask('ping')).body, { jsonrpc: '2.0', id: 7, result: {} });
  const list = (await ask('tools/list')).body.result;
  assert.deepStrictEqual(list.tools.map((x) => x.name), ['phones', 'screen', 'tap', 'type', 'swipe', 'drag', 'wait_for', 'press', 'app', 'logs', 'save']);
  assert.ok(!('resultType' in list) && list.tools.every((x) => x.description && x.inputSchema.type === 'object' && x.annotations));
  assert.strictEqual((await ask('resources/list')).body.error.code, -32601);
  assert.deepStrictEqual(await mcp.answer({ jsonrpc: '2.0', method: 'notifications/initialized' }, {}), { status: 202, body: null });
  assert.strictEqual((await mcp.answer([{ jsonrpc: '2.0', id: 1, method: 'ping' }], {})).body.error.code, -32600);
  assert.strictEqual((await mcp.answer({ id: 1 }, {})).status, 400);
});

test('protocol: the era where each request names its version', async (t) => {
  const { mcp } = setup(t);
  const meta = (version) => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': version } });
  const ask = (method, { version = '2026-07-28', params = {}, headers } = {}) => mcp.answer(
    { jsonrpc: '2.0', id: 1, method, params: { ...params, ...meta(version) } },
    { 'mcp-protocol-version': version, 'mcp-method': method, ...(params.name && { 'mcp-name': params.name }), ...headers });
  const found = (await ask('server/discover')).body.result;
  assert.strictEqual(found.resultType, 'complete');
  assert.strictEqual(found.supportedVersions[0], '2026-07-28');
  assert.strictEqual(found._meta['io.modelcontextprotocol/serverInfo'].name, 'phonelab');
  assert.ok((await ask('tools/list')).body.result.ttlMs >= 0);
  assert.strictEqual((await ask('tools/call', { params: { name: 'phones' } })).body.result.resultType, 'complete');
  const old = await ask('tools/list', { version: '1900-01-01' });
  assert.deepStrictEqual([old.status, old.body.error.code, old.body.error.data.requested], [400, -32022, '1900-01-01']);
  for (const headers of [{ 'mcp-method': 'ping' }, { 'mcp-protocol-version': undefined }, { 'mcp-name': 'tap' }]) {
    const bad = await ask('tools/call', { params: { name: 'phones' }, headers });
    assert.deepStrictEqual([bad.status, bad.body.error.code], [400, -32020]);
  }
  const unknown = await ask('ping');
  assert.deepStrictEqual([unknown.status, unknown.body.error.code], [404, -32601]);
});

test('protocol: wrong calls are errors of the protocol, a bug is a result without a stack', async () => {
  const mcp = createMcp({ info: INFO, instructions: '', tools: [{ name: 'x', inputSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }, run: () => { throw new TypeError('secret at /Users/somebody'); } }] });
  const call = async (params) => (await mcp.answer({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, {})).body;
  assert.match((await call({ name: 'nope' })).error.message, /unknown tool: nope/);
  for (const [args, message] of [[{}, /"a" is required/], [{ a: 1 }, /must be a string/], [{ a: 'y', b: 1 }, /unknown argument "b"/], ['y', /must be an object/]]) {
    const { error } = await call({ name: 'x', arguments: args });
    assert.strictEqual(error.code, -32602);
    assert.match(error.message, message);
  }
  const broken = await call({ name: 'x', arguments: { a: 'y' } });
  assert.strictEqual(broken.result.isError, true);
  assert.ok(!JSON.stringify(broken).match(/secret|\.js|Users/));
});

test('screen lists the phone, tap goes to the element and answers with what changed', async (t) => {
  const { phone, call, feed } = setup(t);
  const seen = await call('screen', { picture: 'small' });
  assert.match(seen.text, /screen 1080x2340/);
  assert.match(seen.text, /Button "Log in" @300,150/);
  assert.match(seen.text, /pixel x 2\.700/);
  assert.deepStrictEqual(seen.content[1], { type: 'image', data: Buffer.from('jpg').toString('base64'), mimeType: 'image/jpeg' });
  phone.hooks.push((c) => { if (c.url.endsWith('/actions')) phone.xml = page(button('Welcome', 100)); });
  const done = await call('tap', { text: 'log in' });
  assert.ok(!done.isError, done.text);
  assert.match(done.text, /tapped at 300,150: Button "Log in"[\s\S]*list changed: yes[\s\S]*Button "Welcome"/);
  const [first] = phone.actions()[0].body.actions[0].actions;
  assert.deepStrictEqual([first.x, first.y], [300, 150]);
  assert.deepStrictEqual(told(feed).at(-1), ['tapped', { target: 'Log in' }]);
  assert.ok(phone.calls.filter((c) => /\/(source|actions|execute\/sync)$/.test(c.url)).every((c) => c.headers['X-Appium-Is-Sensitive'] === 'true'));
});

// A screen whose field has the focus: typing needs no "into".
const focusedField = () => fakePhone(page(node('EditText', '[100,400][900,500]', { hint: 'Name', focused: 'true' }), button('Log in', 100)));

test('G1: once the user takes control, not one more command is sent, also in the middle of typing', async (t) => {
  const { phone, lab, call } = setup(t, { phone: focusedField() });
  phone.hooks.push((c) => { if (/pressKey/.test(c.script || '')) lab.held = true; });
  const out = await call('type', { text: 'abc' });
  assert.strictEqual(out.isError, true);
  assert.match(out.text, /user has the phone/);
  assert.strictEqual(phone.actions().length, 1);
  for (const [name, args] of [['tap', { x: 1, y: 1 }], ['swipe', { direction: 'down' }], ['press', { button: 'home' }], ['app', { action: 'open', id: 'com.shop' }]]) {
    assert.match((await call(name, args)).text, /user has the phone/, name);
  }
  assert.strictEqual(phone.actions().length, 1);
  assert.match((await call('screen')).text, /Log in/, 'reading is allowed');
});

test('G2: a call whose connection is over sends nothing to the next one', async (t) => {
  const { phone, lives, call } = setup(t, { phone: focusedField() });
  phone.hooks.push((c) => { if (/pressKey/.test(c.script || '')) lives.renew('android'); });
  const out = await call('type', { text: 'abc' });
  assert.match(out.text, /reconnected/);
  assert.strictEqual(phone.actions().length, 1);

  const other = setup(t);
  other.phone.hooks.push((c) => { if (c.url === '/session') other.lives.see('android', 'ANOTHER'); });
  assert.strictEqual((await other.call('tap', { x: 1, y: 1 })).isError, true);
  assert.strictEqual(other.phone.actions().length, 0);
});

test('G3: a password is in no answer, typed text in no feed line', async (t) => {
  const field = (text, more) => node('EditText', '[100,400][900,500]', { text, hint: 'Secret', ...more });
  const phone = fakePhone(page(field('Secret', { 'showing-hint': 'true', focused: 'true' })));
  const { call, feed, written } = setup(t, { phone });
  // What the phone shows afterwards: the field with the text, another with a password, a line that echoes it.
  phone.hooks.push((c) => {
    if (/pressKey|setClipboard/.test(c.script || '')) {
      phone.xml = page(field('hunter2 pass', {}), node('EditText', '[100,600][900,700]', { text: 'oldpassword', password: 'true' }),
        button('hunter2 pass', 800), button('Go', 1000));
    }
  });
  const out = await call('type', { text: 'hunter2 pass', into: 'Secret', enter: true });
  assert.ok(!out.isError, out.text);
  assert.match(out.text, /typed 12 characters into "Secret"/);
  const seen = await call('screen');
  const missed = await call('tap', { text: 'nothing like it' });
  const named = await call('tap', { text: 'Go' });
  for (const answer of [out, seen, missed, named]) assert.ok(!/oldpassword/.test(answer.text), answer.text);
  assert.match(seen.text, /Field "Secret" @500,450 = "hunter2 pass"/);
  assert.match(seen.text, /SecureField @500,650 filled, 11 characters/);
  // A button that shows the text: its name does not reach the feed.
  await call('tap', { x: 300, y: 850 });
  phone.xml = page(button('hunter2 pass', 800));
  await call('tap', { text: 'hunter2 pass' });
  assert.deepStrictEqual(told(feed).at(-1), ['tapped', { target: '…' }]);
  assert.ok(!(await written()).match(/hunter2|oldpassword/));
});

test('G5: a session that takes long is waited for once, and no call outlasts its limit', async (t) => {
  const phone = fakePhone();
  let finish;
  const started = new Promise((resolve) => { finish = resolve; });
  phone.hooks.push((c) => (c.url === '/session' ? started.then(() => undefined) : undefined));
  const { call } = setup(t, { phone, limits: { session: 100 } });
  const first = await call('tap', { x: 5, y: 5 });
  assert.strictEqual(first.isError, true);
  assert.strictEqual(first.text, 'the session is still starting, call again');
  const second = call('tap', { x: 5, y: 5 });
  finish();
  assert.ok(!(await second).isError);
  assert.strictEqual(phone.calls.filter((c) => c.url === '/session').length, 1);

  // A phone that does not answer a read: the call ends, and nothing is sent after it.
  const slow = fakePhone();
  let release;
  const hung = new Promise((resolve) => { release = resolve; });
  slow.hooks.push((c) => (c.url.endsWith('/source') ? hung.then(() => undefined) : undefined));
  const late = setup(t, { phone: slow, limits: { call: 200 } });
  const at = Date.now();
  const out = await late.call('tap', { x: 5, y: 5 });
  assert.match(out.text, /did not finish in time|ran out of time/);
  assert.ok(Date.now() - at < 3000);
  release();
  await until(() => slow.calls.some((c) => c.url.endsWith('/source')), 'the read');
  for (let i = 0; i < 50; i += 1) await new Promise((r) => setImmediate(r));
  assert.strictEqual(slow.actions().length, 0);
});

test('G6: a missing or ambiguous target is not tapped, and the answer says what is there', async (t) => {
  const phone = fakePhone(page(button('Add to cart', 100), button('Add to cart', 600), button('Checkout', 900)));
  const { call, feed } = setup(t, { phone });
  const two = await call('tap', { text: 'Add to cart' });
  assert.strictEqual(two.isError, true);
  assert.match(two.text, /2 elements are[\s\S]*1\. Button "Add to cart" @300,150[\s\S]*2\. Button "Add to cart" @300,650/);
  const none = await call('tap', { text: 'Chekout' });
  assert.match(none.text, /no element with text "Chekout"[\s\S]*Closest on screen:\n {2}1\. Button "Checkout"/);
  assert.strictEqual((await call('type', { text: 'x', into: 'nothing' })).isError, true);
  assert.strictEqual((await call('tap', { x: 5000, y: 5 })).isError, true);
  assert.strictEqual(phone.actions().length, 0);
  assert.ok(told(feed).some(([kind, text]) => kind === 'notFound' && text.target === 'Chekout'));
});

test('G7: a tap goes where the element is now, never under the keyboard or off the screen', async (t) => {
  const phone = fakePhone(page(button('Next', 100)));
  const { call } = setup(t, { phone });
  await call('screen');
  phone.xml = page(button('Next', 1500));
  await call('tap', { text: 'Next' });
  assert.strictEqual(phone.actions()[0].body.actions[0].actions[0].y, 1550);

  phone.keyboard = true;
  phone.windows = page('<android.widget.FrameLayout package="com.samsung.android.honeyboard" bounds="[0,1332][1080,2340]"></android.widget.FrameLayout>');
  assert.match((await call('tap', { text: 'Next' })).text, /covered/);
  assert.strictEqual(phone.multi, false, 'all windows were asked for one read only');
  phone.keyboard = false;
  phone.xml = page(button('Next', 2600));
  assert.match((await call('tap', { text: 'Next' })).text, /off the screen/);
  assert.strictEqual(phone.actions().length, 1);
});

test('G8: a long screen and a long log are cut, and the answer says so', async (t) => {
  const phone = fakePhone(page(...Array.from({ length: 300 }, (_, i) => button(`item ${i} ${'x'.repeat(200)}`, i * 7))));
  const logs = Array.from({ length: 1000 }, (_, i) => `12-22 10:00:00.000 I/Shop( 555): line ${i} ${'y'.repeat(300)}`);
  logs[10] = '12-22 10:00:00.000 E/AndroidRuntime( 555): boom';
  const { call } = setup(t, { phone, logs });
  const seen = await call('screen');
  assert.ok(seen.text.length < 20000);
  assert.match(seen.text, /\(220 more elements not shown\)/);
  const out = await call('logs');
  assert.ok(out.text.length < 22000 && out.text.split('\n').length < 210, `${out.text.length}`);
  assert.match(out.text, /errors:\n.*boom\nlog:/);
  assert.match(out.text, /line 999 /);
  assert.match(out.text, /earlier lines left out/);
});

test('logs: errors only, a plain search, and what is new since the last call', async (t) => {
  const line = (time, text) => `${time} I/Shop( 555): ${text}`;
  const { call, lab } = setup(t, { logs: [line('12-22 10:00:00.000', 'a.b (first)'), line('12-22 10:00:01.000', 'axb'), '12-22 10:00:02.000 E/AndroidRuntime( 555): crash', line('12-22 10:00:03.000', 'other app').replace('555', '999')] });
  assert.ok(!(await call('logs')).text.includes('other app'));
  assert.match((await call('logs', { search: 'a.b' })).text, /first/);
  assert.ok(!(await call('logs', { search: 'a.b' })).text.includes('axb'));
  const errors = await call('logs', { errors_only: true });
  assert.ok(errors.text.includes('crash') && !errors.text.includes('axb'));
  const later = new Date(Date.now() + 60000);
  const two = (n) => String(n).padStart(2, '0');
  fs.appendFileSync(lab.logFile, `${line(`${two(later.getMonth() + 1)}-${two(later.getDate())} ${two(later.getHours())}:${two(later.getMinutes())}:${two(later.getSeconds())}.000`, 'fresh')}\n`);
  const since = await call('logs', { since_last: true });
  assert.ok(since.text.includes('fresh') && !since.text.includes('axb'), since.text);
});

test('G9: settings are changed on our own session only', async (t) => {
  const phone = fakePhone();
  phone.keyboard = true;
  const theirs = setup(t, { phone, client: true });
  assert.ok(!(await theirs.call('tap', { x: 5, y: 5 })).isError);
  assert.match((await theirs.call('screen')).text, /keyboard is open/);
  assert.deepStrictEqual(phone.calls.filter((c) => c.url.endsWith('/appium/settings')), []);

  const ours = setup(t);
  await ours.call('screen');
  await ours.call('screen');
  assert.deepStrictEqual(ours.phone.calls.filter((c) => c.url.endsWith('/appium/settings')).map((c) => c.body.settings), [{ waitForIdleTimeout: 0 }]);
});

test('one action at a time: the second waits until the first has read its screen', async (t) => {
  const { phone, call } = setup(t);
  await Promise.all([call('tap', { x: 1, y: 1 }), call('tap', { x: 2, y: 2 })]);
  const order = phone.calls.filter((c) => c.url.endsWith('/source') || c.url.endsWith('/actions')).map((c) => (c.url.endsWith('/actions') ? 'A' : 's')).join('');
  assert.match(order, /^sAss+As+$/);
});

test('swipe stays inside the safe zone and goes on until the text or the end', async (t) => {
  const list = (top) => node('ScrollView', '[0,0][1080,2340]', { scrollable: 'true' }, button(`row ${top}`, 100));
  const phone = fakePhone(page(list(0)));
  const { call, feed } = setup(t, { phone });
  let at = 0;
  phone.hooks.push((c) => { if (c.url.endsWith('/actions') && at < 3) phone.xml = page(list(at += 1)); });
  const found = await call('swipe', { direction: 'down', until_text: 'row 2' });
  assert.match(found.text, /"row 2" found \(2 swipes down\)/);
  const steps = phone.actions()[0].body.actions[0].actions;
  assert.deepStrictEqual(steps.map((s) => [s.type, s.y, s.duration]), [['pointerMove', 1563, 0], ['pointerDown', undefined, undefined],
    ['pointerMove', 777, 300], ['pause', undefined, 100], ['pointerUp', undefined, undefined]]);
  assert.deepStrictEqual(told(feed), [['swiped', { dir: 'up' }]]);
  assert.match((await call('swipe', { direction: 'down', until_text: 'never' })).text, /this is the end/);
});

test('wait_for: there, gone, and not in time', async (t) => {
  const phone = fakePhone(page(button('Loading', 100)));
  const { call } = setup(t, { phone });
  let reads = 0;
  phone.hooks.push((c) => { if (c.url.endsWith('/source') && (reads += 1) === 3) phone.xml = page(button('Done', 100)); });
  assert.match((await call('wait_for', { text: 'Done' })).text, /"Done" is there after/);
  assert.match((await call('wait_for', { text: 'Loading', gone: true })).text, /is gone/);
  const late = await call('wait_for', { text: 'Never', timeout: 0 });
  assert.strictEqual(late.isError, true);
  assert.match(late.text, /did not appear[\s\S]*Button "Done"/);
});

test('app under test: another app in front is warned about, a system dialog is not leaving', async (t) => {
  const { phone, call } = setup(t);
  assert.ok(!(await call('app', { action: 'open', id: 'com.shop' })).text.includes('WARNING'));
  phone.front = 'com.other';
  assert.match((await call('tap', { x: 1, y: 1 })).text, /^WARNING: in front is com\.other.*app action="open" id="com\.shop"/);
  phone.front = 'com.google.android.permissioncontroller';
  assert.match((await call('tap', { x: 1, y: 1 })).text, /^NOTE: a system dialog/);
  assert.ok(!(await call('app', { action: 'close' })).text.includes('WARNING'));
  assert.strictEqual(phone.actions().at(-1).script, 'mobile: terminateApp');
  assert.strictEqual((await call('app', { action: 'open', id: 'x; rm' })).isError, true);
});

test('save keeps what is asked and notes it', async (t) => {
  const { call, feed } = setup(t);
  const out = await call('save', { screenshot: true, logs: true, note: 'Button does nothing', title: 'Cart' });
  assert.match(out.text, /screenshot: \/d\/shot\.png\nlogs: \/d\/logs/);
  assert.deepStrictEqual(told(feed), [['note', { message: 'Cart: Button does nothing' }]]);
  assert.strictEqual((await call('save', {})).isError, true);
});

test('the copy of a screenshot leaves no file, also when sips fails', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = createScaler({ dir, execFile: (file, args, options, done) => { fs.writeFileSync(args.at(-1), 'small'); done(null); } });
  assert.strictEqual(String((await good(Buffer.from('p'), 400)).data), 'small');
  const bad = createScaler({ dir, execFile: (file, args, options, done) => { fs.writeFileSync(args.at(-1), 'half'); done(new Error('no')); } });
  assert.strictEqual(await bad(Buffer.from('p'), 400), null);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('iPhone: the cheap read while waiting, the full one for the answer, back is the edge swipe', async (t) => {
  const xml = '<AppiumAUT><XCUIElementTypeApplication x="0" y="0" width="390" height="844"><XCUIElementTypeButton label="Pay" x="20" y="100" width="100" height="40"/></XCUIElementTypeApplication></AppiumAUT>';
  const phone = fakePhone(xml);
  phone.hooks.push((c) => {
    if (c.url.endsWith('/window/rect')) return { code: 200, value: { width: 390, height: 844 } };
    if (c.script === 'mobile: source') return { code: 200, value: xml };
    if (c.script === 'mobile: activeAppInfo') return { code: 200, value: { bundleId: 'com.ios.shop', name: 'Shop' } };
    if (c.url.endsWith('/elements')) return { code: 200, value: [APP] };
    return undefined;
  });
  const { call } = setup(t, { phone, platform: 'ios' });
  const out = await call('press', { button: 'back' });
  assert.match(out.text, /pressed back\nlist changed: no\nback did nothing[^\n]*\n[^\n]*picture[^\n]*\napp in front: Shop \(com\.ios\.shop\)\nButton "Pay" @70,120/);
  const order = phone.calls.filter((c) => c.script === 'mobile: source' || /\/(source|actions)$/.test(c.url)).map((c) => (c.script ? 'cheap' : c.url.split('/').pop()));
  // The full list is made of the last cheap read and of the question for the invisible.
  assert.deepStrictEqual(order, ['cheap', 'actions', 'cheap', 'cheap']);
  assert.deepStrictEqual(phone.calls.find((c) => c.script === 'mobile: source').body.args[0], { format: 'xml', excludedAttributes: 'visible' });
  assert.strictEqual(phone.actions()[0].body.actions[0].actions[0].x, 1);
  assert.deepStrictEqual(phone.calls.find((c) => c.url.endsWith('/appium/settings')).body.settings,
    { animationCoolOffTimeout: 0, snapshotMaxDepth: 62, shouldUseCompactResponses: false, elementResponseAttributes: 'type,label,attribute/name,rect' });
});

// The rules of acting, one test or more for each.

const field = (bounds, more = {}) => node('EditText', bounds, more);
const label = (text, bounds) => node('TextView', bounds, { text });
const scroll = (bounds, ...inner) => node('ScrollView', bounds, { scrollable: 'true' }, inner.join(''));
const BOARD = '<android.widget.FrameLayout package="com.samsung.android.honeyboard" bounds="[0,1332][1080,2340]"></android.widget.FrameLayout>';
const points = (phone) => phone.actions().filter((c) => c.url.endsWith('/actions')).map((c) => c.body.actions[0].actions.filter((a) => a.type === 'pointerMove').map((a) => [a.x, a.y]));
const ok = (value) => ({ code: 200, value });
const APPIUM_IOS = (full, cheap = full) => (c) => {
  if (c.url.endsWith('/window/rect')) return ok({ width: 390, height: 844 });
  if (c.url.endsWith('/source')) return ok(full());
  if (c.script === 'mobile: source') return ok(cheap());
  if (c.script === 'mobile: activeAppInfo') return ok({ bundleId: 'com.ios.shop', name: 'Shop' });
  return undefined;
};
const iosPage = (...inner) => `<AppiumAUT><XCUIElementTypeApplication x="0" y="0" width="390" height="844">${inner.join('')}</XCUIElementTypeApplication></AppiumAUT>`;

test('R1: a part of a name never acts, the candidates are listed', async (t) => {
  const phone = fakePhone(page(button('Continue with Facebook', 100), button('Reserve', 600, { 'resource-id': 'a:id/book_now' }),
    button('Delete account', 900), button('Delete', 2400)));
  const { call } = setup(t, { phone });
  const part = await call('tap', { text: 'Continue' });
  assert.strictEqual(part.isError, true);
  assert.match(part.text, /only contain it[\s\S]*1\. Button "Continue with Facebook" @300,150/);
  assert.match((await call('tap', { text: 'OK' })).text, /no element/);
  assert.match((await call('tap', { id: 'book' })).text, /only contain it/);
  assert.match((await call('tap', { text: 'Delete' })).text, /off the screen/);
  assert.strictEqual(phone.actions().length, 0);
  assert.match((await call('wait_for', { text: 'continue with', timeout: 0 })).text, /is there[\s\S]*matched: Button "Continue with Facebook"/);
  assert.strictEqual((await call('wait_for', { text: 'ok', timeout: 0 })).isError, true, 'whole words only');
});

test('R2: the point belongs to the target', async (t) => {
  const card = node('ViewGroup', '[0,200][1080,900]', { clickable: 'true' }, label('Red shoes', '[50,220][900,300]') + node('Button', '[300,500][780,600]', { text: 'Buy now', clickable: 'true' }));
  const phone = fakePhone(page(card));
  const { call } = setup(t, { phone });
  assert.ok(!(await call('tap', { text: 'Red shoes' })).isError);
  assert.deepStrictEqual(points(phone)[0][0], [475, 260]);

  // A button that lies over all of another one.
  const under = fakePhone(page(button('Next', 100), node('Button', '[0,0][1080,400]', { text: 'Offer', clickable: 'true' })));
  const other = setup(t, { phone: under });
  assert.match((await other.call('tap', { text: 'Next' })).text, /is covered by "Offer"/);
  assert.strictEqual(under.actions().length, 0);
});

test('R3: nothing is typed into a label, or before the field has the focus', async (t) => {
  const form = (focused) => page(label('Password', '[0,300][300,380]'),
    field('[0,100][900,200]', { 'resource-id': 'a:id/mail', focused: String(focused === 'mail') }),
    field('[0,400][900,500]', { 'resource-id': 'a:id/secret', focused: String(focused === 'secret') }));
  const phone = fakePhone(form('mail'));
  const { call } = setup(t, { phone });
  const wrong = await call('type', { text: 'pw12345', into: 'Password' });
  assert.match(wrong.text, /no field is called "Password"[\s\S]*id=mail[\s\S]*id=secret/);
  assert.strictEqual(phone.actions().length, 0);
  const stayed = await call('type', { text: 'pw12345', into: 'secret' });
  assert.match(stayed.text, /did not take the focus/);
  assert.ok(phone.actions().every((c) => c.url.endsWith('/actions')), 'a tap and no key');
  phone.hooks.push((c) => { if (c.url.endsWith('/actions')) phone.xml = form('secret'); });
  assert.match((await call('type', { text: 'ab', into: 'secret' })).text, /typed 2 characters into "secret"/);

  const none = setup(t);
  assert.match((await none.call('type', { text: 'x' })).text, /no field has the focus/);
  assert.strictEqual(none.phone.actions().length, 0);
});

test('R4: an ordinary field shows its value, a password never, and no search matches either', async (t) => {
  const long = 'L'.repeat(75);
  const phone = fakePhone(page(field('[0,100][900,200]', { text: 'a@private.example', 'resource-id': 'a:id/mail' }),
    field('[0,300][900,400]', { text: long, 'resource-id': 'a:id/bio' }), field('[0,500][900,600]', { text: 'topsecret', password: 'true', 'resource-id': 'a:id/pw' })));
  const { call, written } = setup(t, { phone });
  const seen = await call('screen');
  assert.match(seen.text, /Field id=mail @450,150 = "a@private\.example"/);
  assert.match(seen.text, new RegExp(`id=bio @450,350 = "${'L'.repeat(60)}" \\(75 characters\\)`));
  assert.match(seen.text, /SecureField id=pw @450,550 filled, 9 characters/);
  const tapped = await call('tap', { id: 'mail' });
  // Before any call that asks for the content by name.
  assert.ok(!(await written()).match(/a@private|LLLL|topsecret/));
  const answers = [seen, tapped, await call('wait_for', { text: 'a@private.example', timeout: 0 }),
    await call('swipe', { direction: 'down', until_text: 'private' }), await call('tap', { text: 'nothing' })];
  for (const { text } of answers) assert.ok(!text.includes('topsecret'), text);
  assert.strictEqual(answers[2].isError, true);
  assert.ok(!answers[3].text.includes('Matched'));
});

test('R4: typed text is shown on the screen and hidden in the feed, the logs and the note', async (t) => {
  const long = `first line of it\n${'z'.repeat(600)} tail`;
  const phone = focusedField();
  const { call, typed, written } = setup(t, { phone, logs: ['12-22 10:00:00.000 I/Shop( 555): searched hunter2'] });
  await call('type', { text: 'hunter2' });
  await call('type', { text: long });
  for (let i = 0; i < 60; i += 1) typed.add('android', `filler number ${i}`);
  phone.sessions.clear();
  phone.xml = page(button('hunter2', 100), button('first line of it', 300), button('z'.repeat(500), 500));
  assert.match((await call('screen')).text, /Button "hunter2"[\s\S]*first line of it/);
  await call('tap', { text: 'hunter2' });
  await call('tap', { text: 'first line of it' });
  await call('tap', { text: 'z'.repeat(500) });
  await call('save', { note: 'hunter2 stays', title: 'hunter2' });
  assert.ok(!(await call('logs')).text.includes('hunter2'));
  assert.ok(!(await written()).match(/hunter2|first line|zzzz/));
});

test('R4: what Appium says of a failed action reaches the answer and the feed without the typed text', async (t) => {
  const phone = focusedField();
  const x = setup(t, { phone });
  await x.call('type', { text: 'hunter2' });
  phone.hooks.push((c) => (c.url.endsWith('/actions') ? { code: 500, value: { error: 'unknown error', message: 'cannot do hunter2' } } : undefined));
  const out = await x.call('tap', { x: 1, y: 1 });
  assert.match(out.text, /cannot do …/);
  assert.ok(!(await x.written()).includes('hunter2'));
});

test('R5: a swipe stays in the list, above the keyboard, and never goes nowhere', async (t) => {
  const low = fakePhone(page(scroll('[0,1600][1080,2340]', button('a', 1700))));
  assert.ok(!(await setup(t, { phone: low }).call('swipe', { direction: 'down' })).isError);
  assert.deepStrictEqual(points(low)[0], [[540, 2069], [540, 1801]]);

  const typing = fakePhone(page(scroll('[0,0][1080,2340]', button('a', 100))));
  typing.keyboard = true;
  typing.windows = page(scroll('[0,0][1080,2340]', button('a', 100)), BOARD);
  await setup(t, { phone: typing }).call('swipe', { direction: 'down' });
  const [from, to] = points(typing)[0];
  assert.ok(from[1] < 1332 && to[1] < from[1] && to[1] >= 187, `${from} ${to}`);

  const tiny = fakePhone(page(scroll('[0,2200][1080,2340]', button('a', 2210))));
  assert.match((await setup(t, { phone: tiny }).call('swipe', { direction: 'down' })).text, /no room to swipe/);
  assert.strictEqual(tiny.actions().length, 0);
});

test('R6: gone on an iPhone is told by the full reads, a failure is a wait in the feed', async (t) => {
  const spinner = (visible) => iosPage(`<XCUIElementTypeStaticText label="Loading" ${visible} x="20" y="100" width="100" height="40"/>`);
  let full = spinner('visible="false"');
  const phone = fakePhone();
  phone.hooks.push(APPIUM_IOS(() => full, () => spinner('')));
  const { call, feed } = setup(t, { phone, platform: 'ios' });
  assert.match((await call('wait_for', { text: 'Loading', gone: true, timeout: 0 })).text, /is gone/);
  full = spinner('');
  assert.strictEqual((await call('wait_for', { text: 'Loading', gone: true, timeout: 0 })).isError, true);
  assert.strictEqual(told(feed).at(-1)[0], 'waited');
});

test('R7: since_last is a place in the file, over a rotation, whatever the times say', async (t) => {
  const line = (text, time = '12-22 10:00:00.000') => `${time} I/Shop( 555): ${text}`;
  const x = setup(t, { logs: [line('old one', '12-31 23:59:59.000')] });
  await x.call('logs');
  fs.appendFileSync(x.lab.logFile, `${line('earlier stamp', '01-01 00:00:00.000')}\n`);
  const next = await x.call('logs', { since_last: true });
  assert.ok(next.text.includes('earlier stamp') && !next.text.includes('old one'), next.text);
  fs.appendFileSync(x.lab.logFile, `${line('before rotation')}\n`);
  fs.renameSync(x.lab.logFile, `${x.lab.logFile}.1`);
  fs.writeFileSync(x.lab.logFile, `${line('after rotation')}\n`);
  x.lab.files = [`${x.lab.logFile}.1`, x.lab.logFile];
  const turned = await x.call('logs', { since_last: true });
  assert.match(turned.text, /before rotation[\s\S]*after rotation/);
  assert.ok(!turned.text.includes('earlier stamp'), turned.text);
});

test('R7: a tail that was cut begins at the mark of a phone', async (t) => {
  const other = Array.from({ length: 30000 }, () => `12-22 10:00:00.000 I/Other( 777): ${'y'.repeat(80)}`);
  const x = setup(t, { limits: { logScan: 2 * 1024 * 1024 }, logs: ['[Phone Lab] start #aaaaaaaa', ...other, '12-22 10:00:01.000 E/AndroidRuntime( 888): crash of the other phone',
    '[Phone Lab] start #bbbbbbbb', '12-22 10:00:02.000 I/Shop( 555): of this one'] });
  const out = await x.call('logs');
  assert.ok(out.text.includes('of this one') && !out.text.includes('crash of the other'), out.text);
});

test('R8: with a dialog, the answer to an action starts with it', async (t) => {
  const many = Array.from({ length: 25 }, (_, i) => button(`item ${i}`, i * 40));
  const phone = fakePhone(page(...many, node('LinearLayout', '[100,900][900,1500]', { 'resource-id': 'android:id/parentPanel' }, button('Confirm', 1200))));
  const out = await setup(t, { phone }).call('tap', { x: 1, y: 1 });
  assert.match(out.text, /a dialog is open\nButton "Confirm"[^\n]*\(dialog\)\n\(25 elements behind the dialog\)/);
});

test('R9: an action without an answer may have been done', async (t) => {
  const lost = fakePhone();
  lost.hooks.push((c) => (c.url.endsWith('/actions') ? null : undefined));
  assert.match((await setup(t, { phone: lost }).call('tap', { text: 'Log in' })).text, /may have been done[\s\S]*before you repeat/);

  const phone = focusedField();
  let keys = 0;
  phone.hooks.push((c) => (/pressKey/.test(c.script || '') && (keys += 1) === 2 ? null : undefined));
  const out = await setup(t, { phone }).call('type', { text: 'abc' });
  assert.match(out.text, /may have been done[\s\S]*confirmed: 1 of 3 characters/);
});

test('R10: a client that closed the connection gets no more commands sent for it', async (t) => {
  const phone = fakePhone(page(scroll('[0,0][1080,2340]', button('row 0', 100))));
  let swipes = 0;
  phone.hooks.push((c) => { if (c.url.endsWith('/actions')) phone.xml = page(scroll('[0,0][1080,2340]', button(`row ${swipes += 1}`, 100))); });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  phone.hooks.push((c) => (c.url.endsWith('/actions') && swipes === 2 ? held.then(() => undefined) : undefined));
  const x = setup(t, { phone });
  let closed = false;
  const server = http.createServer((req, res) => { res.on('close', () => { closed = true; }); x.mcp.handler(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const request = http.request({ port: server.address().port, host: '127.0.0.1', method: 'POST', headers: { 'content-type': 'application/json' } });
  request.on('error', () => {});
  request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'swipe', arguments: { direction: 'down', until_text: 'never' } } }));
  await until(() => swipes === 2, 'two swipes');
  request.destroy();
  await until(() => closed, 'the server to see it');
  release();
  // The next action of the phone waits its turn: when it is done, the swiping call has ended.
  await x.call('tap', { x: 1, y: 1 });
  assert.strictEqual(phone.actions().length, 3, 'two swipes and the tap');
});

test('R11: a keyboard that is not known counts as open', async (t) => {
  const phone = fakePhone(page(button('Next', 2000)));
  phone.hooks.push((c) => (c.script === 'mobile: isKeyboardShown' ? null : undefined));
  assert.match((await setup(t, { phone }).call('tap', { text: 'Next' })).text, /covered/);
  assert.strictEqual(phone.actions().length, 0);
});

test('R11: all windows are on for one read at a time, and are ended before the next', async (t) => {
  const phone = fakePhone(page(button('Next', 100)));
  phone.keyboard = true;
  phone.windows = page(button('Next', 100), BOARD);
  const { call } = setup(t, { phone });
  await call('screen');
  phone.calls.length = 0;
  await Promise.all([call('screen'), call('screen')]);
  const order = () => phone.calls.map((c) => (c.url.endsWith('/source') ? 's' : c.url.endsWith('/appium/settings') ? (c.body.settings.enableMultiWindows ? 'W' : 'w') : '')).join('');
  assert.strictEqual(order(), 'sWswsWsw');

  let broken = true;
  phone.hooks.push((c) => (broken && c.body && c.body.settings && c.body.settings.enableMultiWindows === false ? { code: 500, value: { error: 'unknown error' } } : undefined));
  await call('screen');
  phone.calls.length = 0;
  assert.match((await call('screen')).text, /did not end showing all windows/);
  assert.strictEqual(order(), 'w');
  broken = false;
  phone.calls.length = 0;
  assert.ok(!(await call('screen')).isError);
  assert.strictEqual(order(), 'wsWsw');
});

test('a name of the app cannot look like the format', async (t) => {
  const phone = fakePhone(page(button('x&quot; @9,9 disabled', 100, { 'resource-id': 'a:id/my button' })));
  const out = await setup(t, { phone }).call('screen');
  assert.match(out.text, /Button "x\\" @9,9 disabled" id="my button" @300,150/);
});

test('save ends where the phone was changed, and says that a slow one goes on', async (t) => {
  const x = setup(t);
  x.lab.onShot = () => x.lives.renew('android');
  const out = await x.call('save', { screenshot: true, logs: true });
  assert.strictEqual(out.isError, true);
  assert.match(out.text, /screenshot: \/d\/shot\.png\nlogs not saved: the phone was disconnected[^\n]*\nnoted/);
  assert.ok(!x.lab.savedLogs);

  const slow = setup(t, { limits: { call: 20 } });
  let finish;
  slow.lab.saving = new Promise((resolve) => { finish = resolve; });
  assert.match((await slow.call('save', { logs: true })).text, /goes on/);
  finish();
});

test('pictures that an ended server left are removed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['picture-12-1.png', 'picture-12-1.jpg', 'full.log']) fs.writeFileSync(path.join(dir, name), 'x');
  createScaler({ dir, execFile: () => {} }).clean();
  assert.deepStrictEqual(fs.readdirSync(dir), ['full.log']);
});

test('protocol: an old version named in _meta is served as the old era', async (t) => {
  const { mcp } = setup(t);
  const params = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-06-18' } };
  const { body } = await mcp.answer({ jsonrpc: '2.0', id: 1, method: 'tools/list', params }, {});
  assert.strictEqual(body.result.tools.length, 11);
});

// What the runs on real phones asked for.

const xc = (type, label, x, y, w, h, more = '') => `<XCUIElementType${type} ${label === null ? '' : `name="${label}" label="${label}"`} ${more} x="${x}" y="${y}" width="${w}" height="${h}"/>`;
// What an iPhone answers to the question for the invisible: only what the query asks for, and always the app.
// "name" is the type; the name is null without one. unseen: type, label, x, y, w, h, name (else the label).
const APP = { type: 'XCUIElementTypeApplication', name: 'XCUIElementTypeApplication', label: 'Shop', 'attribute/name': 'Shop', rect: { x: 0, y: 0, width: 390, height: 844 } };
function unseenOf(query, unseen) {
  const [, nameless, asked] = query.match(/^type == 'XCUIElementTypeApplication' OR \(\(label != nil OR type IN \{([^}]*)\}\) AND type IN \{([^}]*)\} AND visible == 0\)$/);
  return [APP, ...unseen.map(([raw, label, x, y, width, height, name = label]) => ({ type: `XCUIElementType${raw}`, label, name: `XCUIElementType${raw}`,
    'attribute/name': name, rect: { x, y, width, height } }))
    .filter((e) => e.type && asked.includes(`'${e.type}'`) && (e.label || nameless.includes(`'${e.type}'`)))];
}

// The full tree of an iPhone tells of each element whether it is seen. As many are not as unseen says, by type,
// label, place and name, the first in the tree first. What the xml itself tells stays.
function seenIn(xml, unseen) {
  const left = [...unseen];
  return xml.replace(/<XCUIElementType(\w+)((?:\s+[\w-]+="[^"]*")*\s*)(\/?)>/g, (all, raw, attrs, end) => {
    if (/\svisible="/.test(attrs)) return all;
    const of = (name) => (attrs.match(new RegExp(`\\s${name}="([^"]*)"`)) || [])[1];
    const at = left.findIndex(([type, label, x, y, w, h, name = label]) => type === raw && (label || '') === (of('label') || '') && (name || '') === (of('name') || '')
      && [x, y, w, h].join() === ['x', 'y', 'width', 'height'].map((k) => Number(of(k))).join());
    if (at >= 0) left.splice(at, 1);
    return `<XCUIElementType${raw}${attrs} visible="${at < 0}"${end}>`;
  });
}

// Is it a read of the tree, the cheap one or the full one?
const isTree = (c) => c.script === 'mobile: source' || c.url.endsWith('/source');

const isCheap = (c) => c.script === 'mobile: source' && c.body.args[0].excludedAttributes === 'visible';

// An iPhone: what its cheap tree holds, and what of it cannot be seen.
function fakeIphone(xml, unseen = []) {
  const phone = fakePhone();
  phone.ios = xml;
  phone.unseen = unseen;
  phone.hooks.push((c) => {
    if (c.url.endsWith('/window/rect')) return ok({ width: 390, height: 844 });
    if (isTree(c)) return ok(isCheap(c) ? phone.ios.replace(/ visible="\w+"/g, '') : seenIn(phone.ios, phone.unseen));
    if (c.url.endsWith('/elements')) return ok(unseenOf(c.body.value, phone.unseen));
    if (c.script === 'mobile: activeAppInfo') return ok({ bundleId: 'com.ios.shop', name: 'Shop' });
    return undefined;
  });
  phone.reads = () => phone.calls.map((c) => (isCheap(c) ? 'cheap' : c.script === 'mobile: source' ? 'full' : c.url.endsWith('/elements') ? 'unseen'
    : c.url.endsWith('/source') ? 'source' : c.url.endsWith('/window/rect') ? 'rect' : c.url.endsWith('/actions') ? 'act' : '')).filter(Boolean).join(' ');
  return phone;
}

test('1: an iPhone is read by its cheap tree and a question for the invisible', async (t) => {
  const xml = iosPage(xc('Button', 'Pay', 20, 100, 100, 40), xc('Button', 'Old', 20, 200, 100, 40), xc('Button', 'Old', 20, 300, 100, 40));
  const phone = fakeIphone(xml, [['Button', 'Old', 20, 200, 100, 40]]);
  const { call } = setup(t, { phone, platform: 'ios' });
  const seen = await call('screen');
  assert.match(seen.text, /screen 390x844\nButton "Pay" @70,120\nButton "Old" @70,320$/);
  assert.strictEqual(phone.reads(), 'cheap unseen');
  const query = phone.calls.find((c) => c.url.endsWith('/elements')).body;
  assert.strictEqual(query.using, '-ios predicate string');
  assert.match(query.value, /^type == 'XCUIElementTypeApplication' OR \(\(label != nil OR type IN \{[^}]*SearchField[^}]*Button[^}]*Switch[^}]*\}\) AND type IN \{[^}]*'XCUIElementTypeOther'[^}]*\} AND visible == 0\)$/);
  // Also what only shows that something is going on: waiting by an id is told by it.
  assert.match(query.value, /ActivityIndicator[\s\S]*AND type IN [\s\S]*ActivityIndicator/);
  assert.ok(!query.value.includes('XCUIElementTypeKey\''));

  phone.calls.length = 0;
  await call('tap', { text: 'Pay' });
  assert.strictEqual(phone.reads(), 'full act cheap cheap unseen', 'before a touch the tree that tells itself what is seen, none of its own for the comparison');
});

test('1: a control that is invisible and has only an identifier, or nothing, is not there', async (t) => {
  const node = (type, id) => `<XCUIElementType${type}${id ? ` name="${id}"` : ''} value="50%" x="20" y="300" width="300" height="40"/>`;
  for (const [type, id] of [['Slider', 'volume'], ['Slider', ''], ['Link', 'terms'], ['PickerWheel', 'wheel'], ['CheckBox', 'agree'], ['RadioButton', 'agree'], ['Toggle', 'agree'], ['Button', 'buy']]) {
    const phone = fakeIphone(iosPage(xc('Button', 'Pay', 20, 100, 100, 40), node(type, id)), [[type, null, 20, 300, 300, 40, id || null]]);
    const { call } = setup(t, { phone, platform: 'ios' });
    assert.doesNotMatch((await call('screen')).text, new RegExp(`${type === 'Button' ? 'buy' : type}|volume|terms|wheel|agree`), `${type} "${id}"`);
    if (id) assert.match((await call('wait_for', { id, timeout: 0 })).text, /did not appear/, `${type} "${id}"`);
  }
});

// Seen on a real iPhone: the list of Settings is told to be invisible, its rows are not.
test('1: an invisible wrapper without a label, around what is seen, still scrolls, covers and has its id', async (t) => {
  const wrap = (type, id, y, h, inner) => `<XCUIElementType${type} name="${id}" x="0" y="${y}" width="390" height="${h}">${inner}</XCUIElementType${type}>`;
  const told = (type, id, y, h) => [type, null, 0, y, 390, h, id];
  const pay = xc('Button', 'Pay', 20, 120, 100, 40);
  const start = async (phone, dir) => {
    await setup(t, { phone, platform: 'ios' }).call('swipe', { direction: dir });
    return phone.calls.find((c) => c.url.endsWith('/actions')).body.actions[0].actions.filter((a) => a.type === 'pointerMove').map((a) => a.y);
  };
  const feed = iosPage(wrap('CollectionView', 'feed', 560, 250, xc('Button', 'Order', 0, 600, 390, 50)));
  const seen = await start(fakeIphone(feed), 'down');
  assert.deepStrictEqual(await start(fakeIphone(feed, [told('CollectionView', 'feed', 560, 250)]), 'down'), seen);
  assert.ok(seen.every((y) => y > 560 && y < 810), String(seen));

  const bar = iosPage(xc('Button', 'Order 17', 0, 760, 390, 80), wrap('TabBar', 'main-tabs', 760, 84, xc('Button', 'Home', 20, 770, 60, 60)));
  const barred = await setup(t, { phone: fakeIphone(bar, [told('TabBar', 'main-tabs', 760, 84)]), platform: 'ios' }).call('tap', { text: 'Order 17' });
  assert.match(barred.text, /covered by/);

  for (const type of ['Other', 'Cell']) {
    const phone = fakeIphone(iosPage(wrap(type, 'home-screen', 90, 700, pay)), [told(type, 'home-screen', 90, 700)]);
    const { call } = setup(t, { phone, platform: 'ios' });
    assert.match((await call('wait_for', { id: 'home-screen', timeout: 0 })).text, /is there/, type);
    assert.match((await call('wait_for', { id: 'home-screen', gone: true, timeout: 0 })).text, /is still there/, type);
  }
  // A cell is the same row as one that is told to be seen.
  const cell = iosPage(wrap('Cell', 'wifi', 200, 50, xc('StaticText', 'Wi-Fi', 20, 210, 80, 30)));
  const [row, same] = await Promise.all([[], [told('Cell', 'wifi', 200, 50)]].map((unseen) => setup(t, { phone: fakeIphone(cell, unseen), platform: 'ios' }).call('screen')));
  assert.match(row.text, /^Row /m);
  assert.strictEqual(same.text, row.text);
});

// Seen on a real iPhone: "name" of an answer is the type. A row under the search bar at the bottom.
test('1: an invisible button with an identifier is neither listed nor tapped', async (t) => {
  const row = (id, y) => `<XCUIElementTypeButton name="${id}" label="Appearance" x="16" y="${y}" width="358" height="52"/>`;
  const phone = fakeIphone(iosPage(row('settings.appearance', 700), row('settings.look', 700), xc('Button', 'General', 16, 600, 358, 52)),
    [['Button', 'Appearance', 16, 700, 358, 52, 'settings.look']]);
  const { call } = setup(t, { phone, platform: 'ios' });
  const seen = (await call('screen')).text;
  assert.match(seen, /id=settings\.appearance/);
  assert.doesNotMatch(seen, /settings\.look/);
  phone.unseen.push(['Button', 'Appearance', 16, 700, 358, 52, 'settings.appearance']);
  const out = await call('tap', { text: 'Appearance' });
  assert.ok(out.isError, out.text);
  assert.doesNotMatch(phone.reads(), /act/);
});

test('1: the whole tree on the session of a client, and when the question fails', async (t) => {
  const xml = iosPage(xc('Button', 'Pay', 20, 100, 100, 40));
  const theirs = fakeIphone(xml);
  await setup(t, { phone: theirs, platform: 'ios', client: true }).call('screen');
  assert.strictEqual(theirs.reads(), 'source');

  const broken = fakeIphone(xml);
  broken.hooks.unshift((c) => (c.url.endsWith('/elements') ? { code: 500, value: { error: 'unknown error' } } : undefined));
  assert.match((await setup(t, { phone: broken, platform: 'ios' }).call('screen')).text, /Button "Pay"/);
  assert.strictEqual(broken.reads(), 'cheap unseen cheap unseen source');

  // The real driver tells the failure as an empty answer: without the app in it nothing is believed.
  const silent = fakeIphone(xml);
  silent.hooks.unshift((c) => (c.url.endsWith('/elements') ? ok([]) : undefined));
  assert.match((await setup(t, { phone: silent, platform: 'ios' }).call('screen')).text, /Button "Pay"/);
  assert.strictEqual(silent.reads(), 'cheap unseen cheap unseen source');
});

test('1: the scroll bar of an iPhone, in any language, is not listed and not waited for', async (t) => {
  const bar = (percent) => xc('Other', 'Полоса прокрутки, 4 страницы', 357, 101, 30, 696, `value="${percent} %"`);
  const phone = fakeIphone(iosPage(xc('Button', 'Pay', 20, 100, 100, 40), bar(0)));
  let percent = 0;
  phone.hooks.unshift((c) => { if (c.script === 'mobile: source') phone.ios = iosPage(xc('Button', 'Pay', 20, 100, 100, 40), bar(percent += 1)); });
  const { call } = setup(t, { phone, platform: 'ios' });
  const out = await call('tap', { x: 5, y: 5 });
  assert.match(out.text, /list changed: no/);
  assert.ok(!out.text.includes('Полоса'), out.text);
  assert.strictEqual(phone.reads(), 'cheap act cheap cheap unseen', 'two reads that are alike end the waiting');
});

// Measured on a Galaxy S25+: after the size of the text was changed the tree says 2204 of 2340, also once it is changed
// back, though its nodes reach down to 2340 and the window says so.
test('Android: what lies below a height that the tree tells wrong is on the screen', async (t) => {
  const tall = (height, ...nodes) => page(...nodes).replace(/<hierarchy[^>]*>/, `<hierarchy width="1080" height="${height}" rotation="0">`);
  const tab = node('View', '[0,2202][216,2330]', { text: 'Apply', clickable: 'true' });
  const phone = fakePhone(tall(2204, button('Pay', 100), tab));
  const { call } = setup(t, { phone });
  const seen = (await call('screen')).text;
  assert.match(seen, /screen 1080x2340/);
  assert.match(seen, /"Apply" @108,2266/);
  assert.match((await call('tap', { text: 'Apply' })).text, /^tapped at 108,2266/);
  assert.ok(!(await call('tap', { x: 100, y: 2300 })).isError);
  // The window does not answer, or the phone is turning: the tree counts, as before.
  for (const answer of [{ code: 500, value: { error: 'unknown error' } }, { code: 200, value: { width: 2340, height: 1080 } }]) {
    const other = fakePhone(tall(2204, button('Pay', 100)));
    const x = setup(t, { phone: other });
    let reads = 0;
    other.hooks.push((c) => { if (c.url.endsWith('/source')) reads += 1; return reads && c.url.endsWith('/window/rect') ? answer : undefined; });
    assert.match((await x.call('screen')).text, /screen 1080x2204/);
  }
  // A window of half the screen takes nothing away.
  const split = fakePhone(tall(2340, button('Pay', 100), tab));
  split.hooks.push((c) => (c.url.endsWith('/window/rect') ? { code: 200, value: { width: 1080, height: 1150 } } : undefined));
  assert.match((await setup(t, { phone: split }).call('screen')).text, /"Apply" @108,2266/);
});

test('2: the keyboard of an iPhone is closed by a button of it, else the answer says so at once', async (t) => {
  const board = (...more) => `<XCUIElementTypeKeyboard x="0" y="560" width="390" height="226">${xc('Key', 'q', 4, 567, 39, 54)}${more.join('')}</XCUIElementTypeKeyboard>`;
  const under = xc('Button', 'Done', 20, 700, 100, 40);
  const phone = fakeIphone(iosPage(under, board(), `<XCUIElementTypeToolbar x="0" y="516" width="390" height="44">${xc('Button', 'Готово', 320, 520, 60, 36)}</XCUIElementTypeToolbar>`));
  const x = setup(t, { phone, platform: 'ios' });
  assert.match((await x.call('press', { button: 'hide_keyboard' })).text, /^tapped "Готово" of the keyboard\n/);
  assert.deepStrictEqual(points(phone)[0][0], [350, 538]);
  assert.ok(phone.calls.every((c) => c.script !== 'mobile: hideKeyboard'));

  phone.ios = iosPage(under, board());
  phone.calls.length = 0;
  const none = await x.call('press', { button: 'hide_keyboard' });
  assert.strictEqual(none.isError, true);
  assert.match(none.text, /no button closes this keyboard: tap an empty place, swipe the list, or press enter/);
  assert.strictEqual(phone.actions().length, 0);

  phone.ios = iosPage(under);
  assert.match((await x.call('press', { button: 'hide_keyboard' })).text, /no keyboard is open/);
  assert.strictEqual(phone.actions().length, 0);
});

test('2: a keyboard below the screen is on its way: the answer waits for it, but not for ever', async (t) => {
  const at = (field, keys) => iosPage(xc('SearchField', 'Search', 20, field, 290, 28), `<XCUIElementTypeKeyboard x="0" y="${keys}" width="390" height="226">${xc('Key', 'q', 4, keys + 7, 39, 54)}</XCUIElementTypeKeyboard>`);
  const phone = fakeIphone(at(497, 560));
  let reads = 0;
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/actions')) { phone.ios = at(778, 861); reads = 0; }
    if (c.script === 'mobile: source' && (reads += 1) === 5) phone.ios = at(497, 560);
  });
  const { call } = setup(t, { phone, platform: 'ios' });
  const out = await call('tap', { x: 5, y: 5 });
  assert.match(out.text, /keyboard is open/);
  assert.match(out.text, /list changed: no/, 'the field is back in its place');

  const stays = fakeIphone(at(778, 861));
  const y = setup(t, { phone: stays, platform: 'ios' });
  const closed = await y.call('tap', { x: 5, y: 5 });
  assert.ok(!closed.isError && !closed.text.includes('keyboard is open'), closed.text);
  assert.match(closed.text, /SearchField "Search" @165,792/);
});

const rows = (names) => page(...names.map((name, i) => button(name, 40 + i * 60)));
const items = (n) => Array.from({ length: n }, (_, i) => `item ${i}`);

test('4: after an action only what is new, changed and gone, unless most of the screen is another', async (t) => {
  const phone = fakePhone(rows(items(10)));
  const { call } = setup(t, { phone });
  await call('screen');
  let next = page(...items(8).map((name, i) => button(name, 40 + i * 60, i === 1 ? { enabled: 'false' } : {})), button('fresh', 900));
  phone.hooks.push((c) => { if (c.url.endsWith('/actions')) phone.xml = next; });
  const out = await call('tap', { x: 1, y: 1 });
  assert.match(out.text, /changed: Button "item 1" @300,150 disabled\nnew: Button "fresh" @300,950\ngone: "item 8", "item 9"\n7 others as before/);
  assert.ok(!out.text.includes('item 0'), out.text);
  assert.match((await call('screen')).text, /item 0[\s\S]*item 7[\s\S]*fresh/);
  next = rows(['a', 'b', 'c', 'item 0']);
  const other = await call('tap', { x: 1, y: 1 });
  assert.match(other.text, /Button "a"[\s\S]*Button "item 0"/);
  assert.ok(!/new:|gone:|as before/.test(other.text), other.text);
  // Less than half of what was there stays: the list, although the other form would be shorter.
  phone.xml = rows(items(10));
  await call('screen');
  next = rows(items(4));
  const few = await call('tap', { x: 1, y: 1 });
  assert.ok(!/gone:|as before/.test(few.text), few.text);
});

test('4: thirty lines after an action', async (t) => {
  const out = await setup(t, { phone: fakePhone(rows(items(36))) }).call('tap', { x: 1, y: 1 });
  assert.match(out.text, /"item 29"[\s\S]*\(6 more elements not shown\)/);
});

test('5: empty containers, two forms of one card and the number of a slider', async (t) => {
  const clickable = (text) => ({ clickable: 'true', text });
  const around = [node('RelativeLayout', '[0,0][1080,2340]', { clickable: 'true', 'resource-id': 'a:id/gesture_controller_view' }),
    node('LinearLayout', '[500,20][580,110]', { clickable: 'true' }), node('SeekBar', '[100,700][900,800]', { text: '3.2505856E7' })];
  const long = (inner = '') => node('Button', '[100,300][900,500]', clickable('Today, Tuesday, 22'), inner);
  const short = node('Button', '[300,350][700,450]', clickable('Today'));
  // One fills the other: one card, still called by the shorter name.
  const phone = fakePhone(page(around[0], around[1], long(node('Button', '[100,300][900,500]', clickable('Today'))), around[2]));
  const { call } = setup(t, { phone });
  const seen = await call('screen');
  assert.match(seen.text, /screen 1080x2340\nLinearLayout @540,65\nButton "Today, Tuesday, 22" @500,400\nSeekBar = "3\.2505856E7" @500,750$/);
  assert.ok(!(await call('tap', { text: 'Today' })).isError);
  assert.deepStrictEqual(points(phone)[0][0], [500, 400]);

  // A small one in it has a job of its own.
  const inside = fakePhone(page(long(short)));
  const y = setup(t, { phone: inside });
  assert.match((await y.call('screen')).text, /Button "Today, Tuesday, 22" @500,400\nButton "Today" @500,400$/);

  // Beside each other: two things, and the upper one covers a part of the lower.
  const two = fakePhone(page(long(), short));
  const x = setup(t, { phone: two });
  assert.match((await x.call('screen')).text, /Button "Today, Tuesday, 22" @500,400\nButton "Today" @500,400$/);
  assert.ok(!(await x.call('tap', { text: 'Today' })).isError);
  assert.ok(!(await x.call('tap', { text: 'Today, Tuesday, 22' })).isError);
  const [upper, lower] = points(two).map((p) => p[0]);
  assert.deepStrictEqual(upper, [500, 400]);
  assert.ok(!(lower[0] >= 300 && lower[0] <= 700 && lower[1] >= 350 && lower[1] <= 450), `${lower}`);
});

test('6: every tool that takes a phone says when it must be given', async (t) => {
  const { mcp } = setup(t);
  const { tools } = (await mcp.answer({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {})).body.result;
  const phones = tools.map((tool) => tool.inputSchema.properties.phone).filter(Boolean);
  assert.strictEqual(phones.length, 10);
  assert.ok(phones.every((p) => /^Required when two phones are ready\./.test(p.description)));
});

test('7: the warning is said in full once for each app that came in front', async (t) => {
  const { phone, call } = setup(t);
  await call('app', { action: 'open', id: 'com.shop' });
  const first = async () => (await call('screen')).text.split('\n')[0];
  phone.front = 'com.other';
  assert.match(await first(), /^WARNING: in front is com\.other/);
  assert.strictEqual(await first(), 'WARNING: still not in the app under test.');
  phone.front = 'com.third';
  assert.match(await first(), /^WARNING: in front is com\.third/);
  phone.front = 'com.shop';
  assert.ok(!(await first()).includes('WARNING'));
  phone.front = 'com.third';
  assert.match(await first(), /^WARNING: in front is com\.third/);
});

test('1: a session of ours that just answered is not asked for its size again, a failed one is', async (t) => {
  const { phone, call } = setup(t);
  await call('screen');
  phone.calls.length = 0;
  await call('tap', { text: 'Log in' });
  // The question for the session comes before the first tree.
  const probes = () => phone.calls.slice(0, phone.calls.findIndex((c) => c.url.endsWith('/source'))).filter((c) => c.url.endsWith('/window/rect') || c.url === '/appium/sessions').length;
  assert.strictEqual(probes(), 0);
  let dead = true;
  phone.hooks.push((c) => (dead && c.url.endsWith('/source') ? { code: 404, value: { error: 'invalid session id' } } : undefined));
  assert.match((await call('screen')).text, /session of the phone ended/);
  dead = false;
  phone.calls.length = 0;
  assert.ok(!(await call('screen')).isError);
  assert.strictEqual(probes(), 2, 'the list of sessions and its size');
});

// What the third review asked for.

// A form of two fields. The focus is where the last tap was, moved: what the form is after the tap.
const form = (user, password, focus) => page(field(`[0,${user}][900,${user + 100}]`, { hint: 'Username', focused: String(focus === 'u') }),
  field(`[0,${password}][900,${password + 100}]`, { hint: 'Password', password: 'true', focused: String(focus === 'p') }));
const keys = (phone) => phone.actions().filter((c) => /pressKey|setClipboard/.test(c.script || '')).length;
const tapping = (phone, then) => phone.hooks.push((c) => { if (c.url.endsWith('/actions')) then(); });

test('F1: text goes only into the field that was asked for, wherever it is after the tap', async (t) => {
  // The form moves by one field: the tap lands on the other one.
  const phone = fakePhone(form(200, 400));
  tapping(phone, () => { phone.xml = form(400, 600, 'u'); });
  const out = await setup(t, { phone }).call('type', { text: 'hunter2', into: 'Password' });
  assert.match(out.text, /did not take the focus: nothing was typed/);
  assert.strictEqual(keys(phone), 0);

  // It moves and has the focus: that is where it is typed.
  const moved = fakePhone(form(200, 400));
  tapping(moved, () => { moved.xml = form(700, 900, 'p'); });
  assert.ok(!(await setup(t, { phone: moved }).call('type', { text: 'ab', into: 'Password' })).isError);
  assert.strictEqual(keys(moved), 2);

  // The placeholder vanishes: the field without a name, of the same type at the old place, counts. One of
  // another type does not.
  for (const [more, typed] of [[{ password: 'true' }, true], [{}, false]]) {
    const gone = fakePhone(form(200, 400));
    tapping(gone, () => { gone.xml = page(field('[0,400][900,500]', { focused: 'true', ...more })); });
    assert.strictEqual(!(await setup(t, { phone: gone }).call('type', { text: 'ab', into: 'Password' })).isError, typed);
    assert.strictEqual(keys(gone), typed ? 2 : 0);
  }

  // A field with another name at the old place does not.
  const other = fakePhone(form(200, 400));
  tapping(other, () => { other.xml = page(field('[0,400][900,500]', { hint: 'Search', focused: 'true' })); });
  assert.strictEqual((await setup(t, { phone: other }).call('type', { text: 'ab', into: 'Password' })).isError, true);
  assert.strictEqual(keys(other), 0);

  const two = fakePhone(form(200, 400));
  tapping(two, () => { two.xml = page(field('[0,400][900,500]', { hint: 'Password', focused: 'true' }), field('[0,900][900,1000]', { hint: 'Password' })); });
  assert.match((await setup(t, { phone: two }).call('type', { text: 'ab', into: 'Password' })).text, /more than one field has that name/);
  assert.strictEqual(keys(two), 0);
});

test('F1: the search of an iPhone moves and is drawn again, the old one stays in the tree unseen', async (t) => {
  const search = (y) => xc('SearchField', 'Search', 20, y, 300, 36);
  const phone = fakeIphone(iosPage(search(700)));
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/actions')) {
      phone.ios = iosPage(search(700), search(60));
      phone.unseen = [['SearchField', 'Search', 20, 700, 300, 36]];
    }
    if (c.url.endsWith('/element/e1/rect')) return ok({ x: 20, y: 60, width: 300, height: 36 });
    return undefined;
  });
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'ab', into: 'Search' });
  assert.ok(!out.isError, out.text);
});

const six = () => page(...['A', 'B', 'C', 'D', 'E', 'F'].map((n, i) => button(n, 100 + i * 150)));
const short = /as before|new:|gone:/;

test('F2: an answer that did not reach the AI is not what the next one is compared with', async (t) => {
  const phone = fakePhone(rows(items(8)));
  const x = setup(t, { phone });
  await x.call('screen');
  let gone = false;
  let lose = true;
  phone.hooks.push((c) => {
    if (c.url.endsWith('/actions')) phone.xml = six();
    if (lose && c.script === 'mobile: getCurrentPackage' && phone.actions().length) gone = true;
  });
  await x.call('tap', { x: 1, y: 1 }, () => gone);
  lose = false;
  gone = false;
  const next = (await x.call('tap', { x: 1, y: 1 })).text;
  assert.match(next, /Button "A"[\s\S]*Button "F"/);
  assert.ok(!short.test(next), next);
  assert.match((await x.call('tap', { x: 1, y: 1 })).text, /6 others as before/);
});

test('F2: a cut list, an error, a late call and a picture that failed leave nothing to compare with', async (t) => {
  const same = async (x) => (await x.call('tap', { x: 1, y: 1 })).text;
  const long = setup(t, { phone: fakePhone(rows(items(36))) });
  await long.call('screen');
  await long.call('wait_for', { text: 'item 1' });
  const after = await same(long);
  assert.ok(!short.test(after) && /more elements not shown/.test(after), after);

  const erred = setup(t, { phone: fakePhone(rows(items(8))) });
  await erred.call('screen');
  await erred.call('tap', { text: 'nothing like it' });
  assert.ok(!short.test(await same(erred)));

  const phone = fakePhone(rows(items(8)));
  const late = setup(t, { phone, limits: { call: 300 } });
  await late.call('screen');
  let release;
  const hung = new Promise((resolve) => { release = resolve; });
  let hang = true;
  phone.hooks.push((c) => (hang && c.script === 'mobile: getCurrentPackage' ? hung.then(() => undefined) : undefined));
  assert.match((await late.call('screen')).text, /did not finish in time/);
  hang = false;
  release();
  assert.ok(!short.test(await same(late)));

  const picture = setup(t, { phone: fakePhone(rows(items(8))) });
  picture.lab.noPicture = true;
  await picture.call('screen', { picture: 'small' });
  assert.ok(!short.test(await same(picture)));
});

test('F2: the end of a call is not swallowed by the question which app is in front', async (t) => {
  const phone = fakePhone(rows(items(3)));
  const x = setup(t, { phone });
  let renewed = false;
  phone.hooks.push((c) => { if (!renewed && c.url.endsWith('/source')) { renewed = true; x.lives.renew('android'); } });
  const out = await x.call('screen');
  assert.strictEqual(out.isError, true);
  assert.match(out.text, /^the phone was disconnected or reconnected/);
});

test('F2: a new error of the app is told once, and again if its answer did not arrive', async (t) => {
  const phone = fakePhone();
  const x = setup(t, { phone });
  await x.call('screen');
  x.feed.add('android', 'appError', { app: 'com.shop', message: 'it broke' });
  let gone = false;
  let lose = true;
  phone.hooks.push((c) => { if (lose && c.script === 'mobile: getCurrentPackage') gone = true; });
  await x.call('screen', {}, () => gone);
  lose = false;
  gone = false;
  assert.match((await x.call('screen')).text, /new errors of the app[^\n]*\n {2}it broke/);
  assert.ok(!(await x.call('screen')).text.includes('it broke'));

  // A call that did not finish in time told nothing.
  const slow = setup(t, { limits: { call: 200 } });
  await slow.call('screen');
  slow.feed.add('android', 'appError', { app: 'com.shop', message: 'it broke late' });
  let release;
  slow.lab.shooting = new Promise((resolve) => { release = resolve; });
  assert.match((await slow.call('screen', { picture: 'small' })).text, /did not finish in time/);
  slow.lab.shooting = null;
  release();
  assert.match((await slow.call('screen')).text, /it broke late/);
});

test('F2: the short form never with a dialog, and only if it is shorter', async (t) => {
  const phone = fakePhone(rows(items(8)));
  const x = setup(t, { phone });
  await x.call('screen');
  tapping(phone, () => { phone.xml = page(...items(8).map((n, i) => button(n, 40 + i * 60)), node('LinearLayout', '[100,900][900,1500]', { 'resource-id': 'android:id/parentPanel' }, button('Sure', 1200))); });
  await x.call('tap', { x: 1, y: 1 });
  const dialog = (await x.call('tap', { x: 1, y: 1 })).text;
  assert.ok(!short.test(dialog) && /a dialog is open\nButton "Sure"/.test(dialog), dialog);

  // A dialog with nothing behind it.
  const sheet = (names) => page(node('LinearLayout', '[100,100][900,2000]', { 'resource-id': 'android:id/parentPanel' }, names.map((n, i) => button(n, 200 + i * 150)).join('')));
  const only = fakePhone(sheet(items(8)));
  const y = setup(t, { phone: only });
  await y.call('screen');
  const within = (await y.call('tap', { x: 1, y: 1 })).text;
  assert.ok(!short.test(within) && within.includes('item 7'), within);

  const one = setup(t, { phone: fakePhone(rows(['a'])) });
  await one.call('screen');
  const out = (await one.call('tap', { x: 1, y: 1 })).text;
  assert.ok(!short.test(out) && out.includes('Button "a"'), out);
});

const stamped = (text, pid = 555, time = '12-22 10:00:00.000') => `${time} I/Shop( ${pid}): ${text}`;
const others = (n) => Array.from({ length: n }, () => stamped('y'.repeat(80), 777)).join('\n');

test('F3: no line is passed over in silence, however much others wrote since', async (t) => {
  const x = setup(t, { limits: { logChunk: 1000 }, logs: [stamped('start')] });
  await x.call('logs');
  fs.appendFileSync(x.lab.logFile, `${stamped('payment failed é')}\n${others(30000)}\n`);
  assert.match((await x.call('logs', { since_last: true, search: 'payment' })).text, /payment failed é/);
  const all = await x.call('logs', { search: 'payment' });
  assert.ok(all.text.includes('payment failed é') && !/searched/.test(all.text), all.text);

  const capped = setup(t, { limits: { logScan: 1024 * 1024 }, logs: [stamped('payment early'), others(20000), MARK('The log goes on.'), stamped('payment late', 555, '12-22 11:00:00.000')] });
  const out = (await capped.call('logs', { search: 'payment' })).text;
  assert.match(out, /only its last 1 MB were searched, from 12-22 10:00:00 on/);
  assert.ok(out.includes('payment late') && !out.includes('payment early'), out);
});

test('F3: a log that did not arrive is read again', async (t) => {
  const x = setup(t, { logs: [stamped('first')] });
  await x.call('logs');
  fs.appendFileSync(x.lab.logFile, `${stamped('second')}\n`);
  let asked = 0;
  await x.call('logs', { since_last: true }, () => (asked += 1) > 1);
  assert.match((await x.call('logs', { since_last: true })).text, /second/);
});

test('F4: each step of save fails alone', async (t) => {
  const phone = focusedField();
  const x = setup(t, { phone });
  await x.call('type', { text: 'hunter2' });
  x.lab.onShot = () => { throw Object.assign(new Error('EPERM: hunter2\u001b'), { code: 'EPERM' }); };
  const out = await x.call('save', { screenshot: true, logs: true, note: 'Cart is broken' });
  assert.strictEqual(out.isError, true);
  assert.strictEqual(out.text, 'screenshot not saved: EPERM: …\nlogs: /d/logs\nnoted in the feed of the page');
  assert.ok(x.lab.savedLogs);
  assert.deepStrictEqual(told(x.feed).at(-1), ['note', { message: 'Cart is broken' }]);
});

test('F5: what Appium says is cleaned in the answer of a read too', async (t) => {
  const phone = focusedField();
  const x = setup(t, { phone });
  await x.call('type', { text: 'hunter2' });
  phone.hooks.push((c) => (c.url.endsWith('/source') ? { code: 500, value: { error: 'unknown error', message: `bad hunter2\u001b[31m ${'z'.repeat(900)}` } } : undefined));
  for (const [name, args] of [['screen', {}], ['tap', { x: 1, y: 1 }], ['wait_for', { text: 'q', timeout: 0 }]]) {
    const { text } = await x.call(name, args);
    assert.match(text, /unknown error: bad … \[31m/, name);
    assert.ok(!text.includes('\u001b') && text.length < 400, text);
  }
});

test('F6: a cancelled call sends no more commands and leaves nothing behind', async (t) => {
  const phone = fakePhone(page(scroll('[0,0][1080,2340]', button('row 0', 100))));
  let swipes = 0;
  tapping(phone, () => { phone.xml = page(scroll('[0,0][1080,2340]', button(`row ${swipes += 1}`, 100))); });
  const x = setup(t, { phone });
  await x.call('screen');
  const send = (id, name, args) => x.mcp.answer({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, {});
  const cancel = (requestId) => x.mcp.answer({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }, {});
  const run = send(5, 'swipe', { direction: 'down', until_text: 'row 30' });
  await until(() => swipes === 2, 'two swipes');
  assert.strictEqual((await cancel('5')).status, 202);
  await until(() => swipes === 3, 'another id stops nothing');
  await cancel(5);
  const { body } = await run;
  assert.match(body.result.content[0].text, /gave the call up/);
  assert.ok(swipes <= 4, `${swipes}`);
  // The same id twice in flight and no session to tell them apart: both stop, rather one call too few.
  const taps = phone.actions().length;
  const both = [send(7, 'tap', { x: 1, y: 1 }), send(7, 'tap', { x: 1, y: 1 })];
  await cancel(7);
  for (const done of await Promise.all(both)) assert.match(done.body.result.content[0].text, /gave the call up/);
  assert.strictEqual(phone.actions().length, taps);
  // And an id is free again when its call has ended.
  const later = send(7, 'swipe', { direction: 'down', until_text: 'row 99' });
  const from = swipes;
  await until(() => swipes > from, 'a swipe');
  await cancel(7);
  assert.match((await later).body.result.content[0].text, /gave the call up/);
});

test('F7: of two nodes that say the same, only as many are hidden as the phone told of', async (t) => {
  const back = xc('Button', 'Back', 10, 50, 60, 40);
  const phone = fakeIphone(iosPage(back, xc('StaticText', 'Old page', 100, 50, 100, 40), back, xc('StaticText', 'New page', 100, 100, 100, 40)),
    [['Button', 'Back', 10, 50, 60, 40], ['StaticText', 'Old page', 100, 50, 100, 40]]);
  const out = await setup(t, { phone, platform: 'ios' }).call('screen');
  assert.match(out.text, /Button "Back" @40,70\nText "New page" @150,120$/);
});

test('F8: an "Other" with only an identifier is found by it, is no button and covers nothing', async (t) => {
  const wrapper = '<XCUIElementTypeOther name="toast-container" x="0" y="650" width="390" height="100"/>';
  const phone = fakeIphone(iosPage(xc('Button', 'Pay', 20, 700, 350, 40), wrapper));
  const { call } = setup(t, { phone, platform: 'ios' });
  assert.match((await call('screen')).text, /Button "Pay" @195,720\nOther id=toast-container @195,700$/);
  assert.match((await call('tap', { text: 'toast-container' })).text, /no element/);
  assert.ok(!(await call('tap', { text: 'Pay' })).isError);
  assert.ok(!(await call('tap', { id: 'toast-container' })).isError);
  assert.strictEqual(points(phone).length, 2);
});

test('F9: hide_keyboard never taps a button of the app', async (t) => {
  const board = (...more) => `<XCUIElementTypeKeyboard x="0" y="560" width="390" height="226">${xc('Key', 'q', 4, 567, 39, 54)}${more.join('')}</XCUIElementTypeKeyboard>`;
  const phone = fakeIphone(iosPage(xc('Button', 'Done', 16, 505, 358, 50), board()));
  const x = setup(t, { phone, platform: 'ios' });
  assert.match((await x.call('press', { button: 'hide_keyboard' })).text, /no button closes this keyboard/);
  // In a bar that fills the screen it is a button of the app too.
  phone.ios = iosPage(`<XCUIElementTypeToolbar x="0" y="0" width="390" height="844">${xc('Button', 'Done', 16, 505, 358, 50)}</XCUIElementTypeToolbar>`, board());
  assert.strictEqual((await x.call('press', { button: 'hide_keyboard' })).isError, true);
  assert.strictEqual(phone.actions().length, 0);
  phone.ios = iosPage(board(xc('Button', 'Done', 290, 729, 90, 44)));
  assert.match((await x.call('press', { button: 'hide_keyboard' })).text, /^tapped "Done" of the keyboard/);
});

const appTree = (bundle, name) => `<AppiumAUT><XCUIElementTypeApplication bundleId="${bundle}" x="0" y="0" width="390" height="844">${xc('Button', name, 20, 100, 100, 40)}</XCUIElementTypeApplication></AppiumAUT>`;

test('F10: the list and the app in front are of one moment', async (t) => {
  const phone = fakeIphone(appTree('com.ios.shop', 'Result'));
  let stale = 0;
  phone.hooks.unshift((c) => {
    if (c.script === 'mobile: activeAppInfo') return ok({ bundleId: phone.front, name: '' });
    // The old tree for longer than one more reading would take.
    if (c.script === 'mobile: pressButton') stale = 7;
    if (c.script === 'mobile: source' && stale) {
      stale -= 1;
      if (!stale) phone.ios = appTree('com.apple.springboard', 'Home icon');
    }
    return undefined;
  });
  phone.front = 'com.ios.shop';
  const x = setup(t, { phone, platform: 'ios' });
  await x.call('screen');
  assert.strictEqual(phone.calls.filter((c) => c.script === 'mobile: activeAppInfo').length, 1);
  phone.front = 'com.apple.springboard';
  const out = (await x.call('press', { button: 'home' })).text;
  assert.match(out, /list changed: yes[\s\S]*Home icon/);
  assert.ok(!out.includes('Result'), out);
});

test('F10: an Android screen is read again when another app came in front', async (t) => {
  const phone = fakePhone(rows(['old']));
  const x = setup(t, { phone });
  await x.call('screen');
  const reads = () => phone.calls.filter((c) => c.url.endsWith('/source')).length;
  phone.calls.length = 0;
  await x.call('screen');
  assert.strictEqual(reads(), 1);
  // The first tree is still of the app before.
  phone.stale = true;
  phone.front = 'com.other';
  phone.hooks.push((c) => { if (c.script === 'mobile: getCurrentPackage') phone.xml = rows(['new']).replaceAll('com.shop', 'com.other'); });
  phone.calls.length = 0;
  assert.match((await x.call('screen')).text, /Button "new"/);
  assert.strictEqual(reads(), 2);
  // After app open the app that was asked for is waited for.
  phone.stale = false;
  phone.hooks.length = 0;
  let asked = 0;
  phone.hooks.push((c) => (c.script === 'mobile: getCurrentPackage' ? ok((asked += 1) < 3 ? 'com.other' : 'com.shop') : undefined));
  assert.match((await x.call('app', { action: 'open', id: 'com.shop' })).text, /app in front: com\.shop/);
});

test('F11: a short paste counts characters, blank texts and a name that is no text are refused', async (t) => {
  const phone = focusedField();
  phone.hooks.push((c) => (/pressKey/.test(c.script || '') ? { code: 500, value: { error: 'unknown error' } } : undefined));
  const x = setup(t, { phone });
  assert.match((await x.call('type', { text: 'да' })).text, /confirmed: 0 of 2 characters/);
  for (const [name, args] of [['wait_for', { text: '   ' }], ['swipe', { direction: 'down', until_text: ' ' }]]) {
    assert.match((await x.call(name, args)).text, /only spaces/);
  }
  for (const name of [{ toString: 1 }, 5, undefined]) {
    const { body } = await x.mcp.answer({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } }, {});
    assert.strictEqual(body.error.code, -32602);
  }
});

test('F11: a long name is tapped as the list shows it, lists and answers say what they leave out', async (t) => {
  const phone = fakePhone(page(button('Q'.repeat(100), 100), ...Array.from({ length: 14 }, (_, i) => button(`Add ${i}`, 300 + i * 100))));
  const x = setup(t, { phone });
  const cut = (await x.call('screen')).text.match(/"(Q+…)"/)[1];
  assert.ok(!(await x.call('tap', { text: cut })).isError);
  assert.match((await x.call('tap', { text: 'Add' })).text, /\n {2}\(4 more\)$/);

  const wide = Array.from({ length: 80 }, (_, i) => field(`[0,${i * 25}][900,${i * 25 + 20}]`, { hint: 'W'.repeat(90) + i, text: '\\'.repeat(90), 'resource-id': `a:id/${'i'.repeat(90)}` }));
  assert.match((await setup(t, { phone: fakePhone(page(...wide)) }).call('screen')).text, /\(the answer is too long: it was cut here\)$/);
});

test('F11: what had no test of its own', async (t) => {
  // Two phones and none named.
  const two = setup(t, { both: true });
  assert.match((await two.call('screen')).text, /two phones are ready: give "phone"/);
  assert.strictEqual(two.phone.calls.length, 0);

  // Behind a dialog nothing is tapped.
  const dialog = fakePhone(page(button('Pay', 100), node('LinearLayout', '[100,900][900,1500]', { 'resource-id': 'android:id/parentPanel' }, button('OK', 1200))));
  assert.match((await setup(t, { phone: dialog }).call('tap', { text: 'Pay' })).text, /"Pay" is covered/);
  assert.strictEqual(dialog.actions().length, 0);

  // Typed text is hidden before a name is cut.
  const phone = focusedField();
  const x = setup(t, { phone });
  await x.call('type', { text: 'hunter2secret' });
  phone.xml = page(button(`${'x'.repeat(70)} hunter2secret`, 100, { 'resource-id': 'a:id/long' }));
  await x.call('tap', { id: 'long' });
  assert.ok(!(await x.written()).includes('hunter'));

  // A session is trusted for half a minute only.
  const old = setup(t);
  await old.call('screen');
  old.lab.skew = 31000;
  old.phone.calls.length = 0;
  await old.call('screen');
  const first = old.phone.calls.findIndex((c) => c.url.endsWith('/source'));
  assert.strictEqual(old.phone.calls.slice(0, first).filter((c) => c.url.endsWith('/window/rect')).length, 1);

  old.lab.quitting = true;
  old.phone.calls.length = 0;
  assert.match((await old.call('tap', { x: 1, y: 1 })).text, /quitting/);
  assert.strictEqual(old.phone.actions().length, 0);

  // wait_for of an iPhone is confirmed by the read without the invisible.
  const unseen = fakeIphone(iosPage(xc('Button', 'Done', 20, 100, 100, 40)), [['Button', 'Done', 20, 100, 100, 40]]);
  assert.strictEqual((await setup(t, { phone: unseen, platform: 'ios' }).call('wait_for', { text: 'Done', timeout: 0 })).isError, true);
});

const MARK = (text, serial = 'SERIAL') => `[PhoneLab] 2026-12-22T10:00:00.000Z ${text} #${crypto.createHash('sha256').update(serial).digest('hex').slice(0, 8)}`;
const shop = (text, time = '12-22 10:00:00.000', level = 'I/Shop') => `${time} ${level}( 555): ${text}`;
const crash = (text) => shop(text, '12-22 10:40:00.000', 'E/AndroidRuntime');
// More than a scan of 2 MB holds.
const filler = () => Array.from({ length: 30000 }, () => `12-22 10:30:00.000 I/Other( 777): ${'y'.repeat(80)}`);
const SHORT = { logScan: 2 * 1024 * 1024 };

test('H1: a log that is read from the middle keeps the lines before a rotation of the same phone', async (t) => {
  const x = setup(t, { limits: SHORT, logs: [MARK('start'), ...filler(), crash('FATAL EXCEPTION: main'), MARK('The log goes on.'), '    at pay (cart.js:10)', shop('hello')] });
  x.lab.phone = 'SERIAL';
  const all = (await x.call('logs')).text;
  assert.ok(['FATAL EXCEPTION', 'at pay', 'hello'].every((text) => all.includes(text)), all);
  assert.ok(!all.includes('not known which phone'), all);
  assert.match((await x.call('logs', { errors_only: true })).text, /FATAL EXCEPTION/);
});

test('H1: since_last keeps what follows its mark, also when that is read from the middle', async (t) => {
  for (const kind of ['The log goes on.', 'start']) {
    const x = setup(t, { limits: SHORT, logs: [MARK('start'), shop('start')] });
    await x.call('logs');
    fs.appendFileSync(x.lab.logFile, [...filler(), crash('payment failed'), MARK(kind), shop('hello'), ''].join('\n'));
    const out = (await x.call('logs', { since_last: true })).text;
    assert.ok(out.includes('payment failed') && !out.includes('not known which phone'), out);
  }
});

test('H1: before a mark of another kind nobody is known, and the answer says so', async (t) => {
  // The name in the marks of older logs has a space.
  for (const mark of [MARK('start'), MARK('start').replace('PhoneLab', 'Phone Lab')]) {
    const x = setup(t, { limits: SHORT, logs: [mark, ...filler(), crash('of whom'), mark, shop('of this one', '12-22 11:00:01.000')] });
    const out = (await x.call('logs', { errors_only: true })).text;
    assert.ok(!out.includes('of whom'), out);
    assert.ok(out.includes(`from ${new Date('2026-12-22T10:00:00.000Z').toLocaleString('sv-SE').slice(5)} on`), out);
    assert.match(out, /earlier lines of that part were left out[\s\S]*errors: none/);
  }
  const other = setup(t, { limits: SHORT, logs: [MARK('start', 'B'), ...filler(), crash('of the other'), MARK('The log goes on.', 'B'), MARK('start'), shop('mine')] });
  other.lab.phone = 'SERIAL';
  const mine = (await other.call('logs')).text;
  assert.ok(mine.includes('mine') && !mine.includes('of the other') && !mine.includes('not known which phone'), mine);
});

test('H1: an error that comes during the reading is told the next time', async (t) => {
  const x = setup(t, { logs: [shop('a')] });
  await x.call('logs');
  const { open } = fs.promises;
  t.after(() => { fs.promises.open = open; });
  fs.promises.open = async (...args) => {
    fs.promises.open = open;
    x.feed.add('android', 'appError', { app: 'com.shop', message: 'came meanwhile' });
    return open(...args);
  };
  assert.ok(!(await x.call('logs', { since_last: true })).text.includes('came meanwhile'));
  assert.match((await x.call('logs', { since_last: true })).text, /came meanwhile/);
});

test('H1: since_last has the rest of a message whose head was before the mark, and reads a line when it is whole', async (t) => {
  const x = setup(t, { logs: [shop('Unhandled JS Exception: x')] });
  await x.call('logs');
  fs.appendFileSync(x.lab.logFile, `    at pay (cart.js:10)\n${shop('cut in')}`);
  const next = (await x.call('logs', { since_last: true })).text;
  assert.ok(next.includes('at pay') && !next.includes('cut in') && !next.includes('is gone'), next);
  fs.appendFileSync(x.lab.logFile, ' two\n');
  assert.match((await x.call('logs', { since_last: true })).text, /cut in two/);
});

test('H1: the last line of an older file is read, and a rotation between the openings reads no file twice', async (t) => {
  const x = setup(t, { logs: [shop('newer')] });
  fs.writeFileSync(`${x.lab.logFile}.1`, shop('older without an end'));
  x.lab.files = [`${x.lab.logFile}.1`, x.lab.logFile];
  assert.match((await x.call('logs')).text, /older without an end[\s\S]*newer/);

  const y = setup(t, { logs: [shop('only once')] });
  const file = y.lab.logFile;
  y.lab.files = [`${file}.1`, file];
  const { open } = fs.promises;
  t.after(() => { fs.promises.open = open; });
  fs.promises.open = async (...args) => {
    const handle = await open(...args);
    fs.promises.open = open;
    fs.renameSync(file, `${file}.1`);
    fs.writeFileSync(file, `${shop('new file')}\n`);
    return handle;
  };
  assert.strictEqual((await y.call('logs')).text.split('only once').length, 2);
});

test('H1: a line that is longer than a part is cut between characters', async (t) => {
  // One of the two has a character across the end of the part, wherever that is.
  for (const start of ['', 'x']) {
    const x = setup(t, { limits: { logChunk: 101 }, logs: [shop(`${start}${'ж'.repeat(300)}`)] });
    const out = (await x.call('logs')).text;
    assert.ok(!out.includes('\uFFFD'), out);
    assert.strictEqual(out.split('ж').length - 1, 300);
  }
  // Such a line is not waited for until its end comes.
  const endless = setup(t, { limits: { logChunk: 101 } });
  fs.writeFileSync(endless.lab.logFile, shop('z'.repeat(300)));
  assert.match((await endless.call('logs')).text, /zzz/);
});

const typedKeys = (phone) => phone.calls.filter((c) => c.url.endsWith('/keys') || /pressKey|setClipboard/.test(c.script || '')).length;
const SEARCH = (y, type = 'SearchField', label = 'Search') => xc(type, label, 20, y, 300, 40);
const rect = (y) => (c) => (c.url.endsWith('/element/e1/rect') ? ok({ x: 20, y, width: 300, height: 40 }) : undefined);

test('H2: an iPhone gets no text for a field that only the cheap read still shows', async (t) => {
  const phone = fakeIphone(iosPage(SEARCH(300, 'SecureTextField', 'Password')));
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/actions')) {
      phone.ios = iosPage(SEARCH(300, 'SecureTextField', 'Password'), SEARCH(300, 'TextField', 'Nickname'));
      phone.unseen = [['SecureTextField', 'Password', 20, 300, 300, 40]];
    }
  }, rect(300));
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'pw12345', into: 'Password' });
  assert.match(out.text, /did not take the focus/);
  assert.strictEqual(typedKeys(phone), 0);
});

test('H2: a second field of the name counts also off the screen', async (t) => {
  const f = (y, focused) => field(`[0,${y}][900,${y + 100}]`, { hint: 'Comment', focused: String(!!focused) });
  const phone = fakePhone(page(f(300), f(2500)));
  phone.hooks.push((c) => { if (c.url.endsWith('/actions')) phone.xml = page(f(-400), f(300, true)); });
  const out = await setup(t, { phone }).call('type', { text: 'ab', into: 'Comment' });
  assert.match(out.text, /more than one field has that name/);
  assert.strictEqual(typedKeys(phone), 0);
});

test('H2: a field that is drawn again while its place is asked is asked again', async (t) => {
  const phone = fakeIphone(iosPage(SEARCH(300)));
  let asked = 0;
  phone.hooks.unshift((c) => (c.url.endsWith('/element/e1/rect') && (asked += 1) === 1 ? { code: 404, value: { error: 'stale element reference', message: 'gone' } } : undefined), rect(300));
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'ab', into: 'Search' });
  assert.match(out.text, /^typed 2 characters/m);
});

test('K2: the value that a text shows can be waited for and scrolled to, not tapped, and in a row is a change', async (t) => {
  const result = (value) => `<XCUIElementTypeStaticText name="Result" label="Result" value="${value}" x="20" y="100" width="200" height="40"/>`;
  const balance = (value) => `<XCUIElementTypeCell x="0" y="200" width="390" height="60"><XCUIElementTypeStaticText name="Balance" label="Balance" value="${value}" x="20" y="210" width="200" height="40"/></XCUIElementTypeCell>`;
  const phone = fakeIphone(iosPage(result('42'), balance('100 EUR')));
  const { call } = setup(t, { phone, platform: 'ios' });
  assert.match((await call('screen')).text, /Text "Result" = "42"[\s\S]*Row "Balance, 100 EUR"/);
  for (const text of ['42', '100 EUR']) {
    assert.match((await call('wait_for', { text, timeout: 0 })).text, /is there/, text);
    assert.match((await call('swipe', { direction: 'down', until_text: text })).text, /already on the screen/, text);
    const refused = await call('tap', { text });
    assert.match(refused.text, /show it as a value[\s\S]*1\. (Text "Result" = "42" @120,120|Row "Balance, 100 EUR" @195,230)/, text);
  }
  assert.strictEqual(phone.actions().length, 0);
  phone.hooks.unshift((c) => { if (c.url.endsWith('/actions')) phone.ios = iosPage(result('42'), balance('90 EUR')); });
  const paid = (await call('tap', { text: 'Result' })).text;
  assert.match(paid, /list changed: yes[\s\S]*90 EUR/);
});

const SPRING = 'com.apple.springboard';
const fronts = (phone) => phone.calls.filter((c) => c.script === 'mobile: activeAppInfo' || c.script === 'mobile: getCurrentPackage').length;

test('H4: a dialog of the system on an iPhone is what an app open came to', async (t) => {
  const phone = fakeIphone(`<AppiumAUT><XCUIElementTypeApplication bundleId="${SPRING}" x="0" y="0" width="390" height="844"><XCUIElementTypeAlert label="Allow?" x="50" y="300" width="290" height="200">${xc('Button', 'Allow', 60, 450, 100, 40)}</XCUIElementTypeAlert></XCUIElementTypeApplication></AppiumAUT>`);
  phone.hooks.unshift((c) => (c.script === 'mobile: activeAppInfo' ? ok({ bundleId: SPRING, name: '' }) : undefined));
  const out = (await setup(t, { phone, platform: 'ios' }).call('app', { action: 'open', id: 'com.ios.shop' })).text;
  assert.match(out, /Allow/);
  assert.strictEqual(fronts(phone), 1);
});

test('H4: after home any other app that stays is the home screen, and a dialog of Android ends the waiting', async (t) => {
  const phone = fakePhone();
  const { call } = setup(t, { phone });
  await call('screen');
  phone.hooks.push((c) => { if (/pressKey/.test(c.script || '')) phone.front = 'com.huawei.android.launcher'; });
  let before = fronts(phone);
  await call('press', { button: 'home' });
  assert.strictEqual(fronts(phone) - before, 2);
  phone.front = 'com.google.android.permissioncontroller';
  await call('screen');
  before = fronts(phone);
  await call('app', { action: 'open', id: 'com.shop' });
  assert.strictEqual(fronts(phone) - before, 1);
});

test('H4: wait_for does not wait out its timeout for a phone that names another app than its tree', async (t) => {
  const tree = `<AppiumAUT><XCUIElementTypeApplication bundleId="com.ios.shop" x="0" y="0" width="390" height="844">${xc('Button', 'Pay', 20, 100, 100, 40)}</XCUIElementTypeApplication></AppiumAUT>`;
  const phone = fakeIphone(tree);
  const x = setup(t, { phone, platform: 'ios' });
  phone.hooks.unshift((c) => {
    if (c.script !== 'mobile: activeAppInfo') return undefined;
    x.lab.skew += 1000;
    return ok({ bundleId: SPRING, name: '' });
  });
  const never = await x.call('wait_for', { text: 'Pay', timeout: 40 });
  assert.strictEqual(never.isError, true);
  assert.match(never.text, /"Pay" was seen, but the app in front does not match the list: not confirmed/);
  assert.ok(!never.text.includes('did not appear'), never.text);
  assert.ok(fronts(phone) <= 6, `${fronts(phone)} questions`);

  // It is asked again, and the answer is of the moment when the two agree.
  const late = fakeIphone(tree);
  let asked = 0;
  late.hooks.unshift((c) => (c.script === 'mobile: activeAppInfo' && (asked += 1) === 1 ? ok({ bundleId: SPRING, name: '' }) : undefined));
  assert.match((await setup(t, { phone: late, platform: 'ios' }).call('wait_for', { text: 'Pay', timeout: 7 })).text, /app in front: Shop/);
});

test('H5: an answer that was cut tells nothing for certain', async (t) => {
  const wide = Array.from({ length: 80 }, (_, i) => field(`[0,${i * 25}][900,${i * 25 + 20}]`, { hint: 'W'.repeat(90) + i, text: '\\'.repeat(90), 'resource-id': `a:id/${'i'.repeat(90)}` }));
  const phone = fakePhone(page(...wide));
  const x = setup(t, { phone });
  await x.call('screen');
  x.feed.add('android', 'appError', { app: 'com.shop', message: 'it broke' });
  const cut = (await x.call('screen')).text;
  assert.ok(!cut.includes('it broke') && cut.includes('cut here'), 'the error is in the part that was cut off');
  phone.xml = page(button('a', 100));
  assert.match((await x.call('screen')).text, /it broke/);
});

test('K1: a wrapper around texts of its own has no line and is not found by its identifier', async (t) => {
  const row = `<XCUIElementTypeOther name="cart-row" x="0" y="100" width="390" height="60">${xc('StaticText', 'Milk', 20, 110, 100, 40)}</XCUIElementTypeOther>`;
  const phone = fakeIphone(iosPage(row));
  const { call } = setup(t, { phone, platform: 'ios' });
  assert.ok(!(await call('screen')).text.includes('cart-row'));
  // Waiting by an id counts every node that is seen.
  assert.match((await call('wait_for', { id: 'cart-row', timeout: 0 })).text, /is there[\s\S]*matched: Other id=cart-row/);
  assert.match((await call('tap', { id: 'cart-row' })).text, /no element with id "cart-row"/);
  assert.strictEqual(phone.actions().length, 0);
});

test('K2: a button is tapped beside a text that shows its name as a value, and waiting finds the value', async (t) => {
  const result = '<XCUIElementTypeStaticText name="Result" label="Result" value="5" x="20" y="100" width="300" height="60"/>';
  const phone = fakeIphone(iosPage(result, xc('Button', '5', 20, 400, 80, 80)));
  const { call } = setup(t, { phone, platform: 'ios' });
  assert.ok(!(await call('tap', { text: '5' })).isError);
  assert.deepStrictEqual(points(phone)[0][0], [60, 440]);
  assert.match((await call('wait_for', { text: '5', timeout: 0 })).text, /matched: Text "Result" = "5"/);
});

test('K2: a text inside the thing of its name keeps its line when that does not show its value', async (t) => {
  const inner = '<XCUIElementTypeStaticText name="Balance" label="Balance" value="100 EUR" x="30" y="110" width="100" height="30"/>';
  const phone = fakeIphone(iosPage(`<XCUIElementTypeButton name="Balance" label="Balance" x="20" y="100" width="300" height="60">${inner}</XCUIElementTypeButton>`));
  assert.match((await setup(t, { phone, platform: 'ios' }).call('screen')).text, /Text "Balance" = "100 EUR"/);
});

// Nothing is typed, whatever stands where the field was.
const refusedBy = async (t, options, into) => {
  const out = await setup(t, options).call('type', { text: 'secret1', into });
  assert.match(out.text, /did not take the focus: nothing was typed/);
  assert.strictEqual(typedKeys(options.phone), 0);
};

test('K3: another field with the focus on top of the asked one gets no text', async (t) => {
  const email = field('[0,300][900,400]', { hint: 'Email' });
  const phone = fakePhone(page(email));
  phone.hooks.push((c) => { if (c.url.endsWith('/actions')) phone.xml = page(email, field('[0,300][900,400]', { hint: 'Card number', focused: 'true' })); });
  await refusedBy(t, { phone }, 'Email');
});

test('K3: an iPhone asks for the focus first, so that the tree is not older than the answer', async (t) => {
  const phone = fakeIphone(iosPage(SEARCH(300, 'TextField', 'Email')));
  let tapped = false;
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/actions')) tapped = true;
    // A new page comes while the place is asked for: the field of it has that place.
    if (tapped && c.url.endsWith('/element/e1/rect')) phone.ios = iosPage(SEARCH(300, 'TextField', 'Card number'));
  }, rect(300));
  await refusedBy(t, { phone, platform: 'ios' }, 'Email');
});

test('K3: two fields at the place of the focus, or a field with an id of its own, are not confirmed', async (t) => {
  const two = fakeIphone(iosPage(SEARCH(300, 'TextField', 'Email')));
  two.hooks.unshift((c) => { if (c.url.endsWith('/actions')) two.ios = iosPage(SEARCH(300, 'TextField', 'Email'), SEARCH(300, 'TextField', 'Card number')); }, rect(300));
  await refusedBy(t, { phone: two, platform: 'ios' }, 'Email');
  const named = fakePhone(page(field('[0,300][900,400]', { hint: 'Email' })));
  named.hooks.push((c) => { if (c.url.endsWith('/actions')) named.xml = page(field('[0,300][900,400]', { 'resource-id': 'a:id/card', focused: 'true' })); });
  await refusedBy(t, { phone: named }, 'Email');
});

test('K3: a phone that reads slower than the limit gets a second look', async (t) => {
  const phone = fakeIphone(iosPage(SEARCH(300)));
  let x = null;
  let reads = 0;
  phone.hooks.unshift((c) => {
    if (!isTree(c) || !phone.actions().length) return;
    x.lab.skew += 3500;
    // The field has moved: the first tree is still of before.
    if ((reads += 1) === 2) phone.ios = iosPage(SEARCH(60));
  }, (c) => (c.url.endsWith('/element/e1/rect') ? ok({ x: 20, y: 60, width: 300, height: 40 }) : undefined));
  x = setup(t, { phone, platform: 'ios' });
  assert.match((await x.call('type', { text: 'ab', into: 'Search' })).text, /^typed 2 characters/m);
});

const UNKNOWN = 'com.huawei.android.launcher';

test('K4: after home the app that was in front never counts as another one, also when nothing was asked before', async (t) => {
  const phone = fakePhone();
  let home = false;
  let asked = 0;
  phone.hooks.push((c) => {
    if (/pressKey/.test(c.script || '')) home = true;
    // The app stays for two more answers.
    if (home && c.script === 'mobile: getCurrentPackage' && (asked += 1) > 2) phone.front = UNKNOWN;
  });
  assert.match((await setup(t, { phone }).call('press', { button: 'home' })).text, /app in front: com\.huawei/);
});

test('K4: after home an app of an iPhone that only passes by is not the home screen', async (t) => {
  const tree = (id) => `<AppiumAUT><XCUIElementTypeApplication bundleId="${id}" x="0" y="0" width="390" height="844">${xc('Button', id, 20, 100, 100, 40)}</XCUIElementTypeApplication></AppiumAUT>`;
  const phone = fakeIphone(tree('com.ios.shop'));
  let front = 'com.ios.shop';
  phone.hooks.unshift((c) => {
    if (/pressButton|pressKey/.test(c.script || '') || c.url.endsWith('/actions')) { front = 'com.passing'; phone.ios = tree(front); }
    if (c.script !== 'mobile: activeAppInfo') return undefined;
    const now = front;
    if (now === 'com.passing') { front = 'com.other.launcher'; phone.ios = tree(front); }
    return ok({ bundleId: now, name: '' });
  });
  assert.match((await setup(t, { phone, platform: 'ios' }).call('press', { button: 'home' })).text, /app in front: [^\n]*com\.other\.launcher/);
});

test('K4: the patience of wait_for starts anew after a read that had no doubt', async (t) => {
  const tree = (text) => `<AppiumAUT><XCUIElementTypeApplication bundleId="com.ios.shop" x="0" y="0" width="390" height="844">${xc('Button', text, 20, 100, 100, 40)}</XCUIElementTypeApplication></AppiumAUT>`;
  const phone = fakeIphone(tree('Pay'));
  const x = setup(t, { phone, platform: 'ios' });
  let asked = 0;
  let reads = 0;
  phone.hooks.unshift((c) => {
    if (c.script === 'mobile: source' && asked === 1) {
      x.lab.skew += 5000;
      phone.ios = tree((reads += 1) === 1 ? 'Cart' : 'Pay');
    }
    if (c.script !== 'mobile: activeAppInfo') return undefined;
    asked += 1;
    return ok(asked === 1 || asked === 2 ? { bundleId: SPRING, name: '' } : { bundleId: 'com.ios.shop', name: 'Shop' });
  });
  assert.match((await x.call('wait_for', { text: 'Pay', timeout: 40 })).text, /app in front: Shop/);
});

const BELOW = 'the field with the focus is under the keyboard: nothing was typed';

test('a field with the focus under the keys of an iPhone is refused with what to do', async (t) => {
  const keys = '<XCUIElementTypeKeyboard x="0" y="560" width="390" height="226"></XCUIElementTypeKeyboard>';
  const comment = xc('TextField', 'Comment', 20, 700, 300, 40);
  const phone = fakeIphone(iosPage(comment));
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/actions')) {
      phone.ios = iosPage(comment, keys);
      phone.unseen = [['TextField', 'Comment', 20, 700, 300, 40]];
    }
  }, rect(700));
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'hi', into: 'Comment' });
  assert.ok(out.text.includes(BELOW) && out.text.includes('without "into"'), out.text);
  assert.strictEqual(typedKeys(phone), 0);
});

test('a field with the focus under the keyboard of Android is said so only when the place of the keyboard is known', async (t) => {
  const form = (y, focused) => page(field('[0,300][900,400]', { hint: 'Email' }), field(`[0,${y}][900,${y + 100}]`, { hint: 'Other', focused }));
  // Under the keys and known so; under a keyboard whose place is not known; above the keys.
  for (const [y, known, below] of [[1500, true, true], [1500, false, false], [600, true, false]]) {
    const phone = fakePhone(form(y, 'false'));
    phone.hooks.push((c) => {
      if (c.url.endsWith('/actions')) {
        phone.xml = form(y, 'true');
        phone.keyboard = true;
        if (known) phone.windows = page(BOARD);
      }
    });
    const out = await setup(t, { phone }).call('type', { text: 'hi', into: 'Email' });
    assert.strictEqual(out.text.includes(BELOW), below, out.text);
    assert.match(out.text, /nothing was typed/);
    assert.strictEqual(typedKeys(phone), 0);
  }
});

test('a field without a name that has the focus at another place gets no text', async (t) => {
  const phone = fakePhone(page(field('[0,300][900,400]', { hint: 'Email' })));
  phone.hooks.push((c) => { if (c.url.endsWith('/actions')) phone.xml = page(field('[0,900][900,1000]', { focused: 'true' })); });
  await refusedBy(t, { phone }, 'Email');
});

test('the focus is looked for again and again within its time', async (t) => {
  const form = (focused) => page(field('[0,300][900,400]', { hint: 'Email', focused }));
  const phone = fakePhone(form('false'));
  let reads = 0;
  phone.hooks.push((c) => {
    if (c.url.endsWith('/source') && phone.actions().length && (reads += 1) === 3) phone.xml = form('true');
  });
  assert.match((await setup(t, { phone }).call('type', { text: 'ab', into: 'Email' })).text, /^typed 2 characters/m);
});

test('K2: a value inside the thing that is named by it is found by waiting, and nothing is tapped by it', async (t) => {
  const inner = '<XCUIElementTypeStaticText name="Balance" label="Balance" value="100 EUR" x="30" y="110" width="100" height="30"/>';
  const owner = `<XCUIElementTypeButton name="Balance 100 EUR" label="Balance 100 EUR" x="20" y="100" width="300" height="60">${inner}</XCUIElementTypeButton>`;
  const phone = fakeIphone(iosPage(owner));
  const { call } = setup(t, { phone, platform: 'ios' });
  assert.match((await call('wait_for', { text: '100 EUR', timeout: 0 })).text, /is there/);
  assert.strictEqual((await call('tap', { text: '100 EUR' })).isError, true);
  assert.strictEqual(phone.actions().length, 0);
});

test('K2: a row that shows the value comes before a button that is called so', async (t) => {
  const value = '<XCUIElementTypeStaticText name="Count" label="Count" value="5" x="20" y="210" width="200" height="40"/>';
  const phone = fakeIphone(iosPage(`<XCUIElementTypeCell x="0" y="200" width="390" height="60">${value}</XCUIElementTypeCell>`, xc('Button', '5', 20, 400, 80, 80)));
  assert.match((await setup(t, { phone, platform: 'ios' }).call('wait_for', { text: '5', timeout: 0 })).text, /matched: Row "Count, 5"/);
});

// What the outside review asked for.

const EventEmitter = require('events');
const drain = async (n = 100) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setImmediate(r)); };
const sources = (phone) => phone.calls.filter((c) => c.url.endsWith('/source') || c.script === 'mobile: source').length;
const cleared = (phone) => phone.calls.filter((c) => c.url.endsWith('/clear'));
const onClear = (phone, then) => phone.hooks.push((c) => { if (c.url.endsWith('/clear')) then(); });

const mail = (more = {}) => field('[0,100][900,200]', { hint: 'Email', 'resource-id': 'a:id/mail', ...more });
const search = (more = {}) => field('[0,400][900,500]', { hint: 'Search', 'resource-id': 'a:id/search', ...more });

test('A1: after a clear the field is confirmed again before the first key', async (t) => {
  const form = (focus, text) => page(mail({ focused: String(focus === 'mail'), ...(text && { text }) }), search({ focused: String(focus === 'search') }));
  // Emptying the field moves the focus on.
  const phone = fakePhone(form('mail', 'old'));
  onClear(phone, () => { phone.xml = form('search'); });
  const out = await setup(t, { phone }).call('type', { text: 'foo', into: 'Email', clear: true });
  assert.strictEqual(out.isError, true);
  assert.match(out.text, /^the field was emptied, but then the field did not take the focus: nothing was typed/);
  assert.strictEqual(cleared(phone).length, 1);
  assert.strictEqual(typedKeys(phone), 0);
  // Enter goes to the focus too.
  phone.xml = form('mail', 'old');
  assert.strictEqual((await setup(t, { phone }).call('type', { text: '', into: 'Email', clear: true, enter: true })).isError, true);
  assert.strictEqual(typedKeys(phone), 0);

  // The field is drawn again and shows its placeholder: it is the same one.
  const drawn = fakePhone(page(field('[0,100][900,200]', { text: 'old', 'content-desc': 'Email', 'resource-id': 'a:id/mail', focused: 'true' })));
  onClear(drawn, () => { drawn.xml = page(field('[0,100][900,200]', { text: 'name@example.com', 'content-desc': 'Email', 'showing-hint': 'true', 'resource-id': 'a:id/mail', focused: 'true' })); });
  const typed = await setup(t, { phone: drawn }).call('type', { text: 'ab', into: 'Email', clear: true });
  assert.ok(!typed.isError, typed.text);
  assert.strictEqual(typedKeys(drawn), 2);
});

test('A1: two fields with different ids at one place are not confirmed', async (t) => {
  const twin = (name) => xc('TextField', 'Email', 20, 300, 300, 40, '').replace('name="Email"', `name="${name}"`);
  const phone = fakeIphone(iosPage(twin('work'), twin('personal')));
  phone.hooks.unshift(rect(300));
  const x = setup(t, { phone, platform: 'ios' });
  // The lower one is not reached, and the upper one is not told apart by the focus.
  assert.match((await x.call('type', { text: 'foo', into: 'work' })).text, /id "work" is covered by "Email"/);
  assert.match((await x.call('type', { text: 'foo', into: 'personal' })).text, /did not take the focus/);
  assert.strictEqual(phone.actions().length, 1, 'the tap on the upper one');
  assert.strictEqual(typedKeys(phone), 0);
});

test('A1: an iPhone clears the very element that was confirmed, and confirms after it', async (t) => {
  const element = (id) => ok({ 'element-6066-11e4-a52e-4f735466cecf': id });
  const phone = fakeIphone(iosPage(SEARCH(300, 'TextField', 'Email')));
  let asked = 0;
  let at = 'e1';
  onClear(phone, () => { at = 'e2'; });
  phone.hooks.unshift((c) => (c.url.endsWith('/element/active') ? (asked += 1, element(at)) : c.url.match(/\/element\/e\d+\/rect$/) ? ok({ x: 20, y: 300, width: 300, height: 40 }) : undefined));
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'ab', into: 'Email', clear: true });
  assert.ok(!out.isError, out.text);
  assert.match(cleared(phone)[0].url, /\/element\/e1\/clear$/);
  assert.strictEqual(asked, 4, 'before the tree and after it, before the clear and after it');
});

test('A1: without "into" the focus is compared before and after a clear', async (t) => {
  const form = (focus) => page(mail({ focused: String(focus === 'mail') }), search({ focused: String(focus === 'search') }));
  const moved = fakePhone(form('mail'));
  onClear(moved, () => { moved.xml = form('search'); });
  const out = await setup(t, { phone: moved }).call('type', { text: 'foo', clear: true });
  assert.match(out.text, /the field was emptied, but then the focus is not on the same field any more: nothing was typed/);
  assert.strictEqual(typedKeys(moved), 0);

  // A field without a name or an id gets its placeholder: the same one.
  const bare = fakePhone(page(field('[0,100][900,200]', { text: 'old', focused: 'true' })));
  onClear(bare, () => { bare.xml = page(field('[0,100][900,200]', { text: 'Name', 'showing-hint': 'true', focused: 'true' })); });
  assert.ok(!(await setup(t, { phone: bare }).call('type', { text: 'ab', clear: true })).isError);

  // No field to compare: nothing is emptied.
  const none = fakePhone(page(button('Go', 100)));
  none.keyboard = true;
  assert.match((await setup(t, { phone: none }).call('type', { text: 'ab', clear: true })).text, /no field has the focus/);
  assert.strictEqual(cleared(none).length, 0);

  // An iPhone: the same element needs no look at the tree, another one at another place gets nothing.
  const same = fakeIphone(iosPage(SEARCH(300)));
  same.hooks.unshift(rect(300));
  assert.ok(!(await setup(t, { phone: same, platform: 'ios' }).call('type', { text: 'ab', clear: true })).isError);
  const jumped = fakeIphone(iosPage(SEARCH(300, 'TextField', 'Email'), SEARCH(600)));
  let at = 'e1';
  jumped.hooks.unshift((c) => {
    if (c.url.endsWith('/clear')) at = 'e2';
    if (c.url.endsWith('/element/active')) return ok({ 'element-6066-11e4-a52e-4f735466cecf': at });
    const found = c.url.match(/\/element\/(e\d)\/rect$/);
    return found ? ok({ x: 20, y: found[1] === 'e1' ? 300 : 600, width: 300, height: 40 }) : undefined;
  });
  assert.strictEqual((await setup(t, { phone: jumped, platform: 'ios' }).call('type', { text: 'ab', clear: true })).isError, true);
  assert.strictEqual(typedKeys(jumped), 0);
});

test('where nothing is wrong, tap, type and wait_for cost what they did', async (t) => {
  const phone = focusedField();
  const x = setup(t, { phone });
  await x.call('screen');
  const cost = async (name, args) => {
    phone.calls.length = 0;
    assert.ok(!(await x.call(name, args)).isError);
    return [sources(phone), fronts(phone)];
  };
  // Reads and questions for the app in front.
  assert.deepStrictEqual(await cost('tap', { text: 'Log in' }), [3, 1]);
  assert.deepStrictEqual(await cost('type', { text: 'ab', into: 'Name' }), [4, 1]);
  // The field has no id of its own: it is told by its place, and so read once more before it is emptied.
  assert.deepStrictEqual(await cost('type', { text: 'ab', into: 'Name', clear: true }), [6, 1]);
  assert.deepStrictEqual(await cost('type', { text: 'ab' }), [3, 1]);
  assert.deepStrictEqual(await cost('wait_for', { text: 'Log in' }), [1, 1]);
});

test('B1: a call belongs to the turn of control in which it arrived', async (t) => {
  // Taken and given back before anything is sent.
  const phone = fakePhone();
  const x = setup(t, { phone });
  await x.call('screen');
  let taken = false;
  phone.hooks.push((c) => { if (!taken && c.url.endsWith('/source')) { taken = true; x.lab.turn += 1; } });
  const out = await x.call('tap', { x: 1, y: 1 });
  assert.match(out.text, /^The user had the control of the phone after this call arrived/);
  assert.strictEqual(phone.actions().length, 0);
  assert.ok(!(await x.call('tap', { x: 1, y: 1 })).isError, 'the next call is of the new turn');

  // Held when it arrived, given back before it is sent.
  x.lab.held = true;
  phone.calls.length = 0;
  const waiting = x.call('tap', { x: 1, y: 1 });
  x.lab.held = false;
  assert.match((await waiting).text, /had the control of the phone after this call arrived/);
  assert.strictEqual(phone.actions().length, 0);

  // Reading is never refused, and between two commands the rest is not sent.
  taken = false;
  assert.ok(!(await x.call('screen')).isError);
  const typing = focusedField();
  const y = setup(t, { phone: typing });
  typing.hooks.push((c) => { if (/pressKey/.test(c.script || '')) y.lab.turn += 1; });
  assert.match((await y.call('type', { text: 'abc' })).text, /had the control/);
  assert.strictEqual(typing.actions().length, 1);
});

test('C: a text is told to the register before anything is sent, and answers that refuse do not repeat it', async (t) => {
  const phone = focusedField();
  const x = setup(t, { phone });
  let before;
  phone.hooks.push((c) => { if (!before && /pressKey|setClipboard/.test(c.script || '')) before = x.typed.calls.filter((one) => one[0] === 'add'); });
  await x.call('type', { text: 'hunter2' });
  assert.deepStrictEqual(before, [['add', 'android', 'hunter2']]);
  const iphone = fakeIphone(iosPage(SEARCH(300)));
  iphone.hooks.unshift(rect(300));
  const y = setup(t, { phone: iphone, platform: 'ios' });
  await y.call('type', { text: 'ab' , into: 'Search' });
  // The second part of it too: a message of the driver may hold that one alone.
  assert.deepStrictEqual(y.typed.calls.slice(0, 2), [['add', null, 'b'], ['add', 'ios', 'ab']]);

  for (const [name, args] of [['tap', { text: 'hunter2' }], ['tap', { id: 'hunter2' }], ['type', { text: 'x', into: 'hunter2' }],
    ['wait_for', { text: 'hunter2', timeout: 0 }], ['swipe', { direction: 'down', until_text: 'hunter2' }]]) {
    const { text, isError } = await x.call(name, args);
    assert.ok(!text.includes('hunter2'), `${name} ${isError}: ${text}`);
  }
  // "is there" repeats the question.
  phone.xml = page(button('hunter2', 100));
  assert.match((await x.call('wait_for', { text: 'hunter2', timeout: 0 })).text, /"hunter2" is there/);
});

test('C: logs searches the lines of the phone as they are, and hides typed texts in those it answers with', async (t) => {
  const lines = [shop('sent hunter2 to the server'), shop('hello')];
  const x = setup(t, { phone: focusedField(), logs: lines });
  await x.call('type', { text: 'hunter2' });
  x.typed.calls.length = 0;
  const found = (await x.call('logs', { search: 'unter' })).text;
  assert.match(found, /sent … to the server/);
  assert.ok(!found.includes('hunter2') && !found.includes('cannot be searched'), found);
  assert.deepStrictEqual(x.typed.calls.filter((c) => c[0] === 'hideLine'), [['hideLine', lines[0]]]);
  assert.strictEqual(fs.readFileSync(x.lab.logFile, 'utf8'), `${lines.join('\n')}\n`);
});

// Screens that need every kind of request: a keyboard (all windows on and off), a form, a list.
function busy() {
  const form = (focused) => page(node('ScrollView', '[0,0][1080,1300]', { scrollable: 'true' }, mail({ focused: String(focused), text: 'old' }) + button('Log in', 600)));
  const phone = fakePhone(form(false));
  phone.keyboard = true;
  phone.windows = page(node('ScrollView', '[0,0][1080,1300]', { scrollable: 'true' }, mail({ focused: 'true', text: 'old' }) + button('Log in', 600)), BOARD);
  tapping(phone, () => { phone.xml = form(true); });
  return phone;
}
const EVERY = [['screen', {}], ['tap', { text: 'Log in' }], ['type', { text: 'ab', into: 'Email', clear: true, enter: true }],
  ['swipe', { direction: 'down', until_text: 'never' }], ['wait_for', { text: 'never', timeout: 1 }], ['press', { button: 'hide_keyboard' }],
  ['app', { action: 'restart', id: 'com.shop' }]];

// Runs a call again and again, ended at its first request, then at its second and so on. end(x, state)
// ends it, and may give what the request waits for.
async function atEveryRequest(t, [name, args], limits, end) {
  for (let k = 1; ; k += 1) {
    const phone = busy();
    const x = setup(t, { phone, limits });
    await x.call('screen');
    const state = { gone: false, stopped: false };
    let asked = 0;
    let after = [];
    phone.hooks.unshift((c) => {
      asked += 1;
      if (state.stopped) after.push(c.script || c.url);
      else if (asked === k) {
        state.stopped = true;
        return end(x, state);
      }
      return undefined;
    });
    const out = await x.call(name, args, () => state.gone);
    if (state.release) state.release();
    await drain();
    if (!state.stopped) return k - 1;
    assert.deepStrictEqual(after, [], `${name}: after request ${k}: ${out.text}`);
  }
}

test('E1: after a cancel at any request of a call not one more follows', async (t) => {
  for (const one of EVERY) {
    const count = await atEveryRequest(t, one, undefined, (x, state) => { state.gone = true; });
    assert.ok(count >= 2, `${one[0]}: ${count}`);
  }
});

test('E1: after the time of a call ran out at any request not one more follows', async (t) => {
  for (const one of EVERY) await atEveryRequest(t, one, undefined, (x) => { x.lab.skew += 100000; });
  // The answer of the request does not come until the call has answered.
  for (const one of EVERY) {
    await atEveryRequest(t, one, { call: 150 }, (x, state) => new Promise((resolve) => { state.release = resolve; }).then(() => undefined));
  }
});

test('E1: a session that was left showing all windows is put right by the next read, or by the server', async (t) => {
  for (const by of ['read', 'server']) {
    const phone = busy();
    const x = setup(t, { phone });
    await x.call('screen');
    let gone = false;
    const hook = (c) => { if (c.body && c.body.settings && c.body.settings.enableMultiWindows) gone = true; };
    phone.hooks.push(hook);
    await x.call('screen', {}, () => gone);
    assert.strictEqual(phone.multi, true, 'nothing was sent after the end');
    phone.hooks.splice(phone.hooks.indexOf(hook), 1);
    phone.calls.length = 0;
    if (by === 'server') {
      await x.settleStuck();
      assert.strictEqual(phone.calls.length, 1);
    } else await x.call('screen');
    assert.deepStrictEqual(phone.calls[0].body, { settings: { enableMultiWindows: false } }, by);
    assert.strictEqual(phone.multi, false);
    phone.calls.length = 0;
    await x.settleStuck();
    assert.strictEqual(phone.calls.length, 0, 'nothing is left to put right');
  }
});

test('E1: the session, the picture and save ask whether somebody still waits', async (t) => {
  const x = setup(t);
  let wanted;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  x.lab.ensure = async (p, options) => { wanted = options.wanted; await held; return x.sessions.ensure(p); };
  let gone = false;
  const run = x.call('screen', {}, () => gone);
  await until(() => wanted, 'the session to be asked for');
  assert.strictEqual(wanted(), true);
  gone = true;
  assert.strictEqual(wanted(), false);
  release();
  await run;

  // Save: while it is answered the phone may be asked, afterwards not.
  const saved = setup(t);
  await saved.call('save', { screenshot: true });
  assert.throws(() => saved.lab.check(), /not asked any more/);
  const slow = setup(t, { limits: { call: 20 } });
  let finish;
  slow.lab.saving = new Promise((resolve) => { finish = resolve; });
  assert.match((await slow.call('save', { logs: true })).text, /goes on/);
  finish();
  await until(() => slow.lab.savedLogs, 'the files');
  assert.throws(() => slow.lab.check(), /not asked any more/);
});

// The real handler with a response of its own: nothing finishes it but the test.
function post(x, message, headers = { 'mcp-session-id': 'one' }) {
  const req = Object.assign(new EventEmitter(), { headers: { 'content-type': 'application/json', ...headers } });
  const res = Object.assign(new EventEmitter(), { writableFinished: false, writeHead(status, head) { res.status = status; res.head = head; },
    end(body) { res.body = body ? JSON.parse(body) : null; res.ended = true; } });
  x.mcp.handler(req, res);
  req.emit('data', Buffer.from(JSON.stringify(message)));
  req.emit('end');
  res.finish = () => { res.writableFinished = true; res.emit('finish'); res.emit('close'); };
  return res;
}
const tool = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const answered = async (res) => { await until(() => res.ended, 'the answer'); return res; };
const textOf = (res) => res.body.result.content[0].text;

test('F2: what an answer told counts only when its response finished, and never over a newer one', async (t) => {
  const phone = fakePhone(rows(items(8)));
  const x = setup(t, { phone });
  x.feed.add('android', 'appError', { app: 'com.shop', message: 'before' });
  await x.call('screen');
  x.feed.add('android', 'appError', { app: 'com.shop', message: 'it broke' });
  // Closed before it finished.
  const lost = await answered(post(x, tool(1, 'screen')));
  assert.match(textOf(lost), /it broke/);
  lost.emit('close');
  const told = await answered(post(x, tool(2, 'screen')));
  assert.match(textOf(told), /it broke/, 'it did not arrive: told again');
  told.finish();
  assert.ok(!(await x.call('screen')).text.includes('it broke'));

  // The older response ends after the newer one: with a list, or as lost.
  for (const end of [(res) => res.finish(), (res) => res.emit('close')]) {
    phone.xml = rows(items(8));
    const older = await answered(post(x, tool(3, 'screen')));
    phone.xml = six();
    const newer = await answered(post(x, tool(4, 'screen')));
    newer.finish();
    end(older);
    assert.match((await x.call('tap', { x: 1, y: 1 })).text, /6 others as before/);
  }
});

test('E2: a session id from initialize, and a cancel reaches the call of its own session', async (t) => {
  const phone = busy();
  const x = setup(t, { phone });
  const hello = () => answered(post(x, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }));
  const [a, b] = [(await hello()).head['Mcp-Session-Id'], (await hello()).head['Mcp-Session-Id']];
  assert.ok(a && b && a !== b);
  await x.call('screen');
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  phone.hooks.unshift((c) => (c.url.endsWith('/source') ? held.then(() => undefined) : undefined));
  const calls = [a, b, 'unknown'].map((session) => post(x, tool(5, 'screen'), { 'mcp-session-id': session }));
  const cancel = (session) => answered(post(x, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } }, session && { 'mcp-session-id': session }));
  assert.strictEqual((await cancel(a)).status, 202);
  release();
  const [first, ...rest] = await Promise.all(calls.map(answered));
  assert.match(textOf(first), /gave the call up/);
  for (const res of rest) assert.ok(!res.body.result.isError, textOf(res));
});

const SHADE = (text) => `<hierarchy width="1080" height="2340"><android.widget.Button class="android.widget.Button" package="com.android.systemui" bounds="[100,100][500,200]" text="${text}" clickable="true"/></hierarchy>`;
const NOTE_APART = /the list and the app in front do not match/;

test('F1: under the notification shade of Android, wait_for works and the answer says what covers the app', async (t) => {
  const phone = fakePhone(SHADE('Wi-Fi'));
  phone.stale = true;
  const x = setup(t, { phone });
  const seen = await x.call('screen');
  assert.match(seen.text, /a system window \(like the notification shade\) is over the app/);
  assert.ok(!NOTE_APART.test(seen.text), seen.text);
  for (const timeout of [0, 10]) {
    const found = await x.call('wait_for', { text: 'Wi-Fi', timeout });
    assert.match(found.text, /"Wi-Fi" is there[\s\S]*system window|system window[\s\S]*"Wi-Fi" is there/);
  }
  // A shade that changes with every read agrees with nothing.
  let n = 0;
  phone.hooks.push((c) => { if (c.url.endsWith('/source')) phone.xml = SHADE(`Wi-Fi ${n += 1}`); });
  assert.match((await x.call('wait_for', { text: 'Wi-Fi', timeout: 40 })).text, /was seen, but the app in front does not match/);
});

test('F1: a list and an app that do not agree are said so, and are nothing to compare the next list with', async (t) => {
  const phone = fakePhone(rows(items(8)));
  const x = setup(t, { phone });
  await x.call('screen');
  phone.stale = true;
  phone.front = 'com.other';
  const apart = await x.call('tap', { x: 1, y: 1 });
  assert.match(apart.text, NOTE_APART);
  assert.ok(!/as before/.test(apart.text), apart.text);
  // The next list is given whole: that one was no base.
  phone.stale = false;
  phone.front = 'com.shop';
  const next = (await x.call('tap', { x: 1, y: 1 })).text;
  assert.ok(!/as before/.test(next) && next.includes('item 7'), next);
  assert.match((await x.call('tap', { x: 1, y: 1 })).text, /as before/);
  phone.stale = true;
  phone.front = 'com.other';
  assert.match((await x.call('screen')).text, NOTE_APART);
  const waited = await x.call('wait_for', { text: 'item 1', timeout: 40 });
  assert.strictEqual(waited.isError, true);
  assert.match(waited.text, /was seen, but the app in front does not match the list: not confirmed after [0-9.]+ s/);
  assert.ok(!waited.text.includes('did not appear') && Number(waited.text.match(/after ([0-9.]+) s/)[1]) < 10, waited.text);
  phone.stale = false;
  phone.front = 'com.shop';
  assert.ok(!/as before/.test((await x.call('tap', { x: 1, y: 1 })).text));
});

// Fails the opening of the files that fail(file) names, with its code.
function failingOpen(t, fail) {
  const { open } = fs.promises;
  t.after(() => { fs.promises.open = open; });
  fs.promises.open = async (file, ...args) => {
    const code = fail(file);
    if (code) throw Object.assign(new Error(code), { code });
    return open(file, ...args);
  };
}

test('F3: a log that could not be read is told as such, and since_last does not move past it', async (t) => {
  const x = setup(t, { logs: [shop('newest')] });
  const file = x.lab.logFile;
  x.lab.files = [`${file}.1`, file];
  // A missing older file is normal.
  assert.ok(!(await x.call('logs')).text.includes('could not be read'));
  let code = null;
  let which = `${file}.1`;
  failingOpen(t, (name) => (name === which ? code : null));
  // The file of the mark is the older one now.
  fs.appendFileSync(file, `${shop('older')}\n`);
  fs.renameSync(file, `${file}.1`);
  fs.writeFileSync(file, `${shop('second')}\n`);
  code = 'EACCES';
  const older = await x.call('logs', { since_last: true });
  assert.strictEqual(older.isError, true);
  assert.match(older.text, /the log could not be read whole \(EACCES\)[\s\S]*second/);
  code = null;
  const again = (await x.call('logs', { since_last: true })).text;
  assert.match(again, /older[\s\S]*second/, 'the mark did not move');

  which = file;
  code = 'ENOENT';
  x.lab.reader = 'missing';
  const newest = await x.call('logs');
  assert.match(newest.text, /could not be read \(its newest file is missing\)[\s\S]*install\.command[\s\S]*errors: none in what could be read/);
  // Once more before it is told.
  let tried = 0;
  code = null;
  which = null;
  const { open } = fs.promises;
  fs.promises.open = async (name, ...args) => {
    if (name === file && (tried += 1) === 1) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return open(name, ...args);
  };
  assert.ok(!(await x.call('logs')).text.includes('could not be read'));
  assert.strictEqual(tried, 2);
  // A file that ends before its size.
  fs.promises.open = async (name, ...args) => {
    const handle = await open(name, ...args);
    if (name === file) handle.read = async () => ({ bytesRead: 0 });
    return handle;
  };
  assert.match((await x.call('logs')).text, /could not be read \(short read\)/);
});

test('G1: a log read from the middle without any mark gives no line as of this phone', async (t) => {
  const x = setup(t, { limits: SHORT, logs: [MARK('start'), ...filler(), crash('of whom'), shop('whose')] });
  x.lab.phone = 'SERIAL';
  const out = await x.call('logs');
  assert.ok(!out.text.includes('of whom') && !out.text.includes('whose'), out.text);
  assert.match(out.text, /\d+ earlier lines of that part were left out: it is not known which phone they are from/);
});

test('A2: a button that is only an icon with an id is not pressed for its card, and a refusal offers x,y', async (t) => {
  const card = (inner) => page(node('FrameLayout', '[0,200][1000,500]', { clickable: 'true', 'content-desc': 'My video, 3:45' }, inner));
  const bin = node('ImageButton', '[440,290][560,410]', { clickable: 'true', 'resource-id': 'a:id/btn_delete' });
  const phone = fakePhone(card(bin));
  assert.ok(!(await setup(t, { phone }).call('tap', { text: 'My video, 3:45' })).isError);
  const [x, y] = points(phone)[0][0];
  assert.ok(!(x >= 440 && x <= 560 && y >= 290 && y <= 410), `${x},${y}`);

  const full = fakePhone(card(node('LinearLayout', '[20,220][980,480]', { clickable: 'true', 'resource-id': 'a:id/content' })));
  const out = await setup(t, { phone: full }).call('tap', { text: 'My video, 3:45' });
  assert.match(out.text, /is covered by "content"\. Nothing was done\. It spans x 0\.\.1000, y 200\.\.500: tap a free place of it by x,y/);
  assert.strictEqual(full.actions().length, 0);
});

test('A1: with "into" an iPhone knows the emptied field by its element, whatever it is called then', async (t) => {
  const phone = fakeIphone(iosPage(SEARCH(300, 'TextField', 'Amount 5')));
  phone.hooks.unshift(rect(300));
  onClear(phone, () => { phone.ios = iosPage(SEARCH(300, 'TextField', 'Sum')); });
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'ab', into: 'Amount 5', clear: true });
  assert.ok(!out.isError, out.text);
  assert.strictEqual(typedKeys(phone), 2); // the first character, and the rest

  // Another element is not it.
  const other = fakeIphone(iosPage(SEARCH(300, 'TextField', 'Amount 5')));
  let id = 'e1';
  other.hooks.unshift((c) => {
    if (c.url.endsWith('/element/active')) return ok({ 'element-6066-11e4-a52e-4f735466cecf': id });
    return /\/element\/e\d\/rect$/.test(c.url) ? ok({ x: 20, y: 300, width: 300, height: 40 }) : undefined;
  });
  onClear(other, () => { id = 'e2'; other.ios = iosPage(SEARCH(300, 'TextField', 'Sum')); });
  assert.match((await setup(t, { phone: other, platform: 'ios' }).call('type', { text: 'ab', into: 'Amount 5', clear: true })).text, /was emptied, but then/);
  assert.strictEqual(typedKeys(other), 0);
});

test('each client is told what is new for it: not compared with a list, an error or a warning that another one got', async (t) => {
  const phone = fakePhone(rows(items(8)));
  const { call, feed } = setup(t, { phone });
  const by = (session) => (name, args) => call(name, args, undefined, session);
  const [one, two, nameless] = [by('one'), by('two'), by(null)];
  await one('screen');
  await two('phones');
  assert.match((await two('tap', { x: 1, y: 1 })).text, /item 0[\s\S]*item 7/, 'it never got a list');
  assert.match((await one('tap', { x: 1, y: 1 })).text, /8 others as before/);
  // The list of one is the last that it got itself.
  phone.xml = rows(items(7));
  await two('screen');
  assert.match((await one('tap', { x: 1, y: 1 })).text, /gone: "item 7"\n7 others as before/);
  // Two clients without a session cannot be told apart.
  await nameless('screen');
  assert.ok(!(await nameless('tap', { x: 1, y: 1 })).text.includes('as before'));

  feed.add('android', 'appError', { app: 'com.shop', message: 'it broke' });
  for (const who of [one, two]) {
    assert.match((await who('screen')).text, /it broke/);
    assert.ok(!(await who('screen')).text.includes('it broke'));
  }
  await one('app', { action: 'open', id: 'com.shop' });
  phone.front = 'com.other';
  for (const who of [one, two]) {
    assert.match((await who('screen')).text, /WARNING: in front is/);
    assert.match((await who('screen')).text, /WARNING: still not/);
  }
  // Another app under test, set by the other one, is told too.
  phone.hooks.push((c) => (/activateApp/.test(c.script || '') ? { code: 200, value: null } : undefined));
  await one('app', { action: 'open', id: 'com.bank' });
  assert.match((await two('screen')).text, /not the app under test com\.bank/);
});

test('logs since_last goes on from what this client read, not another one', async (t) => {
  const line = (n) => `12-22 10:00:0${n}.000 I/Shop(  555): line ${n}`;
  const { call } = setup(t, { logs: [line(1)] });
  assert.match((await call('logs', { since_last: true }, undefined, 'one')).text, /line 1/);
  assert.match((await call('logs', { since_last: true }, undefined, 'two')).text, /line 1/);
  assert.ok(!(await call('logs', { since_last: true }, undefined, 'one')).text.includes('line 1'));
});

test('Android: a window on its way is not taken for the screen, though its tree stands still', async (t) => {
  const keys = (x) => [button('7', 0), button('9', 0)].map((b, i) => b.replace('[100,0][500,100]', `[${x + i * 300},1300][${x + i * 300 + 200},1500]`));
  const rest = page(...keys(67));
  const moving = windowAt('[671,98][1080,2241]', ...keys(632));
  // As measured: whole for a moment, then the middle of the animation for almost half a second.
  const setupMoving = () => {
    const phone = fakePhone(rest);
    const x = setup(t, { phone });
    let start = null;
    phone.hooks.push((c) => {
      if (/activateApp/.test(c.script || '')) start = x.lab.skew;
      if (start !== null) phone.xml = x.lab.skew - start < 460 ? moving : rest;
    });
    return { phone, x };
  };
  const { phone, x } = setupMoving();
  const opened = await x.call('app', { action: 'open', id: 'com.shop' });
  assert.match(opened.text, /Button "7" @167,1400/);
  // A tap that meets the animation, with no action before it.
  for (const name of ['tap', 'screen']) {
    const other = setupMoving();
    await other.phone.request('POST', '/session/x/execute/sync', { script: 'mobile: activateApp' });
    const out = await other.x.call(name, name === 'tap' ? { text: '7' } : {});
    assert.match(out.text, name === 'tap' ? /tapped at 167,1400/ : /Button "7" @167,1400/);
  }
  assert.strictEqual(phone.actions().filter((c) => c.url.endsWith('/actions')).length, 0);
});

test('Android: a slow answer is no rest, and a place on the way that was once taken for one is not kept', async (t) => {
  const phone = fakePhone(page(button('7', 1300)));
  const x = setup(t, { phone });
  await x.call('screen');
  let start = null;
  let freeze = 460;
  let slow = []; // how long the first questions about the keyboard take
  phone.hooks.push((c) => {
    const ms = x.lab.skew - start;
    phone.xml = start !== null && ms < freeze ? windowAt('[671,98][1080,2241]', button('7', 200)) : page(button('7', 1300));
    if (start !== null && c.script === 'mobile: isKeyboardShown') x.lab.skew += slow.shift() || 0;
  });
  const tapped = async (...times) => { slow = times; start = x.lab.skew; return (await x.call('tap', { text: '7' })).text; };
  assert.match(await tapped(0, 700), /tapped at 300,1350/);
  assert.match(await tapped(450), /tapped at 300,1350/);
  // A phone that stands still for longer than any that was seen: wrong once, but not from then on.
  freeze = 1300;
  await tapped();
  x.lab.skew += 2000;
  await x.call('screen');
  freeze = 460;
  assert.match(await tapped(), /tapped at 300,1350/);
});

test('Android: a window that stops twice on its way is waited for until it rests', async (t) => {
  const phone = fakePhone(page(button('7', 1300)));
  const x = setup(t, { phone });
  await x.call('screen');
  const from = x.lab.skew;
  phone.hooks.push(() => {
    const ms = x.lab.skew - from;
    phone.xml = ms < 600 ? windowAt('[700,0][1080,2340]', button('7', 100)) : ms < 1200 ? windowAt('[300,0][1080,2340]', button('7', 200)) : page(button('7', 1300));
  });
  assert.match((await x.call('tap', { text: '7' })).text, /tapped at 300,1350/);
});

test('Android: a dialog that stays where it is is waited for once, one that never rests not for ever', async (t) => {
  const phone = fakePhone(windowAt('[60,800][1020,1500]', button('OK', 1000)));
  const x = setup(t, { phone });
  assert.match((await x.call('screen')).text, /Button "OK"/);
  assert.ok(x.lab.skew >= 800 && x.lab.skew < 1200, `${x.lab.skew}`);
  const before = x.lab.skew;
  await x.call('tap', { text: 'OK' });
  assert.ok(x.lab.skew - before < 800, `${x.lab.skew - before}`);

  let n = 0;
  phone.hooks.push((c) => { if (c.url.endsWith('/source')) phone.xml = windowAt(`[60,800][1020,${1500 + (n += 1)}]`, button('OK', 1000)); });
  const from = x.lab.skew;
  assert.match((await x.call('screen')).text, /Button "OK"/);
  assert.ok(x.lab.skew - from < 6000, `${x.lab.skew - from}`);
});

// R1 to R5 of the second round: whose a field, a call, an event and a tree are.

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
// A field as the tables name it: id, name, password, and where it stands.
const droidField = ({ id, name, secure, at: y = 300, focused }) => field(`[0,${y}][900,${y + 100}]`, { focused: String(!!focused),
  ...(id && { 'resource-id': `a:id/${id}` }), ...(name && { hint: name }), ...(secure && { password: 'true' }) });
const iosField = ({ id, name, secure, at: y = 300 }) => xc(secure ? 'SecureTextField' : 'TextField', null, 20, y, 300, 40,
  `${name ? `label="${name}"` : ''} ${id ? `name="${id}"` : name ? `name="${name}"` : ''}`);
const WORK = { id: 'work', name: 'Email' };
const EMAIL = { name: 'Email' };

// before: what stands while the field is tapped; the first is the one typed into. after: what stands once it
// was emptied; the one that is "focused" has the focus. same: an iPhone, when its element is the same one.
const AFTER_CLEAR = [
  ['id work: the same id at the same place', [WORK], [WORK], true],
  ['id work: the same id, alone elsewhere', [WORK], [{ ...WORK, at: 900 }], true],
  ['id work: the same id, alone, now a password field', [WORK], [{ ...WORK, secure: true }], true],
  ['id work: several with that id, another place', [WORK], [{ ...WORK, at: 900 }, { ...WORK, other: true }], false],
  ['id work: several with that id, the same place', [WORK], [WORK, { ...WORK, at: 900, other: true }], false],
  ['id work: the id repeated already before', [WORK, { ...WORK, at: 900, other: true }], [{ ...WORK, at: 900 }], false],
  ['id work: id home, the same name and place', [WORK], [{ ...EMAIL, id: 'home' }], false],
  ['id work: id home, the same name elsewhere', [WORK], [{ ...EMAIL, id: 'home', at: 900 }], false],
  ['id work: no id, the same place', [WORK], [EMAIL], false],
  ['no id, Email: no name, the same place', [EMAIL], [{}], true],
  ['no id, Email: another place', [EMAIL], [{ ...EMAIL, at: 900 }], false],
  ['no id, Email: another name', [EMAIL], [{ name: 'Card' }], false],
  ['no id, Email: another type', [EMAIL], [{ ...EMAIL, secure: true }], false],
  ['no id, Email: another field could be meant', [EMAIL], [EMAIL, { at: 900, other: true }], false],
  ['no id: has an id', [EMAIL], [{ ...EMAIL, id: 'mail' }], false],
  ['Email #input: Card number #input alone', [{ id: 'input', name: 'Email' }], [{ id: 'input', name: 'Card number' }], false],
  ['Email #input: the same id, no name now', [{ id: 'input', name: 'Email' }], [{ id: 'input' }], true],
  ['no id, a nameless neighbour that stays', [{}, { at: 900, other: true }], [{}, { at: 900, other: true }], true],
  ['Qty #qty in one row of three, the others unmoved', [{ id: 'qty', name: 'Qty' }, { id: 'qty', name: 'Qty', at: 600, other: true }, { id: 'qty', name: 'Qty', at: 900, other: true }],
    [{ id: 'qty', name: 'Qty' }, { id: 'qty', name: 'Qty', at: 600, other: true }, { id: 'qty', name: 'Qty', at: 900, other: true }], true],
  ['Email #input beside Name #input: the page scrolled', [{ id: 'input', name: 'Email' }, { id: 'input', name: 'Name', at: 900, other: true }],
    [{ id: 'input', name: 'Email', at: 120 }, { id: 'input', name: 'Name', at: 720, other: true }], true],
];

test('R1: after a clear, Android: the field with the focus against the confirmed one', async (t) => {
  for (const [what, before, after, typed] of AFTER_CLEAR) {
    const screen = (fields, focused) => page(...fields.map((f, i) => droidField({ ...f, focused: focused && !f.other })));
    const phone = fakePhone(screen(before, false));
    tapping(phone, () => { phone.xml = screen(before, true); });
    let emptied = false;
    onClear(phone, () => { emptied = true; phone.xml = screen(after, true); });
    // The field typed into is told by its place: the other ones of a row stand elsewhere.
    const x = setup(t, { phone });
    const target = before.length > 1 ? { text: 'x', clear: true } : { text: 'x', into: before[0].id || before[0].name, clear: true };
    if (before.length > 1) phone.xml = screen(before, true);
    const out = await x.call('type', target);
    assert.ok(emptied, `${what}: ${out.text}`);
    assert.strictEqual(cleared(phone).length, 1, what);
    assert.strictEqual(!out.isError, typed, `${what}: ${out.text}`);
    assert.strictEqual(typedKeys(phone), typed ? 1 : 0, what);
  }
});

test('R1: after a clear, iPhone: the same table, and the very element is proof by itself', async (t) => {
  for (const same of [false, true]) {
    for (const [what, before, after, typed] of [...AFTER_CLEAR, ['two fields at the place', [EMAIL], [EMAIL, { name: 'Card' }], false]]) {
      // An iPhone field without a label is called by its identifier: it cannot lose its name and keep the id.
      if (before.length > 1 || what.endsWith('no name now')) continue;
      const screen = (fields) => iosPage(...fields.map(iosField));
      const phone = fakeIphone(screen(before));
      let emptied = false;
      phone.hooks.unshift((c) => {
        if (c.url.endsWith('/clear')) { emptied = true; phone.ios = screen(after); }
        if (c.url.endsWith('/element/active')) return ok({ [ELEMENT]: emptied && !same ? 'e2' : 'e1' });
        const found = c.url.match(/\/element\/(e\d)\/rect$/);
        if (!found) return undefined;
        const { at: y = 300 } = (emptied ? after : before)[0];
        return ok({ x: 20, y, width: 300, height: 40 });
      });
      const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'x', into: before[0].id || before[0].name, clear: true });
      assert.ok(emptied, `${what}: ${out.text}`);
      assert.strictEqual(!out.isError, typed || same, `${what} ${same}: ${out.text}`);
      assert.strictEqual(typedKeys(phone), typed || same ? 1 : 0, what);
    }
  }
});

// After the tap: what stands then, whether "Email" (by name) or "work" (by id) is typed into.
const AFTER_TAP = [
  ['the aimed one', 'Email', [EMAIL], [EMAIL], true],
  ['a search bar of another screen: it answers, the aimed one is gone', 'Email', [EMAIL], [{ ...EMAIL, at: 60 }], true],
  ['another answers while the aimed one stays', 'Email', [WORK], [{ ...EMAIL, at: 60 }, { id: 'work', other: true }], false],
  ['another answers while the aimed one, without an id, stays unnamed', 'Email', [EMAIL], [{ ...EMAIL, at: 60 }, { other: true }], false],
  ['two answer and the aimed one is gone', 'Email', [EMAIL], [{ ...EMAIL, at: 60 }, { ...EMAIL, at: 900, other: true }], false],
  ['by id: the field has that id', 'work', [WORK], [{ ...WORK, at: 60 }], true],
  ['by id: the field has another id', 'work', [WORK], [{ ...WORK, id: 'home' }], false],
  ['two equal fields beside each other', 'Email', [EMAIL, EMAIL], [EMAIL], false],
];

test('R1: after the tap, the field with the focus is the aimed one or answers alone to what was asked', async (t) => {
  for (const [what, into, before, after, typed] of AFTER_TAP) {
    const phone = fakePhone(page(...before.map(droidField)));
    tapping(phone, () => { phone.xml = page(...after.map((f) => droidField({ ...f, focused: !f.other }))); });
    const out = await setup(t, { phone }).call('type', { text: 'x', into });
    assert.strictEqual(!out.isError, typed, `${what}: ${out.text}`);
    assert.strictEqual(typedKeys(phone), typed ? 1 : 0, what);
    assert.strictEqual(phone.actions().filter((c) => c.url.endsWith('/actions')).length, before.length > 1 ? 0 : 1, what);
  }
});

test('R1: Android clears the very element that has the focus, and only where the confirmed field is', async (t) => {
  const form = (focus) => page(droidField({ ...WORK, focused: focus === 'work' }), droidField({ name: 'Other', at: 900, focused: focus === 'other' }));
  for (const [args, what] of [[{ text: 'x', into: 'work', clear: true }, 'into'], [{ text: 'x', clear: true }, 'no into'], [{ text: '', clear: true }, 'only a clear']]) {
    const phone = fakePhone(form('work'));
    const x = setup(t, { phone });
    // Between the read and the clear the focus moves on.
    const elsewhere = (c) => /\/element\/el-\d+\/rect$/.test(c.url);
    phone.hooks.unshift((c) => (elsewhere(c) ? ok({ x: 0, y: 900, width: 900, height: 100 }) : undefined));
    const out = await x.call('type', args);
    assert.match(out.text, /the focus is not on the field: nothing was emptied or typed/, what);
    assert.ok(phone.calls.some(elsewhere), what);
    assert.strictEqual(cleared(phone).length + typedKeys(phone), 0, what);
    phone.hooks.shift();
    assert.ok(!(await x.call('type', args)).isError, what);
    // The one that has the focus: the first field, the third node of the tree.
    assert.match(cleared(phone)[0].url, /\/element\/el-1\/clear$/);
  }
});

// A dialog that never stands still: every read finds it a little lower.
function restless(...inner) {
  const phone = fakePhone();
  let n = 0;
  const xml = () => windowAt(`[60,800][1020,${1500 + (n += 1)}]`, ...inner);
  phone.xml = xml();
  phone.hooks.push((c) => { if (c.url.endsWith('/source')) phone.xml = xml(); });
  return phone;
}
const MOVING = /NOTE: the window has not come to rest/;

test('R4: a window that did not come to rest is told, and no place is computed from it', async (t) => {
  const list = node('ScrollView', '[100,900][900,1400]', { scrollable: 'true' }, button('OK', 1000));
  const phone = restless(list, droidField({ name: 'Email', at: 1150, focused: true }));
  const x = setup(t, { phone });
  const seen = await x.call('screen');
  assert.match(seen.text, MOVING);
  assert.match(seen.text, /Button "OK"/);
  for (const [name, args] of [['tap', { text: 'OK' }], ['tap', { text: 'nothing' }], ['type', { text: 'a', into: 'Email' }],
    ['swipe', { direction: 'down' }], ['swipe', { direction: 'down', until_text: 'never' }], ['swipe', { direction: 'down', until_text: 'OK' }]]) {
    const out = await x.call(name, args);
    assert.strictEqual(out.isError, true, `${name}: ${out.text}`);
    assert.match(out.text, /the window has not come to rest/, name);
  }
  assert.strictEqual(phone.actions().length, 0);
  // A point that the AI names itself is sent, and the answer says how the window is.
  const tapped = await x.call('tap', { x: 5, y: 5 });
  assert.ok(!tapped.isError, tapped.text);
  assert.match(tapped.text, MOVING);
  assert.strictEqual(phone.actions().length, 1);
  for (const [args, outcome] of [[{ text: 'OK' }, /"OK" not confirmed: the window has not come to rest/], [{ text: 'OK', gone: true }, /"OK" not confirmed: the window/],
    [{ text: 'never', gone: true }, /"never" not confirmed: the window/], [{ text: 'never' }, /"never" not confirmed: the window/]]) {
    const from = x.lab.skew;
    const out = await x.call('wait_for', { ...args, timeout: 9 });
    assert.strictEqual(out.isError, true, out.text);
    assert.match(out.text, MOVING);
    assert.match(out.text, outcome);
    assert.ok(!/did not appear|is still there/.test(out.text), out.text);
    assert.ok(x.lab.skew - from >= 4000, 'it went on reading');
  }
});

test('R4: wait_for, swipe until_text and typing go on reading until the window rests', async (t) => {
  const rest = () => page(node('ScrollView', '[0,0][1080,2340]', { scrollable: 'true' }, button('OK', 1000)));
  for (const [name, args] of [['wait_for', { text: 'OK', timeout: 20 }], ['swipe', { direction: 'down', until_text: 'OK' }]]) {
    const phone = restless(button('OK', 1000));
    const x = setup(t, { phone });
    const from = x.lab.skew;
    // Longer than the reads before the first swipe take by themselves.
    phone.hooks.push(() => { if (x.lab.skew - from > 10000) phone.xml = rest(); });
    const out = await x.call(name, args);
    assert.ok(!out.isError, out.text);
    assert.match(out.text, /Matched: Button|matched: Button/);
    assert.ok(!MOVING.test(out.text) && x.lab.skew - from > 10000, out.text);
    assert.strictEqual(phone.actions().length, 0);
  }
  // The field has the focus in a window that moves: nothing is typed into it.
  const form = (focused) => droidField({ name: 'Email', focused });
  const phone = fakePhone(page(form(false)));
  let n = 0;
  phone.hooks.push((c) => { if (c.url.endsWith('/source') && phone.actions().length) phone.xml = windowAt(`[60,100][1020,${1500 + (n += 1)}]`, form(true)); });
  const out = await setup(t, { phone }).call('type', { text: 'a', into: 'Email' });
  assert.match(out.text, /the window has not come to rest: nothing was typed/);
  assert.strictEqual(typedKeys(phone), 0);
});

test('R4: a swipe says of its text what the tree of its answer says', async (t) => {
  const list = (text) => page(node('ScrollView', '[0,0][1080,2340]', { scrollable: 'true' }, button(text, 100)));
  for (const [first, said] of [['Old', /"Pay" was seen, but is not on the screen now \(1 swipes down\)\nlist changed/], ['Pay', /"Pay" was seen, but is not on the screen now, no swipe\n/]]) {
    const phone = fakePhone(list(first));
    let asked = 0;
    phone.hooks.push((c) => {
      if (c.url.endsWith('/actions')) phone.xml = list('Pay');
      // The text goes away right after it was found, before the tree of the answer is read.
      if (c.url.endsWith('/source') && phone.xml.includes('"Pay"') && (asked += 1) > 2) phone.xml = list('Gone');
    });
    const out = await setup(t, { phone }).call('swipe', { direction: 'down', until_text: 'Pay' });
    assert.match(out.text, said);
    assert.ok(!out.text.includes('Matched'), out.text);
  }
});

test('R4: the list of an iPhone after an action is the one that is compared with the app in front', async (t) => {
  const phone = fakeIphone(appTree('com.ios.shop', 'Pay'));
  phone.hooks.unshift((c) => (c.script === 'mobile: activeAppInfo' ? ok({ bundleId: 'com.ios.shop', name: 'Shop' }) : undefined));
  const x = setup(t, { phone, platform: 'ios' });
  await x.call('screen');
  phone.calls.length = 0;
  await x.call('tap', { x: 5, y: 5 });
  const order = () => phone.calls.map((c) => (c.script === 'mobile: source' ? 'cheap' : c.url.endsWith('/elements') ? 'unseen' : c.script === 'mobile: activeAppInfo' ? 'front' : '')).filter(Boolean);
  // No request more than a settle, one question for the invisible and one for the app in front.
  assert.deepStrictEqual(order(), ['cheap', 'cheap', 'cheap', 'unseen', 'front']);

  // What cannot be seen is in the cheap read before and not in the full one after: that is no change.
  const hidden = fakeIphone(iosPage(xc('Button', 'Pay', 20, 100, 100, 40), xc('Button', 'Old', 20, 300, 100, 40)), [['Button', 'Old', 20, 300, 100, 40]]);
  const same = (await setup(t, { phone: hidden, platform: 'ios' }).call('tap', { x: 5, y: 5 })).text;
  assert.match(same, /list changed: no/);
  assert.ok(!same.includes('Old'), same);

  // The app changes between the settled tree and the full one: what is shown is what was compared.
  const late = fakeIphone(appTree('com.ios.shop', 'Pay'));
  let asked = 0;
  late.hooks.unshift((c) => {
    if (c.script === 'mobile: activeAppInfo') return ok({ bundleId: 'com.ios.shop', name: 'Shop' });
    if (c.url.endsWith('/elements') && (asked += 1) === 2) late.ios = appTree('com.other', 'Other');
    // The full read of a session of a client is a read of its own: here it is the question for the invisible.
    return undefined;
  });
  const y = setup(t, { phone: late, platform: 'ios', client: true });
  late.hooks.unshift((c) => (c.url.endsWith('/source') ? ok(appTree('com.other', 'Other')) : undefined));
  const out = await y.call('tap', { x: 5, y: 5 });
  assert.match(out.text, /the list and the app in front do not match[\s\S]*Button "Other"/);
});

test('R2: a call belongs to the turn and the phone of the moment its request arrived', async (t) => {
  const phone = fakePhone();
  const x = setup(t, { phone });
  const tool = (name) => x.tools.find((one) => one.name === name);
  const run = async (name, args, arrived) => (await tool(name).run(args, { session: 'one', gone: () => false, arrived })).content[0].text;
  await x.call('screen');
  // The turn went on between the headers and the call.
  let arrived = x.arrival();
  x.lab.turn += 1;
  assert.match(await run('tap', { x: 1, y: 1 }, arrived), /had the control of the phone after this call arrived/);
  x.lab.held = true;
  arrived = x.arrival();
  x.lab.held = false;
  assert.match(await run('tap', { x: 1, y: 1 }, arrived), /had the control/);
  // Another phone meanwhile: refused, reads too, and nothing is asked of it.
  arrived = x.arrival();
  x.lives.see('android', 'ANOTHER');
  phone.calls.length = 0;
  for (const [name, args] of [['tap', { x: 1, y: 1 }], ['screen', {}], ['logs', {}], ['save', { note: 'n' }]]) {
    assert.match(await run(name, args, arrived), /^the phone was changed while the request was arriving/, name);
  }
  assert.strictEqual(phone.calls.length, 0);
  // None when it arrived, one now: allowed.
  x.lives.see('android', null);
  arrived = x.arrival();
  x.lives.see('android', 'SERIAL');
  assert.match(await run('screen', {}, arrived), /Button "Log in"/);
});

test('R2: a call that is given up while its session is made says so, whatever the creation says', async (t) => {
  const x = setup(t);
  let gone = false;
  x.lab.ensure = async (p, { wanted }) => {
    gone = true;
    assert.strictEqual(wanted(), false);
    throw new Error('cancelled');
  };
  assert.match((await x.call('screen', {}, () => gone)).text, /gave the call up/);
});

test('R3: each event says of which phone it is, and errors are read by the phone of the call', async (t) => {
  const x = setup(t, { logs: [shop('a')] });
  await x.call('tap', { text: 'Log in' });
  await x.call('tap', { text: 'nothing' });
  await x.call('logs');
  await x.call('logs', { since_last: true });
  const adds = x.ofPhone.filter((e) => e[0] === 'add');
  assert.deepStrictEqual(adds.map((e) => [e[2], e[3]]), [['tapped', { id: 'SERIAL' }], ['notFound', { id: 'SERIAL' }]]);
  const reads = x.ofPhone.filter((e) => e[0] === 'errors');
  assert.ok(reads.length >= 4 && reads.every((e) => e[1] === 'android' && e[2] === 'SERIAL'), JSON.stringify(reads));
  // A call that the phone was changed under still asks for its own.
  x.ofPhone.length = 0;
  let renewed = false;
  x.phone.hooks.push((c) => { if (!renewed && c.url.endsWith('/actions')) { renewed = true; x.lives.see('android', 'ANOTHER'); } });
  await x.call('tap', { x: 1, y: 1 });
  assert.ok(x.ofPhone.every((e) => (e[0] === 'errors' ? e[2] === 'SERIAL' : e[3].id === 'SERIAL')), JSON.stringify(x.ofPhone));
});

test('R5: what a refusal shows holds nothing that was typed, what worked stays as it is', async (t) => {
  const SECRET = 'hunter2secret';
  const phone = focusedField();
  const x = setup(t, { phone });
  await x.call('type', { text: SECRET });
  await x.call('type', { text: 'zq' });
  const clean = (out) => {
    assert.strictEqual(out.isError, true, out.text);
    assert.ok(!/hunter|zq/.test(out.text), out.text);
    assert.match(out.text, /…/);
  };
  // Every attribute that a line shows, cut or not: the name, the value, the id, the row of a switch, a field.
  const rowOf = (y) => node('LinearLayout', `[0,${y}][1080,${y + 100}]`, { clickable: 'true' }, label(`${SECRET} row`, `[0,${y}][500,${y + 100}]`)
    + node('Switch', `[900,${y + 20}][1000,${y + 80}]`, { clickable: 'true', checkable: 'true', 'resource-id': 'a:id/sw' }));
  const slider = node('SeekBar', '[100,700][900,800]', { text: '12', 'resource-id': `a:id/${'k'.repeat(70)}${SECRET}` });
  phone.xml = page(button(`${'x'.repeat(70)} ${SECRET} zq`, 100), button(`${'x'.repeat(70)} ${SECRET} zq`, 300), slider, rowOf(900), rowOf(1500),
    droidField({ name: 'Code', at: 1200 }).replace('hint=', `text="${SECRET}" hint=`));
  const two = await x.call('tap', { text: `${'x'.repeat(70)} ${SECRET} zq` });
  clean(two);
  assert.match(two.text, /2 elements are/);
  const none = await x.call('tap', { text: 'nothing like it' });
  clean(none);
  assert.match(none.text, /Field "Code" [^\n]*= "…"/);
  const switches = await x.call('tap', { id: 'sw' });
  clean(switches);
  assert.match(switches.text, /2 elements are[\s\S]*Switch of "… row" id=sw/);
  phone.xml = page(slider, slider.replace(/700\]\[900,800/, '1700][900,1800'));
  const sliders = await x.call('tap', { id: `${'k'.repeat(70)}${SECRET}` });
  assert.strictEqual(sliders.isError, true);
  assert.match(sliders.text, /SeekBar = "12" id="?k+…/);
  assert.ok(!sliders.text.includes('hunter'), sliders.text);
  // The value of a slider.
  await x.call('type', { text: '987654' });
  const bar = (y) => node('SeekBar', `[100,${y}][900,${y + 100}]`, { text: '987654', 'resource-id': 'a:id/volume' });
  phone.xml = page(bar(700), bar(1700));
  const values = await x.call('tap', { id: 'volume' });
  assert.match(values.text, /2 elements are[\s\S]*SeekBar = "…" id=volume/);
  assert.ok(!values.text.includes('987654'), values.text);
  phone.xml = page(droidField({ name: `${SECRET} code`, at: 1200 }));
  const fields = await x.call('type', { text: 'a', into: 'nothing' });
  clean(fields);
  assert.match(fields.text, /1\. Field "… code"/);
  // What worked shows it.
  assert.ok((await x.call('screen')).text.includes(SECRET));
  // A wait that failed: the thing that is still there.
  phone.xml = page(rowOf(900));
  const stays = await x.call('wait_for', { text: 'row', gone: true, timeout: 0 });
  assert.strictEqual(stays.isError, true);
  assert.match(stays.text, /matched: [^\n]*"… row"/);
  assert.ok((await x.call('wait_for', { text: 'row', timeout: 0 })).text.includes(`matched: Row "${SECRET} row"`));
  // What covers it.
  phone.xml = page(button('Pay', 100), node('Button', '[0,0][1080,400]', { text: `${SECRET} offer`, clickable: 'true' }));
  const covered = await x.call('tap', { text: 'Pay' });
  clean(covered);
  assert.match(covered.text, /is covered by "… offer"/);
  // Only whole texts: a start of one stays.
  phone.xml = page(button('hunt', 100), button('hunt', 600));
  assert.match((await x.call('tap', { text: 'hunt' })).text, /1\. Button "hunt"/);
});

test('R5: what was done is said without typed texts when the screen after it could not be read', async (t) => {
  const SECRET = 'hunter2secret';
  const break_ = (phone, after) => phone.hooks.push((c) => {
    if (after(c)) phone.broken = true;
    return phone.broken && c.url.endsWith('/source') ? { code: 500, value: { error: 'unknown error' } } : undefined;
  });
  for (const [name, args, said] of [['tap', { id: 'pay' }, /tapped at [^\n]*Button "… now"/], ['type', { text: 'a', into: 'pay_field' }, /into "… field"/],
    ['swipe', { direction: 'down', until_text: 'now' }, /already on the screen|no swipe[^\n]*Matched: Button "… now"/]]) {
    const phone = focusedField();
    const x = setup(t, { phone });
    await x.call('type', { text: SECRET });
    phone.xml = page(button(`${SECRET} now`, 100, { 'resource-id': 'a:id/pay' }), droidField({ name: `${SECRET} field`, id: 'pay_field', focused: true, at: 600 }));
    if (name === 'swipe') {
      // It fails only after the text was found.
      let reads = 0;
      phone.hooks.push((c) => (c.url.endsWith('/source') && (reads += 1) > 2 ? { code: 500, value: { error: 'unknown error' } } : undefined));
    } else break_(phone, (c) => (name === 'tap' ? c.url.endsWith('/actions') : /pressKey/.test(c.script || '')));
    const out = await x.call(name, args);
    assert.strictEqual(out.isError, true, out.text);
    assert.match(out.text, /the screen after it could not be read/);
    assert.ok(!out.text.includes(SECRET), out.text);
    assert.match(out.text, said);
  }
  // The name of the button of the keyboard of an iPhone.
  const board = `<XCUIElementTypeKeyboard x="0" y="560" width="390" height="226">${xc('Key', 'q', 4, 567, 39, 54)}${xc('Button', 'Done', 290, 729, 90, 44)}</XCUIElementTypeKeyboard>`;
  for (const fails of [true, false]) {
    const phone = fakeIphone(iosPage(board));
    const x = setup(t, { phone, platform: 'ios' });
    x.typed.add('ios', 'Done');
    phone.hooks.unshift((c) => {
      if (c.url.endsWith('/actions')) phone.broken = true;
      return fails && phone.broken && c.script === 'mobile: source' ? { code: 500, value: { error: 'unknown error' } } : undefined;
    });
    const out = await x.call('press', { button: 'hide_keyboard' });
    assert.strictEqual(out.isError, fails, out.text);
    assert.match(out.text, fails ? /tapped "…" of the keyboard/ : /tapped "Done" of the keyboard/);
  }
});

// The second amendments: what moves between two requests, and what cannot be known again.

const boxed = (top, bottom, more) => field(`[0,${top}][900,${bottom}]`, more);

test('R1: a tall field that shrinks when it is emptied keeps its place', async (t) => {
  const form = (bottom, value) => page(boxed(300, bottom, { hint: 'Note', focused: 'true', ...(value && { text: value }) }));
  const phone = fakePhone(form(1500, 'long'));
  onClear(phone, () => { phone.xml = form(400); });
  const out = await setup(t, { phone }).call('type', { text: 'x', into: 'Note', clear: true });
  assert.ok(!out.isError, out.text);
  assert.strictEqual(typedKeys(phone), 1);
});

test('R1: a field that could not be known again once it is empty is not emptied', async (t) => {
  // Two at one place, alike.
  const phone = fakePhone(page(droidField({ name: 'Email', focused: true }), droidField({ name: 'Email' })));
  const out = await setup(t, { phone }).call('type', { text: 'x', clear: true });
  assert.match(out.text, /could not be told from another one once it is empty: nothing was emptied or typed/);
  assert.strictEqual(cleared(phone).length + typedKeys(phone), 0);
  // With no keys to follow there is nothing to know it again for.
  assert.ok(!(await setup(t, { phone }).call('type', { text: '', clear: true })).isError);
  assert.strictEqual(cleared(phone).length, 1);
});

test('R1: Android clears while the page still scrolls, by reading both again', async (t) => {
  for (const [settles, typed] of [[true, true], [false, false]]) {
    const form = (y) => page(droidField({ id: 'mail', name: 'Email', at: y, focused: true }));
    const phone = fakePhone(form(1500));
    const x = setup(t, { phone });
    let y = 1500;
    // The page moves between the read of the tree and the question for the element, for a while or for ever.
    phone.hooks.unshift((c) => {
      if (c.url.endsWith('/element/active') && !cleared(phone).length && (!settles || y > 900)) phone.xml = form(y -= settles ? 600 : 110);
    });
    const from = x.lab.skew;
    const out = await x.call('type', { text: 'x', into: 'mail', clear: true });
    assert.strictEqual(!out.isError, typed, out.text);
    assert.strictEqual(cleared(phone).length, typed ? 1 : 0);
    assert.strictEqual(typedKeys(phone), typed ? 1 : 0);
    if (!typed) assert.ok(x.lab.skew - from >= 3000 && /the focus is not on the field/.test(out.text), out.text);
  }
});

test('R1: an iPhone asks for the active element again after the tree, and repeats the round if it is another', async (t) => {
  const pg = iosPage(iosField(EMAIL), iosField({ name: 'Card', at: 400 }));
  // moves: the answers of /element/active, then the last one for good.
  for (const [moves, typed] of [[['e1', 'e1'], true], [['e2', 'e1', 'e1', 'e1'], true], [['e1', 'e2', 'e2'], false]]) {
    const phone = fakeIphone(pg);
    let asked = 0;
    phone.hooks.unshift((c) => {
      if (c.url.endsWith('/element/active')) return ok({ [ELEMENT]: moves[Math.min(asked++, moves.length - 1)] });
      const found = c.url.match(/\/element\/(e\d)\/rect$/);
      return found ? ok({ x: 20, y: found[1] === 'e1' ? 300 : 400, width: 300, height: 40 }) : undefined;
    });
    const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'x', into: 'Email' });
    assert.strictEqual(!out.isError, typed, `${moves}: ${out.text}`);
    assert.strictEqual(typedKeys(phone), typed ? 1 : 0, `${moves}`);
    assert.ok(asked >= moves.length, `${moves}: ${asked}`);
  }
});

test('R1: a tap by an id that was merged offers the element that stays', async (t) => {
  const cell = '<XCUIElementTypeCell name="wifi_cell" label="Wi-Fi" x="0" y="100" width="390" height="60">'
    + `${xc('Switch', 'Wi-Fi', 320, 110, 51, 31, 'value="1"')}</XCUIElementTypeCell>`;
  const phone = fakeIphone(iosPage(cell));
  const x = setup(t, { phone, platform: 'ios' });
  const out = await x.call('tap', { id: 'wifi_cell' });
  assert.match(out.text, /had it merged into them[^\n]*\n {2}1\. Switch "Wi-Fi" @346,126 on/);
  assert.strictEqual(phone.actions().length, 0);
  assert.match((await x.call('wait_for', { id: 'wifi_cell', timeout: 0 })).text, /is there/);
  assert.ok(!(await x.call('tap', { text: 'Wi-Fi' })).isError);
  assert.deepStrictEqual(points(phone)[0][0], [346, 126]);
});

test('R1: the name of a field is never taken from what it holds or shows while empty, if something names it', () => {
  const { parse } = require('../lib/ui-tree');
  const names = (attrs) => parse('android', page(field('[0,100][900,200]', attrs)), { width: 1080, height: 2340 }).fields[0].text;
  assert.strictEqual(names({ 'content-desc': 'Email', text: 'a@b', 'showing-hint': 'true' }), 'Email');
  assert.strictEqual(names({ 'content-desc': 'Email', text: 'me' }), 'Email');
  assert.strictEqual(names({ 'content-desc': 'me', text: 'me' }), '');
  assert.strictEqual(names({ hint: 'Login', 'content-desc': 'Email', text: 'me' }), 'Login');
  assert.strictEqual(names({ text: 'Name', 'showing-hint': 'true' }), 'Name');
});

test('R1: the overlay that is painted over a button is named, and nothing is tapped', async (t) => {
  const phone = fakePhone(page(node('FrameLayout', '[0,0][1080,2340]', { clickable: 'true', 'resource-id': 'com.shop:id/loading', 'drawing-order': '2' }),
    button('Pay', 1500, { 'drawing-order': '1' })));
  const out = await setup(t, { phone }).call('tap', { text: 'Pay' });
  assert.match(out.text, /text "Pay" is covered by "loading"/);
  assert.strictEqual(phone.actions().length, 0);
});

test('R4: waiting by id counts what has no line, and an id may be whole', async (t) => {
  const bar = node('ProgressBar', '[480,1100][600,1220]', { 'resource-id': 'com.shop:id/progressBar' });
  const phone = fakePhone(page(bar, button('Pay', 100, { 'resource-id': 'com.shop:id/pay' })));
  const { call } = setup(t, { phone });
  assert.match((await call('wait_for', { id: 'progressBar', gone: true, timeout: 0 })).text, /"progressBar" is still there[\s\S]*matched: ProgressBar id=progressBar/);
  for (const id of ['progressBar', 'com.shop:id/progressBar', 'com.shop:id/pay']) assert.match((await call('wait_for', { id, timeout: 0 })).text, /is there/, id);
  assert.match((await call('wait_for', { id: 'com.other:id/pay', gone: true, timeout: 0 })).text, /is gone/);
  assert.ok(!(await call('tap', { id: 'com.shop:id/pay' })).isError);
  assert.strictEqual(phone.actions().length, 1);
});

test('R4: an iPhone lists no invisible element after a wait without success', async (t) => {
  const phone = fakeIphone(iosPage(xc('Button', 'Hidden page button', 20, 100, 200, 40), xc('Button', 'Shown', 20, 300, 200, 40)),
    [['Button', 'Hidden page button', 20, 100, 200, 40]]);
  const out = await setup(t, { phone, platform: 'ios' }).call('wait_for', { text: 'Order', timeout: 1 });
  assert.match(out.text, /did not appear[\s\S]*Button "Shown"/);
  assert.ok(!out.text.includes('Hidden page button'), out.text);
});

test('R1: a field told by its place is emptied only where it stood still, and known again by name or element', async (t) => {
  // rows: what the page does, the fields, into or not, whether it is typed, reads before the clear
  const email = (y, more = {}) => field(`[0,${y}][900,${y + 100}]`, { hint: 'Email', focused: 'true', ...more });
  const unnamed = (y) => field(`[0,${y}][900,${y + 100}]`, { focused: 'true' });
  const other = (y, hint = 'Name') => field(`[0,${y}][900,${y + 100}]`, { hint });
  for (const [what, make, into, moves, typed] of [
    ['stays', (y) => page(email(y)), true, 0, true],
    ['moves once', (y) => page(email(y), other(y + 200)), true, 1, true],
    ['never stands still', (y) => page(email(y)), true, Infinity, false],
    ['moves once, no into: the same element', (y) => page(unnamed(y)), false, 1, true],
    ['moves once, two of the name: the same element', (y) => page(email(y), other(y + 200, 'Email')), false, 1, true],
    // A text that appears before the field: it is another element then.
    ['moves and is another element: its name', (y) => page(y < 1500 ? label('!', '[0,0][10,10]') : '', email(y), other(y + 200)), true, 1, true],
    ['moves, another element, two of the name', (y) => page(y < 1500 ? label('!', '[0,0][10,10]') : '', email(y), other(y + 200, 'Email')), false, 1, false],
    ['moves, another element, and a second of the name appeared', (y) => (y < 1500 ? page(label('!', '[0,0][10,10]'), email(y), other(y + 200, 'Email')) : page(email(y))),
      true, 1, false],
    ['moves and another field has the focus', (y) => (y < 1500 ? page(field(`[0,${y}][900,${y + 100}]`), field('[0,100][900,200]', { focused: 'true' })) : page(unnamed(y))),
      false, 1, false],
  ]) {
    let y = 1500;
    let left = moves;
    const phone = fakePhone(make(y));
    // From the first question for the element on, the page scrolls: before each of the reads that follow.
    let asked = false;
    phone.hooks.unshift((c) => {
      if (c.url.endsWith('/element/active')) asked = true;
      if (c.url.endsWith('/source') && asked && !cleared(phone).length && left > 0) {
        left -= 1;
        phone.xml = make(y -= left === Infinity ? 40 : 500);
      }
    });
    const x = setup(t, { phone });
    const out = await x.call('type', { text: 'x', clear: true, ...(into && { into: 'Email' }) });
    assert.strictEqual(!out.isError, typed, `${what}: ${out.text}`);
    assert.strictEqual(cleared(phone).length, typed ? 1 : 0, what);
    assert.strictEqual(typedKeys(phone), typed ? 1 : 0, what);
  }
});

test('R1: a field with an id of its own is emptied without another read', async (t) => {
  for (const [id, reads] of [['mail', 1], ['', 2]]) {
    const phone = fakePhone(page(droidField({ id, name: 'Email', focused: true })));
    assert.ok(!(await setup(t, { phone }).call('type', { text: '', clear: true })).isError);
    const before = phone.calls.slice(0, phone.calls.findIndex((c) => c.url.endsWith('/clear')));
    assert.strictEqual(sources({ calls: before }), reads, `"${id}"`);
  }
});

test('R4: waiting by id is proof: an equal id of what meets the screen, and nothing alike', async (t) => {
  const other = (attrs, y, h, inner) => `<XCUIElementTypeOther ${attrs} x="0" y="${y}" width="390" height="${h}">${inner}</XCUIElementTypeOther>`;
  const words = (text) => xc('StaticText', text, 20, 100, 200, 30);
  const shop = iosPage(words('x')).replace('<XCUIElementTypeApplication ', '<XCUIElementTypeApplication name="My Shop" label="My Shop" ');
  const tall = iosPage(other('name="product_screen"', 90, 2200, words('Red shoes')));
  const decor = (...inner) => page(node('FrameLayout', '[0,80][1080,2340]', { 'resource-id': 'android:id/content' }, inner.join('')));
  const bar = (id, bounds = '[480,1100][600,1220]') => node('ProgressBar', bounds, { 'resource-id': id });
  const row = (bounds) => page(node('LinearLayout', '[0,1900][1080,2700]', { clickable: 'true', 'resource-id': 'com.shop:id/row' },
    node('TextView', '[20,1920][500,1980]', { text: 'Milk' }) + node('TextView', bounds, { text: 'Sold out', 'resource-id': 'com.shop:id/sold' })));
  // platform, what is on the screen, the id, whether it is there
  for (const [what, platform, xml, id, there] of [
    ['a button that only has the word', 'ios', iosPage(xc('Button', 'Go to checkout', 20, 700, 350, 50)), 'checkout', false],
    ['a text that only has the word', 'ios', iosPage(words('Loading more items')), 'loading', false],
    ['the name of the app', 'ios', shop, 'shop', false],
    ['the whole name of the app', 'ios', shop, 'My Shop', false],
    ['an app that tells a name and no label', 'ios', shop.replace(' label="My Shop"', ''), 'My Shop', false],
    ['a label is no id of what has no line', 'ios', iosPage(other('name="Cart" label="Cart"', 90, 700, words('Milk'))), 'Cart', false],
    ['a longer identifier of a listed one', 'ios', iosPage(`<XCUIElementTypeButton name="checkout_button" label="Pay" x="20" y="700" width="350" height="50"/>`), 'checkout', false],
    ['a real identifier of a listed one', 'ios', iosPage(`<XCUIElementTypeButton name="checkout_button" label="Pay" x="20" y="700" width="350" height="50"/>`), 'checkout_button', true],
    ['only the top of a tall one in view', 'ios', tall, 'product_screen', true],
    ['all of it below the screen', 'ios', iosPage(other('name="product_screen"', 900, 2200, words('Red shoes'))), 'product_screen', false],
    ['content of Android is not that of the app', 'android', decor(bar('com.shop:id/progress')), 'content', false],
    ['nor with the package of the app', 'android', decor(), 'com.shop:id/content', false],
    ['an id of Android, whole', 'android', decor(), 'android:id/content', true],
    ['a longer id without a line', 'android', decor(node('FrameLayout', '[0,80][1080,2340]', { 'resource-id': 'com.shop:id/progress_container' })), 'com.shop:id/progress', false],
    ['a longer id of a listed one', 'android', page(button('Wait', 100, { 'resource-id': 'com.shop:id/progress_container' })), 'progress', false],
    ['a real id, whole', 'android', decor(bar('com.shop:id/progress')), 'com.shop:id/progress', true],
    ['a real id, short', 'android', decor(bar('com.shop:id/progress')), 'progress', true],
    ['only the top of a tall one, Android', 'android', page(bar('com.shop:id/feed', '[0,90][1080,6000]')), 'feed', true],
    ['a text of a row', 'android', row('[20,2000][500,2060]'), 'sold', true],
    ['an empty text of a row', 'android', row('[20,2000][20,2000]'), 'sold', false],
    ['a text of a row below the screen', 'android', row('[20,2500][500,2560]'), 'sold', false],
    ['a text of a button below the screen', 'ios', iosPage('<XCUIElementTypeButton name="Milk, Sum" label="Milk, Sum" x="0" y="700" width="390" height="250"><XCUIElementTypeStaticText name="total" label="Sum" x="20" y="900" width="200" height="30"/></XCUIElementTypeButton>'), 'total', false],
  ]) {
    for (const gone of [false, true]) {
      const phone = platform === 'ios' ? fakeIphone(xml) : fakePhone(xml);
      const out = await setup(t, { phone, platform }).call('wait_for', { id, gone, timeout: 0 });
      const said = gone ? (there ? /is still there/ : /is gone/) : (there ? /is there/ : /did not appear/);
      assert.match(out.text.split('\n').find((line) => line.startsWith('"')), said, `${what}, ${id}, gone ${gone}: ${out.text}`);
    }
  }
});

// What was typed, wherever an element of a list may carry it: a name, a value, an id, the row of a switch.
const SECRET = 'hunter2';
const holdsSecret = (...more) => [button(SECRET, 100), node('EditText', '[100,300][900,400]', { hint: 'Name', text: SECRET, 'resource-id': 'a:id/name' }),
  button('Send', 500, { 'resource-id': `a:id/${SECRET}` }), ...more];
const typedIn = async (t, options) => {
  const x = setup(t, options);
  x.typed.add('android', SECRET);
  x.typed.add('ios', SECRET);
  return x;
};
const clean0 = (out, what) => assert.ok(!JSON.stringify(out).includes(SECRET), `${what}: ${out.text}`);

test('S1: a wait_for that failed shows nothing that was typed: timeout, gone, and one that worked shows it', async (t) => {
  const { call } = await typedIn(t, { phone: fakePhone(page(...holdsSecret())) });
  for (const args of [{ text: 'never' }, { text: 'Send', gone: true }, { text: SECRET, gone: true }]) {
    const out = await call('wait_for', { ...args, timeout: 0 });
    assert.strictEqual(out.isError, true);
    assert.match(out.text, /Field "Name"[^\n]* = "…"/);
    clean0(out, JSON.stringify(args));
  }
  // An answer that worked stays as it is.
  assert.match((await call('wait_for', { text: 'Send', timeout: 0 })).text, /Button "hunter2"[\s\S]*= "hunter2"/);
});

test('S1: a wait_for that another app is in front of shows nothing that was typed', async (t) => {
  const tree = `<AppiumAUT><XCUIElementTypeApplication bundleId="com.ios.shop" x="0" y="0" width="390" height="844">${
    xc('Button', SECRET, 20, 100, 100, 40)}${xc('TextField', 'Name', 20, 300, 100, 40, `value="${SECRET}"`)}</XCUIElementTypeApplication></AppiumAUT>`;
  const phone = fakeIphone(tree);
  phone.hooks.unshift((c) => (c.script === 'mobile: activeAppInfo' ? ok({ bundleId: 'com.other', name: 'Other' }) : undefined));
  const { call } = await typedIn(t, { phone, platform: 'ios' });
  const out = await call('wait_for', { text: 'Name', timeout: 2 });
  assert.strictEqual(out.isError, true);
  assert.match(out.text, /do not match[\s\S]*Button "…"/);
  clean0(out, 'mismatch');
});

test('S1: a swipe that did not find shows nothing that was typed, also in what is new, changed and gone', async (t) => {
  const others = items(6).map((n, i) => button(n, 700 + i * 110));
  const list = (...first) => page(...first, ...others);
  const phone = fakePhone(list(button(`old ${SECRET}`, 100), button('turns', 300)));
  const x = await typedIn(t, { phone });
  assert.match((await x.call('screen')).text, /old hunter2/);
  tapping(phone, () => { phone.xml = list(button(`new ${SECRET}`, 500), button('turns', 300, { enabled: 'false' })); });
  const out = await x.call('swipe', { direction: 'down', until_text: 'never' });
  assert.match(out.text, /not found[\s\S]*new: Button "new …"[^\n]*\nchanged: Button "turns"[^\n]* disabled\ngone: "old …"\n6 others as before/);
  clean0(out, 'swipe');
  // What was hidden was never told: the next answer is whole, not "as before".
  tapping(phone, () => {});
  const next = await x.call('tap', { x: 5, y: 5 });
  assert.match(next.text, /\nButton "new hunter2"/);
  assert.ok(!next.text.includes('as before'), next.text);
});

test('S1: a swipe miss hides the list from the next answer only if something in it was hidden, also in the short form', async (t) => {
  const others = items(6).map((n, i) => button(n, 700 + i * 110));
  const list = (...first) => page(...first, ...others);
  for (const [name, short] of [['old pin', true], [`old ${SECRET}`, false]]) {
    const phone = fakePhone(list(button(name, 100)));
    const x = await typedIn(t, { phone });
    await x.call('screen');
    // Only the short form holds the name that is gone.
    tapping(phone, () => { phone.xml = list(button('fresh', 100)); });
    const out = await x.call('swipe', { direction: 'down', until_text: 'never' });
    assert.match(out.text, /gone: "old [^"]*"\n6 others as before/);
    clean0(out, name);
    tapping(phone, () => {});
    assert.strictEqual((await x.call('tap', { x: 5, y: 5 })).text.includes('others as before'), short, name);
  }
  // Where an element that stays was hidden in the full form, the next answer is whole.
  for (const [name, kept] of [['pin', true], [SECRET, false]]) {
    const phone = fakePhone(page(button(name, 100), ...others));
    const x = await typedIn(t, { phone });
    const out = await x.call('swipe', { direction: 'down', until_text: 'never' });
    assert.ok(!out.isError);
    assert.strictEqual((await x.call('tap', { x: 5, y: 5 })).text.includes('others as before'), kept, name);
  }
});

test('S1: a swipe that found its text answers as it is', async (t) => {
  const { call } = await typedIn(t, { phone: fakePhone(page(...holdsSecret())) });
  assert.match((await call('swipe', { direction: 'down', until_text: 'Send' })).text, /already on the screen[\s\S]*= "hunter2"/);
});

// A questionnaire of React Native: its content lies below level 50, and the chosen option is nowhere in the
// tree. The phone cuts the tree at the depth that it was told.
const nested = (levels, inner) => `${'<XCUIElementTypeOther x="0" y="0" width="390" height="844">'.repeat(levels)}${inner}${'</XCUIElementTypeOther>'.repeat(levels)}`;
const QUESTION = xc('StaticText', 'Do you have a pet?', 20, 150, 300, 30) + xc('Button', 'Yes', 20, 230, 350, 42) + xc('Button', 'No', 20, 295, 350, 42);
// The application is level 1: what is in n wrappers is at n + 2.
const quiz = (levels = 56) => iosPage(xc('StaticText', '1 of 16', 20, 60, 100, 20), nested(levels, QUESTION));
function cutAt(xml, max) {
  let depth = 0;
  return xml.replace(/<(\/?)(XCUIElementType\w+)([^<>]*?)(\/?)>/g, (all, close, tag, attrs, self) => {
    if (close) return (depth--) <= max ? all : '';
    const at = self ? depth + 1 : (depth += 1);
    return at <= max ? all : '';
  });
}
function deepIphone(xml = quiz()) {
  const phone = fakeIphone(xml);
  phone.depth = 50;
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/appium/settings') && c.body.settings.snapshotMaxDepth) phone.depth = c.body.settings.snapshotMaxDepth;
    return c.url.endsWith('/source') || c.script === 'mobile: source' ? ok(cutAt(phone.ios, phone.depth)) : undefined;
  });
  return phone;
}
const DEEP = /\nNOTE: this screen may be nested deeper than the phone tells: things may be missing from the list\. picture="small" shows them\.\n/;

test('S3: our session is told to give the tree deeper, and a screen that reaches the limit says so', async (t) => {
  const phone = deepIphone();
  const { call } = setup(t, { phone, platform: 'ios' });
  const seen = await call('screen');
  assert.strictEqual(phone.depth, 62);
  assert.match(seen.text, /Do you have a pet\?[\s\S]*Button "Yes"/);
  assert.doesNotMatch(seen.text, DEEP);
  // 59 wrappers: the content is at 61, one more reaches the limit.
  phone.ios = quiz(59);
  assert.doesNotMatch((await call('screen')).text, DEEP);
  phone.ios = quiz(60);
  assert.match((await call('screen')).text, DEEP);
  assert.match((await call('wait_for', { text: 'Yes', timeout: 0 })).text, DEEP);
  assert.match((await call('tap', { x: 5, y: 5 })).text, DEEP);
});

test('S3: a session of a client, and one of ours that could not be set, cut at 50', async (t) => {
  const theirs = deepIphone();
  const out = await setup(t, { phone: theirs, platform: 'ios', client: true }).call('screen');
  assert.ok(!theirs.calls.some((c) => c.url.endsWith('/appium/settings')));
  assert.ok(!out.text.includes('pet'), out.text);
  assert.match(out.text, DEEP);
  const held = deepIphone();
  const x = setup(t, { phone: held, platform: 'ios' });
  x.lab.held = true;
  assert.match((await x.call('screen')).text, DEEP);
});

const PICTURE = { type: 'image', data: Buffer.from('jpg').toString('base64'), mimeType: 'image/jpeg' };
const UNCHANGED = /\nlist changed: no\nwhat a list cannot show, like a chosen option, is in this picture: 400 px wide\. x,y for tap = picture pixel x 0\.975\. It was taken after the list: if it shows another screen, call screen again\.\n/;
const NO_PICTURE = /\nlist changed: no\nwhat a list cannot show, like a chosen option, a picture shows: call screen with picture="small"\.\n/;

test('S4: a list that did not change comes with a picture, one that changed does not', async (t) => {
  const phone = deepIphone();
  const { call } = setup(t, { phone, platform: 'ios' });
  const chosen = await call('tap', { text: 'No' });
  assert.ok(!chosen.isError);
  assert.match(chosen.text, UNCHANGED);
  assert.deepStrictEqual(chosen.content.slice(1), [PICTURE]);
  phone.hooks.unshift((c) => { if (c.url.endsWith('/actions')) phone.ios = iosPage(xc('StaticText', '2 of 16', 20, 60, 100, 20)); });
  const next = await call('tap', { x: 5, y: 5 });
  assert.match(next.text, /\nlist changed: yes\napp in front/);
  assert.strictEqual(next.content.length, 1);
});

test('S4: a picture that cannot be had leaves the answer as it is', async (t) => {
  for (const [what, breaks, limits] of [
    ['no copy', (x) => { x.lab.noPicture = true; }],
    ['the phone refuses', (x) => { x.lab.shooting = { then: (ok0, no) => no(new Error('EPERM /Users/secret')) }; }],
    ['it does not come', (x) => { x.lab.shooting = new Promise(() => {}); }, { call: 1400 }],
  ]) {
    const x = setup(t, { phone: deepIphone(), platform: 'ios', limits });
    breaks(x);
    const out = await x.call('tap', { x: 5, y: 5 });
    assert.ok(!out.isError, `${what}: ${out.text}`);
    assert.match(out.text, /^tapped at 5,5\n/, what);
    assert.match(out.text, NO_PICTURE, what);
    assert.strictEqual(out.content.length, 1, what);
  }
});

test('S4: a cancel while the picture is made stops it, and the action is told as done', async (t) => {
  const phone = deepIphone();
  const x = setup(t, { phone, platform: 'ios' });
  let gone = false;
  let after;
  x.lab.shooting = { then: (resolve) => { gone = true; after = phone.calls.length; resolve(); } };
  const out = await x.call('tap', { x: 5, y: 5 }, () => gone);
  assert.ok(!out.isError, out.text);
  assert.match(out.text, /^tapped at 5,5\n/);
  assert.match(out.text, NO_PICTURE);
  assert.strictEqual(phone.calls.length, after);
});

const THEIRS = /\nlist changed: no\nwhat a list cannot show, like a chosen option, a picture shows: none is shown, as the user took the control\. Look with screen\.\n/;

test('S4: once the user has taken the control no picture is taken unasked, one that is asked for is', async (t) => {
  const phone = deepIphone();
  const x = setup(t, { phone, platform: 'ios' });
  let shots = 0;
  x.lab.shooting = { then: (resolve) => { shots += 1; resolve(); } };
  phone.hooks.unshift((c) => { if (c.url.endsWith('/actions')) { x.lab.turn += 1; x.lab.held = true; } });
  const out = await x.call('tap', { x: 5, y: 5 });
  assert.ok(!out.isError, out.text);
  assert.match(out.text, THEIRS);
  assert.strictEqual(out.content.length, 1);
  assert.strictEqual(shots, 0);
  assert.strictEqual((await x.call('screen', { picture: 'small' })).content.length, 2);
});

test('S4: a picture that was on its way when the user took the control is not shown', async (t) => {
  const x = setup(t, { phone: deepIphone(), platform: 'ios' });
  x.lab.shooting = { then: (resolve) => { x.lab.turn += 1; resolve(); } };
  const out = await x.call('tap', { x: 5, y: 5 });
  assert.match(out.text, THEIRS);
  assert.strictEqual(out.content.length, 1);
  // Also where the picture itself was made before the user took it.
  const y = setup(t, { phone: deepIphone(), platform: 'ios' });
  Object.defineProperty(y.lab, 'noPicture', { get: () => { y.lab.turn += 1; return false; } });
  const late = await y.call('tap', { x: 5, y: 5 });
  assert.match(late.text, THEIRS);
  assert.strictEqual(late.content.length, 1);
});

test('S4: of two moments or of a moving window no picture and no note is made', async (t) => {
  // The app in front is another one than the list is of.
  const apart = fakeIphone(appTree('com.ios.shop', 'Pay'));
  apart.hooks.unshift((c) => (c.script === 'mobile: activeAppInfo' ? ok({ bundleId: 'com.other', name: 'Other' }) : undefined));
  const out = await setup(t, { phone: apart, platform: 'ios' }).call('press', { button: 'back' });
  assert.match(out.text, /do not match[\s\S]*\nlist changed: no\napp in front/);
  assert.strictEqual(out.content.length, 1);
  assert.ok(!out.text.includes('back did nothing'), out.text);
  const moving = fakePhone(windowAt('[0,300][1080,2000]', button('OK', 400)));
  const x = setup(t, { phone: moving });
  let at = 300;
  moving.hooks.push((c) => { if (c.url.endsWith('/source')) moving.xml = windowAt(`[0,${at += 1}][1080,2000]`, button('OK', 400)); });
  const still = await x.call('tap', { x: 5, y: 5 });
  assert.match(still.text, /has not come to rest[\s\S]*\nlist changed: no\napp in front/);
  assert.strictEqual(still.content.length, 1);
});

test('S4: no picture when nothing was pressed or what was looked for is not there', async (t) => {
  const x = setup(t, { phone: deepIphone(), platform: 'ios' });
  for (const [name, args, said] of [['press', { button: 'hide_keyboard' }, /nothing was pressed\nlist changed: no\napp in front/],
    ['swipe', { direction: 'down', until_text: 'Yes' }, /no swipe[^\n]*\nlist changed: no\napp in front/],
    ['swipe', { direction: 'down', until_text: 'never' }, /not found[^\n]*\nlist changed: no\napp in front/]]) {
    const out = await x.call(name, args);
    assert.match(out.text, said, name);
    assert.strictEqual(out.content.length, 1, name);
  }
});

const STALE = { code: 404, value: { error: 'stale element reference', message: 'gone' } };
// Fails the first "times" reads of the tree.
const failing = (phone, times, answer = STALE) => {
  let left = times;
  phone.hooks.unshift((c) => (c.url.endsWith('/source') && (left -= 1) >= 0 ? answer : undefined));
};

test('S5: a read of a screen on its way is made again, until the settle limit', async (t) => {
  for (const error of ['stale element reference', 'no such element']) {
    const phone = fakePhone();
    failing(phone, 3, { code: 404, value: { error } });
    assert.match((await setup(t, { phone }).call('screen')).text, /Button "Log in"/, error);
    assert.strictEqual(sources(phone), 4);
  }
  const phone = fakePhone();
  failing(phone, Infinity);
  const x = setup(t, { phone });
  const out = await x.call('screen');
  assert.strictEqual(out.isError, true);
  assert.match(out.text, /did not take the command: stale element reference/);
  assert.ok(x.lab.skew >= 4000 && x.lab.skew <= 4500, `${x.lab.skew}`);
  // Another error is told at once.
  const other = fakePhone();
  failing(other, 1, { code: 500, value: { error: 'unknown error' } });
  assert.strictEqual((await setup(t, { phone: other }).call('screen')).isError, true);
  assert.strictEqual(sources(other), 1);
});

test('S5: the reads that settle a screen share one limit', async (t) => {
  const phone = fakePhone();
  const x = setup(t, { phone });
  let tapped = 0;
  // After the tap one read works, long after it, and then none.
  tapping(phone, () => { tapped = 1; });
  phone.hooks.unshift((c) => {
    if (!tapped || !c.url.endsWith('/source')) return undefined;
    tapped += 1;
    if (tapped === 2) { x.lab.skew += 3500; return undefined; }
    return STALE;
  });
  await x.call('tap', { x: 5, y: 5 });
  assert.ok(x.lab.skew <= 4500, `${x.lab.skew}`);
});

test('S5: a cancel, a disconnect and the control of the user end the retries', async (t) => {
  for (const [what, end] of [['cancel', (x, state) => { state.gone = true; }], ['disconnect', (x) => { x.lives.see('android', 'OTHER'); }],
    ['control', (x) => { x.lab.turn += 1; x.lab.held = true; }]]) {
    const phone = fakePhone();
    const x = setup(t, { phone });
    const state = { gone: false };
    let asked = 0;
    phone.hooks.unshift((c) => {
      if (!c.url.endsWith('/source')) return undefined;
      if ((asked += 1) === 2) end(x, state);
      return STALE;
    });
    await x.call('screen', {}, () => state.gone);
    assert.strictEqual(asked, 2, what);
  }
});

test('S5: the question for the invisible is asked once more before the whole tree', async (t) => {
  const phone = fakeIphone(iosPage(xc('Button', 'Pay', 20, 100, 100, 40)));
  let asked = 0;
  phone.hooks.unshift((c) => (c.url.endsWith('/elements') && (asked += 1) === 1 ? ok([]) : undefined));
  const x = setup(t, { phone, platform: 'ios' });
  assert.match((await x.call('screen')).text, /Button "Pay"/);
  assert.strictEqual(phone.reads(), 'cheap unseen cheap unseen');
  assert.strictEqual(x.lab.skew, 150);
});

const YET = /\n\(no elements yet: the app may still be loading, or it draws without telling what: call screen again or ask for a picture\)\n/;
const BLANK = iosPage('<XCUIElementTypeOther x="0" y="0" width="390" height="844"/>');
// An app that shows its splash until the clock reaches "at".
const splash = (t, at) => {
  const phone = fakeIphone(BLANK);
  const x = setup(t, { phone, platform: 'ios' });
  phone.hooks.unshift(() => { if (x.lab.skew >= at) phone.ios = appTree('com.ios.shop', 'Start'); });
  return x;
};

test('S5: open and restart wait while the app shows nothing, at most 8 s', async (t) => {
  for (const action of ['open', 'restart']) {
    const out = await splash(t, 6000).call('app', { action, id: 'com.ios.shop' });
    assert.match(out.text, /Button "Start"/, action);
    assert.doesNotMatch(out.text, YET);
    const x = splash(t, Infinity);
    const never = await x.call('app', { action, id: 'com.ios.shop' });
    assert.ok(!never.isError, never.text);
    assert.match(never.text, YET);
    assert.ok(x.lab.skew >= 8000 && x.lab.skew <= 9000, `${x.lab.skew}`);
  }
  // Nothing else waits.
  for (const [name, args] of [['app', { action: 'close', id: 'com.ios.shop' }], ['tap', { x: 5, y: 5 }]]) {
    const x = splash(t, Infinity);
    assert.match((await x.call(name, args)).text, /\(no elements: ask for a picture\)/, name);
    assert.ok(x.lab.skew < 1000, `${name} ${x.lab.skew}`);
  }
});

test('S5: the waiting for an app stays within the call, and ends with a cancel or the control of the user', async (t) => {
  const short = fakeIphone(BLANK);
  const y = setup(t, { phone: short, platform: 'ios', limits: { call: 5000 } });
  assert.match((await y.call('app', { action: 'open', id: 'com.ios.shop' })).text, YET);
  assert.ok(y.lab.skew <= 2500, `${y.lab.skew}`);
  for (const [what, end] of [['cancel', (x, state) => { state.gone = true; }], ['control', (x) => { x.lab.turn += 1; }]]) {
    const phone = fakeIphone(BLANK);
    const x = setup(t, { phone, platform: 'ios' });
    const state = { gone: false };
    let after = null;
    phone.hooks.unshift((c) => {
      if (after !== null) after.push(c.script || c.url);
      else if (x.lab.skew >= 2000) {
        end(x, state);
        after = [];
      }
      return undefined;
    });
    await x.call('app', { action: 'open', id: 'com.ios.shop' }, () => state.gone);
    assert.ok(x.lab.skew < 2500, `${what} ${x.lab.skew}`);
    if (what === 'cancel') assert.deepStrictEqual(after, []);
  }
});

test('S5: back that changed nothing on an iPhone says why, and only that', async (t) => {
  const said = /back did nothing that the list shows: an iPhone has no back button, and this screen may not take the swipe from the edge\. Tap its arrow, its X, or a free place beside a sheet\./;
  const phone = deepIphone();
  const x = setup(t, { phone, platform: 'ios' });
  assert.match((await x.call('press', { button: 'back' })).text, said);
  assert.doesNotMatch((await x.call('press', { button: 'enter' })).text, said);
  phone.hooks.unshift((c) => { if (c.url.endsWith('/actions')) phone.ios = appTree('com.ios.shop', 'Back there'); });
  assert.doesNotMatch((await x.call('press', { button: 'back' })).text, said);
  assert.doesNotMatch((await setup(t, { phone: fakePhone() }).call('press', { button: 'back' })).text, said);
});

test('S3: the note is for a tree that ends at the limit, not for one that goes beyond what was counted on', async (t) => {
  // A client may have told its session to give more than 50.
  const phone = fakeIphone(quiz(56));
  const { call } = setup(t, { phone, platform: 'ios', client: true });
  assert.doesNotMatch((await call('screen')).text, DEEP);
  phone.ios = quiz(47);
  assert.doesNotMatch((await call('screen')).text, DEEP);
  phone.ios = quiz(48);
  assert.match((await call('screen')).text, DEEP);
});

test('S5: after a slow failure of the question for the invisible the whole tree is read at once', async (t) => {
  for (const [took, reads] of [[900, 'cheap unseen cheap unseen'], [1000, 'cheap unseen source']]) {
    const phone = fakeIphone(iosPage(xc('Button', 'Pay', 20, 100, 100, 40)));
    const x = setup(t, { phone, platform: 'ios' });
    let asked = 0;
    phone.hooks.unshift((c) => {
      if (!c.url.endsWith('/elements') || (asked += 1) > 1) return undefined;
      x.lab.skew += took;
      return ok([]);
    });
    await x.call('screen');
    assert.strictEqual(phone.reads(), reads, `${took}`);
  }
});

test('S5: a read that fails while an app is waited for does not take the answer away', async (t) => {
  for (const [upTo, said] of [[Infinity, YET], [6000, /Button "Start"/]]) {
    const x = splash(t, 6000);
    // Every read fails from 2 s on, for good or until the app is there.
    x.phone.hooks.unshift((c) => (x.lab.skew >= 2000 && x.lab.skew < upTo && /source/.test(c.script || c.url)
      ? { code: 500, value: { error: 'unknown error' } } : undefined));
    const out = await x.call('app', { action: 'open', id: 'com.ios.shop' });
    assert.ok(!out.isError, out.text);
    assert.match(out.text, said);
  }
});

test('S5: a swipe that fails after it has swiped says how far it got', async (t) => {
  const run = async (breaks, at = 2) => {
    const phone = fakePhone(page(node('ScrollView', '[0,0][1080,2340]', { scrollable: 'true' }, button('row 0', 100))));
    const x = setup(t, { phone });
    const state = { gone: false };
    let swipes = 0;
    let broken = false;
    let n = 0;
    phone.hooks.unshift((c) => {
      if (c.url.endsWith('/actions')) {
        swipes += 1;
        phone.xml = page(node('ScrollView', '[0,0][1080,2340]', { scrollable: 'true' }, button(`row ${n += 1}`, 100)));
      }
      if (swipes < at || !c.url.endsWith('/source') || broken) return undefined;
      broken = true;
      return breaks(x, state);
    });
    return x.call('swipe', { direction: 'down', until_text: 'never' }, () => state.gone);
  };
  const failed = await run(() => ({ code: 500, value: { error: 'unknown error', message: 'it broke' } }));
  assert.strictEqual(failed.isError, true);
  assert.strictEqual(failed.text, 'swiped 2 times down, then: the phone did not take the command: unknown error: it broke');
  for (const [what, end, said] of [['cancel', (x, state) => { state.gone = true; }, /the client gave the call up/],
    ['disconnect', (x) => { x.lives.see('android', 'OTHER'); }, /disconnected or reconnected/],
    ['time', (x) => { x.lab.skew += 60000; }, /ran out of time/]]) {
    const out = await run((x, state) => { end(x, state); return undefined; });
    assert.match(out.text, /^swiped 2 times down, then: /, what);
    assert.match(out.text, said, what);
  }
  // Nothing was swiped yet: the error is told as it is.
  const refused = fakePhone(page(button('row 0', 100)));
  refused.hooks.unshift((c) => (c.url.endsWith('/actions') ? { code: 500, value: { error: 'unknown error' } } : undefined));
  assert.strictEqual((await setup(t, { phone: refused }).call('swipe', { direction: 'down', until_text: 'never' })).text, 'the phone did not take the command: unknown error');
  const taken = await run((x) => { x.lab.turn += 1; x.lab.held = true; return undefined; }, 1);
  assert.match(taken.text, /^swiped 1 times down, then: The user (has|had)/);
});

test('S5: a swipe that finds no room after it has swiped does not say that nothing was done', async (t) => {
  const phone = fakePhone(page(node('ScrollView', '[0,0][1080,2340]', { scrollable: 'true' }, button('row 0', 100))));
  const x = setup(t, { phone });
  // After the swipe a keyboard leaves no room.
  const board = BOARD.replace('[0,1332]', '[0,480]');
  phone.hooks.unshift((c) => {
    if (!c.url.endsWith('/actions')) return;
    phone.xml = page(button('row 1', 100));
    phone.keyboard = true;
    phone.windows = page(button('row 1', 100), board);
  });
  const out = await x.call('swipe', { direction: 'down', until_text: 'never' });
  assert.match(out.text, /^swiped 1 times down, then: there is no room to swipe down: [^.]*\.$/);
});

test('S5: what fails after the tap or the clear of type says that it was done', async (t) => {
  // The field takes the tap and not the focus.
  const phone = fakePhone(page(node('EditText', '[100,400][900,500]', { hint: 'Name' })));
  const x = setup(t, { phone });
  const tapped = await x.call('type', { text: 'ab', into: 'Name' });
  assert.match(tapped.text, /^the field was tapped, then: the field did not take the focus/);
  assert.strictEqual(phone.actions().length, 1);
  // A read fails after the tap.
  const failing = focusedField();
  let done = false;
  failing.hooks.unshift((c) => {
    if (c.url.endsWith('/actions')) done = true;
    return done && c.url.endsWith('/source') ? { code: 500, value: { error: 'unknown error' } } : undefined;
  });
  assert.match((await setup(t, { phone: failing }).call('type', { text: 'ab', into: 'Name' })).text, /^the field was tapped, then: the phone did not take the command/);
  // Nothing was sent before it: nothing is told of it.
  const blank = await setup(t, { phone: fakePhone() }).call('type', { text: 'ab' });
  assert.match(blank.text, /^no field has the focus and no keyboard/);
  // Ended after the clear.
  const full = fakePhone(page(node('EditText', '[100,400][900,500]', { hint: 'Name', focused: 'true', text: 'old' })));
  const y = setup(t, { phone: full });
  const state = { gone: false };
  full.hooks.unshift((c) => { if (c.url.endsWith('/clear')) state.gone = true; });
  assert.match((await y.call('type', { text: 'ab', clear: true }, () => state.gone)).text, /^the field was emptied, but then the client gave the call up/);
});

test('S5: what fails while type presses its keys says what was done before them', async (t) => {
  const filled = () => fakePhone(page(node('EditText', '[100,400][900,500]', { hint: 'Name', focused: 'true', text: 'old' })));
  const isKey = (c) => /pressKey|setClipboard/.test(c.script || '');
  for (const [args, done, keep] of [[{ clear: true }, /^the field was emptied, but then /, filled], [{ into: 'Name' }, /^the field was tapped, then: /, focusedField]]) {
    for (const [what, answer, said] of [['refused', { code: 500, value: { error: 'unknown error' } }, /the phone did not take it \(unknown error\)/],
      ['not answered', null, /it may have been done/]]) {
      const phone = keep();
      phone.hooks.unshift((c) => (isKey(c) ? answer : undefined));
      const out = await setup(t, { phone }).call('type', { text: 'ab', ...args });
      assert.match(out.text, done, what);
      assert.match(out.text, said, what);
      assert.match(out.text, /Typed and confirmed: 0 of 2 characters/, what);
    }
  }
  // The user takes the control after the clear, before the first key.
  const phone = filled();
  const x = setup(t, { phone });
  let cleared = false;
  let reads = 0;
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/clear')) cleared = true;
    // The read that confirms the field again.
    if (cleared && c.url.endsWith('/source') && (reads += 1) === 1) x.lab.held = true;
  });
  const out = await x.call('type', { text: 'ab', clear: true });
  assert.match(out.text, /^the field was emptied, but then The user has the phone[\s\S]*Typed and confirmed: 0 of 2/);
  assert.ok(!phone.calls.some(isKey));
  // Not a failure of the phone: no line says so.
  assert.ok(!told(x.feed).some(([kind]) => kind === 'failed'), JSON.stringify(told(x.feed)));
});

test('S5: control taken after the tap of type makes no line of a failure', async (t) => {
  const phone = focusedField();
  const x = setup(t, { phone });
  phone.hooks.unshift((c) => { if (c.url.endsWith('/actions')) x.lab.held = true; });
  const out = await x.call('type', { text: 'ab', into: 'Name', clear: true });
  assert.match(out.text, /^the field was tapped, then: The user has the phone/);
  assert.ok(!told(x.feed).some(([kind]) => kind === 'failed'), JSON.stringify(told(x.feed)));
});

// The home screen until the clock reaches "at", then the app with its empty splash.
const launching = (t, at) => {
  const phone = fakeIphone(BLANK);
  const x = setup(t, { phone, platform: 'ios' });
  phone.hooks.unshift((c) => (c.script === 'mobile: activeAppInfo' && x.lab.skew < at ? ok({ bundleId: 'com.apple.springboard', name: '' }) : undefined));
  return x;
};

test('S5: an app that stays empty is told with what is in front at the end of the waiting', async (t) => {
  const late = await launching(t, 5000).call('app', { action: 'open', id: 'com.ios.shop' });
  assert.match(late.text, YET);
  assert.match(late.text, /app in front: Shop \(com\.ios\.shop\)/);
  assert.doesNotMatch(late.text, /WARNING/);
  // One that never came is still warned about.
  assert.match((await launching(t, Infinity).call('app', { action: 'open', id: 'com.ios.shop' })).text, /WARNING: in front is the home screen/);
  // A splash that was good from the start costs nothing more.
  const x = splash(t, Infinity);
  await x.call('app', { action: 'open', id: 'com.ios.shop' });
  assert.strictEqual(fronts(x.phone), 1);
  // No new look once the user has the control, or without the time for it.
  const held = launching(t, Infinity);
  held.phone.hooks.unshift(() => { if (held.lab.skew >= 6000) held.lab.turn = 1; });
  await held.call('app', { action: 'open', id: 'com.ios.shop' });
  const asked = fronts(held.phone);
  const short = fakeIphone(BLANK);
  short.hooks.unshift((c) => (c.script === 'mobile: activeAppInfo' ? ok({ bundleId: 'com.apple.springboard', name: '' }) : undefined));
  const y = setup(t, { phone: short, platform: 'ios', limits: { call: 9000 } });
  await y.call('app', { action: 'open', id: 'com.ios.shop' });
  assert.strictEqual(asked, fronts(short), `${asked} ${fronts(short)}`);
});

test('S5: the waiting for an app ends at once when its session has ended', async (t) => {
  for (const make of [splash, launching]) {
    const x = make(t, Infinity);
    let after = 0;
    x.phone.hooks.unshift((c) => {
      if (x.lab.skew < 4500 || !/source/.test(c.script || c.url)) return undefined;
      after += 1;
      return { code: 404, value: { error: 'invalid session id' } };
    });
    const out = await x.call('app', { action: 'open', id: 'com.ios.shop' });
    assert.ok(!out.isError, out.text);
    assert.match(out.text, YET);
    // One read: the cheap tree, once more, and the whole one.
    assert.ok(after <= 3 && x.lab.skew < 5000, `${after} ${x.lab.skew}`);
  }
});

test('S4: no picture under a system window of Android', async (t) => {
  const phone = fakePhone(SHADE('Wi-Fi'));
  const out = await setup(t, { phone }).call('tap', { x: 5, y: 5 });
  assert.match(out.text, /a system window[\s\S]*list changed: no|list changed: no[\s\S]*a system window/);
  assert.strictEqual(out.content.length, 1, out.text);
});

test('S5: no second question for the invisible once the user has taken the control', async (t) => {
  const phone = fakeIphone(iosPage(xc('Button', 'Pay', 20, 100, 100, 40)));
  const x = setup(t, { phone, platform: 'ios' });
  let asked = 0;
  phone.hooks.unshift((c) => {
    if (!c.url.endsWith('/elements') || (asked += 1) > 1) return undefined;
    x.lab.turn += 1;
    return ok([]);
  });
  await x.call('screen');
  assert.strictEqual(phone.reads(), 'cheap unseen source');
});

// ---------- several things in one call ----------

const fingers = (phone) => phone.actions().map((c) => c.body.actions[0].actions.map((a) => (a.type === 'pointerMove' ? `${a.x},${a.y}/${a.duration}` : a.type === 'pause' ? `p${a.duration}` : a.type.slice(7))).join(' '));

test('tap with wait: taps what comes, once it stands still, and only by its whole name', async (t) => {
  const phone = fakePhone(page(button('Cart', 900)));
  const { call } = setup(t, { phone });
  // It slides in: 100 lower than its place, then on its way, then there.
  const places = [null, null, 500, 400, 300, 300, 300];
  let reads = 0;
  phone.hooks.push((c) => {
    if (!c.url.endsWith('/source') || phone.actions().length) return undefined;
    const y = places[Math.min(reads, places.length - 1)];
    reads += 1;
    phone.xml = page(button('Cart', 900), ...(y === null ? [] : [button('New message', y)]));
    return undefined;
  });
  const out = await call('tap', { text: 'New message', wait: 10 });
  assert.ok(!out.isError, out.text);
  assert.match(out.text, /^tapped at 300,350 after \d+\.\d s: Button "New message"/m);
  assert.deepStrictEqual(fingers(phone), ['300,350/0 Down p60 Up']);

  // A part of a name is not tapped, however long it is there.
  const other = setup(t, { phone: fakePhone(page(button('New message from Ann', 300))) });
  const at = other.lab.skew;
  const part = await other.call('tap', { text: 'New message', wait: 3 });
  assert.strictEqual(part.isError, true);
  assert.match(part.text, /^waited [23]\.\d s: no element has exactly the text "New message"\. Nothing was done/);
  assert.ok(other.lab.skew - at > 2800 && other.lab.skew - at < 4000);
  assert.strictEqual(other.phone.actions().length, 0);
  assert.strictEqual(told(other.feed).filter(([kind]) => kind === 'notFound').length, 1);
});

test('tap with wait: what is covered or there twice is waited out', async (t) => {
  const phone = fakePhone(page(button('Pay', 300), button('Pay', 600)));
  const x = setup(t, { phone });
  phone.hooks.push((c) => { if (c.url.endsWith('/source') && x.lab.skew > 2000) phone.xml = page(button('Pay', 300)); });
  const out = await x.call('tap', { text: 'Pay', wait: 10 });
  assert.ok(x.lab.skew > 2000);
  assert.ok(!out.isError, out.text);
  assert.deepStrictEqual(fingers(phone), ['300,350/0 Down p60 Up']);
});

test('tap with wait: the user takes the control, and nothing is tapped', async (t) => {
  const phone = fakePhone(page(button('Cart', 900)));
  const x = setup(t, { phone });
  phone.hooks.push((c) => {
    if (!c.url.endsWith('/source') || x.lab.skew < 1000) return;
    x.lab.held = true;
  });
  assert.match((await x.call('tap', { text: 'Pay', wait: 10 })).text, /user has the phone/);
  assert.ok(x.lab.skew < 2000, 'it is not waited on');
  assert.strictEqual(phone.actions().length, 0);
});

test('tap: double is one gesture of two taps, and what does not go together is refused', async (t) => {
  const { phone, call } = setup(t);
  assert.match((await call('tap', { text: 'Log in', double: true })).text, /double tap at 300,150: Button "Log in"/);
  assert.match((await call('tap', { x: 7, y: 8, double: true })).text, /double tap at 7,8/);
  const twice = (at) => `${at}/0 Down p60 Up p80 Down p60 Up`;
  assert.deepStrictEqual(fingers(phone), [twice('300,150'), twice('7,8')]);
  for (const args of [{ text: 'Log in', double: true, hold: true }, { x: 1, y: 1, wait: 3 }]) assert.strictEqual((await call('tap', args)).isError, true);
  assert.strictEqual(phone.actions().length, 2);
});

test('drag goes from point to point, inside the screen only', async (t) => {
  const { phone, call, feed } = setup(t);
  assert.match((await call('drag', { x: 540, y: 0, x2: 540, y2: 1500 })).text, /dragged from 540,0 to 540,1500[\s\S]*list changed/);
  assert.match((await call('drag', { x: 100, y: 500, x2: 900, y2: 520, hold: true })).text, /dragged after a long press/);
  assert.deepStrictEqual(fingers(phone), ['540,0/0 Down 540,1500/250 Up', '100,500/0 Down p800 900,520/800 p300 Up']);
  assert.deepStrictEqual(told(feed), [['swiped', { dir: 'down' }], ['swiped', { dir: 'right' }]]);
  assert.match((await call('drag', { x: 5, y: 5, x2: 1080, y2: 5 })).text, /1080,5 is outside the screen 1080x2340\. Nothing was done/);
  assert.match((await call('drag', { x: 5, y: 5, x2: 9, y2: 5 })).text, /nearly the same/);
  assert.strictEqual(phone.actions().length, 2);
});

test('wait_for with a picture: taken when it is seen, and only shown when that was confirmed', async (t) => {
  const phone = fakePhone(page(button('Cart', 900)));
  const x = setup(t, { phone });
  let shots = 0;
  Object.defineProperty(x.lab, 'shooting', { get() { shots += 1; phone.xml = page(button('Cart', 900)); return undefined; } });
  phone.hooks.push((c) => { if (c.url.endsWith('/source') && x.lab.skew > 1000 && !shots) phone.xml = page(button('Saved', 300)); });
  // It is gone right after the picture: the answer has it all the same.
  const out = await x.call('wait_for', { text: 'Saved', picture: 'small' });
  assert.ok(!out.isError, out.text);
  assert.match(out.text, /matched: Button "Saved"[\s\S]*It was taken right after a read of the screen with "Saved"/);
  assert.deepStrictEqual([shots, out.content.length, out.content[1].type], [1, 2, 'image']);

  const none = await x.call('wait_for', { text: 'Saved', picture: 'small', timeout: 1 });
  assert.deepStrictEqual([none.isError, none.content.length, shots], [true, 1, 1]);
  assert.match(none.text, /no picture: nothing was confirmed/);
  x.lab.noPicture = true;
  const without = await x.call('wait_for', { text: 'Cart', picture: 'large' });
  assert.ok(!without.isError);
  assert.match(without.text, /no picture: none could be had in time/);
});

test('save shows the saved screenshot when it is asked to', async (t) => {
  const { call, lab } = setup(t);
  const out = await call('save', { screenshot: true, picture: 'small', title: 'Cart' });
  assert.deepStrictEqual([out.isError, out.content[1].type], [false, 'image']);
  assert.strictEqual((await call('save', { screenshot: true })).content.length, 1);
  assert.strictEqual((await call('save', { note: 'x', picture: 'small' })).isError, true);
  for (const how of [true, 'throws']) {
    lab.noPicture = how;
    const without = await call('save', { screenshot: true, picture: 'small' });
    assert.match(without.text, /shot\.png\nno picture here/);
    assert.deepStrictEqual([without.isError, without.content.length], [false, 1]);
  }
});

test('tap with wait: what never stands still is not tapped, what came at the last moment is', async (t) => {
  const phone = fakePhone();
  const { call } = setup(t, { phone });
  let y = 300;
  phone.hooks.push((c) => { if (c.url.endsWith('/source')) phone.xml = page(button('Banner', y += 20)); });
  const out = await call('tap', { text: 'Banner', wait: 2 });
  assert.strictEqual(out.isError, true);
  assert.match(out.text, /^waited \d\.\d s: "Banner" is there, but no two reads in a row showed it at one place\. Nothing was done/);
  assert.strictEqual(phone.actions().length, 0);
  const now = setup(t);
  assert.match((await now.call('tap', { text: 'Log in', wait: 0 })).text, /tapped at 300,150/);
});

test('tap with wait on an iPhone: an invisible twin does not hold it up, and the place of the last read counts', async (t) => {
  const close = (y) => xc('Button', 'Close', 20, y, 100, 40);
  const twin = fakeIphone(iosPage(close(100), close(500)), [['Button', 'Close', 20, 500, 100, 40]]);
  const x = setup(t, { phone: twin, platform: 'ios' });
  assert.match((await x.call('tap', { text: 'Close', wait: 20 })).text, /tapped at 70,120/);
  assert.ok(x.lab.skew < 5000, `${x.lab.skew}`);

  // The read fails once: the tree is read anew, and there it is at another place.
  const phone = fakeIphone(iosPage(close(100)));
  const other = setup(t, { phone, platform: 'ios' });
  let failed = false;
  phone.hooks.unshift((c) => {
    if (failed || !isTree(c)) return undefined;
    failed = true;
    phone.ios = iosPage(close(400));
    return { code: 404, value: { error: 'stale element reference', message: 'gone' } };
  });
  assert.match((await other.call('tap', { text: 'Close', wait: 20 })).text, /tapped at 70,420/);
});

test('tap with wait: a slow phone gets the time for the screen after the tap', async (t) => {
  const phone = fakePhone(page(button('Cart', 900)));
  const x = setup(t, { phone });
  const started = x.lab.skew;
  phone.hooks.push((c) => {
    if (!c.url.endsWith('/source')) return;
    x.lab.skew += 5000;
    if (x.lab.skew - started > 14000) phone.xml = page(button('Pay', 300));
  });
  const out = await x.call('tap', { text: 'Pay', wait: 30 });
  assert.ok(!out.isError, out.text);
  assert.match(out.text, /tapped at 300,350[\s\S]*list changed/);
  // Of 48 s the reads after a tap would take 25: it does not wait up to there.
  const from = x.lab.skew;
  assert.match((await x.call('tap', { text: 'Nowhere', wait: 30 })).text, /Nothing was done/);
  assert.ok(x.lab.skew - from < 29500, `${x.lab.skew - from}`);
});

test('wait_for: a picture that hangs or is of a read that was not confirmed costs nothing of the answer', async (t) => {
  const phone = fakePhone(page(button('Saved', 300)));
  const x = setup(t, { phone });
  x.lab.shooting = new Promise(() => {});
  const real = Date.now();
  const out = await x.call('wait_for', { text: 'Saved', picture: 'small' });
  assert.ok(!out.isError, out.text);
  assert.match(out.text, /matched: Button "Saved"[\s\S]*no picture/);
  assert.ok(Date.now() - real < 4500);
  assert.strictEqual(x.lab.asked, 1);

  // Seen in the tree of an app that is not in front: no picture of it is shown.
  const behind = fakePhone(page(button('Saved', 300)));
  behind.stale = true;
  behind.front = 'com.other';
  const y = setup(t, { phone: behind });
  const none = await y.call('wait_for', { text: 'Saved', picture: 'small', timeout: 1 });
  assert.deepStrictEqual([none.isError, none.content.length], [true, 1]);
  assert.match(none.text, /not confirmed[\s\S]*no picture/);
  // One that failed is not tried again in every round.
  y.lab.asked = 0;
  y.lab.noPicture = true;
  await y.call('wait_for', { text: 'Saved', picture: 'small', timeout: 3 });
  assert.strictEqual(y.lab.asked, 1);
});

test('tap and drag take a point up to the very edge', async (t) => {
  const { phone, call } = setup(t);
  await call('tap', { x: 1079.6, y: 2339.9 });
  await call('drag', { x: 0, y: 2339.9, x2: 1079.6, y2: 100 });
  assert.deepStrictEqual(fingers(phone), ['1079,2339/0 Down p60 Up', '0,2339/0 Down 1079,100/250 Up']);
  assert.strictEqual((await call('tap', { x: 1080, y: 5 })).isError, true);
});

test('the home screen of an iPhone: an icon is one line, what is written on it stays', async (t) => {
  const inside = (id, text) => `<XCUIElementTypeOther name="${id}" ${text ? `label="${text}"` : ''} x="23" y="134" width="74" height="20"/>`;
  const icon = `<XCUIElementTypeIcon name="Mail" label="Mail" x="21" y="65" width="78" height="91">${inside('label-view')}${xc('StaticText', '3 new', 70, 60, 20, 20)}</XCUIElementTypeIcon>`;
  const wide = `<XCUIElementTypeIcon name="Media" label="Media" x="20" y="400" width="340" height="160">${xc('Other', null, 30, 410, 60, 60, 'name="prev-zone"')}</XCUIElementTypeIcon>`;
  const phone = fakeIphone(iosPage(icon, inside('banner'), wide));
  const { call } = setup(t, { phone, platform: 'ios' });
  const { text } = await call('screen');
  assert.match(text, /Icon "Mail" @60,111/);
  assert.match(text, /"3 new"/);
  assert.match(text, /id=banner/, 'one that is in no icon stays');
  assert.match(text, /id=prev-zone/, 'a widget holds things of its own');
  assert.ok(!text.includes('label-view'), text);
  assert.ok(!(await call('wait_for', { id: 'label-view', timeout: 0 })).isError);
  assert.match((await call('tap', { text: 'Mail' })).text, /tapped at/);
});

test('tap with wait on an iPhone: what stood still has to be what can be tapped', async (t) => {
  // An invisible "Close" stands still, the visible "close" slides.
  let y = 100;
  const both = () => iosPage(xc('Button', 'Close', 20, 600, 100, 40), xc('Button', 'close', 20, y, 100, 40));
  const phone = fakeIphone(both(), [['Button', 'Close', 20, 600, 100, 40]]);
  const x = setup(t, { phone, platform: 'ios' });
  phone.hooks.unshift((c) => {
    if (isTree(c) && !phone.actions().length) { y = Math.min(400, y + 30); phone.ios = both(); }
    return undefined;
  });
  assert.match((await x.call('tap', { text: 'Close', wait: 20 })).text, /tapped at 70,420/);
});

test('tap with wait on an iPhone: what only the full read shows is tapped, whatever moves unseen', async (t) => {
  // An invisible button in a cell: without it the cell is a row that is called by its texts.
  const cell = `<XCUIElementTypeCell x="0" y="100" width="390" height="80">${xc('StaticText', 'Ann', 20, 110, 100, 20)}${xc('StaticText', 'Hello', 20, 140, 100, 20)}${xc('Button', 'Delete', 300, 100, 80, 80)}</XCUIElementTypeCell>`;
  const row = setup(t, { phone: fakeIphone(iosPage(cell), [['Button', 'Delete', 300, 100, 80, 80]]), platform: 'ios' });
  const out = await row.call('tap', { text: 'Ann, Hello', wait: 5 });
  assert.match(out.text, /tapped at .* after \d\.\d s: Row "Ann, Hello"/);

  let y = 300;
  const page2 = () => iosPage(xc('Button', 'Close', 20, 100, 100, 40), xc('Button', 'Close', 20, y, 100, 40));
  const phone = fakeIphone(page2());
  const x = setup(t, { phone, platform: 'ios' });
  phone.hooks.unshift((c) => {
    if (isTree(c)) { y += 7; phone.ios = page2(); phone.unseen = [['Button', 'Close', 20, y, 100, 40]]; }
    return undefined;
  });
  assert.match((await x.call('tap', { text: 'Close', wait: 5 })).text, /tapped at 70,120/);
});

test('wait_for with a picture on an iPhone: not of the moment before the thing could be seen', async (t) => {
  const phone = fakeIphone(iosPage(xc('Button', 'Saved', 20, 100, 100, 40)), [['Button', 'Saved', 20, 100, 100, 40]]);
  const x = setup(t, { phone, platform: 'ios' });
  let shown = false;
  const at = [];
  Object.defineProperty(x.lab, 'shooting', { get() { at.push(shown); return undefined; } });
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/elements') && x.lab.skew > 1500) { shown = true; phone.unseen = []; }
    return undefined;
  });
  const out = await x.call('wait_for', { text: 'Saved', picture: 'small' });
  assert.deepStrictEqual([out.isError, out.content.length], [false, 2]);
  assert.strictEqual(at.at(-1), true);
});

test('type tells when the field does not hold what was typed, and only then', async (t) => {
  const field = (value, raw = 'TextField', name = 'Search') => xc(raw, name, 20, 60, 300, 36, value ? `value="${value}"` : '');
  const run = async (text, held, { raw, was = '', clear = false, enter = false } = {}) => {
    const phone = fakeIphone(iosPage(field(was, raw)));
    phone.hooks.unshift((c) => {
      if (c.url.endsWith('/element/e1/rect')) return ok({ x: 20, y: 60, width: 300, height: 36 });
      if (c.url.endsWith('/clear')) phone.ios = iosPage(field('', raw));
      if (c.url.endsWith('/keys')) phone.ios = iosPage(field(held, raw));
      return undefined;
    });
    const [{ segment: first }] = new Intl.Segmenter('en').segment(text);
    const out = await setup(t, { phone, platform: 'ios' }).call('type', { text, into: 'Search', clear, enter });
    assert.ok(!out.isError, out.text);
    assert.deepStrictEqual(phone.calls.filter((c) => c.url.endsWith('/keys')).map((c) => c.body.value.join('')), [first, text.slice(first.length), ...(enter ? ['\n'] : [])].filter(Boolean));
    const told = /does not hold what was typed/.test(out.text);
    // What the app has already taken, like a PIN, is not to be typed again.
    if (told) assert.match(out.text, /Look at the screen first\. Type again, with clear, only if they were not taken\./);
    return told;
  };
  assert.strictEqual(await run('seeding', 'sg'), true);
  assert.strictEqual(await run('seeding', ''), true);
  assert.strictEqual(await run('seeding', 'Seeding'), false);
  assert.strictEqual(await run('5000', '$5,000'), false);
  assert.strictEqual(await run('new', 'old new', { was: 'old' }), false);
  assert.strictEqual(await run('new', 'nw', { was: 'old', clear: true }), true);
  assert.strictEqual(await run('secret1', '•••••••', { raw: 'SecureTextField' }), false);
  assert.strictEqual(await run('secret1', '•••', { raw: 'SecureTextField' }), true);
  assert.strictEqual(await run('cafe\u0301', 'caf\u00e9'), false);
  // A family is one character for a person, and one dot.
  assert.strictEqual(await run('👨‍👩‍👧ab', '•••', { raw: 'SecureTextField' }), false);
  assert.strictEqual(await run('👨‍👩‍👧ab', '••', { raw: 'SecureTextField' }), true);
  // Sent, and the field is empty again: "type again" would send it twice.
  assert.strictEqual(await run('hello', '', { enter: true }), false);
  assert.strictEqual(await run('hello\n', ''), false);
  assert.strictEqual(await run('abcd\b', 'abc'), false);
  // An iPhone gives the hint of an empty field as its value: the same text proves nothing.
  const hinted = (value) => iosPage(xc('TextField', 'Amount', 20, 60, 300, 36, `placeholderValue="0" value="${value}"`));
  const phone = fakeIphone(hinted('0'));
  phone.hooks.unshift((c) => (c.url.endsWith('/element/e1/rect') ? ok({ x: 20, y: 60, width: 300, height: 36 }) : undefined));
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: '0', into: 'Amount' });
  assert.ok(!out.isError && !/does not hold/.test(out.text), out.text);
});

test('an iPhone that takes only the first part of a text: the answer says how much was typed', async (t) => {
  const phone = fakeIphone(iosPage(SEARCH(300)));
  let keys = 0;
  phone.hooks.unshift((c) => (c.url.endsWith('/keys') && (keys += 1) === 2 ? { code: 500, value: { error: 'unknown error' } } : undefined), rect(300));
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { text: 'seeding', into: 'Search' });
  assert.match(out.text, /Typed and confirmed: 1 of 7 characters/);
});

test('an iPhone that opens: a thing without a name is no sign that the app is there', async (t) => {
  const phone = fakeIphone(BLANK.replace('</XCUIElementTypeApplication>', '<XCUIElementTypeOther accessible="true" x="145" y="372" width="100" height="100"/></XCUIElementTypeApplication>'));
  assert.match(phone.ios, /accessible="true"/);
  const x = setup(t, { phone, platform: 'ios' });
  phone.hooks.unshift(() => { if (x.lab.skew >= 3000) phone.ios = appTree('com.ios.shop', 'Start'); });
  assert.match((await x.call('app', { action: 'open', id: 'com.ios.shop' })).text, /Button "Start"/);
});

test('an action on an iPhone never relies on what was visible before, though the tree is the very same', async (t) => {
  const field = xc('TextField', 'Mail', 20, 300, 300, 40);
  const phone = fakeIphone(iosPage(xc('Button', 'Pay', 20, 100, 100, 40), xc('Button', 'Pay', 20, 200, 100, 40), field));
  const x = setup(t, { phone, platform: 'ios' });
  const [first, second, mail] = [['Button', 'Pay', 20, 100, 100, 40], ['Button', 'Pay', 20, 200, 100, 40], ['TextField', 'Mail', 20, 300, 300, 40]];
  // What the call did to the phone: where it touched.
  const touched = async (name, args) => {
    phone.calls.length = 0;
    const out = await x.call(name, args);
    const at = phone.calls.filter((c) => c.url.endsWith('/actions')).map((c) => c.body.actions[0].actions.find((s) => s.type === 'pointerMove').y);
    return { error: !!out.isError, at, text: out.text };
  };
  const tap = async (...hidden) => {
    phone.unseen = hidden;
    const { error, at } = await touched('tap', { text: 'Pay' });
    return [error, at];
  };
  assert.deepStrictEqual(await tap(second), [false, [120]]);
  assert.deepStrictEqual(await tap(first, second), [true, []], 'it is not visible any more');
  assert.deepStrictEqual(await tap(second), [false, [120]]);
  assert.deepStrictEqual(await tap(first), [false, [220]], 'the other one is visible now');
  assert.deepStrictEqual(await tap(), [true, []], 'both are: which one is not known');
  // The same for a field and for a text that a swipe looks for.
  await tap(second);
  phone.unseen = [mail];
  assert.deepStrictEqual((({ error, at }) => [error, at])(await touched('type', { into: 'Mail', text: 'a' })), [true, []]);
  await tap(second);
  phone.unseen = [first, second];
  assert.doesNotMatch((await touched('swipe', { direction: 'down', until_text: 'Pay' })).text, /already on the screen/);
});

test('an iPhone: what cannot be seen is not touched, however it moves or changes its text, and it holds up nothing that can be seen', async (t) => {
  const phone = fakeIphone(iosPage());
  const x = setup(t, { phone, platform: 'ios' });
  const call = async (name, args) => {
    phone.calls.length = 0;
    const out = await x.call(name, args);
    return [!!out.isError, phone.calls.filter((c) => c.url.endsWith('/actions')).map((c) => c.body.actions[0].actions.find((s) => s.type === 'pointerMove').y), out.text];
  };
  let tree;
  let hidden;
  let step;
  let y;
  let ticks = 0;
  // Each question finds it further on: the answer about the invisible is never of the place that the cheap tree tells.
  phone.hooks.unshift((c) => {
    if (!isTree(c) && !c.url.endsWith('/elements')) return undefined;
    y += step;
    ticks += 1;
    phone.ios = tree(y);
    phone.unseen = hidden(y);
    return undefined;
  });
  const run = (how, name, args) => { y = 100; step = how; return call(name, args); };
  const mail = { tree: (at) => iosPage(xc('TextField', 'Mail', 20, at, 100, 40).replace('name="Mail"', 'name="mail-1"')), hidden: (at) => [['TextField', 'Mail', 20, at, 100, 40, 'mail-1']] };
  const hint = { tree: (at) => iosPage(`<XCUIElementTypeTextField placeholderValue="Email" x="20" y="${at}" width="100" height="40"/>`), hidden: (at) => [['TextField', null, 20, at, 100, 40]] };
  const row = { tree: (at) => iosPage(`<XCUIElementTypeCell x="0" y="${at}" width="390" height="60">${xc('StaticText', 'Delete', 20, at + 5, 100, 20)}${xc('StaticText', 'Forever', 20, at + 30, 100, 20)}</XCUIElementTypeCell>`),
    hidden: (at) => [['Cell', null, 0, at, 390, 60], ['StaticText', 'Delete', 20, at + 5, 100, 20], ['StaticText', 'Forever', 20, at + 30, 100, 20]] };
  for (const [what, name, args] of [[mail, 'tap', { text: 'Mail' }], [mail, 'tap', { id: 'mail-1' }], [mail, 'tap', { text: 'Mail', wait: 1 }], [mail, 'type', { into: 'Mail', text: 'a' }],
    [hint, 'tap', { text: 'Email' }], [hint, 'type', { into: 'Email', text: 'a' }], [row, 'tap', { text: 'Delete, Forever' }], [row, 'tap', { text: 'Delete' }]]) {
    ({ tree, hidden } = what);
    const said = `${name} ${JSON.stringify(args)}`;
    const [error, at, text] = await run(10, name, args);
    assert.deepStrictEqual([error, at], [true, []], `${said}: ${text}`);
    // The same where it stands still and can be seen.
    hidden = () => [];
    const still = await run(0, name, args);
    assert.strictEqual(still[1].length, 1, `${said}: ${still[2]}`);
  }
  // The button of a keyboard on its way out, which the phone calls invisible.
  const done = (at) => [280, at + 170, 90, 44];
  tree = (at) => iosPage(`<XCUIElementTypeKeyboard x="0" y="${at + 400}" width="390" height="226">${xc('Key', 'q', 4, at + 407, 39, 54)}${xc('Button', 'Done', ...done(at + 400))}</XCUIElementTypeKeyboard>`);
  hidden = (at) => [['Button', 'Done', ...done(at + 400)]];
  const [error, at, text] = await run(4, 'press', { button: 'hide_keyboard' });
  assert.deepStrictEqual([error, at], [true, []], text);
  hidden = () => [];
  assert.match((await run(0, 'press', { button: 'hide_keyboard' }))[2], /^tapped "Done" of the keyboard/);
  // Another one of that name that cannot be seen, a clock that ticks on every read: it is tapped all the same.
  tree = () => iosPage(xc('Button', 'Pay', 20, 100, 100, 40), xc('StaticText', `Time ${ticks}`, 20, 300, 100, 20));
  hidden = () => [['Button', 'Pay', 20, 600, 100, 40]];
  for (const args of [{ text: 'Pay' }, { text: 'Pay', wait: 1 }]) assert.deepStrictEqual((await run(0, 'tap', args)).slice(0, 2), [false, [120]], JSON.stringify(args));
  // That one moves too: it has nothing to do with the one that stands. The same for a field.
  const twins = (type) => {
    tree = (at) => iosPage(xc(type, 'Pay', 20, 100, 100, 40), xc(type, 'Pay', 20, at + 200, 100, 40));
    hidden = (at) => [[type, 'Pay', 20, at + 200, 100, 40]];
  };
  twins('Button');
  for (const args of [{ text: 'Pay' }, { text: 'Pay', wait: 1 }]) assert.deepStrictEqual((await run(10, 'tap', args)).slice(0, 2), [false, [120]], `twin ${JSON.stringify(args)}`);
  twins('TextField');
  assert.deepStrictEqual((await run(10, 'type', { into: 'Pay', text: 'a' }))[1], [120]);
  // It grows about its centre, or the texts slide in a row that stands: the point is the same, but it moved.
  tree = (at) => iosPage(xc('Button', 'Pay', 200 - at, 300 - at, 2 * at, 2 * at));
  hidden = (at) => [['Button', 'Pay', 200 - at, 300 - at, 2 * at, 2 * at]];
  for (const args of [{ text: 'Pay' }, { text: 'Pay', wait: 1 }]) assert.deepStrictEqual((await run(4, 'tap', args)).slice(0, 2), [true, []], `grows ${JSON.stringify(args)}`);
  tree = (at) => iosPage(`<XCUIElementTypeCell x="0" y="100" width="390" height="300">${xc('StaticText', 'Delete', 20, at, 100, 20)}${xc('StaticText', 'Forever', 20, at + 30, 100, 20)}</XCUIElementTypeCell>`);
  hidden = (at) => [['StaticText', 'Delete', 20, at, 100, 20], ['StaticText', 'Forever', 20, at + 30, 100, 20]];
  assert.deepStrictEqual((await run(4, 'tap', { text: 'Delete, Forever' })).slice(0, 2), [true, []]);
  // What else is in a row or a button may tick and change its width.
  const wide = () => 30 + (ticks % 7);
  hidden = () => [];
  tree = () => iosPage(`<XCUIElementTypeCell x="0" y="100" width="390" height="60">${xc('StaticText', 'Anna', 20, 105, 100, 20)}${xc('StaticText', `0:${ticks}`, 380 - wide(), 105, wide(), 20)}</XCUIElementTypeCell>`,
    `<XCUIElementTypeButton name="skip" label="Skip in ${ticks}" x="20" y="300" width="200" height="40">${xc('StaticText', `Skip in ${ticks}`, 40, 310, wide(), 20)}</XCUIElementTypeButton>`);
  for (const args of [{ text: 'Anna' }, { text: 'Anna', wait: 1 }, { id: 'skip' }]) {
    const [bad, points, says] = await run(0, 'tap', args);
    assert.deepStrictEqual([bad, points.length], [false, 1], `${JSON.stringify(args)}: ${says}`);
  }
  // A hidden button whose text ticks, asked for by its id. And one that is back at its place after each question.
  tree = () => iosPage(`<XCUIElementTypeButton name="skip" label="Skip in ${ticks}" x="20" y="100" width="200" height="40"/>`);
  hidden = () => [['Button', `Skip in ${ticks}`, 20, 100, 200, 40, 'skip']];
  for (const args of [{ id: 'skip' }, { id: 'skip', wait: 1 }]) assert.deepStrictEqual((await run(0, 'tap', args)).slice(0, 2), [true, []], `ticks ${JSON.stringify(args)}`);
  const place = () => 100 + 10 * (ticks % 2);
  tree = () => iosPage(xc('Button', 'Pay', 20, place(), 100, 40));
  hidden = () => [['Button', 'Pay', 20, place(), 100, 40]];
  for (const args of [{ text: 'Pay' }, { text: 'Pay', wait: 1 }]) assert.deepStrictEqual((await run(0, 'tap', args)).slice(0, 2), [true, []], `returns ${JSON.stringify(args)}`);
});

test('type on an iPhone: a hidden field of the same name that moves does not hold up the check of the focus', async (t) => {
  // The page redraws the field after the tap: only its name tells it, and the hidden one must not count.
  const phone = fakeIphone(iosPage());
  let y = 300;
  phone.hooks.unshift((c) => {
    if (c.url.endsWith('/element/e1/rect')) return ok({ x: 20, y: 60, width: 300, height: 40 });
    if (!isTree(c) && !c.url.endsWith('/elements')) return undefined;
    y += 5;
    phone.ios = iosPage(xc('TextField', 'Mail', 20, phone.actions().length ? 60 : 100, 300, 40), xc('TextField', 'Mail', 20, y, 300, 40));
    phone.unseen = [['TextField', 'Mail', 20, y, 300, 40]];
    return undefined;
  });
  const out = await setup(t, { phone, platform: 'ios' }).call('type', { into: 'Mail', text: 'ab' });
  assert.match(out.text, /^typed 2 characters/m);
});

test('an iPhone: a wrapper that has only an identifier counts as seen in both kinds of read', async (t) => {
  const wrapper = '<XCUIElementTypeOther name="home.card" x="20" y="100" width="200" height="60" visible="false"/>';
  const icon = '<XCUIElementTypeIcon name="Maps" label="Maps" x="20" y="300" width="60" height="60" visible="false"/>';
  const button = '<XCUIElementTypeButton name="old" x="20" y="500" width="200" height="60" visible="false"/>';
  const x = setup(t, { phone: fakeIphone(iosPage(wrapper, icon, button)), platform: 'ios' });
  for (const [args, refused] of [[{ id: 'home.card' }, false], [{ text: 'Maps' }, false], [{ text: 'old' }, true]]) {
    const out = await x.call('tap', args);
    assert.strictEqual(!!out.isError, refused, `${JSON.stringify(args)}: ${out.text}`);
  }
  assert.match((await x.call('screen')).text, /home\.card/);
  // On the session of a client all counts that its tree calls invisible.
  const theirs = setup(t, { phone: fakeIphone(iosPage(wrapper, icon, button)), platform: 'ios', client: true });
  for (const args of [{ id: 'home.card' }, { text: 'Maps' }, { text: 'old' }]) assert.ok((await theirs.call('tap', args)).isError, JSON.stringify(args));
});

test('an iPhone whose tree does not tell what can be seen is not touched by name', async (t) => {
  const phone = fakeIphone(iosPage(xc('TextField', 'Mail', 20, 100, 300, 40)));
  phone.hooks.unshift((c) => (c.url.endsWith('/source') ? ok(phone.ios) : undefined));
  const x = setup(t, { phone, platform: 'ios', client: true });
  for (const [name, args] of [['tap', { text: 'Mail' }], ['tap', { text: 'Mail', wait: 2 }], ['type', { into: 'Mail', text: 'ab' }]]) {
    const out = await x.call(name, args);
    assert.ok(out.isError && /does not tell what can be seen/.test(out.text), `${name}: ${out.text}`);
  }
  assert.deepStrictEqual(phone.actions(), []);
  assert.ok(!(await x.call('tap', { x: 30, y: 120 })).isError);
});

test('an iPhone: a read before a touch that fails once is made again', async (t) => {
  for (const nth of [1, 2]) {
    for (const [name, args] of [['tap', { text: 'Mail' }], ['tap', { text: 'Mail', wait: 5 }], ['type', { into: 'Mail', text: 'ab' }]]) {
      const phone = fakeIphone(iosPage(xc('TextField', 'Mail', 20, 100, 300, 40)));
      let full = 0;
      phone.hooks.unshift((c) => {
        if (c.url.endsWith('/element/e1/rect')) return ok({ x: 20, y: 100, width: 300, height: 40 });
        if (!isTree(c) || isCheap(c) || (full += 1) !== nth) return undefined;
        return { code: 500, value: { error: 'unknown error', message: "Cannot get 'xml' source of the current application" } };
      });
      const out = await setup(t, { phone, platform: 'ios' }).call(name, args);
      assert.ok(!out.isError, `${nth} ${name} ${JSON.stringify(args)}: ${out.text}`);
    }
  }
});

test('an iPhone is swiped down a longer way and slowly, up and sideways as before', async (t) => {
  const inner = (w, h) => `<XCUIElementTypeScrollView x="0" y="100" width="${w}" height="${h}">${xc('Button', 'Pay', 20, 120, 100, 40)}</XCUIElementTypeScrollView>`;
  const gesture = async (direction, xml) => {
    const phone = fakeIphone(iosPage(xml));
    const out = await setup(t, { phone, platform: 'ios' }).call('swipe', { direction });
    assert.ok(!out.isError, out.text);
    const steps = phone.calls.find((c) => c.url.endsWith('/actions')).body.actions[0].actions;
    const moves = steps.filter((s) => s.type === 'pointerMove');
    return { way: [moves.at(-1).x - moves[0].x, moves.at(-1).y - moves[0].y], ms: moves.at(-1).duration, rest: steps.at(-2).duration };
  };
  const down = await gesture('down', inner(390, 650));
  assert.deepStrictEqual([down.way[0], down.ms, down.rest], [0, 500, 250]);
  // Over a half of the list and well under all of it: nothing is passed by.
  assert.ok(down.way[1] < -650 * 0.5 && down.way[1] > -650 * 0.6, `${down.way}`);
  const up = await gesture('up', inner(390, 650));
  assert.deepStrictEqual([up.way[1] > 650 * 0.35 && up.way[1] < 650 * 0.41, up.ms, up.rest], [true, 300, 100]);
  const right = await gesture('right', inner(390, 100));
  assert.deepStrictEqual([right.way[1], right.ms, right.rest], [0, 300, 100]);
});

test('the feed tells what the AI did, not the reads that PhoneLab makes around it', async (t) => {
  const x = setup(t, { phone: fakePhone(page(node('ScrollView', '[0,0][1080,2000]', { scrollable: 'true' }, button('Pay', 100)))) });
  await x.call('tap', { text: 'Pay' });
  await x.call('swipe', { direction: 'down' });
  assert.deepStrictEqual(told(x.feed).map(([kind]) => kind), ['tapped', 'swiped']);
  await x.call('screen');
  assert.strictEqual(told(x.feed).at(-1)[0], 'looked');
});
