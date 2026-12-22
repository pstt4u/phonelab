// The public Appium port: checks who asks, then passes everything to Appium on its private port.
const http = require('http');
const net = require('net');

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

// The whole request body, or what there is of it when it is too big to wait for.
function readHeld(req, done) {
  const chunks = [];
  let size = 0;
  const finish = (complete) => {
    req.off('data', data);
    req.off('end', ended);
    done(Buffer.concat(chunks), complete);
  };
  const data = (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    if (size > HOLD_LIMIT) { req.pause(); finish(false); }
  };
  const ended = () => finish(true);
  req.on('data', data);
  req.on('end', ended);
}

// A hook that fails must not break the traffic.
const safe = (work) => { try { return work(); } catch { return null; } };

// The copies for the watcher. Its listeners stand beside the pipe and change nothing.
function copyTo(stream, take) {
  stream.on('data', (chunk) => safe(() => take(chunk)));
}

// getPort returns Appium's private port, or null while it is not running.
// gate(req, res) may answer {refuse: message}, or {hold: (body) => verdict or a promise of it}, and
// {seen: {sent, head, got, end}} to get copies of the exchange.
function createProxy({ guard, getPort, gate = () => null, locked = () => null }) {
  const server = http.createServer((req, res) => {
    if (!guard(req)) return reply(res, 403, 'Phone Lab: forbidden');
    const { origin } = req.headers;
    if (origin !== undefined && allowOrigin(req, res)) return;
    const port = getPort();
    if (!port) return reply(res, 502, 'Appium server is not running');
    const refused = (message) => { req.resume(); reply(res, 500, message); };
    const rule = safe(() => gate(req, res)) || {};
    if (rule.refuse) return refused(rule.refuse);
    const { seen, hold } = rule;
    if (seen) copyTo(req, seen.sent);

    const forward = (held, complete) => {
      const headers = forwardHeaders(req, port);
      delete headers.connection;
      delete headers.upgrade;
      delete headers['http2-settings'];
      const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers, agent: false });
      up.on('response', (upRes) => {
        const out = { ...upRes.headers };
        delete out.connection;
        delete out['keep-alive'];
        Object.keys(out).filter(isCors).forEach((name) => delete out[name]);
        if (origin !== undefined && out.vary) out.vary = `${out.vary}, Origin`;
        res.writeHead(upRes.statusCode, out);
        res.flushHeaders();
        upRes.on('close', () => { if (!upRes.complete) res.destroy(); });
        if (seen) {
          safe(() => seen.head(upRes.statusCode, upRes.headers));
          copyTo(upRes, seen.got);
          upRes.on('end', () => safe(() => seen.end()));
        }
        upRes.pipe(res);
      });
      up.on('error', () => {
        if (res.headersSent) res.destroy();
        else reply(res, 502, 'Appium server does not answer');
      });
      res.on('close', () => { if (!res.writableFinished) up.destroy(); });
      if (held && held.length) up.write(held);
      if (complete) up.end();
      else req.pipe(up);
    };

    if (!hold) return forward(null, false);
    readHeld(req, (body, complete) => {
      Promise.resolve().then(() => hold(complete ? body : null)).catch(() => null).then((verdict) => {
        if (res.destroyed) return;
        if (verdict && verdict.refuse) return refused(verdict.refuse);
        forward(body, complete);
      });
    });
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!guard(req)) return refuse(socket, 403, 'Phone Lab: forbidden');
    // What goes over a socket is not looked at, so none is opened while locked() gives a reason.
    const reason = locked();
    if (reason) return refuse(socket, 500, reason);
    const port = getPort();
    if (!port) return refuse(socket, 502, 'Appium server is not running');
    const up = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: forwardHeaders(req, port), agent: false });
    up.on('upgrade', (upRes, upSocket, upHead) => {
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

  server.requestTimeout = 0; // long commands and uploads
  // Clients keep connections open between commands that are far apart.
  server.keepAliveTimeout = 600000;
  server.headersTimeout = 605000;
  // Anything else, like "Upgrade: h2c", is an ordinary request.
  server.shouldUpgradeCallback = (req) => String(req.headers.upgrade).toLowerCase() === 'websocket';
  return server;
}

module.exports = { createProxy, freePort };
