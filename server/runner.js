'use strict';
// Runs prompts and workflows with Kuro Code's own agent, on behalf of one person.
//
// A run can read and change files in the shared folder and nothing else: no commands, no web, no
// paths outside it (services.sandboxDir in the agent). Runs that may change files go one at a time.
const fs = require('fs');
const { Agent } = require('../electron/agent/agent');
const { worst, RANK } = require('../electron/agent/guard');
const { redact } = require('../electron/agent/guard/redact');
const { ApiError } = require('./net');
const { text, plural, SHARED } = require('./workspace');
const { newId } = require('./crypto');

const FILE_TOOLS = ['Read', 'Write', 'Edit', 'MultiEdit', 'LS', 'Glob', 'Grep'];
const MAX_RUN_MS = 30 * 60 * 1000;
const MAX_TURNS = 40;
const MAX_WAITING = 20;
const KEEP_FILE = 60000; // characters kept of each file, before and after
const KEEP_OUTPUT = 200000;
const ENDED = { done: 'finished', failed: 'failed', cancelled: 'was stopped' };
const RESULT = { running: 'ok', done: 'ok', failed: 'failed', cancelled: 'cancelled' };

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n)}\n[... cut at ${n.toLocaleString('en-US')} characters]` : s || '');

class Runner {
  constructor({ workspace, filesDir, send }) {
    Object.assign(this, { ws: workspace, db: workspace.db, filesDir, send });
    fs.mkdirSync(filesDir, { recursive: true });
    this.active = new Map(); // run id -> { ac, text, step }
    this.queue = []; // runs waiting for the shared folder
    this.filesBusy = false;
    this.lastKeyOwner = null;
    // Runs cut off by a restart would otherwise look busy for ever.
    for (const r of this.db.all('runs', "WHERE status IN ('queued', 'running')")) {
      this.db.update('runs', 'id', r.id, { status: 'failed', error: 'The server restarted before this finished.', finished_at: Date.now() });
      this.ws.record({ by: r.requested_by, as: r.executed_as, action: 'run.failed', target: r.id, summary: `"${r.title}" was cut off by a server restart`, result: 'failed' });
    }
  }

  // ---------------------------------------------------------------- reading
  // The short form goes to lists and live updates; the full form, with file contents, to one open run.
  view(run, full = false) {
    if (full) return { ...run, live: (this.active.get(run.id) || {}).text || '' };
    return {
      ...run,
      prompt: clip(run.prompt, 300),
      output: clip(run.output, 400),
      steps: run.steps.map(({ name, status }) => ({ name, status })),
      files: run.files.map(({ path, change, step }) => ({ path, change, step })),
    };
  }

  get(id) {
    const r = this.db.get('runs', 'WHERE id = ?', String(id || ''));
    if (!r) throw new ApiError(404, 'That run does not exist.');
    return r;
  }

  list({ before, limit } = {}) {
    return this.db.all('runs', 'WHERE created_at < ? ORDER BY created_at DESC LIMIT ?', Number(before) || Number.MAX_SAFE_INTEGER, Math.min(200, Math.max(1, Number(limit) || 50))).map((r) => this.view(r));
  }

  save(run, patch) {
    Object.assign(run, patch);
    this.db.update('runs', 'id', run.id, patch);
    this.send('run', this.view(run));
  }

  // ---------------------------------------------------------------- starting
  async start(requester, body) {
    const runAs = this.ws.user(body.runAs || requester.id);
    const workflow = body.workflowId ? this.ws.workflow(body.workflowId) : null;
    const input = text(body.prompt, 'The prompt', { max: 50000, required: !workflow });
    const title = workflow ? workflow.name : input.split('\n')[0].slice(0, 80);
    let owner;
    let provider;
    try {
      owner = this.ws.keyOwner({ keyMode: body.keyMode, requester, runAs });
      provider = await this.ws.providerFor(owner);
      if (this.queue.length >= MAX_WAITING) throw new ApiError(429, 'Too many runs are waiting. Let some finish first.');
    } catch (e) {
      this.ws.record({ by: requester.id, as: runAs.id, action: 'run.refused', summary: `Could not start "${title}": ${redact(e.message)}`, result: 'denied' });
      throw e;
    }
    const run = {
      id: newId(),
      title,
      prompt: input,
      workflow_id: workflow ? workflow.id : null,
      requested_by: requester.id,
      executed_as: runAs.id,
      key_mode: body.keyMode,
      source: 'workspace',
      files_access: body.files === false ? 0 : 1,
      model: provider.model,
      host: new URL(provider.cfg.baseURL).host,
      status: 'queued',
      error: null,
      output: '',
      steps: this.stepsFor(workflow, input),
      files: [],
      filter_status: 'unknown',
      filter_notes: [],
      tokens_in: 0,
      tokens_out: 0,
      created_at: Date.now(),
      started_at: null,
      finished_at: null,
    };
    this.db.insert('runs', run);
    this.lastKeyOwner = owner;
    this.active.set(run.id, { ac: new AbortController(), text: '', step: 0 });
    this.ws.record({
      by: requester.id,
      as: runAs.id,
      action: 'run.started',
      target: run.id,
      summary: `${workflow ? 'Started the workflow' : 'Sent'} "${title}"`,
      detail: { keyMode: run.key_mode, model: run.model, files: !!run.files_access },
    });
    this.send('run', this.view(run));
    const job = () => this.execute(run, provider, { requester, runAs });
    if (run.files_access) {
      this.queue.push({ run, job });
      this.next();
    } else job();
    return this.view(run);
  }

  // {{input}} in a workflow's prompts is replaced with what was typed for this run. If no prompt has
  // a place for it, it goes with the first step.
  stepsFor(workflow, input) {
    const step = (name, prompt) => ({ name, prompt, status: 'queued', output: '', actions: [] });
    if (!workflow) return [step('Prompt', input)];
    const slot = /\{\{\s*input\s*\}\}/gi;
    const hasSlot = workflow.steps.some((s) => s.prompt.search(slot) >= 0);
    const steps = workflow.steps.map((s) => step(s.name, s.prompt.replace(slot, () => input || '(nothing given)')));
    if (input && !hasSlot) steps[0].prompt += `\n\nDetails for this run:\n${input}`;
    return steps;
  }

  next() {
    if (this.filesBusy) return;
    const n = this.queue.shift();
    if (!n) return;
    this.filesBusy = true;
    n.job().finally(() => {
      this.filesBusy = false;
      this.next();
    });
  }

  cancel(by, id) {
    const run = this.get(id);
    const a = this.active.get(run.id);
    if (!a) throw new ApiError(409, 'That run is not going any more.');
    a.cancelledBy = by.id;
    a.ac.abort();
    const waiting = this.queue.findIndex((q) => q.run.id === run.id);
    if (waiting >= 0) this.finish(this.queue.splice(waiting, 1)[0].run, 'cancelled', null);
  }

  // ---------------------------------------------------------------- one run
  async execute(run, { cfg, model }, people) {
    const a = this.active.get(run.id);
    const timer = setTimeout(() => {
      a.timedOut = true;
      a.ac.abort();
    }, MAX_RUN_MS);
    this.save(run, { status: 'running', started_at: Date.now() });
    let status = 'done';
    let error = null;
    try {
      // One agent for the whole run, so each step sees the work of the ones before it.
      const agent = this.agentFor(run, { cfg, model }, people);
      for (let i = 0; i < run.steps.length; i++) {
        const step = run.steps[i];
        a.step = i;
        a.text = '';
        Object.assign(step, { status: 'running', started_at: Date.now() });
        this.save(run, { steps: run.steps });
        const r = await agent.run([{ type: 'text', text: step.prompt }], { signal: a.ac.signal });
        step.output = clip(r.text, KEEP_OUTPUT);
        if (a.ac.signal.aborted) throw new Error('Stopped');
        if (r.stopReason === 'refusal') throw new Error('The model declined this request.');
        if (r.stopReason === 'max_turns') throw new Error(`Stopped after ${MAX_TURNS} rounds without finishing.`);
        Object.assign(step, { status: 'done', finished_at: Date.now() });
      }
    } catch (e) {
      status = a.cancelledBy ? 'cancelled' : 'failed';
      error = a.cancelledBy ? null : a.timedOut ? 'Stopped after 30 minutes.' : redact(e.message, cfg.apiKey);
      const step = run.steps[a.step];
      Object.assign(step, { status, finished_at: Date.now(), output: step.output || clip(a.text, KEEP_OUTPUT) });
    } finally {
      clearTimeout(timer);
    }
    this.finish(run, status, error);
  }

  finish(run, status, error) {
    const a = this.active.get(run.id);
    this.active.delete(run.id);
    for (const s of run.steps) if (s.status === 'queued') s.status = 'skipped';
    const last = [...run.steps].reverse().find((s) => s.output);
    this.save(run, { status, error, output: last ? last.output : '', steps: run.steps, files: run.files, finished_at: Date.now() });
    this.ws.record({
      by: a.cancelledBy || run.requested_by,
      as: run.executed_as,
      action: `run.${status}`,
      target: run.id,
      summary: this.endSummary(run, status, error),
      result: RESULT[status],
      detail: { files: run.files.map((f) => f.path).slice(0, 50), filter: run.filter_status, keyMode: run.key_mode, tokens: run.tokens_in + run.tokens_out, ms: run.started_at ? run.finished_at - run.started_at : 0 },
    });
  }

  endSummary(run, status, error, where = '') {
    const n = run.files.length;
    return `"${run.title}" ${ENDED[status]}${where}${n ? `, ${plural(n, 'file')} changed` : ''}${error ? `: ${error}` : ''}`;
  }

  agentFor(run, { cfg, model }, { requester, runAs }) {
    const a = this.active.get(run.id);
    return new Agent({
      cwd: this.filesDir,
      cfg,
      model,
      effort: 'medium',
      permissionMode: 'acceptEdits',
      maxTurns: MAX_TURNS,
      maxRetries: 4,
      agentDef: { tools: run.files_access ? FILE_TOOLS : [] },
      settings: { webSearch: false, claudeCompat: false, permissions: { allow: [], deny: [], ask: [] } },
      services: { sandboxDir: this.filesDir, userHome: this.filesDir },
      appendSystemPrompt: [
        `You are working in a workspace shared by a small team. ${requester.name} asked for this${requester.id !== runAs.id ? ` on behalf of ${runAs.name}` : ''}.`,
        run.files_access
          ? 'The working directory is the shared folder. You can read and edit files in it. You cannot run commands or open web pages here, so say how to run or test things instead of trying to.'
          : 'You have no file access in this run: answer in text.',
        'No one can answer questions while you work. Make a sensible choice, say which, and carry on.',
      ].join('\n'),
      hooks: {
        emit: (e) => this.onAgentEvent(run, a, e),
        requestApproval: async () => ({ decision: 'deny', by: 'policy', feedback: 'That is not allowed in the shared workspace.' }),
        askUser: async () => 'No one is available to answer. Make the most reasonable choice and say which you chose.',
      },
    });
  }

  onAgentEvent(run, a, e) {
    const step = run.steps[a.step];
    switch (e.type) {
      case 'text_delta':
        a.text = a.newTurn ? e.text : a.text + e.text;
        a.newTurn = false;
        return this.stream(run, a);
      case 'assistant_start':
      case 'turn_reset':
        a.newTurn = true; // the last text stays on screen until the next one starts
        return undefined;
      case 'retry':
        if (e.state === 'waiting') this.send('run.note', { id: run.id, text: `The provider had a problem, trying again (${e.attempt} of ${e.max}): ${redact(e.error)}` });
        return undefined;
      case 'tool_start':
        if (step.actions.length < 300) step.actions.push({ id: e.id, tool: e.name, text: redact(e.summary).slice(0, 200) });
        return undefined;
      case 'tool_end': {
        const act = step.actions.find((x) => x.id === e.id);
        if (act && e.isError) act.failed = true;
        if (!e.isError && e.display && e.display.type === 'diff') this.trackFile(run, a.step, e.display);
        return this.save(run, { steps: run.steps, files: run.files });
      }
      case 'call_usage':
        return this.trackCall(run, e);
      default:
        return undefined;
    }
  }

  trackCall(run, { usage, guard }) {
    const filter = worst({ status: run.filter_status, notes: run.filter_notes }, guard);
    this.save(run, {
      tokens_in: run.tokens_in + ((usage && usage.input) || 0),
      tokens_out: run.tokens_out + ((usage && usage.output) || 0),
      filter_status: filter.status,
      filter_notes: filter.notes,
    });
  }

  trackFile(run, step, d) {
    const path = d.file.replace(/\\/g, '/');
    const f = run.files.find((x) => x.path === path);
    if (f) Object.assign(f, { after: clip(d.newText, KEEP_FILE), step });
    else run.files.push({ path, change: d.oldText ? 'changed' : 'created', step, before: clip(d.oldText, KEEP_FILE), after: clip(d.newText, KEEP_FILE) });
  }

  // Live text, at most about 8 times a second.
  stream(run, a) {
    if (a.timer) return;
    a.timer = setTimeout(() => {
      a.timer = null;
      if (this.active.has(run.id)) this.send('run.text', { id: run.id, step: a.step, text: a.text });
    }, 120);
  }

  // ---------------------------------------------------------------- runs from someone's own Kuro Code
  // The desktop app can share what its owner runs there. It reports the start, then the end.
  report(user, body) {
    const id = text(body.id, 'The run id', { max: 64 });
    if (!/^[\w-]{8,64}$/.test(id)) throw new ApiError(400, 'The run id is not valid.');
    const old = this.db.get('runs', 'WHERE id = ?', id);
    if (old && (old.source !== 'app' || old.requested_by !== user.id)) throw new ApiError(403, 'That run belongs to someone else.');
    const now = Date.now();
    const status = Object.hasOwn(RESULT, body.status) ? body.status : 'running';
    const str = (v, n) => redact(typeof v === 'string' ? v : '').slice(0, n);
    const list = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
    const count = (v) => Math.max(0, Math.round(Number(v) || 0));
    const output = str(body.output, 100000);
    const row = {
      title: str(body.title, 80) || 'A session in Kuro Code',
      prompt: str(body.prompt, 20000),
      status,
      error: str(body.error, 500) || null,
      output,
      model: str(body.model, 120),
      host: str(body.host, 200),
      files: list(body.files, 200).map((f) => ({ path: str(f && f.path, 300), change: f && f.change === 'created' ? 'created' : 'changed', step: 0 })),
      steps: [{ name: 'In their own Kuro Code', status, output, actions: [] }],
      filter_status: Object.hasOwn(RANK, body.filterStatus) ? body.filterStatus : 'unknown',
      filter_notes: list(body.filterNotes, 20).map((n) => str(n, 300)),
      tokens_in: count(body.tokensIn),
      tokens_out: count(body.tokensOut),
      finished_at: status === 'running' ? null : now,
    };
    if (old) this.db.update('runs', 'id', id, row);
    else this.db.insert('runs', { id, ...row, workflow_id: null, requested_by: user.id, executed_as: user.id, key_mode: 'app', source: 'app', files_access: 1, created_at: now, started_at: now });
    const ended = status !== 'running' && (!old || old.status === 'running');
    if (!old || ended) {
      const where = ' in their own Kuro Code';
      this.ws.record({
        by: user.id,
        action: `run.${ended ? status : 'started'}`,
        target: id,
        summary: ended ? this.endSummary(row, status, null, where) : `Started "${row.title}"${where}`,
        result: RESULT[status],
        detail: { files: row.files.map((f) => f.path).slice(0, 50), filter: row.filter_status, keyMode: 'app' },
      });
    }
    const run = this.view(this.get(id));
    this.send('run', run);
    return run;
  }

  // ---------------------------------------------------------------- model filter
  // What the filter checks at startup and for "Check now": the last key used, else the shared one,
  // else any saved key.
  async filterTarget() {
    const owners = [this.lastKeyOwner, SHARED, ...this.db.all('api_keys', 'ORDER BY updated_at DESC').map((k) => k.owner)].filter(Boolean);
    for (const o of owners) {
      const p = await this.ws.providerFor(o).catch(() => null);
      if (p) return p;
    }
    return null;
  }

  stopAll() {
    for (const a of this.active.values()) a.ac.abort();
  }
}

module.exports = { Runner };
