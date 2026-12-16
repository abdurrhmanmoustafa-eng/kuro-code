'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, nativeImage, powerSaveBlocker, session, Menu, Notification } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Store, localDay } = require('./store');
const { PRESETS, resolveProvider, getAdapter, contextWindowFor } = require('./agent/providers');
const { Agent, renderTranscript, isTransient } = require('./agent/agent');
const { Extensions } = require('./agent/extensions');
const { McpManager } = require('./agent/mcp');
const { fileToBlocks, dataToBlocks } = require('./agent/attachments');
const voice = require('./agent/voice');
const { killAllBackground, detectShell, listBackground, killBackground } = require('./agent/tools/shell');
const { BrowserController } = require('./browser');
const { EFFORTS, ORDER } = require('./agent/effort');
const updater = require('./updater');
const { Checkpoints } = require('./checkpoints');
const { ProjectMemory } = require('./agent/memory');
const pricing = require('./agent/pricing');

if (process.env.K3_USER_DATA) app.setPath('userData', process.env.K3_USER_DATA);
const SELFTEST = !!process.env.K3_SELFTEST;

if (!SELFTEST && !app.requestSingleInstanceLock()) app.quit();
if (SELFTEST && process.env.K3_FAKE_AUDIO) {
  // Feed a recorded clip in as the microphone so voice mode can be tested end to end.
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', process.env.K3_FAKE_AUDIO);
}
if (SELFTEST) {
  // The self-test window sits off-screen; keep it painting so screenshots are current.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
}

let win = null;
let store;
let extensions;
let mcp;
let mcpProject = null;
let browser = null;
let checkpoints = null;
let memory = null;
let limitWarnedDay = null;

// Adds one model call to the session's and today's spending, and enforces the daily limit.
function trackCost(model, usage, sessionId, s) {
  const settings = store.getSettings();
  const cost = pricing.costOf(model, usage, settings.prices);
  const day = store.addUsage({ cost, input: usage && usage.input, output: usage && usage.output });
  if (s && cost != null) s.cost = (s.cost || 0) + cost;
  if (sessionId) send('agent:event', { sessionId, type: 'cost', sessionCost: s ? s.cost || 0 : null, todayCost: day.cost, priced: cost != null, model });
  const limit = Number(settings.dailyLimit) || 0;
  if (!limit) return { over: false };
  if (day.cost >= limit) return { over: true, limit, today: day.cost };
  if (day.cost >= limit * 0.8 && limitWarnedDay !== localDay() && sessionId) {
    limitWarnedDay = localDay();
    send('agent:event', { sessionId, type: 'notice', level: 'warn', text: `You've used $${day.cost.toFixed(2)} of your $${limit.toFixed(2)} daily limit.` });
  }
  return { over: false };
}

function overLimit() {
  const settings = store.getSettings();
  const limit = Number(settings.dailyLimit) || 0;
  return limit && settings.stopAtLimit !== false && store.today().cost >= limit ? limit : 0;
}

function backupTarget() {
  const b = store.getSettings().backup || {};
  if (!b.enabled || !b.provider || !b.model) return null;
  const cfg = providerCfg(b.provider);
  if (!cfg.noKey && !cfg.apiKey && !cfg.custom) return null;
  if (cfg.custom && !cfg.baseURL) return null;
  return { cfg, model: b.model };
}
const runs = new Map(); // sessionId -> { agent, ac, blocker, session }
const pending = new Map(); // requestId -> { resolve, sessionId, kind }

const RESOURCES = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'resources');

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// --------------------------------------------------------------- helpers
async function normalizeImage(data, mediaType) {
  const buf = Buffer.from(data);
  try {
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return { data: buf, mediaType };
    const { width, height } = img.getSize();
    const long = Math.max(width, height);
    if (long <= 2000 && buf.length <= 3.5 * 1024 * 1024) return { data: buf, mediaType };
    const scale = Math.min(1, 2000 / long);
    const resized = img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'good' });
    return { data: resized.toJPEG(85), mediaType: 'image/jpeg' };
  } catch {
    return { data: buf, mediaType };
  }
}

function providerCfg(providerId) {
  return resolveProvider(providerId, store.getSettings(), (id) => store.getKey(id));
}

function mcpConfigFor(projectDir) {
  const s = store.getSettings();
  const servers = { ...(s.mcpServers || {}) };
  for (const [k, v] of Object.entries(extensions.pluginMcpServers())) if (!servers[k]) servers[k] = v;
  if (projectDir && (s.trustedProjectMcp || []).includes(projectDir)) {
    const proj = projectMcp(projectDir);
    for (const [k, v] of Object.entries(proj)) servers[`project-${k}`] = { ...v, cwd: v.cwd || projectDir };
  }
  return servers;
}

function projectMcp(projectDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(projectDir, '.mcp.json'), 'utf8'));
    return j.mcpServers || {};
  } catch {
    return {};
  }
}

async function syncMcp(projectDir) {
  mcpProject = projectDir || mcpProject;
  await mcp.sync(mcpConfigFor(mcpProject));
}

// A quick title from the first message, used until (or unless) the model writes a better one.
const FILLER = /^(hey|hi|hello|yo|ok(ay)?|so|please|pls|um+|well)[,!.\s]+|^(can|could|would|will) you( please)?\s+|^(i (want|need|would like|'d like) (you )?to|i want|help me( to)?|let'?s|please)\s+/i;
function titleFrom(text) {
  let t = String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return 'New session';
  for (let i = 0; i < 4; i++) t = t.replace(FILLER, '');
  t = t.split(/(?<=[.!?])\s|\n/)[0].replace(/[.!?,;:]+$/, '');
  const words = t.split(' ').filter(Boolean);
  let out = words.slice(0, 7).join(' ');
  if (out.length > 48) out = out.slice(0, 46).replace(/\s+\S*$/, '');
  if (!out) return 'New session';
  return out.charAt(0).toUpperCase() + out.slice(1);
}

// Ask the session's own model for a short title that summarizes the first request.
async function summarizeTitle(s, text) {
  try {
    const cfg = providerCfg(s.provider);
    if (!cfg.noKey && !cfg.apiKey && !cfg.custom) return;
    const r = await getAdapter(cfg.api).streamTurn({
      cfg,
      model: s.model,
      system: 'You name chat sessions. Reply with a 2-6 word title in Title Case that summarizes what the user wants. No quotes, no punctuation at the end, nothing else.',
      messages: [{ role: 'user', content: [{ type: 'text', text: `Title this request:\n\n${String(text).slice(0, 4000)}` }] }],
      tools: [],
      effort: 'light',
      settings: { webSearch: false },
      onEvent: () => {},
    });
    let t = r.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
    t = t.replace(/<think>[\s\S]*?<\/think>/g, '').split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
    t = t.replace(/^(title:\s*)/i, '').replace(/^["'`*#\s]+|["'`*.\s]+$/g, '').trim();
    if (!t || t.length > 70 || t.split(/\s+/).length > 10) return;
    const cur = store.loadSession(s.id);
    if (!cur || cur.titleSource === 'user') return;
    store.renameSession(s.id, t);
    s.title = t;
    send('sessions:changed', { id: s.id, title: t });
  } catch {
    /* the quick title stays */
  }
}

// Expand /commands and /skills typed in the composer.
function expandSlash(text, cwd) {
  const m = /^\/([\w:.-]+)\s*([\s\S]*)$/.exec(text.trim());
  if (!m) return text;
  const [, name, args] = m;
  const cmd = extensions.expandCommand(name, args, cwd);
  if (cmd != null) return cmd;
  const skill = extensions.findSkill(name, cwd);
  if (skill) return `<skill name="${skill.name}">\nBase directory for this skill: ${skill.dir}\n\n${skill.body.trim()}\n</skill>\n\n${args || 'Follow the skill above.'}`;
  return text;
}

// --------------------------------------------------------------- agent runs
function startRun(s, blocks) {
  const settings = store.getSettings();
  const cfg = providerCfg(s.provider);
  if (!cfg.noKey && !cfg.apiKey && !cfg.custom) throw new Error(`No API key set for ${cfg.name}. Add one in Settings → Providers.`);
  if (cfg.custom && !cfg.baseURL) throw new Error('The custom provider needs a base URL. Set it in Settings → Providers.');
  if (!s.model) throw new Error('Pick a model first.');
  const limit = overLimit();
  if (limit) throw new Error(`You've reached today's spending limit of $${limit.toFixed(2)}. Raise it in Settings → Usage to keep going.`);
  const ac = new AbortController();
  const turnId = crypto.randomUUID();
  let saveTimer = null;
  const persist = () => {
    s.messages = agent.messages;
    s.archive = agent.archive;
    s.todos = agent.todos;
    s.contextTokens = agent.lastContextTokens;
    store.saveSession(s);
  };
  const schedulePersist = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persist, 1500);
  };
  const emit = (e) => {
    if (e.type === 'call_usage') {
      const r = trackCost(e.model, e.usage, s.id, s);
      if (r.over && store.getSettings().stopAtLimit !== false && !ac.signal.aborted) {
        send('agent:event', { sessionId: s.id, type: 'notice', level: 'error', text: `Stopped: today's spending reached your $${r.limit.toFixed(2)} limit. Raise it in Settings → Usage to keep going.` });
        ac.abort();
      }
      return;
    }
    send('agent:event', { sessionId: s.id, ...e });
    if (e.type === 'assistant_end' || e.type === 'tool_end' || e.type === 'compact_end') schedulePersist();
  };
  const ask = (kind, req) =>
    new Promise((resolve) => {
      const requestId = crypto.randomUUID();
      pending.set(requestId, { resolve, sessionId: s.id, kind });
      send('agent:event', { sessionId: s.id, type: kind === 'approval' ? 'approval_request' : 'ask_request', requestId, ...req });
      if (win && !win.isFocused() && Notification.isSupported()) {
        new Notification({ title: 'K3 Labs needs you', body: kind === 'approval' ? `Approve ${req.toolName}?` : req.question }).show();
      }
    });
  const agent = new Agent({
    id: 'main',
    cwd: s.projectDir || os.homedir(),
    cfg,
    model: s.model,
    effort: s.effort,
    permissionMode: s.permissionMode,
    settings,
    services: { extensions, mcp, normalizeImage, browser, memory, backupTarget, checkpoint: (file) => checkpoints.record(s.id, turnId, file) },
    hooks: { emit, requestApproval: (req) => ask('approval', req), askUser: (req) => ask('question', req) },
    messages: s.messages,
    archive: s.archive,
    todos: s.todos,
    lastContextTokens: s.contextTokens,
  });
  const blocker = powerSaveBlocker.start('prevent-app-suspension');
  const run = { agent, ac, blocker, session: s };
  runs.set(s.id, run);
  send('agent:event', { sessionId: s.id, type: 'run_start', effort: s.effort, model: s.model, provider: s.provider, turnId });
  const started = Date.now();
  (async () => {
    let outcome;
    try {
      if (s.projectDir && s.projectDir !== mcpProject) await syncMcp(s.projectDir);
      outcome = await agent.run(blocks, { signal: ac.signal, turnId });
    } catch (e) {
      outcome = { stopReason: 'error', error: e.message };
      // A failure after retries is already on screen as the retry line, now marked failed.
      if (!e.retryReported) send('agent:event', { sessionId: s.id, type: 'notice', level: 'error', text: e.message });
    } finally {
      clearTimeout(saveTimer);
      s.usage = { input: (s.usage?.input || 0) + agent.totalUsage.input, output: (s.usage?.output || 0) + agent.totalUsage.output };
      persist();
      runs.delete(s.id);
      if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
      for (const [id, p] of pending) {
        if (p.sessionId === s.id) {
          p.resolve(p.kind === 'approval' ? { decision: 'deny', feedback: 'The run was stopped.' } : null);
          pending.delete(id);
        }
      }
    }
    send('agent:event', { sessionId: s.id, type: 'run_end', ...outcome, elapsed: Date.now() - started, usage: s.usage, contextTokens: s.contextTokens });
    if (win && !win.isFocused() && Notification.isSupported() && outcome.stopReason !== 'aborted') {
      new Notification({ title: outcome.stopReason === 'error' ? 'K3 Labs hit an error' : 'K3 Labs finished', body: s.title }).show();
    }
    // messages typed while the agent was finishing start a new run
    if (agent.pendingInjections.length && outcome.stopReason !== 'aborted') {
      const queued = agent.takeInjections();
      try {
        startRun(s, queued);
      } catch (e) {
        send('agent:event', { sessionId: s.id, type: 'notice', level: 'error', text: e.message });
      }
    }
  })();
  return run;
}

// --------------------------------------------------------------- IPC
function registerIpc() {
  const h = (ch, fn) => ipcMain.handle(ch, async (_e, ...args) => fn(...args));

  updater.register(h);
  h('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    home: extensions.home,
    userData: app.getPath('userData'),
    shell: detectShell(store.getSettings().shell).label,
    encrypted: store.encrypted,
    efforts: ORDER.map((id) => ({ id, label: EFFORTS[id].label })),
    selftest: SELFTEST,
  }));

  h('settings:get', () => store.getSettings());
  h('settings:set', (patch) => store.setSettings(patch));

  h('keys:status', () => store.keyStatus());
  h('keys:set', (provider, key) => {
    store.setKey(provider, String(key || '').trim());
    return store.keyStatus();
  });

  h('providers:list', () => {
    const keys = store.keyStatus();
    const s = store.getSettings();
    return Object.values(PRESETS).map((p) => {
      const o = s.providers[p.id] || {};
      return {
        id: p.id,
        name: p.name,
        api: p.custom ? o.api || 'openai' : p.api,
        baseURL: o.baseURL || p.baseURL,
        defaultBaseURL: p.baseURL,
        keyHint: p.keyHint || '',
        keyUrl: p.keyUrl || '',
        noKey: !!p.noKey,
        custom: !!p.custom,
        models: [...new Set([...(p.models || []), ...(o.fetchedModels || []), ...(o.customModels || [])])],
        defaultModel: p.defaultModel,
        hasKey: !!keys[p.id] || !!store.getKey(p.id),
        keyPreview: keys[p.id] || '',
        transcription: p.transcription || null,
        tts: p.tts || null,
      };
    });
  });

  // Fetches the provider's live model list and remembers it, so every model the endpoint offers
  // stays in the model menu, ready to switch to.
  h('models:list', async (providerId) => {
    const cfg = providerCfg(providerId);
    if (cfg.custom && !cfg.baseURL) throw new Error('Add the endpoint\'s base URL first.');
    const ids = await getAdapter(cfg.api).listModels(cfg);
    store.setSettings({ providers: { [providerId]: { fetchedModels: ids } } });
    return ids;
  });

  h('provider:test', async (providerId, model) => {
    const cfg = providerCfg(providerId);
    if (!cfg.noKey && !cfg.apiKey && !cfg.custom) throw new Error('No API key saved for this provider yet.');
    const t0 = Date.now();
    const r = await getAdapter(cfg.api).streamTurn({
      cfg,
      model,
      system: 'You are a connection test. Reply with exactly: OK',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK.' }] }],
      tools: [],
      effort: 'light',
      settings: { webSearch: false },
      onEvent: () => {},
    });
    const text = r.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    return { ok: true, text: text.slice(0, 200), ms: Date.now() - t0, model: r.model };
  });

  h('dialog:openFolder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = r.filePaths[0];
    rememberProject(dir);
    return dir;
  });
  h('project:remember', (dir) => rememberProject(dir));
  h('dialog:openFiles', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });

  h('attachments:fromPaths', async (paths) => {
    const out = [];
    for (const p of paths || []) {
      try {
        out.push(await fileToBlocks(p, { normalizeImage }));
      } catch (e) {
        out.push({ kind: 'error', name: path.basename(p), error: e.message, blocks: [] });
      }
    }
    return out.map(markAttachment);
  });
  h('attachments:fromData', async (item) => {
    if (item && /^image\//.test(item.mimeType || '')) {
      const n = await normalizeImage(Buffer.from(item.dataBase64, 'base64'), item.mimeType);
      item = { ...item, mimeType: n.mediaType, dataBase64: Buffer.from(n.data).toString('base64') };
    }
    return markAttachment(dataToBlocks(item));
  });

  h('sessions:list', () => store.listSessions());
  h('sessions:load', (id) => {
    const s = store.loadSession(id);
    if (s) s.running = runs.has(id);
    return s;
  });
  h('sessions:delete', (id) => {
    const r = runs.get(id);
    if (r) r.ac.abort();
    store.deleteSession(id);
    try {
      checkpoints.deleteSession(id);
    } catch {
      /* nothing saved */
    }
  });
  h('sessions:rename', (id, title) => {
    const t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!t) throw new Error('A session needs a name.');
    store.renameSession(id, t, 'user');
    const r = runs.get(id);
    if (r) {
      r.session.title = t;
      r.session.titleSource = 'user';
    }
    return t;
  });
  h('sessions:update', (id, patch) => {
    const r = runs.get(id);
    if (r) {
      if (patch.permissionMode) r.agent.permissionMode = patch.permissionMode;
      // A model switch mid-run takes effect from the agent's next model call.
      if (patch.model) {
        const cfg = providerCfg(patch.provider || r.session.provider);
        if (!cfg.noKey && !cfg.apiKey && !cfg.custom) throw new Error(`No API key set for ${cfg.name}. Add one in Settings → Providers.`);
        r.agent.cfg = cfg;
        r.agent.model = patch.model;
        r.agent.onBackup = false;
        send('agent:event', { sessionId: id, type: 'model_changed', provider: cfg.id, model: patch.model });
      }
      Object.assign(r.session, pick(patch, ['permissionMode', 'provider', 'model', 'effort']));
      return;
    }
    const s = store.loadSession(id);
    if (!s) return;
    Object.assign(s, pick(patch, ['provider', 'model', 'effort', 'permissionMode', 'projectDir', 'title']));
    store.saveSession(s);
  });

  h('agent:send', async (req) => {
    const settings = store.getSettings();
    let s = req.sessionId ? store.loadSession(req.sessionId) : null;
    const running = s && runs.get(s.id);
    const cwd = req.projectDir || (s && s.projectDir) || null;
    const text = expandSlash(String(req.text || ''), cwd);
    if (running) {
      if (text.trim()) running.agent.inject(text, req.queueId);
      return { sessionId: s.id, injected: true };
    }
    if (!s) s = store.newSession({ projectDir: cwd, title: titleFrom(req.text), provider: req.provider || settings.provider, model: req.model || settings.model, effort: req.effort || settings.effort, permissionMode: req.permissionMode || settings.permissionMode });
    Object.assign(s, pick(req, ['provider', 'model', 'effort', 'permissionMode']));
    if (req.projectDir) s.projectDir = req.projectDir;
    let fresh = false;
    if ((s.title === 'New session' || !s.messages.length) && s.titleSource !== 'user' && req.text && req.text.trim()) {
      s.title = titleFrom(req.text);
      fresh = true;
    }
    const blocks = [];
    for (const a of req.attachments || []) blocks.push(...(a.blocks || []));
    if (text.trim()) blocks.push({ type: 'text', text });
    if (!blocks.length) throw new Error('Nothing to send.');
    store.saveSession(s);
    startRun(s, blocks);
    if (fresh && !/^\/\w/.test(req.text.trim())) summarizeTitle(s, req.text);
    return { sessionId: s.id };
  });

  // A queued message: take it back, or hand it to the agent right away.
  h('agent:queue', (sessionId, id, action) => {
    const r = runs.get(sessionId);
    if (!r) return 'gone';
    if (action === 'remove') return r.agent.removeInjection(id) ? 'removed' : 'gone';
    return r.agent.sendNow(id);
  });

  // /btw: a quick side question. Answered from the conversation so far, without tools, while the
  // agent keeps working. Nothing is added to the agent's own conversation.
  h('agent:btw', async (req) => {
    const r = req.sessionId && runs.get(req.sessionId);
    const s = r ? r.session : req.sessionId ? store.loadSession(req.sessionId) : null;
    const cfg = r ? r.agent.cfg : providerCfg(req.provider || (s && s.provider) || store.getSettings().provider);
    const model = r ? r.agent.model : req.model || (s && s.model);
    if (!cfg.noKey && !cfg.apiKey && !cfg.custom) throw new Error(`No API key set for ${cfg.name}. Add one in Settings → Providers.`);
    if (!model) throw new Error('Pick a model first.');
    const msgs = r ? r.agent.messages : (s && s.messages) || [];
    const todos = r ? r.agent.todos : (s && s.todos) || [];
    let transcript = renderTranscript(msgs);
    if (transcript.length > 60000) transcript = '[... earlier part omitted ...]\n\n' + transcript.slice(-60000);
    const plan = todos.length ? `\n\nCurrent plan:\n${todos.map((t) => `- [${t.status}] ${t.content}`).join('\n')}` : '';
    const ev = (e) => req.sessionId && send('agent:event', { sessionId: req.sessionId, type: 'btw', id: req.id, ...e });
    let text = '';
    for (let attempt = 1; ; attempt++) {
      try {
        text = '';
        ev({ state: 'streaming', text: '' });
        const out = await getAdapter(cfg.api).streamTurn({
          cfg,
          model,
          system:
            'You answer a quick side question from the user while their coding agent keeps working on the task. ' +
            'Use the conversation below for context. You cannot use tools or take actions here, so just answer, briefly and directly. ' +
            'If the answer needs work the agent has not done yet, say so.',
          messages: [{ role: 'user', content: [{ type: 'text', text: `<conversation-so-far>\n${transcript || '(nothing yet)'}${plan}\n</conversation-so-far>\n\nSide question: ${req.question}` }] }],
          tools: [],
          effort: 'light',
          settings: { webSearch: false },
          onEvent: (e) => {
            if (e.type === 'text_delta') {
              text += e.text;
              ev({ state: 'streaming', text });
            }
          },
        });
        trackCost(model, out.usage, req.sessionId || null, r ? r.session : null);
        text = out.content.filter((b) => b.type === 'text').map((b) => b.text).join('').replace(/<think>[\s\S]*?<\/think>/g, '').trim() || text;
        ev({ state: 'done', text });
        return text;
      } catch (e) {
        if (attempt >= 5 || !isTransient(e)) {
          ev({ state: 'error', error: e.message });
          throw e;
        }
        ev({ state: 'streaming', text: '', note: `Retrying (${attempt} of 4)…` });
        await new Promise((res) => setTimeout(res, 1500 * attempt));
      }
    }
  });

  // ---- rewind
  const userText = (m) =>
    (m.content || [])
      .filter((b) => b.type === 'text' && b.ui !== 'attachment')
      .map((b) => b.text)
      .join('\n\n');
  h('session:rewindInfo', (sid, turnId) => {
    const s = store.loadSession(sid);
    if (!s) throw new Error('That session no longer exists.');
    return { files: checkpoints.preview(sid, turnId), running: runs.has(sid) };
  });
  h('session:rewind', (sid, turnId) => {
    if (runs.has(sid)) throw new Error('Stop the agent before rewinding.');
    const s = store.loadSession(sid);
    if (!s) throw new Error('That session no longer exists.');
    let i = s.messages.findIndex((m) => m.turnId === turnId);
    let text = '';
    if (i >= 0) {
      text = userText(s.messages[i]);
      s.messages = s.messages.slice(0, i);
    } else {
      // The message was summarized away by a compaction: rebuild the conversation from the archive.
      const a = (s.archive || []).findIndex((m) => m.turnId === turnId);
      if (a < 0) throw new Error("Can't find that message any more.");
      text = userText(s.archive[a]);
      s.messages = s.archive.slice(0, a).map(({ archived, ...m }) => m);
      s.archive = [];
    }
    // keep tool calls and results paired: drop a trailing assistant turn whose tools never got results
    while (s.messages.length && s.messages[s.messages.length - 1].role === 'assistant' && (s.messages[s.messages.length - 1].content || []).some((b) => b.type === 'tool_use')) s.messages.pop();
    const files = checkpoints.restore(sid, turnId);
    s.contextTokens = Math.round(JSON.stringify(s.messages).length / 4);
    store.saveSession(s);
    return { files, text: text.replace(/^<user-message>The user sent this while you were working:\n([\s\S]*)\n<\/user-message>$/, '$1') };
  });

  // ---- spending
  h('usage:summary', () => {
    const days = store.usageDays();
    const today = localDay();
    const month = today.slice(0, 7);
    let monthCost = 0;
    for (const [d, v] of Object.entries(days)) if (d.startsWith(month)) monthCost += v.cost || 0;
    const list = Object.entries(days)
      .sort((a, b) => (a[0] < b[0] ? 1 : -1))
      .slice(0, 14)
      .map(([day, v]) => ({ day, ...v }));
    return { today: days[today] || { cost: 0, input: 0, output: 0, unpriced: 0 }, monthCost, days: list, builtin: pricing.builtinTable() };
  });

  // ---- project memory
  h('memory:get', (cwd) => ({ notes: memory.notes(cwd || os.homedir()), text: memory.text(cwd || os.homedir()) }));
  h('memory:set', (cwd, text) => ({ notes: memory.setText(cwd || os.homedir(), text) }));

  h('agent:stop', (sessionId) => {
    const r = runs.get(sessionId);
    if (r) r.ac.abort();
  });
  h('agent:respond', (requestId, response) => {
    const p = pending.get(requestId);
    if (!p) return false;
    pending.delete(requestId);
    p.resolve(response);
    send('agent:event', { sessionId: p.sessionId, type: 'request_resolved', requestId, response });
    return true;
  });
  h('agent:compact', async (sessionId) => {
    if (runs.has(sessionId)) throw new Error('Wait for the current run to finish before compacting.');
    const s = store.loadSession(sessionId);
    if (!s || s.messages.length < 2) throw new Error('Nothing to compact yet.');
    const cfg = providerCfg(s.provider);
    const agent = new Agent({ cwd: s.projectDir || os.homedir(), cfg, model: s.model, effort: s.effort, settings: store.getSettings(), services: { extensions, mcp }, hooks: { emit: (e) => (e.type === 'call_usage' ? trackCost(e.model, e.usage, sessionId, s) : send('agent:event', { sessionId, ...e })) }, messages: s.messages, archive: s.archive, todos: s.todos });
    const summary = await agent.compact(new AbortController().signal, { continuing: false });
    s.messages = agent.messages;
    s.archive = agent.archive;
    s.contextTokens = agent.lastContextTokens;
    store.saveSession(s);
    return summary;
  });

  h('voice:transcribe', async (arrayBuffer, mimeType) => {
    const v = store.getSettings().voice;
    const cfg = providerCfg(v.sttProvider || 'openai');
    const model = v.sttModel || (PRESETS[cfg.id].transcription && PRESETS[cfg.id].transcription.model) || 'whisper-1';
    if (!cfg.apiKey && !cfg.noKey && !cfg.custom) throw new Error(`Voice input uses ${cfg.name} for transcription - add a ${cfg.name} API key in Settings → Providers, or pick another transcription provider in Settings → Voice.`);
    return voice.transcribe({ baseURL: cfg.baseURL, apiKey: cfg.apiKey, model, audio: Buffer.from(arrayBuffer), mimeType, language: v.language || undefined });
  });
  h('voice:speak', async (text) => {
    const v = store.getSettings().voice;
    const cfg = providerCfg(v.ttsProvider || 'openai');
    const model = v.ttsModel || (PRESETS[cfg.id].tts && PRESETS[cfg.id].tts.model) || 'tts-1';
    return voice.speak({ baseURL: cfg.baseURL, apiKey: cfg.apiKey, model, voice: v.ttsVoice || 'alloy', text });
  });

  h('skills:list', (cwd) => extensions.skills(cwd).map(({ body, ...rest }) => ({ ...rest, preview: body.slice(0, 600) })));
  h('skills:create', (spec) => extensions.createSkill(spec));
  h('commands:list', (cwd) => {
    const builtins = [
      { name: 'clear', description: 'Start a new session', builtin: true },
      { name: 'compact', description: 'Summarize the conversation to free up context', builtin: true },
      { name: 'btw', description: 'Ask a quick side question; the agent keeps working', argumentHint: '<question>', builtin: true },
      { name: 'init', description: 'Analyze this project and write a K3.md guide for the agent', builtin: true },
      { name: 'help', description: 'Show what K3 Labs can do', builtin: true },
    ];
    const cmds = extensions.commands(cwd).map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint, source: c.source }));
    const skills = extensions.skills(cwd).map((s) => ({ name: s.name, description: s.description, source: `skill · ${s.source}`, skill: true }));
    return [...builtins, ...cmds, ...skills];
  });
  h('agents:list', (cwd) => extensions.agents(cwd).map(({ prompt, ...rest }) => rest));

  h('plugins:list', () => extensions.plugins().map(({ manifest, ...p }) => p));
  h('plugins:toggle', async (name, enabled) => {
    const s = store.getSettings();
    const set = new Set(s.disabledPlugins || []);
    if (enabled) set.delete(name);
    else set.add(name);
    store.setSettings({ disabledPlugins: [...set] });
    await syncMcp();
    return true;
  });
  h('plugins:installFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a plugin folder', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = extensions.installFromFolder(r.filePaths[0]);
    await syncMcp();
    return p.name;
  });
  h('plugins:installGit', async (url) => {
    if (!/^(https?:\/\/|git@)[\w.@:/~-]+$/.test(String(url || '').trim())) throw new Error('Enter a git URL such as https://github.com/owner/repo');
    const p = await extensions.installFromGit(url.trim());
    await syncMcp();
    return p.name;
  });
  h('plugins:create', (name, description) => extensions.createPlugin(name, description).dir);
  h('plugins:remove', async (name) => {
    const dir = extensions.removePlugin(name);
    await shell.trashItem(dir);
    await syncMcp();
    return true;
  });

  h('mcp:status', (projectDir) => {
    const s = store.getSettings();
    const proj = projectDir ? projectMcp(projectDir) : {};
    return { servers: mcp.status(), config: s.mcpServers || {}, projectServers: Object.keys(proj), projectTrusted: !!projectDir && (s.trustedProjectMcp || []).includes(projectDir) };
  });
  h('mcp:setServers', async (servers) => {
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('MCP config must be a JSON object of servers');
    store.setSettings({ mcpServers: servers });
    await syncMcp();
    return mcp.status();
  });
  h('mcp:trustProject', async (projectDir, trusted) => {
    const set = new Set(store.getSettings().trustedProjectMcp || []);
    if (trusted) set.add(projectDir);
    else set.delete(projectDir);
    store.setSettings({ trustedProjectMcp: [...set] });
    await syncMcp(projectDir);
    return mcp.status();
  });
  h('mcp:reconnect', async (name) => {
    await mcp.reconnect(name);
    return mcp.status();
  });

  h('shells:list', () => listBackground());
  h('shells:kill', (id) => killBackground(id));
  h('project:info', async (dir) => projectInfo(dir));

  h('browser:state', () => browser.state());
  h('browser:layout', (rect) => browser.setLayout(rect));
  h('browser:control', (who, note) => (who === 'user' ? browser.takeControl() : browser.handBack(note)));
  h('browser:navigate', (url) => browser.userNavigate(url));
  h('browser:nav', (what) => browser.userNav(what));
  h('browser:open', () => {
    browser.ensure();
    browser.pushState();
  });
  h('browser:close', () => browser.close());

  h('shell:openPath', (p) => shell.openPath(p));
  h('shell:openExternal', (url) => (/^https?:\/\//.test(url) ? shell.openExternal(url) : null));
  h('shell:showItem', (p) => shell.showItemInFolder(p));
  h('util:contextWindow', (model) => contextWindowFor(model, store.getSettings().contextWindow));
}

// Branch and change count for the panel. Quiet when the folder is not a git repo.
function projectInfo(dir) {
  if (!dir) return { dir: null };
  const { execFile } = require('child_process');
  const git = (args) => new Promise((res) => execFile('git', args, { cwd: dir, timeout: 4000, windowsHide: true }, (err, out) => res(err ? null : String(out).trim())));
  return Promise.all([git(['rev-parse', '--abbrev-ref', 'HEAD']), git(['status', '--porcelain'])]).then(([branch, status]) => ({ dir, branch, changes: status == null ? null : status.split('\n').filter(Boolean).length }));
}

function rememberProject(dir) {
  const s = store.getSettings();
  const recent = [dir, ...(s.recentProjects || []).filter((d) => d !== dir)].slice(0, 12);
  store.setSettings({ recentProjects: recent, lastProject: dir });
  return recent;
}

function markAttachment(a) {
  // Tag attachment blocks so the UI can show them as chips, not as typed text.
  a.blocks = (a.blocks || []).map((b) => ({ ...b, ui: 'attachment', name: a.name }));
  return a;
}

function pick(obj, keys) {
  const o = {};
  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') o[k] = obj[k];
  return o;
}

// --------------------------------------------------------------- window
function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 900,
    minHeight: 600,
    ...(SELFTEST && !process.env.K3_SELFTEST_SHOW ? { x: -4000, y: -4000, skipTaskbar: true } : {}),
    backgroundColor: '#0b0b0c',
    title: 'K3 Labs',
    icon: path.join(RESOURCES, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? true : { color: '#0b0b0c', symbolColor: '#a1a1aa', height: 44 },
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true, backgroundThrottling: !SELFTEST },
  });
  win.once('ready-to-show', () => {
    if (SELFTEST) win.showInactive();
    else win.show();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  win.on('closed', () => (win = null));
  win.webContents.on('zoom-changed', () => browser && browser.applyLayout());
}

function buildMenu() {
  const template = [
    {
      label: 'K3 Labs',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools', accelerator: 'Ctrl+Shift+I' },
        { type: 'separator' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'resetZoom' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(async () => {
  if (process.env.K3_UPDATE_PROBE && app.isPackaged) return updater.probe(app, process.env.K3_UPDATE_PROBE);
  app.setAppUserModelId('com.k3labs.app');
  store = new Store(app.getPath('userData'), safeStorage);
  checkpoints = new Checkpoints(path.join(app.getPath('userData'), 'checkpoints'));
  memory = new ProjectMemory(path.join(app.getPath('userData'), 'memory'));
  extensions = new Extensions({ home: process.env.K3_HOME || path.join(os.homedir(), '.k3labs'), builtinPluginsDir: path.join(RESOURCES, 'plugins'), getSettings: () => store.getSettings() });
  mcp = new McpManager({ onChange: () => send('mcp:changed', mcp.status()) });
  const media = new Set(['media', 'clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(media.has(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => media.has(permission));
  registerIpc();
  buildMenu();
  createWindow();
  browser = new BrowserController({ getWin: () => win, emit: send });
  updater.init({ app, emit: send, selftest: SELFTEST });
  syncMcp(store.getSettings().lastProject).catch(() => {});
  if (SELFTEST) require('./selftest').run({ win, store, extensions, mcp, app, browser });
});

app.on('window-all-closed', () => {
  for (const r of runs.values()) r.ac.abort();
  killAllBackground();
  if (mcp) mcp.closeAll().catch(() => {});
  app.quit();
});
