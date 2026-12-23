'use strict';
// The Kuro Code agent loop: stream a model turn, run the tools it calls,
// feed results back, repeat. Also handles permissions, subagents, skills,
// automatic context compaction and the autonomous Ultracode mode.
const fs = require('fs');
const path = require('path');
const { getAdapter, contextWindowFor, resolveModel } = require('./providers');
const { getEffort, EFFORTS } = require('./effort');
const { buildSystemPrompt, loadProjectInstructions, folderInstructions, COMPACT_SYSTEM, compactPrompt } = require('./prompts');
const fsTools = require('./tools/fs');
const shellTools = require('./tools/shell');
const { LSP } = require('./tools/lsp');
const { formatDiagnostics } = require('./lsp');
const gitTools = require('./git');
const webTools = require('./tools/web');
const { Browser } = require('./tools/browser');
const { MemoryTool } = require('./memory');
const { validateInput, isInside, resolvePath, truncateMiddle } = require('./tools/util');
const permissions = require('./permissions');
const { normalizeSubagents, chosen, subagentGuidance, SUBAGENTS_OFF } = require('./subagents');

const SAFE_COMMAND = /^\s*(ls|dir|pwd|echo|cat|type|head|tail|wc|which|where|whoami|date|git (status|diff|log|show|branch|remote -v|rev-parse)|node (-v|--version)|npm (-v|--version|ls)|python3? --version|tree)\b[^;&|><`$]*$/i;

let agentSeq = 0;
let taskSeq = 0;
// Permission modes from strictest to loosest. A subagent may be stricter than its parent, never looser.
const MODE_RANK = { plan: 0, ask: 1, acceptEdits: 2, auto: 3 };
// Loop guard: identical tool turns in a row before a warning, and before the run stops.
const LOOP_WARN = 3;
const LOOP_STOP = 6;
// Polling a background command repeatedly is normal while waiting for it.
const LOOP_EXEMPT = new Set(['BashOutput', 'TodoWrite']);
// The only tools a sandboxed run (services.sandboxDir) may use; TodoWrite touches no files.
const SANDBOX_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'LS', 'Glob', 'Grep']);
// Replies cut off by the output limit, in a row, before the run stops.
const MAX_CUTOFFS = 5;
// With subagents on, a plan with at least this many open steps gets one reminder to split it.
const SPLIT_FROM = 4;
// Times a Stop hook can send the agent back to work in one run.
const MAX_STOP_HOOK_CONTINUES = 5;
// Request-size limits learned from "413 payload too large" answers, per provider, for this app run.
const learnedLimits = new Map();
const DEFAULT_REQUEST_BYTES = 8 * 1024 * 1024;

class Agent {
  constructor(o) {
    this.id = o.id || 'main';
    this.label = o.label || 'Kuro Code';
    this.depth = o.depth || 0;
    this.cwd = o.cwd;
    this.cfg = o.cfg; // resolved provider config
    this.model = o.model;
    this.effort = o.effort || 'high';
    this.permissionMode = o.permissionMode || 'ask';
    this.settings = o.settings || {};
    this.subagents = normalizeSubagents(o.subagents || this.settings.subagents);
    this.services = o.services || {};
    this.hooks = o.hooks;
    this.session = o.session || { allowed: new Set() };
    // Running tool calls by id, shared with subagents, so the user can stop one call on its own.
    if (!this.session.toolAborts) this.session.toolAborts = new Map();
    // Allow rules added this session by "Always allow" (for example Bash(npm run:*)).
    if (!this.session.rules) this.session.rules = [];
    // Instruction files already shown to the model (real paths), so a folder's file is added once.
    if (!this.session.instructionFiles) this.session.instructionFiles = new Set();
    // Subagents by task id (background ones keep running between turns), and the notices of the
    // ones that finished, waiting for their parent's next step.
    if (!this.session.tasks) this.session.tasks = new Map();
    if (!this.session.taskNotices) this.session.taskNotices = [];
    // One edit at a time per file, across the agents of the session; and who changed each file last.
    if (!this.session.fileLocks) this.session.fileLocks = new Map();
    if (!this.session.fileOwners) this.session.fileOwners = new Map();
    this.maxTurnsOverride = o.maxTurns || null;
    this.appendSystemPrompt = o.appendSystemPrompt || null;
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

  inject(text, id, from = 'user') {
    this.pendingInjections.push({ id: id || `q${++agentSeq}`, text, from });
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
    const out = this.pendingInjections.map((q) => ({ type: 'text', text: q.from === 'parent' ? `<message from="the agent that started you">\n${q.text}\n</message>` : `<user-message>The user sent this while you were working:\n${q.text}\n</user-message>` }));
    this.pendingInjections = [];
    return out;
  }

  hasTaskNotices() {
    return (this.session.taskNotices || []).some((n) => n.parentId === this.id);
  }

  // Background tasks this agent started that are still working.
  runningTasks() {
    return [...this.session.tasks.values()].filter((t) => t.background && t.parentId === this.id && t.status === 'running');
  }

  // Wait until one of them reports back, the user writes, the run is stopped or the time is up.
  async waitForTasks(signal, until) {
    while (this.runningTasks().length && !this.hasTaskNotices() && !this.pendingInjections.length && !(signal && signal.aborted) && Date.now() < until) {
      await Promise.race([...this.runningTasks().map((t) => t.promise), new Promise((r) => setTimeout(r, 500))]);
    }
  }

  // Notices of background tasks this agent started that have finished since its last step.
  takeTaskNotices() {
    const q = this.session.taskNotices || [];
    const mine = q.filter((n) => n.parentId === this.id);
    if (!mine.length) return [];
    this.session.taskNotices = q.filter((n) => n.parentId !== this.id);
    this.emit({ type: 'task_notified', taskIds: mine.map((n) => n.rec.id) });
    return mine.map((n) => ({ type: 'text', text: taskNoticeText(n.rec) }));
  }

  // A subagent for one Task call: its definition picks the model, effort, mode and turn limit.
  spawnChild(def, input) {
    const notes = [];
    const pick = resolveModel(this.cfg, input.model || (def && def.model), this.model);
    if (pick.note) notes.push(pick.note);
    const effort = def && def.effort && EFFORTS[def.effort] && def.effort !== 'ultracode' ? def.effort : this.profile.subagentEffort || 'medium';
    let mode = this.permissionMode;
    if (def && def.permissionMode && MODE_RANK[def.permissionMode] != null) {
      if (MODE_RANK[def.permissionMode] <= MODE_RANK[this.permissionMode]) mode = def.permissionMode;
      else notes.push(`its definition asks for ${def.permissionMode}, which allows more than this session's mode, so it runs in ${this.permissionMode}`);
    }
    const child = new Agent({
      id: `${this.id}>${++agentSeq}`,
      label: input.description,
      depth: this.depth + 1,
      cwd: this.cwd,
      cfg: this.cfg,
      model: pick.model,
      effort,
      permissionMode: mode,
      settings: this.settings,
      subagents: this.subagents,
      services: this.services,
      hooks: this.hooks,
      session: this.session,
      agentDef: def,
      maxRetries: this.retryLimit,
      maxTurns: def && def.maxTurns,
    });
    return { child, notes, effort };
  }

  // Run (or continue) a task's subagent. Background tasks report back through a notice.
  runTask(rec, blocks) {
    rec.status = 'running';
    rec.ac = new AbortController();
    rec.silent = false;
    rec.runs = (rec.runs || 0) + 1;
    rec.started = Date.now();
    rec.ended = null;
    const p = (rec.worktree && rec.worktree.removed ? this.restoreWorktree(rec) : Promise.resolve())
      .then(() => rec.agent.run(blocks, { signal: rec.ac.signal }))
      .then((res) => {
        rec.status = rec.ac.signal.aborted ? 'stopped' : 'completed';
        rec.result = res.text || '';
        rec.turns = res.turns;
        rec.stopReason = res.stopReason;
      })
      .catch((e) => {
        rec.status = rec.ac.signal.aborted ? 'stopped' : 'failed';
        rec.error = e.message;
      })
      .then(async () => {
        rec.ended = Date.now();
        // A message that arrived as it was finishing: carry on with it instead of stopping.
        if (rec.status === 'completed' && rec.agent.pendingInjections.length) {
          this.runTask(rec, rec.agent.takeInjections());
          return;
        }
        if (rec.worktree) await this.settleWorktree(rec);
        this.emit({ type: 'subagent_end', childId: rec.agent.id, stopReason: rec.status === 'completed' ? 'end' : rec.status, turns: rec.turns, error: rec.error, background: rec.background, taskId: rec.id });
        const waited = rec.waiters.length > 0;
        for (const w of rec.waiters.splice(0)) w();
        if (rec.background && !rec.silent && !waited) {
          this.session.taskNotices.push({ parentId: rec.parentId, rec });
          if (this.session.onTaskDone) this.session.onTaskDone(rec);
        }
      });
    rec.promise = p;
    return p;
  }

  // A worktree subagent that changed nothing leaves nothing behind; one with work keeps its branch.
  async settleWorktree(rec) {
    const wt = rec.worktree;
    try {
      const ch = await gitTools.worktreeChanges(wt.path, wt.baseCommit);
      wt.dirty = ch.dirty;
      wt.commits = ch.commits;
      if (!ch.dirty && !ch.commits) {
        await gitTools.removeWorktree(wt.repo, wt.path, { deleteBranch: true });
        wt.removed = true;
      }
    } catch (e) {
      wt.error = e.message;
    }
  }

  async restoreWorktree(rec) {
    const wt = rec.worktree;
    const again = await gitTools.createWorktree(wt.repo, path.basename(wt.path), { base: wt.baseCommit });
    Object.assign(wt, { path: again.path, branch: again.branch, removed: false });
    rec.agent.cwd = again.path;
  }

  // One edit at a time per file, whichever agent of the session makes it.
  withFileLock(file, fn) {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    const locks = this.session.fileLocks;
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => (release = r));
    const tail = prev.then(() => mine);
    locks.set(key, tail);
    return prev.then(async () => {
      try {
        return await fn();
      } finally {
        release();
        if (locks.get(key) === tail) locks.delete(key);
      }
    });
  }

  // ---------------------------------------------------------------- tools
  buildTools() {
    const ext = this.services.extensions;
    const everySkill = ext ? ext.skills(this.cwd) : [];
    // Subagents work with the skills the user picked for them; the main agent keeps all of them.
    this.pickedSkills = this.subagents.skills.length ? everySkill.filter((s) => this.subagents.skills.includes(s.name)) : [];
    const skills = this.isSubagent && this.pickedSkills.length ? this.pickedSkills : everySkill;
    this.agentChoices = ext ? chosen(ext.agents(this.cwd), this.subagents.agents) : [];
    const tools = [fsTools.Read, fsTools.Write, fsTools.Edit, fsTools.MultiEdit, fsTools.NotebookEdit, fsTools.LS, fsTools.Glob, fsTools.Grep, shellTools.Bash, shellTools.BashOutput, shellTools.KillShell, webTools.WebFetch, TodoWrite];
    if (this.depth < (this.settings.maxAgentDepth || 1)) {
      if (this.subagents.on) {
        tools.push(makeTaskTool(this.agentChoices, { background: !this.isSubagent, skills: this.pickedSkills.length ? this.pickedSkills : everySkill, picked: this.pickedSkills.length > 0 }));
        if (!this.isSubagent) tools.push(TaskOutput, TaskStop, SendMessage);
      } else if (!this.isSubagent && this.runningTasks().length) tools.push(TaskOutput, TaskStop); // started before it was turned off
    }
    if (this.services.browser && this.settings.browserTool !== false) tools.push(Browser);
    // Code intelligence, when a language server is installed for this project's languages.
    const langs = this.services.lsp ? this.services.lsp.languages(this.cwd) : [];
    if (langs.length) tools.push({ ...LSP, description: LSP.description({ languages: langs.map((l) => `${l.name} (${l.extensions.join(' ')})`).join(', ') }) });
    if (this.services.memory && !this.isSubagent) tools.push(MemoryTool);
    if (skills.length) tools.push(SkillTool);
    if (!this.isSubagent && !this.autonomous) tools.push(AskUser);
    if (!this.isSubagent && this.permissionMode === 'plan') tools.push(ExitPlanMode);
    if (this.autonomous) tools.push(TaskComplete);
    if (this.services.mcp) tools.push(...this.services.mcp.tools(), ...(this.services.mcp.resourceTools ? this.services.mcp.resourceTools() : []));
    let list = tools;
    const allow = this.agentDef && this.agentDef.tools;
    if (allow) list = list.filter((t) => allow.includes(t.name) || (t.mcp && allow.some((a) => t.name.startsWith(a))) || t === TodoWrite);
    const deny = this.agentDef && this.agentDef.disallowedTools;
    if (deny) list = list.filter((t) => !deny.includes(t.name) && !(t.mcp && deny.some((d) => t.name.startsWith(d))));
    this.skills = skills;
    this.toolset = list;
    this.toolDefs = list.map((t) => ({ name: t.name, description: typeof t.description === 'function' ? t.description() : t.description, input_schema: t.input_schema }));
    return list;
  }

  findTool(name) {
    return (this.toolset || []).find((t) => t.name === name);
  }

  // Instruction files for this project, loaded once per run (they can change between runs).
  instructionFiles() {
    // A sandboxed run gets no instruction files: their @imports could reach outside the folder.
    if (this.isSubagent || this.services.sandboxDir) return [];
    if (!this._instructions) {
      const ext = this.services.extensions;
      this._instructions = loadProjectInstructions(this.cwd, ext && ext.home, { home: this.home, claudeCompat: this.settings.claudeCompat !== false });
      for (const f of this._instructions) {
        for (const p of [f.file, ...(f.imports || [])]) {
          try {
            this.session.instructionFiles.add(fs.realpathSync(p));
          } catch {
            /* gone */
          }
        }
      }
    }
    return this._instructions;
  }

  // The first time the agent reads or edits something in a folder with its own K3.md / CLAUDE.md /
  // AGENTS.md (below the project folder), that file is added to the tool result.
  folderNotes(tu) {
    if (this.services.sandboxDir || (this.isSubagent && !this.settings.subagentFolderInstructions)) return null;
    const i = tu.input || {};
    const p = i.file_path || i.notebook_path || i.path;
    if (!p || typeof p !== 'string') return null;
    this.instructionFiles();
    const found = folderInstructions(resolvePath(this.cwd, p), this.cwd, this.session.instructionFiles, { home: this.home, claudeCompat: this.settings.claudeCompat !== false });
    if (!found.length) return null;
    this.emit({ type: 'notice', level: 'info', text: `Loaded instructions from ${found.map((f) => path.relative(this.cwd, f.file)).join(', ')}` });
    return found.map((f) => `<folder-instructions source="${f.file}">\nInstructions for files in this folder. Follow them for work here.\n${f.text}\n</folder-instructions>`).join('\n');
  }

  systemPrompt() {
    const canDelegate = !!this.findTool('Task');
    let subagents = null;
    if (!this.isSubagent && !this.services.sandboxDir) {
      if (canDelegate) subagents = subagentGuidance({ agents: this.subagents.agents.length ? this.agentChoices : null, skills: this.pickedSkills });
      else if (!this.subagents.on) subagents = SUBAGENTS_OFF;
    }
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
      pickedSkills: this.isSubagent && this.pickedSkills.length > 0,
      canDelegate,
      subagents,
      instructions: this.instructionFiles(),
      memory: this.services.memory && !this.isSubagent ? this.services.memory.text(this.cwd) : null,
    }) + (this.appendSystemPrompt && !this.isSubagent ? `\n\n${this.appendSystemPrompt}` : '');
  }

  needsApproval(tool, input) {
    if (tool.readOnly || tool.meta) return false;
    if (tool.approvalFree && tool.approvalFree(input || {})) return false;
    if (this.permissionMode === 'auto') return false;
    if (this.session.allowed.has(tool.name)) return false;
    if (tool.name === 'Bash' && SAFE_COMMAND.test(input.command || '')) return false;
    if (this.permissionMode === 'acceptEdits' && tool.kind === 'edit') {
      try {
        // judged by where the path really leads, so a link inside the project cannot reach outside it
        return !permissions.isInsideReal(resolvePath(this.cwd, input.file_path || input.notebook_path), this.cwd);
      } catch {
        return true;
      }
    }
    return true;
  }

  // Permission rules for this project: Kuro Code settings, rules saved for the project, and settings files.
  get rules() {
    if (!this._rules) this._rules = permissions.loadRules({ settings: this.settings, cwd: this.cwd, home: this.home, k3Home: this.k3Home });
    const s = this.session.rules;
    return s.length ? { ...this._rules, allow: [...this._rules.allow, ...s] } : this._rules;
  }

  // The user's home folder (for ~/ in rules and credential paths), and Kuro Code's own folder.
  get home() {
    return this.services.userHome || require('os').homedir();
  }

  get k3Home() {
    return (this.services.extensions && this.services.extensions.home) || require('path').join(this.home, '.k3labs');
  }

  /**
   * Decide whether a tool call runs, asks or is refused. Deny rules, Kuro Code's own data folder,
   * ask rules, credentials files and high-risk commands are checked in every mode (Full auto
   * included); the permission mode only decides what no rule covers.
   */
  decidePermission(tool, input) {
    const outside = this.outsideSandbox(tool, input);
    if (outside) return { action: 'deny', source: 'sandbox', reason: outside };
    let ev = { decision: null };
    try {
      ev = permissions.evaluate({ toolName: tool.name, input, rules: this.rules, cwd: this.cwd, home: this.home, protectedPaths: this.services.protectedPaths || [], resolve: resolvePath });
    } catch (e) {
      ev = { decision: 'ask', forced: true, source: 'error', reason: `Could not check permission rules (${e.message}), so this needs your approval.` };
    }
    if (ev.decision) return { action: ev.decision, ...ev };
    return { action: this.needsApproval(tool, input) ? 'ask' : 'allow', source: 'mode', risk: ev.risk || null };
  }

  // services.sandboxDir (the team server) limits a run to file tools inside one folder. It is checked
  // before every rule and mode, so nothing in the folder or the settings can widen it.
  outsideSandbox(tool, input) {
    const dir = this.services.sandboxDir;
    if (!dir) return null;
    if (tool.name === 'TodoWrite') return null;
    if (!SANDBOX_TOOLS.has(tool.name)) return `${tool.name} is not available in this workspace.`;
    const only = 'Only files inside the shared workspace folder can be used.';
    for (const p of [input.file_path, input.notebook_path, input.path]) {
      if (p == null || p === '') continue;
      try {
        if (!permissions.isInsideReal(resolvePath(this.cwd, p), dir)) return only;
      } catch {
        return only;
      }
    }
    for (const g of [tool.name === 'Glob' ? input.pattern : null, input.glob]) if (g && (/\.\./.test(g) || /^([a-z]:|[\\/~])/i.test(String(g).trim()))) return only;
    return null;
  }

  logPermission(entry) {
    if (!this.services.permissionLog) return;
    try {
      this.services.permissionLog({ time: Date.now(), agentId: this.id, agentLabel: this.label, mode: this.permissionMode, ...entry });
    } catch {
      /* logging never blocks a tool */
    }
  }

  // Run hooks for an event. Never throws: a broken hook is reported, not fatal.
  async fireHook(event, data, opts = {}) {
    const hr = this.services.hookRunner;
    if (!hr || !hr.has(event)) return null;
    try {
      const res = await hr.run(event, { permission_mode: this.permissionMode, ...data }, { signal: this.signal, ...opts });
      for (const m of res.messages) this.emit({ type: 'notice', level: 'warn', text: m });
      if (res.ran) this.emit({ type: 'hook', event, ran: res.ran, blocked: res.blocked, reason: res.blocked ? res.reason.slice(0, 500) : '' });
      return res;
    } catch (e) {
      this.emit({ type: 'notice', level: 'warn', text: `${event} hooks failed: ${e.message}` });
      return null;
    }
  }

  // Switch permission mode mid-run (for example when the user approves a plan).
  setPermissionMode(mode, reason) {
    if (this.permissionMode === mode) return;
    this.permissionMode = mode;
    this.buildTools();
    this.emit({ type: 'mode_changed', mode, reason: reason || null });
  }

  // The sub agent switch or its picks changed while the agent works: it applies from its next step.
  setSubagents(v) {
    this.subagents = normalizeSubagents(v);
    this.buildTools();
  }

  // Stop one running tool call (the run itself goes on). Returns false if it already finished.
  cancelTool(toolUseId) {
    const c = this.session.toolAborts.get(toolUseId);
    if (!c) return false;
    c.cancelledByUser = true;
    c.abort();
    return true;
  }

  // Every tool call gets its own stop switch, tied to the run's: stopping the run stops it, and
  // the user can also stop just this call.
  async executeOne(tu, opts) {
    const tac = new AbortController();
    const runSignal = opts.signal;
    const onRunAbort = () => tac.abort();
    if (runSignal) {
      if (runSignal.aborted) tac.abort();
      else runSignal.addEventListener('abort', onRunAbort, { once: true });
    }
    this.session.toolAborts.set(tu.id, tac);
    try {
      return await this.executeOneInner(tu, { ...opts, signal: tac.signal, cancel: tac });
    } finally {
      this.session.toolAborts.delete(tu.id);
      if (runSignal) runSignal.removeEventListener('abort', onRunAbort);
    }
  }

  async executeOneInner(tu, { truncated, signal, cancel }) {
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
      const images = this.keepImages(tu, summary, r);
      const output = typeof r.content === 'string' ? r.content : (r.content || []).map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n');
      this.emit({ type: 'tool_end', id: tu.id, name: tu.name, isError: !!r.isError, output: truncateMiddle(output, 6000), display: r.display || null, denied: !!r.denied, cancelled: !!r.cancelled, ...(images.length ? { images } : {}) });
      const result = { type: 'tool_result', toolUseId: tu.id, content: r.content == null || r.content === '' ? '(no output)' : r.content, isError: !!r.isError };
      if (r.cancelled) result.cancelled = true;
      return result;
    };
    if (truncated) return done({ isError: true, content: 'Your response hit the output token limit, so this tool call was cut off and NOT executed. Retry it in smaller pieces (for example, write a large file in several Edit steps).' });
    if (!tool) return done({ isError: true, content: `Unknown tool "${tu.name}". Available: ${(this.toolset || []).map((t) => t.name).join(', ')}` });
    const invalid = validateInput(tool.input_schema, tu.input);
    if (invalid) return done({ isError: true, content: `Invalid input for ${tu.name}: ${invalid}` });
    if (this.permissionMode === 'plan' && !tool.readOnly && !tool.meta && !(tool.kind === 'browser' && tool.approvalFree(tu.input || {}))) {
      return done({ isError: true, denied: true, content: 'Plan mode is on: you may only read and research. When your plan is ready, call ExitPlanMode with it; the user approves it before any change is made.' });
    }
    // PreToolUse hooks can block the call, change its input, or settle the permission question.
    const pre = await this.fireHook('PreToolUse', { tool_name: tu.name, tool_input: tu.input || {} }, { matchValue: tu.name });
    if (signal.aborted) return done({ isError: true, content: `${tu.name} was stopped.` });
    if (pre && pre.stop) {
      this.hookStop = pre.stopReason;
      return done({ isError: true, denied: true, content: `A hook stopped the run: ${pre.stopReason}` });
    }
    if (pre && pre.blocked) {
      this.logPermission({ tool: tu.name, summary, decision: 'deny', source: 'hook', reason: pre.reason });
      return done({ isError: true, denied: true, content: `A PreToolUse hook blocked this ${tu.name} call: ${pre.reason}` });
    }
    if (pre && pre.updatedInput) {
      const bad = validateInput(tool.input_schema, pre.updatedInput);
      if (bad) return done({ isError: true, content: `A PreToolUse hook changed the input of ${tu.name} to something invalid: ${bad}` });
      tu.input = pre.updatedInput;
      summary = tool.summarize ? String(tool.summarize(tu.input, ctx) || '') : summary;
    }
    const perm = this.decidePermission(tool, tu.input || {});
    if (pre && pre.permissionDecision && perm.action !== 'deny') {
      // A hook may approve a call, but never past a deny rule, an ask rule, a secrets file or a
      // high-risk command; it may always ask for approval.
      if (pre.permissionDecision === 'ask') Object.assign(perm, { action: 'ask', forced: true, source: 'hook', reason: pre.permissionReason || 'A PreToolUse hook asked for your approval.' });
      else if (pre.permissionDecision === 'allow' && !perm.forced) Object.assign(perm, { action: 'allow', source: 'hook', reason: pre.permissionReason || 'Allowed by a PreToolUse hook.' });
    }
    if (perm.action === 'deny') {
      this.logPermission({ tool: tu.name, summary, decision: 'deny', source: perm.source, rule: perm.rule, reason: perm.reason, risk: perm.risk });
      return done({ isError: true, denied: true, content: `${perm.reason} The ${tu.name} call did not run. Do not try to get around this rule; find another way or ask the user.` });
    }
    if (perm.action === 'ask') {
      const askedPerm = await this.fireHook('PermissionRequest', { tool_name: tu.name, tool_input: tu.input || {} }, { matchValue: tu.name });
      let decision = null;
      if (askedPerm && askedPerm.permissionDecision === 'deny') decision = { decision: 'deny', feedback: askedPerm.permissionReason, by: 'hook' };
      else if (askedPerm && askedPerm.permissionDecision === 'allow' && !perm.forced) decision = { decision: 'allow', by: 'hook' };
      if (!decision) {
        let preview = null;
        try {
          preview = tool.preview ? tool.preview(tu.input, ctx) : null;
        } catch {
          preview = null;
        }
        const suggestion = perm.source === 'rule' && perm.forced ? null : permissions.suggestRule(tu.name, tu.input || {});
        this.fireHook('Notification', { message: `Kuro Code needs your permission to use ${tu.name}`, notification_type: 'permission_prompt' });
        // Stopping the run (or this call) while the approval is waiting ends the wait.
        decision = await untilAborted(
          this.hooks.requestApproval({
            agentId: this.id,
            agentLabel: this.label,
            toolUseId: tu.id,
            toolName: tu.name,
            input: clip(tu.input),
            summary,
            preview,
            kind: tool.kind || (tool.mcp ? 'mcp' : 'other'),
            risk: perm.risk && perm.risk.level !== 'low' ? perm.risk : null,
            reason: perm.source !== 'mode' ? perm.reason : null,
            suggestion,
          }),
          signal,
        );
      }
      if (signal.aborted) return done({ isError: true, denied: true, cancelled: !!(cancel && cancel.cancelledByUser), content: `This ${tu.name} call was stopped before it was approved, so it did not run.` });
      if (!decision || decision.decision === 'deny') {
        // by: 'hook' (a PermissionRequest hook), 'policy' (a run without a window: its rules or the SDK caller) or the user.
        const by = decision && (decision.by === 'hook' || decision.by === 'policy') ? decision.by : 'user';
        this.logPermission({ tool: tu.name, summary, decision: 'deny', source: by, reason: (decision && decision.feedback) || '', risk: perm.risk });
        const fb = decision && decision.feedback ? ` ${by === 'user' ? 'The user said' : 'Reason'}: ${decision.feedback}` : '';
        const who = by === 'hook' ? 'A PermissionRequest hook' : by === 'policy' ? 'This run' : 'The user';
        return done({ isError: true, denied: true, content: `${who} denied this ${tu.name} call.${fb} Do not retry it unchanged; adjust your approach${by === 'policy' ? ' or finish with what you can do' : ' or ask the user'}.` });
      }
      if (decision.decision === 'always' || decision.decision === 'alwaysProject') {
        const rule = permissions.suggestRule(tu.name, tu.input || {});
        if (rule && rule !== tu.name) {
          const parsed = permissions.parseRule(rule);
          if (parsed) this.session.rules.push({ ...parsed, source: 'This session' });
        } else this.session.allowed.add(tool.name);
        if (decision.decision === 'alwaysProject' && rule && this.services.saveProjectRule) {
          try {
            this.services.saveProjectRule(this.cwd, rule);
            this._rules = null;
          } catch {
            /* the session rule still applies */
          }
        }
      }
      this.logPermission({ tool: tu.name, summary, decision: decision.decision, source: decision.by === 'hook' ? 'hook' : 'user', reason: perm.reason || '', risk: perm.risk });
    } else if (perm.source !== 'mode' || (perm.risk && perm.risk.level !== 'low')) {
      this.logPermission({ tool: tu.name, summary, decision: 'allow', source: perm.source, rule: perm.rule, reason: perm.reason || '', risk: perm.risk });
    }
    if (tool.kind === 'edit' && this.services.checkpoint && tu.input && (tu.input.file_path || tu.input.notebook_path)) {
      try {
        this.services.checkpoint(resolvePath(this.cwd, tu.input.file_path || tu.input.notebook_path));
      } catch {
        /* a failed snapshot never blocks the edit */
      }
    }
    try {
      // A tool that ignores its stop signal still hands control back as soon as the user stops it.
      const target = tool.kind === 'edit' && tu.input && (tu.input.file_path || tu.input.notebook_path);
      const exec = () => tool.run(tu.input, ctx);
      const r = await untilAborted(target ? this.withFileLock(resolvePath(this.cwd, target), exec) : exec(), signal);
      if (cancel && cancel.cancelledByUser) {
        const partial = r && typeof r.content === 'string' && r.content !== '(no output)' ? `\nOutput before it was stopped:\n${truncateMiddle(r.content, 4000)}` : '';
        return done({ isError: true, cancelled: true, content: `The user stopped this ${tu.name} call before it finished.${partial}\nDo not run it again unchanged; carry on without it or ask the user.` });
      }
      if (signal.aborted && !r) return done({ isError: true, content: `${tu.name} was stopped.` });
      return done(await this.afterTool(tu, r || { content: '(no output)' }));
    } catch (e) {
      return done(await this.afterTool(tu, { isError: true, content: `${tu.name} failed: ${e.message}` }));
    }
  }

  // Images in a tool result (a screenshot, a picture file) are kept for the chat, where the app
  // supports it. Returns what the chat needs to show them.
  keepImages(tu, summary, r) {
    if (!this.services.viewedImages || !Array.isArray(r.content)) return [];
    const blocks = r.content.filter((b) => b && b.type === 'image');
    if (!blocks.length) return [];
    try {
      const page = tu.name === 'Browser' && r.content.map((b) => (b.type === 'text' ? /Screenshot of (.+)/.exec(b.text) : null)).find(Boolean);
      const file = tu.input && tu.input.file_path;
      return this.services.viewedImages({ agentId: this.id, toolUseId: tu.id, name: file ? path.basename(String(file)) : page ? page[1] : summary || tu.name }, blocks) || [];
    } catch {
      return []; // the agent still sees them
    }
  }

  // PostToolUse hooks see the result; exit 2 or a "block" decision sends their reason to the model.
  async afterTool(tu, r) {
    const text = typeof r.content === 'string' ? r.content : (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    const post = await this.fireHook('PostToolUse', { tool_name: tu.name, tool_input: tu.input || {}, tool_response: { content: truncateMiddle(text, 20000), is_error: !!r.isError } }, { matchValue: tu.name });
    const notes = [];
    const tool = this.findTool(tu.name);
    const target = tool && tool.kind === 'edit' && tu.input && (tu.input.file_path || tu.input.notebook_path);
    if (!r.isError && target) {
      // Two agents changing the same file: tell the second one.
      const abs = resolvePath(this.cwd, target);
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      const prev = this.session.fileOwners.get(key);
      if (prev && prev.agentId !== this.id && Date.now() - prev.at < 30 * 60000) {
        notes.push(`[Kuro Code] ${prev.label} also changed this file ${Math.max(1, Math.round((Date.now() - prev.at) / 1000))}s ago. Re-read it before relying on its content, and do not undo that work.`);
      }
      this.session.fileOwners.set(key, { agentId: this.id, label: this.isSubagent ? `The subagent "${this.label}"` : 'The main agent', at: Date.now() });
      // Problems the language server sees in the file now (Claude Code-style feedback after an edit).
      if (this.services.lsp && this.settings.lspDiagnostics !== false) {
        const items = await this.services.lsp.diagnosticsFor(abs, this.cwd, { wait: this.settings.lspDiagnosticsWait || 3000 });
        if (items) {
          const f = formatDiagnostics(items);
          if (f.count) notes.push(`[Kuro Code] The language server reports ${f.count} problem${f.count === 1 ? '' : 's'} in this file after your change${f.errors ? '' : ' (warnings only)'}:\n${f.text}`);
          this.emit({ type: 'diagnostics', id: tu.id, file: abs, errors: f.errors, warnings: f.count - f.errors });
        }
      }
    }
    if (!r.isError && ['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'LS', 'Glob', 'Grep'].includes(tu.name)) {
      const fi = this.folderNotes(tu);
      if (fi) notes.push(fi);
    }
    if (post && post.stop) this.hookStop = post.stopReason;
    if (post && post.blocked) notes.push(`[PostToolUse hook] ${post.reason}`);
    for (const c of (post && post.context) || []) notes.push(`[PostToolUse hook] ${c}`);
    if (!notes.length) return r;
    if (typeof r.content === 'string') return { ...r, content: `${r.content}\n\n${notes.join('\n')}` };
    return { ...r, content: [...(r.content || []), { type: 'text', text: notes.join('\n') }] };
  }

  // Before a run: an assistant turn whose tool calls never got results (the app closed or crashed
  // mid-tool) would make every provider reject the conversation. Give those calls a result.
  repairHistory() {
    const msgs = this.messages;
    let fixed = 0;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || m.role !== 'assistant' || !Array.isArray(m.content)) continue;
      const uses = m.content.filter((b) => b && b.type === 'tool_use');
      if (!uses.length) continue;
      const next = msgs[i + 1];
      const nextIsUser = next && next.role === 'user' && Array.isArray(next.content);
      const have = new Set(nextIsUser ? next.content.filter((b) => b && b.type === 'tool_result').map((b) => b.toolUseId) : []);
      const missing = uses.filter((u) => !have.has(u.id));
      if (!missing.length) continue;
      const add = missing.map((u) => ({ type: 'tool_result', toolUseId: u.id, isError: true, content: `This ${u.name} call did not finish: the session was interrupted (Kuro Code closed or the run was stopped) before it returned. Check whether it had any effect before relying on it.` }));
      if (nextIsUser) next.content = [...add, ...next.content];
      else msgs.splice(i + 1, 0, { role: 'user', content: add });
      fixed += missing.length;
    }
    if (fixed) this.emit({ type: 'notice', level: 'info', text: `Repaired ${fixed} tool call${fixed === 1 ? '' : 's'} left unfinished by an interrupted run.` });
    return fixed;
  }

  // Infinite-loop guard: the same tool calls with the same results, turn after turn, will not get
  // anywhere. Warn the model at 3 identical turns in a row and stop the run at 6.
  checkLoop(toolUses, results) {
    const calls = toolUses.filter((t) => !LOOP_EXEMPT.has(t.name));
    if (!calls.length) {
      this.loopState = null;
      return null;
    }
    const sig = calls
      .map((t) => {
        const r = results.find((x) => x && x.toolUseId === t.id);
        const out = r ? (typeof r.content === 'string' ? r.content : JSON.stringify(r.content)) : '';
        return `${t.name}:${stableJson(t.input)}=>${out.length}:${hashText(out)}`;
      })
      .sort()
      .join('|');
    const st = this.loopState && this.loopState.sig === sig ? this.loopState : { sig, count: 0 };
    st.count++;
    this.loopState = st;
    if (st.count >= LOOP_STOP) return 'stop';
    if (st.count >= LOOP_WARN) return 'warn';
    return null;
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
      // The Bash tool's working folder: kept for the session (subagents keep their own).
      getShellCwd: () => (this.isSubagent ? this._shellCwd : this.session.shellCwd) || this.cwd,
      setShellCwd: (d) => {
        if (this.isSubagent) this._shellCwd = d;
        else this.session.shellCwd = d;
      },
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
        this.emit({ type: 'call_usage', provider: this.cfg.id, model: r.guard && r.guard.via === 'fallback' ? r.guard.requested : this.model, usage: r.usage, guard: r.guard || null });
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

  async compact(signal, { continuing, trigger = 'auto', instructions = '' } = {}) {
    if (this.messages.length < 2) return null;
    await this.fireHook('PreCompact', { trigger, custom_instructions: instructions }, { matchValue: trigger });
    this.emit({ type: 'compact_start' });
    const maxChars = Math.min(Math.min(this.contextWindow() * 0.5, 400000) * 3, Math.floor(this.requestLimit() * 0.7));
    let transcript = renderTranscript(this.messages);
    if (transcript.length > maxChars) {
      const head = Math.floor(maxChars * 0.25);
      transcript = transcript.slice(0, head) + '\n\n[... middle of the session omitted ...]\n\n' + transcript.slice(-(maxChars - head));
    }
    const result = await this.callModel(signal, {
      system: COMPACT_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: compactPrompt(transcript, instructions) }] }],
      tools: [],
      effort: 'medium',
      quiet: true,
    });
    const summary = result.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    if (!summary) throw new Error('Compaction produced an empty summary');
    const kept = this.compactionState();
    const tail = continuing ? '\n\nContinue the work from where it left off. Do not ask the user to repeat anything.' : '';
    this.archive.push(...this.messages.map(archiveCopy));
    this.messages = [{ role: 'user', content: [{ type: 'text', text: `This session continues from an earlier conversation that was compacted to save context. Summary of the earlier conversation:\n\n${summary}${kept.text}${tail}` }] }];
    this.readFiles.clear();
    // Folder instruction files shown earlier are gone with the old messages; show them again when needed.
    this.session.instructionFiles.clear();
    this._instructions = null;
    // The files whose current text is carried over count as read, so they can be edited at once.
    for (const [file, mtime] of kept.readFiles) this.readFiles.set(file, mtime);
    this.lastContextTokens = Math.round(summary.length / 4);
    this.addUsage(result.usage);
    this.emit({ type: 'compact_end', summary });
    return summary;
  }

  // What a compaction keeps word for word, beside the model's summary: the todo list, plan mode,
  // every file changed in the session, background commands still running, and the current text of
  // the files worked on last (so the agent can carry on editing them without reading them again).
  compactionState() {
    const parts = [];
    const readFiles = [];
    if (this.todos.length) parts.push(`Current todo list:\n${this.todos.map((t) => `- [${t.status}] ${t.content}`).join('\n')}`);
    if (this.permissionMode === 'plan') parts.push('Plan mode is still on: research only, then present the plan with ExitPlanMode.');
    const EDITS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
    const changed = new Set();
    const recent = [];
    for (const m of [...this.archive, ...this.messages]) {
      if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
      for (const b of m.content) {
        if (!b || b.type !== 'tool_use' || !b.input) continue;
        const p = b.input.file_path || b.input.notebook_path;
        if (!p || typeof p !== 'string') continue;
        const abs = resolvePath(this.cwd, p);
        if (EDITS.has(b.name)) changed.add(abs);
        if (EDITS.has(b.name) || b.name === 'Read') {
          const i = recent.indexOf(abs);
          if (i >= 0) recent.splice(i, 1);
          recent.push(abs);
        }
      }
    }
    const rel = (f) => {
      const r = path.relative(this.cwd, f);
      return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : f;
    };
    if (changed.size) parts.push(`Files changed in this session so far:\n${[...changed].map((f) => `- ${rel(f)}${fs.existsSync(f) ? '' : ' (since deleted)'}`).join('\n')}`);
    let bg = [];
    try {
      bg = shellTools.listBackground().filter((r) => r.running);
    } catch {
      /* none */
    }
    if (bg.length) parts.push(`Background commands still running (read them with BashOutput, stop them with KillShell):\n${bg.map((r) => `- ${r.id}: ${r.command}`).join('\n')}`);
    // Up to 4 of the most recent files, 15,000 characters each and 40,000 in all.
    const shown = [];
    let total = 0;
    for (const f of recent.reverse()) {
      if (shown.length >= 4) break;
      let st;
      try {
        st = fs.statSync(f);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size > 15000 || total + st.size > 40000) continue;
      if (this.services.sandboxDir && !permissions.isInsideReal(f, this.services.sandboxDir)) continue;
      if (permissions.sensitivePath(f, { cwd: this.cwd, home: this.home, protectedPaths: this.services.protectedPaths || [] })) continue;
      let text;
      try {
        text = fs.readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      if (text.includes('\u0000')) continue;
      total += text.length;
      readFiles.push([f, st.mtimeMs]);
      const numbered = text.split(/\r?\n/).map((l, i) => `${String(i + 1).padStart(5)}\t${l}`).join('\n');
      shown.push(`<file path="${f}">\n${numbered}\n</file>`);
    }
    if (shown.length) parts.push(`Current text of the files worked on most recently (already read; no need to read them again before editing):\n${shown.join('\n')}`);
    return { text: parts.length ? `\n\n${parts.join('\n\n')}` : '', readFiles };
  }

  // Where the context goes: system prompt parts, tools, conversation and instruction files.
  contextReport() {
    this.buildTools();
    const est = (s) => Math.ceil(String(s || '').length / 4);
    const sys = this.systemPrompt();
    const ins = this.instructionFiles();
    const mem = this.services.memory && !this.isSubagent ? this.services.memory.text(this.cwd) : '';
    const skills = (this.skills || []).map((s) => `${s.name}: ${s.description || ''}`).join('\n');
    const toolDefs = this.toolDefs || [];
    const mcpDefs = toolDefs.filter((t) => /^mcp__/.test(t.name));
    const builtinDefs = toolDefs.filter((t) => !/^mcp__/.test(t.name));
    let msgTokens = 0;
    let toolResultTokens = 0;
    let images = 0;
    for (const m of this.messages) {
      for (const b of Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]) {
        if (!b) continue;
        if (b.type === 'image') images++;
        const t = b.type === 'text' ? est(b.text) : b.type === 'tool_result' ? est(typeof b.content === 'string' ? b.content : JSON.stringify(b.content)) : b.type === 'tool_use' ? est(JSON.stringify(b.input)) : b.type === 'thinking' ? est(b.thinking) : 0;
        msgTokens += t;
        if (b.type === 'tool_result') toolResultTokens += t;
      }
    }
    const insTokens = ins.reduce((n, f) => n + est(f.text), 0);
    const parts = [
      { id: 'system', label: 'System prompt', tokens: Math.max(0, est(sys) - insTokens - est(mem) - est(skills)) },
      { id: 'instructions', label: 'Instruction files', tokens: insTokens },
      { id: 'memory', label: 'Project memory', tokens: est(mem) },
      { id: 'skills', label: 'Skill list', tokens: est(skills) },
      { id: 'tools', label: `Built-in tools (${builtinDefs.length})`, tokens: est(JSON.stringify(builtinDefs)) },
      { id: 'mcp', label: `MCP tools (${mcpDefs.length})`, tokens: est(JSON.stringify(mcpDefs)) },
      { id: 'messages', label: 'Conversation', tokens: msgTokens - toolResultTokens },
      { id: 'toolResults', label: 'Tool results', tokens: toolResultTokens },
    ];
    const total = parts.reduce((n, p) => n + p.tokens, 0);
    return {
      window: this.contextWindow(),
      total,
      lastMeasured: this.lastContextTokens || null,
      parts,
      images,
      messages: this.messages.length,
      compactions: this.messages[0] && Array.isArray(this.messages[0].content) && /^This session continues from an earlier conversation/.test((this.messages[0].content[0] || {}).text || '') ? true : false,
      instructionFiles: ins.map((f) => ({ file: f.file, label: f.label, tokens: est(f.text), imports: f.imports || [] })),
    };
  }

  addUsage(u) {
    if (!u) return;
    this.totalUsage.input += u.input || 0;
    this.totalUsage.output += u.output || 0;
  }

  // ---------------------------------------------------------------- loop
  async run(userBlocks, { signal, turnId, sessionStart } = {}) {
    this.running = true;
    this.completed = null;
    this.signal = signal;
    this.loopState = null;
    this.todosTouched = false;
    this.hookStop = null;
    this._rules = null;
    this._instructions = null;
    this.buildTools();
    this.repairHistory();
    // Background tasks that finished between runs report at the start of the next one.
    if (this.hasTaskNotices()) userBlocks = [...(userBlocks || []), ...this.takeTaskNotices()];
    if (!this.isSubagent && userBlocks && userBlocks.length) {
      const extra = [];
      const start = sessionStart || (this.messages.length === 0 ? 'startup' : null);
      if (start) {
        const ss = await this.fireHook('SessionStart', { source: start }, { matchValue: start });
        if (ss && ss.context.length) extra.push({ type: 'text', text: `<session-start-hook>\n${ss.context.join('\n')}\n</session-start-hook>` });
      }
      const prompt = userBlocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const ups = await this.fireHook('UserPromptSubmit', { prompt });
      if (ups && (ups.blocked || ups.stop)) {
        const why = ups.reason || ups.stopReason || 'A UserPromptSubmit hook blocked this message.';
        this.emit({ type: 'notice', level: 'warn', text: `Message not sent: ${why}` });
        this.running = false;
        return { text: '', stopReason: 'hook_blocked', turns: 0, elapsed: 0, usage: this.totalUsage };
      }
      if (ups && ups.context.length) extra.push({ type: 'text', text: `<user-prompt-submit-hook>\n${ups.context.join('\n')}\n</user-prompt-submit-hook>` });
      if (extra.length) userBlocks = [...userBlocks, ...extra];
    }
    if (userBlocks && userBlocks.length) {
      const last = this.messages[this.messages.length - 1];
      // Right after a repair the history ends with tool results: the new message joins that turn.
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content.length && last.content.every((b) => b && b.type === 'tool_result')) {
        last.content = [...last.content, ...userBlocks];
        if (turnId) last.turnId = turnId;
      } else this.messages.push(turnId ? { role: 'user', content: userBlocks, turnId } : { role: 'user', content: userBlocks });
    }
    const profile = this.profile;
    const maxTurns = this.maxTurnsOverride || (this.isSubagent ? Math.min(profile.maxTurns, 150) : profile.maxTurns);
    const started = Date.now();
    const limitMs = this.autonomous ? (this.settings.ultracodeHours || 8) * 3600 * 1000 : Infinity;
    let turns = 0;
    let nudges = 0;
    let cutoffs = 0;
    let todoChecked = false;
    let stopHookRuns = 0;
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
        if (result.stopReason !== 'max_tokens') cutoffs = 0;
        if (!toolUses.length) {
          if (result.stopReason === 'max_tokens') {
            // A reply that keeps hitting the limit would continue forever.
            if (++cutoffs > MAX_CUTOFFS) {
              this.emit({ type: 'notice', level: 'warn', text: `Stopped: the reply hit the output limit ${MAX_CUTOFFS} times in a row. Ask for a shorter answer or split the task.` });
              stopReason = 'max_tokens';
              break;
            }
            this.messages.push({ role: 'user', content: [{ type: 'text', text: 'Your last response was cut off by the output token limit. Continue exactly where you left off.' }] });
            continue;
          }
          if (this.pendingInjections.length || this.hasTaskNotices()) {
            this.messages.push({ role: 'user', content: [...this.takeInjections(), ...this.takeTaskNotices()] });
            continue;
          }
          // Ultracode: nothing left to do itself while its background subagents work. Wait for them.
          if (this.autonomous && !this.completed && this.runningTasks().length) {
            await this.waitForTasks(signal, started + limitMs);
            if (this.pendingInjections.length || this.hasTaskNotices()) this.messages.push({ role: 'user', content: [...this.takeInjections(), ...this.takeTaskNotices()] });
            else if (!(signal && signal.aborted) && Date.now() - started < limitMs) this.messages.push({ role: 'user', content: [{ type: 'text', text: '[Ultracode] Your background subagents are no longer running. Check on them with TaskOutput if you need to, and carry on.' }] });
            continue;
          }
          // Completion check: the agent said it was done but its own todo list (updated during this
          // run) still has open items. Ask once to finish them or explain why it is stopping.
          if (!this.autonomous && !this.isSubagent && this.todosTouched && !todoChecked && this.permissionMode !== 'plan') {
            const open = this.todos.filter((t) => t.status !== 'completed');
            if (open.length) {
              todoChecked = true;
              this.emit({ type: 'notice', level: 'info', text: `${open.length} todo item${open.length === 1 ? ' is' : 's are'} still open - checking with the agent before finishing.` });
              this.messages.push({
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: `[Kuro Code] You ended your turn, but your todo list still has open items:\n${open.map((t) => `- [${t.status}] ${t.content}`).join('\n')}\nIf they still need doing, do them now and verify the result. If they are no longer needed, update the list with TodoWrite. If you are stopping on purpose (for example to wait for the user), say so in one line and end your turn.`,
                  },
                ],
              });
              continue;
            }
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
          // Stop / SubagentStop hooks can send the agent back to work, with their reason as the message.
          const stopEvent = this.isSubagent ? 'SubagentStop' : 'Stop';
          if (stopHookRuns < MAX_STOP_HOOK_CONTINUES) {
            const st = await this.fireHook(stopEvent, { stop_hook_active: stopHookRuns > 0, last_assistant_message: truncateMiddle(text || '', 4000) });
            if (st && st.blocked && !st.stop) {
              stopHookRuns++;
              this.emit({ type: 'notice', level: 'info', text: `A ${stopEvent} hook asked the agent to keep going.` });
              this.messages.push({ role: 'user', content: [{ type: 'text', text: `[${stopEvent} hook] ${st.reason}` }] });
              continue;
            }
          }
          stopReason = 'end';
          break;
        }
        nudges = 0;
        const results = await this.executeTools(toolUses, { truncated: result.stopReason === 'max_tokens', signal });
        const content = results.map((r) => {
          if (!r || !r.cancelled) return r;
          const { cancelled, ...rest } = r;
          return rest;
        });
        const loop = this.checkLoop(toolUses, results);
        if (loop === 'warn') {
          this.emit({ type: 'notice', level: 'warn', text: 'The agent is repeating the same action with the same result. Asking it to change approach.' });
          content.push({ type: 'text', text: `[Kuro Code] You have made the same tool call(s) ${this.loopState.count} times in a row and got the same result each time. Repeating it will not help: change your approach, or stop and explain the problem to the user.` });
        }
        if (this.pendingInjections.length) content.push(...this.takeInjections());
        content.push(...this.takeTaskNotices());
        this.messages.push({ role: 'user', content });
        if (this.hookStop) {
          this.emit({ type: 'notice', level: 'warn', text: `Stopped by a hook: ${this.hookStop}` });
          stopReason = 'hook_stop';
          break;
        }
        if (loop === 'stop') {
          this.emit({ type: 'notice', level: 'warn', text: `Stopped: the agent repeated the same action ${this.loopState.count} times in a row without getting anywhere. Send a message to steer it.` });
          stopReason = 'loop';
          break;
        }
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
    'Create or update your todo list for the current task. The user sees it as a card and follows your progress on it, so send it before you start working and again each time a step starts or finishes. Send the full list every time. Use it for any task with three or more steps; keep exactly one item in_progress and mark items completed as soon as they are done. Keep each item to a short phrase of at most eight words.',
  input_schema: {
    type: 'object',
    properties: {
      intro: { type: 'string', description: 'One short sentence telling the user what you are about to do. Shown above the list.' },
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
    ctx.agent.todosTouched = true;
    ctx.agent.emit({ type: 'todos', todos });
    const c = (s) => todos.filter((t) => t.status === s).length;
    return { content: `Todo list updated: ${c('completed')} completed, ${c('in_progress')} in progress, ${c('pending')} pending. Keep it current as you work.${splitReminder(ctx.agent, todos)}` };
  },
};

// Models tend to work through a long plan one step at a time. With subagents on, the first plan with
// several open steps comes back with a reminder to hand the independent ones to them.
function splitReminder(agent, todos) {
  const open = todos.filter((t) => t.status !== 'completed').length;
  if (agent.isSubagent || agent.permissionMode === 'plan' || agent.splitAsked || agent.usedTask || open < SPLIT_FROM || !agent.findTool('Task')) return '';
  agent.splitAsked = true;
  return `\n[Kuro Code] This plan has ${open} open steps. Decide now which of them do not depend on each other, and start those together: one Task call per part, all in your next message, each with its own files and everything it needs to know. If something must be settled first, do that, then start them. If every step really depends on the one before, carry on yourself.`;
}

function makeTaskTool(agentDefs, { background = false, skills = [], picked = false } = {}) {
  const fallback = agentDefs.some((a) => a.name === 'general-purpose') || !agentDefs.length ? 'general-purpose' : agentDefs[0].name;
  const list = agentDefs.map((a) => `- ${a.name}: ${a.description}`).join('\n');
  const properties = {
    description: { type: 'string', description: 'Three-to-five word summary of the task' },
    prompt: { type: 'string', description: 'Full instructions for the subagent' },
    subagent_type: { type: 'string', description: `Which subagent type to use (default ${fallback})` },
    model: { type: 'string', description: "Optional model for this subagent: a model id, or a short name such as sonnet, opus or haiku where the provider has one. Default: the subagent type's model, else yours." },
    isolation: { type: 'string', enum: ['worktree'], description: 'worktree: run it in its own git worktree (a separate checkout of the last commit on a new branch), so its edits cannot clash with yours or other subagents\'. Your uncommitted changes are not in it. If it changes nothing the worktree is removed; otherwise you get its path and branch to review and merge.' },
  };
  if (skills.length) {
    properties.skills = {
      type: 'array',
      items: { type: 'string', ...(picked ? { enum: skills.map((s) => s.name) } : {}) },
      description: `Skills loaded for the subagent before it starts, by name: ${picked ? 'the user picked these for subagents, so name every one that fits its part' : 'any that fit its part'}.`,
    };
  }
  if (background) {
    properties.run_in_background = {
      type: 'boolean',
      description: 'Start the subagent and return at once with a task id, so you can keep working. You are told when it finishes. TaskOutput reads its output, SendMessage sends it a message, TaskStop stops it.',
    };
  }
  return {
    name: 'Task',
    readOnly: true,
    meta: true,
    concurrent: true,
    description:
      'Launch a subagent to handle a self-contained task autonomously, with its own fresh context. Use it for broad code searches, research, or independent pieces of work. ' +
      'Several Task calls in one response run in parallel. The subagent cannot see this conversation, so give it a complete, specific prompt and say what it should report back. ' +
      (background ? 'Set run_in_background for long work you do not need to wait for. ' : '') +
      'A finished subagent can be continued, with its context, through SendMessage and its task id. ' +
      `Available subagent types:\n${list}`,
    input_schema: { type: 'object', properties, required: ['description', 'prompt'] },
    summarize: (i) => `${i.subagent_type || 'general-purpose'}: ${i.description}${i.run_in_background ? ' (background)' : ''}`,
    async run(input, ctx) {
      const parent = ctx.agent;
      const ext = parent.services.extensions;
      if (!parent.subagents.on) return { isError: true, content: 'The user turned subagents off. Do this part yourself.' };
      const def = (ext && ext.findAgent(input.subagent_type || fallback, parent.cwd)) || null;
      if (input.subagent_type && !def) return { isError: true, content: `Unknown subagent type "${input.subagent_type}".` };
      const allowed = parent.agentChoices || [];
      if (def && allowed.length && !allowed.some((a) => a.name === def.name)) return { isError: true, content: `The user did not pick the subagent "${def.name}" for this session. Use one of: ${allowed.map((a) => a.name).join(', ')}.` };
      const { loaded, error: skillError } = loadTaskSkills(parent, input.skills);
      if (skillError) return { isError: true, content: skillError };
      parent.usedTask = true;
      const { child, notes, effort } = parent.spawnChild(def, input);
      const type = (def && def.name) || 'general-purpose';
      const id = `task-${++taskSeq}`;
      let worktree = null;
      if ((input.isolation || (def && def.isolation)) === 'worktree') {
        try {
          const base = (await gitTools.git(['rev-parse', 'HEAD'], parent.cwd)).stdout.trim();
          if (!base) throw new Error('this folder is not a git repository with commits');
          worktree = await gitTools.createWorktree(parent.cwd, `${id}-${gitTools.slug(input.description).slice(0, 30)}`, { base });
          worktree.baseCommit = base;
        } catch (e) {
          return { isError: true, content: `Could not give the subagent its own worktree: ${e.message}. Run it without isolation, or commit first.` };
        }
        child.cwd = worktree.path;
      }
      const rec = { id, description: input.description, type, agent: child, parentId: parent.id, background: !!(background && input.run_in_background), waiters: [], toolUseId: ctx.toolUseId, worktree };
      parent.session.tasks.set(id, rec);
      for (const n of notes) parent.emit({ type: 'notice', level: 'info', text: `Subagent "${input.description}": ${n}.` });
      parent.emit({ type: 'subagent_start', toolUseId: ctx.toolUseId, childId: child.id, description: input.description, subagentType: type, model: child.model, effort, mode: child.permissionMode, background: rec.background, taskId: id, worktree: worktree && worktree.branch, skills: loaded.map((s) => s.name) });
      const brief = [...loaded.map((s) => ({ type: 'text', text: skillText(s) })), { type: 'text', text: input.prompt }];
      const noteText = notes.length ? `\nNote: ${notes.join('; ')}.` : '';
      if (rec.background) {
        parent.runTask(rec, brief);
        return { content: `Started background task ${id} (${type}, ${child.model}). Keep working; you will be told when it finishes. Read its output with TaskOutput, message it with SendMessage, stop it with TaskStop.${noteText}` };
      }
      // In the foreground the call waits for the subagent; stopping the call stops it.
      const onAbort = () => rec.ac && rec.ac.abort();
      if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
      await parent.runTask(rec, brief);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
      parent.addUsage(child.totalUsage);
      if (rec.status === 'failed') return { isError: true, content: `Subagent failed: ${rec.error}` };
      if (rec.status === 'stopped') return { isError: true, content: 'The subagent was stopped before it finished.' };
      return { content: `${rec.result || '(the subagent finished without a report)'}\n\n[subagent ${id}: ${rec.turns} turns, ${Math.round((rec.ended - rec.started) / 1000)}s. Continue it with SendMessage if needed.]${worktreeText(rec)}${noteText}` };
    },
  };
}

// The skills named in a Task call. Only picked ones when the user picked some, and never one a
// permission rule denies.
function loadTaskSkills(parent, wanted) {
  const loaded = [];
  const ext = parent.services.extensions;
  for (const n of Array.isArray(wanted) ? wanted : []) {
    const s = ext && ext.findSkill(n, parent.cwd);
    if (!s) return { loaded, error: `No skill named "${n}".` };
    if (parent.pickedSkills.length && !parent.pickedSkills.some((p) => p.name === s.name)) return { loaded, error: `The user did not pick the skill "${s.name}" for subagents. Use: ${parent.pickedSkills.map((p) => p.name).join(', ')}.` };
    const rule = permissions.evaluate({ toolName: 'Skill', input: { skill: s.name }, rules: parent.rules, cwd: parent.cwd, home: parent.home, resolve: resolvePath }).decision;
    if (rule === 'deny') return { loaded, error: `A permission rule blocks the skill "${s.name}".` };
    if (rule === 'ask') return { loaded, error: `The skill "${s.name}" needs the user's approval first: leave it out here and tell the subagent to load it with the Skill tool.` };
    if (!loaded.some((x) => x.name === s.name)) loaded.push(s);
  }
  return { loaded };
}

const skillText = (s) => `<skill name="${s.name}">\nBase directory for this skill: ${s.dir}\n(Files referenced by this skill are relative to that directory.)\n\n${s.body.trim()}\n</skill>`;

function findTask(ctx, id) {
  const tasks = ctx.agent.session.tasks;
  const rec = tasks.get(String(id || ''));
  if (rec) return { rec };
  return { error: `No task "${id}". Tasks in this session: ${[...tasks.values()].map((t) => `${t.id} (${t.status})`).join(', ') || 'none'}.` };
}

function lastAssistantText(agent) {
  for (let i = agent.messages.length - 1; i >= 0; i--) {
    const m = agent.messages[i];
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const t = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    if (t) return t;
  }
  return '';
}

function taskStatusText(rec) {
  const secs = Math.round(((rec.ended || Date.now()) - rec.started) / 1000);
  const head = `Task ${rec.id} ("${rec.description}", ${rec.type}): ${rec.status}${rec.status === 'stopped' && rec.stoppedByUser ? ' by the user' : ''}, ${secs}s${rec.turns ? `, ${rec.turns} turns` : ''}.`;
  if (rec.status === 'running') {
    const todos = rec.agent.todos.length ? `\nIts todo list:\n${rec.agent.todos.map((t) => `- [${t.status}] ${t.content}`).join('\n')}` : '';
    const last = lastAssistantText(rec.agent);
    return `${head}${todos}${last ? `\nLatest from it:\n${truncateMiddle(last, 4000)}` : ''}`;
  }
  if (rec.status === 'failed') return `${head}\nError: ${rec.error}${worktreeText(rec)}`;
  return `${head}\n${rec.status === 'stopped' ? 'Output before it was stopped' : 'Result'}:\n${truncateMiddle(rec.result || lastAssistantText(rec.agent) || '(no report)', 30000)}${worktreeText(rec)}`;
}

function worktreeText(rec) {
  const wt = rec.worktree;
  if (!wt) return '';
  if (wt.removed) return '\n[It worked in its own worktree and changed nothing, so the worktree was removed.]';
  if (wt.error) return `\n[It worked in the worktree ${wt.path} (branch ${wt.branch}); checking it failed: ${wt.error}]`;
  return `\n[Its changes are NOT in your folder. It worked in the git worktree ${wt.path} on branch ${wt.branch}: ${wt.commits} commit${wt.commits === 1 ? '' : 's'}, ${wt.dirty} uncommitted file${wt.dirty === 1 ? '' : 's'}. Review them (git -C "${wt.path}" status / diff / log), then merge the branch or copy what you need, and remove the worktree when done (git worktree remove "${wt.path}").]`;
}

function taskNoticeText(rec) {
  return `[Kuro Code] <task-notification>\nBackground task ${rec.id} finished.\n${taskStatusText(rec)}\n</task-notification>`;
}

const TaskOutput = {
  name: 'TaskOutput',
  readOnly: true,
  meta: true,
  concurrent: true,
  description: 'Status and output of a subagent task (from Task). For a running background task it waits up to timeout_ms for it to finish, unless block is false.',
  input_schema: {
    type: 'object',
    properties: {
      task_id: { type: 'string' },
      block: { type: 'boolean', description: 'Wait for a running task to finish (default true)' },
      timeout_ms: { type: 'number', description: 'Longest wait, up to 600000 (default 60000)' },
    },
    required: ['task_id'],
  },
  summarize: (i) => i.task_id,
  async run(input, ctx) {
    const { rec, error } = findTask(ctx, input.task_id);
    if (error) return { isError: true, content: error };
    if (rec.status === 'running' && input.block !== false) {
      const ms = Math.min(Math.max(Number(input.timeout_ms) || 60000, 500), 600000);
      await new Promise((resolve) => {
        const t = setTimeout(finish, ms);
        function finish() {
          clearTimeout(t);
          resolve();
        }
        rec.waiters.push(finish);
        if (ctx.signal) ctx.signal.addEventListener('abort', finish, { once: true });
      });
    }
    return { content: taskStatusText(rec) };
  },
};

const TaskStop = {
  name: 'TaskStop',
  readOnly: true,
  meta: true,
  description: 'Stop a running background subagent task.',
  input_schema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
  summarize: (i) => i.task_id,
  async run(input, ctx) {
    const { rec, error } = findTask(ctx, input.task_id);
    if (error) return { isError: true, content: error };
    if (rec.status !== 'running') return { content: `Task ${rec.id} is not running (${rec.status}).` };
    rec.silent = true;
    rec.ac.abort();
    await rec.promise;
    return { content: `Stopped task ${rec.id}.` };
  },
};

const SendMessage = {
  name: 'SendMessage',
  readOnly: true,
  meta: true,
  description:
    'Send a message to a subagent task by its id. A running one reads it at its next step. A finished one continues with its whole context and your message, in the background; you are told when it finishes.',
  input_schema: { type: 'object', properties: { to: { type: 'string', description: 'Task id, such as task-3' }, message: { type: 'string' } }, required: ['to', 'message'] },
  summarize: (i) => `${i.to}: ${String(i.message || '').slice(0, 60)}`,
  async run(input, ctx) {
    const { rec, error } = findTask(ctx, input.to);
    if (error) return { isError: true, content: error };
    const msg = String(input.message || '').trim();
    if (!msg) return { isError: true, content: 'The message is empty.' };
    if (rec.status === 'running') {
      rec.agent.inject(msg, null, 'parent');
      return { content: `Sent to ${rec.id}; it reads it at its next step.` };
    }
    const parent = ctx.agent;
    const was = rec.status === 'completed' ? 'finished' : rec.status === 'failed' ? 'failed' : 'stopped';
    rec.background = true;
    parent.emit({ type: 'subagent_start', toolUseId: ctx.toolUseId, childId: rec.agent.id, description: rec.description, subagentType: rec.type, model: rec.agent.model, effort: rec.agent.effort, background: true, taskId: rec.id, resumed: true });
    parent.runTask(rec, [{ type: 'text', text: `<message from="the agent that started you">\n${msg}\n</message>` }]);
    return { content: `Task ${rec.id} had ${was}; it is continuing with your message in the background. You will be told when it finishes.` };
  },
};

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
    const picked = ctx.agent.isSubagent && ctx.agent.pickedSkills;
    if (picked && picked.length && !picked.some((p) => p.name === s.name)) return { isError: true, content: `The user picked which skills subagents use, and "${s.name}" is not one of them. Use: ${picked.map((p) => p.name).join(', ')}.` };
    ctx.agent.emit({ type: 'skill_loaded', name: s.name });
    return { content: `${skillText(s)}${input.args ? `\n\nArguments: ${input.args}` : ''}` };
  },
};

// Models send this in several shapes (one bare question, a list, options as text, as objects or as
// JSON inside a string). All become [{ question, header, options: [{ label, description }], multiSelect }].
function readQuestions(input) {
  const parse = (v) => {
    if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) return v;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  return (Array.isArray(input.questions) ? input.questions : [input])
    .map(parse)
    .map((q) => (typeof q === 'string' ? { question: q } : q || {}))
    .map((q) => {
      const options = parse(q.options);
      const seen = new Set();
      return {
        question: str(q.question, 1000),
        header: str(q.header, 24),
        options: (Array.isArray(options) ? options : [])
          .map((o) => (o && typeof o === 'object' ? { label: str(o.label || o.value || o.title, 160), description: str(o.description, 400) } : { label: str(o, 160), description: '' }))
          .filter((o) => o.label && !seen.has(o.label) && seen.add(o.label))
          .slice(0, 6),
        multiSelect: q.multiSelect === true,
      };
    })
    .filter((q) => q.question)
    .slice(0, 4);
}

const AskUser = {
  name: 'AskUser',
  meta: true,
  description:
    'Ask the user one to four questions and wait for the answers. They pop up as a card with your options as buttons, and the user can always type their own answer or skip, so do not add an "Other" option. ' +
    'Use it when the decision is really theirs and changes what you do next: a request that can be read in different ways, approaches with different trade-offs, a preference only they know. Ask before you start building, not halfway, and put related questions in one call. ' +
    'Do not ask what the code or a sensible default can tell you, and do not ask for permission to run a tool: approvals handle that. If you recommend an option, put it first and end its label with "(Recommended)".',
  input_schema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        description: 'One to four questions',
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'The full question. It must make sense on its own.' },
            header: { type: 'string', description: 'A one- or two-word label, such as "Database"' },
            options: {
              type: 'array',
              description: 'Two to four different choices',
              items: { type: 'object', properties: { label: { type: 'string', description: 'The choice, in one to five words' }, description: { type: 'string', description: 'What choosing it means' } }, required: ['label'] },
            },
            multiSelect: { type: 'boolean', description: 'True if several options can be chosen together' },
          },
          required: ['question', 'options'],
        },
      },
    },
    // "questions" is not marked required: run() also accepts one bare question, and explains what is missing.
  },
  summarize: (i) => readQuestions(i).map((q) => q.question).join(' · '),
  async run(input, ctx) {
    const questions = readQuestions(input);
    if (!questions.length) return { isError: true, content: 'AskUser needs at least one question: { "questions": [{ "question": "...", "options": [{ "label": "..." }] }] }' };
    ctx.agent.fireHook('Notification', { message: `Kuro Code has a question: ${questions[0].question.slice(0, 200)}`, notification_type: 'question' });
    const r = await ctx.agent.hooks.askUser({ agentId: ctx.agent.id, toolUseId: ctx.toolUseId, questions });
    if (typeof r === 'string' && r.trim()) return { content: `The user answered: ${r}` };
    if (r && r.message) return { content: `Instead of picking an answer, the user wrote:\n${r.message}` };
    const answers = (r && r.answers) || [];
    const said = questions.map((q, i) => [...((answers[i] && answers[i].selected) || []), answers[i] && answers[i].other].filter(Boolean).join(', '));
    if (!said.some(Boolean)) return { content: 'The user skipped the question. Make the most sensible choice yourself, say which you chose, and carry on.' };
    return { content: `The user answered:\n${questions.map((q, i) => `- ${q.question}\n  ${said[i] || '(skipped: choose for them)'}`).join('\n')}` };
  },
};

// Plan mode: the agent researches, then hands its plan to the user. Approving it ends plan mode
// and the agent carries the plan out in the same run; otherwise it revises the plan.
const ExitPlanMode = {
  name: 'ExitPlanMode',
  meta: true,
  description:
    'Plan mode only: present your finished implementation plan to the user for approval. Call it once you have researched enough to propose a concrete plan. ' +
    'If the user approves, plan mode ends and you carry out the plan right away. If they ask for changes, revise the plan and call this again.',
  input_schema: {
    type: 'object',
    properties: { plan: { type: 'string', description: 'The plan in Markdown: the steps, the files you will change, and how you will verify the result' } },
    required: ['plan'],
  },
  summarize: () => 'plan ready for review',
  async run(input, ctx) {
    const a = ctx.agent;
    if (a.permissionMode !== 'plan') return { content: 'Plan mode is already off. Go ahead with the work.' };
    const decision = await untilAborted(
      a.hooks.requestApproval({ agentId: a.id, agentLabel: a.label, toolUseId: ctx.toolUseId, toolName: 'ExitPlanMode', input: { plan: String(input.plan || '') }, summary: 'Plan ready for review', preview: null, kind: 'plan' }),
      ctx.signal,
    );
    if (ctx.signal.aborted) return { isError: true, content: 'Stopped before the plan was reviewed.' };
    if (!decision || decision.decision === 'deny') {
      const fb = decision && decision.feedback ? ` Their feedback: ${decision.feedback}` : '';
      a.emit({ type: 'plan_review', approved: false, feedback: (decision && decision.feedback) || '' });
      return { content: `The user has not approved the plan.${fb}\nStay in plan mode: revise the plan (research more if needed) and call ExitPlanMode again, or answer their question.` };
    }
    const mode = ['acceptEdits', 'ask', 'auto'].includes(decision.mode) ? decision.mode : 'ask';
    a.approvedPlan = String(input.plan || '');
    a.emit({ type: 'plan_review', approved: true, mode });
    a.setPermissionMode(mode, 'plan_approved');
    return { content: `The user approved the plan. Plan mode is off (permission mode: ${mode}). Carry out the plan now: track the steps with TodoWrite and verify the result when you are done.` };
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
    const busy = ctx.agent.runningTasks();
    if (busy.length) {
      return { isError: true, content: `These subagents are still working:\n${busy.map((t) => `- ${t.id}: ${t.description}`).join('\n')}\nWait for their reports (TaskOutput) and check their work, or stop them with TaskStop, before calling TaskComplete.` };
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

// Resolves with the promise's value, or with null as soon as the signal aborts.
function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) resolve(null);
        else reject(e);
      },
    );
  });
}

function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`)
    .join(',')}}`;
}

function hashText(s) {
  return require('crypto').createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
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

module.exports = { Agent, renderTranscript, isTransient, isTooLarge, stableJson, untilAborted };
