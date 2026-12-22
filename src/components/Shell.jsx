import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Settings as SettingsIcon, Trash, FolderOpen, PanelLeftClose, PanelLeftOpen, PanelRightOpen, Pencil, TriangleAlert, Folder, KeyRound, Bug, TestTube, Rocket, BookOpen, ChevronDown, Puzzle, Search, SquarePen, GitFork, Users, Download,
} from '../icons.js';
import FilterChip from './FilterChip.jsx';
import { api } from '../api.js';
import Logo, { Wordmark } from './Logo.jsx';

const base = (p) => (p ? p.split(/[\\/]/).filter(Boolean).pop() : 'No folder');

function when(ts) {
  const d = Date.now() - ts;
  if (d < 60000) return 'now';
  if (d < 3600000) return `${Math.floor(d / 60000)}m`;
  if (d < 86400000) return `${Math.floor(d / 3600000)}h`;
  return `${Math.floor(d / 86400000)}d`;
}

export function Sidebar({ sessions, activeId, runningIds, ultraIds, onSelect, onNew, onDelete, onRename, onFork, onSettings, onPlugins, onTeam, onCollapse, collapsed, update, onInstallUpdate }) {
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState(null);
  const groups = useMemo(() => {
    const ql = q.trim().toLowerCase();
    const m = new Map();
    for (const s of sessions) {
      if (ql && !s.title.toLowerCase().includes(ql) && !(s.projectDir || '').toLowerCase().includes(ql)) continue;
      const k = s.projectDir || (s.shared && s.shared.project) || '';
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
      <button className="btn-new btn-team" onClick={onTeam} title="Work with one other person: shared workflows, runs and history">
        <Users /> Shared workspace
      </button>
      <div className="session-list">
        {!sessions.length && <div className="side-empty">Your sessions will show up here.</div>}
        {sessions.length > 0 && !groups.length && <div className="side-empty">No sessions match.</div>}
        {groups.map(([dir, list]) => (
          <div key={dir}>
            <div className="session-group" title={dir}>
              {base(dir)}
            </div>
            {list.map((s) =>
              editing === s.id ? (
                <div key={s.id} className="session-item active editing">
                  <RenameInput
                    value={s.title}
                    onDone={(t) => {
                      setEditing(null);
                      if (t != null && t !== s.title) onRename(s, t);
                    }}
                  />
                </div>
              ) : (
                <div key={s.id} className={`session-item ${s.id === activeId ? 'active' : ''}`} onClick={() => onSelect(s.id)} onDoubleClick={() => setEditing(s.id)} role="button" tabIndex={0}>
                  <span className="s-title" title={`${s.title}${s.shared ? `\nShared by ${s.shared.ownerName}` : ''}\nDouble-click to rename`}>
                    {s.title}
                  </span>
                  {s.shared && <span className="s-by">{s.shared.ownerName}</span>}
                  {s.busyBy ? <span className="running-dot" title={`${s.busyBy} is working in this session`} /> : runningIds.has(s.id) ? <span className={`running-dot ${ultraIds.has(s.id) ? 'ultra' : ''}`} title="Working" /> : <span className="s-meta">{when(s.updatedAt)}</span>}
                  <button
                    className="s-act"
                    title="Rename"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditing(s.id);
                    }}
                  >
                    <Pencil size={13} />
                  </button>
                  {onFork && (
                    <button
                      className="s-act"
                      title="Fork: copy this session to try another direction"
                      onClick={(e) => {
                        e.stopPropagation();
                        onFork(s);
                      }}
                    >
                      <GitFork size={13} />
                    </button>
                  )}
                  <button
                    className="s-act s-del"
                    title="Delete session"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDelete(s);
                    }}
                  >
                    <Trash size={13} />
                  </button>
                </div>
              ),
            )}
          </div>
        ))}
      </div>
      {update && (update.state === 'ready' || update.state === 'downloading') && (
        <div className={`update-pill ${update.state}`}>
          <Rocket size={14} />
          <span className="grow">{update.state === 'ready' ? `Version ${update.version} is ready` : `Downloading ${update.version || 'update'}… ${update.percent || 0}%`}</span>
          {update.state === 'ready' && (
            <button className="btn small primary" onClick={onInstallUpdate} title="K3 Labs closes, installs it and opens again">
              Update now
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

export function TopBar({ title, canRename, onRename, projectDir, collapsed, onToggleSidebar, onPickFolder, onSettings, panelOpen, onTogglePanel, filter, onFilterSettings, update, onInstallUpdate }) {
  const [editing, setEditing] = useState(false);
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
        {editing ? (
          <RenameInput
            value={title}
            className="crumb-edit"
            onDone={(t) => {
              setEditing(false);
              if (t != null && t !== title) onRename(t);
            }}
          />
        ) : (
          <span className={`crumb-title ${canRename ? 'renamable' : ''}`} title={canRename ? 'Click to rename' : undefined} onClick={() => canRename && setEditing(true)}>
            {title}
          </span>
        )}
      </div>
      <div className="spacer" />
      <FilterChip filter={filter} onCheck={() => api.invoke('guard:check')} onSettings={onFilterSettings} />
      {update && update.state === 'ready' && (
        <button className="update-btn" onClick={onInstallUpdate} title={`Install version ${update.version}. K3 Labs closes and opens again.`}>
          <Download size={14} /> Update
        </button>
      )}
      <button className="icon-btn" onClick={onSettings} title="Settings (Ctrl+,)">
        <SettingsIcon />
      </button>
      {!panelOpen && (
        <button className="icon-btn" onClick={onTogglePanel} title="Show workspace panel (Ctrl+J)">
          <PanelRightOpen />
        </button>
      )}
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

function RenameInput({ value, onDone, className = '' }) {
  const [v, setV] = useState(value);
  const ref = useRef(null);
  const finished = useRef(false);
  useEffect(() => {
    ref.current && ref.current.select();
  }, []);
  const finish = (val) => {
    if (finished.current) return;
    finished.current = true;
    onDone(val == null ? null : val.replace(/\s+/g, ' ').trim() || null);
  };
  return (
    <input
      ref={ref}
      className={`rename-input ${className}`}
      value={v}
      maxLength={120}
      autoFocus
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => finish(v)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(v);
        else if (e.key === 'Escape') finish(null);
      }}
    />
  );
}

// In-app confirmation, used instead of the system dialog.
export function ConfirmDialog({ title, body, detail, confirmLabel = 'Delete', danger = true, onConfirm, onCancel }) {
  const btn = useRef(null);
  useEffect(() => {
    btn.current && btn.current.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);
  return (
    <div className="modal-back confirm-back fade-in" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <div className="confirm-icon">
          <TriangleAlert size={18} />
        </div>
        <h3 id="confirm-title">{title}</h3>
        <p>{body}</p>
        {detail && <ul className="confirm-detail">{detail.map((d) => <li key={d}>{d}</li>)}</ul>}
        <div className="confirm-actions">
          <button className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button ref={btn} className={`btn ${danger ? 'danger-solid' : 'primary'}`} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function Toast({ toast }) {
  if (!toast) return null;
  return <div className={`toast fade-in ${toast.error ? 'error' : ''}`}>{toast.text}</div>;
}

