'use strict';
// The K3 Labs agent loop: stream a model turn, run the tools it calls,
// feed results back, repeat. Also handles permissions, subagents, skills,
// automatic context compaction and the autonomous Ultracode mode.
const path = require('path');
const { getAdapter, contextWindowFor } = require('./providers');
const { getEffort } = require('./effort');
const { buildSystemPrompt, loadProjectInstructions, COMPACT_SYSTEM, compactPrompt } = require('./prompts');
const fsTools = require('./tools/fs');
const shellTools = require('./tools/shell');
const webTools = require('./tools/web');
const { Browser } = require('./tools/browser');
const { MemoryTool } = require('./memory');
const { validateInput, isInside, resolvePath, truncateMiddle } = require('./tools/util');

const SAFE_COMMAND = /^\s*(ls|dir|pwd|echo|cat|type|head|tail|wc|which|where|whoami|date|git (status|diff|log|show|branch|remote -v|rev-parse)|node (-v|--version)|npm (-v|--version|ls)|python3? --version|tree)\b[^;&|><`$]*$/i;

let agentSeq = 0;
// Request-size limits learned from "413 payload too large" answers, per provider, for this app run.
const learnedLimits = new Map();
const DEFAULT_REQUEST_BYTES = 8 * 1024 * 1024;

class Agent {
  constructor(o) {
    this.id = o.id || 'main';
    this.label = o.label || 'K3 Labs';
    this.depth = o.depth || 0;
    this.cwd = o.cwd;
    this.cfg = o.cfg; // resolved provider config
    this.model = o.model;
    this.effort = o.effort || 'high';
    this.permissionMode = o.permissionMode || 'ask';
    this.settings = o.settings || {};
    this.services = o.services || {};
    this.hooks = o.hooks;
    this.session = o.session || { allowed: new Set() };
    this.agentDef = o.agentDef || null;
    this.messages = o.messages || [];
    this.todos = o.todos || [];
    // Messages replaced by compaction, kept only so the chat can still show the earlier work.
    this.archive = o.archive || [];
    this.readFiles = new Map();
    this.pendingInjections = [];
    this.totalUsage = { input: 0, output: 0 };
    this.lastContextTokens = o.lastContextTokens || 0;
    this.maxRetries = o.maxRetries != null ? o.maxRetries : null;
    this.completed = null;
    this.running = false;
  }

  get isSubagent() {
    return this.depth > 0;
  }
  get profile() {
    return getEffort(this.effort);
  }
  get autonomous() {
    return !!this.profile.autonomous && !this.isSubagent;
  }

  emit(evt) {
    if (this.hooks && this.hooks.emit) this.hooks.emit({ agentId: this.id, ...evt });
  }

  inject(text, id) {
    this.pendingInjections.push({ id: id || `q${++agentSeq}`, text });
  }

  // Take a queued message back before the agent reads it.
  removeInjection(id) {
    const n = this.pendingInjections.length;
    this.pendingInjections = this.pendingInjections.filter((q) => q.id !== id);
    return this.pendingInjections.length < n;
  }

  // "Send now": if the model is thinking or writing, stop that call and start the turn again with
  // the queued messages. If a tool is running, they go in as soon as it finishes.
  sendNow(id) {
    if (!this.pendingInjections.some((q) => q.id === id)) return 'gone';
    if (this.turnAbort) {
      this.interrupting = true;
      this.turnAbort.abort();
      return 'now';
    }
    return 'after_tool';
  }

  takeInjections() {
    if (this.pendingInjections.length) this.emit({ type: 'injected', ids: this.pendingInjections.map((q) => q.id) });
    const out = this.pendingInjections.map((q) => ({ type: 'text', text: `<user-message>The user sent this while you were working:\n${q.text}\n</user-message>` }));
    this.pendingInjections = [];
    return out;
  }

  // ---------------------------------------------------------------- tools
  buildTools() {
    const ext = this.services.extensions;
    const skills = ext ? ext.skills(this.cwd) : [];
    const tools = [fsTools.Read, fsTools.Write, fsTools.Edit, fsTools.LS, fsTools.Glob, fsTools.Grep, shellTools.Bash, shellTools.BashOutput, shellTools.KillShell, webTools.WebFetch, TodoWrite];
    if (this.depth < (this.settings.maxAgentDepth || 1)) tools.push(makeTaskTool(ext ? ext.agents(this.cwd) : []));
    if (this.services.browser && this.settings.browserTool !== false) tools.push(Browser);
    if (this.services.memory && !this.isSubagent) tools.push(MemoryTool);
    if (skills.length) tools.push(SkillTool);
    if (!this.isSubagent && !this.autonomous) tools.push(AskUser);
    if (this.autonomous) tools.push(TaskComplete);
    if (this.services.mcp) tools.push(...this.services.mcp.tools());
    let list = tools;
    const allow = this.agentDef && this.agentDef.tools;
    if (allow) list = list.filter((t) => allow.includes(t.name) || (t.mcp && allow.some((a) => t.name.startsWith(a))) || t === TodoWrite);
    this.skills = skills;
    this.toolset = list;
    this.toolDefs = list.map((t) => ({ name: t.name, description: typeof t.description === 'function' ? t.description() : t.description, input_schema: t.input_schema }));
    return list;
  }

  findTool(name) {
    return (this.toolset || []).find((t) => t.name === name);
  }

  systemPrompt() {
    const ext = this.services.extensions;
    return buildSystemPrompt({
      cwd: this.cwd,
      model: this.model,
      providerName: this.cfg.name,
      shellLabel: shellTools.detectShell(this.settings.shell || 'auto').label,
      effortGuidance: this.profile.guidance,
      permissionMode: this.permissionMode,
      isSubagent: this.isSubagent,
      agentDef: this.agentDef,
      skills: this.skills,
      instructions: this.isSubagent ? [] : loadProjectInstructions(this.cwd, ext && ext.home),
      memory: this.services.memory && !this.isSubagent ? this.services.memory.text(this.cwd) : null,
    });
  }

  needsApproval(tool, input) {
    if (tool.readOnly || tool.meta) return false;
    if (tool.approvalFree && tool.approvalFree(input || {})) return false;
    if (this.permissionMode === 'auto') return false;
    if (this.session.allowed.has(tool.name)) return false;
    if (tool.name === 'Bash' && SAFE_COMMAND.test(input.command || '')) return false;
    if (this.permissionMode === 'acceptEdits' && tool.kind === 'edit') {
      try {
        return !isInside(resolvePath(this.cwd, input.file_path), this.cwd);
      } catch {
        return true;
      }
    }
    return true;
  }

  async executeOne(tu, { truncated, signal }) {
    const tool = this.findTool(tu.name);
    const ctx = this.toolContext(signal, tu.id);
    let summary = '';
    try {
      summary = tool && tool.summarize ? String(tool.summarize(tu.input || {}, ctx) || '') : '';
    } catch {
      summary = '';
    }
    this.emit({ type: 'tool_start', id: tu.id, name: tu.name, input: clip(tu.input), summary });
    const done = (r) => {
      const output = typeof r.content === 'string' ? r.content : (r.content || []).map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
      this.emit({ type: 'tool_end', id: tu.id, name: tu.name, isError: !!r.isError, output: truncateMiddle(output, 6000), display: r.display || null, denied: !!r.denied });
      return { type: 'tool_result', toolUseId: tu.id, content: r.content == null || r.content === '' ? '(no output)' : r.content, isError: !!r.isError };
    };
    if (truncated) return done({ isError: true, content: 'Your response hit the output token limit, so this tool call was cut off and NOT executed. Retry it in smaller pieces (for example, write a large file in several Edit steps).' });
    if (!tool) return done({ isError: true, content: `Unknown tool "${tu.name}". Available: ${(this.toolset || []).map((t) => t.name).join(', ')}` });
    const invalid = validateInput(tool.input_schema, tu.input);
    if (invalid) return done({ isError: true, content: `Invalid input for ${tu.name}: ${invalid}` });
    if (this.permissionMode === 'plan' && !tool.readOnly && !tool.meta && !(tool.kind === 'browser' && tool.approvalFree(tu.input || {}))) {
      return done({ isError: true, denied: true, content: 'Plan mode is on: you may only read and research. Present your plan to the user instead of making changes.' });
    }
    if (this.needsApproval(tool, tu.input)) {
      let preview = null;
      try {
        preview = tool.preview ? tool.preview(tu.input, ctx) : null;
      } catch {
        preview = null;
      }
      const decision = await this.hooks.requestApproval({ agentId: this.id, agentLabel: this.label, toolUseId: tu.id, toolName: tu.name, input: clip(tu.input), summary, preview, kind: tool.kind || (tool.mcp ? 'mcp' : 'other') });
      if (!decision || decision.decision === 'deny') {
        const fb = decision && decision.feedback ? ` The user said: ${decision.feedback}` : '';
        return done({ isError: true, denied: true, content: `The user denied this ${tu.name} call.${fb} Do not retry it unchanged; adjust your approach or ask the user.` });
      }
      if (decision.decision === 'always') this.session.allowed.add(tool.name);
    }
    if (tool.kind === 'edit' && this.services.checkpoint && tu.input && tu.input.file_path) {
      try {
        this.services.checkpoint(resolvePath(this.cwd, tu.input.file_path));
      } catch {
        /* a failed snapshot never blocks the edit */
      }
    }
    try {
      const r = await tool.run(tu.input, ctx);
      return done(r || { content: '(no output)' });
    } catch (e) {
      return done({ isError: true, content: `${tu.name} failed: ${e.message}` });
    }
  }

  toolContext(signal, toolUseId) {
    return {
      cwd: this.cwd,
      signal,
      toolUseId,
      agent: this,
      settings: this.settings,
      services: this.services,
      readFiles: this.readFiles,
      onProgress: (chunk) => this.emit({ type: 'tool_progress', id: toolUseId, chunk }),
    };
  }

  async executeTools(toolUses, opts) {
    const results = new Array(toolUses.length);
    let i = 0;
    while (i < toolUses.length) {
      const t = this.findTool(toolUses[i].name);
      if (t && t.concurrent && !opts.truncated) {
        const batch = [];
        while (i < toolUses.length) {
          const tt = this.findTool(toolUses[i].name);
          if (!tt || !tt.concurrent) break;
          batch.push(i++);
        }
        await Promise.all(batch.map((k) => this.executeOne(toolUses[k], opts).then((r) => (results[k] = r))));
      } else {
        results[i] = await this.executeOne(toolUses[i], opts);
        i++;
      }
    }
    return results;
  }

  // ---------------------------------------------------------------- model
  // How many times a temporary provider failure is retried before it reaches the user. Ultracode runs
  // unattended for hours, so it rides out long outages; its subagents inherit the same patience.
  get retryLimit() {
    if (this.maxRetries != null) return this.maxRetries;
    return this.autonomous ? 100 : 10;
  }

  // Backup model: after a few failed retries on the main model, switch to the backup the user
  // picked in Settings, and try the main model again after a while.
  backupTarget() {
    const b = this.settings.backup;
    if (!b || !b.enabled || !b.model || !this.services.backupTarget) return null;
    try {
      return this.services.backupTarget();
    } catch {
      return null;
    }
  }

  switchToBackup(reason) {
    const bk = this.backupTarget();
    if (!bk || this.onBackup || (bk.cfg.id === this.cfg.id && bk.model === this.model)) return false;
    this.primary = { cfg: this.cfg, model: this.model };
    this.onBackup = true;
    this.backupSince = Date.now();
    this.cfg = bk.cfg;
    this.model = bk.model;
    this.emit({ type: 'model_changed', provider: bk.cfg.id, model: bk.model, fallback: true, from: this.primary.model, reason });
    return true;
  }

  maybeReturnToPrimary() {
    if (!this.onBackup || !this.primary) return;
    const wait = ((this.settings.backup && this.settings.backup.retryPrimaryMin) || 10) * 60000;
    if (Date.now() - this.backupSince < wait) return;
    this.cfg = this.primary.cfg;
    this.model = this.primary.model;
    this.onBackup = false;
    this.emit({ type: 'model_changed', provider: this.cfg.id, model: this.model, restored: true });
  }

  async callModel(signal, { messages, system, tools, effort, quiet } = {}) {
    if (!messages) this.maybeReturnToPrimary();
    // Temporary provider failures (dropped streams, overloads, 5xx) are retried with a growing pause.
    // The UI shows one live status line for the whole streak: it counts down, ticks the retry number,
    // disappears when a retry works, and stays as an error only if every retry fails.
    const maxRetries = this.retryLimit;
    const baseDelay = this.settings.retryBaseMs != null ? this.settings.retryBaseMs : 2000;
    const retryId = `retry-${this.id}-${++agentSeq}`;
    let retried = 0;
    let shrinks = 0;
    for (let attempt = 1; ; attempt++) {
      const adapter = getAdapter(this.cfg.api);
      if (!messages) this.fitRequest(this.requestLimit());
      // Each attempt gets its own abort switch so "Send now" can stop just this model call.
      const tc = new AbortController();
      const onAbort = () => tc.abort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      if (!messages) this.turnAbort = tc;
      try {
        const r = await adapter.streamTurn({
          cfg: this.cfg,
          model: this.model,
          system: system || this.systemPrompt(),
          messages: messages || this.messages,
          tools: tools === undefined ? this.toolDefs : tools,
          effort: effort || this.effort,
          signal: tc.signal,
          settings: this.settings,
          onEvent: quiet ? () => {} : (e) => this.emit(e),
        });
        if (retried) this.emit({ type: 'retry', id: retryId, state: 'ok', attempt: retried, max: maxRetries });
        this.emit({ type: 'call_usage', provider: this.cfg.id, model: this.model, usage: r.usage });
        return r;
      } catch (err) {
        if (signal && signal.aborted) {
          if (retried) this.emit({ type: 'retry', id: retryId, state: 'ok', attempt: retried, max: maxRetries });
          throw abortError();
        }
        if (!messages && this.interrupting && tc.signal.aborted) {
          this.interrupting = false;
          if (retried) this.emit({ type: 'retry', id: retryId, state: 'ok', attempt: retried, max: maxRetries });
          const e = new Error('Interrupted for a new message');
          e.name = 'Interrupt';
          throw e;
        }
        // The provider refused the body as too big: learn a smaller limit, trim old tool output
        // and images (or compact), then send again. Not counted as a retry.
        if (!messages && isTooLarge(err) && shrinks < 4) {
          shrinks++;
          const before = this.requestBytes();
          const limit = Math.max(64 * 1024, Math.floor(Math.min(before, this.requestLimit()) * 0.6));
          this.payloadLimit = limit;
          learnedLimits.set(this.limitKey(), limit);
          this.fitRequest(limit);
          if (this.requestBytes() > limit && this.messages.length >= 2) {
            this.emit({ type: 'notice', level: 'info', text: `The provider rejected the request as too large (${mb(before)}). Compacting the conversation to make it fit...` });
            if (!quiet) this.emit({ type: 'turn_reset' });
            await this.compact(signal, { continuing: true });
          } else {
            this.emit({ type: 'notice', level: 'info', text: `The provider rejected the request as too large (${mb(before)}). Trimmed old tool output and images to ${mb(this.requestBytes())} and sent it again.` });
            if (!quiet) this.emit({ type: 'turn_reset' });
          }
          attempt--;
          continue;
        }
        if (isTooLarge(err) && !messages) {
          err.message = `${err.message}\n\nThe request was still too large for this provider after trimming the history. The latest message or attachment is probably too big on its own: try a shorter message, a smaller file, or a new session.`;
        }
        if (!isTransient(err) || attempt > maxRetries) {
          if (retried) {
            this.emit({ type: 'retry', id: retryId, state: 'failed', error: err.message, attempt: retried, max: maxRetries });
            err.retryReported = true;
          }
          throw err;
        }
        const after = Math.max(1, (this.settings.backup && this.settings.backup.afterRetries) || 3);
        if (attempt > after && this.switchToBackup(err.message)) {
          if (retried) this.emit({ type: 'retry', id: retryId, state: 'ok', attempt: retried, max: maxRetries });
          if (!quiet) this.emit({ type: 'turn_reset' });
          retried = 0;
          attempt = 0;
          continue;
        }
        const delay = Math.min(this.settings.retryMaxMs || 30000, baseDelay * 2 ** (attempt - 1));
        retried = attempt;
        this.emit({ type: 'retry', id: retryId, state: 'waiting', error: err.message, attempt, max: maxRetries, delay, until: Date.now() + delay });
        if (!quiet) this.emit({ type: 'turn_reset' });
        await sleep(delay, signal);
        this.emit({ type: 'retry', id: retryId, state: 'retrying', error: err.message, attempt, max: maxRetries });
      } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (this.turnAbort === tc) this.turnAbort = null;
      }
    }
  }

  limitKey() {
    return this.cfg.id || this.cfg.baseURL || this.cfg.name || 'default';
  }

  requestLimit() {
    const set = this.settings.maxRequestMB ? this.settings.maxRequestMB * 1024 * 1024 : DEFAULT_REQUEST_BYTES;
    return Math.min(set, this.payloadLimit || Infinity, learnedLimits.get(this.limitKey()) || Infinity);
  }

  // Approximate size of the HTTP body for the next model call.
  requestBytes() {
    let n = (this.systemPrompt() || '').length + JSON.stringify(this.toolDefs || []).length + 512;
    for (const m of this.messages) n += JSON.stringify(m.raw || m.content || '').length + 32;
    return n;
  }

  // Keep the request under `limit` bytes. Oldest first: drop images and documents, then shorten
  // tool output, then shorten large tool inputs (written files). The newest messages stay whole
  // as long as possible. Returns true if anything changed.
  fitRequest(limit) {
    if (this.requestBytes() <= limit) return false;
    const msgs = this.messages;
    const passes = [
      { tail: 6, fn: stripMedia },
      { tail: 6, fn: (m) => shortenResults(m, 2000) },
      { tail: 6, fn: (m) => shortenInputs(m, 1000) },
      { tail: 1, fn: stripMedia },
      { tail: 1, fn: (m) => shortenResults(m, 1500) },
      { tail: 1, fn: (m) => shortenInputs(m, 800) },
      { tail: 1, fn: (m) => shortenResults(m, 300) },
    ];
    let changed = false;
    for (const p of passes) {
      const end = Math.max(0, msgs.length - p.tail);
      for (let i = 0; i < end; i++) {
        if (p.fn(msgs[i])) changed = true;
        if (this.requestBytes() <= limit) return true;
      }
    }
    return changed;
  }

  contextWindow() {
    return contextWindowFor(this.model, this.settings.contextWindow);
  }

  async maybeCompact(signal) {
    const window = this.contextWindow();
    const threshold = Math.min(window * 0.8, this.settings.compactAtTokens || 180000);
    if (this.lastContextTokens < threshold || this.messages.length < 4) return;
    this.emit({ type: 'notice', level: 'info', text: `Context is at ${Math.round(this.lastContextTokens / 1000)}k tokens - compacting the conversation...` });
    await this.compact(signal, { continuing: true });
  }

  async compact(signal, { continuing } = {}) {
    if (this.messages.length < 2) return null;
    this.emit({ type: 'compact_start' });
    const maxChars = Math.min(Math.min(this.contextWindow() * 0.5, 400000) * 3, Math.floor(this.requestLimit() * 0.7));
    let transcript = renderTranscript(this.messages);
    if (transcript.length > maxChars) {
      const head = Math.floor(maxChars * 0.25);
      transcript = transcript.slice(0, head) + '\n\n[... middle of the session omitted ...]\n\n' + transcript.slice(-(maxChars - head));
    }
    const result = await this.callModel(signal, {
      system: COMPACT_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: compactPrompt(transcript) }] }],
      tools: [],
      effort: 'medium',
      quiet: true,
    });
    const summary = result.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!summary) throw new Error('Compaction produced an empty summary');
    const todoState = this.todos.length ? `\n\nCurrent todo list:\n${this.todos.map((t) => `- [${t.status}] ${t.content}`).join('\n')}` : '';
    const tail = continuing ? '\n\nContinue the work from where it left off. Do not ask the user to repeat anything.' : '';
    this.archive.push(...this.messages.map(archiveCopy));
    this.messages = [{ role: 'user', content: [{ type: 'text', text: `This session continues from an earlier conversation that was compacted to save context. Summary of the earlier conversation:\n\n${summary}${todoState}${tail}` }] }];
    this.readFiles.clear();
    this.lastContextTokens = Math.round(summary.length / 4);
    this.addUsage(result.usage);
    this.emit({ type: 'compact_end', summary });
    return summary;
  }

  addUsage(u) {
    if (!u) return;
    this.totalUsage.input += u.input || 0;
    this.totalUsage.output += u.output || 0;
  }

  // ---------------------------------------------------------------- loop
  async run(userBlocks, { signal, turnId } = {}) {
    this.running = true;
    this.completed = null;
    this.signal = signal;
    this.buildTools();
    if (userBlocks && userBlocks.length) this.messages.push(turnId ? { role: 'user', content: userBlocks, turnId } : { role: 'user', content: userBlocks });
    const profile = this.profile;
    const maxTurns = this.isSubagent ? Math.min(profile.maxTurns, 150) : profile.maxTurns;
    const started = Date.now();
    const limitMs = this.autonomous ? (this.settings.ultracodeHours || 8) * 3600 * 1000 : Infinity;
    let turns = 0;
    let nudges = 0;
    let finalText = '';
    let stopReason = 'end';
    try {
      for (;;) {
        if (signal && signal.aborted) {
          stopReason = 'aborted';
          break;
        }
        if (turns >= maxTurns) {
          this.emit({ type: 'notice', level: 'warn', text: `Stopped after ${turns} turns (the ${profile.label} effort limit). Send a message to continue.` });
          stopReason = 'max_turns';
          break;
        }
        if (Date.now() - started > limitMs) {
          this.emit({ type: 'notice', level: 'warn', text: `Ultracode time limit of ${this.settings.ultracodeHours || 8}h reached.` });
          stopReason = 'time_limit';
          break;
        }
        await this.maybeCompact(signal);
        turns++;
        this.emit({ type: 'assistant_start', turn: turns, elapsed: Date.now() - started });
        let result;
        try {
          result = await this.callModel(signal);
        } catch (err) {
          if (err.name !== 'Interrupt') throw err;
          // The user pressed "Send now": drop the half-finished reply and hand over their message.
          this.emit({ type: 'turn_reset' });
          this.emit({ type: 'assistant_end', stopReason: 'interrupted' });
          const add = this.takeInjections();
          const last = this.messages[this.messages.length - 1];
          if (last && last.role === 'user') last.content = [...last.content, ...add];
          else this.messages.push({ role: 'user', content: add });
          continue;
        }
        this.messages.push({ role: 'assistant', content: result.content, raw: result.raw, provider: result.provider, model: result.model });
        this.addUsage(result.usage);
        this.lastContextTokens = (result.usage.input || 0) + (result.usage.output || 0) || Math.round(JSON.stringify(this.messages).length / 4);
        this.emit({ type: 'usage', contextTokens: this.lastContextTokens, contextWindow: this.contextWindow(), totalInput: this.totalUsage.input, totalOutput: this.totalUsage.output });
        const text = result.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (text.trim()) finalText = text;
        this.emit({ type: 'assistant_end', stopReason: result.stopReason });

        if (result.stopReason === 'refusal') {
          const cat = result.stopDetails && result.stopDetails.category ? ` (${result.stopDetails.category})` : '';
          this.emit({ type: 'notice', level: 'error', text: `The model declined to continue this request${cat}.` });
          stopReason = 'refusal';
          break;
        }
        if (result.stopReason === 'pause_turn') continue;

        const toolUses = result.content.filter((b) => b.type === 'tool_use');
        if (!toolUses.length) {
          if (result.stopReason === 'max_tokens') {
            this.messages.push({ role: 'user', content: [{ type: 'text', text: 'Your last response was cut off by the output token limit. Continue exactly where you left off.' }] });
            continue;
          }
          if (this.pendingInjections.length) {
            this.messages.push({ role: 'user', content: this.takeInjections() });
            continue;
          }
          if (this.autonomous && !this.completed) {
            if (nudges >= 3) {
              this.emit({ type: 'notice', level: 'warn', text: 'Ultracode: the model stopped working three times in a row without finishing. Pausing here.' });
              stopReason = 'stalled';
              break;
            }
            nudges++;
            const open = this.todos.filter((t) => t.status !== 'completed');
            const list = open.length ? `\nOpen todo items:\n${open.map((t) => `- [${t.status}] ${t.content}`).join('\n')}` : '';
            this.emit({ type: 'notice', level: 'info', text: 'Ultracode: task not marked complete yet - continuing autonomously.' });
            this.messages.push({
              role: 'user',
              content: [{ type: 'text', text: `[Ultracode] You ended your turn without calling TaskComplete.${list}\nKeep working autonomously and do not ask the user questions. If everything is done and verified, call TaskComplete with your final report.` }],
            });
            continue;
          }
          stopReason = 'end';
          break;
        }
        nudges = 0;
        const results = await this.executeTools(toolUses, { truncated: result.stopReason === 'max_tokens', signal });
        const content = [...results];
        if (this.pendingInjections.length) content.push(...this.takeInjections());
        this.messages.push({ role: 'user', content });
        if (this.completed) {
          stopReason = 'complete';
          break;
        }
      }
    } catch (err) {
      if (signal && signal.aborted) stopReason = 'aborted';
      else {
        this.running = false;
        throw err;
      }
    }
    this.running = false;
    return { text: this.completed ? this.completed.summary : finalText, stopReason, turns, elapsed: Date.now() - started, usage: this.totalUsage };
  }
}

// ------------------------------------------------------------------ meta tools
const TodoWrite = {
  name: 'TodoWrite',
  readOnly: true,
  meta: true,
  description:
    'Create or update your todo list for the current task. Send the full list every time. Use it for any task with three or more steps; keep exactly one item in_progress and mark items completed as soon as they are done.',
  input_schema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'What needs to be done (imperative)' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            activeForm: { type: 'string', description: 'Present-tense form shown while in progress' },
          },
          required: ['content', 'status'],
        },
      },
    },
    required: ['todos'],
  },
  summarize: (i) => `${(i.todos || []).length} items`,
  async run(input, ctx) {
    const todos = (input.todos || []).map((t) => ({ content: String(t.content || ''), status: ['pending', 'in_progress', 'completed'].includes(t.status) ? t.status : 'pending', activeForm: t.activeForm || '' }));
    ctx.agent.todos = todos;
    ctx.agent.emit({ type: 'todos', todos });
    const c = (s) => todos.filter((t) => t.status === s).length;
    return { content: `Todo list updated: ${c('completed')} completed, ${c('in_progress')} in progress, ${c('pending')} pending. Keep it current as you work.` };
  },
};

function makeTaskTool(agentDefs) {
  const list = agentDefs.map((a) => `- ${a.name}: ${a.description}`).join('\n');
  return {
    name: 'Task',
    readOnly: true,
    meta: true,
    concurrent: true,
    description:
      'Launch a subagent to handle a self-contained task autonomously, with its own fresh context. Use it for broad code searches, research, or independent pieces of work. ' +
      'Several Task calls in one response run in parallel. The subagent cannot see this conversation, so give it a complete, specific prompt and say what it should report back. ' +
      `Available subagent types:\n${list}`,
    input_schema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Three-to-five word summary of the task' },
        prompt: { type: 'string', description: 'Full instructions for the subagent' },
        subagent_type: { type: 'string', description: 'Which subagent type to use (default general-purpose)' },
      },
      required: ['description', 'prompt'],
    },
    summarize: (i) => `${i.subagent_type || 'general-purpose'}: ${i.description}`,
    async run(input, ctx) {
      const parent = ctx.agent;
      const ext = parent.services.extensions;
      const def = (ext && ext.findAgent(input.subagent_type || 'general-purpose', parent.cwd)) || null;
      if (input.subagent_type && !def) return { isError: true, content: `Unknown subagent type "${input.subagent_type}".` };
      const childEffort = parent.profile.subagentEffort || 'medium';
      const child = new Agent({
        id: `${parent.id}>${++agentSeq}`,
        label: input.description,
        depth: parent.depth + 1,
        cwd: parent.cwd,
        cfg: parent.cfg,
        model: def && def.model && !/^(inherit|default)$/i.test(def.model) && parent.cfg.api === 'anthropic' && /^claude-/.test(def.model) ? def.model : parent.model,
        effort: childEffort,
        permissionMode: parent.permissionMode,
        settings: parent.settings,
        services: parent.services,
        hooks: parent.hooks,
        session: parent.session,
        agentDef: def,
        maxRetries: parent.retryLimit,
      });
      parent.emit({ type: 'subagent_start', toolUseId: ctx.toolUseId, childId: child.id, description: input.description, subagentType: (def && def.name) || 'general-purpose', model: child.model, effort: childEffort });
      try {
        const res = await child.run([{ type: 'text', text: input.prompt }], { signal: ctx.signal });
        parent.addUsage(child.totalUsage);
        parent.emit({ type: 'subagent_end', childId: child.id, stopReason: res.stopReason, turns: res.turns });
        return { content: `${res.text || '(the subagent finished without a report)'}\n\n[subagent: ${res.turns} turns, ${Math.round(res.elapsed / 1000)}s]` };
      } catch (e) {
        parent.emit({ type: 'subagent_end', childId: child.id, stopReason: 'error', error: e.message });
        return { isError: true, content: `Subagent failed: ${e.message}` };
      }
    },
  };
}

const SkillTool = {
  name: 'Skill',
  readOnly: true,
  meta: true,
  description: 'Load a skill: packaged instructions (and possibly scripts or reference files) for a specific kind of task. Skills are listed in the system prompt. Load the matching skill before starting such a task, then follow it.',
  input_schema: {
    type: 'object',
    properties: { skill: { type: 'string', description: 'The skill name' }, args: { type: 'string', description: 'Optional arguments or context for the skill' } },
    required: ['skill'],
  },
  summarize: (i) => i.skill,
  async run(input, ctx) {
    const ext = ctx.services.extensions;
    const s = ext && ext.findSkill(input.skill, ctx.cwd);
    if (!s) return { isError: true, content: `No skill named "${input.skill}".` };
    ctx.agent.emit({ type: 'skill_loaded', name: s.name });
    return { content: `<skill name="${s.name}">\nBase directory for this skill: ${s.dir}\n(Files referenced by this skill are relative to that directory.)\n\n${s.body.trim()}\n</skill>${input.args ? `\n\nArguments: ${input.args}` : ''}` };
  },
};

const AskUser = {
  name: 'AskUser',
  meta: true,
  description: 'Ask the user a question when you genuinely cannot proceed without their decision (for example, choosing between materially different approaches). Offer 2-4 short options when you can.',
  input_schema: {
    type: 'object',
    properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } },
    required: ['question'],
  },
  summarize: (i) => i.question,
  async run(input, ctx) {
    const answer = await ctx.agent.hooks.askUser({ agentId: ctx.agent.id, toolUseId: ctx.toolUseId, question: input.question, options: input.options || [] });
    if (answer == null) return { isError: true, content: 'The user did not answer.' };
    return { content: `The user answered: ${answer}` };
  },
};

const TaskComplete = {
  name: 'TaskComplete',
  meta: true,
  description: 'Ultracode only: declare the whole task finished. Call this only when every todo item is completed and the work is verified. Include a complete final report: what was built or changed, how it was verified, assumptions, and anything left for the user.',
  input_schema: { type: 'object', properties: { summary: { type: 'string', description: 'Final report for the user (Markdown)' } }, required: ['summary'] },
  summarize: () => 'final report',
  async run(input, ctx) {
    const open = ctx.agent.todos.filter((t) => t.status !== 'completed');
    if (open.length) {
      return { isError: true, content: `These todo items are not completed:\n${open.map((t) => `- [${t.status}] ${t.content}`).join('\n')}\nFinish them (or update the list if they are no longer needed) before calling TaskComplete.` };
    }
    ctx.agent.completed = { summary: input.summary };
    ctx.agent.emit({ type: 'task_complete', summary: input.summary });
    return { content: 'Task marked complete.' };
  },
};

// ------------------------------------------------------------------ helpers
// A light copy for the chat history: no image data, tool output cut to what the chat shows.
function archiveCopy(m) {
  const slim = (b) => {
    if (!b) return b;
    if (b.type === 'image' || b.type === 'document') return null;
    if (b.type === 'tool_result') {
      const t = typeof b.content === 'string' ? b.content : (b.content || []).map((x) => (x.type === 'text' ? x.text : '')).join('\n');
      return { ...b, content: t.slice(0, 6000) };
    }
    return b;
  };
  return { role: m.role, content: (m.content || []).map(slim).filter(Boolean), archived: true };
}

const MEDIA_NOTE = '[image removed from the history to keep the request small]';
function stripMediaList(list) {
  let changed = false;
  const out = list.map((b) => {
    if (b && (b.type === 'image' || b.type === 'document')) {
      changed = true;
      return { type: 'text', text: b.type === 'image' ? MEDIA_NOTE : `[document ${b.name || ''} removed from the history to keep the request small]` };
    }
    if (b && b.type === 'tool_result' && Array.isArray(b.content)) {
      const r = stripMediaList(b.content);
      if (r.changed) {
        changed = true;
        return { ...b, content: r.out };
      }
    }
    return b;
  });
  return { out, changed };
}
function stripMedia(m) {
  if (!Array.isArray(m.content)) return false;
  const r = stripMediaList(m.content);
  if (r.changed) m.content = r.out;
  return r.changed;
}
function shortText(t, max) {
  return t.length > max ? truncateMiddle(t, max) + '\n[shortened later to keep the request small]' : t;
}
function shortenResults(m, max) {
  if (m.role !== 'user' || !Array.isArray(m.content)) return false;
  let changed = false;
  m.content = m.content.map((b) => {
    if (!b || b.type !== 'tool_result') return b;
    if (typeof b.content === 'string' && b.content.length > max + 200) {
      changed = true;
      return { ...b, content: shortText(b.content, max) };
    }
    if (Array.isArray(b.content)) {
      let c2 = false;
      const content = b.content.map((x) => (x && x.type === 'text' && x.text.length > max + 200 ? ((c2 = true), { ...x, text: shortText(x.text, max) }) : x));
      if (c2) {
        changed = true;
        return { ...b, content };
      }
    }
    return b;
  });
  return changed;
}
function shortenInputs(m, max) {
  if (m.role !== 'assistant' || !Array.isArray(m.content)) return false;
  let changed = false;
  m.content = m.content.map((b) => {
    if (!b || b.type !== 'tool_use' || JSON.stringify(b.input || {}).length < max * 2) return b;
    const input = {};
    for (const [k, v] of Object.entries(b.input || {})) {
      if (typeof v === 'string' && v.length > max) {
        changed = true;
        input[k] = v.slice(0, max) + `... [${v.length - max} more chars, shortened later to keep the request small]`;
      } else input[k] = v;
    }
    return { ...b, input };
  });
  // The provider's raw copy would be sent instead of the shortened content, so drop it.
  if (changed) delete m.raw;
  return changed;
}
function isTooLarge(err) {
  if (!err) return false;
  if (err.status === 413) return true;
  return /\b413\b|payload.{0,40}(too large|exceeds|maximum)|request entity too large|(body|request).{0,30}too large|maximum allowed size/i.test(String(err.message || ''));
}
function mb(n) {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
}

function renderTranscript(messages) {
  const parts = [];
  for (const m of messages) {
    for (const b of m.content || []) {
      if (b.type === 'text') parts.push(`${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${b.text}`);
      else if (b.type === 'tool_use') parts.push(`TOOL CALL ${b.name}: ${truncateMiddle(JSON.stringify(b.input), 1500)}`);
      else if (b.type === 'tool_result') {
        const t = typeof b.content === 'string' ? b.content : (b.content || []).map((x) => (x.type === 'text' ? x.text : `[${x.type}]`)).join('\n');
        parts.push(`TOOL RESULT${b.isError ? ' (error)' : ''}: ${truncateMiddle(t, 1500)}`);
      } else if (b.type === 'image') parts.push(`${m.role.toUpperCase()}: [image]`);
      else if (b.type === 'document') parts.push(`${m.role.toUpperCase()}: [document ${b.name || ''}]`);
    }
  }
  return parts.join('\n\n');
}

function clip(input) {
  try {
    const s = JSON.stringify(input);
    if (s.length < 20000) return input;
    const out = {};
    for (const [k, v] of Object.entries(input || {})) out[k] = typeof v === 'string' && v.length > 4000 ? v.slice(0, 4000) + `... [${v.length - 4000} more chars]` : v;
    return out;
  } catch {
    return {};
  }
}

// Retry anything that is not clearly the request's own fault. Providers word temporary failures in
// many ways ("The stream was interrupted by a temporary service issue", "upstream error", ...), so
// instead of matching those, this rules out the errors a retry cannot fix.
const PERMANENT_STATUS = new Set([400, 401, 402, 403, 404, 405, 413, 415, 422]);
function isTransient(err) {
  if (!err || err.name === 'AbortError') return false;
  const s = err.status;
  if (PERMANENT_STATUS.has(s)) return false;
  const msg = String(err.message || '');
  if (/rejected the API key|invalid.?api.?key|authentication|permission denied|not found|context.{0,20}(length|window|too long)|too many tokens|prompt is too long|invalid_request|unsupported|billing|insufficient.?(quota|credit|balance)/i.test(msg)) return false;
  return true;
}

function abortError() {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => (clearTimeout(t), reject(abortError())), { once: true });
  });
}

module.exports = { Agent, renderTranscript, isTransient, isTooLarge };
