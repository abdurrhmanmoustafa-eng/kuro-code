import React, { useMemo, useState } from 'react';
import {
  Settings as SettingsIcon, Trash, FolderOpen, PanelLeftClose, PanelLeftOpen, AudioLines, Folder, KeyRound, Bug, TestTube, Rocket, BookOpen, ListTodo, ChevronDown, ChevronUp, Puzzle, Search, SquarePen,
} from '../icons.js';
import Logo, { Wordmark } from './Logo.jsx';
import { TodoLine } from './Chat.jsx';

const base = (p) => (p ? p.split(/[\\/]/).filter(Boolean).pop() : 'No folder');

function when(ts) {
  const d = Date.now() - ts;
  if (d < 60000) return 'now';
  if (d < 3600000) return `${Math.floor(d / 60000)}m`;
  if (d < 86400000) return `${Math.floor(d / 3600000)}h`;
  return `${Math.floor(d / 86400000)}d`;
}

export function Sidebar({ sessions, activeId, runningIds, ultraIds, onSelect, onNew, onDelete, onSettings, onPlugins, onCollapse, collapsed, update, onInstallUpdate }) {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    const ql = q.trim().toLowerCase();
    const m = new Map();
    for (const s of sessions) {
      if (ql && !s.title.toLowerCase().includes(ql) && !(s.projectDir || '').toLowerCase().includes(ql)) continue;
      const k = s.projectDir || '';
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(s);
    }
    return [...m.entries()];
  }, [sessions, q]);
  return (
    <aside className={`sidebar ${collapsed ? 'collapsed' : ''}`}>
      <div className="side-top">
        <Wordmark />
        <span className="grow" />
        <button className="icon-btn" onClick={onCollapse} title="Hide sidebar (Ctrl+B)">
          <PanelLeftClose />
        </button>
      </div>
      <label className="side-search">
        <Search size={14} />
        <input placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQ('')} />
      </label>
      <button className="btn-new" onClick={onNew}>
        <SquarePen /> New session <kbd>Ctrl N</kbd>
      </button>
      <div className="session-list">
        {!sessions.length && <div className="side-empty">Your sessions will show up here.</div>}
        {sessions.length > 0 && !groups.length && <div className="side-empty">No sessions match.</div>}
        {groups.map(([dir, list]) => (
          <div key={dir}>
            <div className="session-group" title={dir}>
              {base(dir)}
            </div>
            {list.map((s) => (
              <div key={s.id} className={`session-item ${s.id === activeId ? 'active' : ''}`} onClick={() => onSelect(s.id)} role="button" tabIndex={0}>
                <span className="s-title" title={s.title}>
                  {s.title}
                </span>
                {runningIds.has(s.id) ? <span className={`running-dot ${ultraIds.has(s.id) ? 'ultra' : ''}`} title="Working" /> : <span className="s-meta">{when(s.updatedAt)}</span>}
                <button
                  className="s-del"
                  title="Delete session"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(s);
                  }}
                >
                  <Trash size={14} />
                </button>
              </div>
            ))}
          </div>
        ))}
      </div>
      {update && (update.state === 'ready' || update.state === 'downloading') && (
        <div className={`update-pill ${update.state}`}>
          <Rocket size={14} />
          <span className="grow">{update.state === 'ready' ? `Version ${update.version} is ready` : `Downloading ${update.version || 'update'}… ${update.percent || 0}%`}</span>
          {update.state === 'ready' && (
            <button className="btn small primary" onClick={onInstallUpdate}>
              Restart
            </button>
          )}
        </div>
      )}
      <div className="side-foot">
        <button onClick={onPlugins} title="Skills, plugins and MCP servers">
          <Puzzle size={15} /> Extensions
        </button>
        <button onClick={onSettings} title="Settings (Ctrl+,)">
          <SettingsIcon size={15} /> Settings
        </button>
      </div>
    </aside>
  );
}

export function TopBar({ title, projectDir, collapsed, onToggleSidebar, onPickFolder, voiceMode, onToggleVoice, onSettings }) {
  return (
    <header className="topbar">
      {collapsed && (
        <button className="icon-btn" onClick={onToggleSidebar} title="Show sidebar (Ctrl+B)">
          <PanelLeftOpen />
        </button>
      )}
      <div className="crumbs">
        <button className="crumb-project" onClick={onPickFolder} title={projectDir || 'Choose a project folder (Ctrl+O)'}>
          <Folder size={14} /> {projectDir ? base(projectDir) : 'Choose folder'}
        </button>
        <span className="sep">/</span>
        <span className="crumb-title">{title}</span>
      </div>
      <div className="spacer" />
      <button className={`ghost-btn voice-toggle ${voiceMode ? 'on' : ''}`} onClick={onToggleVoice} title="Voice mode (Ctrl+Shift+V)">
        <AudioLines size={15} /> {voiceMode ? 'Voice on' : 'Voice'}
      </button>
      <button className="icon-btn" onClick={onSettings} title="Settings (Ctrl+,)">
        <SettingsIcon />
      </button>
    </header>
  );
}

const SUGGESTIONS = [
  { icon: BookOpen, text: 'Explain how this codebase is structured and where the main entry points are' },
  { icon: Bug, text: 'Find and fix the bug behind the failing tests, then run them to confirm' },
  { icon: TestTube, text: 'Add unit tests for the most important untested module' },
  { icon: Rocket, text: 'Build a landing page with a hero, a features grid and pricing' },
];

export function Welcome({ projectDir, recent, onPickFolder, onUseFolder, needsKey, providerName, onAddKey, onSuggest }) {
  const others = recent.filter((r) => r !== projectDir).slice(0, 3);
  return (
    <div className="welcome fade-in">
      <Logo size={30} className="mark" />
      <h1>What should we build?</h1>
      <p className="sub">K3 Labs reads your code, runs commands, edits files and brings in helper agents. Bring your own key, use any model.</p>
      <div className="project-row">
        <button className="project-pill" onClick={onPickFolder} title={projectDir || 'K3 Labs works inside the folder you choose'}>
          <FolderOpen size={14} />
          <span className="ellip">{projectDir ? base(projectDir) : 'Open a project folder'}</span>
          <ChevronDown size={13} />
        </button>
        {others.map((r) => (
          <button key={r} className="recent-link" title={r} onClick={() => onUseFolder(r)}>
            {base(r)}
          </button>
        ))}
      </div>
      {needsKey && (
        <div className="callout">
          <KeyRound size={16} />
          <div className="grow">
            <div className="title">Add an API key to start</div>
            <div className="tiny">You picked {providerName}. Your key stays encrypted on this PC.</div>
          </div>
          <button className="btn primary small" onClick={onAddKey}>
            Add key
          </button>
        </div>
      )}
      <div className="suggestions">
        {SUGGESTIONS.map((s) => {
          const I = s.icon;
          return (
            <button key={s.text} className="suggestion" onClick={() => onSuggest(s.text)}>
              <I size={15} />
              {s.text}
            </button>
          );
        })}
      </div>
      <div className="welcome-foot">
        <kbd>/</kbd> commands and skills · drop or paste files and images · <kbd>Ctrl</kbd>
        <kbd>Shift</kbd>
        <kbd>V</kbd> voice
      </div>
    </div>
  );
}

export function TodoPanel({ todos, ultra }) {
  const [open, setOpen] = useState(true);
  if (!todos || !todos.length) return null;
  const done = todos.filter((t) => t.status === 'completed').length;
  const current = todos.find((t) => t.status === 'in_progress');
  return (
    <div className={`todo-panel fade-in ${ultra ? 'ultra' : ''}`}>
      <div className="todo-head" onClick={() => setOpen(!open)}>
        <ListTodo size={14} />
        <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{open ? 'Plan' : current ? current.activeForm || current.content : 'Plan'}</span>
        <span className="count">
          {done}/{todos.length}
        </span>
        {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </div>
      <div className="todo-bar">
        <div style={{ width: `${(done / todos.length) * 100}%` }} />
      </div>
      {open && (
        <ul className="todo-list">
          {todos.map((t, i) => (
            <TodoLine key={i} t={t} />
          ))}
        </ul>
      )}
    </div>
  );
}

export function Toast({ toast }) {
  if (!toast) return null;
  return <div className={`toast fade-in ${toast.error ? 'error' : ''}`}>{toast.text}</div>;
}

