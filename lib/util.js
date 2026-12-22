// Small helpers shared by the modules.
const http = require('http');

// Control and direction-changing characters: names and messages of others are data, not layout.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g;

// Odd JSON of others must not throw: an object may carry its own "toString".
function plain(value) {
  try { return String(value == null ? '' : value); } catch { return ''; }
}

function clean(value, max = 80) {
  const text = plain(value).slice(0, max * 4).replace(UNSAFE, ' ').replace(/ {2,}/g, ' ').trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

// A number from JSON of others, or 0.
const number = (value) => (typeof value === 'number' || typeof value === 'string' ? Number(value) || 0 : 0);

// The device that capabilities name, or null.
function udidOf(caps) {
  if (!caps || typeof caps !== 'object') return null;
  const found = [caps.deviceUDID, caps.udid, caps['appium:udid'], caps['appium:deviceUDID']]
    .find((value) => typeof value === 'string' && value && value !== 'auto');
  return found || null;
}

function platformOfName(name) {
  if (typeof name !== 'string') return null;
  if (/^ios$/i.test(name)) return 'ios';
  if (/^android$/i.test(name)) return 'android';
  return null;
}

// {code, value} of a JSON answer, or null. The limit is for the whole exchange, not for silence.
function requestJson({ port, method = 'GET', path, body, timeout = 8000, headers = {}, max = 64 * 1024 * 1024 }) {
  return new Promise((resolve) => {
    if (!port) return resolve(null);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false,
      headers: data ? { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : headers });
    const timer = setTimeout(() => { done(null); req.destroy(); }, timeout);
    function done(result) { clearTimeout(timer); resolve(result); }
    req.on('error', () => done(null));
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > max) { done(null); req.destroy(); } else chunks.push(c);
      });
      res.on('error', () => done(null));
      res.on('close', () => done(null));
      res.on('end', () => {
        try { done({ code: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString('utf8')).value }); } catch { done(null); }
      });
    });
    req.end(data);
  });
}

module.exports = { clean, plain, number, udidOf, platformOfName, requestJson };
