// Which Android phone to work with, from the list that adb gives.
const { clean } = require('./util');

const FAILS_LIMIT = 3;

// A ready phone beats another one, and the phone already in use beats another one of the same kind.
function pickAndroid(text, currentSerial) {
  const rank = (one) => (one.state === 'device' ? 2 : 0) + (one.serial === currentSerial ? 1 : 0);
  let found = null;
  for (const line of String(text).split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const [serial, state] = parts;
    const model = (parts.find((p) => p.startsWith('model:')) || '').slice(6).replace(/_/g, ' ');
    const candidate = { serial, state, name: clean(model || serial) };
    if (!found || rank(candidate) > rank(found)) found = candidate;
  }
  return found;
}

const NONE = { name: null, serial: null, os: null, state: null };

// list(done) gives done(err, text) of "adb devices -l". adb hiccups: the last state stays
// until the third bad answer in a row. A missing adb is told at once.
function createAndroidCheck({ list, apply }) {
  let last = { ...NONE };
  let busy = false;
  let fails = 0;
  return () => {
    if (busy) return;
    busy = true;
    list((err, text) => {
      busy = false;
      const found = err ? null : pickAndroid(text, last.serial);
      fails = found ? 0 : fails + 1;
      if (found) last = { os: null, ...found };
      else if (err && err.code === 'ENOENT') last = { ...NONE, state: 'no-adb' };
      else if (fails >= FAILS_LIMIT) last = { ...NONE, state: err ? 'no-adb' : null };
      apply({ ...last, checkedAt: new Date().toISOString() });
    });
  };
}

module.exports = { pickAndroid, createAndroidCheck };
