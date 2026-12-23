// Chat view state. Views are mutable objects updated by agent events (fast
// for streaming); the App re-renders on a throttled tick.

let seq = 0;
const uid = () => `i${++seq}`;

// Tells this window's own messages apart from ones sent from the desktop or a phone.
export const CLIENT_ID = Math.random().toString(36).slice(2, 10);

export function newView(id = null, fields = {}) {
  const items = [];
  return {
    id,
    items,
    agents: { main: { items, current: null } },
    tools: {},
    retries: {},
    sessionCost: 0,
    todayCost: null,
    memoryTick: 0,
    todos: [],
    running: false,
    startedAt: 0,
    turn: 0,
    contextTokens: 0,
    contextWindow: 0,
    totalInput: 0,
    totalOutput: 0,
    lastText: '',
    ...fields,
  };
}

function agentOf(view, agentId) {
  return view.agents[agentId || 'main'] || view.agents.main;
}

export function summarizeInput(name, input = {}) {
  if (!input || typeof input !== 'object') return '';
  return input.file_path || input.command || input.pattern || input.url || input.path || input.skill || input.description || (input.questions && input.questions[0] && input.questions[0].question) || input.question || (input.todos ? `${input.todos.length} items` : '') || '';
}

// Apply one agent event to a view.
export function applyEvent(view, e) {
  const ag = agentOf(view, e.agentId);
  switch (e.type) {
    case 'model_changed':
      if (e.fallback) view.items.push({ kind: 'notice', id: uid(), level: 'warn', backup: true, text: `${e.from} kept failing, so Kuro Code switched to your backup model, ${e.model}. It tries ${e.from} again in a few minutes.` });
      else if (e.restored) view.items.push({ kind: 'notice', id: uid(), level: 'info', text: `Trying your main model, ${e.model}, again.` });
      else view.items.push({ kind: 'notice', id: uid(), level: 'info', text: `Switched to ${e.model}. It takes over from the next step.` });
      view.activeModel = e.model;
      break;
    case 'cost':
      if (e.sessionCost != null) view.sessionCost = e.sessionCost;
      view.todayCost = e.todayCost;
      if (!e.priced) view.unpricedModel = e.model;
      break;
    case 'memory':
      view.memoryTick = (view.memoryTick || 0) + 1;
      break;
    case 'run_start':
      view.running = true;
      view.startedAt = Date.now();
      view.turn = 0;
      view.effort = e.effort;
      view.lastText = '';
      view.activeModel = e.model;
      for (const it of view.items) if (it.kind === 'user' && it.queued) it.queued = false;
      // the message that started this run gets the run's id, so it can be rewound to later
      if (e.turnId) {
        for (let i = view.items.length - 1; i >= 0; i--) {
          const it = view.items[i];
          if (it.kind === 'user') {
            if (!it.turnId) it.turnId = e.turnId;
            break;
          }
        }
      }
      break;
    case 'assistant_start': {
      const item = { kind: 'assistant', id: uid(), agentId: e.agentId, text: '', thinking: '', streaming: true };
      ag.items.push(item);
      ag.current = item;
      if ((e.agentId || 'main') === 'main') view.turn = e.turn || view.turn + 1;
      break;
    }
    case 'text_delta':
    case 'thinking_delta':
    case 'tool_prepare': {
      if (!ag.current) {
        ag.current = { kind: 'assistant', id: uid(), agentId: e.agentId, text: '', thinking: '', streaming: true };
        ag.items.push(ag.current);
      }
      if (e.type === 'text_delta') ag.current.text += e.text;
      else if (e.type === 'thinking_delta') ag.current.thinking += e.text;
      else ag.current.preparing = e.name;
      break;
    }
    case 'server_tool':
      if (ag.current) ag.current.preparing = e.name === 'web_search' ? 'Searching the web' : e.name;
      break;
    case 'turn_reset':
      if (ag.current) {
        ag.current.text = '';
        ag.current.thinking = '';
      }
      break;
    case 'assistant_end':
      if (ag.current) {
        ag.current.streaming = false;
        ag.current.preparing = null;
        if (!ag.current.text.trim() && !ag.current.thinking.trim()) {
          const idx = ag.items.indexOf(ag.current);
          if (idx >= 0) ag.items.splice(idx, 1);
        } else if ((e.agentId || 'main') === 'main' && ag.current.text.trim()) view.lastText = ag.current.text;
      }
      ag.current = null;
      break;
    case 'tool_start': {
      const item = { kind: 'tool', id: e.id, agentId: e.agentId, name: e.name, input: e.input, summary: e.summary || summarizeInput(e.name, e.input), status: 'running', output: '', progress: '', startedAt: Date.now() };
      ag.items.push(item);
      view.tools[e.id] = item;
      break;
    }
    case 'tool_progress': {
      const t = view.tools[e.id];
      if (t) t.progress = (t.progress + e.chunk).slice(-6000);
      break;
    }
    case 'tool_end': {
      const t = view.tools[e.id];
      if (t) {
        t.status = e.cancelled ? 'cancelled' : e.denied ? 'denied' : e.isError ? 'error' : 'done';
        t.output = e.output;
        t.display = e.display;
        if (e.images) t.images = e.images;
        t.ms = Date.now() - t.startedAt;
      }
      break;
    }
    case 'subagent_start': {
      const t = view.tools[e.toolUseId];
      const items = [];
      if (t) {
        t.children = items;
        t.subagent = { description: e.description, type: e.subagentType, model: e.model, effort: e.effort, mode: e.mode, status: 'running', background: !!e.background, taskId: e.taskId, worktree: e.worktree || null, skills: e.skills || [] };
      }
      view.agents[e.childId] = { items, current: null, background: !!e.background };
      if (e.background) (view.bgAgents || (view.bgAgents = new Set())).add(e.childId);
      break;
    }
    case 'diagnostics': {
      const t = view.tools[e.id];
      if (t) t.diagnostics = { errors: e.errors, warnings: e.warnings };
      break;
    }
    case 'subagent_end': {
      for (const t of Object.values(view.tools)) {
        if (t.subagent && view.agents[e.childId] && t.children === view.agents[e.childId].items) {
          t.subagent.status = e.stopReason;
          t.subagent.turns = e.turns;
          if (e.error) t.subagent.error = e.error;
        }
      }
      break;
    }
    case 'approval_request':
      if (view.tools[e.toolUseId]) view.tools[e.toolUseId].waiting = true;
      view.items.push({ kind: e.kind === 'plan' ? 'plan' : 'approval', id: e.requestId, requestId: e.requestId, toolUseId: e.toolUseId, toolName: e.toolName, summary: e.summary, input: e.input, preview: e.preview, risk: e.risk || null, reason: e.reason || null, suggestion: e.suggestion === undefined ? e.toolName : e.suggestion, agentId: e.agentId, agentLabel: e.agentId !== 'main' ? e.agentLabel : null, resolved: false });
      break;
    case 'mode_changed':
      if (e.agentId === 'main') view.mode = e.mode;
      break;
    case 'plan_review':
      break;
    case 'ask_request':
      view.items.push({ kind: 'ask', id: e.requestId, requestId: e.requestId, questions: e.questions || [], resolved: false });
      break;
    case 'request_resolved': {
      const it = view.items.find((x) => x.requestId === e.requestId);
      if (it) {
        it.resolved = true;
        it.response = e.response;
        for (const t of Object.values(view.tools)) t.waiting = false;
      }
      break;
    }
    case 'todos':
      if ((e.agentId || 'main') === 'main') view.todos = e.todos;
      break;
    case 'usage':
      if ((e.agentId || 'main') === 'main') {
        view.contextTokens = e.contextTokens;
        view.contextWindow = e.contextWindow;
        view.totalInput = e.totalInput;
        view.totalOutput = e.totalOutput;
      }
      break;
    // One live line per streak of retries: updated in place, removed when a retry works,
    // left on screen (as an error) only if every retry failed.
    case 'retry': {
      if (!view.retries) view.retries = {};
      let it = view.retries[e.id];
      if (e.state === 'ok') {
        if (it) {
          const list = it.list || ag.items;
          const idx = list.indexOf(it);
          if (idx >= 0) list.splice(idx, 1);
          delete view.retries[e.id];
        }
        break;
      }
      if (!it) {
        it = { kind: 'retry', id: e.id, agentId: e.agentId };
        Object.defineProperty(it, 'list', { value: ag.items, enumerable: false });
        ag.items.push(it);
        view.retries[e.id] = it;
      }
      Object.assign(it, { state: e.state, error: e.error, attempt: e.attempt, max: e.max, until: e.until || it.until || 0 });
      break;
    }
    case 'notice':
      view.items.push({ kind: 'notice', id: uid(), level: e.level || 'info', text: e.text, agentId: e.agentId });
      break;
    case 'user_echo':
      // a message sent from another window (the desktop or a phone) showing this session
      if (e.clientId && e.clientId === CLIENT_ID) break;
      view.items.push({ kind: 'user', id: uid(), text: e.text || '', attachments: e.attachments || [], queued: !!e.queued, queueId: e.queueId || undefined });
      break;
    case 'injected':
      for (const it of view.items) if (it.kind === 'user' && it.queued && (!e.ids || !it.queueId || e.ids.includes(it.queueId))) it.queued = false;
      break;
    case 'btw': {
      const it = view.items.find((x) => x.kind === 'btw' && x.id === e.id);
      if (it) Object.assign(it, { state: e.state, text: e.text != null ? e.text : it.text, error: e.error, note: e.note || '' });
      break;
    }
    case 'compact_start':
      view.compacting = true;
      break;
    case 'compact_end':
      view.compacting = false;
      view.items.push({ kind: 'compact', id: uid(), summary: e.summary });
      break;
    case 'task_complete':
      view.items.push({ kind: 'complete', id: uid(), summary: e.summary });
      break;
    case 'run_end':
      view.running = false;
      view.interrupted = false;
      view.lastStop = e.stopReason;
      view.compacting = false;
      if (e.stopReason === 'aborted') view.items.push({ kind: 'notice', id: uid(), level: 'warn', text: 'Stopped.' });
      for (const a of Object.values(view.agents)) {
        if (a.current) a.current.streaming = false;
        a.current = null;
      }
      {
        // Work of background subagents goes on after the turn ends.
        const bg = (id) => !!id && !!view.bgAgents && [...view.bgAgents].some((b) => id === b || id.startsWith(`${b}>`));
        for (const t of Object.values(view.tools)) if (t.status === 'running' && !bg(t.agentId)) t.status = 'error';
        for (const it of view.items) if ((it.kind === 'approval' || it.kind === 'ask' || it.kind === 'plan') && !it.resolved && !bg(it.agentId)) it.resolved = true;
      }
      if (typeof e.contextTokens === 'number') view.contextTokens = e.contextTokens;
      view.runSummary = { stopReason: e.stopReason, elapsed: e.elapsed, usage: e.usage };
      for (let i = view.items.length - 1; i >= 0; i--) {
        if (view.items[i].kind === 'user') {
          view.items[i].workedMs = (view.items[i].workedMs || 0) + (view.startedAt ? Date.now() - view.startedAt : e.elapsed || 0);
          break;
        }
      }
      break;
    default:
      break;
  }
}

// Rebuild display items from saved session messages.
export function viewFromSession(s) {
  const view = newView(s.id, { todos: s.todos || [], contextTokens: s.contextTokens || 0, sessionCost: s.cost || 0, interrupted: !!s.interrupted });
  const tools = view.tools;
  const kept = new Map();
  for (const img of s.viewedImages || []) kept.set(img.toolUseId, [...(kept.get(img.toolUseId) || []), img]);
  for (const m of [...(s.archive || []), ...(s.messages || [])]) {
    const blocks = m.content || [];
    if (m.role === 'user') {
      for (const b of blocks) {
        if (b.type === 'tool_result' && tools[b.toolUseId]) {
          const t = tools[b.toolUseId];
          t.status = b.isError ? (/stopped this .* call before it finished/.test(textOf(b.content)) ? 'cancelled' : /denied/.test(textOf(b.content)) ? 'denied' : 'error') : 'done';
          t.output = textOf(b.content).slice(0, 6000);
          // Not kept on this computer (a shared session, or one from an older version): what the conversation still holds.
          if (!t.images && Array.isArray(b.content)) t.images = b.content.filter((x) => x.type === 'image' && x.data).map((x) => ({ name: x.name || t.summary || t.name, src: `data:${x.mediaType};base64,${x.data}` }));
          const plan = t.name === 'ExitPlanMode' && view.items.find((x) => x.kind === 'plan' && x.toolUseId === b.toolUseId);
          if (plan) plan.response = { decision: /approved the plan/.test(textOf(b.content)) ? 'allow' : 'deny' };
        }
      }
      const atts = blocks.filter((b) => b.ui === 'attachment' || b.type === 'image' || b.type === 'document');
      const texts = blocks.filter((b) => b.type === 'text' && b.ui !== 'attachment').map((b) => b.text);
      if (texts.length === 1 && /^This session continues from an earlier conversation/.test(texts[0])) {
        // The work before a compaction is still shown from the archive; the summary card marks the spot.
        view.items.push({ kind: 'compact', id: uid(), summary: texts[0] });
        continue;
      }
      if (texts.some((t) => /^\[(Kuro Code|K3 Labs)\] The previous run in this session was interrupted/.test(t))) view.items.push({ kind: 'notice', id: uid(), level: 'info', text: 'Resumed the interrupted run.' });
      const shown = texts.map((t) => t.replace(/^<user-message>The user sent this while you were working:\n([\s\S]*)\n<\/user-message>$/, '$1')).filter((t) => !/^\[Ultracode\]|^\[(Kuro Code|K3 Labs)\]|^Your last response was cut off/.test(t));
      if (shown.length || atts.length) view.items.push({ kind: 'user', id: uid(), text: shown.join('\n\n'), attachments: attachmentsFromBlocks(atts), turnId: m.turnId });
    } else {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const thinking = blocks.filter((b) => b.type === 'thinking').map((b) => b.thinking).join('\n');
      if (text.trim() || thinking.trim()) view.items.push({ kind: 'assistant', id: uid(), agentId: 'main', text, thinking, streaming: false });
      for (const b of blocks) {
        if (b.type !== 'tool_use') continue;
        const t = { kind: 'tool', id: b.id, agentId: 'main', name: b.name, input: b.input, summary: summarizeInput(b.name, b.input), status: s.running ? 'running' : 'done', output: '' };
        if (kept.has(b.id)) t.images = kept.get(b.id);
        view.items.push(t);
        tools[b.id] = t;
        if (b.name === 'TaskComplete') view.items.push({ kind: 'complete', id: uid(), summary: b.input && b.input.summary });
        if (b.name === 'ExitPlanMode') view.items.push({ kind: 'plan', id: uid(), toolUseId: b.id, input: b.input, resolved: true, response: null });
      }
      if (text.trim()) view.lastText = text;
    }
  }
  // a running session can be waiting on you: show those cards so this screen can answer them
  for (const e of s.pendingRequests || []) applyEvent(view, { sessionId: s.id, ...e });
  return view;
}

function textOf(c) {
  if (typeof c === 'string') return c;
  return (c || []).map((x) => (x.type === 'text' ? x.text : `[${x.type}]`)).join('\n');
}

export function attachmentsFromBlocks(blocks) {
  const out = [];
  const seen = new Set();
  for (const b of blocks) {
    const key = b.name || `${b.type}-${out.length}`;
    if (b.type === 'image') {
      out.push({ name: b.name || 'image', kind: 'image', preview: `data:${b.mediaType};base64,${b.data}` });
      seen.add(key);
    } else if (!seen.has(key)) {
      seen.add(key);
      out.push({ name: b.name || 'file', kind: b.type === 'document' ? 'pdf' : 'file' });
    }
  }
  return out.filter((a, i, arr) => !(a.kind !== 'image' && arr.some((x, j) => j !== i && x.kind === 'image' && x.name === a.name)));
}
