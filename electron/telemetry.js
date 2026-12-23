'use strict';
// OpenTelemetry export, off unless turned on. Sends metrics and events over OTLP/HTTP (JSON) to a
// collector the user names: sessions, tokens, cost, tool calls, API calls and errors, permission
// decisions. Prompt text is never sent unless logPrompts is on; tool inputs and file contents never are.
//
// Settings: telemetry = { enabled, endpoint ('http://localhost:4318'), headers ('k=v,k2=v2'),
// logPrompts, interval (seconds) }. The standard OTEL_EXPORTER_OTLP_ENDPOINT / _HEADERS and
// K3_ENABLE_TELEMETRY=1 environment variables also work, for the `k3` command in CI.
const os = require('os');
const crypto = require('crypto');

const SERVICE = 'k3-labs';
const nano = (ms = Date.now()) => `${BigInt(Math.round(ms)) * 1000000n}`;

function attr(key, v) {
  if (v == null) return null;
  if (typeof v === 'boolean') return { key, value: { boolValue: v } };
  if (typeof v === 'number') return Number.isInteger(v) ? { key, value: { intValue: String(v) } } : { key, value: { doubleValue: v } };
  return { key, value: { stringValue: String(v) } };
}
const attrs = (o) => Object.entries(o).map(([k, v]) => attr(k, v)).filter(Boolean);

function parseHeaders(h) {
  if (!h) return {};
  if (typeof h === 'object') return { ...h };
  const out = {};
  for (const part of String(h).split(',')) {
    const i = part.indexOf('=');
    if (i > 0) out[decodeURIComponent(part.slice(0, i).trim())] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function config(settings = {}, env = process.env) {
  const t = settings.telemetry || {};
  // Turned on in Settings: its endpoint. Turned on by K3_ENABLE_TELEMETRY (CI): the OTEL_ variables first.
  const bySettings = t.enabled === true;
  const enabled = bySettings || /^(1|true)$/i.test(env.K3_ENABLE_TELEMETRY || '');
  const ep = bySettings ? t.endpoint || env.OTEL_EXPORTER_OTLP_ENDPOINT : env.OTEL_EXPORTER_OTLP_ENDPOINT || t.endpoint;
  const endpoint = String(ep || 'http://localhost:4318').replace(/\/+$/, '');
  return {
    enabled,
    endpoint,
    headers: { ...parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS), ...parseHeaders(t.headers) },
    logPrompts: t.logPrompts === true || /^(1|true)$/i.test(env.OTEL_LOG_USER_PROMPTS || ''),
    interval: Math.max(1, Number(t.interval) || 10) * 1000,
  };
}

class Telemetry {
  constructor({ getSettings, version = '0.0.0', surface = 'desktop', fetchImpl } = {}) {
    this.getSettings = getSettings || (() => ({}));
    this.version = version;
    this.surface = surface;
    this.fetch = fetchImpl || globalThis.fetch;
    this.installId = crypto.randomUUID();
    this.logs = [];
    this.sums = new Map(); // metric name + attributes -> { name, unit, desc, attrs, value, start }
    this.toolStarts = new Map();
    this.timer = null;
    this.last = { at: null, ok: null, error: null, sent: 0 };
  }

  get cfg() {
    return config(this.getSettings());
  }

  get enabled() {
    return this.cfg.enabled;
  }

  resource() {
    return {
      attributes: attrs({
        'service.name': SERVICE,
        'service.version': this.version,
        'k3.surface': this.surface,
        'os.type': process.platform,
        'host.arch': os.arch(),
        'k3.install.id': this.installId,
      }),
    };
  }

  add(name, value, a = {}, unit = '1', desc = '') {
    if (!this.enabled || !(value > 0)) return;
    const key = `${name}|${JSON.stringify(a)}`;
    const cur = this.sums.get(key) || { name, unit, desc, attrs: a, value: 0, start: Date.now() };
    cur.value += value;
    this.sums.set(key, cur);
    this.schedule();
  }

  event(name, a = {}, severity = 'INFO') {
    if (!this.enabled) return;
    this.logs.push({ name, a: { 'event.name': name, 'event.timestamp': new Date().toISOString(), ...a }, at: Date.now(), severity });
    if (this.logs.length > 2000) this.logs.splice(0, this.logs.length - 2000);
    this.schedule();
  }

  // ---- what Kuro Code records ----
  sessionStart(ctx) {
    this.add('k3.session.count', 1, { 'session.kind': ctx.kind || 'interactive' }, '1', 'Sessions started');
  }

  prompt(text, ctx) {
    const a = { 'session.id': ctx.sessionId, prompt_length: String(text || '').length };
    if (this.cfg.logPrompts) a.prompt = String(text || '').slice(0, 8000);
    this.event('k3.user_prompt', a);
  }

  // Agent events (the same ones the window gets).
  agentEvent(e, ctx) {
    if (!this.enabled || !e) return;
    const base = { 'session.id': ctx.sessionId, 'agent.id': e.agentId || 'main' };
    if (e.type === 'tool_start') this.toolStarts.set(e.id, Date.now());
    else if (e.type === 'tool_end') {
      const t0 = this.toolStarts.get(e.id);
      this.toolStarts.delete(e.id);
      const success = !e.isError && !e.denied && !e.cancelled;
      this.add('k3.tool.calls', 1, { tool_name: e.name, success }, '1', 'Tool calls');
      this.event('k3.tool_result', { ...base, tool_name: e.name, success, denied: !!e.denied, duration_ms: t0 ? Date.now() - t0 : undefined }, success ? 'INFO' : 'WARN');
    } else if (e.type === 'call_usage') {
      const u = e.usage || {};
      const model = e.model || ctx.model;
      for (const [type, n] of [['input', u.input], ['output', u.output], ['cacheRead', u.cacheRead], ['cacheCreation', u.cacheWrite]]) this.add('k3.token.usage', n || 0, { type, model, provider: e.provider }, 'tokens', 'Tokens used');
      if (e.cost > 0) this.add('k3.cost.usage', e.cost, { model, provider: e.provider }, 'USD', 'Estimated cost');
      this.event('k3.api_request', { ...base, model, provider: e.provider, input_tokens: u.input || 0, output_tokens: u.output || 0, cache_read_tokens: u.cacheRead || 0, cost_usd: e.cost || 0 });
    } else if (e.type === 'retry' && (e.state === 'waiting' || e.state === 'retrying' || e.state === 'failed')) {
      this.add('k3.api.errors', 1, { model: ctx.model, final: e.state === 'failed' }, '1', 'Failed API calls');
      this.event('k3.api_error', { ...base, model: ctx.model, error: String(e.error || '').slice(0, 500), attempt: e.attempt, final: e.state === 'failed' }, e.state === 'failed' ? 'ERROR' : 'WARN');
    } else if (e.type === 'run_end') {
      this.event('k3.run_end', { ...base, stop_reason: e.stopReason, duration_ms: e.elapsed });
    }
  }

  decision(entry, ctx) {
    this.add('k3.permission.decisions', 1, { decision: entry.decision, source: entry.source || 'user', tool_name: entry.tool }, '1', 'Permission decisions');
    this.event('k3.tool_decision', { 'session.id': ctx.sessionId, tool_name: entry.tool, decision: entry.decision, source: entry.source || 'user', risk: entry.risk && entry.risk.level });
  }

  // ---- export ----
  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch(() => {});
    }, this.cfg.interval);
    if (this.timer.unref) this.timer.unref();
  }

  payloads() {
    const scope = { name: SERVICE, version: this.version };
    const now = nano();
    const logs = this.logs.length
      ? {
          resourceLogs: [
            {
              resource: this.resource(),
              scopeLogs: [{ scope, logRecords: this.logs.map((l) => ({ timeUnixNano: nano(l.at), observedTimeUnixNano: now, severityText: l.severity, severityNumber: { INFO: 9, WARN: 13, ERROR: 17 }[l.severity] || 9, body: { stringValue: l.name }, attributes: attrs(l.a) })) }],
            },
          ],
        }
      : null;
    const byName = new Map();
    for (const s of this.sums.values()) {
      if (!byName.has(s.name)) byName.set(s.name, { name: s.name, unit: s.unit, description: s.desc, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [] } });
      byName.get(s.name).sum.dataPoints.push({ attributes: attrs(s.attrs), startTimeUnixNano: nano(s.start), timeUnixNano: now, asDouble: s.value });
    }
    const metrics = byName.size ? { resourceMetrics: [{ resource: this.resource(), scopeMetrics: [{ scope, metrics: [...byName.values()] }] }] } : null;
    return { logs, metrics };
  }

  async post(path, body) {
    const c = this.cfg;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 10000);
    try {
      const r = await this.fetch(`${c.endpoint}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...c.headers }, body: JSON.stringify(body), signal: ac.signal });
      if (!r.ok) throw new Error(`${path} answered ${r.status}`);
    } finally {
      clearTimeout(t);
    }
  }

  async flush() {
    if (!this.enabled) {
      this.logs = [];
      return this.last;
    }
    const { logs, metrics } = this.payloads();
    if (!logs && !metrics) return this.last;
    const sentLogs = this.logs.length;
    this.logs = [];
    try {
      if (logs) await this.post('/v1/logs', logs);
      // Sums are cumulative, so they are sent again each time and never cleared.
      if (metrics) await this.post('/v1/metrics', metrics);
      this.last = { at: Date.now(), ok: true, error: null, sent: this.last.sent + sentLogs };
    } catch (e) {
      this.last = { at: Date.now(), ok: false, error: e.name === 'AbortError' ? 'The collector did not answer in 10 seconds.' : e.message, sent: this.last.sent };
    }
    return this.last;
  }

  // One test event, sent right away: for the "Send a test" button.
  async test() {
    const c = this.cfg;
    const body = { resourceLogs: [{ resource: this.resource(), scopeLogs: [{ scope: { name: SERVICE, version: this.version }, logRecords: [{ timeUnixNano: nano(), severityText: 'INFO', severityNumber: 9, body: { stringValue: 'k3.test' }, attributes: attrs({ 'event.name': 'k3.test' }) }] }] }] };
    const t0 = Date.now();
    await this.post('/v1/logs', body);
    return { ok: true, ms: Date.now() - t0, endpoint: c.endpoint };
  }

  status() {
    const c = this.cfg;
    return { enabled: c.enabled, endpoint: c.endpoint, logPrompts: c.logPrompts, pending: this.logs.length, metrics: this.sums.size, last: this.last };
  }
}

module.exports = { Telemetry, config, parseHeaders };
