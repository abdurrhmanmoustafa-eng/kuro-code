'use strict';
// This app's connection to a shared workspace server (server/). Signs in once, keeps the sign-in
// encrypted with the app's other keys, and passes requests and live updates between the window and
// the server. The window never sees the sign-in token.
const { WebSocket } = require('ws');
const { redact } = require('./agent/guard/redact');
const { worst } = require('./agent/guard');

const TOKEN = '_team'; // its name in the encrypted store
const REPORT_TEXT = 20000;

// Only https, except for a workspace on this same computer.
function cleanAddress(v) {
  let u;
  try {
    const s = String(v || '').trim();
    u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw new Error('Enter the workspace address, for example https://team.example.com');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.username || u.password) throw new Error('Leave the name and password out of the address.');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('The address must start with https://');
  return u.origin;
}

class TeamClient {
  constructor({ store, emit, log = () => {} }) {
    Object.assign(this, { store, emit, log, ws: null, connected: false, wait: 1000 });
  }

  settings() {
    return this.store.getSettings().team || {};
  }

  // The token is saved together with its address, so it is only ever sent to the server that gave it.
  saved() {
    try {
      return JSON.parse(this.store.getKey(TOKEN)) || {};
    } catch {
      return {};
    }
  }

  status() {
    const s = this.saved();
    return { address: s.address || this.settings().address || '', signedIn: !!s.token, connected: this.connected, shareRuns: !!this.settings().shareRuns };
  }

  changed() {
    this.emit('team:state', this.status());
  }

  // ---------------------------------------------------------------- requests
  async request(address, token, method, path, body) {
    let r;
    try {
      r = await fetch(address + path, {
        method,
        headers: { 'X-K3-Client': 'app', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error', // the token must not follow a redirect to another site
        signal: AbortSignal.timeout(90000),
      });
    } catch (e) {
      return { ok: false, status: 0, error: e.name === 'TimeoutError' ? 'The workspace took too long to answer.' : `${address} cannot be reached. Is the workspace running?` };
    }
    if (r.ok && /octet-stream/.test(r.headers.get('content-type'))) return { ok: true, status: r.status, file: Buffer.from(await r.arrayBuffer()) };
    const data = await r.json().catch(() => null);
    if (r.ok && data) return { ok: true, status: r.status, data };
    return { ok: false, status: r.status, error: (data && data.error) || `${address} did not answer like a K3 Labs workspace (${r.status}).` };
  }

  // Sign in or join. The password goes straight to the server and is not kept.
  async enter(kind, address, body) {
    const to = cleanAddress(address);
    const r = await this.request(to, null, 'POST', kind === 'join' ? '/api/join' : '/api/login', body);
    if (!r.ok) return r;
    if (!r.data.token) return { ok: false, status: 0, error: 'That server did not sign you in.' };
    this.store.setKey(TOKEN, JSON.stringify({ address: to, token: r.data.token }));
    this.store.setSettings({ team: { ...this.settings(), address: to } });
    this.connect();
    this.changed();
    return { ok: true, status: 200, data: { user: r.data.user } };
  }

  async call(method, path, body) {
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method) || !/^\/api\/[\w/-]+(\?[\w=&%.~!*'()-]*)?$/.test(path)) return { ok: false, status: 400, error: 'Not allowed.' };
    const { address, token } = this.saved();
    if (!token) return { ok: false, status: 401, error: 'Sign in to the workspace first.' };
    const r = await this.request(address, token, method, path, body);
    if (r.status === 401 || (r.ok && path === '/api/logout')) this.forget();
    return r;
  }

  forget() {
    this.store.setKey(TOKEN, '');
    this.disconnect();
    this.changed();
  }

  // ---------------------------------------------------------------- live updates
  connect() {
    this.disconnect();
    const { address, token } = this.saved();
    if (!token) return;
    const ws = new WebSocket(`${address.replace(/^http/, 'ws')}/api/live`, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 15000, maxPayload: 32 * 1024 * 1024 });
    this.ws = ws;
    ws.on('open', () => {
      this.wait = 1000;
      this.connected = true;
      this.changed();
    });
    ws.on('ping', () => (this.heard = Date.now()));
    ws.on('message', (m) => {
      try {
        this.emit('team:event', JSON.parse(m));
      } catch {
        /* not one of ours */
      }
    });
    ws.on('error', () => {}); // 'close' follows
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.connected = false;
      if (code === 4001) return this.forget();
      this.changed();
      this.timer = setTimeout(() => this.connect(), this.wait);
      this.wait = Math.min(this.wait * 2, 60000);
    });
    // The server pings every 25 seconds. Silence means the connection is gone (sleep, new Wi-Fi).
    this.heard = Date.now();
    this.watch = setInterval(() => this.connected && Date.now() - this.heard > 70000 && ws.terminate(), 15000);
  }

  disconnect() {
    clearTimeout(this.timer);
    clearInterval(this.watch);
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    if (ws) ws.terminate();
  }

  // ---------------------------------------------------------------- sharing this app's own runs
  // Off unless its owner turns it on. Sends what they typed, the final answer, the names of changed files
  // and the filter's status when a run starts and ends. File contents are not sent.
  track({ id, title, prompt, model, host }) {
    if (!prompt || !this.settings().shareRuns || !this.saved().token) return null;
    const files = new Map();
    let filter = { status: 'unknown', notes: [] };
    let tokensIn = 0;
    let tokensOut = 0;
    const report = (more) => {
      const run = { id, title, prompt: redact(prompt).slice(0, REPORT_TEXT), model, host, ...more };
      this.call('POST', '/api/runs/report', run).then((r) => !r.ok && this.log(`[workspace] a run was not shared: ${r.error}`));
    };
    report({ status: 'running' });
    return {
      event(e) {
        if (e.type === 'call_usage') {
          tokensIn += (e.usage && e.usage.input) || 0;
          tokensOut += (e.usage && e.usage.output) || 0;
          filter = worst(filter, e.guard);
        }
        if (e.type === 'tool_end' && !e.isError && e.display && e.display.type === 'diff') {
          const p = e.display.file.replace(/\\/g, '/');
          const name = /^([a-z]:)?\//i.test(p) || p.startsWith('../') ? p.split('/').pop() : p; // no private folder names
          if (!files.has(name)) files.set(name, e.display.oldText ? 'changed' : 'created');
        }
      },
      end(outcome, latestTitle) {
        const status = outcome.stopReason === 'aborted' ? 'cancelled' : outcome.stopReason === 'error' ? 'failed' : 'done';
        report({
          title: latestTitle || title,
          status,
          output: redact(outcome.text || '').slice(0, REPORT_TEXT * 4),
          error: status === 'failed' ? redact(outcome.error || '') : '',
          files: [...files].map(([path, change]) => ({ path, change })),
          filterStatus: filter.status,
          filterNotes: filter.notes,
          tokensIn,
          tokensOut,
        });
      },
    };
  }
}

module.exports = { TeamClient, cleanAddress };
