import React, { useEffect, useMemo, useRef, useState } from 'react';
import { diffLines } from 'diff';
import {
  FileText, FileDiff, FilePlus, ListTree, Search, SquareTerminal, Globe, ListTodo, Bot, Sparkles, MessageCircleQuestion,
  Flag, Plug, Compass, ChevronRight, ChevronDown, ShieldAlert, TriangleAlert, Info, Archive, CircleDot, Circle, CircleCheck, FileSearch, Square, Check,
  Send, Trash, X, MessageCircle, Undo2, ClipboardCheck, CircleStop, Play, NotebookPen, Files, Braces, GitFork,
} from '../icons.js';
import Markdown from './Markdown.jsx';
import DiffView from './DiffView.jsx';
import TaskCard from './Tasks.jsx';
import { QuestionCard } from './Questions.jsx';
import { Lightbox, Thumbs, imagesOf } from './Images.jsx';

const TOOL_ICONS = {
  Read: FileText, Write: FilePlus, Edit: FileDiff, LS: ListTree, Glob: FileSearch, Grep: Search, Bash: SquareTerminal, BashOutput: SquareTerminal, KillShell: Square,
  WebFetch: Globe, Browser: Compass, TodoWrite: ListTodo, Task: Bot, Skill: Sparkles, AskUser: MessageCircleQuestion, TaskComplete: Flag, ExitPlanMode: ClipboardCheck,
  MultiEdit: Files, NotebookEdit: NotebookPen, LSP: Braces, TaskOutput: Bot, TaskStop: Square, SendMessage: Send, ListMcpResources: Plug, ReadMcpResource: Plug,
};
const TOOL_LABELS = { Read: 'Read', Write: 'Write', Edit: 'Edit', LS: 'List', Glob: 'Find', Grep: 'Search', Bash: 'Run', BashOutput: 'Output', KillShell: 'Stop shell', WebFetch: 'Fetch', Browser: 'Browser', TodoWrite: 'Update plan', Task: 'Subagent', Skill: 'Skill', AskUser: 'Question', TaskComplete: 'Complete', ExitPlanMode: 'Plan', MultiEdit: 'Edit', NotebookEdit: 'Notebook', LSP: 'Code intelligence', TaskOutput: 'Task output', TaskStop: 'Stop task', SendMessage: 'Message subagent', ListMcpResources: 'MCP resources', ReadMcpResource: 'MCP resource' };

function toolIcon(name) {
  if (name.startsWith('mcp__')) return Plug;
  return TOOL_ICONS[name] || SquareTerminal;
}
export function toolLabel(name) {
  if (name.startsWith('mcp__')) {
    const [, server, ...rest] = name.split('__');
    return `${server} · ${rest.join('__')}`;
  }
  return TOOL_LABELS[name] || name;
}
const fmtMs = (ms) => (ms == null ? '' : ms < 1000 ? `${ms}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);
const fmtWorked = (ms) => {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
};

export function Thinking({ text, streaming }) {
  const [open, setOpen] = useState(false);
  if (!text || !text.trim()) return null;
  return (
    <details className="thinking" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className={streaming ? 'shimmer' : ''}>{streaming ? 'Thinking' : 'Thought process'}</span> {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </summary>
      <div className="th-body">{text}</div>
    </details>
  );
}

function AssistantMsg({ item }) {
  return (
    <div className="msg-assistant fade-in">
      <Thinking text={item.thinking} streaming={item.streaming && !item.text} />
      {item.text ? <Markdown text={item.text} /> : null}
      {item.streaming && !item.text && (
        <div className="prep">
          <span className="shimmer">{item.preparing ? `Preparing ${toolLabel(item.preparing)}` : 'Thinking'}</span>
        </div>
      )}
      {item.streaming && item.text && item.preparing && (
        <div className="prep" style={{ marginTop: 6 }}>
          <span className="shimmer">Preparing {toolLabel(item.preparing)}</span>
        </div>
      )}
    </div>
  );
}

function useDiffCounts(d) {
  return useMemo(() => {
    if (!d || d.type !== 'diff') return null;
    let add = 0;
    let del = 0;
    for (const p of diffLines(d.oldText || '', d.newText || '')) {
      const n = p.count || 0;
      if (p.added) add += n;
      else if (p.removed) del += n;
    }
    return { add, del };
  }, [d]);
}

function ToolCard({ item, depth = 0 }) {
  const isTask = item.name === 'Task';
  const [open, setOpen] = useState(isTask);
  const Icon = toolIcon(item.name);
  const counts = useDiffCounts(item.display);
  const { onCancelTool, onImage, sessionId } = React.useContext(ChatActions);
  // An open subagent card shows its images on the steps inside it.
  const pics = open && isTask && item.children ? item.images || [] : imagesOf(item);
  const cls = `tool ${item.status === 'error' ? 'err' : ''} ${item.status === 'denied' || item.status === 'cancelled' ? 'denied' : ''} ${isTask ? 'subagent' : ''}`;
  // Stop just this call (a long command, a stuck subagent); the run carries on without it.
  const canStop = item.status === 'running' && !item.waiting && onCancelTool && !NO_STOP.has(item.name);
  const status =
    item.status === 'running' ? (
      <>
        {item.waiting ? 'awaiting approval' : isTask ? 'working' : ''} <div className="spinner" />
      </>
    ) : item.status === 'error' ? (
      <span className="err-text">failed</span>
    ) : item.status === 'denied' ? (
      <span style={{ color: 'var(--warn)' }}>denied</span>
    ) : item.status === 'cancelled' ? (
      <span style={{ color: 'var(--warn)' }}>stopped</span>
    ) : (
      fmtMs(item.ms)
    );
  const sub = item.subagent;
  return (
    <div className={cls}>
      <div className="tool-head" onClick={() => setOpen(!open)}>
        <span className="tool-icon">
          <Icon size={15} />
        </span>
        <span className="tool-name">{isTask && sub ? sub.description : toolLabel(item.name)}</span>
        {isTask && sub ? (
          <span className="tool-sum">
            <span className="badge">{sub.type}</span>{' '}
            {(sub.skills || []).map((s) => (
              <span key={s} className="badge" title={`Works with the skill ${s}`}>
                <Sparkles size={11} /> {s}
              </span>
            ))}{' '}
            {sub.effort ? <span className="badge">{sub.effort}</span> : null}{' '}
            {sub.worktree ? (
              <span className="badge" title={`Works in its own git worktree, branch ${sub.worktree}`}>
                <GitFork size={11} /> worktree
              </span>
            ) : null}{' '}
            {sub.turns ? `${sub.turns} turns` : ''}
          </span>
        ) : (
          <span className="tool-sum" title={item.summary}>
            {item.summary}
            {counts && (
              <>
                {'  '}
                <span className="add">+{counts.add}</span> <span className="del">-{counts.del}</span>
              </>
            )}
            {item.diagnostics && (item.diagnostics.errors > 0 || item.diagnostics.warnings > 0) && (
              <span className={`badge diag ${item.diagnostics.errors ? 'err' : 'warn'}`} title="Problems the language server found in the file after this change">
                {item.diagnostics.errors ? `${item.diagnostics.errors} error${item.diagnostics.errors === 1 ? '' : 's'}` : `${item.diagnostics.warnings} warning${item.diagnostics.warnings === 1 ? '' : 's'}`}
              </span>
            )}
          </span>
        )}
        <Thumbs images={pics} sessionId={sessionId} onOpen={onImage} />
        <span className="tool-status">{status}</span>
        {canStop && (
          <button
            className="icon-btn tool-stop"
            title={isTask ? 'Stop this subagent' : `Stop this ${toolLabel(item.name).toLowerCase()} call`}
            aria-label="Stop this tool call"
            onClick={(e) => {
              e.stopPropagation();
              onCancelTool(item.id);
            }}
          >
            <CircleStop size={14} />
          </button>
        )}
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </div>
      {open && isTask && item.children && (
        <div className="sub-items">
          {item.children.length === 0 && <div className="tiny">Starting subagent…</div>}
          {item.children.map((c) => (
            <Item key={c.id} item={c} depth={depth + 1} />
          ))}
          {item.status !== 'running' && item.output && (
            <details>
              <summary className="tiny" style={{ cursor: 'pointer' }}>
                Report sent back to the main agent
              </summary>
              <pre className="tool-pre" style={{ marginTop: 6 }}>
                {item.output}
              </pre>
            </details>
          )}
        </div>
      )}
      {open && !isTask && <ToolBody item={item} />}
    </div>
  );
}

function ToolBody({ item }) {
  const d = item.display;
  const input = item.input || {};
  let inputView = null;
  if (item.name === 'Bash') inputView = <pre className="tool-pre">$ {input.command}</pre>;
  else if (item.name === 'TodoWrite') inputView = null;
  else if (!(d && d.type === 'diff') && Object.keys(input).length) inputView = <pre className="tool-pre">{JSON.stringify(input, null, 2).slice(0, 4000)}</pre>;
  const output = item.status === 'running' ? item.progress : item.output;
  return (
    <div className="tool-body">
      {inputView}
      {d && d.type === 'diff' && <DiffView file={d.file} oldText={d.oldText} newText={d.newText} />}
      {item.name === 'TodoWrite' && input.todos ? (
        <ul className="todo-list" style={{ padding: 0 }}>
          {input.todos.map((t, i) => (
            <TodoLine key={i} t={t} />
          ))}
        </ul>
      ) : output ? (
        <>
          <div className="tool-label">{item.status === 'running' ? 'Live output' : 'Result'}</div>
          <pre className={`tool-pre ${item.status === 'error' ? 'err' : ''}`}>{output}</pre>
        </>
      ) : null}
    </div>
  );
}

export function TodoLine({ t }) {
  const Icon = t.status === 'completed' ? CircleCheck : t.status === 'in_progress' ? CircleDot : Circle;
  return (
    <li className={t.status}>
      <Icon size={14} />
      <span>{t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}</span>
    </li>
  );
}

const NO_STOP = new Set(['TodoWrite', 'AskUser', 'ExitPlanMode', 'TaskComplete', 'Memory']);

// Plan mode: the agent's plan, waiting for the user to approve it before anything changes.
function PlanCard({ item, onRespond }) {
  const [feedback, setFeedback] = useState('');
  const plan = (item.input && item.input.plan) || '';
  const answer = (decision, mode) => onRespond(item.requestId, { decision, mode, feedback });
  const r = item.response;
  const state = !item.resolved ? null : r && r.decision === 'deny' ? 'Sent back for changes' : r ? 'Approved' : 'Closed';
  return (
    <div className={`approval plan-card fade-in ${item.resolved ? 'resolved' : ''}`}>
      <h4>
        <ClipboardCheck size={15} />
        <span style={{ flex: 1 }}>{item.resolved ? 'Plan' : 'Plan ready for your review'}</span>
        {state && <span className="badge">{state}</span>}
      </h4>
      {item.resolved ? (
        <details>
          <summary className="tiny" style={{ cursor: 'pointer' }}>
            Show the plan
          </summary>
          <div className="plan-body">
            <Markdown text={plan} />
          </div>
        </details>
      ) : (
        <>
          <div className="plan-body">
            <Markdown text={plan} />
          </div>
          <div className="row">
            <button className="btn primary" onClick={() => answer('allow', 'acceptEdits')} autoFocus>
              <Play size={13} /> Approve, auto-accept edits
            </button>
            <button className="btn" onClick={() => answer('allow', 'ask')}>
              Approve, ask before each change
            </button>
            <button className="btn" onClick={() => answer('deny')}>
              Keep planning
            </button>
          </div>
          <div className="row">
            <input placeholder="What should change in the plan? (Enter sends it back)" value={feedback} onChange={(e) => setFeedback(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && feedback.trim() && answer('deny')} />
          </div>
        </>
      )}
    </div>
  );
}

function ApprovalCard({ item, onRespond }) {
  const [feedback, setFeedback] = useState('');
  const p = item.preview;
  const input = item.input || {};
  const answer = (decision) => onRespond(item.requestId, { decision, feedback });
  const resolvedText = item.response ? (item.response.decision === 'deny' ? 'Denied' : item.response.decision === 'always' ? 'Allowed for this session' : item.response.decision === 'alwaysProject' ? 'Allowed in this project' : 'Allowed') : 'Closed';
  // "Bash(npm run:*)" reads as "npm run commands"
  const sug = item.suggestion;
  const sugLabel = !sug ? null : /^Bash\((.+):\*\)$/.test(sug) ? `\`${sug.replace(/^Bash\((.+):\*\)$/, '$1')}\` commands` : /^WebFetch\(domain:(.+)\)$/.test(sug) ? sug.replace(/^WebFetch\(domain:(.+)\)$/, '$1') : toolLabel(sug);
  const who = item.agentLabel ? `Subagent "${item.agentLabel}"` : 'Kuro Code';
  return (
    <div className={`approval fade-in ${item.resolved ? 'resolved' : ''}`}>
      <h4>
        <ShieldAlert size={15} />
        <span style={{ flex: 1 }}>
          {who} wants to {item.toolName === 'Bash' ? 'run a command' : `use ${toolLabel(item.toolName)}`}
          {item.resolved && item.summary ? <span className="tiny mono"> {item.summary}</span> : null}
        </span>
        {!item.resolved && item.risk && <span className={`risk-badge ${item.risk.level}`}>{item.risk.level} risk</span>}
        {item.resolved && <span className="badge">{resolvedText}</span>}
      </h4>
      {!item.resolved && (
        <>
          {(item.reason || (item.risk && item.risk.reasons && item.risk.reasons.length > 0)) && (
            <div className="approval-why">{item.reason || `This command ${item.risk.reasons.join('; ')}.`}</div>
          )}
          {p && p.type === 'diff' ? (
            <DiffView file={p.file} oldText={p.oldText} newText={p.newText} maxLines={200} />
          ) : item.toolName === 'Bash' ? (
            <pre className="tool-pre">$ {input.command}</pre>
          ) : (
            <pre className="tool-pre">{JSON.stringify(input, null, 2).slice(0, 3000)}</pre>
          )}
          {input.description && <div className="tiny">{input.description}</div>}
          <div className="row">
            <button className="btn primary" onClick={() => answer('allow')} autoFocus>
              Allow
            </button>
            {sug && (
              <button className="btn" onClick={() => answer('always')} title={`Adds the rule ${sug} for this session`}>
                Always allow {sugLabel}
              </button>
            )}
            {sug && item.projectDir !== null && (
              <button className="btn" onClick={() => answer('alwaysProject')} title={`Saves the rule ${sug} for this project (Settings → Permissions)`}>
                Always in this project
              </button>
            )}
            <button className="btn danger" onClick={() => answer('deny')}>
              Deny
            </button>
            <input placeholder="Or tell Kuro Code what to do instead" value={feedback} onChange={(e) => setFeedback(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && answer('deny')} />
          </div>
        </>
      )}
    </div>
  );
}

// Actions for queued messages and /btw cards, passed down without threading props through every card.
const ChatActions = React.createContext({});

function QueuedActions({ item }) {
  const { onQueue } = React.useContext(ChatActions);
  if (!onQueue) return null;
  return (
    <div className="queued-note">
      <span>{item.sendingNow ? 'Sending now…' : 'Queued. Kuro Code reads it at its next step.'}</span>
      <span className="q-actions">
        {!item.sendingNow && (
          <button className="q-btn" title="Send it to the agent right away" onClick={() => onQueue(item, 'now')}>
            <Send size={12} /> Send now
          </button>
        )}
        <button className="q-btn" title="Delete this message before it is sent" onClick={() => onQueue(item, 'remove')}>
          <Trash size={12} /> Delete
        </button>
      </span>
    </div>
  );
}

function RewindButton({ item }) {
  const { onRewind, running } = React.useContext(ChatActions);
  if (!onRewind) return null;
  return (
    <div className="user-actions">
      <button className="q-btn ghost" disabled={running} title={running ? 'Stop the agent to rewind' : 'Undo the file changes from here on and go back to this message'} onClick={() => onRewind(item)}>
        <Undo2 size={12} /> Rewind
      </button>
    </div>
  );
}

function BtwCard({ item }) {
  const { onDismiss } = React.useContext(ChatActions);
  return (
    <div className="btw-card fade-in">
      <div className="btw-head">
        <MessageCircle size={13} /> <span className="btw-label">btw</span> <span className="btw-q">{item.question}</span>
        {onDismiss && (
          <button className="icon-btn sm" title="Dismiss" onClick={() => onDismiss(item)}>
            <X size={13} />
          </button>
        )}
      </div>
      {item.state === 'error' ? (
        <div className="notice error">
          <TriangleAlert size={14} /> <span>{item.error}</span>
        </div>
      ) : item.text ? (
        <Markdown text={item.text} />
      ) : (
        <div className="prep">
          <span className="shimmer">{item.note || 'Thinking'}</span>
        </div>
      )}
      <div className="btw-foot">Side answer. The agent keeps working and doesn't see this.</div>
    </div>
  );
}

function Item({ item, depth, onRespond }) {
  const { onImage } = React.useContext(ChatActions);
  switch (item.kind) {
    case 'btw':
      return <BtwCard item={item} />;
    case 'user':
      return (
        <div className="user-wrap">
        <div className={`msg-user fade-in ${item.queued ? 'queued' : ''}`}>
          {item.attachments && item.attachments.length > 0 && (
            <div className="atts">
              {item.attachments.map((a, i) =>
                a.kind === 'image' && a.preview ? (
                  <button key={i} className="att-img" title={a.name} aria-label={`Open ${a.name}`} onClick={() => onImage && onImage(a)}>
                    <img src={a.preview} alt={a.name} />
                  </button>
                ) : (
                  <span key={i} className="att">
                    <FileText size={14} /> <span className="an">{a.name}</span>
                  </span>
                ),
              )}
            </div>
          )}
          {item.text}
          {item.queued && <QueuedActions item={item} />}
        </div>
          {item.turnId && !item.queued && <RewindButton item={item} />}
        </div>
      );
    case 'assistant':
      return <AssistantMsg item={item} />;
    case 'tool':
      // the plan card shows ExitPlanMode itself
      if (item.name === 'ExitPlanMode') return null;
      return <ToolCard item={item} depth={depth} />;
    case 'approval':
      return <ApprovalCard item={item} onRespond={onRespond} />;
    case 'plan':
      return <PlanCard item={item} onRespond={onRespond} />;
    case 'ask':
      return <QuestionCard item={item} />;
    case 'retry':
      return <RetryNotice item={item} />;
    case 'notice': {
      const Icon = item.level === 'error' || item.level === 'warn' ? TriangleAlert : Info;
      return (
        <div className={`notice ${item.level}`}>
          <Icon size={14} /> <span>{item.text}</span>
        </div>
      );
    }
    case 'compact':
      return (
        <details className="compact-card">
          <summary style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8 }}>
            <Archive size={14} /> Earlier messages were summarized to free up context
          </summary>
          <div style={{ marginTop: 10 }}>
            <Markdown text={item.summary} />
          </div>
        </details>
      );
    case 'complete':
      return (
        <div className="complete-card fade-in">
          <h4>
            <Check size={15} /> Ultracode finished the task
          </h4>
          <Markdown text={item.summary || ''} />
        </div>
      );
    default:
      return null;
  }
}

// The provider had a temporary failure. Counts down to the next try, and turns into an error only
// when every retry has failed.
function RetryNotice({ item }) {
  const [, setNow] = useState(0);
  useEffect(() => {
    if (item.state !== 'waiting') return undefined;
    const t = setInterval(() => setNow((n) => n + 1), 250);
    return () => clearInterval(t);
  }, [item.state, item.until]);
  const left = Math.max(0, Math.ceil(((item.until || 0) - Date.now()) / 1000));
  if (item.state === 'failed') {
    return (
      <div className="notice error retry-line">
        <TriangleAlert size={14} />
        <span>
          {item.error}
          <span className="retry-meta"> · gave up after {item.attempt} {item.attempt === 1 ? 'retry' : 'retries'}</span>
        </span>
      </div>
    );
  }
  return (
    <div className="notice warn retry-line">
      <TriangleAlert size={14} />
      <span>
        {item.error}
        <span className="retry-meta">
          {' '}
          · {item.state === 'retrying' || left === 0 ? 'retrying now' : `retrying in ${left}s`} (retry {item.attempt} of {item.max})
        </span>
      </span>
    </div>
  );
}

// A finished turn folds its steps (tool calls, in-between notes, answered approvals) behind one
// line; the final answer and anything that needs attention stay visible. The live turn is not folded.
function buildBlocks(items, running) {
  const out = [];
  let turn = [];
  let lead = null;
  const flush = (live) => {
    if (!turn.length) return;
    if (live) {
      // The task card and the question card show these two themselves, so their live steps are left out.
      for (const it of turn) if (!['TodoWrite', 'AskUser'].includes(it.name) || it.status === 'error') out.push({ item: it });
      return;
    }
    let finalIdx = -1;
    for (let i = turn.length - 1; i >= 0; i--) {
      const it = turn[i];
      if (it.kind === 'tool') break;
      if (it.kind === 'assistant' && it.text && it.text.trim()) {
        finalIdx = i;
        break;
      }
    }
    // Warnings from along the way (retries that later worked, notes) fold in with the steps;
    // errors and failed retries stay visible.
    const foldable = (it) =>
      it.kind === 'tool' ||
      it.kind === 'assistant' ||
      ((it.kind === 'approval' || it.kind === 'ask') && it.resolved) ||
      (it.kind === 'notice' && it.level !== 'error') ||
      (it.kind === 'retry' && it.state !== 'failed');
    // No final answer after the last step (the run stopped or failed): still show the last thing it said.
    let keep = -1;
    if (finalIdx < 0) {
      for (let i = turn.length - 1; i >= 0; i--) {
        if (turn[i].kind === 'assistant' && turn[i].text && turn[i].text.trim()) {
          keep = i;
          break;
        }
      }
    }
    const steps = new Set(turn.filter((it, i) => (finalIdx < 0 || i < finalIdx) && i !== keep && foldable(it)));
    const tools = [...steps].filter((it) => it.kind === 'tool').length;
    if (!tools) {
      for (const it of turn) out.push({ item: it });
      return;
    }
    const warns = [...steps].filter((it) => (it.kind === 'notice' && it.level !== 'info') || it.kind === 'retry').length;
    out.push({ work: [...steps], tools, warns, ms: lead && lead.workedMs, key: `w-${[...steps][0].id}` });
    for (const it of turn) if (!steps.has(it)) out.push({ item: it });
  };
  for (const it of items) {
    if (it.kind === 'user') {
      flush(false);
      out.push({ item: it });
      lead = it;
      turn = [];
    } else if (it.kind === 'btw') {
      out.push({ item: it });
    } else turn.push(it);
  }
  flush(running);
  return out;
}

function Work({ block, onRespond }) {
  const [open, setOpen] = useState(false);
  const { onImage, sessionId } = React.useContext(ChatActions);
  const label = block.ms ? `Worked for ${fmtWorked(block.ms)}` : 'Worked';
  return (
    <div className={`work ${open ? 'open' : ''}`}>
      <div className="work-row">
        <button className="work-toggle" onClick={() => setOpen(!open)}>
          {label} <span className="dim">· {block.tools} {block.tools === 1 ? 'step' : 'steps'}{block.warns ? ` · ${block.warns} ${block.warns === 1 ? 'warning' : 'warnings'}` : ''}</span> {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        {!open && <Thumbs images={block.work.flatMap(imagesOf)} sessionId={sessionId} onOpen={onImage} />}
      </div>
      {open && (
        <div className="work-body">
          {block.work.map((it) => (
            <Item key={it.id} item={it} onRespond={onRespond} />
          ))}
        </div>
      )}
    </div>
  );
}

function sliceStart(items, limit) {
  let n = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const k = items[i].kind;
    if (k !== 'notice' && k !== 'retry') n++;
    if (n > limit) return i + 1;
  }
  return 0;
}

export default function Chat({ view, tick, onRespond, onQueue, onDismiss, onRewind, onCancelTool, onResume, onViewer, children }) {
  const ref = useRef(null);
  const [limit, setLimit] = useState(250);
  const stick = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [tick, view]);
  useEffect(() => {
    stick.current = true;
    setLimit(250);
  }, [view && view.id]);
  const onScroll = () => {
    const el = ref.current;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };
  const start = view ? sliceStart(view.items, limit) : 0;
  const blocks = view ? buildBlocks(view.items.slice(start), !!view.running) : [];
  const running = !!(view && view.running);
  const sessionId = view && view.id;
  const [image, setImage] = useState(null); // the one open in the viewer
  const all = image && view ? view.items.flatMap(imagesOf) : [];
  const viewing = all.includes(image);
  useEffect(() => {
    if (!viewing || !onViewer) return undefined;
    onViewer(true);
    return () => onViewer(false);
  }, [viewing, onViewer]);
  const actions = useMemo(() => ({ onQueue, onDismiss, onRewind, onCancelTool: running ? onCancelTool : null, running, onImage: setImage, sessionId }), [onQueue, onDismiss, onRewind, onCancelTool, running, sessionId]);
  return (
    <div className="chat" ref={ref} onScroll={onScroll}>
      {viewing && <Lightbox images={all} image={image} sessionId={sessionId} onShow={setImage} onClose={() => setImage(null)} />}
      {children}
      {view && (
        <div className="chat-inner">
          {start > 0 && (
            <button className="btn small ghost" style={{ alignSelf: 'center' }} onClick={() => setLimit(limit + 250)}>
              Show earlier items
            </button>
          )}
          <ChatActions.Provider value={actions}>
            {blocks.map((b) => (b.work ? <Work key={b.key} block={b} onRespond={onRespond} /> : <Item key={b.item.id} item={b.item} onRespond={onRespond} />))}
          </ChatActions.Provider>
          <TaskCard view={view} />
          {view.interrupted && !running && onResume && (
            <div className="resume-banner fade-in">
              <TriangleAlert size={15} />
              <span style={{ flex: 1 }}>The last run here was cut off when Kuro Code closed. Pick it up where it stopped?</span>
              <button className="btn small primary" onClick={() => onResume(false)}>
                <Play size={13} /> Resume
              </button>
              <button className="btn small ghost" onClick={() => onResume(true)}>
                Dismiss
              </button>
            </div>
          )}
          {view.compacting && (
            <div className="notice">
              <div className="spinner" /> Summarizing earlier messages to free up context…
            </div>
          )}
        </div>
      )}
    </div>
  );
}

