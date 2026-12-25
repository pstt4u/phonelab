const test = require('node:test');
const assert = require('node:assert');
const { iphoneSetup, seenIphone, xcodeTeams, xcodeAccount, newBundle, signFailure } = require('../lib/setup.js');

const TEAM = { id: 'ABCDE12345', name: 'Me', free: true };
const GOOD = { tools: { xcode: 'ok', project: true, iproxy: true, syslog: true }, phone: { paired: true, cabled: true, devMode: true },
  teams: [TEAM], signing: { running: false, failed: null }, bundle: 'com.x', link: { state: 'ready', reason: null } };
const at = (facts) => { const s = iphoneSetup({ ...GOOD, ...facts }); return s.now ? `${s.now.id} ${s.now.who} ${s.now.reason}` : 'done'; };

test('each fact leads to its step', () => {
  const tools = (x) => ({ tools: { ...GOOD.tools, ...x } });
  const phone = (x) => ({ phone: { ...GOOD.phone, ...x } });
  const first = { bundle: null, link: { state: 'off', reason: 'no-wda' } };
  const table = [
    [{}, 'done'],
    [{ tools: null }, 'tools mac checking'],
    [tools({ xcode: 'none' }), 'tools user no-xcode'], [tools({ xcode: 'license' }), 'tools user xcode-license'],
    [tools({ project: false }), 'tools user install'], [tools({ iproxy: false }), 'tools user install'], [tools({ syslog: false }), 'tools user install'],
    [{ phone: null }, 'cable user no-phone'], [phone({ paired: false }), 'cable user not-paired'], [phone({ cabled: false }), 'cable user wifi'],
    [phone({ devMode: false }), 'devmode user devmode'], [phone({ devMode: null }), 'done'],
    [first, 'sign user sign-ready'], [{ ...first, teams: null }, 'sign mac checking'], [{ ...first, teams: [] }, 'sign user no-account'],
    [{ ...first, teams: [], account: true }, 'sign user no-team'], [{ ...first, account: true }, 'sign user sign-ready'],
    [{ ...first, signing: { running: true, failed: null } }, 'sign mac signing'], [{ ...first, signing: { running: false, failed: 'limit' } }, 'sign user sign-limit'],
    [{ ...first, teams: [TEAM, { ...TEAM, id: 'B' }] }, 'sign user choose-team'], [{ ...first, teams: [TEAM, { ...TEAM, id: 'B' }], signing: { running: false, failed: 'account' } }, 'sign user sign-account'],
    [{ link: { state: 'failed', reason: 'port-busy' } }, 'trust user port-busy'],
    [{ link: { state: 'failed', reason: 'not-installed' } }, 'sign user sign-ready'], [{ link: { state: 'failed', reason: 'expired' } }, 'sign user sign-ready'],
    [{ link: { state: 'starting', reason: null } }, 'trust mac starting'], [{ link: { state: 'failed', reason: 'untrusted' } }, 'trust user untrusted'],
    [{ link: { state: 'failed', reason: 'locked' } }, 'trust user locked'], [{ link: { state: 'failed', reason: 'timeout' } }, 'trust user link'],
    [{ link: { state: 'ready', reason: 'busy' } }, 'done'], [{ link: { state: 'off', reason: 'busy' } }, 'trust user link'],
  ];
  for (const [facts, want] of table) assert.strictEqual(at(facts), want, JSON.stringify(facts));
});

test('one step is current, those before are done, those after wait', () => {
  const s = iphoneSetup({ ...GOOD, phone: { ...GOOD.phone, devMode: false } });
  assert.deepStrictEqual(s.steps.map((x) => x.state), ['done', 'done', 'now', 'next', 'next']);
});

test('the phone to set up: on the cable first, also without trust; simulators and phones that are away do not count', () => {
  const d = (udid, conn, mode, hw = {}) => ({ hardwareProperties: { platform: 'iOS', reality: 'physical', udid, ...hw }, connectionProperties: conn, deviceProperties: { developerModeStatus: mode } });
  const wifi = d('W', { transportType: 'localNetwork', pairingState: 'paired' }, 'enabled');
  const cable = d('C', { transportType: 'wired', pairingState: 'unpaired' });
  assert.deepStrictEqual(seenIphone([wifi, cable], 'W'), { udid: 'C', paired: false, cabled: true, near: true, devMode: null });
  assert.strictEqual(seenIphone([wifi]).devMode, true);
  assert.strictEqual(seenIphone([d('A', { pairingState: 'paired' }), d('S', { transportType: 'sameMachine' }, null, { reality: 'simulated' })]), null);
  assert.strictEqual(seenIphone(null), null);
});

test('teams of Xcode: no mail in them, each once', () => {
  const x = { teamID: 'ABCDE12345', teamName: 'Me', isFreeProvisioningTeam: 1 };
  const teams = xcodeTeams(JSON.stringify({ 'a@b.c': [x, x, { teamID: 'x; rm' }], other: null }));
  assert.deepStrictEqual(teams, [TEAM]);
  for (const bad of ['', 'null', '[]', '{"a":1}']) assert.deepStrictEqual(xcodeTeams(bad), []);
});

test('an Apple ID in Xcode is seen also without its teams', () => {
  assert.strictEqual(xcodeAccount('{"IDE.Identifiers.Prod":[{"identifier":"A8B1"}]}'), true);
  for (const none of ['', 'null', '{}', '{"IDE.Identifiers.Prod":[]}', '{"a":1}']) assert.strictEqual(xcodeAccount(none), false, none);
});

test('an own id of the helper app, and why a signing failed', () => {
  assert.match(newBundle(), /^com\.phonelab\.u[0-9a-f]{10}\.WebDriverAgentRunner$/);
  assert.notStrictEqual(newBundle(), newBundle());
  for (const [line, why] of [['error: No Accounts: Add a new account in Accounts settings.', 'account'], ['errSecInternalComponent', 'keychain'],
    ['You have not agreed to the Xcode license agreements', 'license'], ['Your maximum App ID limit has been reached', 'limit'],
    ['iOS 27.3 is not installed. Please download it', 'platform'], ['Developer Mode disabled', 'devmode'], ['Unlock iPhone to Continue', 'locked'], ['Your account has reached the maximum number of certificates.', 'certs'], [`Device "x" isn't registered in your developer account`, 'device'],
    ['Developer Mode is turned off on the device', 'devmode'], ['x is locked, waiting for unlock', 'locked'], ['Communication with Apple failed', 'offline'], ['** BUILD FAILED **', 'other']]) assert.strictEqual(signFailure(line), why, line);
});
