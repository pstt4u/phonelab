// The Model Context Protocol over one POST: JSON-RPC in, JSON out. Two eras of the protocol are served: the
// one where each request names its version, and the one that begins with "initialize" and gets a session id,
// which tells whose call a cancel means, and the tools what this client was told. What the tools do is not known here.
const crypto = require('crypto');
const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SUPPORTED = [MODERN, ...LEGACY];
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const SERVER_KEY = 'io.modelcontextprotocol/serverInfo';
const BODY_LIMIT = 64 * 1024;
const BODY_MS = 30000;
// How many cancels are kept for one request whose body is on its way.
const NOTED = 1000;
const CACHE = { ttlMs: 60000, cacheScope: 'private' };

const INVALID_JSON = -32700;
const INVALID_REQUEST = -32600;
const NO_METHOD = -32601;
const INVALID_PARAMS = -32602;
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_VERSION = -32022;

const object = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// What is wrong with the arguments of a tool, or null. Only the parts of JSON Schema that the tools use.
function wrong(schema, args) {
  if (!object(args)) return 'arguments must be an object';
  const properties = schema.properties || {};
  for (const name of schema.required || []) if (args[name] === undefined) return `"${name}" is required`;
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, name)) return `unknown argument "${name}". Known: ${Object.keys(properties).join(', ') || 'none'}`;
    const rule = properties[name];
    const fits = rule.type === 'integer' ? Number.isInteger(value) : rule.type === 'number' ? Number.isFinite(value) : typeof value === rule.type;
    if (!fits) return `"${name}" must be a ${rule.type}`;
    if (rule.enum && !rule.enum.includes(value)) return `"${name}" must be one of: ${rule.enum.join(', ')}`;
    if (rule.maxLength && value.length > rule.maxLength) return `"${name}" is longer than ${rule.maxLength} characters`;
    if (rule.minLength && value.length < rule.minLength) return `"${name}" is empty`;
  }
  return null;
}

// A header may carry a value that is not plain ASCII as =?base64?…?=
const headerValue = (value) => {
  const m = typeof value === 'string' && value.match(/^=\?base64\?(.*)\?=$/);
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : value;
};

// tools: [{name, title, description, inputSchema, annotations, run(args, client)}]. run gives {content, isError},
// and may give delivered(ok), not enumerable: it is told whether the answer went out.
// arrive() says who had which phone at that moment; a call is judged by what it was when its headers came.
function createMcp({ tools, instructions, info, log = () => {}, arrive = () => undefined, called = () => {}, bodyMs = BODY_MS }) {
  const listed = tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));

  // The calls in flight, by the id of their request: 1 and "1" are two ids.
  const flying = new Map();
  const keyOf = (id) => JSON.stringify(id);
  // The requests whose body is not there yet. Which of them is the call that a cancel means cannot be known,
  // so each one that the session allows keeps the id and looks for its own when the body has come.
  const arriving = new Set();

  // A call that the client can give up: by closing the connection, or by naming its request. A cancel with a
  // session id means that session's call. Without one it stops all calls of the name: a call too few is safer
  // than one too many.
  async function tracked(id, session, client, work) {
    // Given up while its body was still coming: the tool is not started at all.
    if (client && client.early && client.early(id)) {
      return { result: { content: [{ type: 'text', text: 'The client gave the call up before it began: nothing was done.' }], isError: true } };
    }
    const own = { cancelled: false, session };
    const key = keyOf(id);
    if (!flying.has(key)) flying.set(key, new Set());
    flying.get(key).add(own);
    try {
      return await work({ session, arrived: client && client.arrived, gone: () => own.cancelled || !!(client && client.gone()) });
    } finally {
      flying.get(key).delete(own);
      if (!flying.get(key).size) flying.delete(key);
    }
  }

  function cancel(params, session) {
    if (!object(params) || params.requestId === undefined) return;
    const key = keyOf(params.requestId);
    const meant = (one) => session === undefined || one.session === session;
    for (const one of flying.get(key) || []) if (meant(one)) one.cancelled = true;
    for (const one of arriving) {
      if (!meant(one) || one.cancels.has(key)) continue;
      // Too many to keep: it counts as cancelled, a call too few rather than one too many.
      if (one.cancels.size < NOTED) one.cancels.add(key);
      else one.all = true;
    }
  }

  async function call(params, client) {
    if (typeof params.name !== 'string') return { error: [INVALID_PARAMS, '"name" must be a string'] };
    const tool = tools.find((one) => one.name === params.name);
    if (!tool) return { error: [INVALID_PARAMS, `unknown tool: ${String(params.name).slice(0, 40)}. Tools: ${tools.map((t) => t.name).join(', ')}`] };
    const args = params.arguments === undefined ? {} : params.arguments;
    const problem = wrong(tool.inputSchema, args);
    if (problem) return { error: [INVALID_PARAMS, `${tool.name}: ${problem}`] };
    try {
      return { result: await tool.run(args, client) };
    } catch (err) {
      // Not the message: it could repeat a text that was typed.
      log(`${tool.name}: ${err && err.name}`);
      return { result: { content: [{ type: 'text', text: 'realtap failed on this call (a bug in realtap). Call screen to see how the phone is now.' }], isError: true } };
    }
  }

  // {status, body}. body null: nothing to send. client.gone(): nobody waits for the answer any more.
  // delivered(ok), of a call: to be told whether the answer went out.
  async function serve(message, headers, client) {
    const reply = (status, more) => ({ status, body: { jsonrpc: '2.0', id: object(message) && message.id !== undefined ? message.id : null, ...more } });
    const error = (status, code, text, data) => reply(status, { error: { code, message: text, ...(data && { data }) } });
    if (Array.isArray(message)) return error(400, INVALID_REQUEST, 'batches are not supported: send one message');
    if (!object(message) || message.jsonrpc !== '2.0') return error(400, INVALID_REQUEST, 'not a JSON-RPC 2.0 message');
    // An answer of the client, or a notification: nothing is said back.
    if (message.id === undefined || (message.method === undefined && ('result' in message || 'error' in message))) {
      if (message.method === 'notifications/cancelled') cancel(message.params, headers['mcp-session-id']);
      return { status: 202, body: null };
    }
    const { method } = message;
    if (typeof method !== 'string') return error(400, INVALID_REQUEST, 'no method');
    const params = object(message.params) ? message.params : {};

    const named = object(params._meta) ? params._meta[VERSION_KEY] : undefined;
    const header = headers['mcp-protocol-version'];
    // A client of an earlier version may name it in "_meta" too.
    const modern = (named !== undefined && !LEGACY.includes(named)) || method === 'server/discover' || (typeof header === 'string' && header >= MODERN);
    if (modern) {
      const version = named !== undefined ? named : header;
      if (version !== undefined && version !== MODERN) {
        const requested = typeof version === 'string' ? version.slice(0, 40) : typeof version;
        return error(400, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED, requested });
      }
      const mismatch = (name) => error(400, HEADER_MISMATCH, `Header mismatch: ${name} is missing or does not match the body`);
      if (header === undefined || header !== named) return mismatch('MCP-Protocol-Version');
      if (headers['mcp-method'] !== method) return mismatch('Mcp-Method');
      if (method === 'tools/call' && headerValue(headers['mcp-name']) !== params.name) return mismatch('Mcp-Name');
    }

    const done = (result, more = {}) => reply(200, {
      result: modern ? { resultType: 'complete', ...result, ...more, _meta: { [SERVER_KEY]: info } } : result,
    });
    if (method === 'tools/list') return done({ tools: listed }, CACHE);
    if (method === 'tools/call') {
      called();
      const out = await tracked(message.id, headers['mcp-session-id'], client, (own) => call(params, own));
      return out.error ? error(200, ...out.error) : { ...done(out.result), delivered: out.result.delivered };
    }
    if (modern && method === 'server/discover') {
      return done({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions }, CACHE);
    }
    if (!modern && method === 'initialize') {
      const asked = params.protocolVersion;
      const hello = done({ protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0], capabilities: { tools: {} }, serverInfo: info, instructions });
      return { ...hello, headers: { 'Mcp-Session-Id': crypto.randomUUID() } };
    }
    if (!modern && method === 'ping') return done({});
    return error(modern ? 404 : 200, NO_METHOD, `unknown method: ${method.slice(0, 60)}`);
  }

  // For a caller without HTTP: the answer it gets has arrived.
  async function answer(message, headers, client) {
    const { delivered, ...out } = await serve(message, headers, client);
    if (delivered) delivered(true);
    return out;
  }

  // Told once: the answer went out whole, or it did not. It counts as out when the response has finished.
  function follow(res, gone, delivered) {
    let over = false;
    const end = (ok) => {
      if (over) return;
      over = true;
      delivered(ok);
    };
    if (gone) return end(false);
    res.once('finish', () => end(true));
    res.once('close', () => end(res.writableFinished));
  }

  function send(res, status, body, headers) {
    res.writeHead(status, { ...(body && { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }), ...headers });
    res.end(body ? JSON.stringify(body) : undefined);
  }

  const failed = (res, status, code, message) => send(res, status, { jsonrpc: '2.0', id: null, error: { code, message } });

  // For POST requests. The caller has checked where they come from.
  function handler(req, res) {
    // Before anything is read: the body may take as long as the client likes.
    const arrived = arrive();
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) {
      req.resume();
      return failed(res, 415, INVALID_REQUEST, 'send Content-Type: application/json');
    }
    const chunks = [];
    let size = 0;
    let gone = false;
    let late = false;
    const entry = { session: req.headers['mcp-session-id'], cancels: new Set(), all: false };
    arriving.add(entry);
    const leave = () => {
      clearTimeout(timer);
      arriving.delete(entry);
    };
    // A body that never ends would stay noted for cancels for good.
    const timer = setTimeout(() => {
      late = true;
      leave();
      send(res, 408, { jsonrpc: '2.0', id: null, error: { code: INVALID_REQUEST, message: 'the body took too long' } }, { Connection: 'close' });
    }, bodyMs);
    timer.unref();
    res.on('close', () => {
      gone = !res.writableFinished;
      leave();
    });
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= BODY_LIMIT) chunks.push(chunk);
    });
    req.on('end', () => {
      if (late) return;
      leave();
      if (size > BODY_LIMIT) return failed(res, 413, INVALID_REQUEST, 'the request is too big');
      let message;
      try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return failed(res, 400, INVALID_JSON, 'the body is not JSON'); }
      const early = (id) => entry.all || entry.cancels.has(keyOf(id));
      serve(message, req.headers, { arrived, gone: () => gone, early }).then(({ status, body, headers, delivered }) => {
        if (delivered) follow(res, gone, delivered);
        send(res, status, body, headers);
      }, (err) => {
        log(`mcp: ${err && err.name}`);
        failed(res, 500, -32603, 'internal error');
      });
    });
  }

  // arriving: how many requests still wait for their body; for the tests.
  return { handler, answer, arriving: () => arriving.size };
}

module.exports = { createMcp, wrong, SUPPORTED };
