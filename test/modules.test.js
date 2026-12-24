const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');
const { iosState, androidState, createWanted, iosPresent, androidPresent } = require('../lib/phones');
const { panelWants, createAppErrors, createPhoneLogs } = require('../lib/phone-logs');
const { createLogWriter, lineSplitter, appendLog, childOutput } = require('../lib/log-writer');
const { createScreen, mjpegSource, shotSource } = require('../lib/screen');
const { createSaver, createDownloads, lineTime, writeLog } = require('../lib/downloads');

const temp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const until = async (check) => { for (let i = 0; i < 1000; i += 1) { if (check()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail('waited too long'); };

test('the state of each phone', () => {
  const ios = (over) => iosState({ wanted: true, device: { connected: true, checkedAt: 1 }, wdaBundleId: 'x', link: { state: 'ready', reason: null }, ...over });
  const s = (state, reason = null) => ({ state, reason });
  assert.deepStrictEqual(ios(), s('ready'));
  assert.deepStrictEqual(ios({ wanted: false }), s('released'));
  assert.deepStrictEqual(ios({ device: { connected: false, checkedAt: 1 } }), s('none'));
  assert.deepStrictEqual(ios({ device: { connected: true, checkedAt: 1, transport: 'localNetwork' } }), s('attention', 'wifi'));
  assert.deepStrictEqual(ios({ wdaBundleId: '' }), s('attention', 'no-wda'));
  assert.deepStrictEqual(ios({ renewing: true }), s('connecting'));
  assert.deepStrictEqual(ios({ link: { state: 'launching' } }), s('connecting'));
  assert.deepStrictEqual(ios({ link: { state: 'failed', reason: 'locked' } }), s('failed', 'locked'));
  assert.deepStrictEqual(ios({ link: { state: 'ready', reason: 'busy' } }), s('ready', 'busy'));
  const droid = (state) => androidState({ wanted: true, android: { state, checkedAt: 1 } });
  assert.deepStrictEqual(['device', null, 'no-adb', 'unauthorized', 'offline', 'recovery'].map((x) => droid(x)),
    [s('ready'), s('none'), s('attention', 'no-adb'), s('attention', 'unauthorized'), s('attention', 'offline'), s('attention', 'offline')]);
});

test('released: Connect or a new cable brings the phone back, an unknown check does not', () => {
  const w = createWanted();
  w.want('ios');
  w.want('android');
  w.release('ios');
  assert.deepStrictEqual([w.is('ios'), w.is('android'), w.any()], [false, true, true]);
  assert.strictEqual(w.present('ios', true), false, 'still on the same cable');
  assert.strictEqual(w.present('ios', false), false);
  assert.strictEqual(w.present('ios', null), false);
  assert.strictEqual(w.present('ios', true), true);
  assert.ok(w.is('ios'));
  assert.strictEqual(androidPresent({ checkedAt: 1, state: 'no-adb' }), null);
  assert.strictEqual(iosPresent({ checkedAt: 1, connected: true, transport: 'localNetwork' }), false);
});

test('what the panel shows', () => {
  const ios = 'Dec 22 10:00:00 iPhone Shop(Foo)[77] <Notice>: hello';
  const droid = '12-22 10:00:00.000 I/ShopTag( 88): hello';
  assert.strictEqual(panelWants('ios', ios, 'errors', 77), false);
  assert.strictEqual(panelWants('ios', ios, 'app', 77), true);
  assert.strictEqual(panelWants('ios', ios, 'app', 7), false);
  assert.strictEqual(panelWants('ios', 'x ReportCrash y', 'app', 7), true);
  assert.strictEqual(panelWants('android', droid, 'app', 88), true);
  assert.strictEqual(panelWants('android', droid, 'errors', 88), false);
  assert.strictEqual(panelWants('android', '12-22 10:00:00.000 E/AndroidRuntime( 88): FATAL', 'errors', null), true);
  assert.strictEqual(panelWants('android', '12-22 10:00:00.000 E/Other( 88): x', 'errors', null), false);
});

test('errors of the app in front only, a stack trace is one, and there is a limit', () => {
  let time = 0;
  const got = [];
  const line = createAppErrors({ emit: (p, text) => got.push(text.message), now: () => time });
  const app = { id: 'com.shop', name: 'Shop', pid: 88, previous: 50 };
  const e = (pid, text) => line('android', `12-22 10:00:00.000 E/AndroidRuntime( ${pid}): ${text}`, app);
  e(99, 'not ours');
  line('android', '12-22 10:00:00.000 E/AndroidRuntime( 99): FATAL', null);
  assert.strictEqual(got.length, 0);
  e(88, 'java.lang.NullPointerException');
  e(88, 'at one');
  e(88, 'at two');
  assert.deepStrictEqual(got, ['java.lang.NullPointerException']);
  time += 2000;
  e(50, 'from before the restart');
  e(3, 'Process: com.shop, PID: 3');
  assert.strictEqual(got.length, 3);
  for (let i = 0; i < 20; i += 1) e(i % 2 ? 88 : 50, `flood ${i}`);
  assert.strictEqual(got.length, 5, 'at most five in five seconds');
  got.length = 0;
  time += 10000;
  line('ios', 'Dec 22 10:00:00 iPhone ReportCrash[3] <Error>: com.shop crashed', { ...app, pid: 1 });
  line('ios', 'Dec 22 10:00:00 iPhone Other[9] <Error>: fatal error', app);
  assert.deepStrictEqual(got, ['com.shop crashed']);
});

test('lines are whole at every chunk border, with characters of several bytes', () => {
  const text = 'один\nдва 😀\n\nthree\nlast';
  const bytes = Buffer.from(text);
  for (let size = 1; size <= bytes.length; size += 1) {
    const lines = [];
    const split = lineSplitter((l) => lines.push(...l));
    for (let at = 0; at < bytes.length; at += size) split.push(bytes.subarray(at, at + size));
    split.end();
    assert.deepStrictEqual(lines, text.split('\n'), `chunks of ${size}`);
  }
  const long = [];
  const split = lineSplitter((l) => long.push(...l), 10);
  split.push(Buffer.alloc(25, 'a'));
  assert.strictEqual(long.join('').length, 25);
});

test('rotation keeps one previous file and loses no line', async (t) => {
  const file = path.join(temp(t), 'full.log');
  const log = createLogWriter(file, 1000);
  for (let i = 0; i < 150; i += 1) log.write(`line ${String(i).padStart(4, '0')}\n`);
  await log.close();
  await until(() => fs.existsSync(`${file}.1`));
  await new Promise((r) => setTimeout(r, 100));
  const lines = (fs.readFileSync(`${file}.1`, 'utf8') + fs.readFileSync(file, 'utf8')).trim().split('\n');
  assert.ok(fs.statSync(file).size <= 1000 && fs.statSync(`${file}.1`).size <= 1000);
  assert.strictEqual(lines.at(-1), 'line 0149');
  assert.deepStrictEqual(lines, lines.map((_, i) => `line ${String(150 - lines.length + i).padStart(4, '0')}`));
});

test('a log that cannot be written throws nothing', async (t) => {
  const file = path.join(temp(t), 'no.log');
  fs.writeFileSync(file, '', { mode: 0o444 });
  appendLog(file, 'x');
  const log = createLogWriter(file);
  log.write('x\n');
  log.write('y\n');
  await log.close();
  assert.strictEqual(childOutput(file), 'ignore');
});

test('a reader that was replaced writes nothing into the new panel file', async (t) => {
  const dir = temp(t);
  const procs = [];
  const panel = path.join(dir, 'panel.log');
  const logs = createPhoneLogs({
    spawn: () => {
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => {} });
      procs.push(proc);
      return proc;
    },
    full: path.join(dir, 'full.log'), panel, fresh: () => fs.writeFileSync(panel, ''),
    wants: (line) => line.includes('keep'), onLine: () => {},
  });
  logs.start({ key: 'a', title: 'one' });
  logs.start({ key: 'a', title: 'one' });
  logs.start({ key: 'b', title: 'two' });
  assert.strictEqual(procs.length, 2);
  procs[0].emit('close');
  procs[1].stdout.emit('data', Buffer.from('drop\nkeep this\n'));
  await logs.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fs.readFileSync(panel, 'utf8').includes('Log stopped'));
  assert.ok(fs.readFileSync(panel, 'utf8').includes('keep this') && !fs.readFileSync(panel, 'utf8').includes('drop'));
  assert.ok(fs.readFileSync(path.join(dir, 'full.log'), 'utf8').includes('drop\nkeep this\n'));
});

function viewer() {
  const res = Object.assign(new EventEmitter(), { headersSent: false, destroyed: false, writableNeedDrain: false, frames: [], code: null, ended: false });
  res.writeHead = (code) => { res.code = code; res.headersSent = true; };
  res.write = (data) => { if (Buffer.isBuffer(data)) res.frames.push(data.toString()); };
  res.end = () => { res.ended = true; };
  return res;
}

test('screen: one source while somebody watches, a slow viewer misses pictures', () => {
  const made = [];
  const screen = createScreen({ sources: { ios: (frame, end) => { const s = { frame, end, stopped: false }; made.push(s); return () => { s.stopped = true; }; } } });
  const a = viewer();
  const b = viewer();
  screen.view('ios', a);
  assert.strictEqual(a.headersSent, false, 'no answer before the first picture');
  made[0].frame(Buffer.from('1'), 'image/jpeg');
  screen.view('ios', b);
  assert.deepStrictEqual(b.frames, ['1'], 'a new viewer gets the last one');
  a.writableNeedDrain = true;
  made[0].frame(Buffer.from('2'), 'image/jpeg');
  assert.deepStrictEqual([a.frames, b.frames], [['1'], ['1', '2']]);
  a.emit('close');
  assert.strictEqual(made[0].stopped, false);
  b.emit('close');
  assert.deepStrictEqual([made.length, made[0].stopped, screen.watching('ios')], [1, true, 0]);
  const c = viewer();
  screen.view('ios', c);
  made[0].frame(Buffer.from('old'), 'image/jpeg');
  made[1].end();
  assert.deepStrictEqual([c.code, c.ended, made[1].stopped], [503, true, true]);
});

test('MJPEG is cut into pictures by their length, however it arrives', async (t) => {
  const server = net.createServer((c) => {
    c.on('error', () => {});
    c.once('data', async () => {
      const part = (s) => `--B\r\nContent-type: image/jpg\r\nContent-Length: ${s.length}\r\n\r\n${s}\r\n\r\n`;
      const all = `HTTP/1.0 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=B\r\n\r\n${part('AAAA')}${part('B\r\n\r\nB')}${part('CC')}`;
      for (let at = 0; at < all.length; at += 7) { c.write(all.slice(at, at + 7)); await new Promise(setImmediate); }
      c.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const got = [];
  let ended = 0;
  mjpegSource({ port: server.address().port })((frame) => got.push(frame.toString()), () => { ended += 1; });
  await until(() => ended);
  assert.deepStrictEqual([got, ended], [['AAAA', 'B\r\n\r\nB', 'CC'], 1]);
});

test('screenshot loop: one at a time, gives up after 3 failures, stops at once', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  const runs = [];
  let frames = 0;
  let ended = 0;
  const source = shotSource({ pause: 1, run: (done) => { const r = { done, killed: false, kill: () => { r.killed = true; } }; runs.push(r); return r; } });
  source(() => { frames += 1; }, () => { ended += 1; });
  for (const result of [[null, png], [new Error('x')], [null, Buffer.from('text')], [null, png], [new Error('x')], [new Error('x')], [new Error('x')]]) {
    const n = runs.length;
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(runs.length, n, 'no second one meanwhile');
    runs.at(-1).done(...result);
    if (!ended) await until(() => runs.length > n);
  }
  assert.deepStrictEqual([frames, ended], [2, 1]);
  const stop = source(() => { frames += 1; }, () => {});
  const last = runs.at(-1);
  stop();
  assert.ok(last.killed);
  last.done(null, png);
  assert.strictEqual(frames, 2);
});

test('line times of every log', () => {
  const near = new Date(2026, 11, 22, 10, 0, 0).getTime();
  const at = new Date(2026, 11, 22, 10, 33, 15).getTime();
  for (const line of ['Dec 22 10:33:15 iPhone x', '12-22 10:33:15.000 I/x( 1): y', '2026-12-22 10:33:15:000 - [HTTP] x',
    '2026-12-22 10:33:15.000 ios home {}', '2026-12-22 10:33:15.000 iPhone link is ready.']) assert.strictEqual(lineTime(line, near), at, line);
  assert.strictEqual(lineTime('    at java.lang', near), null);
});

test('Save: cut around an event, one at a time, the summary warns about personal data', async (t) => {
  const dir = temp(t);
  const source = path.join(dir, 'src.log');
  const line = (min, text) => `12-22 10:${String(min).padStart(2, '0')}:00.000 I/x( 1): ${text}`;
  fs.writeFileSync(source, [line(1, 'early'), '  its tail', line(9, 'before'), line(10, 'at'), '  trace', line(11, 'after'), line(14, 'late'), ''].join('\n'));
  const at = new Date(new Date().getFullYear(), 11, 22, 10, 10, 0).getTime();
  const boom = { id: 7, p: 'ios', at, kind: 'appError', count: 3, text: { message: 'boom' } };
  const feed = { get: (id) => (id === 7 ? boom : null), isOfNow: () => true, errors: () => ({ since: null, list: [boom] }) };
  let running = 0;
  const saver = createSaver({
    downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed, info: () => [['realtap', '1']],
    sources: () => ({ 'phone-full.log': [`${source}.1`, source], 'link.log': [path.join(dir, 'none')] }),
    screenshot: async () => { assert.strictEqual(running += 1, 1); await new Promise((r) => setTimeout(r, 30)); running -= 1; return null; },
  });
  const [cut, full] = await Promise.all([saver.save('ios', 7), saver.save('ios')]);
  assert.match(cut, /realtap iPhone \d{4}-\d\d-\d\d\/\d\d-\d\d-\d\d bug$/);
  assert.strictEqual(fs.readFileSync(path.join(cut, 'phone-full.log'), 'utf8'), [line(9, 'before'), line(10, 'at'), '  trace', line(11, 'after'), ''].join('\n'));
  assert.strictEqual(fs.readFileSync(path.join(full, 'phone-full.log'), 'utf8'), fs.readFileSync(source, 'utf8'));
  assert.deepStrictEqual(fs.readdirSync(full).sort(), ['phone-full.log', 'summary.md']);
  const summary = fs.readFileSync(path.join(cut, 'summary.md'), 'utf8');
  for (const part of ['appError (3 times): boom', 'phone-full.log', 'personal data', 'the app under test may', 'also for passwords', 'realtap: 1']) assert.ok(summary.includes(part), part);
  await assert.rejects(saver.save('ios', 99), /not known/);
});

test('the copy buttons of the guide keep the width of their longest text, in both languages', () => {
  const guide = fs.readFileSync(path.join(__dirname, '..', 'public', 'guide.html'), 'utf8');
  assert.match(guide, /\.copy\[data-all\]::after\{content:attr\(data-all\);[^}]*height:0;[^}]*visibility:hidden;white-space:pre/);
  assert.match(guide, /querySelectorAll\('\.copy'\)\.forEach\(\(b\) => \{[^\n]*b\.dataset\.all = \[\.\.\.COPY\.en, \.\.\.COPY\.ru\]\.join\('\\n'\)/);
});

test('the page: no save button on an error of another phone, and it says why a save was refused', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const source = page.match(/function offerSave\(button, ev\) \{[\s\S]*?\n\}/)[0];
  const offered = new Function('status', `${source}; return (ev) => { const b = { style: {} }; offerSave(b, ev); return b.style.visibility !== 'hidden'; };`);
  const rows = [
    // phone of the event, phone of now, offered
    ['1111', '1111', true],
    ['1111', '2222', false],
    ['1111', null, true],
    [null, '2222', true],
  ];
  for (const [phone, tag, expected] of rows) assert.strictEqual(offered({ phones: { ios: { tag } } })({ p: 'ios', phone }), expected, `${phone} ${tag}`);
  assert.strictEqual(offered(null)({ p: 'ios', phone: '1111' }), true);
  // Also after the phone has changed, for the rows that are there.
  assert.match(page, /function render\(\) \{[^}]*offerSaves\(\);\n\}/);
  assert.match(page, /offerSave\(save, ev\);/);
  assert.match(page, /'other-phone': 'otherPhone'/);
  const texts = [...page.matchAll(/^ {2}otherPhone:'([^']+)',$/gm)].map((m) => m[1]);
  assert.strictEqual(texts.length, 2);
  assert.ok(/another phone/.test(texts[0]) && /другом телефоне/.test(texts[1]), String(texts));
});

test('the page: the lamps of the sidebar and the words next to them', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const source = page.match(/function phoneLamp\(d\) \{[\s\S]*?(?=\nfunction renderState)/)[0];
  const f = new Function(`${source}; return { phoneLamp, signState, appiumState, aiState };`)();
  const phones = [['ready', null, 'ok'], ['ready', 'busy', 'warn'], ['connecting', null, 'warn'], ['none', null, ''], ['released', null, ''],
    ['attention', 'no-adb', ''], ['attention', 'unauthorized', 'warn'], ['attention', 'wifi', 'warn'], ['failed', 'locked', 'warn'],
    ['failed', 'untrusted', 'warn'], ['failed', 'expired', 'bad'], ['failed', 'timeout', 'bad']];
  for (const [state, reason, lamp] of phones) assert.strictEqual(f.phoneLamp({ state, reason }), lamp, `${state} ${reason}`);
  const sign = [[6.9, 'ok', 'g_days', 6], [2.1, 'ok', 'g_days', 2], [2, 'warn', 'g_days', 2], [0.4, 'warn', 'g_today', 0], [0, 'bad', 'g_over'], [-3, 'bad', 'g_over'], [null, '', 'g_unknown']];
  for (const [daysLeft, ...expected] of sign) assert.deepStrictEqual(f.signState({ daysLeft }), expected, String(daysLeft));
  assert.deepStrictEqual(f.signState({ daysLeft: -1, renewing: true }), ['warn', 'g_renewing']);
  assert.deepStrictEqual(f.signState({ daysLeft: 5 }, 'expired'), ['bad', 'g_over']);
  assert.deepStrictEqual(f.signState({ daysLeft: 5 }, 'not-installed'), ['bad', 'r_not-installed']);
  assert.deepStrictEqual(f.appiumState({ ready: true, running: true }), ['ok', 'a_ok']);
  assert.deepStrictEqual(f.appiumState({ ready: false, running: true, problem: null }), ['warn', 'a_wait']);
  assert.deepStrictEqual(f.appiumState({ ready: false, running: true, problem: null, silent: true }), ['warn', 'a_silent']);
  assert.deepStrictEqual(f.appiumState({ ready: false, running: false, problem: 'x' }), ['bad', 'a_bad']);
  assert.deepStrictEqual(f.appiumState({ ready: false, running: false, problem: null }), ['', 'a_off']);
  const ai = [[undefined, '', 'i_never'], [null, '', 'i_never'], [59, 'ok', 'i_now'], [60, 'ok', 'i_min', 1], [600, '', 'i_min', 10], [7300, '', 'i_hour', 2]];
  for (const [ago, ...expected] of ai) assert.deepStrictEqual(f.aiState({ ago }), expected, String(ago));
  assert.deepStrictEqual(f.aiState(undefined), ['', 'i_never']);
  // How a renewal ended: said once, only if it ended while the page was open, in the strip if that is there.
  const run = new Function('status', 'steps', `const said = [], nodes = {}; let platform = 'ios', wdaSeen;
    const $ = (id) => nodes[id] = nodes[id] || { classList: { toggle() {} } };
    const phone = () => ({ state: 'ready' }), t = (k) => k, say = () => {}, toast = (k) => said.push(k);
    ${page.match(/function renderWda\(\) \{[\s\S]*?\n\}/)[0]}
    return steps.map((wda) => { said.length = 0; status = { wda }; renderWda(); renderWda();
      return [$('strip-wda').hidden ? null : $('wda-text').textContent, ...said]; });`);
  const end = (at, result) => ({ last: { at, result } });
  assert.deepStrictEqual(run(null, [{ daysLeft: 6, ...end(1, 'failed') }, { daysLeft: 6, renewing: true, ...end(1, 'failed') }, { daysLeft: 6, ...end(2, 'failed') },
    { daysLeft: 6, ...end(3, 'same') }, { daysLeft: 7, ...end(4, 'renewed') }, { daysLeft: null, ...end(5, 'failed') }, { daysLeft: 1, ...end(6, 'same') },
    { daysLeft: 1, last: null }, { daysLeft: -1, last: null }, { daysLeft: -1, ...end(7, 'failed') }]),
  [[null], ['wdaRenewing'], [null, 'wdaFailed'], [null, 'wdaSame'], [null], [null, 'wdaFailed'], ['wdaSoon wdaSame'], [null], ['wdaExpired'], ['wdaExpired wdaFailed']]);
  // Every word is there in both languages.
  for (const key of new Set(source.match(/'[gai]_\w+'/g).map((k) => k.slice(1, -1)))) assert.strictEqual(page.split(`${key}:`).length, 3, key);
});

// What a run of the server cannot show: a replaced reader is never read, and a set of pids changes while a
// log is being read only by chance. So the lines that wire it are looked at.
test('server.js: the reader says whose an error is, and a filter gets its own copy of the pids', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /onLine: \(line, key\) => appError\(p, line, lastApp\[p\], key\),/);
  assert.match(server, /emit: \(p, text, id\) => feed\.add\(p, 'appError', [^\n]*, \{ id \}\)/);
  assert.match(server, /head: HEADS\[p\],/);
  assert.match(server, /^  arrival,$/m); // for a caller without HTTP
  assert.doesNotMatch(server, /appLines\(p, used\[p\]/);
  assert.match(server, /hideWhole: \(value\) => typed\.hide\(value, \{ starts: false \}\),/);
});
