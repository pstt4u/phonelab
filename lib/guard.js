// Lets in only this Mac's own pages and scripts: no other web origin, no DNS rebinding.
const HOSTS = ['localhost', '127.0.0.1'];

// linkPaths: pages that a link on another site may open. Never a page that acts by itself, like the Inspector with autoStart.
function createGuard(originPorts, linkPaths = []) {
  const origins = new Set(originPorts.flatMap((port) => HOSTS.map((h) => `http://${h}:${port}`)));
  return (req) => {
    const port = req.socket.localPort;
    const host = String(req.headers.host || '').toLowerCase();
    if (!HOSTS.some((h) => host === `${h}:${port}`)) return false;
    const { origin } = req.headers;
    // Our own page may reach us under the other loopback name, which the browser calls cross-site.
    if (origin !== undefined) return origins.has(origin);
    const link = req.method === 'GET' && linkPaths.includes(req.url) && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
    return req.headers['sec-fetch-site'] !== 'cross-site' || link;
  };
}

module.exports = { createGuard };
