'use strict';
// Settings, API keys (encrypted with the OS keychain via Electron safeStorage)
// and saved sessions, all under the app's userData folder.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_SETTINGS = {
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  effort: 'high',
  permissionMode: 'ask',
  // Subagents: whether the agent may use them, and the kinds and skills the user picked (empty = any).
  subagents: { on: true, agents: [], skills: [] },
  providers: {},
  theme: 'slate', // themes.json
  claudeSync: false, // copy new Claude Code sessions at every start
  voice: { sttProvider: 'funasr', sttModel: '', ttsEngine: 'system', ttsProvider: 'openai', ttsModel: '', ttsVoice: '', autoSpeak: true, language: '' },
  shell: 'auto',
  compactAtTokens: 180000,
  contextWindow: 128000,
  ultracodeHours: 8,
  webSearch: true,
  refusalFallback: true,
  claudeCompat: true,
  maxAgentDepth: 1,
  mcpServers: {},
  trustedProjectMcp: [],
  // Permission rules (Claude Code syntax), rules saved per project from "Always allow", projects whose
  // own allow rules and hooks are trusted, lifecycle hooks, and secret env vars commands may still see.
  permissions: { allow: [], deny: [], ask: [] },
  projectRules: {},
  trustedProjects: [],
  hooks: {},
  shellEnvPassthrough: [],
  disabledPlugins: [],
  recentProjects: [],
  lastProject: null,
  onboarded: false,
  // Switch to this model when the main one keeps failing.
  backup: { enabled: false, provider: '', model: '', afterRetries: 3, retryPrimaryMin: 10 },
  remote: { enabled: false, port: 47821 },
  // Model filter (agent/guard): canary 'auto' | 'always' | 'off', and the fallback provider. Its key is
  // stored encrypted as '_fallback'. Empty values fall back to FALLBACK_* environment variables.
  guard: { canary: 'auto', fallbackBaseURL: '', fallbackModel: '', fallbackApi: '' },
  // Shared workspace (team.js): its address, and whether this app's own runs are shown there.
  team: { address: '', shareRuns: false },
  // Scheduled tasks: { id, name, cron, prompt, projectDir, permissionMode, enabled, lastChecked, lastRun, lastSessionId, lastError }
  schedules: [],
  // OpenTelemetry export (off by default): { enabled, endpoint, headers, logPrompts, interval }
  telemetry: { enabled: false, endpoint: 'http://localhost:4318', headers: '', logPrompts: false, interval: 10 },
  // Spending: a daily limit in US dollars (0 = none) and per-model prices for models without a built-in price.
  dailyLimit: 0,
  stopAtLimit: true,
  prices: {},
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

class Store {
  constructor(dir, safeStorage) {
    this.dir = dir;
    this.safe = safeStorage && safeStorage.isEncryptionAvailable() ? safeStorage : null;
    this.sessionsDir = path.join(dir, 'sessions');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.settingsFile = path.join(dir, 'settings.json');
    this.secretsFile = path.join(dir, 'secrets.json');
    this.indexFile = path.join(this.sessionsDir, 'index.json');
    this.settings = this.loadSettings();
  }

  loadSettings() {
    const s = readJson(this.settingsFile, {});
    // Voice typing moved to FunASR in 1.5.0. Older settings switch once; a later choice is kept.
    if (s.voice && !s.voice.funasr) s.voice = { ...s.voice, sttProvider: 'funasr', sttModel: '' };
    return { ...DEFAULT_SETTINGS, ...s, voice: { ...DEFAULT_SETTINGS.voice, ...(s.voice || {}), funasr: true }, backup: { ...DEFAULT_SETTINGS.backup, ...(s.backup || {}) }, remote: { ...DEFAULT_SETTINGS.remote, ...(s.remote || {}) }, guard: { ...DEFAULT_SETTINGS.guard, ...(s.guard || {}) }, team: { ...DEFAULT_SETTINGS.team, ...(s.team || {}) } };
  }

  getSettings() {
    return this.settings;
  }

  setSettings(patch) {
    const next = { ...this.settings, ...patch };
    if (patch.voice) next.voice = { ...this.settings.voice, ...patch.voice };
    if (patch.providers) {
      next.providers = { ...this.settings.providers };
      for (const [k, v] of Object.entries(patch.providers)) next.providers[k] = { ...(this.settings.providers[k] || {}), ...v };
    }
    this.settings = next;
    writeJsonAtomic(this.settingsFile, next);
    return next;
  }

  // ---- API keys ----
  secrets() {
    return readJson(this.secretsFile, {});
  }

  setKey(provider, key) {
    const all = this.secrets();
    if (!key) delete all[provider];
    else if (this.safe) all[provider] = { enc: this.safe.encryptString(key).toString('base64') };
    else all[provider] = { b64: Buffer.from(key, 'utf8').toString('base64') };
    writeJsonAtomic(this.secretsFile, all);
  }

  getKey(provider) {
    const env = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', openrouter: 'OPENROUTER_API_KEY', gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', deepseek: 'DEEPSEEK_API_KEY', mistral: 'MISTRAL_API_KEY', xai: 'XAI_API_KEY', together: 'TOGETHER_API_KEY' }[provider];
    const rec = this.secrets()[provider];
    if (rec) {
      try {
        if (rec.enc && this.safe) return this.safe.decryptString(Buffer.from(rec.enc, 'base64'));
        if (rec.b64) return Buffer.from(rec.b64, 'base64').toString('utf8');
      } catch {
        return '';
      }
    }
    return (env && process.env[env]) || '';
  }

  keyStatus() {
    const all = this.secrets();
    const out = {};
    for (const k of Object.keys(all)) {
      if (k.startsWith('_')) continue; // not a provider: the fallback key, the workspace sign-in
      const key = this.getKey(k);
      out[k] = key ? `${key.slice(0, 6)}…${key.slice(-4)}` : '';
    }
    return out;
  }

  get encrypted() {
    return !!this.safe;
  }

  // ---- spending, per day (local date) ----
  get usageFile() {
    return path.join(this.dir, 'usage.json');
  }

  usageDays() {
    return readJson(this.usageFile, {});
  }

  addUsage({ cost, input, output }) {
    const day = localDay();
    const all = this.usageDays();
    const d = all[day] || { cost: 0, input: 0, output: 0, unpriced: 0 };
    if (cost == null) d.unpriced += 1;
    else d.cost += cost;
    d.input += input || 0;
    d.output += output || 0;
    all[day] = d;
    writeJsonAtomic(this.usageFile, all);
    return d;
  }

  today() {
    return this.usageDays()[localDay()] || { cost: 0, input: 0, output: 0, unpriced: 0 };
  }

  // ---- sessions ----
  index() {
    return readJson(this.indexFile, []);
  }

  listSessions() {
    return this.index().sort((a, b) => b.updatedAt - a.updatedAt);
  }

  newSession(fields) {
    const now = Date.now();
    return { id: crypto.randomUUID(), title: 'New session', createdAt: now, updatedAt: now, messages: [], todos: [], usage: { input: 0, output: 0 }, contextTokens: 0, ...fields };
  }

  loadSession(id) {
    if (!/^[\w-]+$/.test(id || '')) return null;
    return readJson(path.join(this.sessionsDir, `${id}.json`), null);
  }

  saveSession(s, { keepTime = false } = {}) {
    if (!keepTime) s.updatedAt = Date.now();
    writeJsonAtomic(path.join(this.sessionsDir, `${s.id}.json`), s);
    const idx = this.index().filter((x) => x.id !== s.id);
    idx.push({ id: s.id, title: s.title, projectDir: s.projectDir, provider: s.provider, model: s.model, effort: s.effort, createdAt: s.createdAt, updatedAt: s.updatedAt, ...(s.shared ? { shared: s.shared } : {}) });
    writeJsonAtomic(this.indexFile, idx);
  }

  renameSession(id, title, source) {
    const s = this.loadSession(id);
    if (!s) return;
    s.title = title;
    if (source) s.titleSource = source;
    this.saveSession(s);
  }

  deleteSession(id) {
    if (!/^[\w-]+$/.test(id || '')) return;
    try {
      fs.unlinkSync(path.join(this.sessionsDir, `${id}.json`));
    } catch {
      /* already gone */
    }
    if (this.onDelete) this.onDelete(id);
    writeJsonAtomic(this.indexFile, this.index().filter((x) => x.id !== id));
  }
}

module.exports = { Store, DEFAULT_SETTINGS, localDay };
