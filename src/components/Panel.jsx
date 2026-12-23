import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import {
  Brain, Coins, Pencil, PanelRightClose, Folder, Cpu, Gauge, ShieldCheck, ListTodo, Bot, SquareTerminal, Square, Compass, ArrowLeft, ArrowRight, RotateCw, Hand, Expand, Shrink, X, FileText, FilePlus, FileDiff, ChevronDown, ChevronRight, LoaderCircle, Sparkles,
} from '../icons.js';
import { TodoLine } from './Chat.jsx';
import ChangesSection from './GitPanel.jsx';
import { RemoteBrowser } from './Remote.jsx';

const base = (p) => (p ? p.split(/[\\/]/).filter(Boolean).pop() : '');
const k = (n) => (n >= 1000000 ? `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));
const dur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const money = (n) => (n == null ? '-' : n < 0.01 && n > 0 ? '<$0.01' : `$${n.toFixed(2)}`);

function CostRow({ view, onOpenUsage }) {
  const [today, setToday] = useState(null);
  useEffect(() => {
    api.invoke('usage:summary').then((u) => setToday(u.today.cost)).catch(() => {});
  }, [view.id, view.running]);
  const t = view.todayCost != null ? view.todayCost : today;
  return (
    <button className="p-row link" onClick={onOpenUsage} title="Spending and limits">
      <Coins size={14} /> <span>{money(view.sessionCost || 0)}</span> <span className="p-dim">this session</span>
      <span className="grow" />
      <span className="p-dim tabular">{money(t || 0)} today</span>
      {view.unpricedModel && <span className="p-dim" title={`No price set for ${view.unpricedModel}. Set one in Settings → Usage.`}>*</span>}
    </button>
  );
}

// What fills the context: system prompt, instruction files, tools, conversation, tool results.
function ContextDetails({ view, projectDir, providerId, model, effort, mode }) {
  const [rep, setRep] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    let live = true;
    api
      .invoke('context:inspect', { sessionId: view.id, projectDir, provider: providerId, model, effort, mode })
      .then((r) => live && (setRep(r), setErr(null)))
      .catch((e) => live && setErr(e.message));
    return () => (live = false);
  }, [view.id, projectDir, providerId, model, mode, view.contextTokens, view.memoryTick]);
  if (err) return <div className="p-dim small">{err}</div>;
  if (!rep) return <div className="p-dim small">Measuring…</div>;
  const max = Math.max(1, ...rep.parts.map((p) => p.tokens));
  const short = (f) => f.replace(/\\/g, '/').split('/').slice(-2).join('/');
  return (
    <div className="ctx-details">
      {rep.parts
        .filter((p) => p.tokens > 0)
        .map((p) => (
          <div key={p.id} className="ctx-part" title={`about ${p.tokens.toLocaleString()} tokens`}>
            <span className="ctx-label">{p.label}</span>
            <span className="ctx-mini">
              <span style={{ width: `${Math.max(2, (p.tokens / max) * 100)}%` }} />
            </span>
            <span className="p-dim tabular">{k(p.tokens)}</span>
          </div>
        ))}
      {rep.instructionFiles.length > 0 && (
        <div className="ctx-files">
          {rep.instructionFiles.map((f) => (
            <div key={f.file} className="p-dim small" title={f.file + (f.imports.length ? `\nimports: ${f.imports.join(', ')}` : '')}>
              {short(f.file)} · {f.label}
              {f.imports.length ? ` · +${f.imports.length} imported` : ''}
            </div>
          ))}
        </div>
      )}
      <div className="p-dim small">Estimates. Type /compact, optionally with what to keep, to free up space.</div>
    </div>
  );
}

function MemorySection({ projectDir, tick }) {
  const [notes, setNotes] = useState([]);
  const [editing, setEditing] = useState(null);
  const load = () => api.invoke('memory:get', projectDir).then((m) => setNotes(m.notes)).catch(() => {});
  useEffect(() => {
    load();
  }, [projectDir, tick]);
  const save = (text) => api.invoke('memory:set', projectDir, text).then((m) => setNotes(m.notes));
  return (
    <Section
      id="memory"
      title="Memory"
      right={
        <span className="p-dim tabular">
          {notes.length || ''}
          {editing == null && (
            <button className="icon-btn sm" title="Edit memory" onClick={(e) => (e.stopPropagation(), setEditing(notes.map((n) => `- ${n}`).join('\n')))}>
              <Pencil size={12} />
            </button>
          )}
        </span>
      }
    >
      {editing != null ? (
        <>
          <textarea className="mem-edit" value={editing} onChange={(e) => setEditing(e.target.value)} placeholder="- One note per line" autoFocus />
          <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
            <button className="btn small primary" onClick={() => save(editing).then(() => setEditing(null))}>
              Save
            </button>
            <button className="btn small ghost" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </>
      ) : notes.length ? (
        <ul className="mem-list">
          {notes.map((n, i) => (
            <li key={i}>
              <Brain size={12} style={{ marginTop: 3, flex: 'none' }} />
              <span>{n}</span>
              <button className="icon-btn sm" title="Forget this" onClick={() => save(notes.filter((_, j) => j !== i).join('\n'))}>
                <X size={11} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="p-dim small">Notes Kuro Code keeps about this project, like how to build and test it and your preferences. Say "remember …" to add one.</div>
      )}
    </Section>
  );
}

const EFFORT = { light: 'Light', medium: 'Medium', high: 'High', max: 'Max', ultracode: 'Ultracode' };
const MODE = { ask: 'Ask before changes', acceptEdits: 'Accept edits', auto: 'Full auto', plan: 'Plan (read-only)' };

function Section({ id, title, right, children, defaultOpen = true }) {
  const key = `k3.panel.${id}`;
  const [open, setOpen] = useState(() => {
    const v = localStorage.getItem(key);
    return v == null ? defaultOpen : v === '1';
  });
  const toggle = () => {
    localStorage.setItem(key, open ? '0' : '1');
    setOpen(!open);
  };
  return (
    <section className={`p-sec ${open ? 'open' : ''}`}>
      <button className="p-sec-head" onClick={toggle}>
        <span>{title}</span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="grow" />
        {right}
      </button>
      {open && <div className="p-sec-body">{children}</div>}
    </section>
  );
}

// Tells the main process where to draw the live browser: the rectangle of this element, kept in sync
// as the window, panels or layout move.
export function BrowserSlot({ active, className }) {
  if (api.remote) return <RemoteBrowser active={active} className={className} />;
  return <LocalBrowserSlot active={active} className={className} />;
}

function LocalBrowserSlot({ active, className }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!active) return undefined;
    let last = '';
    const report = () => {
      const el = ref.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const rect = { x: r.left, y: r.top, width: r.width, height: r.height };
      const key = JSON.stringify(rect);
      if (key !== last) {
        last = key;
        api.invoke('browser:layout', rect).catch(() => {});
      }
    };
    report();
    const ro = new ResizeObserver(report);
    ro.observe(ref.current);
    const t = setInterval(report, 250);
    window.addEventListener('resize', report);
    return () => {
      ro.disconnect();
      clearInterval(t);
      window.removeEventListener('resize', report);
      api.invoke('browser:layout', null).catch(() => {});
    };
  }, [active]);
  return <div ref={ref} className={className} />;
}

export function BrowserBar({ state }) {
  const [url, setUrl] = useState(state.url || '');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setUrl(state.url || '');
  }, [state.url, editing]);
  return (
    <div className="b-bar">
      <button className="icon-btn sm" title="Back" disabled={!state.canGoBack} onClick={() => api.invoke('browser:nav', 'back')}>
        <ArrowLeft size={14} />
      </button>
      <button className="icon-btn sm" title="Forward" disabled={!state.canGoForward} onClick={() => api.invoke('browser:nav', 'forward')}>
        <ArrowRight size={14} />
      </button>
      <button className="icon-btn sm" title={state.loading ? 'Loading' : 'Reload'} onClick={() => api.invoke('browser:nav', state.loading ? 'stop' : 'reload')}>
        {state.loading ? <LoaderCircle size={14} className="spin" /> : <RotateCw size={14} />}
      </button>
      <input
        className="b-url"
        value={url}
        placeholder="Search or enter address"
        spellCheck={false}
        onFocus={(e) => {
          setEditing(true);
          e.target.select();
        }}
        onBlur={() => setEditing(false)}
        onChange={(e) => setUrl(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            api.invoke('browser:navigate', url).catch(() => {});
            e.currentTarget.blur();
          } else if (e.key === 'Escape') e.currentTarget.blur();
        }}
      />
    </div>
  );
}

export function BrowserActions({ state, expanded, onExpand, onClose }) {
  const user = state.control === 'user';
  return (
    <>
      <button className={`btn small b-ctl ${user ? 'primary' : ''}`} onClick={() => api.invoke('browser:control', user ? 'agent' : 'user')} title={user ? 'Let the agent continue in the browser' : "Pause the agent's browser steps and use the page yourself"}>
        <Hand size={13} /> {user ? 'Hand back' : 'Take control'}
      </button>
      <button className="icon-btn sm" title={expanded ? 'Back to the side panel' : 'Bigger view'} onClick={onExpand}>
        {expanded ? <Shrink size={14} /> : <Expand size={14} />}
      </button>
      <button className="icon-btn sm" title="Close the browser" onClick={onClose}>
        <X size={14} />
      </button>
    </>
  );
}

export function BrowserHead({ state, expanded, onExpand, onClose }) {
  return (
    <div className="b-head">
      <Compass size={13} />
      <span className="ellip" title={state.url}>
        {state.title || 'Browser'}
      </span>
      <BrowserActions state={state} expanded={expanded} onExpand={onExpand} onClose={onClose} />
    </div>
  );
}

export function BrowserStatus({ state }) {
  if (state.help && state.control === 'user')
    return (
      <div className="b-help">
        <Hand size={14} />
        <div className="grow">
          <div className="b-help-title">The agent needs you</div>
          <div>{state.help}</div>
          <button className="btn small primary" onClick={() => api.invoke('browser:control', 'agent')}>
            Done, hand back
          </button>
        </div>
      </div>
    );
  if (state.control === 'user')
    return (
      <div className="b-status user">
        <Hand size={13} /> You're in control{state.waiting ? '. The agent is waiting for you to hand it back.' : '. The agent waits until you hand it back.'}
      </div>
    );
  if (state.action)
    return (
      <div className="b-status">
        <span className="pulse-dot" /> {state.action}
      </div>
    );
  return null;
}

export default function Panel({ view, open, onClose, projectDir, onPickFolder, onOpenFolder, askConfirm, providerName, providerId, model, effort, mode, contextWindow, browser, browserExpanded, onExpandBrowser, onCloseBrowser, browserHidden, onOpenFile, onOpenUsage }) {
  const [ctxOpen, setCtxOpen] = useState(false);
  const [shells, setShells] = useState([]);
  const [, setTick] = useState(0);
  const running = !!view.running;

  useEffect(() => {
    if (!open) return undefined;
    const load = () => api.invoke('shells:list').then(setShells).catch(() => {});
    load();
    const t = setInterval(() => {
      load();
      setTick((n) => n + 1);
    }, 1500);
    return () => clearInterval(t);
  }, [open]);

  const tools = Object.values(view.tools || {});
  const subagents = tools.filter((t) => t.subagent).reverse();
  const liveCmds = tools.filter((t) => t.name === 'Bash' && t.status === 'running' && !(t.input && t.input.run_in_background));
  const outputs = useMemo(() => {
    const m = new Map();
    for (const t of tools) {
      const fp = t.input && (t.input.file_path || t.input.notebook_path);
      if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(t.name) && fp && t.status === 'done') {
        const prev = m.get(fp);
        m.set(fp, { path: fp, created: prev ? prev.created : t.name === 'Write', edits: (prev ? prev.edits : 0) + 1 });
      }
    }
    return [...m.values()].reverse();
  }, [tools.length, view.tools, running]);
  const todos = view.todos || [];
  const done = todos.filter((t) => t.status === 'completed').length;
  const ctxTokens = view.contextTokens || 0;
  const ctxMax = view.contextWindow || contextWindow || 0;
  const pct = ctxMax ? Math.min(100, Math.round((ctxTokens / ctxMax) * 100)) : 0;
  const activeShells = shells.filter((s) => s.running);
  const runCount = subagents.filter((s) => s.subagent.status === 'running').length + liveCmds.length + activeShells.length;

  if (!open) return null;
  return (
    <aside className={`panel ${browser.open && !browserExpanded ? 'wide' : ''}`}>
      <div className="panel-top">
        <span className="panel-title">Workspace</span>
        <span className="grow" />
        <button className="icon-btn" onClick={onClose} title="Hide panel (Ctrl+J)">
          <PanelRightClose />
        </button>
      </div>
      <div className="panel-scroll">
        <Section id="env" title="Environment">
          <button className="p-row link" onClick={onPickFolder} title={projectDir || 'Choose a project folder'}>
            <Folder size={14} /> <span className="ellip">{projectDir ? base(projectDir) : 'Choose folder…'}</span>
          </button>
          <div className="p-row" title={providerName}>
            <Cpu size={14} /> <span className="ellip">{view.running && view.activeModel && view.activeModel !== model ? `${view.activeModel} (backup)` : model || 'No model'}</span>
            <span className="p-dim">{providerName}</span>
          </div>
          <div className="p-row">
            <Gauge size={14} /> <span className={effort === 'ultracode' ? 'ultra-text' : ''}>{EFFORT[effort] || effort}</span> <span className="p-dim">effort</span>
          </div>
          <div className="p-row">
            <ShieldCheck size={14} /> {MODE[mode] || mode}
          </div>
        </Section>

        <ChangesSection Section={Section} projectDir={projectDir} running={running} onOpenFolder={onOpenFolder} askConfirm={askConfirm} />

        <Section id="ctx" title="Context" right={<span className="p-dim tabular">{ctxMax ? `${pct}%` : ''}</span>}>
          <div className="ctx-bar">
            <div className={pct >= 80 ? 'hot' : ''} style={{ width: `${pct}%` }} />
          </div>
          <div className="p-dim small">
            {k(ctxTokens)} of {ctxMax ? k(ctxMax) : '?'} tokens in context{pct >= 80 ? '. It compacts automatically when it fills up.' : ''}
          </div>
          {(view.totalInput > 0 || view.totalOutput > 0) && (
            <div className="p-dim small">
              This run: {k(view.totalInput)} in · {k(view.totalOutput)} out
            </div>
          )}
          <CostRow view={view} onOpenUsage={onOpenUsage} />
          <button className="link-btn small" onClick={() => setCtxOpen((o) => !o)}>
            {ctxOpen ? 'Hide breakdown' : 'What fills it'}
          </button>
          {ctxOpen && <ContextDetails view={view} projectDir={projectDir} providerId={providerId} model={model} effort={effort} mode={mode} />}
        </Section>

        <MemorySection projectDir={projectDir} tick={view.memoryTick} />

        <Section id="plan" title="Plan" right={todos.length ? <span className="p-dim tabular">{done}/{todos.length}</span> : null}>
          {todos.length ? (
            <>
              <div className={`todo-bar ${view.effort === 'ultracode' ? 'ultra' : ''}`}>
                <div style={{ width: `${(done / todos.length) * 100}%` }} />
              </div>
              <ul className="todo-list">
                {todos.map((t, i) => (
                  <TodoLine key={i} t={t} />
                ))}
              </ul>
            </>
          ) : (
            <div className="p-empty">
              <ListTodo size={14} /> The agent's plan shows up here on multi-step tasks.
            </div>
          )}
        </Section>

        <Section id="run" title="Running" right={runCount ? <span className="p-count">{runCount}</span> : null}>
          <div className="p-row">
            {running ? <span className={`running-dot ${view.effort === 'ultracode' ? 'ultra' : ''}`} /> : <span className="idle-dot" />}
            <span>{running ? (view.compacting ? 'Compacting context' : 'Agent working') : 'Agent idle'}</span>
            {running && view.startedAt > 0 && <span className="p-dim tabular">{dur(Date.now() - view.startedAt)}</span>}
          </div>
          {subagents.map((t) => (
            <div key={t.id} className="p-item">
              <Bot size={14} />
              <div className="grow">
                <div className="ellip">{t.subagent.description}</div>
                <div className="p-dim small">
                  {t.subagent.type}
                  {t.subagent.background ? ' · background' : ''} · {t.subagent.status === 'running' ? 'working' : t.subagent.status === 'end' || t.subagent.status === 'complete' ? 'done' : t.subagent.status}
                  {t.subagent.turns ? ` · ${t.subagent.turns} turns` : ''}
                </div>
              </div>
              {t.subagent.status === 'running' && t.subagent.background && t.subagent.taskId ? (
                <button className="icon-btn sm" title="Stop this subagent" onClick={() => api.invoke('agent:stopTask', view.id, t.subagent.taskId)}>
                  <Square size={13} />
                </button>
              ) : (
                t.subagent.status === 'running' && <LoaderCircle size={13} className="spin p-dim" />
              )}
            </div>
          ))}
          {liveCmds.map((t) => (
            <div key={t.id} className="p-item cmd">
              <SquareTerminal size={14} />
              <div className="grow">
                <div className="mono ellip" title={t.input.command}>
                  {t.input.command}
                </div>
                {t.progress && <pre className="p-tail">{t.progress.split('\n').filter(Boolean).slice(-3).join('\n')}</pre>}
              </div>
              <LoaderCircle size={13} className="spin p-dim" />
            </div>
          ))}
          {shells.map((s) => (
            <div key={s.id} className="p-item cmd">
              <SquareTerminal size={14} />
              <div className="grow">
                <div className="mono ellip" title={s.command}>
                  {s.command}
                </div>
                <div className="p-dim small">
                  background · {s.running ? `running ${dur(Date.now() - s.started)}` : `exited ${s.exitCode}`}
                </div>
                {s.tail && <pre className="p-tail">{s.tail.split('\n').filter(Boolean).slice(-3).join('\n')}</pre>}
              </div>
              {s.running && (
                <button className="icon-btn sm" title="Stop this command" onClick={() => api.invoke('shells:kill', s.id).then(() => api.invoke('shells:list').then(setShells))}>
                  <Square size={13} />
                </button>
              )}
            </div>
          ))}
          {!subagents.length && !liveCmds.length && !shells.length && <div className="p-empty">No subagents or commands running.</div>}
        </Section>

        {outputs.length > 0 && (
          <Section id="out" title="Outputs" right={<span className="p-dim tabular">{outputs.length}</span>}>
            {outputs.slice(0, 40).map((o) => {
              const I = o.created ? FilePlus : FileDiff;
              return (
                <button key={o.path} className="p-row link" title={o.path} onClick={() => onOpenFile(o.path)}>
                  <I size={14} /> <span className="ellip">{base(o.path)}</span>
                  <span className="p-dim">{o.created ? 'new' : `${o.edits} ${o.edits === 1 ? 'edit' : 'edits'}`}</span>
                </button>
              );
            })}
          </Section>
        )}
        {!browser.open && (
          <Section id="browser-off" title="Browser">
            <div className="p-empty">
              <Compass size={14} /> When the agent browses, you watch it live here and can take control.
            </div>
            <button className="btn small" onClick={() => api.invoke('browser:open')}>
              Open browser
            </button>
          </Section>
        )}
      </div>
      {browser.open && (
        <div className="panel-browser">
          <BrowserHead state={browser} expanded={browserExpanded} onExpand={onExpandBrowser} onClose={onCloseBrowser} />
          <BrowserBar state={browser} />
          <BrowserStatus state={browser} />
          {browserExpanded ? (
            <div className="b-placeholder">
              <Sparkles size={14} /> Showing in the large view
            </div>
          ) : (
            <BrowserSlot active={!browserHidden} className="b-view" />
          )}
        </div>
      )}
    </aside>
  );
}
