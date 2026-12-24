// The settings of AI apps, in a home of its own. The real ones are never touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { aiApps } = require('../lib/ai-apps.js');

const URL_ = 'http://localhost:4800/mcp';
const DESKTOP = 'Library/Application Support/Claude/claude_desktop_config.json';
const VSCODE = 'Library/Application Support/Code/User/mcp.json';

function setup(t, { apps = ['Claude', 'Cursor', 'Visual Studio Code'], run, claude = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-apps-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const a of apps) fs.mkdirSync(path.join(home, 'Applications', `${a}.app`), { recursive: true });
  const calls = [];
  const file = (f) => path.join(home, f);
  const put = (f, text, mode = 0o600) => { fs.mkdirSync(path.dirname(file(f)), { recursive: true }); fs.writeFileSync(file(f), text, { mode }); };
  const get = (f) => fs.readFileSync(file(f), 'utf8');
  if (claude) { put('bin/claude', '#!/bin/sh\n'); fs.chmodSync(file('bin/claude'), 0o755); }
  // What `claude mcp` does with the settings.
  const fake = async (bin, args) => {
    calls.push(args.join(' '));
    const all = fs.existsSync(file('.claude.json')) ? JSON.parse(get('.claude.json')) : {};
    all.mcpServers ||= {};
    if (args[1] === 'add') {
      if (all.mcpServers.phonelab) throw new Error('already exists');
      all.mcpServers.phonelab = { type: 'http', url: args.at(-1) };
    } else delete all.mcpServers.phonelab;
    put('.claude.json', JSON.stringify(all));
  };
  const ai = aiApps({ home, appDirs: [file('Applications')], binDirs: [file('bin')], url: URL_, nodeBin: '/n/node', bridge: '/p/bridge.mjs', run: run || fake });
  const state = (id) => ai.states().find((a) => a.id === id).state;
  return { home, ai, state, put, get, file, calls };
}

test('an empty Mac: nothing is found, nothing can be connected, nothing is written', async (t) => {
  const { ai, home } = setup(t, { apps: [], claude: false });
  assert.deepStrictEqual(ai.states().map((a) => a.state), Array(5).fill('absent'));
  for (const { id } of ai.states()) await assert.rejects(ai.connect(id), { reason: 'absent' });
  await assert.rejects(ai.connect('nope'), { reason: 'absent' });
  assert.deepStrictEqual(fs.readdirSync(home), []);
});

test('apps without any settings: connected, and the entry is what each of them reads', async (t) => {
  const { ai, get, put } = setup(t);
  put('.codex/x', '');
  for (const { id, state } of ai.states()) {
    assert.strictEqual(state, 'off', id);
    assert.strictEqual(await ai.connect(id), 'on', id);
  }
  assert.deepStrictEqual(JSON.parse(get(DESKTOP)), { mcpServers: { phonelab: { command: '/n/node', args: ['/p/bridge.mjs', URL_] } } });
  assert.deepStrictEqual(JSON.parse(get('.cursor/mcp.json')), { mcpServers: { phonelab: { url: URL_ } } });
  assert.deepStrictEqual(JSON.parse(get(VSCODE)), { servers: { phonelab: { type: 'http', url: URL_ } } });
  assert.strictEqual(get('.codex/config.toml'), `[mcp_servers.phonelab]\nurl = "${URL_}"\n`);
  for (const { id } of ai.states()) assert.strictEqual(await ai.disconnect(id), 'off', id);
});

test('JSON: other servers and settings stay, there and back gives the same file, a copy is kept', async (t) => {
  const { ai, get, put, file } = setup(t);
  const text = JSON.stringify({ theme: 'dark', mcpServers: { mine: { command: 'x', env: { KEY: 'secret' } } }, z: [1] }, null, 4);
  put(DESKTOP, text, 0o640);
  fs.chmodSync(file(DESKTOP), 0o640);
  await ai.connect('claude-desktop');
  const now = JSON.parse(get(DESKTOP));
  assert.deepStrictEqual(now.mcpServers.mine, { command: 'x', env: { KEY: 'secret' } });
  assert.deepStrictEqual([now.theme, now.z], ['dark', [1]]);
  assert.strictEqual(get(`${DESKTOP}.before-phonelab`), text);
  assert.strictEqual(fs.statSync(file(`${DESKTOP}.before-phonelab`)).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(file(DESKTOP)).mode & 0o777, 0o640);
  await ai.disconnect('claude-desktop');
  assert.strictEqual(get(DESKTOP), text);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file(DESKTOP))).sort(), ['claude_desktop_config.json', 'claude_desktop_config.json.before-phonelab']);
});

test('an entry that leads elsewhere is shown as other, and connecting puts it right', async (t) => {
  const { ai, state, put, get } = setup(t);
  put(DESKTOP, JSON.stringify({ mcpServers: { phonelab: { command: 'node', args: ['/old/bridge.mjs'] } } }));
  assert.strictEqual(state('claude-desktop'), 'other');
  assert.strictEqual(await ai.connect('claude-desktop'), 'on');
  put('.claude.json', JSON.stringify({ mcpServers: { phonelab: { type: 'http', url: 'http://localhost:1/mcp' } } }));
  assert.strictEqual(await ai.connect('claude-code'), 'on');
});

test('settings that are not understood are left as they are', async (t) => {
  const { ai, state, put, get } = setup(t);
  for (const text of ['{ // mine\n "mcpServers": {} }', '{"mcpServers":', '[]', '"x"', 'null', '{"mcpServers":[]}', '{"mcpServers":null}']) {
    put('.cursor/mcp.json', text);
    assert.strictEqual(state('cursor'), 'unreadable', text);
    await assert.rejects(ai.connect('cursor'), { reason: 'unreadable' });
    await assert.rejects(ai.disconnect('cursor'), { reason: 'unreadable' });
    assert.strictEqual(get('.cursor/mcp.json'), text);
  }
  for (const text of ['mcp_servers = { }\n', 'mcp_servers.phonelab.url = "x"\n', '[mcp_servers]\nphonelab = { url = "x" }\n', '[mcp_servers]\n"phonelab".url = "x"\n',
    '"mcp_servers" = { a = { url = "x" } }\n', '[mcp_servers.phonelab.env]\nA = "1"\n', '[mcp_servers.phonelab]\nurl = "http://localhost:1/mcp"\n', `[mcp_servers.phonelab]\nurl = "${URL_}"\nenabled = false\n`,
    `a = 1\r\n\r\n[mcp_servers.phonelab]\r\nurl = "${URL_}"\r\n`, `[mcp_servers.phonelab]\nurl = "${URL_}"\n\nx = 1\n`, '[mcp_servers]\n"phone\\u006cab" = { url = "x" }\n', '["mcp_servers"."phone\\u006cab"]\nurl = "x"\n', `a = """\n[mcp_servers.phonelab]\nurl = "${URL_}"\n"""\n`,
    '[mcp_servers.phonelab]\nargs = [\n "a",\n]\n']) {
    put('.codex/config.toml', text);
    assert.strictEqual(state('codex'), 'unreadable', text);
    await assert.rejects(ai.connect('codex'), { reason: 'unreadable' });
    assert.strictEqual(get('.codex/config.toml'), text);
  }
});

test('Codex: the other tables and comments stay, there and back gives the same file', async (t) => {
  const { ai, get, put } = setup(t);
  for (const text of ['model = "x"\n\n# mine\n[mcp_servers.other]\ncommand = "y"\n\n[projects."/a b"]\ntrust_level = "trusted"\n', '', '# only a comment\n']) {
    put('.codex/config.toml', text);
    await ai.connect('codex');
    assert.ok(get('.codex/config.toml').startsWith(text));
    await ai.disconnect('codex');
    assert.strictEqual(get('.codex/config.toml').trimEnd(), text.trimEnd());
  }
  put('.codex/config.toml', `[mcp_servers.phonelab]\nurl = "${URL_}"\n\n# about a\n[a]\nb = 1\n`);
  await ai.disconnect('codex');
  assert.strictEqual(get('.codex/config.toml').trimStart(), '# about a\n[a]\nb = 1\n');
});

test('Codex: texts of several lines and saved approvals', async (t) => {
  const { ai, state, get, put } = setup(t);
  const text = `a = """
[mcp_servers.other]
url = "x" # c
"""
[projects."/p/phonelab"]
trust_level = "trusted"
`;
  put('.codex/config.toml', text);
  assert.strictEqual(state('codex'), 'off');
  assert.strictEqual(await ai.connect('codex'), 'on');
  assert.ok(get('.codex/config.toml').startsWith(text));
  put('.codex/config.toml', `${get('.codex/config.toml')}\n[mcp_servers.phonelab.tools.tap]\napproval_mode = "approve"\n\n[z]\nq = 1\n`);
  assert.strictEqual(state('codex'), 'on');
  await ai.disconnect('codex');
  assert.strictEqual(get('.codex/config.toml'), `${text}\n[z]\nq = 1\n`);
});

test('the rights stay, a read-only file and a link to nowhere are left alone, a change of another program is not lost', async (t) => {
  const { ai, get, put, file } = setup(t);
  put('.cursor/mcp.json', '{}');
  fs.chmodSync(file('.cursor/mcp.json'), 0o664);
  await ai.connect('cursor');
  assert.strictEqual(fs.statSync(file('.cursor/mcp.json')).mode & 0o777, 0o664);
  put(VSCODE, '{}');
  fs.chmodSync(file(VSCODE), 0o444);
  await assert.rejects(ai.connect('vscode'), { reason: 'not-written' });
  assert.strictEqual(get(VSCODE), '{}');
  fs.mkdirSync(path.dirname(file(DESKTOP)), { recursive: true });
  fs.symlinkSync(file('nowhere'), file(DESKTOP));
  await assert.rejects(ai.connect('claude-desktop'), { reason: 'not-written' });
  assert.ok(fs.lstatSync(file(DESKTOP)).isSymbolicLink());
  // Saved by the app after we have read the settings, before ours are put in place.
  const chmod = fs.chmodSync;
  t.after(() => { fs.chmodSync = chmod; });
  fs.chmodSync = (...a) => { chmod(...a); fs.writeFileSync(file('.cursor/mcp.json'), '{"new":1}'); };
  await assert.rejects(ai.disconnect('cursor'), { reason: 'changed' });
  fs.chmodSync = chmod;
  assert.strictEqual(get('.cursor/mcp.json'), '{"new":1}');
  assert.deepStrictEqual(fs.readdirSync(file('.cursor')).sort(), ['mcp.json', 'mcp.json.before-phonelab']);
});

test('a link to the settings stays a link', async (t) => {
  const { ai, get, put, file } = setup(t);
  put('dotfiles/mcp.json', '{}');
  fs.mkdirSync(file('.cursor'));
  fs.symlinkSync(file('dotfiles/mcp.json'), file('.cursor/mcp.json'));
  await ai.connect('cursor');
  assert.ok(fs.lstatSync(file('.cursor/mcp.json')).isSymbolicLink());
  assert.ok(JSON.parse(get('dotfiles/mcp.json')).mcpServers.phonelab);
});

test('Claude Code: only its own command changes the settings, and a silent failure is not called done', async (t) => {
  const a = setup(t);
  a.put('.claude.json', '{"projects":{"x":1}}');
  await a.ai.connect('claude-code');
  assert.strictEqual(a.get('.claude.json.before-phonelab'), '{"projects":{"x":1}}');
  await a.ai.connect('claude-code'); // is on: nothing to do
  await a.ai.disconnect('claude-code');
  assert.deepStrictEqual(a.calls, [`mcp add --transport http --scope user phonelab ${URL_}`, 'mcp remove --scope user phonelab']);
  assert.deepStrictEqual(JSON.parse(a.get('.claude.json')).projects, { x: 1 });
  const silent = setup(t, { run: async () => {} });
  await assert.rejects(silent.ai.connect('claude-code'), { reason: 'not-written' });
  const broken = setup(t, { run: async () => { throw new Error('x'); } });
  await assert.rejects(broken.ai.connect('claude-code'), { reason: 'not-written' });
});

test('two changes at once: both are kept', async (t) => {
  const { ai, state } = setup(t);
  await Promise.all([ai.connect('cursor'), ai.connect('vscode'), ai.connect('claude-desktop'), ai.connect('claude-code')]);
  for (const id of ['cursor', 'vscode', 'claude-desktop', 'claude-code']) assert.strictEqual(state(id), 'on');
});

// Sends lines to the bridge and gives the answers.
function bridge(t, url) {
  const child = spawn(process.execPath, [path.join(__dirname, '../lib/stdio-bridge.mjs'), url]);
  t.after(() => child.kill());
  const got = [];
  let rest = '';
  let wake = () => {};
  child.stdout.on('data', (d) => { const l = (rest + d).split('\n'); rest = l.pop(); got.push(...l.map((x) => JSON.parse(x))); wake(); });
  return { child, got, send: (m) => child.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`),
    answers: async (n) => { while (got.length < n) await new Promise((r) => { wake = r; }); return got; } };
}

test('the bridge: the session is kept, both forms of answer pass, notifications get none', { timeout: 10000 }, async (t) => {
  const seen = [];
  const server = http.createServer((q, r) => {
    let body = '';
    q.on('data', (d) => { body += d; }).on('end', () => {
      const m = JSON.parse(body);
      seen.push([m.method, q.headers['mcp-session-id']]);
      if (m.method === 'initialize') return setTimeout(() => { r.setHeader('mcp-session-id', 's1'); r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ id: m.id, result: 1 })); }, 100);
      if (m.id === undefined) { r.statusCode = 202; return r.end(); }
      r.setHeader('content-type', 'text/event-stream');
      r.end(`data: ${JSON.stringify({ id: m.id, result: 2 })}\n\n`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const b = bridge(t, `http://127.0.0.1:${server.address().port}/mcp`);
  b.send('not json');
  b.send({ id: 1, method: 'initialize' });
  b.send({ method: 'notifications/initialized' });
  b.send({ id: 2, method: 'tools/list' });
  assert.deepStrictEqual(await b.answers(2), [{ id: 1, result: 1 }, { id: 2, result: 2 }]);
  assert.deepStrictEqual(seen[0], ['initialize', undefined]);
  assert.ok(seen.slice(1).every(([, s]) => s === 's1') && seen.length === 3);
  const gone = new Promise((r) => b.child.on('exit', r));
  b.child.stdin.end();
  assert.strictEqual(await gone, 0);
});

test('the bridge: PhoneLab does not run, and the AI is told what to do', { timeout: 10000 }, async (t) => {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  const b = bridge(t, `http://127.0.0.1:${port}/mcp`);
  b.send({ id: 7, method: 'initialize' });
  const [a] = await b.answers(1);
  assert.strictEqual(a.id, 7);
  assert.match(a.error.message, /not running/);
});

test('the bridge: every request gets one answer with its own id, whatever comes back', { timeout: 10000 }, async (t) => {
  const got = [];
  const server = http.createServer((q, r) => {
    let body = '';
    q.on('data', (d) => { body += d; }).on('end', () => {
      const m = JSON.parse(body);
      got.push(m);
      r.setHeader('content-type', 'application/json');
      if (m.method === 'big') { r.statusCode = 413; return r.end('{"jsonrpc":"2.0","id":null,"error":{"code":1,"message":"too big"}}'); }
      if (m.method === 'foreign') return r.end('{"ok":false}');
      if (m.method === 'html') return r.end('<html>');
      if (m.method === 'tools/call') return q.socket.destroy();
      r.end(JSON.stringify({ id: m.id, result: m.params }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const b = bridge(t, `http://127.0.0.1:${server.address().port}/mcp`);
  for (const bad of ['null', '[]', '5', '']) b.send(bad);
  ['big', 'foreign', 'html', 'tools/call'].forEach((method, id) => b.send({ id, method }));
  b.child.stdin.write('{"id":"u","method":"x","params":"a\u2028b\u2029c"}\n');
  const answers = await b.answers(5);
  for (const id of [0, 1, 2, 3, 'u']) assert.strictEqual(answers.filter((a) => a.id === id).length, 1, String(id));
  const by = (id) => answers.find((a) => a.id === id);
  assert.match(by(0).error.message, /too big/);
  assert.match(by(3).error.message, /may have been done/);
  assert.strictEqual(by('u').result, 'a\u2028b\u2029c');
  assert.strictEqual(got.length, 5);
});
