'use strict';
// The model filter: a thin layer around every AI request that watches for a provider quietly serving
// a cheaper model than the one asked for.
//
//   1. Passive checks on each reply (guard/checks.js). No extra tokens, no added waiting.
//   2. A background canary question with a known answer (guard/canary.js): on startup, every 25
//      minutes of active use, and after 2 suspicious replies in a row. It never holds up a reply.
//   3. Two failed canaries in a row send requests to FALLBACK_BASE_URL (if set) until one passes.
//
// State is kept per provider + address + model. API keys stay in memory and are never written,
// logged or included in status().
const fs = require('fs');
const { EventEmitter } = require('events');
const canary = require('./canary');
const checks = require('./checks');
const { redact } = require('./redact');
const { PRESETS, rawAdapter, setRequestMiddleware } = require('../providers');

const EVERY_MS = 25 * 60 * 1000; // between canaries while in use
const CONFIRM_MS = 30 * 1000; // a failed canary is asked again this soon
const MIN_GAP_MS = 5 * 60 * 1000; // suspicious replies start at most one canary per this long
const CANARY_TIMEOUT_MS = 2 * 60 * 1000;
const CLEAN_TO_CLEAR = 3; // normal replies in a row that clear a warning no canary confirmed
const LOG_KEEP = 200;

const ANSWER_EVENTS = new Set(['text_delta', 'thinking_delta', 'tool_prepare', 'tool_input_delta', 'server_tool']);

function address(url) {
  try {
    const u = new URL(url);
    return { host: u.host, base: `${u.origin}${u.pathname}`.replace(/\/+$/, '') };
  } catch {
    return { host: String(url || '').slice(0, 80), base: String(url || '') };
  }
}

// FALLBACK_* environment variables, or the same values from Settings.
function fallbackFromEnv(env = process.env) {
  return { baseURL: env.FALLBACK_BASE_URL || '', apiKey: env.FALLBACK_API_KEY || '', model: env.FALLBACK_MODEL || '', api: env.FALLBACK_API || '' };
}

// Folds one reply's result into what a whole run saw: its worst status and the notes about it.
const RANK = { unknown: 0, healthy: 1, warning: 2, fallback: 3 };
function worst(seen, guard) {
  if (!guard) return seen;
  const status = guard.via === 'fallback' ? 'fallback' : guard.warnings.length ? 'warning' : guard.status;
  const notes = guard.via === 'fallback' ? [`Answered by the fallback provider (${guard.host}).`] : guard.warnings;
  return { status: RANK[status] > RANK[seen.status] ? status : seen.status, notes: [...new Set([...seen.notes, ...notes])].slice(0, 20) };
}

class ModelGuard extends EventEmitter {
  /**
   * @param {object} o
   *   file        where to keep baselines and results between starts (no keys in it)
   *   readOnly    use that file but never write it (short command-line runs)
   *   canary      'auto' (skip small and local models), 'always' or 'off'; or a function returning one
   *   getFallback () => ({ baseURL, apiKey, model?, api? })
   *   log         (line) => void
   */
  constructor(o = {}) {
    super();
    this.file = o.file || null;
    this.readOnly = !!o.readOnly;
    this.canaryMode = typeof o.canary === 'function' ? o.canary : () => o.canary || 'auto';
    this.getFallback = o.getFallback || (() => fallbackFromEnv());
    this.print = o.log || (() => {});
    this.everyMs = o.everyMs || EVERY_MS;
    this.confirmMs = o.confirmMs || CONFIRM_MS;
    this.minGapMs = o.minGapMs != null ? o.minGapMs : MIN_GAP_MS;
    this.routes = new Map();
    this.live = new Map(); // route key -> { cfg, model } for canaries; memory only, because cfg holds the key
    this.current = null;
    this.entries = []; // newest last
    this.load();
  }

  // ---------------------------------------------------------------- wiring
  install() {
    setRequestMiddleware((req, api) => this.handle(req, api));
    return this;
  }

  uninstall() {
    setRequestMiddleware(null);
    for (const l of this.live.values()) clearTimeout(l.timer);
    this.flush();
  }

  route(cfg, model) {
    const { host, base } = address(cfg.baseURL);
    const key = `${cfg.api}|${base}|${model}`;
    let r = this.routes.get(key);
    if (!r) {
      r = { key, provider: cfg.name || cfg.id || host, host, model, status: 'healthy', since: Date.now(), reason: '', tps: [], lengths: [], suspicious: 0, clean: 0, canaryFails: 0, lastCanary: null, lastRequest: null };
      this.routes.set(key, r);
    }
    const l = this.live.get(key) || {};
    this.live.set(key, Object.assign(l, { cfg, model }));
    return r;
  }

  fallbackTarget(req) {
    const f = this.getFallback() || {};
    if (!f.baseURL) return null;
    const { host, base } = address(f.baseURL);
    if (base === address(req.cfg.baseURL).base) return null;
    const preset = Object.values(PRESETS).find((p) => p.baseURL && address(p.baseURL).host === host) || {};
    const api = f.api || preset.api || (/anthropic/i.test(f.baseURL) ? 'anthropic' : req.cfg.api);
    return {
      model: f.model || req.model,
      host,
      cfg: { id: 'fallback', name: `Fallback (${host})`, api, baseURL: f.baseURL, apiKey: f.apiKey, reasoning: preset.reasoning, headers: preset.headers, streamUsage: true, custom: true, isDefaultBase: base === address(PRESETS.anthropic.baseURL).base, maxTokens: req.cfg.maxTokens },
    };
  }

  // ---------------------------------------------------------------- one request
  async handle(req, api) {
    const direct = (r, a) => rawAdapter(a).streamTurn(r);
    if (req.guard === false) return direct(req, api);
    const route = this.route(req.cfg, req.model);
    this.current = route.key;
    // Only a passing canary ends the fallback, so without canaries it is not used.
    const fb = route.status === 'fallback' && this.canaryApplies(route) ? this.fallbackTarget(req) : null;
    if (route.status === 'fallback' && !fb) this.setStatus(route, 'warning', 'Back on the main provider, because the fallback or the canary check was turned off');
    this.maybeCanary(route);

    // On the fallback the conversation is resent without the first provider's signed reasoning,
    // which another server could not check.
    const sent = fb ? { ...req, cfg: fb.cfg, model: fb.model, messages: req.messages.map((m) => (m.raw ? { ...m, raw: null } : m)) } : req;
    const started = Date.now();
    let first = 0;
    const onEvent = (e) => {
      if (!first && ANSWER_EVENTS.has(e.type)) first = Date.now();
      if (req.onEvent) req.onEvent(e);
    };
    const result = await direct({ ...sent, onEvent }, sent.cfg.api);
    const m = checks.measure({ started, first, ended: Date.now(), result, model: sent.model });
    const warnings = fb ? [] : checks.inspect(route, req, result, m);
    const record = { at: Date.now(), ...m, via: fb ? 'fallback' : 'primary', host: fb ? fb.host : route.host, warnings: warnings.map((w) => w.text) };
    route.lastRequest = record;
    if (!fb) this.judge(route, m, warnings);
    this.changed(route);
    if (fb) result.raw = null;
    return { ...result, guard: { ...record, status: route.status } };
  }

  judge(route, m, warnings) {
    if (warnings.length) {
      route.suspicious++;
      route.clean = 0;
      for (const w of warnings) this.log('warning', w.text, route);
      if (route.status === 'healthy') this.setStatus(route, 'warning', warnings[0].text);
      // Held back until a canary passes, so a swapped model cannot raise its own baseline.
      (route.held || (route.held = [])).push({ tps: m.tps, len: m.complex ? m.outputTokens : 0 });
      if (route.held.length > 20) route.held.shift();
      if (route.suspicious >= 2) {
        const last = route.lastCanary ? route.lastCanary.at : 0;
        if (Date.now() - last >= this.minGapMs) {
          route.suspicious = 0;
          this.startCanary(route, '2 suspicious replies in a row');
        }
      }
      return;
    }
    route.suspicious = 0;
    route.clean++;
    if (m.tps) checks.push(route.tps, m.tps);
    if (m.complex) checks.push(route.lengths, m.outputTokens);
    if (route.status === 'warning' && !route.canaryFails && route.clean >= CLEAN_TO_CLEAR) {
      this.setStatus(route, 'healthy', `${CLEAN_TO_CLEAR} normal replies in a row`);
    }
  }

  // ---------------------------------------------------------------- canary
  canaryApplies(route) {
    const mode = this.canaryMode();
    const l = this.live.get(route.key);
    return !!l && mode !== 'off' && (mode === 'always' || canary.applies(l.cfg, l.model));
  }

  // Due at the first use after a start and after every 25 minutes. It is only looked at when a
  // request is made, so an idle app spends nothing.
  maybeCanary(route) {
    const l = this.live.get(route.key);
    if (l && l.askedAt && Date.now() - l.askedAt < this.everyMs) return;
    this.startCanary(route, l && l.askedAt ? '25 minutes of use' : 'startup');
  }

  // Called once when the app or server opens, so a problem shows before the first message.
  startup(cfg, model) {
    if (!cfg || !model || !cfg.baseURL || (!cfg.apiKey && !cfg.noKey && !cfg.custom)) return;
    const route = this.route(cfg, model);
    this.current = route.key;
    this.maybeCanary(route);
    this.changed(route);
  }

  startCanary(route, why) {
    if (!this.canaryApplies(route)) return null;
    const l = this.live.get(route.key);
    if (l.running) return l.running;
    clearTimeout(l.timer);
    l.askedAt = Date.now();
    l.running = this.askCanary(route, why)
      .catch((e) => this.log('error', `The model check could not run: ${redact(e.message, l.cfg.apiKey)}`, route))
      .finally(() => {
        l.running = null;
        this.changed(route);
      });
    this.changed(route);
    return l.running;
  }

  // Ask now, whatever the timer says ("Check now"). Resolves when it has been judged.
  async checkNow(cfg, model) {
    const route = cfg ? this.route(cfg, model) : this.routes.get(this.current);
    if (!route || !this.live.get(route.key)) throw new Error('Send a message first, so there is a model to check.');
    if (!this.canaryApplies(route)) throw new Error(`${route.model} is a small or local model, so it is not expected to pass the canary question. The checks on each reply still run.`);
    await this.startCanary(route, 'asked for');
    return this.status();
  }

  async askCanary(route, why) {
    const { cfg, model } = this.live.get(route.key);
    const q = canary.make();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), CANARY_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    const started = Date.now();
    let r;
    try {
      r = await rawAdapter(cfg.api).streamTurn({
        cfg,
        model,
        system: q.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: q.prompt }] }],
        tools: [],
        effort: 'medium',
        signal: ac.signal,
        settings: { webSearch: false, refusalFallback: false },
        onEvent: () => {},
      });
    } catch (e) {
      // An outage or a rejected key says nothing about which model answered.
      const text = ac.signal.aborted ? 'it took longer than 2 minutes' : redact(e.message, cfg.apiKey);
      route.lastCanary = { at: Date.now(), result: 'no answer', why, ms: Date.now() - started, note: text };
      this.log('info', `Model check got no answer (${text}). Nothing changed.`, route);
      return;
    } finally {
      clearTimeout(timer);
    }
    this.emit('usage', { model: r.served || model, usage: r.usage });
    const text = checks.textOf(r.content);
    const pass = canary.passes(text, q.expected);
    route.lastCanary = { at: Date.now(), result: pass ? 'pass' : 'fail', why, ms: Date.now() - started, expected: q.expected, got: redact(canary.readAnswer(text), cfg.apiKey).slice(0, 120), served: r.served || null };
    if (pass) this.canaryPassed(route);
    else this.canaryFailed(route);
  }

  canaryPassed(route) {
    route.canaryFails = 0;
    route.suspicious = 0;
    route.clean = 0;
    // The model is right after all: a change in speed or length is its new normal.
    for (const h of route.held || []) {
      if (h.tps) checks.push(route.tps, h.tps);
      if (h.len) checks.push(route.lengths, h.len);
    }
    route.held = [];
    this.log('info', `Model check passed (${route.lastCanary.why}).`, route);
    if (route.status !== 'healthy') this.setStatus(route, 'healthy', 'The model check passed');
  }

  canaryFailed(route) {
    route.canaryFails++;
    const { cfg, model } = this.live.get(route.key);
    const l = this.live.get(route.key);
    const fb = this.fallbackTarget({ cfg, model });
    this.log('warning', `Model check failed ${route.canaryFails === 1 ? 'once' : `${route.canaryFails} times in a row`}: expected ${route.lastCanary.expected}, got ${route.lastCanary.got || 'nothing'}.`, route);
    if (route.canaryFails >= 2 && fb) {
      if (route.status !== 'fallback') this.setStatus(route, 'fallback', `The model check failed twice in a row, so requests go to ${fb.host} until it passes`);
      return;
    }
    this.setStatus(route, 'warning', route.canaryFails >= 2 ? 'The model check failed twice in a row, and no fallback is set' : 'The model check failed once; checking again');
    if (route.canaryFails === 1) {
      l.timer = setTimeout(() => this.startCanary(route, 'confirming a failed check'), this.confirmMs);
      if (l.timer.unref) l.timer.unref();
    }
  }

  // ---------------------------------------------------------------- status and log
  setStatus(route, status, reason) {
    const from = route.status;
    if (from !== status) route.since = Date.now();
    route.status = status;
    route.reason = reason;
    if (from !== status) this.log(status === 'healthy' ? 'info' : 'warning', `Status ${from} -> ${status}. ${reason}.`, route, status);
  }

  log(level, text, route, status) {
    const e = { at: Date.now(), level, text: redact(text), model: route.model, host: route.host, ...(status ? { status } : {}) };
    this.entries.push(e);
    if (this.entries.length > LOG_KEEP) this.entries.shift();
    this.print(`[model filter] ${new Date(e.at).toISOString()} ${route.model} @ ${route.host}: ${e.text}`);
    this.emit('log', e);
  }

  describe(route) {
    if (!route) return null;
    const l = this.live.get(route.key);
    const { key, provider, host, model, status, since, reason, lastRequest, lastCanary, canaryFails } = route;
    return { key, provider, host, model, status, since, reason, lastRequest, lastCanary, canaryFails, baseline: { tps: Math.round(checks.median(route.tps) * 10) / 10, samples: route.tps.length }, checking: !!(l && l.running), canary: l ? this.canaryApplies(route) : null };
  }

  // Everything the screen needs. Contains no keys.
  status(key) {
    const r = this.describe(this.routes.get(key || this.current));
    const f = this.getFallback() || {};
    return {
      ...(r || { status: 'healthy', since: null, reason: 'No requests yet', model: null }),
      checkedAt: r ? Math.max((r.lastRequest && r.lastRequest.at) || 0, (r.lastCanary && r.lastCanary.at) || 0) || null : null,
      fallback: { configured: !!f.baseURL, host: f.baseURL ? address(f.baseURL).host : null },
      log: this.entries.slice(-40).reverse(),
    };
  }

  changed(route) {
    this.save();
    this.emit('change', this.describe(route));
  }

  // ---------------------------------------------------------------- between starts
  load() {
    if (!this.file) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const r of j.routes || []) if (r && r.key) this.routes.set(r.key, { tps: [], lengths: [], suspicious: 0, clean: 0, canaryFails: 0, ...r });
      if (Array.isArray(j.log)) this.entries = j.log.slice(-LOG_KEEP);
    } catch {
      /* first start */
    }
  }

  save() {
    if (!this.file || this.readOnly || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 1000);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  flush() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.file || this.readOnly) return;
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ routes: [...this.routes.values()].slice(-50), log: this.entries.slice(-LOG_KEEP) }));
      fs.renameSync(tmp, this.file);
    } catch {
      /* the filter keeps working from memory */
    }
  }
}

module.exports = { ModelGuard, fallbackFromEnv, worst, RANK };
