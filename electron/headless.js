'use strict';
// Kuro Code's agent without the window: shared by the `k3` command line (electron/cli.js), the SDK
// (sdk/index.js) and CI jobs. It uses the same engine, settings, extensions, MCP servers, hooks,
// permission rules and memory as the app, and saves its sessions where the app shows them.
//
// No one is there to approve a step, so anything that would ask is refused unless allowed up front
// (allowedTools, or a permission mode), or a canUseTool callback decides.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Agent } = require('./agent/agent');
const { Store } = require('./store');
const { Extensions } = require('./agent/extensions');
const { McpManager } = require('./agent/mcp');
const { PRESETS, resolveProvider } = require('./agent/providers');
const { ModelGuard, worst } = require('./agent/guard');
const permissions = require('./agent/permissions');
const { HookRunner } = require('./agent/hooks');
const { LspManager } = require('./agent/lsp');
const { ProjectMemory } = require('./agent/memory');
const pricing = require('./agent/pricing');
const { Telemetry } = require('./telemetry');
const VERSION = require('../package.json').version;

const { userDataDir } = require('./app-dirs');
const MODES = ['plan', 'ask', 'acceptEdits', 'auto'];
// API keys from the environment, for machines (CI) where the app's encrypted keys are not available.
const ENV_KEYS = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  groq: ['GROQ_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  xai: ['XAI_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  custom: ['K3_API_KEY'],
};

function defaultUserData() {
  if (process.env.K3_USER_DATA) return process.env.K3_USER_DATA;
  if (process.platform === 'win32') return userDataDir(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'));
  if (process.platform === 'darwin') return userDataDir(path.join(os.homedir(), 'Library', 'Application Support'));
  return userDataDir(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
}

function keyFrom(provider, opts, store) {
  if (opts.apiKey) return opts.apiKey;
  for (const v of ENV_KEYS[provider] || []) if (process.env[v]) return process.env[v];
  try {
    return store.getKey(provider) || '';
  } catch {
    return '';
  }
}

const strip = (s) => String(s || '').trim();
const ruleList = (v) => (Array.isArray(v) ? v : String(v || '').split(/,(?![^(]*\))/)).map(strip).filter(Boolean);

// Everything a headless run needs, built once per call.
function setup(opts = {}) {
  const userData = opts.userDataDir || defaultUserData();
  fs.mkdirSync(userData, { recursive: true });
  const store = new Store(userData, null);
  const base = store.getSettings();
  const cwd = path.resolve(opts.cwd || process.cwd());
  if (!fs.existsSync(cwd)) throw new Error(`The folder ${cwd} does not exist.`);
  const provider = opts.provider || base.provider;
  if (!PRESETS[provider]) throw new Error(`Unknown provider "${provider}". Known: ${Object.keys(PRESETS).join(', ')}`);
  const mode = opts.permissionMode || 'ask';
  if (!MODES.includes(mode)) throw new Error(`permissionMode must be one of ${MODES.join(', ')}`);
  // Rules given for this run come on top of the saved ones (deny still wins over allow).
  const perms = base.permissions || { allow: [], deny: [], ask: [] };
  const settings = {
    ...base,
    ...(opts.settings || {}),
    permissions: {
      allow: [...(perms.allow || []), ...ruleList(opts.allowedTools)],
      deny: [...(perms.deny || []), ...ruleList(opts.disallowedTools)],
      ask: [...(perms.ask || [])],
    },
  };
  if (opts.baseURL) settings.providers = { ...(settings.providers || {}), [provider]: { ...((settings.providers || {})[provider] || {}), baseURL: opts.baseURL } };
  const cfg = resolveProvider(provider, settings, (id) => keyFrom(id, opts, store));
  if (!cfg.noKey && !cfg.apiKey && !cfg.custom) {
    throw new Error(`No API key for ${cfg.name}. Set ${(ENV_KEYS[provider] || ['K3_API_KEY']).join(' or ')}, or pass apiKey.`);
  }
  const extensions = new Extensions({ home: process.env.K3_HOME || path.join(os.homedir(), '.k3labs'), builtinPluginsDir: path.join(__dirname, '..', 'resources', 'plugins'), getSettings: () => settings });
  return { store, settings, cwd, provider, cfg, mode, extensions, userData };
}

function mcpServersFor(settings, extensions, cwd) {
  const servers = { ...(settings.mcpServers || {}) };
  for (const [k, v] of Object.entries(extensions.pluginMcpServers())) if (!servers[k]) servers[k] = v;
  if ((settings.trustedProjectMcp || []).includes(cwd)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8'));
      for (const [k, v] of Object.entries(j.mcpServers || {})) servers[`project-${k}`] = { ...v, cwd: v.cwd || cwd };
    } catch {
      /* no project servers */
    }
  }
  return servers;
}

// Smaller copies of agent events for streaming output: big payloads (images, file text) left out.
function slimEvent(e) {
  const out = {};
  for (const [k, v] of Object.entries(e)) {
    if (k === 'display' || k === 'images') continue;
    out[k] = typeof v === 'string' && v.length > 4000 ? `${v.slice(0, 4000)}…` : v;
  }
  return out;
}

let filter = null; // the model filter, installed on the first run

/**
 * Run the agent once. Options:
 *   prompt (string), cwd, provider, model, effort, permissionMode ('plan'|'ask'|'acceptEdits'|'auto'),
 *   allowedTools / disallowedTools (permission rules, e.g. "Bash(npm test:*)"), maxTurns,
 *   appendSystemPrompt, resume (session id), continue (latest session in cwd), save (default true),
 *   mcp (default true), subagents (false: do not use any), apiKey, baseURL, userDataDir, signal, onEvent(e),
 *   canUseTool({ toolName, input, reason, risk }) -> { decision: 'allow'|'deny', message? }
 * Returns { result, sessionId, stopReason, turns, durationMs, usage, costUsd, filter, isError, error? }.
 * filter is what the model filter saw: { status: 'healthy'|'warning'|'unknown', notes: [text] }.
 */
async function run(opts = {}) {
  const started = Date.now();
  const env = setup(opts);
  // The model filter's checks on each reply, against the baselines the app has learned. No canary:
  // a short command should not spend tokens the user did not ask for.
  if (!filter) filter = new ModelGuard({ file: path.join(env.userData, 'model-filter.json'), readOnly: true, canary: 'off' }).install();
  let seen = { status: 'unknown', notes: [] };
  const { store, settings, cwd, cfg, mode, extensions, userData } = env;
  let session = null;
  if (opts.resume) {
    session = store.loadSession(opts.resume);
    if (!session) throw new Error(`No session "${opts.resume}".`);
  } else if (opts.continue) {
    const latest = store.listSessions().find((s) => s.projectDir && path.resolve(s.projectDir).toLowerCase() === cwd.toLowerCase());
    if (latest) session = store.loadSession(latest.id);
  }
  const model = opts.model || (session && session.model) || settings.model;
  const effort = opts.effort || (session && session.effort) || settings.effort;
  const title = strip(opts.prompt).split('\n')[0].slice(0, 60) || 'Headless run';
  if (!session && opts.save !== false) session = store.newSession({ projectDir: cwd, title, provider: env.provider, model, effort, permissionMode: mode, headless: true });
  const sid = session ? session.id : crypto.randomUUID();

  const mcp = new McpManager();
  if (opts.mcp !== false) {
    try {
      await mcp.sync(mcpServersFor(settings, extensions, cwd));
    } catch {
      /* a failing server is reported in its own status */
    }
  }
  const lsp = new LspManager({ getSettings: () => settings, extensions, isTrusted: (dir) => permissions.isTrusted(settings, dir) });
  const memory = new ProjectMemory(path.join(userData, 'memory'));
  const hookRunner = new HookRunner({ settings, cwd, home: os.homedir(), k3Home: extensions.home, extensions, sessionId: sid, transcriptPath: session ? path.join(store.sessionsDir, `${sid}.json`) : '' });
  const telemetry = new Telemetry({ getSettings: () => settings, version: VERSION, surface: opts.surface || 'cli' });
  telemetry.sessionStart({ kind: opts.resume || opts.continue ? 'resumed' : 'headless' });
  telemetry.prompt(opts.prompt, { sessionId: sid });
  const emit = (e) => {
    if (e.type === 'call_usage') seen = worst(seen, e.guard);
    if (e.type === 'call_usage') e = { ...e, cost: pricing.costOf(e.model || model, e.usage, settings.prices) };
    telemetry.agentEvent(e, { sessionId: sid, model });
    if (opts.onEvent) {
      try {
        opts.onEvent(slimEvent(e));
      } catch {
        /* the caller's problem */
      }
    }
  };
  const agent = new Agent({
    id: 'main',
    cwd,
    cfg,
    model,
    effort,
    permissionMode: mode,
    subagents: opts.subagents === false ? { on: false } : session && session.subagents,
    settings,
    maxTurns: opts.maxTurns || null,
    appendSystemPrompt: opts.appendSystemPrompt || null,
    services: { extensions, mcp, memory, lsp, hookRunner, protectedPaths: [userData], saveProjectRule: () => {}, permissionLog: (entry) => telemetry.decision(entry, { sessionId: sid }) },
    hooks: {
      emit,
      requestApproval: async (req) => {
        if (opts.canUseTool) {
          const r = await opts.canUseTool({ toolName: req.toolName, input: req.input, reason: req.reason, risk: req.risk });
          return r && r.decision === 'allow' ? { decision: 'allow' } : { decision: 'deny', by: 'policy', feedback: (r && r.message) || 'Not allowed by the caller.' };
        }
        return { decision: 'deny', by: 'policy', feedback: `Kuro Code is running without a window, so no one can approve ${req.toolName}. Allow it with allowedTools (for example "${req.suggestion || req.toolName}") or a permission mode.` };
      },
      askUser: async () => 'No one is available to answer (Kuro Code is running without a window). Make the most reasonable choice, say which you chose, and carry on.',
    },
    messages: session ? session.messages : [],
    archive: session ? session.archive : [],
    todos: session ? session.todos : [],
  });
  const ac = new AbortController();
  if (opts.signal) {
    if (opts.signal.aborted) ac.abort();
    else opts.signal.addEventListener('abort', () => ac.abort(), { once: true });
  }
  let res = null;
  let error = null;
  try {
    res = await agent.run([{ type: 'text', text: String(opts.prompt || '') }], { signal: ac.signal });
  } catch (e) {
    error = e;
  } finally {
    if (session) {
      session.messages = agent.messages;
      session.archive = agent.archive;
      session.todos = agent.todos;
      session.contextTokens = agent.lastContextTokens;
      try {
        store.saveSession(session);
      } catch {
        /* reported below if the run also failed */
      }
    }
    mcp.closeAll().catch(() => {});
    lsp.stopAll();
    telemetry.agentEvent({ type: 'run_end', stopReason: res ? res.stopReason : 'error', elapsed: Date.now() - started }, { sessionId: sid, model });
    await telemetry.flush().catch(() => {});
  }
  const usage = (res && res.usage) || agent.totalUsage || {};
  const costUsd = pricing.costOf(model, usage, settings.prices);
  return {
    result: res ? res.text : '',
    sessionId: session ? session.id : null,
    stopReason: res ? res.stopReason : 'error',
    turns: res ? res.turns : 0,
    durationMs: Date.now() - started,
    usage,
    costUsd: costUsd == null ? null : Math.round(costUsd * 1e6) / 1e6,
    filter: seen,
    isError: !!error || ac.signal.aborted,
    ...(error ? { error: error.message } : {}),
  };
}

// Async iterator over the run's events, ending with { type: 'result', ... }.
function query({ prompt, options = {} }) {
  const queue = [];
  let wake = null;
  let done = false;
  const push = (e) => {
    queue.push(e);
    if (wake) wake();
  };
  const p = run({ ...options, prompt, onEvent: (e) => {
    push(e);
    if (options.onEvent) options.onEvent(e);
  } })
    .then((r) => push({ type: 'result', ...r }))
    .catch((e) => push({ type: 'result', isError: true, error: e.message, result: '' }))
    .finally(() => {
      done = true;
      if (wake) wake();
    });
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      for (;;) {
        if (queue.length) return { value: queue.shift(), done: false };
        if (done) {
          await p;
          return { value: undefined, done: true };
        }
        await new Promise((r) => (wake = r));
        wake = null;
      }
    },
    async return() {
      return { value: undefined, done: true };
    },
  };
}

module.exports = { run, query, setup, defaultUserData, ENV_KEYS, MODES, slimEvent };
