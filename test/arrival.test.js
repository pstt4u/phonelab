// The MCP handler takes who had which phone when the headers arrive, not when the body has.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { createMcp } = require('../lib/mcp');

const INFO = { name: 'phonelab', version: '1' };

function rig({ arrive } = {}) {
  const f = { got: [] };
  const tools = [{ name: 'look', inputSchema: { type: 'object', properties: {} },
    run: async (args, client) => { f.got.push(client); return { content: [] }; } }];
  f.mcp = createMcp({ tools, instructions: '', info: INFO, arrive });
  // A request whose body comes when the test says so.
  f.open = (type = 'application/json') => {
    const req = new EventEmitter();
    req.headers = { 'content-type': type };
    req.resume = () => {};
    const res = new EventEmitter();
    res.writeHead = (status) => { res.status = status; };
    const answered = new Promise((done) => {
      res.end = () => { res.writableFinished = true; done(res.status); };
    });
    f.mcp.handler(req, res);
    const send = (message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look' } }) => {
      req.emit('data', Buffer.from(typeof message === 'string' ? message : JSON.stringify(message)));
      req.emit('end');
      return answered;
    };
    return { send };
  };
  return f;
}

test('R2: the call is handed what was there when its headers came, not what is there later', async () => {
  let turn = 1;
  let asked = 0;
  const f = rig({ arrive: () => { asked += 1; return { ios: { turn, held: false, life: null } }; } });
  const first = f.open();
  assert.strictEqual(asked, 1, 'at the headers, before any of the body');
  turn = 2;
  const second = f.open();
  turn = 3;
  assert.strictEqual(await second.send(), 200);
  assert.strictEqual(await first.send(), 200);
  assert.deepStrictEqual(f.got.map((c) => c.arrived.ios.turn), [2, 1]);
  assert.strictEqual(asked, 2, 'once per request');
  assert.deepStrictEqual(f.got.map((c) => c.gone()), [false, false]);
});

test('R2: without arrive(), and for a caller without HTTP, the client carries what it was given', async () => {
  const f = rig();
  await f.open().send();
  assert.strictEqual(f.got[0].arrived, undefined);
  const arrived = { ios: {} };
  await f.mcp.answer({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look' } }, {}, { arrived, gone: () => false });
  assert.strictEqual(f.got[1].arrived, arrived);
});

// S2: a cancel that comes while the body of a call is still on its way.
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CALL = (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'look' } });
const CANCEL = (requestId) => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });

function lab(options) {
  const f = { runs: 0 };
  const tools = [{ name: 'look', inputSchema: { type: 'object', properties: {} },
    run: async () => { f.runs += 1; return { content: [{ type: 'text', text: 'looked' }] }; } }];
  f.mcp = createMcp({ tools, instructions: '', info: INFO, ...options });
  // The headers go in now; the body when the test says so.
  f.open = (session, type = 'application/json') => {
    const req = Object.assign(new EventEmitter(), { headers: { 'content-type': type, ...(session && { 'mcp-session-id': session }) }, resume() {} });
    const res = Object.assign(new EventEmitter(), { writableFinished: false, statuses: [],
      writeHead(status, head) { res.statuses.push(status); res.head = head; },
      end(body) { res.body = body ? JSON.parse(body) : null; res.ended = true; } });
    f.mcp.handler(req, res);
    res.data = (text) => req.emit('data', Buffer.from(text));
    res.done = () => req.emit('end');
    res.send = async (message) => {
      res.data(typeof message === 'string' ? message : JSON.stringify(message));
      res.done();
      for (let i = 0; !res.ended && i < 200; i += 1) await sleep(1);
      return res;
    };
    return res;
  };
  f.cancel = async (id, session) => assert.deepStrictEqual((await f.open(session).send(CANCEL(id))).statuses, [202]);
  return f;
}

const skipped = (res) => {
  assert.deepStrictEqual(res.statuses, [200]);
  assert.strictEqual(res.body.result.isError, true);
  assert.match(res.body.result.content[0].text, /gave the call up before it began/);
};
const ran = (res) => assert.strictEqual(res.body.result.content[0].text, 'looked');

for (const [name, by, id, stops] of [
  ['the same session stops it', 'a', 1, true],
  ['another session does not', 'b', 1, false],
  ['one without a session stops it', undefined, 1, true],
  ['another id does not', 'a', 2, false],
  ['the id "1" is not the id 1', 'a', '1', false],
]) {
  test(`S2: a cancel while the body arrives: ${name}`, async () => {
    const f = lab();
    const call = f.open('a');
    await f.cancel(id, by);
    await call.send(CALL(1));
    (stops ? skipped : ran)(call);
    assert.strictEqual(f.runs, stops ? 0 : 1);
    assert.strictEqual(f.mcp.arriving(), 0);
  });
}

test('S2: a request whose headers come after the cancel runs: the id may be used again', async () => {
  const f = lab();
  await f.cancel(1, 'a');
  ran(await f.open('a').send(CALL(1)));
  assert.strictEqual(f.runs, 1);
});

test('S2: 1000 cancels are kept for a request; one more and it counts as cancelled', async () => {
  for (const [count, stops] of [[1000, false], [1001, true]]) {
    const f = lab();
    const call = f.open('a');
    for (let n = 0; n < count; n += 1) await f.cancel(`other ${n}`, 'a');
    // The same one again takes no room.
    await f.cancel('other 0', 'a');
    await call.send(CALL(1));
    (stops ? skipped : ran)(call);
  }
  // The last one that fits is still known.
  const f = lab();
  const call = f.open('a');
  for (let n = 0; n < 999; n += 1) await f.cancel(`other ${n}`, 'a');
  await f.cancel(1, 'a');
  skipped(await call.send(CALL(1)));
});

test('S2: a body that stalls gets 408 once, and what comes later does nothing', async () => {
  const f = lab({ bodyMs: 20 });
  const call = f.open('a');
  const text = JSON.stringify(CALL(1));
  call.data(text.slice(0, 10));
  assert.strictEqual(f.mcp.arriving(), 1);
  await sleep(60);
  assert.deepStrictEqual(call.statuses, [408]);
  assert.strictEqual(call.head.Connection, 'close');
  assert.strictEqual(f.mcp.arriving(), 0);
  call.data(text.slice(10));
  call.done();
  await sleep(10);
  assert.deepStrictEqual(call.statuses, [408]);
  assert.strictEqual(f.runs, 0);
});

test('S2: the time for the body is over when it has ended, was refused or the connection closed', async () => {
  const f = lab({ bodyMs: 20 });
  const good = await f.open('a').send(CALL(1));
  const bad = await f.open('a').send('{not json');
  const big = await f.open('a').send('x'.repeat(64 * 1024 + 1));
  const wrongType = f.open('a', 'text/plain');
  const aborted = f.open('a');
  aborted.emit('close');
  assert.strictEqual(f.mcp.arriving(), 0, 'nothing is left waiting, the aborted one too');
  await sleep(60);
  assert.deepStrictEqual([good, bad, big, wrongType, aborted].map((res) => res.statuses), [[200], [400], [413], [415], []]);
});

test('S2: the timer of a body does not keep the process alive', () => {
  const script = `
    const { EventEmitter } = require('events');
    const { createMcp } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'mcp.js'))});
    const req = Object.assign(new EventEmitter(), { headers: { 'content-type': 'application/json' } });
    createMcp({ tools: [], instructions: '', info: {} }).handler(req, new EventEmitter());`;
  execFileSync(process.execPath, ['-e', script], { timeout: 10000 });
});

test('S2: over real HTTP: a stalled body gets 408, a dropped one leaves nothing behind', { timeout: 5000 }, async (t) => {
  const f = lab({ bodyMs: 200 });
  const server = http.createServer(f.mcp.handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const begin = () => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': 100 } });
    req.on('error', () => {});
    req.write('{"jsonrpc"');
    return req;
  };
  const until = async (ready) => { for (let i = 0; !ready() && i < 100; i += 1) await sleep(1); assert.ok(ready()); };

  const dropped = begin();
  await until(() => f.mcp.arriving() === 1);
  dropped.destroy();
  await until(() => f.mcp.arriving() === 0);

  const stalled = begin();
  const res = await new Promise((resolve) => stalled.on('response', resolve));
  assert.strictEqual(res.statusCode, 408);
  assert.strictEqual(res.headers.connection, 'close');
  res.resume();
  stalled.destroy();
  assert.strictEqual(f.mcp.arriving(), 0);
  assert.strictEqual(f.runs, 0);
});
