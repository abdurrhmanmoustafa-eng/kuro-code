'use strict';
// End-to-end tests of the K3 Labs agent engine against the mock LLM server.
// Run: node scripts/test-agent.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const zlib = require('zlib');
const { startMockServer } = require('./mock-llm');
const { Agent } = require('../electron/agent/agent');
const { Checkpoints } = require('../electron/checkpoints');
const { ProjectMemory } = require('../electron/agent/memory');
const pricing = require('../electron/agent/pricing');
const { Extensions } = require('../electron/agent/extensions');
const { McpManager } = require('../electron/agent/mcp');
const { fileToBlocks } = require('../electron/agent/attachments');
const voice = require('../electron/agent/voice');
const anthropicAdapter = require('../electron/agent/providers/anthropic');
const openaiAdapter = require('../electron/agent/providers/openai');

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}  (${Date.now() - t0}ms)`);
  } catch (e) {
    results.push({ name, ok: false, err: e });
    console.log(`  FAIL  ${name}\n        ${e.stack.split('\n').slice(0, 4).join('\n        ')}`);
  }
}

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `k3-${prefix}-`));
}

// 2x2 PNG for the vision tests
function tinyPng() {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  const mock = await startMockServer();
  const home = tmpdir('home');
  fs.mkdirSync(path.join(home, 'skills', 'test-skill'), { recursive: true });
  fs.writeFileSync(path.join(home, 'skills', 'test-skill', 'SKILL.md'), '---\nname: test-skill\ndescription: A skill used by the tests.\n---\n\nSKILL-BODY-MARKER: follow these steps.\n');
  let settings = { claudeCompat: false, shell: 'auto' };
  const extensions = new Extensions({ home, builtinPluginsDir: path.join(__dirname, '..', 'resources', 'plugins'), getSettings: () => settings });
  const mcp = new McpManager();

  const cfgFor = (api, extra = {}) =>
    api === 'openai'
      ? { id: 'mock', name: 'Mock OpenAI', api: 'openai', baseURL: `${mock.url}/v1`, apiKey: 'test-key', streamUsage: true, isDefaultBase: false, ...extra }
      : { id: 'anthropic', name: 'Mock Anthropic', api: 'anthropic', baseURL: mock.url, apiKey: 'test-key', isDefaultBase: false, ...extra };

  async function run({ api = 'openai', prompt, blocks, cwd, effort = 'high', permissionMode = 'auto', approve = 'allow', model, agentSettings, cfg, onEvent, history, services: extra }) {
    const events = [];
    const approvals = [];
    const agent = new Agent({
      cwd: cwd || tmpdir('proj'),
      cfg: cfg || cfgFor(api),
      model: model || (api === 'openai' ? 'mock-model' : 'claude-opus-5-5'),
      effort,
      permissionMode,
      settings: { ...settings, ...(agentSettings || {}) },
      services: { extensions, mcp, ...(extra || {}) },
      hooks: {
        emit: (e) => {
          events.push(e);
          if (onEvent) onEvent(e);
        },
        requestApproval: async (req) => {
          approvals.push(req);
          return { decision: approve };
        },
        askUser: async () => 'yes',
      },
    });
    if (history) agent.messages = history;
    const ac = new AbortController();
    const res = await agent.run(blocks || [{ type: 'text', text: prompt }], { signal: ac.signal });
    return { res, events, agent, approvals };
  }

  console.log('\nK3 Labs engine tests\n');

  for (const api of ['openai', 'anthropic']) {
    await test(`${api}: write/read/glob/edit/bash tool loop`, async () => {
      const cwd = tmpdir('basic');
      const before = mock.requests.length;
      const { res, events } = await run({ api, prompt: '#scenario:basic make a file', cwd });
      assert.strictEqual(fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8'), 'Hi from K3 Labs\n');
      assert.match(res.text, /k3-ok/);
      const started = events.filter((e) => e.type === 'tool_start').map((e) => e.name);
      assert.deepStrictEqual(started, ['Write', 'Read', 'Glob', 'Edit', 'Bash']);
      assert.ok(events.some((e) => e.type === 'text_delta'));
      assert.ok(events.some((e) => e.type === 'thinking_delta'), 'thinking streamed');
      const diff = events.find((e) => e.type === 'tool_end' && e.name === 'Edit');
      assert.strictEqual(diff.display.type, 'diff');
      const reqs = mock.requests.slice(before).filter((r) => r.method === 'POST');
      assert.strictEqual(reqs.length, 5);
      if (api === 'anthropic') {
        const b = reqs[0].body;
        assert.deepStrictEqual(b.thinking, { type: 'adaptive', display: 'summarized' });
        assert.deepStrictEqual(b.output_config, { effort: 'high' });
        assert.deepStrictEqual(b.cache_control, { type: 'ephemeral' });
        assert.strictEqual(b.temperature, undefined);
        // thinking block (with signature) is echoed back unchanged on the next turn
        const echoed = reqs[1].body.messages[1].content[0];
        assert.strictEqual(echoed.type, 'thinking');
        assert.strictEqual(echoed.signature, 'mocksig');
      } else {
        assert.ok(reqs[0].body.tools.some((t) => t.function.name === 'Bash'));
        assert.deepStrictEqual(reqs[0].body.stream_options, { include_usage: true });
        // the second turn sends the tool result back as a role:tool message
        assert.ok(reqs[1].body.messages.some((m) => m.role === 'tool'));
      }
    });
  }

  await test('anthropic: official endpoint gets fallbacks, eager tool streaming, web search, max effort', async () => {
    const before = mock.requests.length;
    await run({ api: 'anthropic', prompt: 'hello', effort: 'max', cfg: cfgFor('anthropic', { isDefaultBase: true }) });
    const r = mock.requests.slice(before).find((x) => x.method === 'POST');
    assert.strictEqual(r.body.fallbacks, 'default');
    assert.match(r.headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/);
    assert.deepStrictEqual(r.body.output_config, { effort: 'max' });
    assert.ok(r.body.tools.filter((t) => t.input_schema).every((t) => t.eager_input_streaming === true));
    assert.ok(r.body.tools.some((t) => t.type === 'web_search_20260318'));
  });

  await test('anthropic: older model gets no adaptive thinking or effort', async () => {
    const before = mock.requests.length;
    await run({ api: 'anthropic', prompt: 'hello', model: 'claude-3-5-haiku-latest' });
    const r = mock.requests.slice(before).find((x) => x.method === 'POST');
    assert.strictEqual(r.body.thinking, undefined);
    assert.strictEqual(r.body.output_config, undefined);
  });

  await test('openai: reasoning_effort only for reasoning models', async () => {
    const before = mock.requests.length;
    await run({ api: 'openai', prompt: 'hi', model: 'gpt-5', cfg: cfgFor('openai', { reasoning: 'openai' }), effort: 'light' });
    await run({ api: 'openai', prompt: 'hi', model: 'gpt-4o', cfg: cfgFor('openai', { reasoning: 'openai' }) });
    const posts = mock.requests.slice(before).filter((x) => x.method === 'POST');
    assert.strictEqual(posts[0].body.reasoning_effort, 'low');
    assert.strictEqual(posts[1].body.reasoning_effort, undefined);
  });

  for (const api of ['openai', 'anthropic']) {
    await test(`${api}: parallel subagents via Task`, async () => {
      const cwd = tmpdir('sub');
      fs.writeFileSync(path.join(cwd, 'a.txt'), 'a');
      fs.writeFileSync(path.join(cwd, 'b.js'), 'b');
      const { res, events } = await run({ api, prompt: '#scenario:subagent go', cwd });
      assert.match(res.text, /SUBAGENTS-OK/);
      const order = events.filter((e) => e.type === 'subagent_start' || e.type === 'subagent_end').map((e) => e.type);
      assert.deepStrictEqual(order.slice(0, 2), ['subagent_start', 'subagent_start'], 'both subagents start before either finishes');
      assert.ok(events.some((e) => e.agentId !== 'main' && e.type === 'tool_start' && e.name === 'Glob'), 'subagent tool events are tagged with its id');
    });
  }

  await test('skills: Skill tool loads SKILL.md', async () => {
    const { res, agent } = await run({ api: 'anthropic', prompt: '#scenario:skill go' });
    assert.strictEqual(res.text.trim(), 'SKILL-OK');
    assert.match(agent.systemPrompt(), /test-skill: A skill used by the tests/);
  });

  await test('MCP: stdio server tools are callable', async () => {
    await mcp.sync({ testmcp: { command: process.execPath, args: [path.join(__dirname, 'fixtures', 'test-mcp-server.js')] } });
    const st = mcp.status()[0];
    assert.strictEqual(st.status, 'connected', st.error);
    assert.deepStrictEqual(st.tools.map((t) => t.name), ['add', 'echo']);
    const { res } = await run({ api: 'openai', prompt: '#scenario:mcp add', permissionMode: 'ask' });
    assert.match(res.text, /SUM=5/);
  });

  await test('Ultracode: nudges, enforces todos, finishes with TaskComplete', async () => {
    const { res, events } = await run({ api: 'openai', prompt: '#scenario:ultra build it', effort: 'ultracode' });
    assert.strictEqual(res.stopReason, 'complete');
    assert.match(res.text, /ULTRA-REPORT/);
    assert.ok(events.some((e) => e.type === 'notice' && /continuing autonomously/.test(e.text)), 'nudged');
    const rejected = events.find((e) => e.type === 'tool_end' && e.name === 'TaskComplete' && e.isError);
    assert.ok(rejected && /not completed/.test(rejected.output), 'early TaskComplete rejected');
    assert.ok(events.some((e) => e.type === 'task_complete'));
  });

  await test('permissions: a denied Bash call is not executed', async () => {
    const cwd = tmpdir('deny');
    const { res, approvals } = await run({ api: 'openai', prompt: '#scenario:approve go', cwd, permissionMode: 'ask', approve: 'deny' });
    assert.strictEqual(approvals.length, 1);
    assert.strictEqual(approvals[0].toolName, 'Bash');
    assert.ok(!fs.existsSync(path.join(cwd, 'denied.txt')));
    assert.match(res.text, /DENIAL-SEEN/);
  });

  await test('permissions: plan mode blocks writes', async () => {
    const cwd = tmpdir('plan');
    const { events } = await run({ api: 'openai', prompt: '#scenario:basic go', cwd, permissionMode: 'plan' });
    assert.ok(!fs.existsSync(path.join(cwd, 'hello.txt')));
    assert.ok(events.some((e) => e.type === 'tool_end' && e.name === 'Write' && e.denied));
  });

  for (const api of ['openai', 'anthropic']) {
    await test(`${api}: image attachments reach the model`, async () => {
      const dir = tmpdir('img');
      const img = path.join(dir, 'shot.png');
      fs.writeFileSync(img, tinyPng());
      const att = await fileToBlocks(img);
      assert.strictEqual(att.kind, 'image');
      const { res } = await run({ api, blocks: [{ type: 'text', text: '#scenario:vision what is this?' }, ...att.blocks] });
      assert.match(res.text, /I can see 1 image/);
    });
  }

  await test('attachments: text files are inlined, binaries referenced', async () => {
    const dir = tmpdir('att');
    fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\nhello');
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 0, 5]));
    const t = await fileToBlocks(path.join(dir, 'notes.md'));
    assert.strictEqual(t.kind, 'text');
    assert.match(t.blocks[0].text, /# Notes/);
    const b = await fileToBlocks(path.join(dir, 'blob.bin'));
    assert.strictEqual(b.kind, 'file');
  });

  await test('compaction: summarizes and continues when context fills', async () => {
    const { res, events, agent } = await run({ api: 'openai', prompt: '#scenario:compact go', agentSettings: { compactAtTokens: 500 } });
    assert.ok(events.some((e) => e.type === 'compact_end' && /SUMMARY-MARKER/.test(e.summary)));
    assert.strictEqual(res.text, 'COMPACTED-CONTINUE');
    assert.ok(agent.messages.length < 6);
    assert.ok(agent.archive.length >= 3, 'the work before compaction is kept for the chat');
    assert.ok(agent.archive.every((m) => m.archived));
  });

  for (const api of ['openai', 'anthropic']) {
    await test(`${api}: a dropped stream is retried with one live status that clears on success`, async () => {
      mock.state.failNext = 3;
      const { res, events } = await run({ api, prompt: '#scenario:basic make a file', agentSettings: { retryBaseMs: 1 } });
      assert.match(res.text, /k3-ok/);
      assert.ok(!events.some((e) => e.type === 'notice' && /retry/i.test(e.text)), 'no separate notice per retry');
      const r = events.filter((e) => e.type === 'retry');
      const waits = r.filter((e) => e.state === 'waiting');
      assert.deepStrictEqual(waits.map((e) => e.attempt), [1, 2, 3]);
      assert.ok(waits.every((e) => e.max === 10 && e.until > 0 && /temporary service issue/.test(e.error)));
      assert.strictEqual(new Set(r.map((e) => e.id)).size, 1, 'the whole streak shares one id');
      assert.strictEqual(r[r.length - 1].state, 'ok', 'cleared once a retry worked');
    });
    await test(`${api}: after 10 retries the error stays on screen`, async () => {
      mock.state.failNext = 11;
      const before = mock.requests.filter((r) => r.method === 'POST').length;
      const events = [];
      let err;
      try {
        await run({ api, prompt: 'hi', agentSettings: { retryBaseMs: 1 }, onEvent: (e) => events.push(e) });
      } catch (e) {
        err = e;
      }
      assert.match(String(err && err.message), /temporary service issue/);
      assert.ok(err.retryReported, 'main skips a second error line');
      assert.strictEqual(mock.requests.filter((r) => r.method === 'POST').length - before, 11, 'one try plus 10 retries');
      const last = events.filter((e) => e.type === 'retry').pop();
      assert.strictEqual(last.state, 'failed');
      assert.strictEqual(last.attempt, 10);
      mock.state.failNext = 0;
    });
  }

  await test('ultracode: retries 100 times before giving up', async () => {
    mock.state.failNext = 101;
    const before = mock.requests.filter((r) => r.method === 'POST').length;
    const events = [];
    await assert.rejects(run({ api: 'openai', prompt: 'hi', effort: 'ultracode', agentSettings: { retryBaseMs: 1, retryMaxMs: 2 }, onEvent: (e) => events.push(e) }), /temporary service issue/);
    assert.strictEqual(mock.requests.filter((r) => r.method === 'POST').length - before, 101, 'one try plus 100 retries');
    assert.ok(events.filter((e) => e.type === 'retry' && e.state === 'waiting').every((e) => e.max === 100));
    mock.state.failNext = 0;
  });

  // A long session: ten big shell outputs and an old screenshot, about 900 KB in all.
  const bigHistory = () => {
    const h = [{ role: 'user', content: [{ type: 'text', text: 'start' }] }];
    for (let i = 0; i < 10; i++) {
      h.push({ role: 'assistant', content: [{ type: 'tool_use', id: `call_${i}`, name: 'Bash', input: { command: `build ${i}` } }] });
      const content = i === 0 ? [{ type: 'text', text: 'shot' }, { type: 'image', mediaType: 'image/jpeg', data: 'A'.repeat(200000) }] : `output ${i}\n` + 'x'.repeat(70000);
      h.push({ role: 'user', content: [{ type: 'tool_result', toolUseId: `call_${i}`, content }] });
      h.push({ role: 'assistant', content: [{ type: 'text', text: `step ${i} done` }] });
    }
    return h;
  };

  for (const api of ['openai', 'anthropic']) {
    await test(`${api}: a 413 "payload too large" trims old output and goes through`, async () => {
      Object.assign(mock.state, { maxBody: 250000, rejected: 0 });
      try {
        const before = mock.requests.length;
        const { res, events, agent } = await run({ api, prompt: 'hi', history: bigHistory(), cfg: cfgFor(api, { id: `tiny-${api}` }) });
        assert.strictEqual(res.stopReason, 'end');
        assert.ok(mock.state.rejected >= 1, 'the first send was rejected');
        const notice = events.find((e) => e.type === 'notice' && /too large/.test(e.text));
        assert.ok(notice, 'the user is told what happened');
        const sent = mock.requests.slice(before).filter((r) => r.method === 'POST');
        assert.ok(sent[sent.length - 1].rawLength <= 250000, 'the request that went through fits');
        assert.ok(!JSON.stringify(agent.messages).includes('A'.repeat(1000)), 'the old screenshot was dropped');
        assert.ok(agent.messages.some((m) => JSON.stringify(m.content).includes('output 9')), 'tool results are shortened, not deleted');
        // next turn: the learned limit is used up front, so no new 413
        const r0 = mock.state.rejected;
        agent.messages.push({ role: 'user', content: [{ type: 'tool_result', toolUseId: 'x', content: 'y'.repeat(100000) }] });
        await agent.run([{ type: 'text', text: 'again' }], { signal: new AbortController().signal });
        assert.strictEqual(mock.state.rejected, r0, 'no second 413');
      } finally {
        Object.assign(mock.state, { maxBody: 0 });
      }
    });
  }

  await test('a message too big on its own gives a clear error and does not loop', async () => {
    Object.assign(mock.state, { maxBody: 20000, rejected: 0 });
    try {
      await assert.rejects(run({ api: 'openai', prompt: 'z'.repeat(60000), cfg: cfgFor('openai', { id: 'tiny-alone' }) }), /too large for this provider after trimming/);
      assert.ok(mock.state.rejected <= 5, `gave up after ${mock.state.rejected} tries`);
    } finally {
      Object.assign(mock.state, { maxBody: 0 });
    }
  });

  await test('errors: a bad API key gives a clear message', async () => {
    await assert.rejects(run({ api: 'openai', prompt: 'hi', cfg: cfgFor('openai', { apiKey: 'bad-key' }) }), /rejected the API key/);
    await assert.rejects(run({ api: 'anthropic', prompt: 'hi', cfg: cfgFor('anthropic', { apiKey: 'bad-key' }) }), /rejected the API key/);
  });

  await test('models: listing works for both protocols', async () => {
    assert.deepStrictEqual(await openaiAdapter.listModels(cfgFor('openai')), ['mock-model-a', 'mock-model-b']);
    assert.deepStrictEqual(await anthropicAdapter.listModels(cfgFor('anthropic')), ['claude-mock-1']);
  });

  await test('voice: transcription and speech endpoints', async () => {
    const text = await voice.transcribe({ baseURL: `${mock.url}/v1`, apiKey: 'k', model: 'whisper-1', audio: Buffer.from('fake-audio'), mimeType: 'audio/webm' });
    assert.strictEqual(text, 'transcribed hello from the microphone');
    const mp3 = await voice.speak({ baseURL: `${mock.url}/v1`, apiKey: 'k', model: 'tts', voice: 'alloy', text: 'hi' });
    assert.ok(Buffer.from(mp3, 'base64').toString().startsWith('ID3'));
  });

  await test('extensions: built-in plugin, commands, agents, plugin install', async () => {
    const plugins = extensions.plugins();
    const ess = plugins.find((p) => p.name === 'k3-essentials');
    assert.ok(ess && ess.builtin && ess.counts.skills >= 1 && ess.counts.commands >= 1);
    const names = extensions.agents().map((a) => a.name);
    for (const n of ['general-purpose', 'explore', 'plan']) assert.ok(names.includes(n));
    assert.ok(names.includes('k3-essentials:code-reviewer'));
    assert.match(extensions.expandCommand('review', 'src/', null), /src\//);
    // create + install a plugin from a folder
    const src = tmpdir('plug');
    fs.writeFileSync(path.join(src, 'plugin.json'), JSON.stringify({ name: 'demo-plugin', version: '1.0.0', description: 'demo' }));
    fs.mkdirSync(path.join(src, 'skills', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(src, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill\n---\nbody');
    fs.writeFileSync(path.join(src, '.mcp.json'), JSON.stringify({ mcpServers: { srv: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/x.js'] } } }));
    const p = extensions.installFromFolder(src);
    assert.strictEqual(p.name, 'demo-plugin');
    assert.ok(extensions.skills().some((s) => s.name === 'demo-plugin:demo'));
    const servers = extensions.pluginMcpServers();
    assert.ok(servers['demo-plugin-srv'].args[0].startsWith(p.dir));
    settings = { ...settings, disabledPlugins: ['demo-plugin'] };
    assert.ok(!extensions.skills().some((s) => s.name === 'demo-plugin:demo'), 'disabled plugin hides its skills');
  });

  await test('steering: a message sent mid-run is delivered with the next tool results', async () => {
    const cwd = tmpdir('steer');
    const events = [];
    const agent = new Agent({
      cwd,
      cfg: cfgFor('openai'),
      model: 'mock',
      effort: 'high',
      permissionMode: 'auto',
      settings,
      services: { extensions, mcp },
      hooks: { emit: (e) => (events.push(e), e.type === 'tool_start' && e.name === 'Write' && agent.inject('please also add a README')), requestApproval: async () => ({ decision: 'allow' }), askUser: async () => '' },
    });
    const before = mock.requests.length;
    await agent.run([{ type: 'text', text: '#scenario:basic go' }], { signal: new AbortController().signal });
    const second = mock.requests.slice(before).filter((r) => r.method === 'POST')[1];
    assert.ok(JSON.stringify(second.body.messages).includes('please also add a README'));
  });

  await test('backup model: takes over when the main model keeps failing, then the main one is tried again', async () => {
    Object.assign(mock.state, { failModel: 'busy-model', failedCalls: 0 });
    try {
      const settingsB = { retryBaseMs: 1, retryMaxMs: 2, backup: { enabled: true, provider: 'mock', model: 'good-model', afterRetries: 2, retryPrimaryMin: 10 } };
      const { res, events, agent } = await run({ api: 'openai', prompt: '#scenario:basic make a file', model: 'busy-model', agentSettings: settingsB, services: { backupTarget: () => ({ cfg: cfgFor('openai'), model: 'good-model' }) } });
      assert.match(res.text, /k3-ok/, 'the task finished on the backup');
      assert.strictEqual(mock.state.failedCalls, 3, 'one try and two retries before switching');
      const sw = events.find((e) => e.type === 'model_changed' && e.fallback);
      assert.ok(sw && sw.model === 'good-model' && sw.from === 'busy-model');
      const r = events.filter((e) => e.type === 'retry');
      assert.strictEqual(r[r.length - 1].state, 'ok', 'the retry line clears when it switches');
      assert.ok(events.filter((e) => e.type === 'call_usage').every((e) => e.model === 'good-model'));
      // later: the main model is tried again, fails, and the backup takes over again
      agent.backupSince = 0;
      const ev2 = [];
      agent.hooks.emit = (e) => ev2.push(e);
      await agent.run([{ type: 'text', text: 'one more thing' }], { signal: new AbortController().signal });
      assert.ok(ev2.some((e) => e.type === 'model_changed' && e.restored && e.model === 'busy-model'), 'went back to the main model');
      assert.ok(ev2.some((e) => e.type === 'model_changed' && e.fallback), 'and fell back again');
    } finally {
      Object.assign(mock.state, { failModel: null });
    }
  });

  await test('backup model: without one, retries continue as before', async () => {
    Object.assign(mock.state, { failModel: 'busy-model', failedCalls: 0 });
    try {
      await assert.rejects(run({ api: 'openai', prompt: 'hi', model: 'busy-model', agentSettings: { retryBaseMs: 1, retryMaxMs: 2 } }), /busy/);
      assert.strictEqual(mock.state.failedCalls, 11);
    } finally {
      Object.assign(mock.state, { failModel: null });
    }
  });

  await test('rewind: files changed after a message go back the way they were', async () => {
    const cwd = tmpdir('rewind');
    const cps = new Checkpoints(tmpdir('cps'));
    fs.writeFileSync(path.join(cwd, 'keep.txt'), 'original\n');
    const turn = 'turn-1';
    // the agent writes hello.txt (new) during turn-1; keep.txt is edited in a later turn
    await run({ api: 'openai', prompt: '#scenario:basic make a file', cwd, services: { checkpoint: (f) => cps.record('s1', turn, f) } });
    assert.strictEqual(fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8'), 'Hi from K3 Labs\n');
    cps.record('s1', 'turn-2', path.join(cwd, 'keep.txt'));
    fs.writeFileSync(path.join(cwd, 'keep.txt'), 'changed\n');
    const preview = cps.preview('s1', turn);
    assert.deepStrictEqual(preview.map((f) => [path.basename(f.path), f.action]).sort(), [['hello.txt', 'delete'], ['keep.txt', 'restore']]);
    const done = cps.restore('s1', turn);
    assert.ok(done.every((f) => f.action !== 'failed'));
    assert.ok(!fs.existsSync(path.join(cwd, 'hello.txt')), 'a file the agent created is removed');
    assert.strictEqual(fs.readFileSync(path.join(cwd, 'keep.txt'), 'utf8'), 'original\n', 'an edited file is put back');
    assert.deepStrictEqual(cps.order('s1'), [], 'checkpoints after the rewind point are dropped');
  });

  await test('rewind: the message that started a run carries its turn id', async () => {
    const agent = new Agent({ cwd: tmpdir('tid'), cfg: cfgFor('openai'), model: 'mock', settings, services: { extensions, mcp }, hooks: { emit: () => {} } });
    await agent.run([{ type: 'text', text: 'hello' }], { signal: new AbortController().signal, turnId: 'abc-123' });
    assert.strictEqual(agent.messages[0].turnId, 'abc-123');
  });

  await test('costs: priced from token counts; unknown models stay unpriced unless given a price', async () => {
    assert.strictEqual(pricing.costOf('claude-opus-5-5', { input: 1e6, output: 1e6 }), 24);
    assert.strictEqual(Math.round(pricing.costOf('claude-sonnet-5-5', { input: 1e6, output: 0, cacheRead: 1e6 }) * 100) / 100, 0.2, 'cached input is cheaper');
    assert.strictEqual(pricing.costOf('my-custom-model', { input: 1e6, output: 1e6 }), null);
    assert.strictEqual(pricing.costOf('my-custom-model', { input: 1e6, output: 1e6 }, { 'my-custom-model': { input: 1, output: 3 } }), 4);
    const { events } = await run({ api: 'anthropic', prompt: '#scenario:basic make a file' });
    const calls = events.filter((e) => e.type === 'call_usage');
    assert.ok(calls.length >= 4 && calls.every((e) => e.usage && e.usage.input > 0), 'every model call reports its usage');
  });

  await test('memory: the agent saves a note and sees it in later sessions', async () => {
    const cwd = tmpdir('mem');
    const memory = new ProjectMemory(tmpdir('memstore'));
    const first = await run({ api: 'openai', prompt: '#scenario:memory remember to run npm run check', cwd, services: { memory } });
    assert.deepStrictEqual(memory.notes(cwd), ['Run the tests with npm run check']);
    assert.ok(first.events.some((e) => e.type === 'memory'));
    const second = await run({ api: 'openai', prompt: '#scenario:memory again', cwd, services: { memory } });
    assert.match(second.res.text, /Memory in my instructions: yes/);
    assert.deepStrictEqual(memory.notes(cwd), ['Run the tests with npm run check'], 'no duplicate note');
    memory.setText(cwd, '- one\n- two\n\n');
    assert.deepStrictEqual(memory.notes(cwd), ['one', 'two']);
    assert.deepStrictEqual(memory.notes(tmpdir('other')), [], 'each project has its own memory');
  });

  const queueAgent = (events) =>
    new Agent({
      cwd: tmpdir('queue'),
      cfg: cfgFor('openai'),
      model: 'mock',
      effort: 'high',
      permissionMode: 'auto',
      settings,
      services: { extensions, mcp },
      hooks: { emit: (e) => events.push(e), requestApproval: async () => ({ decision: 'allow' }), askUser: async () => '' },
    });

  await test('queue: "Send now" interrupts the model and hands the message over at once', async () => {
    const events = [];
    const agent = queueAgent(events);
    mock.state.slowMs = 4000;
    const before = mock.requests.length;
    const t0 = Date.now();
    const p = agent.run([{ type: 'text', text: '#scenario:slow think for a long time' }], { signal: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 300));
    agent.inject('stop and do this instead', 'q-now');
    assert.strictEqual(agent.sendNow('q-now'), 'now');
    const res = await p;
    assert.ok(Date.now() - t0 < 3000, 'did not wait for the slow reply');
    const posts = mock.requests.slice(before).filter((r) => r.method === 'POST');
    const last = JSON.stringify(posts[posts.length - 1].body.messages);
    assert.ok(last.includes('stop and do this instead'), 'the next call carries the message');
    assert.ok(!agent.messages.some((m) => m.role === 'assistant' && JSON.stringify(m.content).includes('SLOW-DONE')), 'the cut-off reply is dropped');
    assert.ok(events.some((e) => e.type === 'injected' && e.ids.includes('q-now')));
    assert.strictEqual(res.stopReason, 'end');
  });

  await test('queue: a queued message can be deleted before it is read', async () => {
    const events = [];
    const agent = queueAgent(events);
    mock.state.slowMs = 600;
    const before = mock.requests.length;
    const p = agent.run([{ type: 'text', text: '#scenario:slow go' }], { signal: new AbortController().signal });
    await new Promise((r) => setTimeout(r, 100));
    agent.inject('never mind this', 'q-del');
    assert.strictEqual(agent.removeInjection('q-del'), true);
    assert.strictEqual(agent.removeInjection('q-del'), false);
    assert.strictEqual(agent.sendNow('q-del'), 'gone');
    await p;
    assert.ok(!JSON.stringify(mock.requests.slice(before).map((r) => r.body)).includes('never mind this'));
  });

  await mcp.closeAll();
  await mock.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
