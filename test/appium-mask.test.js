// What the installed Appium writes into its log when the user types on Android. It loads the code of
// Appium and of the UiAutomator2 driver into this process and fakes the server on the phone: no phone,
// no adb, no Appium process. Skipped where Appium is not installed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { commands } = require('../lib/input');
const { requestJson } = require('../lib/util');
const { createRedactor } = require('../lib/redact');
const { MARK } = require('../lib/sessions');

const APPIUM = ['/opt/homebrew/lib/node_modules/appium', '/usr/local/lib/node_modules/appium'].find((d) => fs.existsSync(d));
const DRIVER = path.join(os.homedir(), '.appium/node_modules/appium-uiautomator2-driver');

test('typed text reaches the phone and never the Appium log', { skip: !(APPIUM && fs.existsSync(DRIVER)) && 'Appium is not installed' }, async (t) => {
  // ES modules: loaded by file.
  const load = (root, file) => import(path.join(root, 'node_modules/@appium', file));
  const { server: createServer } = await load(APPIUM, 'http-server/build/lib/index.js');
  const { routeConfiguringFunction } = await load(APPIUM, 'base-driver/build/lib/index.js');
  const { WebDriverProxy } = await load(DRIVER, 'base-driver/build/lib/index.js'); // the class the driver talks to the phone with
  const { AndroidUiautomator2Driver } = await import(path.join(DRIVER, 'build/lib/driver.js'));

  const got = [];
  const phone = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      got.push([req.url, body]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessionId: 'u2', value: null }));
    });
  });
  await new Promise((resolve) => phone.listen(0, '127.0.0.1', resolve));
  const driver = new AndroidUiautomator2Driver({});
  driver.sessionId = 's1';
  driver.newCommandTimeoutMs = 0; // its timer would keep the test running
  driver.uiautomator2 = { jwproxy: new WebDriverProxy({ server: '127.0.0.1', port: phone.address().port, sessionId: 'u2' }) };
  const written = [];
  const logger = globalThis._global_npmlog;
  const { level, stream } = logger;
  logger.level = 'silly';
  logger.stream = { write: () => true, on: () => {}, once: () => {}, emit: () => {} };
  const listen = (record) => written.push(`${record.prefix} ${record.message}`);
  logger.on('log', listen);
  const appiumServer = await createServer({ routeConfiguringFunction: routeConfiguringFunction(driver), port: 0, hostname: '127.0.0.1',
    extraMethodMap: AndroidUiautomator2Driver.newMethodMap });
  t.after(async () => {
    logger.off('log', listen);
    logger.level = level;
    logger.stream = stream;
    appiumServer.closeAllConnections?.();
    await appiumServer.close(); // Appium's own close gives a promise
    phone.closeAllConnections();
    phone.close();
  });

  const [[route, body]] = commands('android', { type: 'text', text: 'Qz-секрет', paste: true }, {});
  const { content } = body.args[0];
  const send = (headers) => requestJson({ port: appiumServer.address().port, method: 'POST', path: `/session/s1${route}`, body, headers });
  assert.strictEqual((await send({ 'X-Appium-Is-Sensitive': 'true' })).code, 200);
  assert.deepStrictEqual(got.map(([url, sent]) => [url, JSON.parse(sent).content]), [['/session/u2/appium/device/set_clipboard', content]]);
  const log = written.join('\n');
  assert.match(log, /set_clipboard/, 'the log was caught');
  assert.ok(!/Qz|секрет/.test(log) && !log.includes(content), log);
  // Without the header the same log does show it: the check above can fail.
  await send({});
  assert.ok(written.join('\n').includes(content));
});

// The answer of the phone to a text that it refuses repeats the text, and Appium logs it unmasked.
// Our writer of appium.log takes it out. Android: the message of the UiAutomator2 server.
// iPhone: WebDriverAgent has no such message for these keys; the same one stands for any that repeats it.
for (const [name, driverName, className, sessionOf] of [
  ['Android', 'appium-uiautomator2-driver', 'AndroidUiautomator2Driver', (driver, jwproxy) => { driver.uiautomator2 = { jwproxy }; }],
  ['iPhone', 'appium-xcuitest-driver', 'XCUITestDriver', (driver, jwproxy) => {
    driver.wda = { jwproxy };
    driver.proxyCommand = (url, method, body) => jwproxy.command(url, method, body);
  }],
]) {
  const root = path.join(os.homedir(), '.appium/node_modules', driverName);
  test(`${name}: a refused text does not stay in our copy of the Appium log`, { skip: !(APPIUM && fs.existsSync(root)) && 'Appium is not installed' }, async (t) => {
    const load = (from, file) => import(path.join(from, 'node_modules/@appium', file));
    const { server: createServer } = await load(APPIUM, 'http-server/build/lib/index.js');
    const { routeConfiguringFunction } = await load(APPIUM, 'base-driver/build/lib/index.js');
    const { WebDriverProxy } = await load(root, 'base-driver/build/lib/index.js');
    const Driver = (await import(path.join(root, 'build/lib/driver.js')))[className];
    const phone = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const sent = JSON.parse(body || '{}');
        const text = sent.text || [].concat(sent.value || []).join('');
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sessionId: 'x', value: { error: 'invalid element state', stacktrace: '',
          message: `Cannot set the element to '${text}'. Did you interact with the correct element?` } }));
      });
    });
    await new Promise((resolve) => phone.listen(0, '127.0.0.1', resolve));
    const driver = new Driver({});
    driver.sessionId = 's1';
    driver.newCommandTimeoutMs = 0;
    sessionOf(driver, new WebDriverProxy({ server: '127.0.0.1', port: phone.address().port, sessionId: 'x' }));
    const written = [];
    const logger = globalThis._global_npmlog;
    const { level, stream } = logger;
    logger.level = 'silly';
    logger.stream = { write: () => true, on: () => {}, once: () => {}, emit: () => {} };
    const listen = (record) => written.push(`${record.prefix} ${record.message}`);
    logger.on('log', listen);
    const appiumServer = await createServer({ routeConfiguringFunction: routeConfiguringFunction(driver), port: 0, hostname: '127.0.0.1',
      extraMethodMap: Driver.newMethodMap });
    t.after(async () => {
      logger.off('log', listen);
      logger.level = level;
      logger.stream = stream;
      appiumServer.closeAllConnections?.();
      await appiumServer.close();
      phone.closeAllConnections();
      phone.close();
    });
    // On Android only an AI still uses /keys: our own text goes through the clipboard.
    const [[route, body]] = name === 'Android' ? [['/keys', { value: Array.from('Qz-секрет') }]] : commands('ios', { type: 'text', text: 'Qz-секрет' }, {});
    const res = await requestJson({ port: appiumServer.address().port, method: 'POST', path: `/session/s1${route}`, body,
      headers: { 'X-Appium-Is-Sensitive': 'true' } });
    assert.ok(res.code >= 400, `${res.code}`);
    const raw = written.join('\n').split('\n');
    assert.match(raw.join('\n'), /Cannot set the element to 'Qz-секрет'/, 'the header alone does not hide it');
    assert.ok(!/Qz|секрет/.test(createRedactor()(raw).join('\n')), createRedactor()(raw).filter((l) => /Qz|секрет/.test(l)).join('\n'));
  });
}

// Typed characters and buttons go as key events: neither the key nor the text is in the log. A key press
// that the phone refuses is told with its code, and our writer of appium.log takes it out.
test('Android: key presses reach the phone and not the Appium log, also refused ones', { skip: !(APPIUM && fs.existsSync(DRIVER)) && 'Appium is not installed' }, async (t) => {
  const load = (root, file) => import(path.join(root, 'node_modules/@appium', file));
  const { server: createServer } = await load(APPIUM, 'http-server/build/lib/index.js');
  const { routeConfiguringFunction } = await load(APPIUM, 'base-driver/build/lib/index.js');
  const { WebDriverProxy } = await load(DRIVER, 'base-driver/build/lib/index.js');
  const { AndroidUiautomator2Driver } = await import(path.join(DRIVER, 'build/lib/driver.js'));
  const got = [];
  let refuses = false;
  const phone = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const sent = JSON.parse(body || '{}');
      got.push([req.url, sent]);
      res.writeHead(refuses ? 400 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessionId: 'u2', value: refuses
        ? { error: 'invalid element state', message: `Cannot generate key press event for key code ${sent.keycode}`, stacktrace: '' } : null }));
    });
  });
  await new Promise((resolve) => phone.listen(0, '127.0.0.1', resolve));
  const driver = new AndroidUiautomator2Driver({});
  driver.sessionId = 's1';
  driver.newCommandTimeoutMs = 0;
  driver.uiautomator2 = { jwproxy: new WebDriverProxy({ server: '127.0.0.1', port: phone.address().port, sessionId: 'u2' }) };
  const written = [];
  const logger = globalThis._global_npmlog;
  const { level, stream } = logger;
  logger.level = 'silly';
  logger.stream = { write: () => true, on: () => {}, once: () => {}, emit: () => {} };
  const listen = (record) => written.push(`${record.prefix} ${record.message}`);
  logger.on('log', listen);
  const appiumServer = await createServer({ routeConfiguringFunction: routeConfiguringFunction(driver), port: 0, hostname: '127.0.0.1',
    extraMethodMap: AndroidUiautomator2Driver.newMethodMap });
  t.after(async () => {
    logger.off('log', listen);
    logger.level = level;
    logger.stream = stream;
    appiumServer.closeAllConnections?.();
    await appiumServer.close();
    phone.closeAllConnections();
    phone.close();
  });
  const press = ([route, body]) => requestJson({ port: appiumServer.address().port, method: 'POST', path: `/session/s1${route}`, body,
    headers: { 'X-Appium-Is-Sensitive': 'true' } });
  const all = [...commands('android', { type: 'text', text: 'qZ7@!' }, {}),
    ...['enter', 'delete', 'home', 'back'].flatMap((name) => commands('android', { type: 'button', name }, {}))];
  for (const one of all) assert.strictEqual((await press(one)).code, 200);
  // Letter, letter with Shift, digit, symbol, symbol with Shift, Enter, Delete, Home, Back: all from a keyboard.
  assert.deepStrictEqual(got.map(([url, b]) => [url, b.keycode, b.metastate, b.source]),
    [[45], [54, 1], [14], [77], [8, 1], [66], [67], [3], [4]].map(([code, shift]) => ['/session/u2/appium/device/press_keycode', code, shift, 257]));
  const log = written.join('\n');
  assert.match(log, /execute/, 'the log was caught');
  assert.ok(!/keycode["':\s]+(45|54|14|77)\b|\b45,|\b54,/.test(log), log);
  written.length = 0;
  refuses = true;
  assert.ok((await press(all[0])).code >= 400);
  const raw = written.join('\n').split('\n');
  assert.match(raw.join('\n'), /key code 45/, 'the header alone does not hide it');
  const ours = createRedactor()(raw).join('\n');
  assert.ok(!/key code \d|keycode["':\s]+45\b/.test(ours), ours);
});

// The capability that marks our sessions is accepted by the drivers and comes back in the list.
for (const [driverName, platformName, automationName] of [['appium-uiautomator2-driver', 'Android', 'UiAutomator2'], ['appium-xcuitest-driver', 'iOS', 'XCUITest']]) {
  const root = path.join(os.homedir(), '.appium/node_modules', driverName);
  test(`${automationName} keeps the mark of our session in its capabilities`, { skip: !fs.existsSync(root) && 'the driver is not installed' }, async (t) => {
    const { BaseDriver } = await import(path.join(root, 'node_modules/@appium/base-driver/build/lib/index.js'));
    const driver = new BaseDriver({});
    t.after(() => driver.deleteSession());
    await driver.createSession({ alwaysMatch: { platformName, 'appium:automationName': automationName, [`appium:${MARK}`]: 'm-1' }, firstMatch: [{}] });
    assert.strictEqual(driver.caps[MARK], 'm-1');
  });
}
