import React, { useEffect, useMemo, useRef, useState } from 'react';
import { diffLines } from 'diff';
import {
  FileText, FileDiff, FilePlus, ListTree, Search, SquareTerminal, Globe, ListTodo, Bot, Sparkles, MessageCircleQuestion,
  Flag, Plug, ChevronRight, ChevronDown, ShieldAlert, TriangleAlert, Info, Archive, CircleDot, Circle, CircleCheck, FileSearch, Square, Check,
} from '../icons.js';
import Markdown from './Markdown.jsx';
import DiffView from './DiffView.jsx';

const TOOL_ICONS = {
  Read: FileText, Write: FilePlus, Edit: FileDiff, LS: ListTree, Glob: FileSearch, Grep: Search, Bash: SquareTerminal, BashOutput: SquareTerminal, KillShell: Square,
  WebFetch: Globe, TodoWrite: ListTodo, Task: Bot, Skill: Sparkles, AskUser: MessageCircleQuestion, TaskComplete: Flag,
};
const TOOL_LABELS = { Read: 'Read', Write: 'Write', Edit: 'Edit', LS: 'List', Glob: 'Find', Grep: 'Search', Bash: 'Run', BashOutput: 'Output', KillShell: 'Stop shell', WebFetch: 'Fetch', TodoWrite: 'Update plan', Task: 'Subagent', Skill: 'Skill', AskUser: 'Question', TaskComplete: 'Complete' };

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
  const cls = `tool ${item.status === 'error' ? 'err' : ''} ${item.status === 'denied' ? 'denied' : ''} ${isTask ? 'subagent' : ''}`;
  const status =
    item.status === 'running' ? (
      <>
        {item.waiting ? 'awaiting approval' : isTask ? 'working' : ''} <div className="spinner" />
      </>
    ) : item.status === 'error' ? (
      <span className="err-text">failed</span>
    ) : item.status === 'denied' ? (
      <span style={{ color: 'var(--warn)' }}>denied</span>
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
            <span className="badge">{sub.type}</span> {sub.effort ? <span className="badge">{sub.effort}</span> : null} {sub.turns ? `${sub.turns} turns` : ''}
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
          </span>
        )}
        <span className="tool-status">{status}</span>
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

function ApprovalCard({ item, onRespond }) {
  const [feedback, setFeedback] = useState('');
  const p = item.preview;
  const input = item.input || {};
  const answer = (decision) => onRespond(item.requestId, { decision, feedback });
  const resolvedText = item.response ? (item.response.decision === 'deny' ? 'Denied' : item.response.decision === 'always' ? 'Allowed for this session' : 'Allowed') : 'Closed';
  const who = item.agentLabel ? `Subagent "${item.agentLabel}"` : 'K3 Labs';
  return (
    <div className={`approval fade-in ${item.resolved ? 'resolved' : ''}`}>
      <h4>
        <ShieldAlert size={15} />
        <span style={{ flex: 1 }}>
          {who} wants to {item.toolName === 'Bash' ? 'run a command' : `use ${toolLabel(item.toolName)}`}
          {item.resolved && item.summary ? <span className="tiny mono"> {item.summary}</span> : null}
        </span>
        {item.resolved && <span className="badge">{resolvedText}</span>}
      </h4>
      {!item.resolved && (
        <>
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
            <button className="btn" onClick={() => answer('always')}>
              Always allow {toolLabel(item.toolName)}
            </button>
            <button className="btn danger" onClick={() => answer('deny')}>
              Deny
            </button>
            <input placeholder="Or tell K3 Labs what to do instead" value={feedback} onChange={(e) => setFeedback(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && answer('deny')} />
          </div>
        </>
      )}
    </div>
  );
}

function AskCard({ item, onRespond }) {
  const [text, setText] = useState('');
  return (
    <div className={`approval ask fade-in ${item.resolved ? 'resolved' : ''}`}>
      <h4>
        <MessageCircleQuestion size={15} /> {item.question}
      </h4>
      {item.resolved ? (
        <div className="tiny">Answer: {item.response == null ? '(no answer)' : String(item.response)}</div>
      ) : (
        <div className="row">
          {item.options.map((o) => (
            <button key={o} className="btn" onClick={() => onRespond(item.requestId, o)}>
              {o}
            </button>
          ))}
          <input placeholder="Type an answer…" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && text.trim() && onRespond(item.requestId, text.trim())} />
          <button className="btn primary" disabled={!text.trim()} onClick={() => onRespond(item.requestId, text.trim())}>
            Answer
          </button>
        </div>
      )}
    </div>
  );
}

function Item({ item, depth, onRespond }) {
  switch (item.kind) {
    case 'user':
      return (
        <div className={`msg-user fade-in ${item.queued ? 'queued' : ''}`}>
          {item.attachments && item.attachments.length > 0 && (
            <div className="atts">
              {item.attachments.map((a, i) =>
                a.kind === 'image' && a.preview ? (
                  <img key={i} src={a.preview} alt={a.name} title={a.name} />
                ) : (
                  <span key={i} className="att">
                    <FileText size={14} /> <span className="an">{a.name}</span>
                  </span>
                ),
              )}
            </div>
          )}
          {item.text}
          {item.queued && <div className="queued-note">Queued. K3 Labs reads it at its next step.</div>}
        </div>
      );
    case 'assistant':
      return <AssistantMsg item={item} />;
    case 'tool':
      return <ToolCard item={item} depth={depth} />;
    case 'approval':
      return <ApprovalCard item={item} onRespond={onRespond} />;
    case 'ask':
      return <AskCard item={item} onRespond={onRespond} />;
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

// A finished turn folds its steps (tool calls, in-between notes, answered approvals) behind one
// line; the final answer and anything that needs attention stay visible. The live turn is not folded.
function buildBlocks(items, running) {
  const out = [];
  let turn = [];
  let lead = null;
  const flush = (live) => {
    if (!turn.length) return;
    if (live) {
      for (const it of turn) out.push({ item: it });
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
    const foldable = (it) => it.kind === 'tool' || it.kind === 'assistant' || ((it.kind === 'approval' || it.kind === 'ask') && it.resolved);
    const steps = new Set(turn.filter((it, i) => (finalIdx < 0 || i < finalIdx) && foldable(it)));
    const tools = [...steps].filter((it) => it.kind === 'tool').length;
    if (!tools) {
      for (const it of turn) out.push({ item: it });
      return;
    }
    out.push({ work: [...steps], tools, ms: lead && lead.workedMs, key: `w-${[...steps][0].id}` });
    for (const it of turn) if (!steps.has(it)) out.push({ item: it });
  };
  for (const it of items) {
    if (it.kind === 'user') {
      flush(false);
      out.push({ item: it });
      lead = it;
      turn = [];
    } else turn.push(it);
  }
  flush(running);
  return out;
}

function Work({ block, onRespond }) {
  const [open, setOpen] = useState(false);
  const label = block.ms ? `Worked for ${fmtWorked(block.ms)}` : 'Worked';
  return (
    <div className={`work ${open ? 'open' : ''}`}>
      <button className="work-toggle" onClick={() => setOpen(!open)}>
        {label} <span className="dim">· {block.tools} {block.tools === 1 ? 'step' : 'steps'}</span> {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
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

export default function Chat({ view, tick, onRespond, children }) {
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
  const blocks = view ? buildBlocks(view.items.slice(-limit), !!view.running) : [];
  return (
    <div className="chat" ref={ref} onScroll={onScroll}>
      {children}
      {view && (
        <div className="chat-inner">
          {view.items.length > limit && (
            <button className="btn small ghost" style={{ alignSelf: 'center' }} onClick={() => setLimit(limit + 250)}>
              Show {Math.min(250, view.items.length - limit)} earlier items
            </button>
          )}
          {blocks.map((b) => (b.work ? <Work key={b.key} block={b} onRespond={onRespond} /> : <Item key={b.item.id} item={b.item} onRespond={onRespond} />))}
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

