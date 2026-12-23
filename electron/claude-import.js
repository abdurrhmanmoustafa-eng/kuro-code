'use strict';
// Copies Claude Code's saved sessions into Kuro Code. Claude Code's own files are only ever read.
//
// Claude Code keeps one .jsonl file per session in ~/.claude/projects/<project>/. Records form a tree
// (each names its parent), so a rewound conversation leaves dead branches behind: only the branch
// that ends at the newest message is copied. What came before the last compaction goes to the
// archive, which is shown in the chat but not sent to the model, as in Kuro Code's own sessions.
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const PREFIX = 'cc-'; // a copied session's id is this plus Claude Code's own id
const MAX_LIVE = 30000; // characters kept of one tool result
const MAX_ARCHIVE = 6000;
const CONTINUES = 'This session continues from an earlier conversation'; // shown as a compaction card

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

// [{ id, file, size, mtime }], one per session, newest first.
function findSessions(dir = claudeDir()) {
  const root = path.join(dir, 'projects');
  const found = new Map();
  let projects = [];
  try {
    projects = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  for (const d of projects) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, d.name));
    } catch {
      continue;
    }
    for (const n of names) {
      const m = /^([\w-]+)\.jsonl$/.exec(n);
      if (!m || n.startsWith('agent-')) continue; // agent-*: a subagent's own log
      const file = path.join(root, d.name, n);
      try {
        const st = fs.statSync(file);
        const old = found.get(m[1]);
        if (st.size && (!old || st.mtimeMs > old.mtime)) found.set(m[1], { id: m[1], file, size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch {
        /* gone since it was listed */
      }
    }
  }
  return [...found.values()].sort((a, b) => b.mtime - a.mtime);
}

const cut = (s, max) => (s.length > max ? `${s.slice(0, max)}\n[cut: ${s.length - max} more characters]` : s);

function resultText(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).map((b) => (b.type === 'text' ? b.text : b.type === 'tool_reference' ? `Loaded tool ${b.tool_name}` : `[${b.type}]`)).join('\n');
}

// What the person typed, without the notes Claude Code adds around it. '' when nothing is left.
function typedText(raw) {
  let t = String(raw || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  const cmd = /<command-name>\/?([^<]*)<\/command-name>/.exec(t);
  if (cmd) return `/${cmd[1].trim()} ${((/<command-args>([\s\S]*?)<\/command-args>/.exec(t) || [])[1] || '').trim()}`.trim();
  t = t.replace(/<(local-command-(?:stdout|stderr|caveat))>[\s\S]*?<\/\1>/g, '');
  return /^\s*\[Request interrupted by user/.test(t) ? '' : t.trim();
}

function userBlocks(r) {
  const content = typeof r.message.content === 'string' ? [{ type: 'text', text: r.message.content }] : r.message.content || [];
  const out = [];
  const person = !r.isMeta && !(r.origin && r.origin.kind && r.origin.kind !== 'human');
  for (const b of content) {
    if (b.type === 'tool_result') out.push({ type: 'tool_result', toolUseId: b.tool_use_id, isError: !!b.is_error, content: cut(resultText(b.content), MAX_LIVE) });
    else if (b.type === 'text') {
      const t = typedText(b.text);
      // "[Kuro Code]" notes reach the model but are not shown as something the person said.
      if (t) out.push({ type: 'text', text: person ? t : `[Kuro Code] A note Claude Code added:\n${cut(t, MAX_LIVE)}` });
    } else if (b.type === 'image' && b.source && b.source.type === 'base64') out.push({ type: 'image', mediaType: b.source.media_type, data: b.source.data, name: 'image' });
    else if (b.type === 'document') out.push({ type: 'text', text: `[Kuro Code] A document was attached here${b.title ? `: ${b.title}` : ''}.` });
  }
  return out;
}

const assistantBlocks = (r) =>
  (Array.isArray(r.message.content) ? r.message.content : [])
    .map((b) => {
      if (b.type === 'text' && b.text) return { type: 'text', text: b.text };
      if (b.type === 'thinking' && b.thinking) return { type: 'thinking', thinking: b.thinking };
      if (b.type === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input && typeof b.input === 'object' ? b.input : {} };
      return null;
    })
    .filter(Boolean);

// The uuids on the branch that ends at the newest message.
function liveBranch(nodes, byId) {
  const live = new Set();
  let n = nodes.length - 1;
  while (n >= 0 && !nodes[n].kind) n--;
  while (n >= 0 && !live.has(nodes[n].uuid)) {
    live.add(nodes[n].uuid);
    const up = nodes[n].parent;
    if (!up) break;
    n = byId.has(up) ? byId.get(up) : n - 1; // a parent that was never written: carry on in file order
  }
  // Tools that ran at the same time hang off different records of one reply; keep them together.
  const replies = new Set(nodes.filter((x) => x.kind === 'assistant' && live.has(x.uuid)).map((x) => x.reply));
  return (x) => live.has(x.uuid) || (x.kind === 'assistant' && replies.has(x.reply));
}

// Turns the kept records into Kuro Code messages. Each tool result goes right after its call, where
// every provider needs it; a result whose call is missing is left out.
function toMessages(nodes) {
  const out = [];
  const calls = new Map(); // tool call id -> its assistant message
  let reply = null;
  let current = null;
  for (const n of nodes) {
    if (n.kind === 'assistant') {
      if (!n.blocks.length) continue;
      if (!current || reply !== n.reply) out.push((current = { role: 'assistant', content: [] }));
      reply = n.reply;
      current.content.push(...n.blocks);
      for (const b of n.blocks) if (b.type === 'tool_use') calls.set(b.id, current);
      continue;
    }
    for (const b of n.blocks) {
      const from = b.type === 'tool_result' && calls.get(b.toolUseId);
      if (!from) continue;
      calls.delete(b.toolUseId);
      const at = out.lastIndexOf(from) + 1;
      if (out[at] && out[at].results) out[at].content.push(b);
      else out.splice(at, 0, { role: 'user', results: true, content: [b] });
    }
    const rest = n.blocks.filter((b) => b.type !== 'tool_result');
    if (rest.length) {
      out.push({ role: 'user', content: rest });
      current = null;
    }
  }
  return out.map(({ results, ...m }) => m);
}

const forArchive = (m) => ({
  role: m.role,
  archived: true,
  content: m.content.filter((b) => b.type !== 'image').map((b) => (b.type === 'tool_result' ? { ...b, content: cut(b.content, MAX_ARCHIVE) } : b)),
});

// Reads one session file. Returns null when there is no conversation in it.
async function readSession({ id, file, mtime }) {
  const nodes = [];
  const byId = new Map();
  const titles = {};
  let cwd = null;
  let moved = null;
  let first = 0;
  let last = 0;
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    // Most of a file is bookkeeping, some of it in very long lines. Skip it without parsing.
    if (!/"uuid":"|"type":"(custom-title|ai-title|summary|relocated)"/.test(line)) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue; // the last line of a session that is being written right now
    }
    if (r.type === 'custom-title') titles.custom = r.customTitle;
    else if (r.type === 'ai-title') titles.ai = r.aiTitle;
    else if (r.type === 'summary') titles.summary = r.summary;
    else if (r.type === 'relocated') moved = r.relocatedCwd || moved;
    if (!r.uuid || r.isSidechain || byId.has(r.uuid)) continue;
    const node = { uuid: r.uuid, parent: r.parentUuid || r.logicalParentUuid || null };
    const talk = (r.type === 'user' || r.type === 'assistant') && r.message;
    if (talk) {
      cwd = cwd || r.cwd || null;
      const at = Date.parse(r.timestamp) || 0;
      first = first || at;
      last = Math.max(last, at);
    }
    if (r.type === 'user' && talk) {
      node.kind = 'user';
      if (r.isCompactSummary) {
        node.summary = true;
        node.blocks = [{ type: 'text', text: `${CONTINUES}. Claude Code's summary of it:\n\n${resultText(r.message.content)}` }];
      } else node.blocks = userBlocks(r);
    } else if (r.type === 'assistant' && talk && !r.isApiErrorMessage) {
      node.kind = 'assistant';
      node.reply = r.message.id || r.uuid;
      node.blocks = assistantBlocks(r);
    }
    byId.set(r.uuid, nodes.length);
    nodes.push(node);
  }
  const keep = liveBranch(nodes, byId);
  // Results of tools that ran together may sit off the branch too: keep any that answers a kept call.
  const kept = nodes.filter(keep);
  const callIds = new Set(kept.flatMap((n) => (n.kind === 'assistant' ? n.blocks.filter((b) => b.type === 'tool_use').map((b) => b.id) : [])));
  const talk = nodes.filter((n) => n.kind && (keep(n) || (n.kind === 'user' && n.blocks.some((b) => b.type === 'tool_result' && callIds.has(b.toolUseId)))));
  let split = 0;
  talk.forEach((n, i) => n.summary && (split = i));
  const archive = toMessages(talk.slice(0, split)).map(forArchive).filter((m) => m.content.length);
  const messages = toMessages(talk.slice(split));
  const said = [...archive, ...messages].filter((m) => m.role === 'user').flatMap((m) => m.content).find((b) => b.type === 'text' && !/^\[(Kuro Code|K3 Labs)\]/.test(b.text) && !b.text.startsWith(CONTINUES));
  if (!said && !messages.some((m) => m.role === 'assistant')) return null;
  const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
  const title = clean(titles.custom) || clean(titles.ai) || clean(titles.summary) || clean(said && said.text) || 'Claude Code session';
  const size = messages.reduce((n, m) => n + m.content.reduce((k, b) => k + (b.type === 'image' ? 6000 : JSON.stringify(b).length), 0), 0);
  return {
    id: PREFIX + id,
    title: title.length > 80 ? `${title.slice(0, 79)}…` : title,
    titleSource: 'user', // kept as it is, not rewritten from the next message
    projectDir: moved || cwd,
    createdAt: first || mtime,
    updatedAt: last || mtime,
    archive,
    messages,
    todos: [],
    usage: { input: 0, output: 0 },
    contextTokens: Math.round(size / 4), // so a long one is compacted before its first new reply
    importedFrom: 'claude-code',
  };
}

class ClaudeImport {
  constructor({ store, dir, isBusy = () => false, onChange = () => {} }) {
    Object.assign(this, { store, dir, isBusy, onChange });
    this.ledgerFile = path.join(store.dir, 'claude-import.json');
    this.progress = null;
  }

  // Claude Code session id -> { size, mtime, updatedAt } as last copied.
  ledger() {
    try {
      return JSON.parse(fs.readFileSync(this.ledgerFile, 'utf8'));
    } catch {
      return {};
    }
  }

  // Sessions to copy now: new ones, and ones that grew in Claude Code since. A copy that was
  // continued, renamed or deleted in Kuro Code is left as the person made it.
  pending() {
    const ledger = this.ledger();
    const here = new Map(this.store.index().map((s) => [s.id, s]));
    const all = findSessions(this.dir);
    const todo = all.filter((f) => {
      const had = ledger[f.id];
      if (!had) return true;
      if (had.size === f.size && had.mtime === f.mtime) return false;
      if (had.empty) return true;
      const copy = here.get(PREFIX + f.id);
      return !!copy && copy.updatedAt === had.updatedAt && !this.isBusy(copy.id);
    });
    return { all, todo };
  }

  status() {
    const { all, todo } = this.pending();
    return { found: all.length, waiting: todo.length, copied: this.store.index().filter((s) => s.id.startsWith(PREFIX)).length, progress: this.progress };
  }

  run(fields) {
    if (!this.running) this.running = this.copy(fields).finally(() => (this.running = null));
    return this.running;
  }

  async copy(fields) {
    const { todo } = this.pending();
    const ledger = this.ledger();
    const out = { added: 0, updated: 0, empty: 0, failed: 0 };
    try {
      for (const [i, f] of todo.entries()) {
        this.progress = { done: i, total: todo.length };
        this.onChange(this.progress);
        try {
          const s = await readSession(f);
          if (s) {
            const old = this.store.index().find((x) => x.id === s.id);
            // It may have been opened and continued while its file was being read.
            if (old && (this.isBusy(s.id) || (ledger[f.id] && old.updatedAt !== ledger[f.id].updatedAt))) continue;
            this.store.saveSession({ ...fields, ...s }, { keepTime: true });
            out[old ? 'updated' : 'added']++;
          } else out.empty++;
          ledger[f.id] = { size: f.size, mtime: f.mtime, ...(s ? { updatedAt: s.updatedAt } : { empty: true }) };
          fs.writeFileSync(this.ledgerFile, JSON.stringify(ledger));
        } catch {
          out.failed++;
        }
      }
    } finally {
      this.progress = null;
      this.onChange(null, out);
    }
    return out;
  }
}

module.exports = { ClaudeImport, findSessions, readSession, claudeDir };
