// The public Appium port: checks who asks, then passes everything to Appium on its private port.
const http = require('http');
const net = require('net');
const zlib = require('zlib');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function w3cError(message) {
  return JSON.stringify({ value: { error: 'unknown error', message, stacktrace: '' } });
}

function reply(res, code, message) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(w3cError(message));
}

function refuse(socket, code, message) {
  const body = w3cError(message);
  socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nContent-Type: application/json\r\n`
    + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

function forwardHeaders(req, port) {
  const headers = { ...req.headers, host: `127.0.0.1:${port}` };
  delete headers.origin;
  delete headers.expect;
  delete headers['proxy-connection'];
  delete headers['keep-alive'];
  return headers;
}

const isCors = (name) => name.toLowerCase().startsWith('access-control-');

// The guard let this Origin in, so its pages may read the answers. True if the preflight is answered.
function allowOrigin(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  res.setHeader('Vary', 'Origin');
  if (req.method !== 'OPTIONS') return false;
  res.writeHead(204, {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
    'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || 'Content-Type',
    'Access-Control-Max-Age': '600',
  });
  res.end();
  return true;
}

const HOLD_LIMIT = 1024 * 1024;

// Calls late() when limit passes without a new restart(). stop() while we do not wait for the client.
function idle(limit, late) {
  let timer;
  const stop = () => clearTimeout(timer);
  const restart = () => { stop(); timer = setTimeout(late, limit); };
  return { restart, stop };
}

// The whole request body, or what there is of it when it is too big to wait for. late() if it has not
// arrived in time; a client that goes away leaves nothing behind.
function readHeld(req, res, limit, done, late) {
  const chunks = [];
  let size = 0;
  const stop = () => {
    clearTimeout(timer);
    req.off('data', data);
    req.off('end', ended);
    res.off('close', stop);
  };
  const finish = (complete) => {
    stop();
    done(Buffer.concat(chunks), complete);
  };
  const data = (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    if (size > HOLD_LIMIT) { req.pause(); finish(false); }
  };
  const ended = () => finish(true);
  const timer = setTimeout(() => { stop(); late(); }, limit);
  req.on('data', data);
  req.on('end', ended);
  res.on('close', stop);
}

// The body as Appium will read it, for the rules. It is sent on as it came.
function unpacked(body, encoding) {
  const how = { gzip: zlib.gunzipSync, deflate: zlib.inflateSync, br: zlib.brotliDecompressSync }[String(encoding).toLowerCase()];
  if (!how) return body;
  try { return how(body, { maxOutputLength: 16 * HOLD_LIMIT }); } catch { return null; }
}

// The session of a BiDi socket, null if it names none; undefined for another socket, like a log stream.
function bidiSession(url) {
  try {
    const { pathname } = new URL(String(url).startsWith('/') ? `http://local${url}` : url);
    const m = pathname.match(/^\/bidi(?:\/([^/]+))?\/?$/i);
    return m ? (m[1] ? decodeURIComponent(m[1]) : null) : undefined;
  } catch { return undefined; }
}

// A hook that fails must not break the traffic.
const safe = (work) => { try { return work(); } catch { return null; } };

// The copies for the watcher. Its listeners stand beside the pipe and change nothing.
function copyTo(stream, take) {
  stream.on('data', (chunk) => safe(() => take(chunk)));
}

// Appium 4 has no "GET /session/<id>" any more, but the Inspector asks it when it opens a session by its id.
const OLD_SESSION = /^\/session\/[^/?]+$/;

// The session that a request ends, or null.
function endedSession(req) {
  const m = req.method === 'DELETE' && req.url.match(/^\/session\/([^/?]+)\/?(?:\?.*)?$/);
  return m ? safe(() => decodeURIComponent(m[1])) : null;
}

// The old answer, made of the new command. done(code, body)
function capabilitiesOf(port, path, done) {
  const up = http.get({ host: '127.0.0.1', port, path: `${path}/appium/capabilities`, agent: false }, (upRes) => {
    const chunks = [];
    upRes.on('data', (chunk) => chunks.push(chunk));
    upRes.on('error', () => {});
    upRes.on('close', () => {
      if (!upRes.complete) return done(502, w3cError('Appium server does not answer'));
      const body = Buffer.concat(chunks);
      if (upRes.statusCode !== 200) return done(upRes.statusCode, body);
      const value = safe(() => JSON.parse(body).value.capabilities);
      return value ? done(200, JSON.stringify({ value })) : done(502, w3cError('Appium gave no capabilities'));
    });
  });
  up.on('error', () => done(502, w3cError('Appium server does not answer')));
  return up;
}

// getPort returns Appium's private port, or null while it is not running.
// gate(req, res) says what to do with a request (see gate.js), and {seen: {sent, head, got, end}} gets
// copies of the exchange. where(id) is the platform of a session. bodyLimit is for the arrival of a held body,
// and for the longest pause of the client in the rest of a large one.
// closeSockets(p) of the server ends the open BiDi sockets of a phone that the user takes. Only those that go
// through here: a client that uses Appium's own webSocketUrl goes past the proxy, and nothing here stops it.
function createProxy({ guard, getPort, gate = () => null, locked = () => null, where = () => null, bodyLimit = 30000 }) {
  const bidi = new Map(); // the socket of a client -> its session id, or null
  const started = new Set(); // the sessions that a page (the Inspector) has started itself

  const server = http.createServer((req, res) => {
    if (!guard(req)) return reply(res, 403, 'Phone Lab: forbidden');
    const { origin } = req.headers;
    if (origin !== undefined && allowOrigin(req, res)) return;
    const port = getPort();
    if (!port) return reply(res, 502, 'Appium server is not running');
    // The Inspector ends its session when it is closed, also one of somebody else that it only looked at.
    const ended = origin !== undefined ? endedSession(req) : null;
    if (ended !== null && !started.has(ended)) {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('{"value":null}');
    }
    const refused = (message, code = 500) => { req.resume(); reply(res, code, message); };
    const lateBody = 'The body of the request did not arrive in time';
    const rule = safe(() => gate(req, res)) || {};
    if (rule.refuse) return refused(rule.refuse);
    const { seen, hold } = rule;
    if (seen) copyTo(req, seen.sent);
    const still = () => (rule.still ? safe(rule.still) : null);

    const forward = (held, complete) => {
      const headers = forwardHeaders(req, port);
      delete headers.connection;
      delete headers.upgrade;
      delete headers['http2-settings'];
      const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers, agent: false });
      let cut = false;
      // Nothing more goes to Appium: a body that has not ended is never run.
      const cutOff = (message, code = 500) => {
        cut = true;
        wait.stop();
        up.destroy();
        req.resume();
        if (res.headersSent) res.destroy();
        else reply(res, code, message);
      };
      // A body that stands still holds what was allowed when it began: not for long.
      const wait = idle(bodyLimit, () => {
        if (!res.headersSent) res.setHeader('Connection', 'close'); // Appium may have begun to answer
        cutOff(lateBody, 408);
      });
      // Appium is done with this request, however it came to that: what is still to come of the body is read
      // and thrown away, or a client that writes all before it reads waits for ever.
      const over = () => {
        wait.stop();
        if (req.readableEnded) return;
        cut = true;
        req.unpipe(up);
        req.resume();
        up.destroy();
      };
      up.on('close', over);
      up.on('response', (upRes) => {
        if (cut) return upRes.resume();
        if (upRes.statusCode === 405 && req.method === 'GET' && OLD_SESSION.test(req.url)) {
          upRes.resume();
          const asked = capabilitiesOf(port, req.url, (code, body) => {
            if (res.destroyed || res.headersSent) return;
            if (rule.answered) safe(() => rule.answered(code));
            res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(body);
          });
          res.on('close', () => asked.destroy());
          return;
        }
        const out = { ...upRes.headers };
        delete out.connection;
        delete out['keep-alive'];
        Object.keys(out).filter(isCors).forEach((name) => delete out[name]);
        if (origin !== undefined && out.vary) out.vary = `${out.vary}, Origin`;
        if (rule.answered) safe(() => rule.answered(upRes.statusCode));
        if (origin !== undefined && req.method === 'POST' && /^\/session\/?$/.test(req.url)) {
          const chunks = [];
          copyTo(upRes, (chunk) => chunks.push(chunk));
          upRes.on('end', () => safe(() => {
            const { sessionId } = JSON.parse(Buffer.concat(chunks)).value;
            if (typeof sessionId === 'string') started.add(sessionId);
          }));
        }
        res.writeHead(upRes.statusCode, out);
        res.flushHeaders();
        upRes.on('end', over); // a whole answer: nothing more of the body is wanted
        upRes.on('close', () => { if (!upRes.complete) res.destroy(); });
        if (seen) {
          safe(() => seen.head(upRes.statusCode, upRes.headers));
          copyTo(upRes, seen.got);
          upRes.on('end', () => safe(() => seen.end()));
        }
        upRes.pipe(res);
      });
      up.on('error', () => {
        if (cut) return;
        if (res.headersSent) res.destroy();
        else reply(res, 502, 'Appium server does not answer');
      });
      res.on('close', () => { wait.stop(); if (!res.writableFinished) up.destroy(); });
      if (!hold) return req.pipe(up);

      const passes = () => {
        const no = still();
        if (no) cutOff(no);
        return !no;
      };
      // Asked in the same tick as the bytes leave, so that nothing can come in between.
      const send = () => {
        if (res.destroyed || !passes()) return;
        const body = complete ? unpacked(held, req.headers['content-encoding']) : null;
        // Appium then keeps the body out of its log. Too large to read: it may type.
        if (safe(() => rule.sending && rule.sending(body)) || !complete) up.setHeader('X-Appium-Is-Sensitive', 'true');
        if (complete) return up.end(held);
        const more = () => {
          if (cut || res.destroyed) return;
          wait.restart();
          req.resume();
        };
        // While Appium is slow to take it, the client is not the one we wait for.
        const pass = (chunk) => {
          if (up.write(chunk)) return more();
          wait.stop();
          req.pause();
          up.once('drain', more);
        };
        req.on('data', (chunk) => { if (!cut && passes()) pass(chunk); });
        req.on('end', () => {
          wait.stop();
          if (!cut && passes()) up.end();
        });
        pass(held);
      };
      up.on('socket', (socket) => (socket.connecting ? socket.once('connect', send) : send()));
    };

    if (!hold) return forward(null, false);
    const late = () => {
      res.setHeader('Connection', 'close');
      refused(lateBody, 408);
    };
    readHeld(req, res, bodyLimit, (body, complete) => {
      const read = complete ? unpacked(body, req.headers['content-encoding']) : null;
      Promise.resolve().then(() => hold(read, complete)).catch(() => null).then((verdict) => {
        if (res.destroyed) return;
        if (verdict && verdict.refuse) return refused(verdict.refuse, verdict.code);
        const no = still();
        if (no) return refused(no);
        forward(body, complete);
      });
    }, late);
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!guard(req)) return refuse(socket, 403, 'Phone Lab: forbidden');
    // What goes over a socket is not looked at, so none is opened here while locked() gives a reason.
    const reason = locked();
    if (reason) return refuse(socket, 500, reason);
    const port = getPort();
    if (!port) return refuse(socket, 502, 'Appium server is not running');
    const sid = bidiSession(req.url);
    if (sid !== undefined) {
      bidi.set(socket, sid);
      socket.on('close', () => bidi.delete(socket));
    }
    const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: forwardHeaders(req, port), agent: false });
    up.on('upgrade', (upRes, upSocket, upHead) => {
      // Closed while Appium was answering: what the client had sent already stays here.
      if (socket.destroyed) return upSocket.destroy();
      let text = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}\r\n`;
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        if (!isCors(upRes.rawHeaders[i])) text += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(`${text}\r\n`);
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      upSocket.on('error', () => socket.destroy());
      upSocket.on('close', () => socket.destroy());
      socket.on('close', () => upSocket.destroy());
      upSocket.pipe(socket).pipe(upSocket);
    });
    up.on('response', (upRes) => { upRes.resume(); refuse(socket, upRes.statusCode, 'Upgrade refused'); });
    up.on('error', () => refuse(socket, 502, 'Appium server does not answer'));
    socket.on('close', () => up.destroy());
    up.end();
  });

  // Those of the phone, and those of a session that we do not know.
  server.closeSockets = (p) => {
    for (const [socket, sid] of bidi) {
      const of = sid ? where(sid) : null;
      if (of === null || of === p) socket.destroy();
    }
  };

  server.requestTimeout = 0; // long commands and uploads
  // Clients keep connections open between commands that are far apart.
  server.keepAliveTimeout = 600000;
  server.headersTimeout = 605000;
  // Anything else, like "Upgrade: h2c", is an ordinary request.
  server.shouldUpgradeCallback = (req) => String(req.headers.upgrade).toLowerCase() === 'websocket';
  return server;
}

module.exports = { createProxy, freePort };
