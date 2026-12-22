const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { createGuard } = require('../lib/guard');
const { createProxy, freePort } = require('../lib/appium-proxy');

const listen = (s) => new Promise((res) => s.listen(0, '127.0.0.1', () => res(s.address().port)));

async function rig(t, handler, linkPaths) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req);
    if (handler) return handler(req, res);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { res.writeHead(201, { 'X-From': 'appium' }); res.end(`${req.method} ${req.url} ${body}`); });
  });
  upstream.on('upgrade', (req, socket) => {
    seen.push(req);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(`echo:${d}`));
    socket.on('error', () => {});
  });
  const state = { port: await listen(upstream) };
  const pagePort = await freePort();
  const proxy = createProxy({ guard: createGuard([pagePort], linkPaths), getPort: () => state.port });
  const port = await listen(proxy);
  const sockets = [];
  for (const s of [upstream, proxy]) s.on('connection', (c) => sockets.push(c));
  t.after(() => { sockets.forEach((c) => c.destroy()); upstream.close(); proxy.close(); });
  return { seen, state, port, pagePort, upstream };
}

function call(port, { method = 'GET', path = '/status', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function upgrade(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/bidi', headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers }, agent: false });
    req.on('upgrade', (res, socket) => resolve({ code: 101, socket }));
    req.on('response', (res) => { res.resume(); resolve({ code: res.statusCode }); });
    req.on('error', reject);
    req.end();
  });
}

test('no Origin (scripts): forwarded with method, path, body and answer', async (t) => {
  const r = await rig(t);
  const res = await call(r.port, { method: 'POST', path: '/session?a=1', body: '{"x":1}' });
  assert.strictEqual(res.code, 201);
  assert.strictEqual(res.headers['x-from'], 'appium');
  assert.strictEqual(res.text, 'POST /session?a=1 {"x":1}');
});

test('own origins pass and are not forwarded', async (t) => {
  const r = await rig(t);
  for (const origin of [`http://localhost:${r.pagePort}`, `http://127.0.0.1:${r.pagePort}`]) {
    const res = await call(r.port, { headers: { Origin: origin, Host: `localhost:${r.port}`, 'Sec-Fetch-Site': 'same-site' } });
    assert.strictEqual(res.code, 201);
  }
  assert.strictEqual(r.seen[0].headers.origin, undefined);
  assert.strictEqual(r.seen[0].headers.host, `127.0.0.1:${r.state.port}`);
});

test('foreign requests get 403 and never reach Appium', async (t) => {
  const r = await rig(t);
  const bad = [
    { Origin: 'http://evil.example' },
    { Origin: 'null' },
    { Origin: 'http://localhost:1' },
    { Origin: `https://localhost:${r.pagePort}` },
    { Host: `evil.example:${r.port}` },
    { Host: 'localhost:1' },
    { Host: 'localhost' },
    { 'Sec-Fetch-Site': 'cross-site' },
  ];
  for (const headers of bad) {
    for (const method of ['GET', 'POST', 'DELETE', 'OPTIONS']) {
      const res = await call(r.port, { method, headers });
      assert.strictEqual(res.code, 403, `${method} ${JSON.stringify(headers)}`);
      assert.strictEqual(res.headers['access-control-allow-origin'], undefined);
    }
    assert.strictEqual((await upgrade(r.port, headers)).code, 403, `upgrade ${JSON.stringify(headers)}`);
  }
  assert.strictEqual(r.seen.length, 0);
});

test('a link from another site opens only the listed pages', async (t) => {
  const r = await rig(t, null, ['/status']);
  const link = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  assert.strictEqual((await call(r.port, { headers: link })).code, 201);
  const closed = await rig(t);
  const autoStart = '/inspector?state=%7B%7D&autoStart=1';
  for (const path of [autoStart, '/status']) assert.strictEqual((await call(closed.port, { path, headers: link })).code, 403);
  assert.strictEqual(closed.seen.length, 0);
  const bad = [
    { path: autoStart, headers: link },
    { path: '/status?x=1', headers: link },
    { method: 'POST', headers: link },
    { headers: { ...link, 'Sec-Fetch-Dest': 'iframe' } },
    { headers: { ...link, 'Sec-Fetch-Mode': 'no-cors' } },
    { headers: { ...link, Origin: 'http://evil.example' } },
    { headers: { ...link, Host: `evil.example:${r.port}` } },
  ];
  for (const b of bad) assert.strictEqual((await call(r.port, b)).code, 403, JSON.stringify(b));
  assert.strictEqual(r.seen.length, 1);
});

test('upgrade: piped both ways, Origin stripped', async (t) => {
  const r = await rig(t);
  const { code, socket } = await upgrade(r.port, { Origin: `http://localhost:${r.pagePort}` });
  assert.strictEqual(code, 101);
  const reply = new Promise((res) => socket.once('data', (d) => res(String(d))));
  socket.write('hi');
  assert.strictEqual(await reply, 'echo:hi');
  assert.strictEqual(r.seen[0].headers.origin, undefined);
  socket.destroy();
});

test('answer is streamed before it ends', async (t) => {
  let finish;
  const r = await rig(t, (req, res) => { res.writeHead(200); res.write('first'); finish = () => res.end('second'); });
  const res = await new Promise((done) => http.get({ host: '127.0.0.1', port: r.port, agent: false }, done));
  const first = await new Promise((done) => res.once('data', (d) => done(String(d))));
  assert.strictEqual(first, 'first');
  finish();
  const rest = await new Promise((done) => { let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => done(s)); });
  assert.strictEqual(rest, 'second');
});

test('client abort aborts Appium request', async (t) => {
  let arrived;
  const got = new Promise((done) => { arrived = done; });
  const r = await rig(t, (req, res) => arrived(res));
  const req = http.get({ host: '127.0.0.1', port: r.port, agent: false });
  req.on('error', () => {});
  const res = await got;
  const closed = new Promise((done) => res.on('close', done));
  req.destroy();
  await closed;
  assert.strictEqual(res.writableFinished, false);
});

test('Appium down: 502 in W3C error shape', async (t) => {
  const r = await rig(t);
  for (const port of [null, await freePort()]) {
    r.state.port = port;
    const res = await call(r.port);
    assert.strictEqual(res.code, 502);
    assert.strictEqual(JSON.parse(res.text).value.error, 'unknown error');
    assert.strictEqual((await upgrade(r.port)).code, 502);
  }
});

test('the Inspector on localhost calls 127.0.0.1: preflight by the proxy, CORS for that origin only', async (t) => {
  const r = await rig(t, (req, res) => {
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Credentials': 'true', Vary: 'Accept' });
    res.end('{}');
  });
  const Origin = `http://localhost:${r.pagePort}`;
  const headers = { Origin, 'Sec-Fetch-Site': 'cross-site' };
  const pre = await call(r.port, { method: 'OPTIONS', headers: { ...headers, 'Access-Control-Request-Method': 'DELETE', 'Access-Control-Request-Headers': 'content-type,x-a' } });
  assert.strictEqual(pre.code, 204);
  assert.strictEqual(pre.headers['access-control-allow-origin'], Origin);
  assert.match(pre.headers['access-control-allow-methods'], /DELETE/);
  assert.strictEqual(pre.headers['access-control-allow-headers'], 'content-type,x-a');
  assert.strictEqual(r.seen.length, 0);
  const res = await call(r.port, { method: 'DELETE', headers });
  assert.strictEqual(res.code, 200);
  assert.strictEqual(res.headers['access-control-allow-origin'], Origin);
  assert.strictEqual(res.headers['access-control-allow-credentials'], undefined);
  assert.strictEqual(res.headers.vary, 'Accept, Origin');
  const script = await call(r.port);
  assert.deepStrictEqual(Object.keys(script.headers).filter((h) => h.startsWith('access-control-')), []);
  r.state.port = null;
  const down = await call(r.port, { headers });
  assert.strictEqual(down.code, 502);
  assert.strictEqual(down.headers['access-control-allow-origin'], Origin);
});

test('only websocket is upgraded, "Upgrade: h2c" is an ordinary request', async (t) => {
  const r = await rig(t);
  const res = await call(r.port, { method: 'POST', body: 'hi', headers: { Connection: 'Upgrade, HTTP2-Settings', Upgrade: 'h2c', 'HTTP2-Settings': 'AAMAAABk' } });
  assert.strictEqual(res.code, 201);
  assert.strictEqual(res.text, 'POST /status hi');
  assert.strictEqual(r.seen[0].headers.upgrade, undefined);
  assert.strictEqual(r.seen[0].headers['http2-settings'], undefined);
});

test('the case of the host name does not matter', async (t) => {
  const r = await rig(t);
  assert.strictEqual((await call(r.port, { headers: { Host: `LocalHost:${r.port}` } })).code, 201);
});

test('long commands and idle connections are not cut', () => {
  const proxy = createProxy({ guard: () => true, getPort: () => null });
  assert.strictEqual(proxy.requestTimeout, 0);
  assert.strictEqual(proxy.keepAliveTimeout, 600000);
  assert.strictEqual(proxy.headersTimeout, 605000);
});
