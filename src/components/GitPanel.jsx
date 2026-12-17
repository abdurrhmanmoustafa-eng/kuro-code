import React, { useCallback, useEffect, useState } from 'react';
import { api, errMsg } from '../api.js';
import { GitBranch, GitCommit, GitFork, Plus, Minus, CloudUpload, X, LoaderCircle, Folder, Trash } from '../icons.js';
import DiffView from './DiffView.jsx';

const base = (p) => (p ? p.split(/[\\/]/).filter(Boolean).pop() : '');
const dirOf = (p) => {
  const parts = String(p).split('/');
  return parts.length > 1 ? parts.slice(0, -1).join('/') : '';
};
const samePath = (a, b) => !!a && !!b && a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
// Letters as in git status; untracked files show as N (new) so U can mean a conflict.
const LETTER = { '?': 'N' };
const TONE = { M: 'mod', T: 'mod', R: 'mod', A: 'add', C: 'add', '?': 'add', D: 'del', U: 'conf' };

// One file's changes against the last commit, in a large view.
export function DiffModal({ dir, file, onClose }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.invoke('git:diff', dir, file.path, false).then(setD).catch((e) => setErr(errMsg(e)));
  }, [dir, file.path]);
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-back fade-in" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal diff-modal" role="dialog" aria-label={`Changes in ${file.path}`}>
        <div className="modal-body">
          <button className="icon-btn modal-close" onClick={onClose} title="Close (Esc)">
            <X />
          </button>
          <h2 className="mono diff-title">{file.path}</h2>
          <p className="desc">
            {file.label}
            {file.from ? ` from ${file.from}` : ''}
            {file.staged ? (file.unstaged ? ' · partly staged' : ' · staged') : ''} · compared with the last commit
          </p>
          {err ? (
            <div className="callout err">{err}</div>
          ) : !d ? (
            <LoaderCircle className="spin p-dim" />
          ) : d.binary ? (
            <p className="desc">This is a binary file, so there is no text to compare.</p>
          ) : (
            <DiffView file={file.path} oldText={d.oldText} newText={d.newText} maxLines={3000} />
          )}
        </div>
      </div>
    </div>
  );
}

// The Changes section of the Workspace panel: what changed, stage, commit, push, worktrees.
export default function ChangesSection({ Section, projectDir, running, onOpenFolder, askConfirm }) {
  const [st, setSt] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState(null);
  const [diff, setDiff] = useState(null);
  const [log, setLog] = useState([]);
  const [showLog, setShowLog] = useState(false);
  const [wts, setWts] = useState([]);
  const [wtName, setWtName] = useState(null);

  const refresh = useCallback(async () => {
    if (!projectDir) return setSt(null);
    try {
      const s = await api.invoke('git:status', projectDir);
      setSt(s);
      if (s && s.repo) {
        api.invoke('git:log', projectDir, 6).then(setLog).catch(() => setLog([]));
        api.invoke('git:worktrees', projectDir).then(setWts).catch(() => setWts([]));
      }
    } catch {
      setSt(null);
    }
  }, [projectDir]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [refresh, running]);
  useEffect(() => setNote(null), [projectDir]);

  if (!st || !st.repo) return null;
  const files = st.files || [];
  const staged = files.filter((f) => f.staged).length;
  const canPush = st.branch && (st.upstream ? st.ahead > 0 : (st.remotes || []).includes('origin') && log.length > 0);

  const act = async (label, fn, okText) => {
    setBusy(label);
    setNote(null);
    try {
      const r = await fn();
      if (okText) setNote({ text: typeof okText === 'function' ? okText(r) : okText });
    } catch (e) {
      setNote({ text: errMsg(e), err: true });
    }
    setBusy('');
    refresh();
  };
  const commit = () => {
    if (!msg.trim() || busy) return;
    act('commit', () => api.invoke('git:commit', projectDir, msg, true), (r) => {
      setMsg('');
      return `Committed ${r.hash}.`;
    });
  };
  const createWt = () => {
    if (busy) return;
    act(
      'worktree',
      async () => {
        const wt = await api.invoke('git:worktreeCreate', projectDir, wtName || '');
        setWtName(null);
        onOpenFolder(wt.path);
        return wt;
      },
      (wt) => `Created the worktree on branch ${wt.branch}. This new session works there.`,
    );
  };
  const removeWt = (w) => {
    const remove = (force) =>
      act('worktree', () => api.invoke('git:worktreeRemove', projectDir, w.path, force), `Removed the worktree. The branch ${w.branch || ''} and its commits are kept.`);
    askConfirm({
      title: 'Remove this worktree?',
      body: `The folder of ${w.branch || base(w.path)} is deleted. Its branch and commits stay, so committed work is not lost.`,
      detail: [w.path, ...(w.sessions ? [`${w.sessions} session${w.sessions === 1 ? '' : 's'} used this folder; they keep their history but can no longer work there.`] : [])],
      confirmLabel: 'Remove worktree',
      onConfirm: async () => {
        try {
          await api.invoke('git:worktreeRemove', projectDir, w.path, false);
          setNote({ text: `Removed the worktree. The branch ${w.branch || ''} and its commits are kept.` });
          refresh();
        } catch (e) {
          const m = errMsg(e);
          if (!/uncommitted changes/.test(m)) return setNote({ text: m, err: true });
          askConfirm({
            title: 'It has uncommitted changes',
            body: `Removing ${w.branch || base(w.path)} anyway deletes those changes for good.`,
            confirmLabel: 'Remove anyway',
            onConfirm: () => remove(true),
          });
        }
      },
    });
  };

  return (
    <Section id="git" title="Changes" right={files.length ? <span className="p-count">{files.length}</span> : null}>
      <div className="p-row" title={st.upstream ? `Tracks ${st.upstream}` : 'This branch has no upstream yet'}>
        <GitBranch size={14} /> <span className="ellip mono">{st.branch || 'detached HEAD'}</span>
        <span className="p-dim">
          {st.upstream ? (st.ahead || st.behind ? `${st.ahead ? `↑${st.ahead}` : ''}${st.ahead && st.behind ? ' ' : ''}${st.behind ? `↓${st.behind}` : ''}` : 'up to date') : 'not pushed'}
        </span>
      </div>
      {st.worktree && <div className="p-dim small git-wt-note">Worktree of {base(st.worktree.repo)}</div>}
      {files.length ? (
        <div className="git-files">
          {files.slice(0, 300).map((f) => {
            const onlyStaged = f.staged && !f.unstaged;
            return (
              <div key={f.path} className={`git-file ${f.staged ? 'staged' : ''}`}>
                <button className="git-file-name" onClick={() => setDiff(f)} title={`${f.label}${f.staged ? (f.unstaged ? ', partly staged' : ', staged') : ''}: ${f.path}`}>
                  <span className={`git-code ${TONE[f.code] || ''}`}>{LETTER[f.code] || f.code}</span>
                  <span className="git-base">{base(f.path)}</span>
                  <span className="git-dir">{dirOf(f.path)}</span>
                </button>
                <button
                  className="icon-btn sm"
                  title={onlyStaged ? 'Unstage' : 'Stage'}
                  disabled={!!busy}
                  onClick={() => act('stage', () => api.invoke(onlyStaged ? 'git:unstage' : 'git:stage', projectDir, [f.path]))}
                >
                  {onlyStaged ? <Minus size={13} /> : <Plus size={13} />}
                </button>
              </div>
            );
          })}
          {files.length > 300 && <div className="p-dim small">… {files.length - 300} more</div>}
        </div>
      ) : (
        <div className="p-empty">
          <GitCommit size={14} /> No uncommitted changes.
        </div>
      )}
      {files.length > 0 && (
        <div className="git-commit">
          <textarea
            className="textarea git-msg"
            rows={2}
            placeholder={staged ? `Message for the ${staged} staged file${staged === 1 ? '' : 's'}` : 'Commit message (commits every change)'}
            value={msg}
            onChange={(e) => setMsg(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commit();
            }}
          />
          <button className="btn small" disabled={!msg.trim() || !!busy} onClick={commit} title="Ctrl+Enter">
            {busy === 'commit' ? 'Committing…' : staged ? `Commit ${staged} staged` : 'Commit all'}
          </button>
        </div>
      )}
      {canPush && (
        <button className="btn small git-push" disabled={!!busy} onClick={() => act('push', () => api.invoke('git:push', projectDir), st.upstream ? 'Pushed.' : `Published ${st.branch} to origin.`)}>
          <CloudUpload size={13} /> {busy === 'push' ? 'Pushing…' : st.upstream ? `Push ${st.ahead} commit${st.ahead === 1 ? '' : 's'}` : `Publish ${st.branch}`}
        </button>
      )}
      {note && <div className={`small git-note ${note.err ? 'err-text' : 'p-dim'}`}>{note.text}</div>}
      {log.length > 0 && (
        <button className="link-btn small" onClick={() => setShowLog((v) => !v)}>
          {showLog ? 'Hide recent commits' : 'Recent commits'}
        </button>
      )}
      {showLog && (
        <div className="git-log">
          {log.map((c) => (
            <div key={c.hash} className="p-row" title={`${c.author}, ${c.when}`}>
              <span className="mono p-dim">{c.hash}</span> <span className="ellip">{c.subject}</span>
              <span className="p-dim">{c.when.replace(/ ago$/, '')}</span>
            </div>
          ))}
        </div>
      )}
      <div className="git-wt">
        {wts
          .filter((w) => !w.main)
          .map((w) => {
            const here = samePath(w.path, projectDir);
            return (
              <div key={w.path} className="p-item">
                <GitFork size={14} />
                <div className="grow">
                  <div className="ellip mono" title={w.path}>
                    {w.branch || base(w.path)}
                  </div>
                  <div className="p-dim small">{here ? 'worktree · this session' : `worktree${w.sessions ? ` · ${w.sessions} session${w.sessions === 1 ? '' : 's'}` : ''}`}</div>
                </div>
                {!here && (
                  <>
                    <button className="icon-btn sm" title="New session in this worktree" onClick={() => onOpenFolder(w.path)}>
                      <Folder size={13} />
                    </button>
                    <button className="icon-btn sm" title="Remove this worktree" disabled={!!busy} onClick={() => removeWt(w)}>
                      <Trash size={13} />
                    </button>
                  </>
                )}
              </div>
            );
          })}
        {!st.worktree &&
          (wtName == null ? (
            <button className="link-btn small" onClick={() => setWtName('')} title="A separate checkout on its own branch, so the session there cannot clash with work here">
              New session in a worktree
            </button>
          ) : (
            <div className="git-wt-new">
              <input
                className="input"
                autoFocus
                placeholder="Name, e.g. fix-login"
                value={wtName}
                onChange={(e) => setWtName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') createWt();
                  if (e.key === 'Escape') setWtName(null);
                }}
              />
              <button className="btn small" disabled={!!busy} onClick={createWt}>
                {busy === 'worktree' ? 'Creating…' : 'Create'}
              </button>
            </div>
          ))}
      </div>
      {diff && <DiffModal dir={projectDir} file={diff} onClose={() => setDiff(null)} />}
    </Section>
  );
}
