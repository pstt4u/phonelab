// The live screen as a multipart picture stream. One source per phone, only while somebody watches.
const http = require('http');

const BOUNDARY = 'frame';
const FRAME_LIMIT = 16 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = (data) => !!data && data.subarray(0, PNG.length).equals(PNG);
const FRESH = 3000; // an older picture says nothing about the screen now

// The orientation tag of the Exif block of a JPEG, or 0.
function exifOrientation(data) {
  if (data.toString('latin1', 0, 6) !== 'Exif\0\0') return 0;
  const tiff = data.subarray(6);
  const little = tiff.toString('latin1', 0, 2) === 'II';
  const short = (at) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const first = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  for (let i = 0; i < short(first); i += 1) if (short(first + 2 + i * 12) === 0x0112) return short(first + 10 + i * 12);
  return 0;
}

// {key, landscape} of a picture as it is shown, or null if it does not tell how it is turned. A PNG of
// screencap is turned itself. WebDriverAgent sends a portrait JPEG and the turn in its Exif tag.
function orientationOf(data) {
  try {
    if (isPng(data)) {
      const width = data.readUInt32BE(16);
      const height = data.readUInt32BE(20);
      return { key: `${width}x${height}`, landscape: width > height };
    }
    let turn = 0;
    for (let at = 2; data[0] === 0xff && data[1] === 0xd8 && data[at] === 0xff; at += 2 + data.readUInt16BE(at + 2)) {
      const marker = data[at + 1];
      if (marker === 0xe1) turn = turn || exifOrientation(data.subarray(at + 4, at + 2 + data.readUInt16BE(at + 2)));
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        const height = data.readUInt16BE(at + 5);
        const width = data.readUInt16BE(at + 7);
        return turn ? { key: `${width}x${height}:${turn}`, landscape: turn >= 5 ? height > width : width > height } : null;
      }
    }
  } catch {}
  return null;
}

// WebDriverAgent sends "Content-Length" before every picture.
function mjpegSource({ port, silent = 10000 }) {
  return (frame, end) => {
    let buffer = Buffer.alloc(0);
    let length = null;
    let over = false;
    const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
      res.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (!over) {
          if (length === null) {
            const at = buffer.indexOf('\r\n\r\n');
            if (at < 0) break;
            const m = buffer.toString('latin1', 0, at).match(/content-length:\s*(\d+)/i);
            buffer = buffer.subarray(at + 4);
            if (m) length = Number(m[1]);
            continue;
          }
          if (length > FRAME_LIMIT) return stop(true);
          if (buffer.length < length) break;
          const picture = Buffer.from(buffer.subarray(0, length));
          buffer = buffer.subarray(length);
          length = null;
          frame(picture, 'image/jpeg');
        }
        if (buffer.length > FRAME_LIMIT) stop(true);
      });
      res.on('error', () => stop(true));
      res.on('close', () => stop(true));
    });
    function stop(tell) {
      if (over) return;
      over = true;
      req.destroy();
      if (tell) end();
    }
    req.setTimeout(silent, () => stop(true));
    req.on('error', () => stop(true));
    return () => stop(false);
  };
}

// run(done) takes one screenshot and returns the child process.
function shotSource({ run, pause = 200, fails = 3 }) {
  return (frame, end) => {
    let over = false;
    let child = null;
    let timer = null;
    let failed = 0;
    const next = () => {
      child = run((err, png) => {
        child = null;
        if (over) return;
        if (!err && isPng(png)) {
          failed = 0;
          frame(png, 'image/png');
        } else failed += 1;
        if (failed >= fails) { over = true; return end(); }
        timer = setTimeout(next, pause);
      });
    };
    next();
    return () => {
      over = true;
      clearTimeout(timer);
      if (child) child.kill('SIGKILL');
    };
  };
}

function createScreen({ sources }) {
  const hubs = {};

  function refuse(res) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end('{"error":"failed","message":"the screen is not available"}');
  }

  // A viewer that has not taken the last picture yet misses this one.
  function send(res, picture, type) {
    if (res.destroyed || res.writableNeedDrain) return;
    if (!res.headersSent) res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`, 'Cache-Control': 'no-store' });
    res.write(`--${BOUNDARY}\r\nContent-Type: ${type}\r\nContent-Length: ${picture.length}\r\n\r\n`);
    res.write(picture);
    res.write('\r\n');
  }

  function drop(p) {
    const hub = hubs[p];
    delete hubs[p];
    hub.stop();
    return hub;
  }

  function end(p) {
    if (!hubs[p]) return;
    for (const res of drop(p).viewers) if (res.headersSent) res.end(); else refuse(res);
  }

  function view(p, res) {
    let hub = hubs[p];
    if (hub) {
      hub.viewers.add(res);
      if (hub.last) send(res, ...hub.last);
    } else {
      hub = { viewers: new Set([res]), last: null, stop: () => {} };
      hubs[p] = hub;
      hub.stop = sources[p]((picture, type) => {
        if (hubs[p] !== hub) return;
        hub.last = [picture, type];
        hub.at = Date.now();
        for (const viewer of hub.viewers) send(viewer, picture, type);
      }, () => { if (hubs[p] === hub) end(p); });
    }
    res.on('close', () => {
      hub.viewers.delete(res);
      if (hubs[p] === hub && !hub.viewers.size) drop(p);
    });
  }

  const orientation = (p) => (hubs[p] && hubs[p].last && Date.now() - hubs[p].at < FRESH ? orientationOf(hubs[p].last[0]) : null);

  return { view, end, refuse, orientation, endAll: () => Object.keys(hubs).forEach(end), watching: (p) => (hubs[p] ? hubs[p].viewers.size : 0) };
}

module.exports = { createScreen, mjpegSource, shotSource, isPng, orientationOf };
