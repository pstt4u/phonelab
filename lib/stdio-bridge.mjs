// Lets an app that speaks MCP only over stdin/stdout, such as Claude Desktop, use the HTTP server of PhoneLab.
// Argument: the address of the server.
const address = process.argv[2] || 'http://localhost:4800/mcp';
let session = null;
let hello = Promise.resolve();
const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

async function pass(message) {
  // An answer to a request of the server has an id too, but nobody waits for an answer to it.
  const waits = message.id !== undefined && message.method !== undefined;
  const refuse = (why) => out({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: why } });
  try {
    const res = await fetch(address, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify(message),
    });
    session = res.headers.get('mcp-session-id') || session;
    const text = await res.text();
    if (!waits) return;
    const stream = (res.headers.get('content-type') || '').includes('event-stream');
    const all = (stream ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)) : [text]).map((l) => JSON.parse(l));
    // Exactly one answer, and with the id that the app waits for.
    const answer = all.find((m) => m && m.id === message.id && m.method === undefined);
    for (const m of all) if (m && typeof m.method === 'string') out(m);
    if (answer) out(answer);
    else refuse(`PhoneLab did not take it: ${all[0]?.error?.message || `status ${res.status}`}`);
  } catch (err) {
    if (!waits) return;
    if (err.cause?.code === 'ECONNREFUSED') {
      refuse(message.method === 'initialize'
        ? 'PhoneLab is not running. Ask the user to start it (the app "PhoneLab"), and then to quit this app and open it again.'
        : 'PhoneLab is not running. Ask the user to start it (the app "PhoneLab") and try again.');
    } else refuse(`PhoneLab did not answer properly: ${err.message}.${message.method === 'tools/call' ? ' It may have been done: look before you repeat it.' : ''}`);
  }
}

function take(line) {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return;
  // The session id comes with the answer to initialize: the rest waits for it.
  if (message.method === 'initialize') hello = pass(message);
  else hello.then(() => pass(message));
}

// Not readline: it also ends a line at U+2028, which may stand in a text.
let rest = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  const lines = (rest + chunk).split('\n');
  rest = lines.pop();
  lines.forEach(take);
});
// The app has gone: what still runs is dropped, and PhoneLab sees that nobody waits.
process.stdin.on('close', () => process.exit(0));
