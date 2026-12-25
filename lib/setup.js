// The first setup of an iPhone: which step it is at, from what is seen. Nothing is remembered as done:
// a step is done while the facts say so, so a pulled cable leads back to the cable by itself.
const crypto = require('crypto');

const STEPS = ['tools', 'cable', 'devmode', 'sign', 'trust'];

// tools: { xcode: ok | none | license, project, iproxy, syslog }, or null while it is not known;
// phone: from seenIphone(); teams: a list, or null; account: Xcode has an Apple ID; signing: { running, failed: null or a reason };
// bundle: the id of the signed helper app, or null; link: { state, reason } of the phone link.
function iphoneSetup({ tools, phone, teams, account, signing, bundle, link }) {
  const wait = (reason) => ({ who: 'mac', reason });
  const ask = (reason) => ({ who: 'user', reason });
  const left = {
    tools() {
      if (!tools) return wait('checking');
      if (tools.xcode !== 'ok') return ask(tools.xcode === 'license' ? 'xcode-license' : 'no-xcode');
      if (!tools.project || !tools.iproxy || !tools.syslog) return ask('install');
      return null;
    },
    cable() {
      if (!phone) return ask('no-phone');
      if (!phone.paired) return ask('not-paired');
      return phone.cabled ? null : ask('wifi');
    },
    // Not known (null) does not stop: the installation would say it.
    devmode: () => (phone.devMode === false ? ask('devmode') : null),
    sign() {
      if (signing.running) return wait('signing');
      if (bundle && !['not-installed', 'expired'].includes(link.reason)) return null;
      if (!teams) return wait('checking');
      // Xcode writes the teams of a new Apple ID only when a project is opened (seen with 27.3).
      if (!teams.length) return ask(account ? 'no-team' : 'no-account');
      if (signing.failed) return ask(`sign-${signing.failed}`);
      return ask(teams.length > 1 ? 'choose-team' : 'sign-ready');
    },
    trust() {
      if (link.state === 'ready') return null;
      return link.state === 'failed' || link.reason === 'busy' ? ask(['untrusted', 'locked', 'port-busy', 'no-iproxy', 'iproxy-broken'].includes(link.reason) ? link.reason : 'link') : wait('starting');
    },
  };
  let now = null;
  const steps = STEPS.map((id) => {
    if (now) return { id, state: 'next' };
    const todo = left[id]();
    if (!todo) return { id, state: 'done' };
    now = { id, ...todo };
    return { id, state: 'now' };
  });
  return { steps, now, done: !now };
}

// The iPhone to set up, from the list of devicectl: also one that does not trust this Mac yet.
function seenIphone(list, udid) {
  const phones = (list || []).filter((d) => d && d.hardwareProperties && d.hardwareProperties.platform === 'iOS' && d.hardwareProperties.reality === 'physical')
    .map((d) => {
      const conn = d.connectionProperties || {};
      const mode = (d.deviceProperties || {}).developerModeStatus;
      const paired = conn.pairingState === 'paired';
      return { udid: d.hardwareProperties.udid || null, paired, cabled: conn.transportType === 'wired',
        near: !!conn.transportType, devMode: mode === 'enabled' ? true : mode === 'disabled' ? false : null };
    }).filter((p) => p.near);
  return phones.find((p) => p.cabled && p.udid === udid) || phones.find((p) => p.cabled) || phones.find((p) => p.udid === udid) || phones[0] || null;
}

// The teams of the Apple IDs in Xcode: { mail: [{ teamID, teamName, isFreeProvisioningTeam }] }. The mail goes nowhere.
function xcodeTeams(json) {
  let all;
  try { all = JSON.parse(json); } catch { return []; }
  const teams = new Map();
  for (const list of Object.values(all && typeof all === 'object' ? all : {})) {
    for (const x of Array.isArray(list) ? list : []) {
      if (x && /^[A-Z0-9]{10}$/.test(x.teamID)) teams.set(x.teamID, { id: x.teamID, name: String(x.teamName || x.teamID).replace(/\S+@\S+/g, '…'), free: !!Number(x.isFreeProvisioningTeam) });
    }
  }
  return [...teams.values()];
}

// Whether Xcode has an Apple ID at all: { "IDE.Identifiers.Prod": [{ identifier }] }.
function xcodeAccount(json) {
  try { return Object.values(JSON.parse(json) || {}).some((list) => Array.isArray(list) && list.length > 0); } catch { return false; }
}

// Apple takes an id only once in the world, and a free Apple ID gets few of them in a week: made once, then kept.
const newBundle = () => `com.phonelab.u${crypto.randomBytes(5).toString('hex')}.WebDriverAgentRunner`;

// Why the signing failed, by what xcodebuild and devicectl wrote. The first that fits.
const WHY = [
  ['license', /agreed to the Xcode license/i],
  ['locked', /device (?:is|was) (?:pass(?:code|word)[- ]protected|locked)|is locked, waiting for unlock|unlock (?:the device|iphone|.{1,60} to continue)/i],
  ['devmode', /developer mode (?:is )?(?:disabled|turned off)|enable developer mode/i],
  ['platform', /iOS [\d.]+ (?:Platform )?(?:is )?not installed|platform.{0,40}not installed/i],
  ['certs', /maximum number of certificates/i],
  ['device', /isn't registered in your developer account|maximum number of registered|has no devices/i],
  ['limit', /maximum (?:number of )?(?:app ids?|apps)|maximum app id limit|app id limit/i],
  ['account', /no accounts?\b|session has expired|unable to log in|sign in (?:with|to) your|authentication failed/i],
  ['keychain', /errSec(?:InternalComponent|AuthFailed)|user interaction is not allowed|user canceled/i],
  ['offline', /internet connection appears to be offline|communication with apple failed|could not connect to the server|network connection was lost/i],
];
const signFailure = (log) => (WHY.find(([, re]) => re.test(log)) || ['other'])[0];

module.exports = { STEPS, iphoneSetup, seenIphone, xcodeTeams, xcodeAccount, newBundle, signFailure };
