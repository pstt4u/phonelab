// Control turns through the proxy: what arrived before or during a hold of the user never reaches Appium after it.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const { createProxy } = require('../lib/appium-proxy');
const { createGate, TAKEN, WAS_TAKEN } = require('../lib/gate');
const { createControl } = require('../lib/control');
const { createWatcher } = require('../lib/actions');

const MB = 1024 * 1024;
const listen = (s) => new Promise((done) => s.listen(0, '127.0.0.1', () => done(s.address().port)));

// Waits for a state, not for a time.
async function until(state, what) {
  const end = Date.now() + 5000;
  while (!state()) {
    assert.ok(Date.now() < end, `never: ${what}`);
    await new Promise(setImmediate);
  }
}

async function rig(t, { bodyLimit, answer = () => [200, {}] } = {}) {
  const got = new Map(); // x-id -> {bytes, done, headers, body}
  const f = { got, typed: [], trusted: [], tickets: [], removed: [], upgrades: [], wire: '', onTyped: () => {} };
  const upstream = http.createServer((req, res) => {
    const one = { method: req.method, url: req.url, bytes: 0, done: false, headers: req.headers, chunks: [] };
    got.set(req.headers['x-id'] || req.url, one);
    req.on('data', (c) => { one.bytes += c.length; one.chunks.push(c); });
    // Appium takes the start of the body, and then takes its time.
    let stood = false;
    req.on('data', () => {
      if (!f.slow || stood || one.bytes < 2 * MB) return;
      stood = true;
      req.pause();
      setTimeout(() => req.resume(), f.slow);
    });
    req.on('error', () => {});
    req.on('end', () => {
      one.done = true;
      const [code, value] = answer(req);
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ value }));
    });
  });
  upstream.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    const one = { url: req.url, socket, answer: () => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.on('data', (d) => { f.wire += d; });
    } };
    f.upgrades.push(one);
    if (!f.holdUpgrade) one.answer();
  });
  const platforms = { I: 'ios', A: 'android', OTHER: 'other' };
  const sessions = {
    where: (id) => platforms[id] || null,
    belongs: (p, udid) => udid !== 'elsewhere',
    ownState: () => 'none',
    removeOwn: (p) => { f.removed.push(p); return f.removal || Promise.resolve(); },
    createLimit: 1000,
    trust: (id) => f.trusted.push(id),
    clientStarting: () => {
      const ticket = { p: null, ended: null };
      f.tickets.push(ticket);
      return { platform: (p) => { ticket.p = p; }, done: (aborted) => { ticket.ended = aborted ? 'aborted' : 'done'; } };
    },
  };
  const control = createControl({ ensure: () => Promise.resolve(), emit: (p, on) => { if (on) f.proxy.closeSockets(p); } });
  const watch = createWatcher({ sessions: { platformOf: () => null, belongs: () => true, learn: () => {} }, emit: () => {} });
  const typed = (method, url, body) => {
    const types = /\/(value|keys)$|execute/.test(url) && /secret/.test(String(body));
    if (types) { f.typed.push(url); f.onTyped(); }
    return types;
  };
  const upstreamPort = await listen(upstream);
  const proxy = createProxy({ guard: () => true, getPort: () => upstreamPort, locked: () => (control.any() ? TAKEN : null),
    where: sessions.where, bodyLimit, gate: createGate({ sessions, control, watch, typed, wait: 1000 }) });
  f.proxy = proxy;
  const port = await listen(proxy);
  const sockets = [];
  for (const s of [upstream, proxy]) s.on('connection', (c) => sockets.push(c));
  t.after(() => { sockets.forEach((c) => c.destroy()); upstream.close(); proxy.close(); });

  // Kept alive: a refused request whose body is still to come is not cut off by the close of its socket.
  const kept = new http.Agent({ keepAlive: true });
  t.after(() => kept.destroy());
  let ids = 0;
  // A request whose body is sent when the test says so. f.open returns when the proxy has it.
  f.open = async ({ method = 'POST', path = '/session/I/element/e/click', headers = {}, length, agent = kept, expect } = {}) => {
    const id = `r${ids += 1}`;
    const all = { 'x-id': id, ...headers };
    if (length !== undefined) all['Content-Length'] = length;
    if (expect) all.Expect = '100-continue';
    const arrived = new Promise((done) => proxy.once('request', done));
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: all, agent });
    const one = { id, req, res: null };
    one.continued = new Promise((done) => req.once('continue', done));
    one.answer = new Promise((done, failed) => {
      req.on('response', (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => { one.res = { code: res.statusCode, headers: res.headers, text, message: (/"message":"([^"]*)"/.exec(text) || [])[1] }; done(one.res); });
      });
      req.on('error', (err) => { if (!one.res) failed(err); });
    });
    one.answer.catch(() => {});
    req.flushHeaders();
    await arrived;
    return one;
  };
  f.send = async (options = {}) => {
    const one = await f.open(options);
    one.req.end(options.body === undefined ? '{}' : options.body);
    return one.answer;
  };
  f.take = (p = 'ios', page = 'a') => control.take(p, page);
  f.give = (p = 'ios', page = 'a') => control.giveBack(p, page);
  f.upgrade = (path) => new Promise((done) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { Connection: 'Upgrade', Upgrade: 'websocket' }, agent: false });
    req.on('upgrade', (res, socket) => { const one = { code: 101, socket, closed: false }; socket.on('error', () => {}); socket.on('close', () => { one.closed = true; }); socket.resume(); done(one); });
    req.on('response', (res) => { res.resume(); done({ code: res.statusCode }); });
    req.on('error', () => done({ code: 0 }));
    req.end();
  });
  Object.assign(f, { control, sessions, port });
  return f;
}

const script = (name) => JSON.stringify({ script: `mobile: ${name}`, args: [{}] });
const KINDS = {
  click: { path: '/session/I/element/e/click', body: '{}' },
  script: { path: '/session/I/execute/sync', body: script('tap') },
  unknown: { path: '/session/X/actions', body: '{"actions":[]}' },
  // With a body, so that it is still on its way when the user takes the phone.
  delete: { method: 'DELETE', path: '/session/I', body: '{}' },
  unclear: { path: '/wd/session/I/click', body: '{}' },
};

// The table of the design: what arrives, what happens then, and whether it is sent.
for (const [kind, { method, path, body }] of Object.entries(KINDS)) {
  test(`${kind}: sent only if the user did not hold the phone at any time between arrival and sending`, async (t) => {
    const f = await rig(t);
    const run = async (before, between) => {
      await before?.();
      const one = await f.open({ method, path, length: body.length });
      await between?.();
      one.req.end(body);
      const res = await one.answer;
      f.control.releaseAll();
      return [res.code, res.message, !!f.got.get(one.id)?.done];
    };
    const take = () => f.take();
    assert.deepStrictEqual(await run(), [200, undefined, true], 'free, stays free');
    assert.deepStrictEqual(await run(null, take), [500, TAKEN, false], 'free, taken');
    assert.deepStrictEqual(await run(null, async () => { await take(); f.give(); }), [500, WAS_TAKEN, false], 'free, taken and given back');
    const held = await run(take, async () => { f.give(); });
    assert.deepStrictEqual([held[0], held[2]], [500, false], 'held, given back');
    assert.deepStrictEqual(await run(take), [500, TAKEN, false], 'held, stays held');
    // The other phone is another matter, unless the session is unknown.
    const other = await run(null, async () => { await f.take('android'); f.give('android'); });
    assert.strictEqual(other[2], kind === 'click' || kind === 'script' || kind === 'delete', 'android taken');
    // Another page takes over: a turn of its own.
    assert.strictEqual((await run(take, async () => { await f.take('ios', 'b'); })).at(-1), false);
  });
}

test('reads pass whatever the user does, and what only reads is told by the body', async (t) => {
  const f = await rig(t);
  await f.take();
  for (const [method, path, body] of [['GET', '/session/I/source', ''], ['POST', '/session/I/element', '{}'], ['POST', '/session/I/execute/sync', script('source')]]) {
    assert.strictEqual((await f.send({ method, path, body })).code, 200, path);
  }
  const zipped = zlib.gzipSync(script('source'));
  assert.strictEqual((await f.send({ path: '/session/I/execute/sync', body: zipped, headers: { 'Content-Encoding': 'gzip', 'Content-Length': zipped.length } })).code, 200);
  // Too large to be read: it may be anything.
  assert.strictEqual((await f.send({ path: '/session/I/execute/sync', body: `{"script":"mobile: source","x":"${'a'.repeat(MB)}"}` })).message, TAKEN);
});

test('another page that takes over ends the turn; the same page taking again does not', async (t) => {
  const f = await rig(t);
  await f.take();
  const turn = f.control.turn('ios');
  await f.take('ios', 'a');
  assert.strictEqual(f.control.turn('ios'), turn);
  await f.take('ios', 'b');
  assert.strictEqual(f.control.turn('ios'), turn + 1);
  assert.strictEqual(f.control.turn('android'), 0);
});

test('a large body is streamed, and cut off if the control is taken before it has ended', async (t) => {
  const f = await rig(t);
  const first = Buffer.alloc(MB + 1000, 'a');
  for (const [given, message] of [[false, TAKEN], [true, WAS_TAKEN]]) {
    const one = await f.open({ path: '/session/I/appium/device/push_file', length: first.length + 10 });
    one.req.write(first);
    await until(() => f.got.get(one.id)?.bytes === first.length, 'the first part at Appium');
    await f.take();
    if (given) f.give();
    one.req.end('b'.repeat(10));
    assert.strictEqual((await one.answer).message, message);
    assert.deepStrictEqual([f.got.get(one.id).bytes, f.got.get(one.id).done], [first.length, false]);
    f.control.releaseAll();
  }
});

test('a chunked body whose end comes after the hold is cut off too', async (t) => {
  const f = await rig(t);
  const first = Buffer.alloc(MB + 1000, 'a');
  const one = await f.open({ path: '/session/I/appium/device/push_file' });
  one.req.write(first);
  await until(() => f.got.get(one.id)?.bytes === first.length, 'the first part at Appium');
  await f.take();
  f.give();
  one.req.end();
  assert.strictEqual((await one.answer).message, WAS_TAKEN);
  assert.strictEqual(f.got.get(one.id).done, false);
});

test('asked again in the moment of sending: a take after the verdict still stops it', async (t) => {
  let got = 0;
  const upstream = http.createServer((req, res) => { got += 1; res.end(); });
  let asked = 0;
  const port = await listen(upstream);
  const proxy = createProxy({ guard: () => true, getPort: () => port,
    gate: () => ({ hold: () => null, still: () => ((asked += 1) > 1 ? 'late' : null) }) });
  const at = await listen(proxy);
  t.after(() => { upstream.close(); upstream.closeAllConnections(); proxy.close(); proxy.closeAllConnections(); });
  const res = await new Promise((done) => http.request({ host: '127.0.0.1', port: at, method: 'POST', agent: false }, done).end('{}'));
  res.resume();
  assert.deepStrictEqual([res.statusCode, got], [500, 0]);
});

test('an upload larger than 1 MB passes, chunked too', async (t) => {
  const f = await rig(t);
  const body = Buffer.alloc(4 * MB, 'z');
  for (const length of [body.length, undefined]) {
    const one = await f.open({ path: '/session/I/appium/device/push_file', length });
    one.req.write(body.subarray(0, 2 * MB));
    one.req.end(body.subarray(2 * MB));
    assert.strictEqual((await one.answer).code, 200);
    assert.ok(Buffer.concat(f.got.get(one.id).chunks).equals(body));
  }
});

test('a body that does not arrive in time gets 408 and leaves nothing behind; a long command is not timed', async (t) => {
  const f = await rig(t, { bodyLimit: 40 });
  for (const path of ['/session/I/element/e/click', '/session']) {
    const one = await f.open({ path, length: 100 });
    one.req.write('{');
    assert.strictEqual((await one.answer).code, 408);
    assert.strictEqual(one.res.headers.connection, 'close');
    assert.strictEqual(f.got.size, 0);
  }
  await until(() => f.tickets[0].ended, 'the ticket ends');
  assert.strictEqual(f.tickets[0].ended, 'done', 'nothing of it is at Appium: the ticket is gone at once');

  // Appium takes longer than the limit for the body.
  const slow = await rig(t, { bodyLimit: 40 });
  let answered = false;
  const done = slow.send({ path: '/session/I/url' }).then((res) => { answered = true; return res; });
  slow.got.clear();
  const since = Date.now();
  await until(() => Date.now() - since > 100, 'the limit passed');
  assert.strictEqual((await done).code, 200);
  assert.ok(answered);
});

test('a client that goes away while it is held leaves nothing behind', async (t) => {
  const f = await rig(t);
  const timers = () => process.getActiveResourcesInfo().filter((one) => one === 'Timeout').length;
  const before = timers();
  for (const path of ['/session/I/element/e/click', '/session']) {
    const one = await f.open({ path, length: 100 });
    one.req.write('{');
    one.req.destroy();
  }
  await until(() => f.tickets[0]?.ended, 'the ticket ends');
  await until(() => timers() <= before, 'the limits of the bodies end');
  assert.strictEqual(f.tickets[0].ended, 'done', 'never sent: Appium is not creating anything');
  assert.strictEqual(f.got.size, 0);
});

test('Expect: 100-continue and keep-alive go on working, also after a refusal', async (t) => {
  const f = await rig(t);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const one = await f.open({ agent, expect: true, length: 2 });
  await one.continued;
  one.req.end('{}');
  assert.strictEqual((await one.answer).code, 200);
  await f.take();
  assert.strictEqual((await f.send({ agent })).message, TAKEN);
  f.control.releaseAll();
  assert.strictEqual((await f.send({ agent, path: '/session/I/execute/sync', body: script('tap') })).code, 200);
  assert.strictEqual((await f.send({ agent, method: 'GET', path: '/status', body: '' })).code, 200);
});

test('a new session: the turn is compared right before it is sent, with both phones while the platform is unknown', async (t) => {
  const f = await rig(t);
  const ios = JSON.stringify({ capabilities: { alwaysMatch: { platformName: 'iOS' } } });
  const run = async (body, between) => {
    f.control.releaseAll();
    const one = await f.open({ path: '/session', length: body.length });
    await between?.();
    one.req.end(body);
    const res = await one.answer;
    return [res.message, !!f.got.get(one.id)?.done];
  };
  const tap = (p) => async () => { await f.take(p); f.give(p); };
  assert.deepStrictEqual(await run(ios), [undefined, true]);
  assert.deepStrictEqual(await run(ios, tap('ios')), [WAS_TAKEN, false]);
  assert.deepStrictEqual(await run(ios, tap('android')), [undefined, true]);
  assert.deepStrictEqual(await run('{}', tap('android')), [WAS_TAKEN, false]);
  // Taken while ours is being removed for it: the way that waits.
  let go;
  f.removal = new Promise((resolve) => { go = resolve; });
  f.removed.length = 0;
  assert.deepStrictEqual(await run(ios, () => {
    // The body is sent by the caller after this; the take comes while the proxy waits for the removal.
    setImmediate(async () => {
      await until(() => f.removed.length, 'the removal');
      await f.take();
      f.give();
      go();
    });
  }), [WAS_TAKEN, false]);
});

test('typed text is registered before the request leaves, and Appium is told to keep it out of its log', async (t) => {
  const f = await rig(t);
  let early;
  f.onTyped = () => { early = f.got.size; };
  const one = await f.send({ path: '/session/I/element/e/value', body: '{"text":"secret"}', headers: { 'X-Appium-Is-Sensitive': 'false' } });
  assert.strictEqual(one.code, 200);
  assert.strictEqual(early, 0);
  const [sent] = f.got.values();
  assert.strictEqual(sent.headers['x-appium-is-sensitive'], 'true');
  await f.send({ path: '/session/I/element/e/click' });
  assert.strictEqual([...f.got.values()][1].headers['x-appium-is-sensitive'], undefined);
  // Too large to be read: taken as typing.
  await f.send({ path: '/session/I/keys', body: 'k'.repeat(MB + 10) });
  assert.strictEqual([...f.got.values()][2].headers['x-appium-is-sensitive'], 'true');
  // Refused: never sent.
  await f.take();
  assert.strictEqual((await f.send({ path: '/session/I/execute/sync', body: '{"script":"mobile: keys","args":["secret"]}' })).message, TAKEN);
  assert.strictEqual(f.typed.length, 1);
});

test('a command that worked gives the session its trust back, a failed one does not', async (t) => {
  const f = await rig(t, { answer: (req) => (req.url.includes('bad') ? [404, { error: 'invalid session id' }] : [200, {}]) });
  await f.send({ path: '/session/I/element/bad/click' });
  await f.send({ method: 'GET', path: '/session/I/bad', body: '' });
  assert.deepStrictEqual(f.trusted, []);
  await f.send({ path: '/session/A/element/e/click' });
  await f.send({ method: 'GET', path: '/session/I/source', body: '' });
  assert.deepStrictEqual(f.trusted, ['A', 'I']);
});

test('taking the control closes the BiDi sockets of that phone and of unknown sessions, never a log stream', async (t) => {
  const f = await rig(t);
  const paths = ['/bidi/I', '/bidi/A', '/bidi/X', '/bidi', '/bidi/OTHER', '/ws/session/I/appium/device/syslog', '/ws/session/I/appium/device/logcat'];
  const open = [];
  for (const path of paths) open.push(await f.upgrade(path));
  assert.ok(open.every((s) => s.code === 101));
  await f.take('ios');
  await until(() => [0, 2, 3].every((i) => open[i].closed), 'closed');
  await until(() => f.upgrades.filter((u) => u.socket.destroyed || u.socket.readableEnded).length === 3, 'closed at Appium too');
  assert.deepStrictEqual(open.map((s) => s.closed), [true, false, true, true, false, false, false]);
  assert.strictEqual((await f.upgrade('/bidi/A')).code, 500, 'no new ones');
});

test('a socket that Appium has not accepted yet is closed too, and sends nothing', async (t) => {
  const f = await rig(t);
  f.holdUpgrade = true;
  const waiting = f.upgrade('/bidi/I');
  await until(() => f.upgrades.length, 'at Appium');
  await f.take('ios');
  f.upgrades[0].answer();
  assert.notStrictEqual((await waiting).code, 101);
  await until(() => f.upgrades[0].socket.destroyed || f.upgrades[0].socket.readableEnded, 'closed at Appium');
});

test('with the watcher: the text is in the register before Appium has the request', async (t) => {
  const registered = [];
  const upstream = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.end('{}'); }); });
  const early = [];
  upstream.on('request', () => early.push(registered.length));
  const port = await listen(upstream);
  const sessions = { where: () => 'ios', platformOf: () => 'ios', belongs: () => true, trust: () => {} };
  const watch = createWatcher({ sessions, emit: () => {}, typed: { add: (key, text) => registered.push(text), next: () => {}, hide: (key, value) => value } });
  const control = createControl({ ensure: () => Promise.resolve(), emit: () => {} });
  const proxy = createProxy({ guard: () => true, getPort: () => port, gate: createGate({ sessions, control, watch, typed: watch.types }) });
  const at = await listen(proxy);
  t.after(() => { upstream.close(); upstream.closeAllConnections(); proxy.close(); proxy.closeAllConnections(); });
  const res = await new Promise((done) => http.request({ host: '127.0.0.1', port: at, method: 'POST', path: '/session/s/keys', agent: false }, done)
    .end('{"value":["p","w"]}'));
  res.resume();
  assert.deepStrictEqual([res.statusCode, early, registered[0]], [200, [1], 'pw']);
});

const mulberry32 = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};

test('random order: nothing that arrived before or during a hold reaches Appium after it', async (t) => {
  const f = await rig(t);
  const seen = {};
  const count = (what) => { seen[what] = (seen[what] || 0) + 1; };
  const kinds = { ...KINDS, read: { method: 'GET', path: '/session/I/source', body: '' },
    readScript: { path: '/session/I/execute/sync', body: script('source') },
    session: { path: '/session', body: '{"capabilities":{"alwaysMatch":{"platformName":"Android"}}}' },
    large: { path: '/session/A/appium/device/push_file', body: 'x'.repeat(MB + 500) } };
  const names = Object.keys(kinds);
  const phones = (kind) => (['unknown', 'unclear'].includes(kind) ? ['ios', 'android'] : ['session', 'large'].includes(kind) ? ['android'] : ['ios']);
  for (let seed = 1; seed <= 150; seed += 1) {
    const random = mulberry32(seed);
    const rnd = (n) => Math.floor(random() * n);
    f.control.releaseAll();
    f.got.clear();
    const holder = { ios: null, android: null }; // the model: who holds each phone
    const open = [];
    const trail = [];
    // A hold that began, or changed hands, while the request was on its way.
    const held = (p) => open.forEach((r) => { if (phones(r.kind).includes(p)) r.tainted = true; });
    const finish = async (i) => {
      const r = open.splice(i, 1)[0];
      const { body } = kinds[r.kind];
      r.one.req.end(body.slice(r.written));
      const res = await r.one.answer;
      const at = f.got.get(r.one.id);
      const where = `seed ${seed}, ${r.kind}: ${trail.join(' ')}`;
      if (r.tainted && !['read', 'readScript'].includes(r.kind)) {
        assert.ok(!at?.done, `ran at Appium. ${where}`);
        assert.strictEqual(at?.bytes || 0, r.atHold ?? 0, `bytes after the hold. ${where}`);
        assert.ok([TAKEN, WAS_TAKEN].includes(res.message), where);
        count(res.message === TAKEN ? 'refused: held' : 'refused: given back');
        if (r.atHold) count('large one cut off');
      } else {
        assert.strictEqual(res.code, 200, `${res.message}. ${where}`);
        assert.strictEqual(at.bytes, Buffer.byteLength(body), where);
        count(r.tainted ? 'read during a hold' : 'sent');
      }
    };
    for (let step = 0; step < 24; step += 1) {
      const p = rnd(2) ? 'ios' : 'android';
      const what = rnd(10);
      if (what < 2) {
        const page = rnd(2) ? 'a' : 'b';
        if (holder[p] !== page) { held(p); count(holder[p] ? 'another page takes over' : 'take'); }
        holder[p] = page;
        await f.take(p, page);
        trail.push(`take:${p}:${page}`);
      } else if (what < 4) {
        if (!holder[p]) continue;
        f.give(p, holder[p]);
        holder[p] = null;
        count('give back');
        trail.push(`give:${p}`);
      } else if (what < 7 && open.length < 4) {
        let kind = names[rnd(names.length)];
        if (kind === 'large' && rnd(3)) kind = 'click';
        const { method = 'POST', path, body } = kinds[kind];
        const one = await f.open({ method, path, length: Buffer.byteLength(body) });
        const r = { one, kind, written: 0, tainted: phones(kind).some((q) => holder[q]) };
        open.push(r);
        count(kind);
        if (open.length > 1) count('several at once');
        trail.push(`start:${kind}`);
        // A part of the body now, the rest later.
        if (body && rnd(2)) {
          r.written = kind === 'large' ? MB + 100 : body.length >> 1;
          one.req.write(body.slice(0, r.written));
          count('part of a body');
          // What Appium has of a large one before any hold.
          if (kind === 'large' && !r.tainted) {
            await until(() => f.got.get(one.id)?.bytes === r.written, 'the first part at Appium');
            r.atHold = r.written;
          }
        }
      } else if (open.length) {
        trail.push('finish');
        await finish(rnd(open.length));
        count('rest of the body');
      }
    }
    while (open.length) await finish(rnd(open.length));
  }
  for (const what of [...names, 'take', 'another page takes over', 'give back', 'rest of the body', 'part of a body', 'several at once',
    'refused: held', 'refused: given back', 'sent', 'read during a hold', 'large one cut off']) assert.ok(seen[what] > 0, `never happened: ${what}`);
});

const session = (platformName, extra = {}, padding = 0) => JSON.stringify({ capabilities: {
  alwaysMatch: { 'appium:padding': 'x'.repeat(padding), platformName, ...extra } } });

test('R2: a new session larger than 1 MB is refused with 413 and never streamed; its ticket ends', async (t) => {
  for (const [name, headers, length] of [['known length', {}, true], ['chunked', {}, false]]) {
    const f = await rig(t);
    const body = session('iOS', {}, 2 * MB);
    const one = await f.open({ path: '/session', length: length ? Buffer.byteLength(body) : undefined });
    one.req.write(body);
    const res = await one.answer;
    assert.strictEqual(res.code, 413, name);
    assert.match(res.message, /larger than 1 MB/);
    one.req.end();
    await until(() => f.tickets[0].ended, 'the ticket ends');
    assert.deepStrictEqual([f.got.size, f.tickets[0].ended, f.removed], [0, 'done', []], name);
  }
});

test('R2: the platform and the udid of a new session come from the whole held body, unpacked', async (t) => {
  const big = 200 * 1024; // more than the copy of the watcher
  const rows = [
    ['platform after 200 KB', session('Android', {}, big), {}, 'android', ['android']],
    ['packed', zlib.gzipSync(session('iOS', {}, big)), { 'Content-Encoding': 'gzip' }, 'ios', ['ios']],
    ['another device', session('iOS', { 'appium:udid': 'elsewhere' }, big), {}, null, []],
    ['in firstMatch', JSON.stringify({ capabilities: { firstMatch: [{ platformName: 'iOS' }] } }), {}, 'ios', ['ios']],
    ['unreadable', 'not json', {}, null, ['ios', 'android']],
  ];
  for (const [name, body, headers, platform, removed] of rows) {
    const f = await rig(t);
    const res = await f.send({ path: '/session', headers, body });
    assert.deepStrictEqual([res.code, f.tickets[0].p, f.removed], [200, platform, removed], name);
  }
});

test('R2: a large body may take long, but not stand still: 408', async (t) => {
  const limit = 600;
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const rows = [
    // Chunks closer than the limit, in all longer than it.
    { name: 'slow but moving', gaps: [200, 200, 200, 200, 200], code: 200 },
    { name: 'stands still', gaps: [200], stop: true, code: 408 },
    { name: 'stands still after the held part', gaps: [], stop: true, code: 408 },
  ];
  for (const row of rows) {
    const f = await rig(t, { bodyLimit: limit });
    const chunk = Buffer.alloc(64 * 1024, 'x');
    const one = await f.open({ path: '/session/I/element/e/value' });
    one.req.write(Buffer.alloc(MB + 1024, 'x'));
    await until(() => f.got.size === 1, 'streamed');
    const started = Date.now();
    for (const gap of row.gaps) { await pause(gap); one.req.write(chunk); }
    if (!row.stop) one.req.end();
    const res = await one.answer;
    assert.strictEqual(res.code, row.code, row.name);
    if (row.stop) {
      assert.strictEqual(res.headers.connection, 'close');
      assert.strictEqual(f.got.values().next().value.done, false, 'Appium never got the end');
    } else assert.ok(Date.now() - started > limit);
  }
});

test('R2: the wait for a slow Appium does not count against the client', async (t) => {
  const f = await rig(t, { bodyLimit: 300 });
  f.slow = 900;
  const body = Buffer.alloc(32 * MB, 'x');
  const res = await f.send({ path: '/session/I/element/e/value', body, length: body.length });
  assert.strictEqual(res.code, 200);
  assert.strictEqual(f.got.values().next().value.bytes, body.length);
});
