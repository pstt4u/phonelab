// The names of the apps of an iPhone by bundle ID: WebDriverAgent gives an empty name.
const { clean } = require('./util');

const EVERY = 60000;

// list(udid, done) gives done with [{bundleIdentifier, name}], or null if it failed.
function createAppNames({ list, now = Date.now, every = EVERY }) {
  const phones = new Map(); // udid -> {names, asked, busy}

  function phone(udid) {
    if (!phones.has(udid)) phones.set(udid, { names: new Map(), asked: -Infinity, busy: false });
    return phones.get(udid);
  }

  function refresh(udid) {
    const it = phone(udid);
    if (it.busy || now() - it.asked < every) return;
    it.busy = true;
    it.asked = now();
    list(udid, (apps) => {
      it.busy = false;
      for (const app of Array.isArray(apps) ? apps : []) {
        if (app && typeof app.bundleIdentifier === 'string' && typeof app.name === 'string' && app.name) {
          it.names.set(app.bundleIdentifier, clean(app.name));
        }
      }
    });
  }

  // Never empty: a system app that is not in the list gets the last part of its bundle ID.
  function name(udid, id) {
    const found = udid ? phone(udid).names.get(id) : null;
    if (found) return found;
    if (udid) refresh(udid);
    return clean(String(id).split('.').filter(Boolean).pop() || id);
  }

  // The real name, or '' while only the bundle ID is known.
  const real = (udid, id) => (udid && phone(udid).names.get(id)) || '';

  return { name, real, refresh };
}

module.exports = { createAppNames };
