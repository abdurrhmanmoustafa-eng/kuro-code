'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, nativeImage, powerSaveBlocker, session, Menu, Notification } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const scheduler = require('./scheduler');
const { Telemetry } = require('./telemetry');
const { checkModel } = require('./agent/providers/health');
let telemetry = null;
const { Store, localDay } = require('./store');
const { PRESETS, resolveProvider, getAdapter, contextWindowFor } = require('./agent/providers');
const { Agent, renderTranscript, isTransient } = require('./agent/agent');
const { Extensions } = require('./agent/extensions');
const { McpManager } = require('./agent/mcp');
const { fileToBlocks, dataToBlocks } = require('./agent/attachments');
const voice = require('./agent/voice');
const { FunASR } = require('./agent/funasr');
const { ClaudeImport } = require('./claude-import');
const THEMES = require('./themes.json');
const { killAllBackground, detectShell, listBackground, killBackground } = require('./agent/tools/shell');
const { BrowserController } = require('./browser');
const { EFFORTS, ORDER } = require('./agent/effort');
const { normalizeSubagents } = require('./agent/subagents');
const { userDataDir } = require('./app-dirs');
const updater = require('./updater');
const { Checkpoints } = require('./checkpoints');
const { ViewedImages } = require('./viewed-images');
const { ProjectMemory } = require('./agent/memory');
const pricing = require('./agent/pricing');
const { RemoteServer } = require('./remote');
const permissions = require('./agent/permissions');
const { HookRunner, loadHooks } = require('./agent/hooks');
const { LspManager } = require('./agent/lsp');
const { ModelGuard } = require('./agent/guard');
const { TeamClient } = require('./team');
const gitTools = require('./agent/git');

app.setPath('userData', process.env.K3_USER_DATA || userDataDir(app.getPath('appData')));
const SELFTEST = !!process.env.K3_SELFTEST;

if (!SELFTEST && !process.env.K3_PHONE_TEST && !app.requestSingleInstanceLock()) app.quit();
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
let viewedImages = null;
let memory = null;
let lsp = null;
let limitWarnedDay = null;
let funasr = null; // speech to text on this computer
let guard = null; // the model filter around every AI request
let team = null; // the connection to a shared workspace
let remote = null; // the phone server
const handlers = new Map(); // every IPC handler, so the phone can call the same ones
const notes = []; // recent finished runs and requests for the phone's notifications

// Adds one model call to the session's and today's spending, and enforces the daily limit.
function trackCost(model, usage, sessionId, s) {
  const settings = store.getSettings();
  const cost = pricing.costOf(model, usage, settings.prices);
  const day = store.addUsage({ cost, input: usage && usage.input, output: usage && usage.output });
  if (s && cost != null) s.cost = (s.cost || 0) + cost;
  if (sessionId) send('agent:event', { sessionId, type: 'cost', sessionCost: s ? s.cost || 0 : null, todayCost: day.cost, priced: cost != null, model });
  const limit = Number(settings.dailyLimit) || 0;
  if (!limit) return { over: false, cost };
  if (day.cost >= limit) return { over: true, limit, today: day.cost, cost };
  if (day.cost >= limit * 0.8 && limitWarnedDay !== localDay() && sessionId) {
    limitWarnedDay = localDay();
    send('agent:event', { sessionId, type: 'notice', level: 'warn', text: `You've used $${day.cost.toFixed(2)} of your $${limit.toFixed(2)} daily limit.` });
  }
  return { over: false, cost };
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
const runs = new Map(); // sessionId -> { agent, ac, blocker, session, persist }
// Permission decisions and hook runs, newest last, for the Permissions and Hooks screens.
const permHistory = [];
const hookHistory = [];
function pushCapped(list, item, max) {
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
}
function permissionLogFile() {
  return path.join(app.getPath('userData'), 'permission-log.jsonl');
}
function logPermission(sessionId, entry) {
  const e = { sessionId, ...entry };
  if (telemetry) telemetry.decision(entry, { sessionId });
  pushCapped(permHistory, e, 500);
  try {
    const f = permissionLogFile();
    const st = fs.existsSync(f) ? fs.statSync(f) : null;
    if (st && st.size > 2 * 1024 * 1024) fs.renameSync(f, `${f}.1`);
    fs.appendFileSync(f, `${JSON.stringify(e)}\n`);
  } catch {
    /* the in-memory history still has it */
  }
}
function readPermissionLog(limit = 300) {
  try {
    const lines = fs.readFileSync(permissionLogFile(), 'utf8').trim().split('\n').slice(-limit);
    return lines.map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch {
    return permHistory.slice(-limit);
  }
}
// "Always allow in this project" rules live in Kuro Code's settings, not in the project's files, so
// a cloned repository can never grant itself permissions.
function saveProjectRule(cwd, rule) {
  const settings = store.getSettings();
  const key = permissions.norm(cwd || '');
  const all = { ...(settings.projectRules || {}) };
  const cur = all[key] || { allow: [] };
  if (!cur.allow.includes(rule)) cur.allow = [...cur.allow, rule];
  all[key] = cur;
  store.setSettings({ projectRules: all });
}
function hookRunnerFor(s, cwd) {
  return new HookRunner({
    settings: store.getSettings(),
    cwd,
    home: os.homedir(),
    k3Home: extensions.home,
    extensions,
    sessionId: s ? s.id : '',
    transcriptPath: s ? path.join(store.sessionsDir, `${s.id}.json`) : '',
    log: (e) => pushCapped(hookHistory, { sessionId: s ? s.id : null, ...e }, 300),
  });
}
function agentSecurityServices(s, cwd) {
  return {
    protectedPaths: [app.getPath('userData')],
    permissionLog: (e) => logPermission(s.id, e),
    saveProjectRule,
    hookRunner: hookRunnerFor(s, cwd),
    lsp,
  };
}
let quitting = false;
const RESUME_TEXT =
  '[Kuro Code] The previous run in this session was interrupted (Kuro Code closed or stopped while you were working). Continue the task from where it stopped. The last step may not have finished: check the current state of the files and commands before you carry on.';
const pending = new Map(); // requestId -> { resolve, sessionId, kind }

// What a session keeps between its runs while Kuro Code is open: "always allow" choices and rules,
// subagent tasks (background ones keep running after a turn ends), file locks and instruction files
// already shown to the agent.
const runtimes = new Map();
function runtimeFor(sessionId) {
  let rt = runtimes.get(sessionId);
  if (!rt) {
    rt = { allowed: new Set(), rules: [] };
    // A background task finished while no run was going: start one so the agent can act on it.
    rt.onTaskDone = () => setImmediate(() => wakeForTasks(sessionId));
    runtimes.set(sessionId, rt);
  }
  return rt;
}
function abortTasks(sessionId, silent = true) {
  const rt = runtimes.get(sessionId);
  if (!rt || !rt.tasks) return 0;
  let n = 0;
  for (const t of rt.tasks.values()) {
    if (t.status === 'running' && t.ac) {
      t.silent = silent;
      t.ac.abort();
      n++;
    }
  }
  return n;
}
// Is this agent a background task (or one of its subagents)? Its approvals outlive the turn.
function isBackgroundAgent(sessionId, agentId) {
  const rt = runtimes.get(sessionId);
  if (!rt || !rt.tasks || !agentId) return false;
  for (const t of rt.tasks.values()) if (t.background && t.status === 'running' && (agentId === t.agent.id || agentId.startsWith(`${t.agent.id}>`))) return true;
  return false;
}
function wakeForTasks(sessionId) {
  if (runs.has(sessionId) || quitting) return; // a running agent picks the notices up itself
  const rt = runtimes.get(sessionId);
  if (!rt || !rt.taskNotices || !rt.taskNotices.some((n) => n.parentId === 'main')) return;
  const s = store.loadSession(sessionId);
  if (!s) return;
  const mine = rt.taskNotices.filter((n) => n.parentId === 'main');
  send('agent:event', { sessionId, type: 'notice', level: 'info', text: `Background task ${mine.map((n) => `"${n.rec.description}"`).join(', ')} finished. The agent is picking it up.` });
  try {
    // The notices stay queued: the new run starts with them, results included.
    startRun(s, [], { taskWake: true });
  } catch (e) {
    send('agent:event', { sessionId, type: 'notice', level: 'error', text: e.message });
  }
}

const RESOURCES = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'resources');

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  if (remote) remote.broadcast(channel, payload);
  if (channel === 'agent:event' && payload) noteEvent(payload);
  if (channel === 'sessions:changed' && team && !(payload && payload.fromTeam)) team.sync.poke();
}

function sessionTitle(id) {
  const r = runs.get(id);
  if (r) return r.session.title;
  try {
    const s = store.loadSession(id);
    return s ? s.title : 'Session';
  } catch {
    return 'Session';
  }
}

// Things worth a phone notification: a run finished or failed, or the agent is waiting on you.
function noteEvent(e) {
  let kind = null;
  let text = '';
  if (e.type === 'run_end') {
    if (e.stopReason === 'aborted') return;
    kind = e.stopReason === 'error' ? 'error' : 'done';
    text = kind === 'error' ? String(e.error || 'The run stopped with an error.') : String(e.text || '').replace(/\s+/g, ' ').trim() || 'Finished.';
  } else if (e.type === 'approval_request') {
    kind = 'approval';
    text = `Approve ${e.toolName}${e.summary ? `: ${String(e.summary).slice(0, 120)}` : ''}?`;
  } else if (e.type === 'ask_request') {
    kind = 'question';
    text = String((e.questions && e.questions[0] && e.questions[0].question) || 'The agent has a question.');
  } else return;
  const n = { kind, sessionId: e.sessionId, title: sessionTitle(e.sessionId), text: text.slice(0, 220), at: Date.now(), requestId: e.requestId || null };
  notes.push(n);
  if (notes.length > 60) notes.shift();
  if (remote) remote.broadcast('remote:notify', n);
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

// A small preview for the chat. PNG and JPEG only; other types are shown from the full image.
function imageThumb(buf) {
  const img = nativeImage.createFromBuffer(buf);
  if (img.isEmpty()) return null;
  const { width, height } = img.getSize();
  const scale = Math.min(1, Math.max(120 / width, 90 / height));
  const small = scale < 1 ? img.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' }) : img;
  const url = `data:image/jpeg;base64,${small.toJPEG(72).toString('base64')}`;
  return url.length < 60000 ? url : null; // a very long, thin picture
}

function providerCfg(providerId) {
  if (providerId === 'workspace') return team.provider(); // the shared workspace's API key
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
function startRun(s, blocks, opts = {}) {
  team.sync.check(s);
  const settings = store.getSettings();
  const cfg = providerCfg(s.provider);
  if (!cfg.noKey && !cfg.apiKey && !cfg.custom) throw new Error(`No API key set for ${cfg.name}. Add one in Settings → Providers.`);
  if (cfg.custom && !cfg.baseURL) throw new Error('The custom provider needs a base URL. Set it in Settings → Providers.');
  if (!s.model) throw new Error('Pick a model first.');
  const caps = (((settings.providers || {})[s.provider] || {}).capabilities || {})[s.model];
  const noTools = caps && (caps.tools === 'no' || caps.tools === 'unsupported');
  const limit = overLimit();
  if (limit) throw new Error(`You've reached today's spending limit of $${limit.toFixed(2)}. Raise it in Settings → Usage to keep going.`);
  const ac = new AbortController();
  const turnId = crypto.randomUUID();
  let saveTimer = null;
  // After the run ends a background subagent can still send events; they must not save this
  // run's (by then old) copy of the conversation over a newer one.
  let ended = false;
  const persist = () => {
    if (ended) return;
    s.messages = agent.messages;
    s.archive = agent.archive;
    s.todos = agent.todos;
    s.contextTokens = agent.lastContextTokens;
    store.saveSession(s);
  };
  const schedulePersist = () => {
    if (ended) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persist, 1500);
  };
  let shared = null; // set if this run is shown in the shared workspace
  const rt = runtimeFor(s.id);
  const roots = rt.imageRoots || (rt.imageRoots = new Map());
  const emit = (e) => {
    if (shared) shared.event(e);
    if (e.type === 'call_usage') {
      const r = trackCost(e.model, e.usage, s.id, s);
      telemetry.agentEvent({ ...e, cost: r.cost }, { sessionId: s.id, model: s.model });
      if (r.over && store.getSettings().stopAtLimit !== false && !ac.signal.aborted) {
        send('agent:event', { sessionId: s.id, type: 'notice', level: 'error', text: `Stopped: today's spending reached your $${r.limit.toFixed(2)} limit. Raise it in Settings → Usage to keep going.` });
        ac.abort();
        abortTasks(s.id);
      }
      return;
    }
    if (e.type === 'mode_changed' && e.agentId === 'main') s.permissionMode = e.mode;
    // Which of the main agent's calls each subagent belongs to: after a restart, only that call is
    // left in the chat to show the subagent's images on.
    if (e.type === 'subagent_start') roots.set(e.childId, roots.get(e.agentId) || e.toolUseId);
    telemetry.agentEvent(e, { sessionId: s.id, model: s.model });
    send('agent:event', { sessionId: s.id, ...e });
    if (e.type === 'assistant_end' || e.type === 'tool_end' || e.type === 'compact_end' || e.type === 'mode_changed') schedulePersist();
  };
  const ask = (kind, req) =>
    new Promise((resolve) => {
      const requestId = crypto.randomUUID();
      const event = { type: kind === 'approval' ? 'approval_request' : 'ask_request', requestId, ...req };
      pending.set(requestId, { resolve, sessionId: s.id, kind, event, background: isBackgroundAgent(s.id, req.agentId) });
      send('agent:event', { sessionId: s.id, ...event });
      if (win && !win.isFocused() && Notification.isSupported()) {
        new Notification({ title: 'Kuro Code needs you', body: kind === 'approval' ? `Approve ${req.toolName}?` : req.questions[0].question }).show();
      }
    });
  const agent = new Agent({
    id: 'main',
    cwd: s.projectDir || os.homedir(),
    cfg,
    model: s.model,
    effort: s.effort,
    permissionMode: s.permissionMode,
    subagents: s.subagents,
    settings,
    services: { extensions, mcp, normalizeImage, viewedImages: ({ agentId, toolUseId, name }, blocks) => viewedImages.add(s.id, { toolUseId: roots.get(agentId) || toolUseId, name }, blocks), browser, memory, backupTarget, checkpoint: (file) => checkpoints.record(s.id, turnId, file), ...agentSecurityServices(s, s.projectDir || os.homedir()) },
    hooks: { emit, requestApproval: (req) => ask('approval', req), askUser: (req) => ask('question', req) },
    session: rt,
    messages: s.messages,
    archive: s.archive,
    todos: s.todos,
    lastContextTokens: s.contextTokens,
  });
  const blocker = powerSaveBlocker.start('prevent-app-suspension');
  if (noTools && !opts.taskWake) send('agent:event', { sessionId: s.id, type: 'notice', level: 'warn', text: `In its last check (Settings → Providers → Test), ${s.model} did not call tools${caps.toolsNote ? `: ${caps.toolsNote}` : '.'} Kuro Code needs tool calling to read files, edit and run commands, so pick another model if it only replies in text.` });
  const run = { agent, ac, blocker, session: s, persist };
  runs.set(s.id, run);
  // Saved as running until the run ends, so a crash or a quit mid-run can be offered for resuming.
  s.lastDir = s.projectDir || '';
  team.sync.begin(s.id);
  s.runState = { running: true, since: Date.now(), turnId };
  delete s.interrupted;
  persist();
  send('agent:event', { sessionId: s.id, type: 'run_start', effort: s.effort, model: s.model, provider: s.provider, turnId });
  const started = Date.now();
  // opts.typed is only what the user wrote: attachments and expanded skills are never shared.
  shared = team.track({ id: turnId, title: s.title, prompt: opts.typed, model: s.model, host: cfg.name });
  (async () => {
    let outcome;
    try {
      if (s.projectDir && s.projectDir !== mcpProject) await syncMcp(s.projectDir);
      outcome = await agent.run(blocks, { signal: ac.signal, turnId, sessionStart: opts.sessionStart });
    } catch (e) {
      outcome = { stopReason: 'error', error: e.message };
      // A failure after retries is already on screen as the retry line, now marked failed.
      if (!e.retryReported) send('agent:event', { sessionId: s.id, type: 'notice', level: 'error', text: e.message });
    } finally {
      clearTimeout(saveTimer);
      s.usage = { input: (s.usage?.input || 0) + agent.totalUsage.input, output: (s.usage?.output || 0) + agent.totalUsage.output };
      // Quitting Kuro Code mid-run leaves it marked as interrupted, to resume next time.
      if (!quitting) s.runState = null;
      persist();
      ended = true;
      runs.delete(s.id);
      if (powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
      for (const [id, p] of pending) {
        if (p.sessionId === s.id && !p.background) {
          p.resolve(p.kind === 'approval' ? { decision: 'deny', feedback: 'The run was stopped.' } : null);
          pending.delete(id);
        }
      }
    }
    send('agent:event', { sessionId: s.id, type: 'run_end', ...outcome, elapsed: Date.now() - started, usage: s.usage, contextTokens: s.contextTokens });
    if (shared) shared.end(outcome, s.title);
    if (!quitting) team.sync.end(s.id);
    telemetry.agentEvent({ type: 'run_end', stopReason: outcome.stopReason, elapsed: Date.now() - started }, { sessionId: s.id, model: s.model });
    if (win && !win.isFocused() && Notification.isSupported() && outcome.stopReason !== 'aborted') {
      new Notification({ title: outcome.stopReason === 'error' ? 'Kuro Code hit an error' : 'Kuro Code finished', body: s.title }).show();
    }
    // messages typed while the agent was finishing start a new run, with any task notices
    if ((agent.pendingInjections.length || agent.hasTaskNotices()) && outcome.stopReason !== 'aborted') {
      const typed = agent.pendingInjections.map((q) => q.text).join('\n\n');
      const queued = [...agent.takeInjections(), ...agent.takeTaskNotices()];
      try {
        startRun(s, queued, { typed });
      } catch (e) {
        send('agent:event', { sessionId: s.id, type: 'notice', level: 'error', text: e.message });
      }
    }
  })();
  return run;
}

// --------------------------------------------------------------- model filter
// The fallback and the canary mode come from Settings, or from the same variables the workspace
// server uses (FALLBACK_BASE_URL and so on; in development also from .env).
function guardEnv() {
  let file = {};
  const f = path.join(__dirname, '..', '.env');
  if (!app.isPackaged && !SELFTEST && fs.existsSync(f)) file = require('util').parseEnv(fs.readFileSync(f, 'utf8'));
  const get = (k) => process.env[k] || file[k] || '';
  return { baseURL: get('FALLBACK_BASE_URL'), apiKey: get('FALLBACK_API_KEY'), model: get('FALLBACK_MODEL'), api: get('FALLBACK_API') };
}

function setupGuard() {
  const env = guardEnv();
  const conf = () => store.getSettings().guard || {};
  guard = new ModelGuard({
    file: path.join(app.getPath('userData'), 'model-filter.json'),
    canary: () => (overLimit() ? 'off' : conf().canary),
    getFallback: () => {
      const g = conf();
      return g.fallbackBaseURL ? { baseURL: g.fallbackBaseURL, apiKey: store.getKey('_fallback'), model: g.fallbackModel, api: g.fallbackApi } : env;
    },
    log: (line) => console.log(line),
  }).install();
  guard.fromEnv = !!env.baseURL;
  guard.on('change', () => send('guard:changed', guard.status()));
  guard.on('usage', (e) => trackCost(e.model, e.usage));
}

function registerGuard(h) {
  const settings = () => {
    const g = store.getSettings().guard;
    return { ...g, hasKey: !!store.getKey('_fallback'), fromEnv: guard.fromEnv && !g.fallbackBaseURL };
  };
  h('guard:status', () => guard.status());
  h('guard:check', () => guard.checkNow());
  h('guard:settings', settings);
  h('guard:save', ({ canary, fallbackBaseURL, fallbackModel, fallbackApi, fallbackKey } = {}) => {
    const url = String(fallbackBaseURL || '').trim().replace(/\/+$/, '');
    if (url && !/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url)) throw new Error('The fallback address must start with https://');
    // A saved key belongs to the address it was saved for.
    if (url !== store.getSettings().guard.fallbackBaseURL && !fallbackKey) store.setKey('_fallback', '');
    if (fallbackKey) store.setKey('_fallback', String(fallbackKey).trim());
    store.setSettings({ guard: { canary: ['auto', 'always', 'off'].includes(canary) ? canary : 'auto', fallbackBaseURL: url, fallbackModel: String(fallbackModel || '').trim(), fallbackApi: ['openai', 'anthropic'].includes(fallbackApi) ? fallbackApi : '' } });
    send('guard:changed', guard.status());
    return settings();
  });
}

// --------------------------------------------------------------- shared workspace
function registerTeam(h) {
  h('team:status', () => team.status());
  h('team:enter', (kind, address, body) => team.enter(kind, address, body));
  h('team:call', (method, p, body) => team.call(method, p, body));
  h('team:share', (on) => {
    store.setSettings({ team: { ...store.getSettings().team, shareRuns: on === true } });
    return team.status();
  });
  h('team:shareSessions', async (on) => {
    await team.sync.share(on === true);
    return team.status();
  });
  h('team:shareKey', (id, model) => team.shareKey(id, model));
  h('team:folder', (id, dir) => {
    if (!fs.existsSync(dir)) throw new Error('That folder does not exist.');
    team.sync.setFolder(id, dir);
  });
  h('team:download', async (p) => {
    const r = await team.call('GET', `/api/files/download?path=${encodeURIComponent(p)}`);
    if (!r.ok) return r;
    const to = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), path.basename(p)) });
    if (!to.canceled) fs.writeFileSync(to.filePath, r.file);
    return { ok: true, status: 200, data: { saved: !to.canceled } };
  });
}

// --------------------------------------------------------------- phone
// Channels the phone may call: everything the desktop window can, except things that only make
// sense on the PC itself (native file dialogs, restarting for an update, managing phones).
const REMOTE_BLOCKED = new Set(['team:download', 'dialog:openFolder', 'dialog:openFiles', 'browser:layout', 'update:install', 'shell:openPath', 'shell:showItem', 'shell:openExternal', 'remote:info', 'remote:setEnabled', 'remote:pair', 'remote:revoke']);
const remoteOnly = new Map();
let remoteViewer = 0;

function setupRemote() {
  remote = new RemoteServer({
    dir: path.join(app.getPath('userData'), 'phone'),
    staticDir: path.join(__dirname, '..', 'dist'),
    bridgeFile: path.join(__dirname, 'remote-bridge.js'),
    allow: (ch) => remoteOnly.has(ch) || (handlers.has(ch) && !REMOTE_BLOCKED.has(ch)),
    invoke: async (ch, args) => (remoteOnly.get(ch) || handlers.get(ch))(...args),
    status: (after) => ({
      items: notes.filter((n) => n.at > after),
      running: [...runs.values()].map((r) => ({ id: r.session.id, title: r.session.title })),
      waiting: pending.size,
      now: Date.now(),
    }),
    onChange: () => {
      if (win && !win.isDestroyed()) win.webContents.send('remote:changed');
    },
    log: (line) => console.log(`[phone] ${line}`),
    acceptReports: !!process.env.K3_PHONE_TEST,
    selfcheckFile: process.env.K3_PHONE_TEST ? path.join(__dirname, '..', 'scripts', 'phone-selfcheck.js') : null,
  });
  const rs = store.getSettings().remote || {};
  if (rs.enabled) {
    remote
      .start(Number(rs.port) || 47821)
      .then(() => {
        // Phone test runs (scripts/phone-test.js): a pairing code that lasts the whole test, written
        // where the test can bake it into the iPhone self-check build.
        if (!process.env.K3_PHONE_TEST) return;
        remote.newPairing();
        remote.pairing.expires = Date.now() + 12 * 3600 * 1000;
        fs.writeFileSync(path.join(app.getPath('userData'), 'phone', 'test-pairing.json'), JSON.stringify(remote.pairingInfo(), null, 2));
        console.log('[phone] test pairing written');
      })
      .catch((e) => console.error(`[phone] ${e.message}`));
  }
}

async function remoteInfo() {
  const info = remote.info();
  if (info.pairing) {
    const QR = require('qrcode');
    info.pairing.qr = await QR.toDataURL(info.pairing.link, { margin: 1, width: 360, errorCorrectionLevel: 'M', color: { dark: '#0b0b0c', light: '#ffffff' } });
  }
  return info;
}

function registerRemote(h) {
  // Desktop side: Settings → Phone.
  h('remote:info', () => remoteInfo());
  h('remote:setEnabled', async (on, port) => {
    const p = Math.max(1024, Math.min(65535, Number(port) || 47821));
    store.setSettings({ remote: { enabled: !!on, port: p } });
    if (on) await remote.start(p);
    else await remote.stop();
    return remoteInfo();
  });
  h('remote:pair', async () => {
    if (!remote.server) throw new Error('Turn on phone access first.');
    remote.newPairing();
    return remoteInfo();
  });
  h('remote:revoke', (id) => {
    remote.revoke(id);
    return remoteInfo();
  });

  // Phone side: things the desktop does with native dialogs or by drawing over the window.
  const r = (ch, fn) => remoteOnly.set(ch, fn);
  r('remote:listDir', async (dir) => {
    const home = os.homedir();
    if (process.platform === 'win32' && dir === 'drives') {
      const drives = [];
      for (const L of 'CDEFGHIJKLMNOPQRSTUVWXYZ') if (fs.existsSync(`${L}:\\`)) drives.push(`${L}:\\`);
      return { path: 'drives', parent: null, dirs: drives, home, recent: store.getSettings().recentProjects || [], absolute: true };
    }
    const p = dir ? path.resolve(String(dir)) : home;
    const ents = await fs.promises.readdir(p, { withFileTypes: true });
    const dirs = ents
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$') && !/^(node_modules|System Volume Information|AppData)$/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
      .slice(0, 800);
    const up = path.dirname(p);
    return { path: p, parent: up !== p ? up : process.platform === 'win32' ? 'drives' : null, dirs, home, recent: store.getSettings().recentProjects || [], sep: path.sep };
  });
  r('remote:makeDir', async (parent, name) => {
    const n = String(name || '').trim();
    if (!n || /[\\/:*?"<>|]/.test(n) || n === '.' || n === '..') throw new Error('Use a folder name without \\ / : * ? " < > |');
    const p = path.join(path.resolve(String(parent)), n);
    await fs.promises.mkdir(p, { recursive: false });
    return p;
  });
  r('remote:readFile', async (p) => {
    const file = path.resolve(String(p));
    const st = await fs.promises.stat(file);
    if (!st.isFile()) throw new Error('That is not a file.');
    const fd = await fs.promises.open(file, 'r');
    try {
      const len = Math.min(st.size, 512 * 1024);
      const buf = Buffer.alloc(len);
      await fd.read(buf, 0, len, 0);
      if (buf.includes(0)) return { path: file, size: st.size, binary: true };
      return { path: file, size: st.size, text: buf.toString('utf8'), truncated: st.size > len };
    } finally {
      await fd.close();
    }
  });
  // The live browser: the phone gets pictures of the page, and sends taps and typing when you
  // have taken control.
  r('remote:browserShot', async () => {
    const wc = browser.wc;
    if (!wc) return null;
    remoteViewer = Date.now();
    browser.setRemoteViewing(true);
    const img = await wc.capturePage();
    if (img.isEmpty()) return { empty: true };
    const { width, height } = img.getSize();
    const scaled = width > 960 ? img.resize({ width: 960, quality: 'good' }) : img;
    return { data: scaled.toJPEG(62).toString('base64'), width, height };
  });
  const userOnly = () => {
    if (browser.control !== 'user') throw new Error('Take control of the browser first.');
    const wc = browser.wc;
    if (!wc) throw new Error('The browser is closed.');
    return wc;
  };
  r('remote:browserTap', async (fx, fy) => {
    const wc = userOnly();
    const b = browser.view.getBounds();
    const z = wc.getZoomFactor() || 1;
    await browser.clickAt(Math.max(0, Math.min(1, Number(fx))) * (b.width / z), Math.max(0, Math.min(1, Number(fy))) * (b.height / z));
    return true;
  });
  r('remote:browserType', (text) => {
    userOnly().insertText(String(text || ''));
    return true;
  });
  r('remote:browserKey', (key) => {
    userOnly();
    browser.pressKey(String(key || 'Enter'));
    return true;
  });
  r('remote:browserScroll', (dy) => {
    const wc = userOnly();
    const b = browser.view.getBounds();
    wc.sendInputEvent({ type: 'mouseWheel', x: Math.round(b.width / 2), y: Math.round(b.height / 2), deltaX: 0, deltaY: -Number(dy) || 0 });
    return true;
  });
  setInterval(() => {
    if (remoteViewer && Date.now() - remoteViewer > 6000) {
      remoteViewer = 0;
      if (browser) browser.setRemoteViewing(false);
    }
  }, 2000);
}

// --------------------------------------------------------------- IPC
function registerIpc() {
  // Only Kuro Code's own window may call these: never a page in the agent's browser, an iframe or
  // any other web content. (Paired phones call the same handlers through the phone server.)
  const trustedSender = (e) => {
    const frame = e.senderFrame;
    if (!win || e.sender !== win.webContents || !frame || frame.parent) return false;
    return /^file:\/\//i.test(frame.url || '');
  };
  const h = (ch, fn) => {
    handlers.set(ch, fn);
    ipcMain.handle(ch, async (e, ...args) => {
      if (!trustedSender(e)) throw new Error(`Blocked IPC call to ${ch} from an untrusted page.`);
      return fn(...args);
    });
  };

  updater.register(h);
  registerGuard(h);
  registerTeam(h);
  h('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    home: extensions.home,
    userHome: os.homedir(),
    userData: app.getPath('userData'),
    shell: detectShell(store.getSettings().shell).label,
    encrypted: store.encrypted,
    efforts: ORDER.map((id) => ({ id, label: EFFORTS[id].label })),
    selftest: SELFTEST,
  }));

  h('settings:get', () => store.getSettings());
  h('settings:set', (patch) => {
    const next = store.setSettings(patch);
    if (patch && patch.theme) {
      paintWindow();
      send('theme:changed', next.theme); // other windows and phones follow
    }
    return next;
  });

  h('keys:status', () => store.keyStatus());
  h('keys:set', (provider, key) => {
    store.setKey(provider, String(key || '').trim());
    return store.keyStatus();
  });

  h('providers:list', () => {
    const keys = store.keyStatus();
    const s = store.getSettings();
    const own = Object.values(PRESETS).map((p) => {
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
    return [...team.listed(), ...own];
  });

  // Fetches the provider's live model list and remembers it, so every model the endpoint offers
  // stays in the model menu, ready to switch to.
  h('models:list', async (providerId) => {
    const cfg = providerCfg(providerId);
    if (cfg.custom && !cfg.baseURL) throw new Error('Add the endpoint\'s base URL first.');
    const ids = await getAdapter(cfg.api).listModels(cfg);
    if (providerId === 'workspace') return (team.models = ids);
    store.setSettings({ providers: { [providerId]: { fetchedModels: ids } } });
    return ids;
  });

  h('provider:test', async (providerId, model) => {
    const cfg = providerCfg(providerId);
    if (!cfg.noKey && !cfg.apiKey && !cfg.custom) throw new Error('No API key saved for this provider yet.');
    // Also checks tool calling, and remembers what it found for this model.
    const r = await checkModel(cfg, model);
    const caps = { ...(((store.getSettings().providers || {})[providerId] || {}).capabilities || {}) };
    caps[model] = { tools: r.tools, toolsNote: r.toolsNote || null, ms: r.ms, checkedAt: Date.now() };
    store.setSettings({ providers: { [providerId]: { capabilities: caps } } });
    return r;
  });

  h('telemetry:status', () => telemetry.status());
  h('telemetry:test', async () => {
    try {
      return await telemetry.test();
    } catch (e) {
      return { ok: false, error: e.name === 'AbortError' ? 'The collector did not answer in 10 seconds.' : e.message };
    }
  });
  h('claude:status', () => claudeImport().status());
  h('claude:import', () => importClaude());
  h('schedules:list', () => {
    const now = new Date();
    return (store.getSettings().schedules || []).map((s) => {
      let next = null;
      try {
        next = s.enabled ? scheduler.nextRun(s.cron, now)?.getTime() || null : null;
      } catch {
        /* shown as invalid */
      }
      return { ...s, describe: scheduler.describe(s.cron), next, running: !!(scheduleRuns.get(s.id) && runs.has(scheduleRuns.get(s.id))) };
    });
  });
  h('schedules:describe', (cron) => {
    try {
      scheduler.parseCron(cron);
      return { ok: true, text: scheduler.describe(cron), next: scheduler.nextRun(cron)?.getTime() || null };
    } catch (e) {
      return { ok: false, text: e.message };
    }
  });
  h('schedules:save', (sched) => {
    const name = String(sched.name || '').trim().slice(0, 80);
    const prompt = String(sched.prompt || '').trim();
    const cron = String(sched.cron || '').trim();
    const projectDir = String(sched.projectDir || '').trim();
    if (!prompt) throw new Error('Write what the task should do.');
    if (!projectDir || !fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) throw new Error('Pick the project folder the task runs in.');
    scheduler.parseCron(cron);
    const permissionMode = MODES.includes(sched.permissionMode) ? sched.permissionMode : 'ask';
    const list = store.getSettings().schedules || [];
    const now = Date.now();
    const old = sched.id && list.find((s) => s.id === sched.id);
    const rec = { ...(old || { id: crypto.randomUUID(), createdAt: now }), name: name || prompt.split('\n')[0].slice(0, 60), prompt, cron, projectDir, permissionMode, enabled: sched.enabled !== false, lastChecked: now };
    saveSchedules(old ? list.map((s) => (s.id === old.id ? rec : s)) : [...list, rec]);
    rememberProject(projectDir);
    return rec;
  });
  h('schedules:toggle', (id, on) => {
    const list = store.getSettings().schedules || [];
    saveSchedules(list.map((s) => (s.id === id ? { ...s, enabled: !!on, lastChecked: Date.now() } : s)));
  });
  h('schedules:delete', (id) => {
    saveSchedules((store.getSettings().schedules || []).filter((s) => s.id !== id));
  });
  h('schedules:runNow', (id) => {
    const list = store.getSettings().schedules || [];
    const s = list.find((x) => x.id === id);
    if (!s) throw new Error('That schedule no longer exists.');
    const sid = runSchedule(s, 'manual');
    saveSchedules(list.map((x) => (x.id === id ? { ...x, lastRun: Date.now(), lastSessionId: sid, lastError: null } : x)));
    return sid;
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

  h('sessions:list', () => {
    const { busy, people, me } = team.sync;
    return store.listSessions().map((s) => (runs.has(s.id) ? { ...s, running: true } : busy[s.id] && busy[s.id] !== me ? { ...s, busyBy: people[busy[s.id]] || 'Someone else' } : s));
  });
  h('sessions:load', (id) => {
    const s = store.loadSession(id);
    const r = runs.get(id);
    if (s) s.running = !!r;
    if (s) s.viewedImages = viewedImages.list(id);
    if (s && r && r.session.subagents) s.subagents = r.session.subagents;
    // Saved as running but not running now: Kuro Code closed or crashed during the run.
    if (s) s.interrupted = !r && !!(s.runState && s.runState.running);
    // A running session's newest messages are still in memory; the file lags a little behind.
    if (s && r) {
      s.messages = r.agent.messages;
      s.archive = r.agent.archive;
      s.todos = r.agent.todos;
      // approvals and questions still waiting, so whichever screen opens the session can answer them
      s.pendingRequests = [...pending.values()].filter((p) => p.sessionId === id).map((p) => p.event);
    }
    return s;
  });
  h('sessions:delete', (id) => {
    const r = runs.get(id);
    if (r) r.ac.abort();
    abortTasks(id);
    runtimes.delete(id);
    const gone = store.loadSession(id);
    if (gone) {
      // SessionEnd hooks run in the background; the session is deleted either way.
      const hr = hookRunnerFor(gone, gone.projectDir || os.homedir());
      if (hr.has('SessionEnd')) hr.run('SessionEnd', { reason: 'delete' }, { matchValue: 'delete' }).catch(() => {});
    }
    store.deleteSession(id);
    team.sync.poke();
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
    team.sync.poke();
    const r = runs.get(id);
    if (r) {
      r.session.title = t;
      r.session.titleSource = 'user';
    }
    return t;
  });
  // A copy of a session to try another direction; the original is left as it is.
  h('sessions:fork', (id) => {
    const src = store.loadSession(id);
    if (!src) throw new Error('That session no longer exists.');
    const r = runs.get(id);
    const now = Date.now();
    const copy = JSON.parse(JSON.stringify({ ...src, ...(r ? { messages: r.agent.messages, archive: r.agent.archive, todos: r.agent.todos } : {}) }));
    delete copy.runState;
    delete copy.shared; // a fork belongs to whoever made it
    const fork = { ...copy, id: crypto.randomUUID(), title: `${src.title.replace(/ \(fork( \d+)?\)$/, '')} (fork)`, titleSource: 'user', forkedFrom: id, createdAt: now, updatedAt: now };
    store.saveSession(fork);
    try {
      viewedImages.copy(id, fork.id);
    } catch {
      /* the copy works without them */
    }
    return { id: fork.id, title: fork.title };
  });
  // The full-size version of an image shown in a session's chat.
  h('images:get', (sessionId, imageId) => viewedImages.get(sessionId, imageId));
  h('sessions:update', (id, patch) => {
    if (patch.subagents) patch = { ...patch, subagents: normalizeSubagents(patch.subagents) };
    const r = runs.get(id);
    if (r) {
      if (patch.permissionMode) r.agent.permissionMode = patch.permissionMode;
      if (patch.subagents) r.agent.setSubagents(patch.subagents);
      // A model switch mid-run takes effect from the agent's next model call.
      if (patch.model) {
        const cfg = providerCfg(patch.provider || r.session.provider);
        if (!cfg.noKey && !cfg.apiKey && !cfg.custom) throw new Error(`No API key set for ${cfg.name}. Add one in Settings → Providers.`);
        r.agent.cfg = cfg;
        r.agent.model = patch.model;
        r.agent.onBackup = false;
        send('agent:event', { sessionId: id, type: 'model_changed', provider: cfg.id, model: patch.model });
      }
      Object.assign(r.session, pick(patch, ['permissionMode', 'provider', 'model', 'effort', 'subagents']));
      return;
    }
    const s = store.loadSession(id);
    if (!s) return;
    Object.assign(s, pick(patch, ['provider', 'model', 'effort', 'permissionMode', 'projectDir', 'title', 'subagents']));
    store.saveSession(s);
  });

  h('agent:send', async (req) => {
    const settings = store.getSettings();
    let s = req.sessionId ? store.loadSession(req.sessionId) : null;
    const running = s && runs.get(s.id);
    const cwd = req.projectDir || (s && s.projectDir) || null;
    let text = expandSlash(String(req.text || ''), cwd);
    // An MCP prompt used as a slash command: /mcp__server__prompt args
    const mp = /^\/(mcp__[\w.-]+)\s*([\s\S]*)$/.exec(text.trim());
    if (mp && mcp) {
      const filled = await mcp.expandPrompt(mp[1], mp[2]);
      if (filled != null) text = filled;
    }
    // Other windows (the desktop, a phone) showing this session add the message too.
    const echo = (sid, queued) =>
      send('agent:event', { sessionId: sid, type: 'user_echo', clientId: req.clientId || null, text: String(req.display != null ? req.display : req.text || ''), attachments: (req.attachments || []).map((a) => ({ name: a.name, kind: a.kind })), queued, queueId: req.queueId || null });
    if (running) {
      if (text.trim()) {
        echo(s.id, true);
        running.agent.inject(text, req.queueId);
      }
      return { sessionId: s.id, injected: true };
    }
    const existing = !!s;
    if (!s) {
      s = store.newSession({ projectDir: cwd, title: titleFrom(req.text), provider: req.provider || settings.provider, model: req.model || settings.model, effort: req.effort || settings.effort, permissionMode: req.permissionMode || settings.permissionMode });
      telemetry.sessionStart({ kind: 'interactive' });
    }
    if (text.trim()) telemetry.prompt(text, { sessionId: s.id });
    Object.assign(s, pick(req, ['provider', 'model', 'effort', 'permissionMode']));
    s.subagents = normalizeSubagents(req.subagents || s.subagents || settings.subagents);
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
    team.sync.check(s);
    // Someone else ran this last, on their own computer: the paths in it are theirs.
    if (s.lastDir && s.projectDir && s.lastDir !== s.projectDir) blocks.unshift({ type: 'text', text: `[Kuro Code] This conversation now continues on another computer. The project folder here is ${s.projectDir}. Earlier paths under ${s.lastDir} mean the same files inside this folder, and their content may differ, so read a file before changing it.` });
    store.saveSession(s);
    if (existing) echo(s.id, false);
    startRun(s, blocks, { typed: String(req.text || '').trim() });
    if (!existing) send('sessions:changed', { id: s.id, title: s.title });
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
  // ---------------------------------------------------------------- permissions and hooks
  const projectPermissionInfo = (cwd) => {
    const settings = store.getSettings();
    const dir = cwd || settings.lastProject || null;
    const rules = permissions.loadRules({ settings, cwd: dir || os.homedir(), home: os.homedir(), k3Home: extensions.home });
    const files = permissions.settingsFiles({ cwd: dir || os.homedir(), home: os.homedir(), k3Home: extensions.home, claudeCompat: settings.claudeCompat !== false }).map((f) => ({ ...f, exists: fs.existsSync(f.file) }));
    const strip = (list) => list.map((r) => ({ rule: r.raw, source: r.source }));
    return {
      project: dir,
      trusted: dir ? permissions.isTrusted(settings, dir) : false,
      user: settings.permissions || { allow: [], deny: [], ask: [] },
      saved: (settings.projectRules || {})[permissions.norm(dir || '')] || { allow: [] },
      effective: { allow: strip(rules.allow), deny: strip(rules.deny), ask: strip(rules.ask) },
      untrustedAllow: rules.untrustedAllow,
      files,
      passthrough: settings.shellEnvPassthrough || [],
    };
  };
  h('permissions:get', (cwd) => projectPermissionInfo(cwd));
  h('permissions:set', (patch) => {
    const clean = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter((x) => permissions.parseRule(x)))];
    const cur = store.getSettings().permissions || {};
    store.setSettings({ permissions: { allow: clean(patch.allow != null ? patch.allow : cur.allow), deny: clean(patch.deny != null ? patch.deny : cur.deny), ask: clean(patch.ask != null ? patch.ask : cur.ask) } });
    if (Array.isArray(patch.passthrough)) store.setSettings({ shellEnvPassthrough: patch.passthrough.map((x) => String(x).trim()).filter((x) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(x)) });
    for (const r of runs.values()) r.agent._rules = null;
    return projectPermissionInfo(patch.cwd);
  });
  h('permissions:removeSaved', (cwd, rule) => {
    const settings = store.getSettings();
    const key = permissions.norm(cwd || '');
    const all = { ...(settings.projectRules || {}) };
    if (all[key]) all[key] = { ...all[key], allow: (all[key].allow || []).filter((x) => x !== rule) };
    store.setSettings({ projectRules: all });
    for (const r of runs.values()) r.agent._rules = null;
    return projectPermissionInfo(cwd);
  });
  h('permissions:history', () => readPermissionLog(300).reverse());
  h('permissions:check', (cwd, toolName, input) => {
    const settings = store.getSettings();
    const dir = cwd || os.homedir();
    const rules = permissions.loadRules({ settings, cwd: dir, home: os.homedir(), k3Home: extensions.home });
    return permissions.evaluate({ toolName: String(toolName), input: input || {}, rules, cwd: dir, home: os.homedir(), k3Home: extensions.home, protectedPaths: [app.getPath('userData')] });
  });
  // Trusting a project turns on its own allow rules and hooks (they can run commands).
  h('project:trust', (cwd, on) => {
    if (!cwd) throw new Error('Open a project folder first.');
    const settings = store.getSettings();
    const list = (settings.trustedProjects || []).filter((p) => !permissions.sameDir(p, cwd));
    if (on) list.push(cwd);
    store.setSettings({ trustedProjects: list });
    for (const r of runs.values()) r.agent._rules = null;
    return projectPermissionInfo(cwd);
  });
  h('hooks:list', (cwd) => {
    const settings = store.getSettings();
    const dir = cwd || settings.lastProject || os.homedir();
    return { project: dir, trusted: permissions.isTrusted(settings, dir), user: settings.hooks || {}, hooks: loadHooks({ settings, cwd: dir, home: os.homedir(), k3Home: extensions.home, extensions }) };
  });
  h('hooks:setUser', (hooksObj) => {
    if (hooksObj != null && (typeof hooksObj !== 'object' || Array.isArray(hooksObj))) throw new Error('Hooks must be a JSON object like {"PreToolUse": [...]}');
    store.setSettings({ hooks: hooksObj || {} });
    return true;
  });
  h('hooks:history', () => hookHistory.slice().reverse());

  // Stop one tool call (a slow command, a subagent) and let the run carry on.
  h('agent:cancelTool', (sessionId, toolUseId) => {
    // Through the session's runtime, so a background subagent's tool can be stopped between turns.
    const rt = runtimes.get(sessionId);
    const c = rt && rt.toolAborts && rt.toolAborts.get(String(toolUseId));
    if (!c) return false;
    c.cancelledByUser = true;
    c.abort();
    return true;
  });
  // Subagent tasks of a session, and stopping one (the agent is told the user stopped it).
  h('agent:tasks', (sessionId) => {
    const rt = runtimes.get(sessionId);
    if (!rt || !rt.tasks) return [];
    return [...rt.tasks.values()].map((t) => ({ id: t.id, description: t.description, type: t.type, status: t.status, background: !!t.background, started: t.started, ended: t.ended, turns: t.turns || 0, model: t.agent.model, toolUseId: t.toolUseId }));
  });
  h('agent:stopTask', (sessionId, taskId) => {
    const rt = runtimes.get(sessionId);
    const t = rt && rt.tasks && rt.tasks.get(String(taskId));
    if (!t || t.status !== 'running') return false;
    t.stoppedByUser = true;
    t.ac.abort();
    return true;
  });
  // A run cut off when Kuro Code closed: carry on from where it stopped, or dismiss the offer.
  h('agent:resume', (sessionId, opts) => {
    if (runs.has(sessionId)) return { running: true };
    const s = store.loadSession(sessionId);
    if (!s) throw new Error('That session no longer exists.');
    s.runState = null;
    if (opts && opts.dismiss) {
      store.saveSession(s);
      return { dismissed: true };
    }
    store.saveSession(s);
    send('agent:event', { sessionId: s.id, type: 'user_echo', clientId: null, text: 'Resume the interrupted run', attachments: [], queued: false });
    startRun(s, [{ type: 'text', text: RESUME_TEXT }], { sessionStart: 'resume' });
    return { resumed: true };
  });
  h('agent:respond', (requestId, response) => {
    const p = pending.get(requestId);
    if (!p) return false;
    pending.delete(requestId);
    p.resolve(response);
    send('agent:event', { sessionId: p.sessionId, type: 'request_resolved', requestId, response });
    return true;
  });
  h('agent:compact', async (sessionId, instructions) => {
    if (runs.has(sessionId)) throw new Error('Wait for the current run to finish before compacting.');
    const s = store.loadSession(sessionId);
    if (!s || s.messages.length < 2) throw new Error('Nothing to compact yet.');
    const cfg = providerCfg(s.provider);
    const agent = new Agent({ cwd: s.projectDir || os.homedir(), cfg, model: s.model, effort: s.effort, subagents: s.subagents, settings: store.getSettings(), services: { extensions, mcp, ...agentSecurityServices(s, s.projectDir || os.homedir()) }, hooks: { emit: (e) => (e.type === 'call_usage' ? trackCost(e.model, e.usage, sessionId, s) : send('agent:event', { sessionId, ...e })) }, messages: s.messages, archive: s.archive, todos: s.todos });
    const summary = await agent.compact(new AbortController().signal, { continuing: false, trigger: 'manual', instructions: String(instructions || '') });
    s.messages = agent.messages;
    s.archive = agent.archive;
    s.contextTokens = agent.lastContextTokens;
    store.saveSession(s);
    return summary;
  });

  // Where the context goes, for the Workspace panel. Works for a draft too (no session yet).
  h('context:inspect', (req = {}) => {
    const s = req.sessionId ? store.loadSession(req.sessionId) : null;
    const providerId = (s && s.provider) || req.provider;
    const cwd = (s && s.projectDir) || req.projectDir || os.homedir();
    const cfg = providerCfg(providerId);
    const agent = new Agent({
      cwd,
      cfg,
      model: (s && s.model) || req.model || '',
      effort: (s && s.effort) || req.effort,
      permissionMode: (s && s.permissionMode) || req.mode,
      subagents: (s && s.subagents) || req.subagents,
      settings: store.getSettings(),
      services: { extensions, mcp, memory, ...agentSecurityServices(s || { id: null }, cwd) },
      hooks: { emit: () => {} },
      messages: s ? s.messages : [],
      todos: s ? s.todos : [],
      lastContextTokens: s ? s.contextTokens : 0,
    });
    return agent.contextReport();
  });

  h('voice:transcribe', async (arrayBuffer, mimeType) => {
    const v = store.getSettings().voice;
    if (v.sttProvider === 'funasr') return funasr.transcribe(Buffer.from(arrayBuffer));
    const cfg = providerCfg(v.sttProvider || 'openai');
    const model = v.sttModel || (PRESETS[cfg.id].transcription && PRESETS[cfg.id].transcription.model) || 'whisper-1';
    if (!cfg.apiKey && !cfg.noKey && !cfg.custom) throw new Error(`Voice input uses ${cfg.name} for transcription - add a ${cfg.name} API key in Settings → Providers, or pick another transcription provider in Settings → Voice.`);
    return voice.transcribe({ baseURL: cfg.baseURL, apiKey: cfg.apiKey, model, audio: Buffer.from(arrayBuffer), mimeType, language: v.language || undefined });
  });
  h('voice:engine', () => funasr.status());
  h('voice:install', () => {
    funasr.install().catch(() => {}); // progress and errors arrive as voice:engine events
    return funasr.status();
  });
  h('voice:cancel', () => funasr.cancel());
  h('voice:uninstall', () => funasr.remove());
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
      { name: 'compact', description: 'Summarize the conversation to free up context; add what the summary should keep', argumentHint: '[focus]', builtin: true },
      { name: 'fork', description: 'Copy this session into a new one to try another direction; this one stays as it is', builtin: true },
      { name: 'btw', description: 'Ask a quick side question; the agent keeps working', argumentHint: '<question>', builtin: true },
      { name: 'init', description: 'Analyze this project and write a K3.md guide for the agent', builtin: true },
      { name: 'help', description: 'Show what Kuro Code can do', builtin: true },
    ];
    const cmds = extensions.commands(cwd).map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint, source: c.source }));
    const skills = extensions.skills(cwd).map((s) => ({ name: s.name, description: s.description, source: `skill · ${s.source}`, skill: true }));
    const prompts = mcp ? mcp.promptCommands().map((p) => ({ name: p.name, description: p.description, argumentHint: p.argumentHint, source: `MCP · ${p.server}` })) : [];
    return [...builtins, ...cmds, ...skills, ...prompts];
  });
  h('agents:list', (cwd) => extensions.agents(cwd).map((a) => ({ ...a, prompt: (a.prompt || '').slice(0, 4000) })));
  h('agents:save', (spec, cwd) => extensions.saveAgent(spec || {}, cwd || null));
  // Removing a definition moves its file to the Recycle Bin.
  h('agents:remove', async (file, cwd) => {
    if (!extensions.isAgentFile(file, cwd || null)) throw new Error('That is not a subagent definition file.');
    await shell.trashItem(path.resolve(file));
    return true;
  });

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

  registerRemote(h);
  h('shell:openPath', (p) => shell.openPath(p));
  h('shell:openExternal', (url) => (/^https?:\/\//.test(url) ? shell.openExternal(url) : null));
  h('shell:showItem', (p) => shell.showItemInFolder(p));
  h('util:contextWindow', (model) => contextWindowFor(model, store.getSettings().contextWindow));
  // Code intelligence: which language servers this project can use, and which are running.
  h('lsp:status', (dir) => {
    const settings = store.getSettings();
    const cwd = dir || settings.lastProject || os.homedir();
    const running = lsp.status();
    return {
      enabled: settings.lsp !== false,
      diagnostics: settings.lspDiagnostics !== false,
      trusted: permissions.isTrusted(settings, cwd),
      servers: lsp.servers(cwd).map((s) => {
        const r = running.find((x) => x.name === s.name && x.root === cwd);
        return { name: s.name, source: s.source, command: s.command, installed: s.installed, extensions: Object.keys(s.extensionToLanguage || {}), state: r ? r.state : null, error: r ? r.error : null };
      }),
    };
  });
  // Git: the Changes section of the Workspace panel, and worktree sessions.
  const gitDir = (dir) => {
    if (!dir || typeof dir !== 'string' || !fs.existsSync(dir)) throw new Error('Choose a project folder first.');
    return dir;
  };
  const strList = (a) => (Array.isArray(a) ? a.map(String).filter((p) => p && !p.startsWith('-')) : []);
  h('git:status', (dir) => (dir && fs.existsSync(dir) ? gitTools.status(dir) : { repo: false }));
  h('git:diff', (dir, file, staged) => gitTools.fileDiff(gitDir(dir), String(file), { staged: !!staged }));
  h('git:stage', (dir, files) => gitTools.stage(gitDir(dir), strList(files)));
  h('git:unstage', (dir, files) => gitTools.unstage(gitDir(dir), strList(files)));
  h('git:commit', (dir, message, all) => gitTools.commit(gitDir(dir), String(message || ''), { all: !!all }));
  h('git:push', (dir) => gitTools.push(gitDir(dir)));
  h('git:log', (dir, n) => gitTools.log(gitDir(dir), Math.min(Math.max(Number(n) || 8, 1), 50)));
  h('git:worktrees', async (dir) => {
    const list = await gitTools.listWorktrees(gitDir(dir));
    const sessions = store.listSessions();
    return list.map((w) => ({ ...w, sessions: sessions.filter((s) => s.projectDir && path.resolve(s.projectDir).toLowerCase() === path.resolve(w.path).toLowerCase()).length }));
  });
  h('git:worktreeCreate', async (dir, name) => {
    const wt = await gitTools.createWorktree(gitDir(dir), String(name || ''), { branchPrefix: store.getSettings().worktreeBranchPrefix || 'k3/' });
    rememberProject(wt.path);
    return wt;
  });
  h('git:worktreeRemove', async (dir, wtPath, force) => {
    // Never the folder a running session works in.
    for (const r of runs.values()) if (r.session.projectDir && path.resolve(r.session.projectDir).toLowerCase() === path.resolve(String(wtPath)).toLowerCase()) throw new Error('A session is working in that worktree. Stop it first.');
    return gitTools.removeWorktree(gitDir(dir), String(wtPath), { force: !!force, deleteBranch: false });
  });
  h('lsp:stopAll', () => {
    lsp.stopAll();
    return true;
  });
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
// The parts of the window Electron draws itself, in the theme's colours.
function themeColors() {
  const c = (THEMES[store.getSettings().theme] || THEMES.slate).colors;
  return { color: c[0], symbolColor: c[4] };
}
function paintWindow() {
  if (!win) return;
  const c = themeColors();
  win.setBackgroundColor(c.color);
  if (process.platform === 'win32') win.setTitleBarOverlay({ ...c, height: 44 });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 900,
    minHeight: 600,
    ...(SELFTEST && !process.env.K3_SELFTEST_SHOW ? { x: -4000, y: -4000, skipTaskbar: true } : {}),
    backgroundColor: themeColors().color,
    title: 'Kuro Code',
    icon: path.join(RESOURCES, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? true : { ...themeColors(), height: 44 },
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
      label: 'Kuro Code',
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
  viewedImages = new ViewedImages(path.join(app.getPath('userData'), 'viewed-images'), { thumb: imageThumb });
  store.onDelete = (id) => {
    try {
      viewedImages.remove(id);
    } catch {
      /* in use; nothing else needs them */
    }
  };
  memory = new ProjectMemory(path.join(app.getPath('userData'), 'memory'));
  extensions = new Extensions({ home: process.env.K3_HOME || path.join(os.homedir(), '.k3labs'), builtinPluginsDir: path.join(RESOURCES, 'plugins'), getSettings: () => store.getSettings() });
  mcp = new McpManager({ onChange: () => send('mcp:changed', mcp.status()) });
  lsp = new LspManager({ getSettings: () => store.getSettings(), extensions, isTrusted: (dir) => permissions.isTrusted(store.getSettings(), dir) });
  telemetry = new Telemetry({ getSettings: () => store.getSettings(), version: app.getVersion(), surface: 'desktop' });
  const media = new Set(['media', 'clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(media.has(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => media.has(permission));
  setupGuard();
  funasr = new FunASR({ dir: process.env.K3_FUNASR_DIR || path.join(app.getPath('userData'), 'funasr') });
  funasr.on('change', (s) => send('voice:engine', s));
  team = new TeamClient({
    store,
    emit: send,
    log: (line) => console.log(line),
    isBusy: (id) => runs.has(id),
    onSessions: (ids) => send('sessions:changed', { fromTeam: true, replaced: ids }),
  });
  registerIpc();
  setupRemote();
  buildMenu();
  createWindow();
  browser = new BrowserController({ getWin: () => win, emit: send });
  updater.init({ app, emit: send, selftest: SELFTEST });
  if (store.getSettings().claudeSync && !SELFTEST) setTimeout(() => importClaude().catch(() => {}), 10000);
  syncMcp(store.getSettings().lastProject).catch(() => {});
  team.connect();
  // The first canary, in the background, so a swapped model shows before the first message.
  if (!SELFTEST) {
    const { provider, model } = store.getSettings();
    guard.startup(providerCfg(provider), model);
  }
  if (!SELFTEST || process.env.K3_SELFTEST_SCHEDULER) startScheduler();
  if (SELFTEST) require('./selftest').run({ win, store, extensions, mcp, app, browser, checkSchedules });
});

// Scheduled tasks run while Kuro Code is open. A schedule whose time passed while it was closed runs
// once when it next opens. Each run is a new session in the schedule's project, with the schedule's
// own permission mode: steps that need approval wait for it like any other session.
const MODES = ['plan', 'ask', 'acceptEdits', 'auto'];
let scheduleTimer = null;
const scheduleRuns = new Map(); // schedule id -> session id while running

function saveSchedules(list) {
  store.setSettings({ schedules: list });
  send('schedules:changed', null);
}

function runSchedule(sched, reason = 'scheduled') {
  const prev = scheduleRuns.get(sched.id);
  if (prev && runs.has(prev)) throw new Error('Its last run is still working.');
  const settings = store.getSettings();
  if (!sched.projectDir || !fs.existsSync(sched.projectDir)) throw new Error(`The folder ${sched.projectDir || '(none)'} no longer exists.`);
  const s = store.newSession({
    projectDir: sched.projectDir,
    title: `${sched.name || 'Scheduled task'} · ${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
    titleSource: 'user',
    provider: sched.provider || settings.provider,
    model: sched.model || settings.model,
    effort: sched.effort || settings.effort,
    permissionMode: MODES.includes(sched.permissionMode) ? sched.permissionMode : 'ask',
    scheduleId: sched.id,
  });
  store.saveSession(s);
  telemetry.sessionStart({ kind: 'scheduled' });
  const head = `[Kuro Code] This is a scheduled task ("${sched.name || 'Scheduled task'}", ${scheduler.describe(sched.cron).toLowerCase()}), started ${reason === 'manual' ? 'by hand from Settings' : 'by its schedule'}. No one may be watching: do the work, then finish with a short report of what you did and found.`;
  startRun(s, [{ type: 'text', text: `${head}\n\n${sched.prompt}` }], { typed: sched.prompt });
  scheduleRuns.set(sched.id, s.id);
  send('sessions:changed', { id: s.id, title: s.title });
  if (Notification.isSupported()) new Notification({ title: 'Kuro Code started a scheduled task', body: sched.name || sched.prompt.slice(0, 80) }).show();
  return s.id;
}

let claudeImporter = null;
function claudeImport() {
  if (!claudeImporter) {
    claudeImporter = new ClaudeImport({
      store,
      isBusy: (id) => runs.has(id),
      onChange: (progress, result) => {
        send('claude:changed', progress);
        if (result && result.added + result.updated) send('sessions:changed', {});
      },
    });
  }
  return claudeImporter;
}
function importClaude() {
  return claudeImport().run(pick(store.getSettings(), ['provider', 'model', 'effort', 'permissionMode']));
}

function checkSchedules() {
  const list = store.getSettings().schedules || [];
  if (!list.length) return;
  const now = new Date();
  const due = scheduler.dueSchedules(list, now);
  const byId = new Map(due.map((d) => [d.schedule.id, d]));
  let changed = false;
  const next = list.map((s) => {
    if (!s.enabled) return s;
    const d = byId.get(s.id);
    if (!d) return s.lastChecked ? s : ((changed = true), { ...s, lastChecked: now.getTime() });
    changed = true;
    try {
      const sid = runSchedule(s);
      return { ...s, lastChecked: now.getTime(), lastRun: now.getTime(), lastSessionId: sid, lastError: null };
    } catch (e) {
      return { ...s, lastChecked: now.getTime(), lastRun: now.getTime(), lastError: e.message };
    }
  });
  if (changed) saveSchedules(next);
}

function startScheduler() {
  clearInterval(scheduleTimer);
  scheduleTimer = setInterval(() => {
    try {
      checkSchedules();
    } catch {
      /* checked again next time */
    }
  }, 30000);
  setTimeout(checkSchedules, 5000);
}

app.on('window-all-closed', () => {
  clearInterval(scheduleTimer);
  if (telemetry) telemetry.flush().catch(() => {});
  if (funasr) funasr.cancel();
  if (guard) guard.flush();
  if (team) team.disconnect();
  if (remote) remote.stop().catch(() => {});
  // Save running sessions as they are, marked interrupted, before stopping them.
  quitting = true;
  for (const r of runs.values()) {
    try {
      r.session.runState = { ...(r.session.runState || {}), running: true, reason: 'quit' };
      r.persist();
    } catch {
      /* best effort */
    }
  }
  for (const r of runs.values()) r.ac.abort();
  for (const id of runtimes.keys()) abortTasks(id);
  killAllBackground();
  if (mcp) mcp.closeAll().catch(() => {});
  if (lsp) lsp.stopAll();
  app.quit();
});
