// What the page shows for each phone, and whether the user let it go.
const PLATFORMS = ['ios', 'android'];
const IOS_FAILS = ['locked', 'not-installed', 'untrusted', 'expired', 'other', 'timeout', 'port-busy', 'no-iproxy', 'iproxy-broken'];

const is = (state, reason = null) => ({ state, reason });

function iosState({ wanted, device, wdaBundleId, link: found, renewing }) {
  // Until its next tick the link may still lead to the phone that was here before: it counts as off.
  const link = found.udid && found.udid !== device.udid ? { state: 'off', reason: null } : found;
  if (!wanted) return is('released');
  if (!device.checkedAt) return is('connecting');
  if (!device.connected) return is('none');
  if (device.transport === 'localNetwork') return is('attention', 'wifi');
  if (!wdaBundleId) return is('attention', 'no-wda');
  if (renewing) return is('connecting');
  if (link.state === 'failed' && IOS_FAILS.includes(link.reason)) return is('failed', link.reason);
  if (link.reason === 'busy') return is('ready', 'busy');
  if (link.state === 'ready') return is('ready');
  return is('connecting');
}

function androidState({ wanted, android }) {
  if (!wanted) return is('released');
  if (!android.checkedAt) return is('connecting');
  if (android.state === 'no-adb') return is('attention', 'no-adb');
  if (!android.state) return is('none');
  if (android.state === 'device') return is('ready');
  return is('attention', android.state === 'unauthorized' ? 'unauthorized' : 'offline');
}

// Is the phone on the cable? null: we cannot know right now.
const iosPresent = (device) => (device.checkedAt ? !!device.connected && device.transport !== 'localNetwork' : null);
const androidPresent = (android) => (!android.checkedAt || android.state === 'no-adb' ? null : !!android.state);

// A phone is wanted until Disconnect. Connect, or plugging the cable in again, wants it back.
function createWanted() {
  const phones = {};
  for (const p of PLATFORMS) phones[p] = { wanted: false, gone: false };
  return {
    want(p) { phones[p] = { wanted: true, gone: false }; },
    release(p) { phones[p] = { wanted: false, gone: false }; },
    is: (p) => phones[p].wanted,
    any: () => PLATFORMS.some((p) => phones[p].wanted),
    // True if the cable came back and the phone is wanted again.
    present(p, present) {
      const phone = phones[p];
      if (phone.wanted || present === null) return false;
      if (!present) phone.gone = true;
      else if (phone.gone) {
        phones[p] = { wanted: true, gone: false };
        return true;
      }
      return false;
    },
  };
}

module.exports = { iosState, androidState, iosPresent, androidPresent, createWanted };
