// Finds the AI apps on this Mac and puts PhoneLab into their MCP settings, or takes it out.
// Only the entry "phonelab" is ever touched. What cannot be read for sure is not written.
const fs = require('fs');
const path = require('path');

const NAME = 'phonelab';
const COPY = '.before-phonelab'; // the settings as they were before the last change

const stop = (reason, message) => Object.assign(new Error(message), { reason });
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw stop('unreadable', `cannot read ${file}`);
  }
}

// Whole or not at all, with the same rights, and through a link to the file it names.
function write(file, before, after) {
  let target = file;
  try { target = fs.realpathSync(file); } catch {
    if (fs.lstatSync(file, { throwIfNoEntry: false })) throw stop('not-written', `${file} is a link that leads nowhere`);
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { throw stop('not-written', `cannot write ${file}`); }
  }
  const mode = before === null ? 0o600 : fs.statSync(target).mode & 0o777;
  const temp = `${target}.phonelab-${process.pid}`;
  try {
    if (before !== null) {
      fs.accessSync(target, fs.constants.W_OK); // it may be read-only on purpose
      fs.rmSync(target + COPY, { force: true });
      fs.writeFileSync(target + COPY, before, { mode: 0o600 });
    }
    fs.writeFileSync(temp, after, { mode });
    fs.chmodSync(temp, mode); // umask may have cut it
    // The app may have saved its settings meanwhile.
    if (read(target) !== before) throw stop('changed', `${file} has just been changed by another program`);
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err.reason ? err : stop('not-written', `cannot write ${file}`);
  }
}

// Settings in JSON: { [key]: { phonelab: entry } }.
function jsonSettings(file, key, entry) {
  const load = () => {
    const text = read(file);
    let all = {};
    if (text !== null && text.trim()) {
      try { all = JSON.parse(text); } catch { throw stop('unreadable', `${file} is not plain JSON`); }
    }
    if (!isObject(all) || (all[key] !== undefined && !isObject(all[key]))) throw stop('unreadable', `${file} has an unknown form`);
    return { text, all };
  };
  const save = (text, all) => {
    const indent = ((text || '').match(/\n([ \t]+)/) || [])[1] || '  ';
    write(file, text, JSON.stringify(all, null, indent) + (text === null || text.endsWith('\n') ? '\n' : ''));
  };
  return {
    state() {
      const { all } = load();
      const now = Object.hasOwn(all[key] || {}, NAME) ? all[key][NAME] : undefined;
      if (now === undefined) return 'off';
      return isObject(now) && Object.keys(entry).every((k) => same(now[k], entry[k])) ? 'on' : 'other';
    },
    connect() {
      const { text, all } = load();
      all[key] = { ...all[key], [NAME]: entry };
      save(text, all);
    },
    disconnect() {
      const { text, all } = load();
      if (!Object.hasOwn(all[key] || {}, NAME)) return;
      delete all[key][NAME];
      save(text, all);
    },
  };
}

// Settings of Codex, in TOML. There is no parser here, so only the entry as we write it is known, line by line, with
// the approvals that Codex puts under it. A file that says "phonelab" in any other way is left to its owner.
function tomlSettings(file, url) {
  const HEAD = `[mcp_servers.${NAME}]`;
  const UNDER = new RegExp(`^\\[mcp_servers\\.${NAME}\\.[\\w.-]+\\]$`);
  const SIMPLE = /^[\w-]+ = (?:"[^"\\]*"|true|false|\d+)$/;
  const load = () => {
    const text = read(file) || '';
    const odd = () => stop('unreadable', `${file} has an unknown form`);
    // Other line ends, names written with escapes, or all servers in one value.
    if (/\r/.test(text) || /^[^=\n]*\\[uUx]/m.test(text) || /^\s*["']?mcp_servers["']?\s*=/m.test(text)) throw odd();
    const lines = text.split('\n');
    const ours = new Set();
    let main = 0;
    lines.forEach((l, i) => {
      if (l !== HEAD && !UNDER.test(l)) return;
      if (l === HEAD) main++;
      ours.add(i);
      const body = [];
      for (let n = i + 1; n < lines.length && lines[n].trim() && !lines[n].startsWith('['); n++) { body.push(lines[n]); ours.add(n); }
      if (l === HEAD ? !same(body, [`url = "${url}"`]) : !body.every((x) => SIMPLE.test(x))) throw odd();
      // Inside a text of several lines it is no entry.
      if ((lines.slice(0, i).join('\n').match(/"""|'''/g) || []).length % 2) throw odd();
    });
    if (main > 1 || (!main && ours.size)) throw odd();
    // A folder of this name among the projects is no server.
    if (lines.some((l, i) => !ours.has(i) && l.includes(NAME) && !/^\[projects\."[^"\\]*"\]$/.test(l) && !/^\s*#/.test(l))) throw odd();
    // What follows an entry must be the start of another table, or it would become a part of the one before.
    for (const i of ours) {
      let n = i + 1;
      while (n < lines.length && (!lines[n].trim() || /^\s*#/.test(lines[n]))) n++;
      if (!ours.has(n) && n < lines.length && !/^\s*\[/.test(lines[n])) throw odd();
    }
    return { text: read(file), lines, ours, on: !!main };
  };
  return {
    state: () => (load().on ? 'on' : 'off'),
    connect() {
      const { text } = load();
      const before = (text || '').replace(/\n*$/, '');
      write(file, text, `${before}${before && '\n\n'}${HEAD}\nurl = "${url}"\n`);
    },
    disconnect() {
      const { text, lines, ours } = load();
      // With the empty line above each table.
      const left = lines.filter((l, i) => !ours.has(i) && !(l === '' && ours.has(i + 1) && !ours.has(i)));
      write(file, text, left.join('\n').replace(/\n*$/, left.some((l) => l) ? '\n' : ''));
    },
  };
}

// Claude Code writes its settings all the time while it works: they are only read here, its own command changes them.
function claudeCode(file, url, bin, run) {
  const entry = { type: 'http', url };
  const settings = jsonSettings(file, 'mcpServers', entry);
  const keep = () => {
    const text = read(file);
    if (text === null) return;
    try {
      fs.rmSync(file + COPY, { force: true });
      fs.writeFileSync(file + COPY, text, { mode: 0o600 });
    } catch { throw stop('not-written', `cannot write beside ${file}`); }
  };
  const command = async (...args) => {
    try { await run(bin(), ['mcp', ...args]); } catch { throw stop('not-written', 'the claude command failed'); }
  };
  return {
    state: settings.state,
    async connect() {
      keep();
      // It does not write over an entry that is there.
      if (settings.state() !== 'off') await command('remove', '--scope', 'user', NAME);
      await command('add', '--transport', 'http', '--scope', 'user', NAME, url);
    },
    async disconnect() {
      keep();
      await command('remove', '--scope', 'user', NAME);
    },
  };
}

// home; appDirs: where apps lie; binDirs: where the claude command may lie; url of the MCP server;
// nodeBin and bridge: for the apps that only start a program; run(file, args): a promise.
function aiApps({ home, appDirs, binDirs, url, nodeBin, bridge, run }) {
  const at = (...p) => path.join(home, ...p);
  const there = (p) => fs.existsSync(p);
  const app = (name) => appDirs.some((d) => there(path.join(d, `${name}.app`)));
  const claude = () => binDirs.map((d) => path.join(d, 'claude')).find((f) => {
    try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; }
  });
  const list = [
    { id: 'claude-code', name: 'Claude Code', found: () => !!claude(), ...claudeCode(at('.claude.json'), url, claude, run) },
    { id: 'claude-desktop', name: 'Claude Desktop', found: () => app('Claude'),
      ...jsonSettings(at('Library/Application Support/Claude/claude_desktop_config.json'), 'mcpServers', { command: nodeBin, args: [bridge, url] }) },
    { id: 'codex', name: 'Codex', found: () => there(at('.codex')), ...tomlSettings(at('.codex/config.toml'), url) },
    { id: 'cursor', name: 'Cursor', found: () => app('Cursor') || there(at('.cursor')), ...jsonSettings(at('.cursor/mcp.json'), 'mcpServers', { url }) },
    { id: 'vscode', name: 'VS Code', found: () => app('Visual Studio Code'),
      ...jsonSettings(at('Library/Application Support/Code/User/mcp.json'), 'servers', { type: 'http', url }) },
  ];
  // absent, off, on, other (an entry with this name that is not as ours), or unreadable.
  const look = (a) => {
    if (!a.found()) return 'absent';
    try { return a.state(); } catch (err) { return err.reason || 'unreadable'; }
  };
  const states = () => list.map((a) => ({ id: a.id, name: a.name, state: look(a) }));

  // One change at a time.
  let last = Promise.resolve();
  const change = (id, what) => {
    const mine = last.then(async () => {
      const a = list.find((x) => x.id === id);
      if (!a || !a.found()) throw stop('absent', 'this app is not on this Mac');
      const goal = what === 'connect' ? 'on' : 'off';
      if (a.state() !== goal) await a[what]();
      // Said only when it is seen in the settings.
      if (a.state() !== goal) throw stop('not-written', 'the settings did not change');
      return look(a);
    });
    last = mine.catch(() => {});
    return mine;
  };
  return { states, connect: (id) => change(id, 'connect'), disconnect: (id) => change(id, 'disconnect') };
}

module.exports = { aiApps };
