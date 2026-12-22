'use strict';
// A fetch() for the AI SDKs that goes through the workspace server, which adds the shared API key
// (server/llm.js). The key itself never reaches this computer.
const { WebSocket } = require('ws');

const PART = 256 * 1024;

function relayFetch({ address, token, prefix }) {
  return async (input, init = {}) => {
    const req = new Request(input, init);
    const body = req.method === 'GET' ? null : Buffer.from(await req.arrayBuffer());
    const signal = init.signal;
    if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${address.replace(/^http/, 'ws')}/api/llm`, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 20000, maxPayload: 64 * 1024 * 1024 });
      let stream = null;
      let done = false;
      const stop = (e) => {
        if (done) return;
        done = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        if (stream) stream.error(e);
        else reject(e);
        ws.terminate();
      };
      const onAbort = () => stop(new DOMException('Aborted', 'AbortError'));
      if (signal) signal.addEventListener('abort', onAbort);
      ws.on('open', () => {
        const headers = {};
        for (const h of ['anthropic-version', 'anthropic-beta']) if (req.headers.get(h)) headers[h] = req.headers.get(h);
        ws.send(JSON.stringify({ method: req.method, path: req.url.slice(prefix.length), headers }));
        for (let i = 0; body && i < body.length; i += PART) ws.send(body.subarray(i, i + PART));
        ws.send('go');
      });
      ws.on('message', (m, binary) => {
        if (done) return;
        if (binary) {
          if (stream) stream.enqueue(new Uint8Array(m));
          return;
        }
        if (String(m) === 'end') {
          done = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          if (stream) stream.close();
          return;
        }
        const h = JSON.parse(m);
        const out = new ReadableStream({ start: (c) => (stream = c), cancel: () => { done = true; ws.terminate(); } });
        resolve(new Response(out, { status: h.status, headers: { 'content-type': h.type || 'application/json', ...(h.retryAfter ? { 'retry-after': h.retryAfter } : {}) } }));
      });
      ws.on('unexpected-response', (_, res) => stop(new Error(res.statusCode === 401 ? 'The workspace signed you out.' : `The workspace answered ${res.statusCode}.`)));
      ws.on('error', () => stop(new Error('fetch failed: the workspace cannot be reached')));
      ws.on('close', () => stop(new Error('fetch failed: the connection to the workspace closed')));
    });
  };
}

module.exports = { relayFetch };
