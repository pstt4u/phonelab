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
const { createFeed } = require('../lib/feed');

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
    downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed, info: () => [['PhoneLab', '1']],
    sources: () => ({ 'phone-full.log': [`${source}.1`, source], 'link.log': [path.join(dir, 'none')] }),
    screenshot: async () => { assert.strictEqual(running += 1, 1); await new Promise((r) => setTimeout(r, 30)); running -= 1; return null; },
  });
  const [cut, full] = await Promise.all([saver.save('ios', 7), saver.save('ios')]);
  assert.match(cut, /PhoneLab iPhone \d{4}-\d\d-\d\d\/\d\d-\d\d-\d\d bug$/);
  assert.strictEqual(fs.readFileSync(path.join(cut, 'phone-full.log'), 'utf8'), [line(9, 'before'), line(10, 'at'), '  trace', line(11, 'after'), ''].join('\n'));
  assert.strictEqual(fs.readFileSync(path.join(full, 'phone-full.log'), 'utf8'), fs.readFileSync(source, 'utf8'));
  assert.deepStrictEqual(fs.readdirSync(full).sort(), ['phone-full.log', 'summary.md']);
  const summary = fs.readFileSync(path.join(cut, 'summary.md'), 'utf8');
  for (const part of ['appError (3 times): boom', 'phone-full.log', 'personal data', 'the app under test may', 'also for passwords', 'PhoneLab: 1']) assert.ok(summary.includes(part), part);
  await assert.rejects(saver.save('ios', 99), /not known/);
});

test('Save log, errors only: around each error, without the log of the whole phone; the last 3 minutes if there is none', async (t) => {
  const dir = temp(t);
  const now = new Date(2026, 11, 24, 12, 0, 0).getTime();
  const min = (n) => now - n * 60000;
  const line = (n) => { const d = new Date(min(n)); return `2026-12-24 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:00.000 at ${n}`; };
  const source = path.join(dir, 'a.log');
  fs.writeFileSync(source, Array.from({ length: 61 }, (_, i) => line(60 - i)).join('\n') + '\n');
  let clock = now;
  const feed = createFeed({ file: path.join(dir, 'actions.log'), now: () => clock });
  const saver = createSaver({ downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed, info: () => [], screenshot: async () => null, now: () => now,
    sources: () => ({ 'phone-app.log': [source], 'phone-full.log': [source] }) });
  const save = async (options) => {
    const at = await saver.save('ios', null, options);
    const kept = fs.readFileSync(path.join(at, 'phone-app.log'), 'utf8').match(/at \d+/g).map((x) => Number(x.slice(3)));
    return { kept, files: fs.readdirSync(at).sort(), summary: fs.readFileSync(path.join(at, 'summary.md'), 'utf8') };
  };
  const none = await save({ short: true });
  assert.deepStrictEqual(none.kept, [3, 2, 1, 0]);
  assert.match(none.summary, /there were none: the logs are of the last 3 minutes/);
  assert.match(none.summary, /phone log that is kept on this Mac is from 11:00:00 to 12:00:00/);
  // The same crash three times is one event, a wait that fails again and again too: every time counts.
  const at = (n, kind, text) => { clock = min(n); feed.add('ios', kind, text); };
  for (const n of [55, 45]) at(n, 'appError', { app: 'Shop', message: 'boom' });
  for (let n = 35; n >= 25; n -= 0.5) at(n, 'notFound', { target: 'Pay' });
  at(10, 'appError', { app: 'Shop', message: 'boom' });
  clock = now;
  assert.strictEqual(feed.errors('ios').list.length, 2);
  const some = await save({ short: true });
  const range = (from, to) => Array.from({ length: from - to + 1 }, (_, i) => from - i);
  assert.deepStrictEqual(some.kept, [...range(57, 54), ...range(47, 44), ...range(37, 24), ...range(12, 9)]);
  assert.deepStrictEqual(some.files, ['phone-app.log', 'summary.md']);
  assert.match(some.summary, /cut to the time around each error/);
  // The clock of the phone is two hours behind: nothing fits, and the summary says why.
  const shifted = path.join(dir, 'b.log');
  fs.writeFileSync(shifted, '2026-12-24 09:50:00.000 x\n');
  const other = createSaver({ downloads: createDownloads({ root: path.join(dir, 'Downloads') }), feed, info: () => [], screenshot: async () => null, now: () => now, sources: () => ({ 'phone-app.log': [shifted] }) });
  assert.match(fs.readFileSync(path.join(await other.save('ios', null, { short: true }), 'summary.md'), 'utf8'), /None of its lines is of the time asked for/);
  const full = await save({});
  assert.strictEqual(full.kept.length, 61);
  assert.ok(full.files.includes('phone-full.log') && !/Errors only|kept on this Mac/.test(full.summary));
  await feed.close();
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
  for (const [ago, ...expected] of [[0, 'ok', 'i_busy'], [59, 'ok', 'i_busy'], [60, '', 'i_idle'], [null, '', 'i_idle']]) assert.deepStrictEqual(f.aiState({ ago }), expected, String(ago));
  assert.deepStrictEqual(f.aiState(undefined), ['', 'i_idle']);
  assert.match(page, /\$\('row-sign'\)\.hidden = platform !== 'ios' \|\|/);
  // How a renewal ended: said once, only if it ended while the page was open, in the strip if that is there.
  const run = new Function('status', 'steps', 'setup', `const said = [], nodes = {}; let platform = 'ios', wdaSeen;
    const $ = (id) => nodes[id] = nodes[id] || { classList: { toggle() {} } };
    const phone = () => ({ state: 'ready' }), t = (k) => k, say = () => {}, toast = (k) => said.push(k);
    ${page.match(/^const firstSetup = .*$/m)[0]}
    ${page.match(/function renderWda\(\) \{[\s\S]*?\n\}/)[0]}
    return steps.map((wda) => { said.length = 0; status = { wda, setup }; renderWda(); renderWda();
      return [$('strip-wda').hidden ? null : $('wda-text').textContent, ...said]; });`);
  const end = (at, result) => ({ last: { at, result } });
  assert.deepStrictEqual(run(null, [{ daysLeft: 6, ...end(1, 'failed') }, { daysLeft: 6, renewing: true, ...end(1, 'failed') }, { daysLeft: 6, ...end(2, 'failed') },
    { daysLeft: 6, ...end(3, 'same') }, { daysLeft: 7, ...end(4, 'renewed') }, { daysLeft: null, ...end(5, 'failed') }, { daysLeft: 1, ...end(6, 'same') },
    { daysLeft: 1, last: null }, { daysLeft: -1, last: null }, { daysLeft: -1, ...end(7, 'failed') }]),
  [[null], ['wdaRenewing'], [null, 'wdaFailed'], [null, 'wdaSame'], [null], [null, 'wdaFailed'], ['wdaSoon wdaSame'], [null], ['wdaExpired'], ['wdaExpired wdaFailed']]);
  // The first setup tells of its signing in its own steps: no strip. How a renewal ended is said there too.
  const signing = [{ daysLeft: null, renewing: true, last: null }, { daysLeft: null, ...end(1, 'failed') }];
  assert.deepStrictEqual(run(null, signing, { done: false }), [[null], [null, 'wdaFailed']]);
  assert.deepStrictEqual(run(null, signing, { done: true }), [['wdaRenewing'], [null, 'wdaFailed']]);
  // The feed says that the AI is testing only while its lamp says so too.
  const title = new Function('status', 'phone', `const nodes = {}, platform = 'ios', rows = { size: 1 }, t = (k) => k;
    const $ = (id) => nodes[id] = nodes[id] || { querySelector: () => null };
    ${source}; ${page.match(/function feedHead\(\) \{[\s\S]*?\n\}/)[0]}
    feedHead(); return $('feed-title').textContent;`);
  for (const [status, state, expected] of [[null, 'ready', 'notConnected'], [{ ai: { ios: { ago: 5 } } }, 'failed', 'notConnected'],
    [{ ai: { ios: { ago: 5 } } }, 'ready', 'testing'], [{ ai: { ios: { ago: null } } }, 'ready', 'feed'], [{ ai: { ios: { ago: 90 } } }, 'ready', 'feed'], [{}, 'ready', 'feed']]) {
    assert.strictEqual(title(status, () => ({ state })), expected, JSON.stringify([status, state]));
  }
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

test('the page: what to do to connect a phone is a list of steps in both languages, also when an iPhone is seen over Wi-Fi only', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const why = new Function(`${page.match(/const WHY = \{[\s\S]*?WHY\.wifi = [^\n]*/)[0]}; return WHY;`)();
  assert.strictEqual(why.wifi, why.none_ios);
  for (const [title, steps, , titleRu, stepsRu] of [why.none_ios, why.none_android]) {
    assert.deepStrictEqual([title, titleRu].map((one) => one.split('\n').length), [2, 2]);
    assert.deepStrictEqual([steps.length, stepsRu.length], [4, 4]);
  }
});

// The page's own code of the first setup, with the smallest of documents under it.
function setupPage() {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const cut = page.slice(page.indexOf('// For each reason: what to do, English'), page.indexOf('// The steps of the first setup, when they are what the page shows.'));
  return new Function(`const calls = [], said = [], toasts = []; let lang = 'en', status = null, now = 1000, answer = {}, ticks = [], still0 = false;
    const Date = { now: () => now }, document = { activeElement: null }, focused = (n) => { document.activeElement = n; }, WHY = {};
    const setInterval = (f) => { ticks = [f]; return 1; }, clearInterval = () => { ticks = []; };
    const matchMedia = () => ({ get matches() { return still0; } });
    const node = (tag) => ({ tag, kids: [], attrs: {}, style: {}, dataset: {}, append(...k) { this.kids.push(...k); }, setAttribute(k, v) { this.attrs[k] = v; }, contains(x) { return !!x && all(this).includes(x); }, focus() { focused(this); },
      querySelectorAll() { return all(this).filter((x) => x.dataset.key); },
      replaceChildren(...k) { this.kids = k; }, querySelector(q) { return q === '.pic' ? all(this).find((x) => x.className === 'pic') || null : all(this).find((x) => x.className === 'main') || null; } });
    const all = (n) => [n, ...n.kids.flatMap((k) => (k && k.kids ? all(k) : []))];
    const el = (tag, props, ...kids) => { const n = Object.assign(node(tag), props || {}); for (const k of kids) if (k) n.append(k); return n; };
    const svg = () => node('svg'), box = node('box'), $ = () => box, t = (k, v) => k + (v && v.all ? v.n + '/' + v.all : ''), say = (x) => said.push(x), toast = (x) => toasts.push(x), errorText = (e) => e;
    const api = async (url) => { calls.push(url); return answer; }, poll = () => {}, renderStage = () => drawSetup(status.setup);
    ${cut}
    const words = (n) => (n.textContent ? [String(n.textContent)] : []).concat(...n.kids.map((k) => (k && k.kids ? words(k) : typeof k === 'string' ? [k] : [])));
    return { calls, said, toasts, ACT, PICS, ICONS,
      show(step, who = 'user', teams = []) { const [id, reason] = step.split(' '); status = { setup: { teams, now: { id, reason, who }, steps: [{ id, state: 'now' }] } }; drawSetup(status.setup); },
      buttons: () => all(box).filter((n) => n.className === 'main'), waits: () => all(box).filter((n) => n.className === 'waits').map((n) => words(n).join(' ')),
      text: () => words(box).join(' '), pic: () => all(box).find((n) => n.className === 'pic'), marks: () => all(box).filter((n) => n.attrs['aria-current'] && n.tag === 'button'),
      screens: () => all(box).filter((n) => /^scr/.test(n.className || '')), classes: () => [...new Set(all(box.kids[1]).flatMap((n) => (n.className || '').split(' ')))].filter(Boolean), waitClass: () => all(box).find((n) => n.className === 'waits').className, hits: () => all(box).filter((n) => / hit/.test(n.className || '')),
      set: (x) => { if (x.lang) lang = x.lang; if (x.answer) answer = x.answer; if (x.still !== undefined) still0 = x.still; now += x.ms || 0; drawSetup(status.setup); },
      tick: () => ticks.forEach((f) => f()), focus: () => document.activeElement, help: () => all(box).find((n) => n.tag === 'a'), ticking: () => ticks.length };`)();
}

test('the page: the button of a setup step does what the step asks for, once, and says so at once', async () => {
  for (const [step, text, url, waits] of [['sign no-team', 'suProject', '/api/wda/open', 'suWait_project'], ['sign sign-ready', 'suSign', '/api/setup/sign', 'suWait_sign'],
    ['sign sign-other', 'suAgain', '/api/setup/sign', 'suWait_sign'], ['trust untrusted', 'suCheck', '/api/retry?p=ios', 'suWait_check'], ['cable not-paired', 'suPair', '/api/setup/pair', 'suWait_pair']]) {
    const p = setupPage();
    p.show(step);
    const [b] = p.buttons();
    assert.deepStrictEqual([p.buttons().length, b.textContent, p.waits()], [1, text, []], step);
    const one = b.onclick(), two = b.onclick();
    // Before any answer: the button is off, and the words are there.
    assert.deepStrictEqual([p.buttons()[0].attrs['aria-disabled'], p.waits(), p.said], ['true', [waits], [waits]], step);
    await one; await two;
    assert.deepStrictEqual(p.calls, [url], step);
    p.show(step);
    assert.strictEqual(p.waits().length, 1, step);
    // The step goes on: no wait is left.
    p.show('trust starting', 'mac');
    assert.deepStrictEqual([p.waits(), p.buttons().length], [[], 0], step);
  }
  const none = setupPage();
  none.show('sign no-account');
  assert.strictEqual(none.buttons().length, 0);
  const two = setupPage();
  two.show('sign choose-team', 'user', [{ id: 'A', name: 'One' }, { id: 'B', name: 'Two' }]);
  await two.buttons()[1].onclick();
  assert.deepStrictEqual([two.calls, two.buttons().map((b) => b.attrs['aria-disabled'])], [['/api/setup/sign?team=B'], ['true', 'true']]);
});

test('the page: a redraw of the setup leaves the focus on the same button, link or mark', async () => {
  const p = setupPage(), teams = [{ id: 'A', name: 'One' }, { id: 'B', name: 'Two' }];
  p.show('sign choose-team', 'user', teams);
  p.set({ answer: { error: 'busy' } });
  p.buttons()[1].focus();
  await p.focus().onclick(); // refused: drawn anew, twice
  assert.ok(p.focus() === p.buttons()[1]);
  await p.focus().onclick();
  assert.deepStrictEqual(p.calls, ['/api/setup/sign?team=B', '/api/setup/sign?team=B']);
  p.help().focus();
  p.show('trust untrusted');
  assert.ok(p.focus() === p.help());
  p.marks()[2].focus();
  p.set({ answer: {} });
  await p.buttons()[0].onclick();
  assert.ok(p.focus() === p.marks()[2]);
  // The button is gone: the first one there is, or the link.
  p.buttons()[0].focus();
  p.show('sign sign-ready');
  assert.ok(p.focus() === p.buttons()[0]);
  p.show('sign signing', 'mac');
  assert.ok(p.focus() === p.help());
});

test('the page: a wait of the setup ends by itself, for Xcode with what to look at', async () => {
  const p = setupPage();
  p.show('sign no-team');
  await p.buttons()[0].onclick();
  p.set({ ms: 59000 });
  assert.deepStrictEqual([p.waits().length, p.text().includes('suLate')], [1, false]);
  p.set({ ms: 1000 });
  assert.deepStrictEqual([p.waits(), p.text().includes('suLate'), p.buttons()[0].attrs['aria-disabled']], [[], true, undefined]);
  // Pressed again it waits anew; the words go with the step.
  await p.buttons()[0].onclick();
  assert.deepStrictEqual([p.waits().length, p.text().includes('suLate'), p.calls.length], [1, false, 2]);
  p.set({ ms: 60000 });
  p.show('sign sign-ready');
  p.show('sign no-team');
  assert.ok(!p.text().includes('suLate'));
  // The others end after 10 s without a word, and an error ends a wait at once.
  const q = setupPage();
  q.show('trust link');
  await q.buttons()[0].onclick();
  q.set({ ms: 10000 });
  assert.deepStrictEqual([q.waits(), q.text().includes('suLate')], [[], false]);
  q.set({ answer: { error: 'busy' } });
  await q.buttons()[0].onclick();
  assert.deepStrictEqual([q.waits(), q.toasts], [[], ['busy']]);
});

test('the page: the drawn iPhone goes from screen to screen, one row to press on each', () => {
  for (const lang of ['en', 'ru']) for (const [step, name, count] of [['trust untrusted', 'trust', 4], ['devmode devmode', 'dev', 3]]) {
    const p = setupPage();
    p.show('tools checking', 'mac');
    p.set({ lang });
    p.show(step);
    const on = () => p.screens().map((x) => x.className.endsWith(' on'));
    assert.strictEqual(p.PICS[name].length, count);
    assert.strictEqual(p.hits().length, count, `${step}: one on each`);
    assert.deepStrictEqual(p.marks().map((b) => b.attrs['aria-label']), Array.from({ length: count }, (_, i) => `suPic${i + 1}/${count}`));
    for (let i = 0; i <= count; i += 1) { assert.strictEqual(on().indexOf(true), i % count); assert.strictEqual(on().filter(Boolean).length, 1); p.tick(); }
    // Picked by hand it stands still; the same picture stays when only the button changes.
    p.marks()[1].onclick();
    const pic = p.pic();
    assert.strictEqual(p.ticking(), 0);
    p.show(step, 'user', [{ id: 'A', name: 'x' }]);
    assert.ok(p.pic() === pic && on()[1]);
    // A step without a picture stops it.
    p.show('trust starting', 'mac');
    assert.deepStrictEqual([p.screens().length, p.ticking()], [0, 0]);
  }
  const quiet = setupPage();
  quiet.show('tools checking', 'mac');
  quiet.set({ still: true });
  quiet.show('devmode devmode');
  assert.deepStrictEqual([quiet.screens().length, quiet.ticking()], [3, 0]);
  // Every picture that a step names is there, and so is every icon.
  const p = setupPage();
  for (const [key, [, , , pic]] of Object.entries(p.ACT)) if (pic) assert.ok(pic === 'xcode' || p.PICS[pic], key);
  for (const icon of JSON.stringify(p.PICS).matchAll(/"ic":"(\w+)"/g)) assert.ok(p.ICONS[icon[1]], icon[1]);
});

// The page's own code for the mouse on the phone's screen, with the smallest of documents under it.
function touchPage() {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const cut = page.slice(page.indexOf('const at = (e, r) =>'), page.indexOf('/* ---------- bar and strips ---------- */'));
  return new Function(`let clock = 0, can = true, answers = [];
    const sent = [], timers = [], on = {};
    const performance = { now: () => clock }, setTimeout = (f, ms) => { const t = { f, at: clock + ms }; timers.push(t); return t; }, clearTimeout = (t) => { if (t) t.f = null; };
    const node = (tag) => ({ tag, kids: [], style: {}, classes: new Set(), append(...k) { for (const x of k) { x.parent = this; this.kids.push(x); } },
      remove() { if (this.parent) this.parent.kids = this.parent.kids.filter((x) => x !== this); this.parent = null; },
      classList: null, querySelectorAll() { return this.kids.filter((k) => k.className === 'touch'); }, focus() {}, setPointerCapture() {}, addEventListener(name, f) { on[name] = f; } });
    const el = (tag, props, ...kids) => { const n = Object.assign(node(tag), props || {}); n.classList = { add: (c) => n.classes.add(c), toggle: (c, on) => (on ? n.classes.add(c) : n.classes.delete(c)) }; n.append(...kids.filter(Boolean)); return n; };
    const screen = el('div'), frame = el('div'), $ = (id) => (id === 'screen' ? screen : frame);
    const stream = { img: { getBoundingClientRect: () => ({ left: 100, top: 0, width: 200, height: 400 }) } };
    const order = [], mine = () => can, phone = () => ({ reason: null }), flushText = () => { order.push('flush'); };
    const send = (body) => { sent.push(body); order.push(body.type); return new Promise((done) => answers.push(done)); };
    ${cut}
    const e = (x, y) => ({ button: 0, buttons: 1, clientX: x, clientY: y, pointerId: 1, deltaX: 0, deltaY: 0, preventDefault() {} });
    const marks = () => screen.kids.filter((k) => k.className === 'touch').map((b) => ({ spot: [b.kids[1].style.left, b.kids[1].style.top], trail: Math.round(parseFloat(b.kids[0].style.width)), is: [...b.classes].sort().join(' ') }));
    return { sent, order, marks, lost: () => on.lostpointercapture(), free: (x, y) => on.pointermove({ ...e(x, y), buttons: 0 }), noMarks: () => noMarks(), down: (x, y) => on.pointerdown(e(x, y)), move: (x, y) => on.pointermove(e(x, y)), up: (x, y) => on.pointerup(e(x, y)), cancel: () => on.pointercancel(),
      wheel: (dy) => on.wheel({ ...e(200, 200), deltaY: dy, deltaMode: 0 }), letGo: () => letGo(), control: (x) => { can = x; },
      pass(ms) { clock += ms; for (const t of timers.splice(0)) { if (t.f && t.at <= clock) t.f(); else if (t.f) timers.push(t); } },
      idle: () => new Promise((r) => setImmediate(r)),
      async answer() { answers.shift()(); await new Promise((r) => setImmediate(r)); } };`)();
}

test('the page: a touch by the mouse is shown from the press on, with its trail, until the phone has answered', async () => {
  const p = touchPage();
  // A swipe: the spot at once, then the trail to where the mouse is.
  p.down(200, 200);
  assert.deepStrictEqual(p.marks(), [{ spot: ['50%', '50%'], trail: 0, is: '' }]);
  p.pass(100);
  p.move(203, 200);
  assert.strictEqual(p.marks()[0].trail, 0, 'not moved yet');
  p.move(150, 200);
  assert.deepStrictEqual(p.marks(), [{ spot: ['25%', '50%'], trail: 50, is: '' }]);
  p.move(120, 240);
  p.up(120, 240);
  assert.deepStrictEqual(p.sent, [{ type: 'drag', x: 0.5, y: 0.5, x2: 0.1, y2: 0.6, ms: 100 }]);
  assert.deepStrictEqual(p.order, ['flush', 'drag'], 'what was typed goes first');
  assert.deepStrictEqual(p.marks(), [{ spot: ['10%', '60%'], trail: 89, is: 'sent' }]);
  await p.idle();
  p.pass(5000);
  assert.deepStrictEqual(p.marks().map((m) => m.is), ['sent'], 'it waits for the phone, however long');
  await p.answer();
  assert.strictEqual(p.marks()[0].is, 'gone sent');
  p.pass(300);
  assert.deepStrictEqual(p.marks(), []);
  // Dragged away and back: a tap, and its mark is where the tap goes.
  p.down(200, 200); p.pass(80); p.move(260, 200); p.move(202, 200); p.up(202, 200);
  assert.deepStrictEqual([p.sent.pop(), p.marks()], [{ type: 'tap', x: 0.5, y: 0.5 }, [{ spot: ['50%', '50%'], trail: 0, is: 'sent' }]]);
  await p.answer(); p.pass(300);
  // A tap, and a second one before the first is answered: each has its mark.
  p.down(150, 100); p.pass(80); p.up(150, 100);
  p.down(250, 300); p.pass(80); p.up(251, 301);
  assert.deepStrictEqual([p.sent.slice(1), p.marks().map((m) => m.is + m.trail)], [[{ type: 'tap', x: 0.25, y: 0.25 }, { type: 'tap', x: 0.75, y: 0.75 }], ['sent0', 'sent0']]);
  // A tap that still waits for its answer after half a second is no long press.
  await p.idle(); p.pass(500);
  assert.deepStrictEqual(p.marks().map((m) => m.is), ['sent', 'sent']);
  // Another phone is picked: what this one has not answered is not shown on the other.
  p.down(100, 100);
  p.noMarks();
  assert.deepStrictEqual(p.marks(), []);
  p.up(100, 100);
  assert.strictEqual(p.sent.length, 3);
  await p.answer(); await p.answer(); p.pass(300);
  assert.deepStrictEqual(p.marks(), []);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8'), /function show\(p\) \{[^}]*\n  noMarks\(\);/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8'), /\.touch\{position:absolute;inset:0;pointer-events:none;/);
});

test('the page: a long press and a drag after a still press show their ring, and a press given up leaves no mark', async () => {
  const p = touchPage();
  p.down(200, 200);
  p.pass(499);
  assert.strictEqual(p.marks()[0].is, '');
  p.pass(1);
  assert.strictEqual(p.marks()[0].is, 'held');
  p.pass(300);
  p.up(200, 200);
  assert.deepStrictEqual(p.sent, [{ type: 'drag', x: 0.5, y: 0.5, x2: 0.5, y2: 0.5, ms: 800 }]);
  await p.answer(); p.pass(300);
  // Still for 400 ms, then moved: it drags, and says so at the first move. Moved sooner it is a swipe without a ring, also later.
  p.down(200, 200); p.pass(400); p.move(220, 200);
  assert.deepStrictEqual([p.marks()[0].is, p.marks()[0].trail], ['held', 20]);
  p.pass(200); p.up(260, 200);
  assert.deepStrictEqual(p.sent[1], { type: 'drag', x: 0.5, y: 0.5, x2: 0.8, y2: 0.5, hold: 400, ms: 200 });
  await p.answer(); p.pass(300);
  p.down(200, 200); p.pass(100); p.move(220, 200); p.pass(900);
  assert.strictEqual(p.marks()[0].is, '');
  p.up(240, 200);
  assert.strictEqual(p.sent[2].ms, 200);
  await p.answer(); p.pass(300);
  // The ring says what is sent. Moved away at once and back, then held: a long press. Held, moved and back in time: a tap.
  p.down(200, 200); p.pass(50); p.move(260, 200); p.move(201, 200); p.pass(700);
  assert.strictEqual(p.marks()[0].is, '');
  p.up(201, 200);
  assert.deepStrictEqual([p.sent[3].ms, p.marks()[0].is], [750, 'held sent']);
  await p.answer(); p.pass(300);
  p.down(200, 200); p.pass(420); p.move(260, 200);
  assert.strictEqual(p.marks()[0].is, 'held');
  p.move(201, 200); p.up(201, 200);
  assert.deepStrictEqual([p.sent[4].type, p.marks()[0].is], ['tap', 'sent']);
  await p.answer(); p.pass(300);
  // Given up: by the browser, by another phone picked, by a new press without an end, by a release that never came.
  for (const end of [p.cancel, p.letGo, p.lost, () => p.free(300, 300), () => p.down(150, 150)]) {
    p.down(200, 200); p.pass(100); p.move(260, 200);
    end();
    assert.strictEqual(p.marks().filter((m) => m.trail).length, 0);
    p.cancel();
    assert.deepStrictEqual(p.marks(), []);
    p.pass(1000);
    assert.deepStrictEqual(p.marks(), [], 'no ring of a press that is over');
  }
  p.up(200, 200);
  assert.strictEqual(p.sent.length, 5);
  // Without control nothing is shown.
  p.control(false);
  p.down(200, 200);
  assert.deepStrictEqual(p.marks(), []);
});

test('the page: a swipe made of the wheel or the trackpad is shown like one of the mouse', async () => {
  const p = touchPage();
  p.wheel(120);
  p.pass(80);
  assert.strictEqual(p.sent.length, 1);
  const [{ x, y, x2, y2 }] = p.sent;
  assert.ok(x === x2 && y2 < y);
  assert.deepStrictEqual(p.marks(), [{ spot: [x2 * 100 + '%', y2 * 100 + '%'], trail: Math.round((y - y2) * 400), is: 'sent' }]);
  await p.idle(); p.pass(300);
  assert.strictEqual(p.marks().length, 1, 'until the phone has answered');
  await p.answer(); p.pass(300);
  assert.deepStrictEqual(p.marks(), []);
});

// Once a class of the page's top bar drew a black stripe over the iPhone, and another one moved the wait out of sight.
test('the page: no style of the rest of the page reaches into the pictures and the wait of the setup', async () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const css = page.match(/<style>([^]*?)<\/style>/)[1].replace(/\/\*[^]*?\*\//g, '');
  const selectors = [...css.matchAll(/([^{}]+)\{/g)].flatMap((m) => m[1].split(',')).map((x) => x.trim());
  // The place of the picture is as wide on every step, with a picture or without, so the list stands still.
  assert.match(css, /\.setup \.pic\{flex:0 0 [\d.]+rem;/);
  assert.doesNotMatch(css, /\.pic:empty/);
  // It goes by the room there is: the open help takes a part of the window.
  assert.match(css, /@container \(max-width:[\d.]+rem\)\{\.setup \.pic\{display:none\}\}/);
  assert.match(css, /\.stage\{[^}]*container-type:inline-size/);
  assert.match(page, /say\(t\('suLate'\)\.replaceAll\('\*\*', ''\)\)/); // no asterisks read aloud
  const p = setupPage(), names = new Set();
  for (const step of ['trust untrusted', 'devmode devmode', 'sign no-account', 'sign no-team']) { p.show(step); p.classes().forEach((x) => names.add(x)); }
  await p.buttons()[0].onclick();
  names.add(p.waitClass());
  for (const one of ['ip', 'clock', 'scr', 'deep', 'xc', 'waits']) assert.ok(names.has(one), one);
  for (const name of names) {
    // `.dev.on` is not about an `on` without `dev`.
    const own = selectors.filter((x) => x.split(/[\s>+~]+/).some((part) => { const all = (part.match(/\.[\w-]+/g) || []).map((c) => c.slice(1)); return all.includes(name) && all.every((c) => names.has(c)); }));
    assert.deepStrictEqual(own.filter((x) => !/^(\[data-theme=dark\] )?\.(setup|ip|xc)(?![\w-])/.test(x)), [], name);
  }
});

test('the page: a line after the last action from before the restart, and no report on those', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const take = (name) => page.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))[0];
  const placed = [];
  const line = { remove: () => placed.push('removed') };
  const row = (id) => ({ nextSibling: null, after: () => placed.push(id) });
  const run = (list) => {
    const events = new Map(list.map((e) => [e.id, e]));
    const rows = new Map(list.map((e) => [e.id, row(e.id)]));
    new Function('rows', 'events', '$', 'el', 't', `${take('markRestart')}; markRestart();`)(rows, events, () => ({ querySelector: () => null }), () => line, (k) => k);
    return placed.splice(0);
  };
  assert.deepStrictEqual(run([{ id: 1, old: true }, { id: 2, old: true }, { id: 3 }]), [2]);
  assert.deepStrictEqual(run([{ id: 3 }]), ['removed']);
  assert.strictEqual(line.textContent, 'restarted');
  const offer = new Function('status', `${take('offerSave')}; return (ev) => { const b = { style: {} }; offerSave(b, ev); return b.style.visibility; };`)({ phones: { ios: { tag: 'a' } } });
  assert.deepStrictEqual([offer({ p: 'ios', phone: 'a' }), offer({ p: 'ios', phone: null, old: true })], ['', 'hidden']);
});

test('the page: each phone keeps its own 500 actions, and another start of PhoneLab begins the list anew', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const take = (name) => page.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))[0];
  const f = new Function(`const MAX_EVENTS = ${page.match(/MAX_EVENTS = (\d+)/)[1]}; const events = new Map(); const pendingEvents = new Set(); let feedTimer = 1, feedRun = null, drawn = 0;
    const shownHere = () => true, renderFeed = () => { drawn += 1; };
    ${take('sameRun')} ${take('action')}; return { events, action, sameRun, drawn: () => drawn };`)();
  const of = (p) => [...f.events.values()].filter((e) => e.p === p).length;
  f.sameRun(1);
  f.action({ id: 1, p: 'android', kind: 'home', count: 1 }, Date.now());
  for (let id = 2; id < 700; id += 1) { f.sameRun(1); f.action({ id, p: 'ios', kind: 'home', count: 1 }, Date.now()); }
  assert.deepStrictEqual([of('ios'), of('android'), f.events.has(1), f.events.has(2), f.drawn()], [500, 1, true, false, 0]);
  f.sameRun(2);
  assert.deepStrictEqual([f.events.size, f.drawn()], [0, 1]);
});
