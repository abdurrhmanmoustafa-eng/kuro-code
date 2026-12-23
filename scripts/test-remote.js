'use strict';
// Tests for the phone server (electron/remote.js): pairing, tokens, the pinned certificate, calls,
// binary data, the event stream and catching up after a dropped connection.
// Run with: node scripts/test-remote.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const assert = require('assert');
const { RemoteServer } = require('../electron/remote');

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}\n        ${String(e.stack || e).split('\n').slice(0, 4).join('\n        ')}`);
  }
}

// A request that only trusts the server's pinned certificate, like the iPhone app.
function req(port, fp, method, p, { body, token, headers = {}, stream } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const r = https.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        rejectUnauthorized: false,
        agent: false,
        headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      },
      (res) => {
        const got = crypto.createHash('sha256').update(res.socket.getPeerCertificate().raw).digest('hex');
        if (got !== fp) {
          res.destroy();
          return reject(new Error('certificate does not match the pinned one'));
        }
        if (stream) return resolve(res);
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* not json */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
        return undefined;
      },
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function readEvents(res, count, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const out = [];
    let buf = '';
    const t = setTimeout(() => {
      res.destroy();
      reject(new Error(`only got ${out.length} of ${count} events`));
    }, timeout);
    res.on('data', (c) => {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.startsWith(':')) continue;
        const id = (/^id: (.*)$/m.exec(block) || [])[1];
        const data = (/^data: (.*)$/m.exec(block) || [])[1];
        out.push({ id, ...JSON.parse(data) });
        if (out.length >= count) {
          clearTimeout(t);
          res.destroy();
          resolve(out);
        }
      }
    });
  });
}

(async () => {
  console.log('\nKuro Code phone server tests\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-remote-'));
  const dist = path.join(dir, 'dist');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><html><head><title>K3</title></head><body></body></html>');
  fs.writeFileSync(path.join(dist, 'assets', 'index-abcdef12.js'), 'console.log(1)');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'nope');
  const bridge = path.join(dir, 'bridge.js');
  fs.writeFileSync(bridge, 'window.k3 = {};');
  const calls = [];
  const server = new RemoteServer({
    dir: path.join(dir, 'phone'),
    staticDir: dist,
    bridgeFile: bridge,
    allow: (ch) => ch !== 'remote:pair',
    invoke: async (ch, args) => {
      calls.push({ ch, args });
      if (ch === 'echo') return args;
      if (ch === 'fail') throw new Error('it broke');
      if (ch === 'bytes') return Buffer.from('hello bytes');
      return null;
    },
    status: (after) => ({ items: [{ kind: 'done', at: 5 }, { kind: 'approval', at: 10 }].filter((n) => n.at > after), running: [] }),
  });
  const info = await server.start(0);
  const { port, fingerprint: fp } = info;
  let token;

  await test('serves the interface with the bridge script added, and nothing outside it', async () => {
    const r = await req(port, fp, 'GET', '/');
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /<script src="\/remote-bridge\.js"><\/script>/);
    assert.match(r.text, /viewport-fit=cover/);
    const b = await req(port, fp, 'GET', '/remote-bridge.js');
    assert.strictEqual(b.text, 'window.k3 = {};');
    const a = await req(port, fp, 'GET', '/assets/index-abcdef12.js');
    assert.match(a.headers['cache-control'], /immutable/);
    const esc = await req(port, fp, 'GET', '/..%2Fsecret.txt');
    assert.strictEqual(esc.status, 404, 'no path escapes the interface folder');
  });

  await test('a different certificate is refused (the phone pins this one)', async () => {
    await assert.rejects(req(port, 'f'.repeat(64), 'GET', '/health'), /pinned/);
  });

  await test('nothing works without pairing', async () => {
    const r = await req(port, fp, 'POST', '/api/invoke', { body: { channel: 'echo', args: [] } });
    assert.strictEqual(r.status, 401);
    const bad = await req(port, fp, 'POST', '/api/invoke', { body: { channel: 'echo', args: [] }, token: 'made-up' });
    assert.strictEqual(bad.status, 401);
    const p = await req(port, fp, 'POST', '/api/pair', { body: { code: 'AAAAAAAA' } });
    assert.strictEqual(p.status, 403, 'no pairing code is open yet');
  });

  await test('pairing: a wrong code fails, the right one works once, and the link carries everything', async () => {
    const pi = server.newPairing();
    const q = new URL(pi.link).searchParams;
    assert.strictEqual(q.get('c'), pi.code);
    assert.strictEqual(q.get('f'), fp);
    assert.strictEqual(q.get('p'), String(port));
    const wrong = await req(port, fp, 'POST', '/api/pair', { body: { code: 'WRONGCODE' } });
    assert.strictEqual(wrong.status, 403);
    const ok = await req(port, fp, 'POST', '/api/pair', { body: { code: pi.code.toLowerCase().replace(/(....)/, '$1-'), name: 'Test iPhone', model: 'iPhone' } });
    assert.strictEqual(ok.status, 200, ok.text);
    token = ok.json.token;
    assert.ok(token && token.length > 30);
    const again = await req(port, fp, 'POST', '/api/pair', { body: { code: pi.code } });
    assert.strictEqual(again.status, 403, 'the code works only once');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'phone', 'devices.json'), 'utf8'));
    assert.strictEqual(saved.length, 1);
    assert.ok(!JSON.stringify(saved).includes(token), 'only a hash of the token is kept');
  });

  await test('too many wrong codes lock pairing for a while', async () => {
    const s2 = new RemoteServer({ dir: path.join(dir, 'phone2'), staticDir: dist, bridgeFile: bridge, allow: () => true, invoke: async () => null, status: () => ({}) });
    const i2 = await s2.start(0);
    s2.newPairing();
    for (let i = 0; i < 8; i++) await req(i2.port, i2.fingerprint, 'POST', '/api/pair', { body: { code: 'XXXX' } });
    const locked = await req(i2.port, i2.fingerprint, 'POST', '/api/pair', { body: { code: s2.pairing.code } });
    assert.strictEqual(locked.status, 429);
    await s2.stop();
  });

  await test('calls reach the handlers; blocked ones and errors come back clearly', async () => {
    const r = await req(port, fp, 'POST', '/api/invoke', { token, body: { channel: 'echo', args: [1, 'two', { three: 3 }] } });
    assert.deepStrictEqual(r.json, { ok: true, result: [1, 'two', { three: 3 }] });
    const blocked = await req(port, fp, 'POST', '/api/invoke', { token, body: { channel: 'remote:pair', args: [] } });
    assert.strictEqual(blocked.status, 403);
    const f = await req(port, fp, 'POST', '/api/invoke', { token, body: { channel: 'fail', args: [] } });
    assert.deepStrictEqual(f.json, { ok: false, error: 'it broke' });
  });

  await test('binary data crosses both ways (voice recordings, audio)', async () => {
    const audio = Buffer.from([0, 1, 2, 250, 255]);
    await req(port, fp, 'POST', '/api/invoke', { token, body: { channel: 'echo', args: [{ __b64: audio.toString('base64') }, 'audio/mp4'] } });
    const got = calls[calls.length - 1].args[0];
    assert.ok(Buffer.isBuffer(got) && got.equals(audio));
    const r = await req(port, fp, 'POST', '/api/invoke', { token, body: { channel: 'bytes', args: [] } });
    assert.strictEqual(Buffer.from(r.json.result.__b64, 'base64').toString(), 'hello bytes');
  });

  await test('the event stream delivers events, and a phone that dropped off catches up', async () => {
    const res = await req(port, fp, 'GET', '/api/events', { token, stream: true });
    assert.strictEqual(res.headers['content-type'], 'text/event-stream');
    const p = readEvents(res, 3);
    setTimeout(() => {
      server.broadcast('agent:event', { sessionId: 's1', type: 'text_delta', text: 'Hi' });
      server.broadcast('agent:event', { sessionId: 's1', type: 'run_end' });
    }, 100);
    const ev = await p;
    assert.strictEqual(ev[0].c, 'remote:reset', 'a fresh connection starts by reloading');
    assert.deepStrictEqual(ev[1].p, { sessionId: 's1', type: 'text_delta', text: 'Hi' });
    // missed two events while away: they arrive on reconnect, with no reset
    const lastSeen = ev[2].id;
    server.broadcast('agent:event', { n: 1 });
    server.broadcast('agent:event', { n: 2 });
    const res2 = await req(port, fp, 'GET', '/api/events', { token, stream: true, headers: { 'Last-Event-ID': lastSeen } });
    const ev2 = await readEvents(res2, 2);
    assert.deepStrictEqual(
      ev2.map((e) => e.p.n),
      [1, 2],
    );
    // a stream id from before the PC restarted means reload
    const res3 = await req(port, fp, 'GET', '/api/events', { token, stream: true, headers: { 'Last-Event-ID': 'deadbeef.5' } });
    const ev3 = await readEvents(res3, 1);
    assert.strictEqual(ev3[0].c, 'remote:reset');
  });

  await test('long polling gets the same events, for links that hold streams back', async () => {
    const first = await req(port, fp, 'GET', '/api/poll?last=', { token });
    assert.strictEqual(first.json.reset, true, 'a fresh start reloads');
    let last = first.json.last;
    // nothing new: the request waits, then returns as soon as something happens
    const t0 = Date.now();
    const waiting = req(port, fp, 'GET', `/api/poll?last=${last}`, { token });
    setTimeout(() => {
      server.broadcast('agent:event', { n: 'a' });
      server.broadcast('agent:event', { n: 'b' });
    }, 300);
    const got = await waiting;
    assert.ok(Date.now() - t0 >= 250 && Date.now() - t0 < 3000, `answered after ${Date.now() - t0}ms`);
    assert.deepStrictEqual(got.json.events.map((e) => e.p.n), ['a', 'b']);
    last = got.json.last;
    // missed events come straight back
    server.broadcast('agent:event', { n: 'c' });
    const missed = await req(port, fp, 'GET', `/api/poll?last=${last}`, { token });
    assert.deepStrictEqual(missed.json.events.map((e) => e.p.n), ['c']);
    assert.ok(server.info().connected.length >= 1, 'a polling phone shows as connected');
    const bad = await req(port, fp, 'GET', '/api/poll?last=', {});
    assert.strictEqual(bad.status, 401);
  });

  await test('notifications: only items after the last one the phone saw', async () => {
    const r = await req(port, fp, 'GET', '/api/status?after=5', { token });
    assert.deepStrictEqual(
      r.json.items.map((i) => i.kind),
      ['approval'],
    );
  });

  await test('removing a phone cuts it off at once', async () => {
    const res = await req(port, fp, 'GET', '/api/events', { token, stream: true });
    const closed = new Promise((r) => res.on('close', r));
    res.resume();
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(server.info().connected.length, 1);
    server.revoke(server.devices()[0].id);
    await closed;
    const r = await req(port, fp, 'POST', '/api/invoke', { token, body: { channel: 'echo', args: [] } });
    assert.strictEqual(r.status, 401);
  });

  await test('the certificate stays the same across restarts, so pairing survives', async () => {
    await server.stop();
    const again = new RemoteServer({ dir: path.join(dir, 'phone'), staticDir: dist, bridgeFile: bridge, allow: () => true, invoke: async () => null, status: () => ({}) });
    const i = await again.start(0);
    assert.strictEqual(i.fingerprint, fp);
    await again.stop();
  });

  fs.rmSync(dir, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
