'use strict';
// Lets everyone in the workspace use the shared API key from their own Kuro Code, without the key ever
// leaving this server: the app sends its model request here, the key is added, and the answer is
// passed back as it arrives. It runs over a WebSocket because temporary Cloudflare addresses hold
// back streamed HTTP answers until they are complete.
const { redact } = require('../electron/agent/guard/redact');

const MAX_REQUEST = 64 * 1024 * 1024;
const MAX_AT_ONCE = 24; // per person
const PATHS = {
  openai: { POST: /^\/chat\/completions$/, GET: /^\/models$/ },
  anthropic: { POST: /^\/v1\/messages(\?beta=true)?$/, GET: /^\/v1\/models(\?[\w=&-]*)?$/ },
};
const PASS = ['anthropic-version', 'anthropic-beta'];

function createRelay({ workspace, owner, log }) {
  const active = new Map(); // user id -> how many requests

  return function relay(s, user) {
    const n = active.get(user.id) || 0;
    active.set(user.id, n + 1);
    const ac = new AbortController();
    s.on('error', () => {});
    s.on('close', () => {
      active.set(user.id, active.get(user.id) - 1);
      ac.abort();
    });
    const fail = (status, message) => {
      if (s.readyState !== s.OPEN) return;
      s.send(JSON.stringify({ status, type: 'application/json' }));
      s.send(Buffer.from(JSON.stringify({ error: { message } })));
      s.send('end');
      s.close();
    };
    if (n >= MAX_AT_ONCE) return fail(429, 'Too many requests at once with the shared key.');
    let head = null;
    let size = 0;
    const parts = [];
    s.on('message', (m, binary) => {
      if (binary) {
        size += m.length;
        if (size > MAX_REQUEST) return fail(413, 'That request is too large for the shared key.');
        return parts.push(m);
      }
      if (!head) {
        try {
          head = JSON.parse(m) || {};
        } catch {
          fail(400, 'Not a valid request.');
        }
        return undefined;
      }
      return go(head, Buffer.concat(parts)).catch((e) => {
        if (ac.signal.aborted) return;
        if (!e.status) log(`the shared key's provider could not be reached: ${redact(e.message)}`);
        fail(e.status || 502, e.status ? e.message : 'The workspace could not reach the AI provider.');
      });
    });

    async function go({ method, path, headers = {} }, body) {
      const p = await workspace.providerFor(owner);
      if (!p) return fail(400, 'There is no shared workspace key any more.');
      const { api, baseURL, apiKey } = p.cfg;
      const rule = (PATHS[api] || {})[method === 'GET' ? 'GET' : 'POST'];
      if (!rule || !['GET', 'POST'].includes(method) || !rule.test(String(path))) return fail(403, 'The shared key can only be used for chat.');
      const send = { 'Content-Type': 'application/json', ...(p.cfg.headers || {}) };
      for (const h of PASS) if (typeof headers[h] === 'string') send[h] = headers[h];
      if (apiKey) send[api === 'anthropic' ? 'x-api-key' : 'Authorization'] = api === 'anthropic' ? apiKey : `Bearer ${apiKey}`;
      const base = api === 'anthropic' ? baseURL.replace(/\/v1$/, '') : baseURL;
      const r = await fetch(base + path, { method, headers: send, body: method === 'POST' ? body : undefined, signal: ac.signal, redirect: 'manual' });
      if (r.status >= 300 && r.status < 400) return fail(502, 'The AI provider answered with a redirect.');
      s.send(JSON.stringify({ status: r.status, type: r.headers.get('content-type') || '', retryAfter: r.headers.get('retry-after') || '' }));
      if (!r.ok) s.send(Buffer.from(redact(await r.text(), apiKey)));
      else {
        for await (const chunk of r.body) {
          s.send(chunk);
          while (s.bufferedAmount > 4 * 1024 * 1024 && s.readyState === s.OPEN) await new Promise((ok) => setTimeout(ok, 20));
        }
      }
      s.send('end');
      return s.close();
    }
  };
}

module.exports = { createRelay, MAX_REQUEST };
