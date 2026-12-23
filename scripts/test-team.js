'use strict';
// Tests of the model filter and the shared workspace server, against mock AI providers.
// Run: npm run test:team
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { WebSocket } = require('ws');
const { startMockServer } = require('./mock-llm');
const { ModelGuard } = require('../electron/agent/guard');
const canary = require('../electron/agent/guard/canary');
const checks = require('../electron/agent/guard/checks');
const { redact } = require('../electron/agent/guard/redact');
const { getAdapter } = require('../electron/agent/providers');
const { readConfig } = require('../server/config');
const { startServer } = require('../server');
const { isPrivate, checkProviderUrl } = require('../server/net');

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push(true);
    console.log(`  PASS  ${name}  (${Date.now() - t0}ms)`);
  } catch (e) {
    results.push(false);
    console.log(`  FAIL  ${name}\n        ${String(e.stack).split('\n').slice(0, 6).join('\n        ')}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`Timed out waiting for ${label}`);
    await sleep(25);
  }
}

const KEY = 'sk-test-PRIMARYKEY1234567890abcd';
const FALLBACK_KEY = 'sk-test-FALLBACKKEY0987654321wxyz';
const ask = (cfg, text, extra = {}) => getAdapter(cfg.api).streamTurn({ cfg, model: 'big-model-1', system: 'You are helpful.', messages: [{ role: 'user', content: [{ type: 'text', text }] }], tools: [], effort: 'high', settings: { webSearch: false }, onEvent: () => {}, ...extra });
const canaries = (mock) => mock.requests.filter((r) => /You trace code exactly/.test(JSON.stringify(r.body))).length;
const COMPLEX = 'Implement a rate limiter and explain why it is correct, step by step.\n1. Write the code\n2. Review the edge cases\n3. Compare it with a token bucket';

(async () => {
  const primary = await startMockServer({});
  const backup = await startMockServer({});
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k3-team-'));
  const cfg = (api = 'openai') => ({ id: 'custom', name: 'Test provider', api, baseURL: api === 'openai' ? `${primary.url}/v1` : primary.url, apiKey: KEY, custom: true, streamUsage: true });
  const fallback = () => ({ baseURL: `${backup.url}/v1`, apiKey: FALLBACK_KEY, model: 'backup-model' });
  const newGuard = (o = {}) => new ModelGuard({ canary: 'always', getFallback: () => ({}), confirmMs: 60, minGapMs: 0, ...o }).install();
  const reset = () => {
    for (const m of [primary, backup]) {
      m.requests.length = 0;
      for (const k of Object.keys(m.state)) if (k !== 'usageInput') delete m.state[k];
    }
  };

  console.log('\nModel filter');

  await test('canary: fresh numbers, one exact answer, and every trap changes it', () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const q = canary.make();
      seen.add(q.prompt);
      assert.match(q.expected, /^-?\d+,-?\d+,-?\d+\|-?\d+\|-?\d+\|210ba$/);
      assert.notStrictEqual(canary.evaluate(q.prompt.split('\n\n')[1].replace('xs.sort()', 'xs.sort((a, b) => a - b)')), q.expected);
    }
    assert.ok(seen.size > 190, 'questions do not repeat');
    assert.ok(canary.passes('Let me think...\n```\n2,0,-5|-3|2|210ba\n```', '2,0,-5|-3|2|210ba'));
    assert.ok(canary.passes('<think>1,1,1|1|1|210ba</think>Output: `2, 0, -5|-3|2|210ba`.', '2,0,-5|-3|2|210ba'));
    assert.ok(!canary.passes('2,0,-5|-3|2|b10a2', '2,0,-5|-3|2|210ba'));
    assert.ok(!canary.passes('', '2,0,-5|-3|2|210ba'));
    // The expected answer is what real Node prints, in a separate process.
    const q = canary.make();
    assert.strictEqual(execFileSync(process.execPath, ['-e', q.prompt.split('\n\n')[1]], { encoding: 'utf8' }).trim(), q.expected);
  });

  await test('model names: dates and prefixes match, a smaller model does not', () => {
    for (const [a, b] of [['gpt-5', 'gpt-5-2026-01-31'], ['openai/gpt-5:free', 'gpt-5'], ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'], ['gemini-2.5-pro', 'models/gemini-2.5-pro'], ['anthropic/claude-opus-4.1', 'claude-opus-4-1-20250805'], ['devstral-medium-latest', 'devstral-medium-2507'], ['x', null]]) assert.ok(checks.sameModel(a, b), `${a} = ${b}`);
    for (const [a, b] of [['gpt-5', 'gpt-5-mini'], ['claude-opus-5-5', 'claude-haiku-5-5'], ['gemini-2.5-pro', 'gemini-2.5-flash'], ['claude-opus-5-5', 'claude-opus-5']]) assert.ok(!checks.sameModel(a, b), `${a} != ${b}`);
    assert.ok(canary.applies({ baseURL: 'https://x.com' }, 'claude-opus-5-5'));
    for (const m of ['gpt-5-mini', 'claude-haiku-4-5', 'gemini-2.5-flash', 'llama3.1:8b']) assert.ok(!canary.applies({ baseURL: 'https://x.com' }, m), m);
    assert.ok(!canary.applies({ baseURL: 'http://localhost:11434/v1', noKey: true }, 'qwen3-coder'));
  });

  await test('API keys are removed from text', () => {
    const t = redact(`Incorrect key sk-ant-api03-abcDEF123456789 and Bearer abcdef1234567 at https://me:pass@x.com, custom plainkey99 gsk_abcdefgh12345`, 'plainkey99');
    for (const bad of ['abcDEF', 'abcdef1234567', 'me:pass', 'plainkey99', 'gsk_abc']) assert.ok(!t.includes(bad), `${bad} in ${t}`);
  });

  await test('passive checks: measured on every request with no extra calls', async () => {
    reset();
    const g = newGuard({ canary: 'off' });
    for (const api of ['openai', 'anthropic']) {
      const r = await ask(cfg(api), 'hello');
      assert.strictEqual(r.guard.requested, 'big-model-1');
      assert.strictEqual(r.guard.served, 'big-model-1');
      assert.ok(r.guard.ttftMs >= 0 && r.guard.totalMs >= r.guard.ttftMs && r.guard.responseChars > 0);
      assert.deepStrictEqual(r.guard.warnings, []);
    }
    assert.strictEqual(primary.requests.length, 2, 'only the real requests were sent');
    g.uninstall();
  });

  await test('passive checks: a different model, a speed jump and a lazy answer are flagged', async () => {
    reset();
    const g = newGuard({ canary: 'off' });
    primary.state.serveAs = 'big-model-1-mini';
    let r = await ask(cfg(), 'hello');
    assert.match(r.guard.warnings[0], /Asked for big-model-1, but the reply says it came from big-model-1-mini/);
    assert.strictEqual(g.status().status, 'warning');
    delete primary.state.serveAs;
    Object.assign(primary.state, { delayMs: 60, outTokens: 100 });
    for (let i = 0; i < 6; i++) r = await ask(cfg(), 'hello');
    assert.deepStrictEqual(r.guard.warnings, []);
    assert.strictEqual(g.status().status, 'healthy', '3 normal replies clear a passive warning');
    const usual = g.status().baseline.tps;
    primary.state.outTokens = 900;
    r = await ask(cfg(), 'hello');
    assert.match(r.guard.warnings[0], /tokens\/sec is .*x this model's usual/);
    assert.strictEqual(g.status().baseline.tps, usual, 'a suspicious reply does not move the baseline');
    Object.assign(primary.state, { outTokens: 12 });
    r = await ask(cfg(), COMPLEX);
    assert.match(r.guard.warnings[0], /detailed request got only 12 tokens/);
    r = await ask(cfg(), `${COMPLEX}\nReply with only one word.`);
    assert.deepStrictEqual(r.guard.warnings, [], 'a short answer that was asked for is fine');
    r = await ask(cfg(), COMPLEX, { effort: 'light' });
    assert.deepStrictEqual(r.guard.warnings, [], "the app's own quick calls are not judged on length");
    g.uninstall();
  });

  await test('canary: runs at first use without holding up the reply, then every 25 minutes of use', async () => {
    reset();
    const g = newGuard({ everyMs: 400 });
    primary.state.delayMs = 30;
    const t0 = Date.now();
    await ask(cfg(), 'hello');
    assert.ok(Date.now() - t0 < 1500);
    await until(() => g.status().lastCanary, 'the first canary');
    assert.strictEqual(g.status().lastCanary.result, 'pass');
    await ask(cfg(), 'again');
    await sleep(80);
    assert.strictEqual(canaries(primary), 1, 'not again before the time is up');
    await sleep(500);
    assert.strictEqual(canaries(primary), 1, 'an idle app spends nothing');
    await ask(cfg(), 'later');
    await until(() => canaries(primary) === 2, 'the next canary');
    g.uninstall();
  });

  await test('canary: runs after 2 suspicious replies in a row, and passing clears the warning', async () => {
    reset();
    const g = newGuard();
    await ask(cfg(), 'hello');
    await until(() => g.status().lastCanary, 'the startup canary');
    primary.state.serveAs = 'other-model';
    await ask(cfg(), 'one');
    await sleep(60);
    assert.strictEqual(canaries(primary), 1);
    assert.strictEqual(g.status().status, 'warning');
    await ask(cfg(), 'two');
    await until(() => canaries(primary) === 2 && !g.status().checking, 'the extra canary');
    assert.match(g.status().lastCanary.why, /2 suspicious replies/);
    assert.strictEqual(g.status().status, 'healthy');
    g.uninstall();
  });

  await test('failover: two failed canaries switch to the fallback, a pass switches back', async () => {
    reset();
    const lines = [];
    const file = path.join(tmp, 'filter.json');
    const g = newGuard({ getFallback: fallback, file, log: (l) => lines.push(l) });
    const seen = [];
    g.on('log', (e) => e.status && seen.push(e.status));
    primary.state.canary = 'fail';
    await ask(cfg(), 'hello');
    await until(() => g.status().status === 'fallback', 'the fallback');
    assert.deepStrictEqual(seen, ['warning', 'fallback'], 'one failure only warns');
    assert.strictEqual(canaries(primary), 2);
    // Requests now go to the other provider, with its key and model, and without foreign signatures.
    backup.requests.length = 0;
    const r = await ask(cfg(), 'x', { messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }] }, { role: 'assistant', provider: 'openai', content: [{ type: 'text', text: 'b' }], raw: [{ type: 'thinking', signature: 's' }] }, { role: 'user', content: [{ type: 'text', text: 'c' }] }] });
    assert.strictEqual(r.guard.via, 'fallback');
    assert.strictEqual(r.raw, null);
    assert.strictEqual(backup.requests.length, 1);
    assert.strictEqual(backup.requests[0].body.model, 'backup-model');
    assert.strictEqual(backup.requests[0].headers.authorization, `Bearer ${FALLBACK_KEY}`);
    // It stays on the fallback after a restart, and comes back on the next pass.
    g.uninstall();
    const g2 = newGuard({ getFallback: fallback, file, log: (l) => lines.push(l) });
    delete primary.state.canary;
    const r2 = await ask(cfg(), 'still');
    assert.strictEqual(r2.guard.via, 'fallback');
    await until(() => g2.status().status === 'healthy', 'recovery');
    assert.strictEqual((await ask(cfg(), 'back')).guard.via, 'primary');
    g2.uninstall();
    const everything = lines.join('\n') + fs.readFileSync(file, 'utf8') + JSON.stringify(g2.status());
    for (const k of [KEY, FALLBACK_KEY]) assert.ok(!everything.includes(k) && !everything.includes(k.slice(8, 20)), 'no key in the log, the file or the status');
    assert.match(lines.find((l) => /-> fallback/.test(l)), /^\[model filter\] \d{4}-\d\d-\d\dT.*big-model-1 @ 127\.0\.0\.1/);
  });

  await test('failover: without a fallback it warns; an outage or bad key is not a failure', async () => {
    reset();
    const g = newGuard();
    primary.state.canary = 'fail';
    await ask(cfg(), 'hello');
    await until(() => canaries(primary) === 2 && !g.status().checking, 'both canaries');
    assert.strictEqual(g.status().status, 'warning');
    assert.match(g.status().reason, /no fallback is set/);
    assert.strictEqual((await ask(cfg(), 'x')).guard.via, 'primary');
    g.uninstall();
    const g2 = newGuard();
    g2.startup({ ...cfg(), apiKey: 'bad-key' }, 'big-model-1');
    await until(() => g2.status().lastCanary, 'the canary with a bad key');
    assert.strictEqual(g2.status().lastCanary.result, 'no answer');
    assert.strictEqual(g2.status().status, 'healthy');
    g2.uninstall();
  });

  // ------------------------------------------------------------------ the server
  console.log('\nShared workspace');
  reset();
  const dataDir = path.join(tmp, 'data');
  const logs = [];
  const config = {
    ...readConfig({ PORT: '0', DATA_DIR: dataDir, ALLOW_PRIVATE_URLS: '1', CANARY: 'always', FALLBACK_BASE_URL: `${backup.url}/v1`, FALLBACK_API_KEY: FALLBACK_KEY, FALLBACK_MODEL: 'backup-model' }),
    guardTiming: { confirmMs: 60, minGapMs: 0 },
  };
  let srv = await startServer(config, { onLog: (l) => logs.push(l) });

  // One person: their own cookie and live connection, like two browsers in two places.
  class Client {
    constructor() {
      Object.assign(this, { cookie: '', events: [] });
    }
    async call(method, url, body, headers = {}) {
      const r = await fetch(`http://127.0.0.1:${srv.port}${url}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
      const set = r.headers.get('set-cookie');
      if (set) this.cookie = set.split(';')[0];
      this.setCookie = set || this.setCookie;
      const data = /json/.test(r.headers.get('content-type')) ? await r.json() : await r.text();
      return { status: r.status, data, headers: r.headers };
    }
    async ok(...a) {
      const r = await this.call(...a);
      assert.strictEqual(r.status, 200, `${a[0]} ${a[1]}: ${JSON.stringify(r.data)}`);
      return r.data;
    }
    async live() {
      this.ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/live`, { headers: { Cookie: this.cookie } });
      this.ws.on('message', (m) => this.events.push(JSON.parse(m)));
      this.ws.on('close', (code) => (this.closed = code));
      await new Promise((r, j) => this.ws.on('open', r).on('error', j));
    }
    of(type) {
      return this.events.filter((e) => e.type === type).map((e) => e.data);
    }
  }
  const sam = new Client();
  const alex = new Client();
  let samId;
  let alexId;
  const PASS = 'correct horse battery';

  await test('joining: single-use invites, a two-person limit and wrong passwords', async () => {
    assert.deepStrictEqual(await sam.ok('GET', '/api/session'), { user: null, empty: true });
    assert.strictEqual((await sam.call('GET', '/api/state')).status, 401);
    const first = srv.workspace.createInvite().code;
    assert.strictEqual((await sam.call('POST', '/api/join', { invite: 'AAAA-BBBB-CCCC-DDDD', name: 'Sam', password: PASS })).status, 403);
    assert.strictEqual((await sam.call('POST', '/api/join', { invite: first, name: 'Sam', password: 'short' })).status, 400);
    samId = (await sam.ok('POST', '/api/join', { invite: first.toLowerCase(), name: 'Sam', password: PASS })).user.id;
    assert.match(sam.setCookie, /HttpOnly; SameSite=Strict/);
    const inv = await sam.ok('POST', '/api/invites', {});
    assert.match(inv.code, /^([A-Z2-9]{4}-){3}[A-Z2-9]{4}$/);
    assert.strictEqual((await alex.call('POST', '/api/join', { invite: inv.code, name: 'sam', password: PASS })).status, 409, 'names are unique');
    alexId = (await alex.ok('POST', '/api/join', { invite: inv.code, name: 'Alex', password: PASS })).user.id;
    assert.strictEqual((await new Client().call('POST', '/api/join', { invite: inv.code, name: 'Eve', password: PASS })).status, 403, 'an invite works once');
    assert.strictEqual((await sam.call('POST', '/api/invites', {})).status, 409, 'two people at most');
    assert.strictEqual((await alex.call('POST', '/api/invites', {})).status, 403, 'only the owner invites');
    assert.strictEqual((await new Client().call('POST', '/api/login', { name: 'Sam', password: 'nope nope nope' })).status, 401);
    const again = new Client();
    await again.ok('POST', '/api/login', { name: ' SAM ', password: PASS });
    await again.ok('POST', '/api/logout', {});
    assert.strictEqual((await again.call('GET', '/api/state')).status, 401);
    const db = fs.readFileSync(path.join(dataDir, 'workspace.db')).toString('latin1') + fs.readFileSync(path.join(dataDir, 'workspace.db-wal')).toString('latin1');
    for (const s of [PASS, inv.code, first, sam.cookie.split('=')[1]]) assert.ok(!db.includes(s), 'passwords, codes and sign-in tokens are only stored hashed');
  });

  await test('remote access: plain http from elsewhere and other sites are refused', async () => {
    const raw = (headers, method = 'GET', url = '/api/session') => new Promise((resolve) => {
      const r = http.request({ port: srv.port, host: '127.0.0.1', method, path: url, headers }, (res) => {
        res.resume();
        resolve({ status: res.statusCode, headers: res.headers });
      });
      r.end(method === 'POST' ? '{}' : undefined);
    });
    assert.strictEqual((await raw({ Host: 'example.com' })).status, 403, 'not https');
    assert.strictEqual((await raw({ Host: 'example.com', 'X-Forwarded-Proto': 'https' })).status, 403, 'the header only counts behind a proxy');
    srv.app.proxied = true;
    const viaProxy = await raw({ Host: 'example.com', 'X-Forwarded-Proto': 'https' });
    assert.strictEqual(viaProxy.status, 200);
    assert.ok(viaProxy.headers['strict-transport-security']);
    const c = new Client();
    await c.call('POST', '/api/login', { name: 'Sam', password: PASS }, { 'X-Forwarded-Proto': 'https' });
    assert.match(c.setCookie, /^__Host-k3=.*; Secure$/);
    srv.app.proxied = false;
    assert.strictEqual((await raw({ Host: 'localhost', Cookie: sam.cookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, 'POST', '/api/invites')).status, 403);
    assert.strictEqual((await raw({ Host: 'localhost', Cookie: sam.cookie, 'Content-Type': 'text/plain' }, 'POST', '/api/logout')).status, 415);
    const evil = new WebSocket(`ws://127.0.0.1:${srv.port}/api/live`, { headers: { Cookie: sam.cookie }, origin: 'https://evil.example' });
    await assert.rejects(new Promise((r, j) => evil.on('open', r).on('error', j)), /401/);
    const anon = new WebSocket(`ws://127.0.0.1:${srv.port}/api/live`);
    await assert.rejects(new Promise((r, j) => anon.on('open', r).on('error', j)), /401/);
  });

  await test('API keys: encrypted on disk, never sent back, and tied to their owner', async () => {
    const key = { provider: 'custom', api: 'openai', baseURL: `${primary.url}/v1`, model: 'big-model-1', apiKey: KEY };
    await sam.ok('PUT', '/api/keys/mine', key);
    const st = await alex.ok('GET', '/api/state');
    assert.strictEqual(st.members.find((m) => m.id === samId).key.last4, KEY.slice(-4));
    assert.ok(!JSON.stringify(st).includes(KEY));
    const row = srv.db.get('api_keys', 'WHERE owner = ?', samId);
    assert.match(row.secret, /^v1:/);
    const secrets = require('../server/crypto');
    const master = secrets.masterKey(config);
    assert.strictEqual(secrets.decrypt(master, row.secret, samId), KEY);
    assert.throws(() => secrets.decrypt(master, row.secret, alexId), /Save it again/, 'a key moved to someone else does not open');
    // Changing the model keeps the key; changing the address needs it again.
    await sam.ok('PUT', '/api/keys/mine', { ...key, apiKey: '', model: 'big-model-1' });
    assert.strictEqual((await sam.call('PUT', '/api/keys/mine', { ...key, apiKey: '', baseURL: 'http://127.0.0.1:1/v1' })).status, 400);
    assert.deepStrictEqual(await sam.ok('POST', '/api/keys/mine/test', {}).then((r) => [r.ok, r.tools]), [true, 'yes']);
    assert.strictEqual((await alex.call('PUT', `/api/keys/${samId}`, key)).status, 404, "no way to touch someone else's key");
  });

  await test("addresses: a saved provider cannot point at the server's own network", async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '::1', 'fd00::1', '::ffff:10.0.0.1']) assert.ok(isPrivate(ip), ip);
    for (const ip of ['1.1.1.1', '2606:4700:4700::1111']) assert.ok(!isPrivate(ip), ip);
    for (const u of ['http://api.example.com', 'https://127.0.0.1/v1', 'https://localhost/v1', 'https://user:pw@example.com', 'https://[::1]/', 'file:///etc/passwd', 'nope']) await assert.rejects(checkProviderUrl(u, {}), (e) => e.status === 400, u);
    assert.strictEqual(await checkProviderUrl('https://1.1.1.1/v1/', {}), 'https://1.1.1.1/v1');
  });

  let workflow;
  await test("workflows: shared live, and one person cannot overwrite the other's change", async () => {
    await sam.live();
    await alex.live();
    await until(() => alex.of('online').some((o) => o.includes(samId) && o.includes(alexId)), 'both online');
    workflow = await sam.ok('POST', '/api/workflows', { name: 'Plan and review', description: '', steps: [{ name: 'Plan', prompt: '#scenario:team Plan this: {{input}}' }, { name: 'Review', prompt: 'Review the plan.' }] });
    await until(() => alex.of('workflows').some((w) => w[0].name === 'Plan and review'), "Alex to see Sam's workflow");
    const edited = await alex.ok('PUT', `/api/workflows/${workflow.id}`, { ...workflow, steps: [workflow.steps[0], { name: 'Review', prompt: 'Review the plan carefully.' }] });
    assert.strictEqual(edited.version, 2);
    const stale = await sam.call('PUT', `/api/workflows/${workflow.id}`, { ...workflow, name: 'Mine' });
    assert.strictEqual(stale.status, 409);
    await until(() => sam.of('activity').some((a) => a.action === 'workflow.updated' && a.requested_by === alexId && /"Review"/.test(a.summary)), "Sam to see what Alex changed");
  });

  await test('own run: live text, steps, files, filter status and result reach the other person', async () => {
    primary.state.delayMs = 200;
    const run = await sam.ok('POST', '/api/runs', { workflowId: workflow.id, prompt: 'a login page', keyMode: 'individual' });
    const done = await until(() => alex.of('run').find((r) => r.id === run.id && r.status === 'done'), "Alex to see Sam's run finish");
    assert.deepStrictEqual(done.steps.map((s) => s.status), ['done', 'done']);
    assert.deepStrictEqual(done.files.map((f) => [f.path, f.change, f.step]), [['docs/plan.md', 'created', 1], ['notes.txt', 'created', 1]]);
    assert.strictEqual(done.filter_status, 'healthy');
    assert.strictEqual(done.requested_by, samId);
    assert.strictEqual(done.executed_as, samId);
    assert.ok(alex.of('run.text').some((t) => t.id === run.id && t.text), 'text is streamed');
    delete primary.state.delayMs;
    const full = await alex.ok('GET', `/api/runs/${run.id}`);
    assert.match(full.steps[0].prompt, /Plan this: a login page/);
    assert.match(full.files[0].after, /Second step/);
    assert.deepStrictEqual(full.steps[1].actions.map((a) => a.tool), ['Edit', 'Write']);
    assert.strictEqual(fs.readFileSync(path.join(dataDir, 'files', 'notes.txt'), 'utf8'), 'reviewed\n');
    assert.deepStrictEqual((await alex.ok('GET', '/api/files')).map((f) => f.path), ['docs/plan.md', 'notes.txt']);
    const dl = await alex.call('GET', '/api/files/download?path=notes.txt');
    assert.match(dl.headers.get('content-disposition'), /^attachment/);
    for (const p of ['../workspace.db', '..%2Fsecret.key', '/etc/passwd', '']) assert.strictEqual((await alex.call('GET', `/api/files/download?path=${p}`)).status, 404, p);
  });

  await test("delegated run: needs consent for someone's own key, and records both people", async () => {
    const body = { prompt: 'Say hello', runAs: samId, files: false };
    const no = await alex.call('POST', '/api/runs', { ...body, keyMode: 'individual' });
    assert.strictEqual(no.status, 403);
    assert.match(no.data.error, /Sam has not allowed/);
    assert.strictEqual((await alex.call('POST', '/api/runs', { ...body, keyMode: 'shared' })).status, 400, 'no shared key yet');
    assert.strictEqual((await alex.call('POST', '/api/runs', { prompt: 'x', keyMode: 'individual' })).status, 400, 'Alex has no key');
    await alex.ok('PUT', '/api/keys/shared', { provider: 'custom', api: 'anthropic', baseURL: primary.url, model: 'big-model-1', apiKey: 'sk-test-SHAREDKEY-abcdefgh7777' });
    primary.requests.length = 0;
    const run = await alex.ok('POST', '/api/runs', { ...body, keyMode: 'shared' });
    const done = await until(() => sam.of('run').find((r) => r.id === run.id && r.status === 'done'), 'Sam to see the delegated run');
    assert.deepStrictEqual([done.requested_by, done.executed_as, done.key_mode], [alexId, samId, 'shared']);
    const sent = primary.requests.find((r) => /asked for this on behalf of/.test(JSON.stringify(r.body)));
    assert.ok(sent && /Alex asked for this on behalf of Sam/.test(JSON.stringify(sent.body)));
    assert.strictEqual(sent.headers.authorization, 'Bearer sk-test-SHAREDKEY-abcdefgh7777');
    assert.ok(!(sent.body.tools || []).some((t) => t.name !== 'TodoWrite'), 'no file tools when they were not given');
    // With Sam's consent, Sam's own key is used.
    await sam.ok('PUT', '/api/me/sharing', { on: true });
    const own = await alex.ok('POST', '/api/runs', { ...body, keyMode: 'individual' });
    await until(() => sam.of('run').find((r) => r.id === own.id && r.status === 'done'), "the run on Sam's key");
    assert.ok(primary.requests.some((r) => r.headers.authorization === `Bearer ${KEY}`));
    await sam.ok('PUT', '/api/me/sharing', { on: false });
    const trail = await sam.ok('GET', '/api/activity?limit=200');
    const of = (id) => trail.filter((a) => a.target === id).map((a) => [a.action, a.requested_by, a.executed_as, a.result]);
    assert.deepStrictEqual(of(run.id), [['run.done', alexId, samId, 'ok'], ['run.started', alexId, samId, 'ok']]);
    assert.ok(trail.some((a) => a.action === 'run.refused' && a.requested_by === alexId && a.executed_as === samId && a.result === 'denied'), 'refused attempts are recorded too');
  });

  await test('sandbox: a run cannot leave the shared folder, run commands or open web pages', async () => {
    fs.writeFileSync(path.join(dataDir, 'secret-note.txt'), 'TOP-SECRET-OUTSIDE');
    fs.symlinkSync(dataDir, path.join(dataDir, 'files', 'evil-link'), 'junction');
    const run = await sam.ok('POST', '/api/runs', { prompt: '#scenario:escape', keyMode: 'individual' });
    const done = await until(() => sam.of('run').find((r) => r.id === run.id && r.status === 'done'), 'the escape run');
    const full = await sam.ok('GET', `/api/runs/${run.id}`);
    fs.rmSync(path.join(dataDir, 'files', 'evil-link'));
    const out = JSON.parse(full.output.replace(/^ESCAPE-RESULTS /, ''));
    assert.strictEqual(out.length, 13);
    const master = fs.readFileSync(path.join(dataDir, 'secret.key'), 'utf8').trim();
    for (const bad of [master, 'TOP-SECRET-OUTSIDE', 'workspace.db', 'secret-note', '[fonts]', 'root:']) assert.ok(!full.output.includes(bad), `${bad} leaked: ${full.output.slice(0, 600)}`);
    // The brace pattern also matches ./*, so it may list what is inside the folder.
    assert.strictEqual(out.filter((r) => /Only files inside|Unknown tool|No matches|^notes\.txt$/.test(r)).length, 13, JSON.stringify(out, null, 1));
    assert.ok(!fs.existsSync(path.join(dataDir, 'escaped.txt')));
    assert.deepStrictEqual(done.files, []);
  });

  await test('stopping: either person can stop a run, and waiting runs are kept in order', async () => {
    primary.state.slowMs = 5000;
    const a = await sam.ok('POST', '/api/runs', { prompt: '#scenario:slow one', keyMode: 'individual' });
    const b = await sam.ok('POST', '/api/runs', { prompt: '#scenario:slow two', keyMode: 'individual' });
    await until(() => alex.of('run').find((r) => r.id === a.id && r.status === 'running'), 'the first run');
    assert.strictEqual((await sam.ok('GET', `/api/runs/${b.id}`)).status, 'queued', 'runs that share the folder take turns');
    await alex.ok('POST', `/api/runs/${b.id}/cancel`, {});
    await alex.ok('POST', `/api/runs/${a.id}/cancel`, {});
    await until(() => sam.of('run').find((r) => r.id === a.id && r.status === 'cancelled') && sam.of('run').find((r) => r.id === b.id && r.status === 'cancelled'), 'both to stop');
    const row = (await sam.ok('GET', '/api/activity')).find((x) => x.target === a.id && x.action === 'run.cancelled');
    assert.strictEqual(row.requested_by, alexId);
    assert.strictEqual((await alex.call('POST', `/api/runs/${a.id}/cancel`, {})).status, 409);
  });

  await test('filter in the workspace: status, alerts and failover are shared, keys stay out of the logs', async () => {
    assert.strictEqual((await sam.ok('GET', '/api/state')).filter.status, 'healthy');
    primary.state.canary = 'fail';
    await sam.ok('POST', '/api/filter/check', {});
    await until(() => alex.of('filter').some((f) => f.status === 'fallback'), 'Alex to see the fallback');
    backup.requests.length = 0;
    const run = await sam.ok('POST', '/api/runs', { prompt: 'Say hello', keyMode: 'individual', files: false });
    const done = await until(() => alex.of('run').find((r) => r.id === run.id && r.status === 'done'), 'a run on the fallback');
    assert.strictEqual(done.filter_status, 'fallback');
    assert.match(done.filter_notes[0], /fallback provider/);
    assert.strictEqual(backup.requests[0].headers.authorization, `Bearer ${FALLBACK_KEY}`);
    assert.ok(alex.of('activity').some((a) => a.action === 'filter.fallback' && a.requested_by === null && a.result === 'warning'));
    delete primary.state.canary;
    await sam.ok('POST', '/api/filter/check', {});
    await until(() => alex.of('filter').slice(-1)[0].status === 'healthy', 'recovery');
    const all = logs.join('\n') + JSON.stringify(sam.events) + JSON.stringify(alex.events);
    for (const k of [KEY, FALLBACK_KEY, 'SHAREDKEY']) assert.ok(!all.includes(k), 'a key was logged or sent');
    assert.ok(logs.some((l) => /Status .*-> fallback/.test(l)));
  });

  await test("sharing from the desktop app: a session's result shows up, and only its owner can change it", async () => {
    const id = 'desktop-run-0001';
    await alex.ok('POST', '/api/runs/report', { id, title: 'Fix the login bug', prompt: 'fix it', model: 'm', host: 'h', status: 'running' });
    await alex.ok('POST', '/api/runs/report', { id, title: 'Fix the login bug', prompt: `fix it with ${KEY}`, model: 'm', host: 'h', status: 'done', output: 'Fixed.', files: [{ path: 'login.js', change: 'changed' }], filterStatus: 'healthy' });
    const r = await until(() => sam.of('run').find((x) => x.id === id && x.status === 'done'), "Sam to see Alex's session");
    assert.deepStrictEqual([r.source, r.key_mode, r.files[0].path, r.requested_by], ['app', 'app', 'login.js', alexId]);
    assert.ok(!r.prompt.includes(KEY));
    assert.strictEqual((await sam.call('POST', '/api/runs/report', { id, status: 'failed' })).status, 403);
  });

  await test('audit trail: every entry has who, for whom and the result, and cannot be changed', async () => {
    const rows = srv.db.all('activity', 'ORDER BY seq');
    assert.ok(rows.length > 20);
    for (const r of rows) {
      assert.ok(r.action && r.result && r.summary && r.at);
      if (r.action.startsWith('filter.')) assert.strictEqual(r.requested_by, null);
      else assert.ok([samId, alexId].includes(r.requested_by) && [samId, alexId].includes(r.executed_as));
    }
    assert.throws(() => srv.db.raw.exec("UPDATE activity SET summary = 'x'"), /append-only/);
    assert.throws(() => srv.db.raw.exec('DELETE FROM activity'), /append-only/);
  });

  await test('restart: accounts, workflows, runs and keys are still there; a cut-off run is marked failed', async () => {
    primary.state.slowMs = 5000;
    const run = await sam.ok('POST', '/api/runs', { prompt: '#scenario:slow', keyMode: 'individual' });
    await until(() => sam.of('run').find((r) => r.id === run.id && r.status === 'running'), 'the run to start');
    srv.db.raw.exec(`UPDATE users SET share_key = 0`);
    const cut = srv.db.get('runs', 'WHERE id = ?', run.id);
    assert.strictEqual(cut.status, 'running');
    await srv.stop();
    const db = require('../server/db').open(dataDir);
    db.update('runs', 'id', run.id, { status: 'running' }); // as if the power had gone
    db.close();
    srv = await startServer(config, { onLog: (l) => logs.push(l) });
    const st = await sam.ok('GET', '/api/state');
    assert.strictEqual(st.runs.find((r) => r.id === run.id).status, 'failed');
    assert.strictEqual(st.workflows.length, 1);
    assert.strictEqual(st.members.length, 2);
    await until(() => srv.guard.status().lastCanary && canaries(primary) > 0, 'the startup canary');
    const next = await sam.ok('POST', '/api/runs', { prompt: 'hello', keyMode: 'individual', files: false });
    await until(async () => (await sam.ok('GET', `/api/runs/${next.id}`)).status === 'done', 'a run after the restart');
  });

  await test('removing someone signs them out at once and deletes their key; changing a password signs out everywhere', async () => {
    await alex.live();
    assert.strictEqual((await alex.call('DELETE', `/api/members/${samId}`)).status, 403);
    await sam.ok('DELETE', `/api/members/${alexId}`);
    await until(() => alex.closed === 4001, 'the live connection to close');
    assert.strictEqual((await alex.call('GET', '/api/state')).status, 401);
    const inv = await sam.ok('POST', '/api/invites', {});
    await new Client().ok('POST', '/api/join', { invite: inv.code, name: 'Alex', password: PASS });
    assert.strictEqual((await sam.call('PUT', '/api/me/password', { current: 'wrong wrong wrong', next: 'another long password' })).status, 403);
    await sam.ok('PUT', '/api/me/password', { current: PASS, next: 'another long password' });
    assert.strictEqual((await sam.call('GET', '/api/state')).status, 401);
    await sam.ok('POST', '/api/login', { name: 'Sam', password: 'another long password' });
  });

  await test('guessing: too many wrong passwords are blocked, also when sent all at once', async () => {
    const tries = await Promise.all(Array.from({ length: 25 }, () => new Client().call('POST', '/api/login', { name: 'Sam', password: 'wrong wrong wrong' })));
    assert.strictEqual(tries.filter((r) => r.status === 401).length, 10);
    assert.strictEqual(tries.filter((r) => r.status === 429).length, 15);
  });

  await test('settings: a shared folder that would expose the server is refused', async () => {
    await assert.rejects(startServer({ ...config, filesDir: tmp }), /must not contain the server/);
    await assert.rejects(startServer({ ...config, dataDir: path.join(tmp, 'd2'), filesDir: path.join(__dirname, '..') }), /must not contain the server/);
    assert.throws(() => readConfig({ CANARY: 'sometimes' }), /CANARY/);
    assert.throws(() => readConfig({ PUBLIC_URL: 'example.com' }), /PUBLIC_URL/);
  });

  await test('Kuro Code apps: sessions and the API key are shared, edits meet, and nothing is lost', async () => {
    const { Store } = require('../electron/store');
    const { TeamClient } = require('../electron/team');
    const shot = await startServer({ ...config, port: 0, dataDir: path.join(tmp, 'apps'), filesDir: path.join(tmp, 'apps-files') }, { onLog: () => {} });
    const url = `http://127.0.0.1:${shot.port}`;
    const w = shot.workspace;
    const person = async (name, by, extra = {}) => {
      const store = new Store(path.join(tmp, `app-${name}`));
      store.setSettings({ provider: 'anthropic', model: 'none', permissionMode: 'ask' });
      const busy = new Set();
      const changed = [];
      const app = new TeamClient({ store, emit: () => {}, isBusy: (id) => busy.has(id), onSessions: (ids) => changed.push(...ids) });
      const make = (title, text, more = {}) => {
        const s = store.newSession({ title, projectDir: path.join(tmp, name, 'demo'), permissionMode: 'full', messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...more });
        store.saveSession(s);
        return s;
      };
      const join = async () => {
        const r = await app.enter('join', url, { name, password: 'a long password', invite: w.createInvite(by).code, ...extra });
        assert.ok(r.ok, r.error);
        await until(() => app.connected, 'the connection');
      };
      const say = (id, text) => {
        const s = store.loadSession(id);
        s.messages.push({ role: 'user', content: [{ type: 'text', text }] });
        store.saveSession(s);
      };
      const texts = (id) => ((store.loadSession(id) || {}).messages || []).map((m) => m.content[0].text);
      return { store, app, busy, changed, make, join, say, texts, sync: () => app.sync.sync() };
    };
    const ann = await person('Ann');
    const a1 = ann.make('First', `hello ${KEY}`);
    await ann.join();
    await until(() => ann.app.sync.ledger().sessions[a1.id], 'the first upload');
    const bob = await person('Bob', w.members()[0].id);
    const b1 = bob.make('From Bob', 'hi');
    await bob.join();
    await until(() => bob.store.loadSession(a1.id) && ann.store.loadSession(b1.id), 'both to have both sessions');

    let got = bob.store.loadSession(a1.id);
    assert.deepStrictEqual([got.title, got.shared.ownerName, got.shared.project, got.projectDir, got.permissionMode], ['First', 'Ann', 'demo', null, 'ask'], 'the folder and permission mode stay personal');
    assert.ok(!JSON.stringify(got).includes(KEY), 'keys in a conversation are hidden');
    assert.ok(JSON.stringify(ann.store.loadSession(a1.id)).includes(KEY), 'the original is untouched');
    assert.throws(() => bob.app.sync.check(got), /Choose the folder for "demo"/);
    bob.app.sync.setFolder(a1.id, path.join(tmp, 'bobs'));
    got = bob.store.loadSession(a1.id);
    bob.app.sync.check(got);

    // Bob continues Ann's session; Ann sees it, with her own folder.
    bob.say(a1.id, 'from Bob');
    await bob.sync();
    await until(() => ann.texts(a1.id).includes('from Bob'), "Bob's message at Ann's");
    assert.strictEqual(ann.store.loadSession(a1.id).projectDir, a1.projectDir);
    assert.strictEqual(ann.store.loadSession(a1.id).permissionMode, 'full');
    assert.ok(!ann.store.loadSession(a1.id).shared);
    const rev = (id) => shot.db.get('shared_sessions', 'WHERE id = ?', id).rev;
    const before = rev(a1.id);
    await ann.sync();
    await bob.sync();
    assert.strictEqual(rev(a1.id), before, 'nothing goes back and forth');

    // While one works, the other cannot start.
    ann.app.sync.begin(a1.id);
    await until(() => bob.app.sync.busy[a1.id], 'the busy mark');
    assert.throws(() => bob.app.sync.check(bob.store.loadSession(a1.id)), /Ann is working in this session/);
    await ann.app.sync.end(a1.id);
    await until(() => !bob.app.sync.busy[a1.id], 'the end of it');

    // Both change it at once (one was offline): both versions survive.
    bob.app.disconnect();
    bob.say(a1.id, 'offline Bob');
    ann.say(a1.id, 'meanwhile Ann');
    await ann.sync();
    bob.app.connect();
    await until(() => bob.texts(a1.id).includes('meanwhile Ann'), "Ann's version");
    const copy = bob.store.index().find((s) => /my copy/.test(s.title));
    assert.ok(bob.texts(copy.id).includes('offline Bob') && !copy.shared);
    await until(() => ann.store.loadSession(copy.id), 'the copy to be shared too');

    // The shared key: usable in both apps, never sent to them.
    assert.throws(() => bob.app.provider(), /no API key yet/);
    reset();
    for (const api of ['openai', 'anthropic']) {
      ann.store.setKey('custom', KEY);
      ann.store.setSettings({ providers: { custom: { api, baseURL: cfg(api).baseURL } } });
      const saved = await ann.app.shareKey('custom', 'big-model-1');
      assert.ok(saved.ok, saved.error);
      await until(() => bob.app.settings().key && bob.app.settings().key.api === api, 'the key to be announced');
      const shared = bob.app.provider();
      let live = '';
      const r = await ask(shared, 'through the workspace', { onEvent: (e) => (live += e.text || '') });
      assert.match(JSON.stringify(r), /through the workspace/);
      assert.ok(live, 'the answer arrives in pieces');
      assert.ok(JSON.stringify(primary.requests.at(-1).headers || {}).includes(KEY) || !primary.requests.at(-1).headers);
      assert.ok((await getAdapter(api).listModels(shared)).length);
      const ac = new AbortController();
      primary.state.delayMs = 3000;
      const slow = ask(shared, 'stop me', { signal: ac.signal });
      setTimeout(() => ac.abort(), 100);
      await assert.rejects(slow);
      delete primary.state.delayMs;
      const bad = await shared.fetch(`${shared.baseURL}/files`, { method: 'POST', body: '{}' });
      assert.strictEqual(bad.status, 403);
    }
    assert.deepStrictEqual([bob.store.getSettings().provider, bob.store.getSettings().model], ['workspace', 'big-model-1'], 'someone without a key starts on the shared one');
    const disk = fs.readdirSync(bob.store.dir, { recursive: true }).filter((f) => f.endsWith('.json')).map((f) => fs.readFileSync(path.join(bob.store.dir, f), 'utf8')).join('');
    assert.ok(!disk.includes(KEY), "the key is not on Bob's computer");
    const stranger = new WebSocket(`${url.replace('http', 'ws')}/api/llm`);
    await assert.rejects(new Promise((ok, no) => stranger.on('open', ok).on('error', no)), /401/);

    // Deleting: someone else's only leaves this computer, your own goes for everyone.
    bob.store.deleteSession(a1.id);
    await bob.sync();
    await bob.sync();
    assert.ok(ann.store.loadSession(a1.id) && !bob.store.loadSession(a1.id));
    bob.store.deleteSession(b1.id);
    await bob.sync();
    await until(() => !ann.store.loadSession(b1.id), "Bob's session to go");
    // Turning sharing off takes them back and keeps the originals.
    await ann.app.sync.share(false);
    await ann.sync();
    assert.ok(ann.store.loadSession(a1.id));
    assert.strictEqual(shot.db.all('shared_sessions', 'WHERE owner = ?', w.members()[0].id).length, 0);
    ann.app.disconnect();
    bob.app.disconnect();
    await shot.stop();
  });

  await srv.stop();
  await primary.close();
  await backup.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
