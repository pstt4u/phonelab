const test = require('node:test');
const assert = require('node:assert');
const { pickIphone, createIphoneCheck } = require('../lib/iphone');

const phone = (udid, transport, more = {}) => ({
  connectionProperties: { pairingState: 'paired', ...(transport ? { transportType: transport } : {}), ...more },
  deviceProperties: { name: udid, osVersionNumber: '27' },
  hardwareProperties: { platform: 'iOS', reality: 'physical', udid },
});
const wired = (udid) => phone(udid, 'wired');
const wifi = (udid) => phone(udid, 'localNetwork');
const off = (udid) => phone(udid, null);

test('cable first, then the phone in use, then anything paired', () => {
  const pick = (list, current) => { const p = pickIphone(list, current); return p && `${p.udid} ${p.connected}`; };
  assert.strictEqual(pick([wifi('W'), wired('C')], null), 'C true');
  assert.strictEqual(pick([wifi('W'), wired('C')], 'W'), 'C true');
  assert.strictEqual(pick([wired('A'), wired('B')], 'B'), 'B true');
  assert.strictEqual(pick([off('X'), wifi('A'), wifi('B')], 'B'), 'B true');
  assert.strictEqual(pick([off('X'), wifi('A')], 'X'), 'A true');
  assert.strictEqual(pick([off('X'), off('Y')], 'Y'), 'Y false');
  const stranger = { ...off('S'), connectionProperties: { pairingState: 'unpaired' } };
  assert.strictEqual(pick([stranger, off('Y')], null), 'Y false');
  assert.strictEqual(pick([stranger], null), null);
  assert.strictEqual(pick([], 'Y'), null);
});

test('checks never overlap, and a failed one does not lose the phone at once', () => {
  const calls = [];
  let device;
  const check = createIphoneCheck({ list: (done) => calls.push(done), apply: (d) => { device = d; } });
  check();
  check();
  assert.strictEqual(calls.length, 1);
  calls.shift()([wired('B'), wired('A')]);
  assert.strictEqual(device.udid, 'B');
  const run = (result) => { check(); calls.shift()(result); };
  run([wired('A'), wired('B')]);
  assert.strictEqual(device.udid, 'B');
  run(null);
  run(null);
  assert.strictEqual(device.connected, true);
  run([wired('B')]);
  run(null);
  run(null);
  assert.strictEqual(device.connected, true, 'the count starts over after a good check');
  run(null);
  assert.strictEqual(device.connected, false);
  assert.strictEqual(device.udid, 'B');
  run([]);
  assert.strictEqual(device.udid, null);
});
