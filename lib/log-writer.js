// Writing logs. A log that cannot be written (full disk, no rights) must never stop the server.
const fs = require('fs');

function safely(work) {
  try { work(); } catch {}
}

const appendLog = (file, text) => safely(() => fs.appendFileSync(file, text));
const writeLogFile = (file, text) => safely(() => fs.writeFileSync(file, text));

// The stdio of a child that writes to a log file.
function childOutput(file) {
  try { return fs.openSync(file, 'a'); } catch { return 'ignore'; }
}

const closeOutput = (out) => { if (typeof out === 'number') safely(() => fs.closeSync(out)); };

// The previous files of a log, the oldest first, and the log itself.
const logFiles = (file, keep = 1) => [...Array.from({ length: keep }, (_, i) => `${file}.${keep - i}`), file];

// Appends without blocking, and keeps previous files when it grows too big. head() gives the first lines
// of the file that follows a full one.
function createLogWriter(file, max = 50 * 1024 * 1024, keep = 1, head = () => '') {
  let out = null;
  let size = 0;

  // Was the last line written to its end? A server that was killed, or a full disk, may have torn it.
  function torn(fd) {
    const last = Buffer.alloc(1);
    return size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
  }

  function open() {
    // Opened at once, so that a rename right after cannot miss it.
    const fd = fs.openSync(file, 'a+');
    size = fs.fstatSync(fd).size;
    // What is written next starts on a line of its own.
    if (torn(fd)) size += fs.writeSync(fd, '\n');
    const stream = fs.createWriteStream(null, { fd });
    stream.on('error', () => { if (out === stream) out = null; });
    out = stream;
  }

  function close() {
    if (!out) return Promise.resolve();
    const old = out;
    out = null;
    return new Promise((resolve) => {
      old.once('close', resolve);
      old.end();
    });
  }

  // data must end with a line end: a line is never split between two files.
  function write(data) {
    safely(() => {
      const length = Buffer.byteLength(data);
      if (!out) open();
      // The panel may have emptied the file.
      if (size && size + length > max) {
        close();
        const files = logFiles(file, keep);
        for (let i = 1; i < files.length; i += 1) safely(() => fs.renameSync(files[i], files[i - 1]));
        open();
        const first = head();
        if (first) { size += Buffer.byteLength(first); out.write(first); }
      }
      size += length;
      out.write(data);
    });
  }

  return { write, close };
}

// Gives whole lines, however the chunks were cut. A line without an end is cut off at limit bytes.
function lineSplitter(onLines, limit = 1024 * 1024) {
  let rest = [];
  let held = 0;
  const flush = (tail) => {
    const text = Buffer.concat([...rest, tail]).toString('utf8');
    rest = [];
    held = 0;
    onLines(text.split('\n'));
  };
  const push = (chunk) => {
    const at = chunk.lastIndexOf(10);
    const after = Buffer.from(chunk.subarray(at + 1));
    if (at >= 0) flush(chunk.subarray(0, at));
    if (!after.length) return;
    rest.push(after);
    held += after.length;
    if (held > limit) flush(Buffer.alloc(0));
  };
  return { push, end: () => { if (held) flush(Buffer.alloc(0)); } };
}

module.exports = { createLogWriter, logFiles, lineSplitter, appendLog, writeLogFile, childOutput, closeOutput };
