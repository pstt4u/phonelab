// Which iPhone to work with, from the list that devicectl gives.
const FAILS_LIMIT = 3;

function describe(d) {
  if (!d) return null;
  const hw = d.hardwareProperties || {};
  const props = d.deviceProperties || {};
  const conn = d.connectionProperties || {};
  if (hw.platform !== 'iOS' || hw.reality !== 'physical' || !hw.udid) return null;
  const paired = conn.pairingState === 'paired';
  const connected = paired && (!!conn.transportType || conn.tunnelState === 'connected');
  return { name: props.name, os: props.osVersionNumber, udid: hw.udid, paired, connected, transport: conn.transportType || null };
}

// The cable beats Wi-Fi, and the phone already in use beats another one of the same kind.
function pickIphone(list, currentUdid) {
  const phones = list.map(describe).filter(Boolean);
  const cabled = (p) => p.connected && p.transport !== 'localNetwork';
  const current = (p) => p.udid === currentUdid;
  const found = phones.find((p) => current(p) && cabled(p)) || phones.find(cabled)
    || phones.find((p) => current(p) && p.connected) || phones.find((p) => p.connected)
    || phones.find((p) => current(p) && p.paired) || phones.find((p) => p.paired);
  if (!found) return null;
  const { paired, ...phone } = found;
  return phone;
}

const NONE = { name: null, udid: null, os: null, connected: false };

// list(done) calls done with the devices, or null if the check failed. A failed check is not a lost phone.
function createIphoneCheck({ list, apply }) {
  let device = { ...NONE, checkedAt: null };
  let busy = false;
  let fails = 0;
  return () => {
    if (busy) return;
    busy = true;
    list((devices) => {
      busy = false;
      const checkedAt = new Date().toISOString();
      if (Array.isArray(devices)) {
        fails = 0;
        device = { ...(pickIphone(devices, device.udid) || NONE), checkedAt };
      } else {
        fails += 1;
        device = { ...device, connected: device.connected && fails < FAILS_LIMIT, checkedAt };
      }
      apply(device);
    });
  };
}

module.exports = { pickIphone, createIphoneCheck };
