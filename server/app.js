'use strict';
// The web side of the shared workspace: the page, the JSON API, and live updates over WebSocket.
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer, WebSocket } = require('ws');
const { PRESETS } = require('../electron/agent/providers');
const { checkModel } = require('../electron/agent/providers/health');
const { isInsideReal } = require('../electron/agent/permissions');
const { redact } = require('../electron/agent/guard/redact');
const { ApiError, Limiter, isLoopback } = require('./net');
const { Workspace, SHARED } = require('./workspace');
const { Runner } = require('./runner');
const { SharedSessions } = require('./shared-sessions');
const { createRelay, MAX_REQUEST } = require('./llm');

const MAX_BODY = 2 * 1024 * 1024;
const MAX_SESSION = 48 * 1024 * 1024; // a shared Kuro Code session, compressed
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json' };
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function createApp({ config, db, guard, log = () => {} }) {
  const ws = new Workspace({ db, config });
  const runner = new Runner({ workspace: ws, filesDir: config.filesDir, send: broadcast });
  const shared = new SharedSessions({ db, workspace: ws, send: broadcast });
  const relay = createRelay({ workspace: ws, owner: SHARED, log });
  const guesses = new Limiter(10, 15 * 60 * 1000); // wrong passwords and invite codes, per address
  const nameGuesses = new Limiter(30, 15 * 60 * 1000); // per name, whatever the address
  const sockets = new Map(); // socket -> user id
  // Behind Caddy or a tunnel, the proxy says who is calling and whether it came over https.
  const app = { publicUrl: config.publicUrl, proxied: /^https:/i.test(config.publicUrl) || !!config.tunnel };

  // ---------------------------------------------------------------- live updates
  function broadcast(type, data) {
    const msg = JSON.stringify({ type, data });
    for (const s of sockets.keys()) if (s.readyState === WebSocket.OPEN) s.send(msg);
  }
  const online = () => [...new Set(sockets.values())];
  ws.on('activity', (row) => broadcast('activity', row));
  ws.on('members', () => broadcast('members', { members: ws.members(), sharedKey: ws.keyInfo(SHARED) }));
  ws.on('workflows', () => broadcast('workflows', ws.workflows()));
  ws.on('signedOut', (id) => {
    for (const [s, uid] of sockets) if (uid === id) s.close(4001, 'signed out');
  });
  guard.on('change', () => broadcast('filter', guard.status()));
  guard.on('log', (e) => {
    if (e.status) ws.record({ action: `filter.${e.status}`, summary: `${e.model}: ${e.text}`, result: e.status === 'healthy' ? 'ok' : 'warning', detail: { model: e.model, host: e.host } });
  });

  // ---------------------------------------------------------------- who is calling
  const local = (req) => isLoopback(req.socket.remoteAddress) && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '');
  const secure = (req) => app.proxied && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  const address = (req) => (app.proxied && (req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim())) || req.socket.remoteAddress || '';
  const fromApp = (req) => req.headers['x-k3-client'] === 'app'; // Kuro Code on someone's computer, not a browser
  const cookieName = (req) => (secure(req) ? '__Host-k3' : 'k3');

  function tokenOf(req) {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
    if (bearer) return bearer[1];
    const name = cookieName(req);
    for (const c of String(req.headers.cookie || '').split(/;\s*/)) if (c.startsWith(`${name}=`)) return c.slice(name.length + 1);
    return '';
  }

  // A page on another site must not be able to act with someone's cookie.
  function sameSite(req) {
    if (!req.headers.origin) return true;
    try {
      return new URL(req.headers.origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  function signIn(req, res, user) {
    const device = fromApp(req) ? 'Kuro Code' : 'Browser';
    const { token, maxAge } = ws.startSession(user.id, device);
    if (fromApp(req)) return { user: me(user), token };
    res.setHeader('Set-Cookie', `${cookieName(req)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.round(maxAge / 1000)}${secure(req) ? '; Secure' : ''}`);
    return { user: me(user) };
  }

  const me = (u) => ({ id: u.id, name: u.name, role: u.role, shareKey: !!u.share_key });

  // Limits guessing. An attempt is counted before it is judged, so sending many at once does not help.
  async function guarded(req, name, fn) {
    const ip = `ip:${address(req)}`;
    const who = name ? [`name:${String(name).trim().toLowerCase().slice(0, 60)}`] : [];
    guesses.check(ip);
    nameGuesses.check(...who);
    guesses.count(ip);
    nameGuesses.count(...who);
    try {
      const r = await fn();
      guesses.clear(ip);
      nameGuesses.clear(...who);
      return r;
    } catch (e) {
      if (e.status !== 401 && e.status !== 403) {
        guesses.release(ip);
        nameGuesses.release(...who);
      }
      throw e;
    }
  }

  // ---------------------------------------------------------------- shared folder
  function listFiles() {
    const out = [];
    const walk = (dir, rel) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= 2000) return;
        if (e.isDirectory() && !['node_modules', '.git'].includes(e.name)) walk(path.join(dir, e.name), `${rel}${e.name}/`);
        else if (e.isFile()) {
          const st = fs.statSync(path.join(dir, e.name));
          out.push({ path: rel + e.name, size: st.size, modified: Math.round(st.mtimeMs) });
        }
      }
    };
    walk(config.filesDir, '');
    return out;
  }

  function sendFile(res, rel) {
    const file = path.resolve(config.filesDir, String(rel || ''));
    if (!rel || !isInsideReal(file, config.filesDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new ApiError(404, 'That file does not exist.');
    // Always a download: a page an agent wrote must never run on this site.
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`, 'Cache-Control': 'no-store' });
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  // ---------------------------------------------------------------- the API
  // [method, path, handler, open]. `open` routes work without signing in.
  const providers = Object.values(PRESETS).filter((p) => !p.noKey || config.allowPrivateUrls).map(({ id, name, api, baseURL, models, defaultModel, keyUrl, custom, noKey }) => ({ id, name, api, baseURL, models, defaultModel, keyUrl, custom: !!custom, noKey: !!noKey }));
  const keyOwner = (which, user) => {
    if (which === 'mine') return user.id;
    if (which === 'shared') return SHARED;
    throw new ApiError(404, 'Unknown key.');
  };
  const routes = [
    ['GET', '/api/session', ({ user }) => ({ user: user ? me(user) : null, empty: ws.activeCount() === 0 }), true],
    ['POST', '/api/join', ({ req, res, body }) => guarded(req, null, () => ws.join(body)).then((u) => signIn(req, res, u)), true],
    ['POST', '/api/login', ({ req, res, body }) => guarded(req, body.name, () => ws.login(body)).then((u) => signIn(req, res, u)), true],
    ['POST', '/api/logout', ({ req, res }) => {
      ws.endSession(tokenOf(req));
      res.setHeader('Set-Cookie', `${cookieName(req)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure(req) ? '; Secure' : ''}`);
    }],
    ['GET', '/api/state', ({ user }) => ({ me: me(user), members: ws.members(), sharedKey: ws.keyInfo(SHARED), workflows: ws.workflows(), runs: runner.list(), activity: ws.activity({ limit: 60 }), filter: guard.status(), online: online(), providers, maxUsers: config.maxUsers })],
    ['GET', '/api/activity', ({ query }) => ws.activity({ before: query.get('before'), limit: query.get('limit') })],

    ['POST', '/api/invites', ({ user }) => {
      if (user.role !== 'owner') throw new ApiError(403, 'Only the owner can invite people.');
      const inv = ws.createInvite(user.id);
      return { ...inv, link: app.publicUrl ? `${app.publicUrl}/#invite=${inv.code}` : null };
    }],
    ['DELETE', '/api/members/:id', ({ user, params }) => ws.removeMember(user, params.id)],
    ['PUT', '/api/me/sharing', ({ user, body }) => ws.setShareKey(user.id, body.on === true)],
    ['PUT', '/api/me/password', ({ req, user, body }) => guarded(req, user.name, () => ws.changePassword(user.id, body))],

    ['PUT', '/api/keys/:which', ({ user, params, body }) => ws.saveKey(user, keyOwner(params.which, user), body)],
    ['DELETE', '/api/keys/:which', ({ user, params }) => ws.deleteKey(user, keyOwner(params.which, user))],
    ['POST', '/api/keys/:which/test', async ({ user, params }) => {
      const p = await ws.providerFor(keyOwner(params.which, user));
      if (!p) throw new ApiError(400, 'Save the key first.');
      try {
        const r = await checkModel(p.cfg, p.model, { signal: AbortSignal.timeout(60000) });
        return { ok: true, ms: r.ms, tools: r.tools, toolsNote: r.toolsNote || '' };
      } catch (e) {
        return { ok: false, error: redact(e.message, p.cfg.apiKey).replace(/ Check it in Settings → Providers\./, ' Check that you copied all of it.') };
      }
    }],

    ['POST', '/api/workflows', ({ user, body }) => ws.createWorkflow(user, body)],
    ['PUT', '/api/workflows/:id', ({ user, params, body }) => ws.updateWorkflow(user, params.id, body)],
    ['DELETE', '/api/workflows/:id', ({ user, params }) => ws.deleteWorkflow(user, params.id)],

    ['GET', '/api/runs', ({ query }) => runner.list({ before: query.get('before') })],
    ['POST', '/api/runs', ({ user, body }) => runner.start(user, body)],
    ['POST', '/api/runs/report', ({ user, body }) => runner.report(user, body)],
    ['GET', '/api/runs/:id', ({ params }) => runner.view(runner.get(params.id), true)],
    ['POST', '/api/runs/:id/cancel', ({ user, params }) => runner.cancel(user, params.id)],

    ['GET', '/api/sessions', ({ user }) => shared.list(user)],
    ['DELETE', '/api/sessions', ({ user }) => shared.removeMine(user)],
    ['GET', '/api/sessions/:id', ({ params }) => shared.read(params.id)],
    ['PUT', '/api/sessions/:id', ({ user, params, body }) => shared.save(user, params.id, body)],
    ['DELETE', '/api/sessions/:id', ({ user, params }) => shared.remove(user, params.id)],
    ['POST', '/api/sessions/:id/busy', ({ user, params, body }) => shared.setBusy(user, params.id, body.on === true)],

    ['GET', '/api/files', () => listFiles()],
    ['GET', '/api/files/download', ({ res, query }) => sendFile(res, query.get('path'))],

    ['POST', '/api/filter/check', async () => {
      const p = await runner.filterTarget();
      if (!p) throw new ApiError(400, 'Save an API key first.');
      return guard.checkNow(p.cfg, p.model).catch((e) => {
        throw new ApiError(400, e.message);
      });
    }],
  ].map(([method, pattern, handler, open]) => ({ method, handler, open, names: [...pattern.matchAll(/:(\w+)/g)].map((m) => m[1]), re: new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`) }));

  async function readBody(req, max) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new ApiError(415, 'Send JSON.');
    const parts = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > max) throw new ApiError(413, 'That is too large.');
      parts.push(c);
    }
    try {
      const j = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object');
      return j;
    } catch {
      throw new ApiError(400, 'That is not valid JSON.');
    }
  }

  function sendJson(res, status, data) {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(status, { ...HEADERS, 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data === undefined ? { ok: true } : data));
  }

  async function handleApi(req, res, url) {
    const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!route) throw new ApiError(404, 'Not found.');
    if (req.method !== 'GET' && !sameSite(req)) throw new ApiError(403, 'This request came from another site.');
    const user = ws.sessionUser(tokenOf(req));
    if (!user && !route.open) throw new ApiError(401, 'Sign in first.');
    const values = route.re.exec(url.pathname).slice(1);
    const params = Object.fromEntries(route.names.map((n, i) => [n, decodeURIComponent(values[i])]));
    const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req, /^\/api\/sessions\/[^/]+$/.test(url.pathname) ? MAX_SESSION : MAX_BODY) : {};
    sendJson(res, 200, await route.handler({ req, res, user, params, body, query: url.searchParams }));
  }

  // ---------------------------------------------------------------- the page
  const zipped = new Map();
  function servePage(req, res, pathname) {
    const name = pathname === '/' ? 'team.html' : /^\/assets\/[\w.-]+$/.test(pathname) ? pathname.slice(1) : null;
    const file = name && path.join(config.webDir, name);
    if (!file || !fs.existsSync(file)) {
      res.writeHead(name === 'team.html' ? 503 : 404, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(name === 'team.html' ? 'The page has not been built yet. Start the server with: npm run server' : 'Not found');
    }
    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    const headers = { ...HEADERS, 'Content-Type': type, 'Cache-Control': name === 'team.html' ? 'no-cache' : 'public, max-age=31536000, immutable' };
    if (/text|javascript|svg/.test(type) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      const key = `${file}:${fs.statSync(file).mtimeMs}`;
      if (!zipped.has(key)) zipped.set(key, zlib.gzipSync(fs.readFileSync(file)));
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      return res.end(req.method === 'HEAD' ? undefined : zipped.get(key));
    }
    res.writeHead(200, headers);
    return req.method === 'HEAD' ? res.end() : fs.createReadStream(file).pipe(res);
  }

  const INSECURE = 'Open this workspace over https. See "Connect from different networks" in server/README.md.';
  const allowed = (req) => secure(req) || local(req) || config.allowHttp;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });
      // Passwords and keys never travel over plain http from another computer.
      if (!allowed(req)) throw new ApiError(403, INSECURE);
      if (secure(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (!['GET', 'HEAD'].includes(req.method)) throw new ApiError(405, 'Not allowed.');
      return servePage(req, res, url.pathname);
    } catch (e) {
      const status = e.status && e instanceof ApiError ? e.status : 500;
      if (status === 500) log(`error on ${req.method} ${String(req.url).split('?')[0]}: ${redact(e.stack || e.message)}`);
      return sendJson(res, status, { error: status === 500 ? 'Something went wrong on the server. Its log has the details.' : e.message });
    }
  });
  server.requestTimeout = 5 * 60 * 1000; // a long session over a slow connection

  // ---------------------------------------------------------------- WebSocket
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const llm = new WebSocketServer({ noServer: true, maxPayload: MAX_REQUEST });
  server.on('upgrade', (req, socket, head) => {
    const user = ['/api/live', '/api/llm'].includes(req.url) && allowed(req) && sameSite(req) ? ws.sessionUser(tokenOf(req)) : null;
    if (!user) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    if (req.url === '/api/llm') {
      return llm.handleUpgrade(req, socket, head, (s) => {
        s.alive = true;
        s.on('pong', () => (s.alive = true));
        relay(s, user);
      });
    }
    return wss.handleUpgrade(req, socket, head, (s) => {
      sockets.set(s, user.id);
      s.alive = true;
      s.on('pong', () => (s.alive = true));
      s.on('error', () => {});
      s.on('close', () => {
        sockets.delete(s);
        broadcast('online', online());
      });
      broadcast('online', online());
    });
  });
  // Keeps connections open through proxies, and notices ones that have gone.
  const beat = setInterval(() => {
    for (const s of [...sockets.keys(), ...llm.clients]) {
      if (!s.alive) s.terminate();
      else {
        s.alive = false;
        s.ping();
      }
    }
  }, 25000);
  beat.unref();

  return Object.assign(app, {
    server,
    workspace: ws,
    runner,
    guard,
    close() {
      clearInterval(beat);
      runner.stopAll();
      for (const s of [...sockets.keys(), ...llm.clients]) s.terminate();
      return new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections();
      });
    },
  });
}

module.exports = { createApp };
