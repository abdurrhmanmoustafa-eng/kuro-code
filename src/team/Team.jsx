import React, { useCallback, useRef, useState } from 'react';
import { Activity, Files as FilesIcon, History as HistoryIcon, LogOut, Users, WifiOff, Workflow, X } from '../icons.js';
import FilterChip from '../components/FilterChip.jsx';
import { useTeam } from './useTeam.js';
import { people } from './common.jsx';
import { Feed, RunBox, RunView } from './Activity.jsx';
import Workflows from './Workflows.jsx';
import { Files, History } from './Records.jsx';
import People from './People.jsx';

const TABS = [
  ['activity', 'Activity', Activity],
  ['workflows', 'Workflows', Workflow],
  ['files', 'Files', FilesIcon],
  ['history', 'History', HistoryIcon],
  ['people', 'Keys & people', Users],
];

// The shared workspace, signed in. The web page and the desktop app both show this.
export default function Team({ client, onSignedOut, onClose, brand, extra }) {
  const { team, error, connected, text, call, reload, older, update } = useTeam(client, onSignedOut);
  const [tab, setTab] = useState('activity');
  const [open, setOpen] = useState(null);
  const [draft, setDraft] = useState({ prompt: '', workflowId: null, runAs: null, keyMode: null, files: true });
  const [toast, setToast] = useState(null);
  const timer = useRef(0);
  const say = useCallback((t, bad = false) => {
    setToast({ t, bad });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(null), bad ? 7000 : 3000);
  }, []);
  // "me" is not part of the live updates, so this one setting is copied into it here.
  const act = useCallback(
    async (method, path, body) => {
      const r = await call(method, path, body);
      if (path === '/api/me/sharing') update((s) => ({ ...s, me: { ...s.me, shareKey: body.on } }));
      return r;
    },
    [call, update],
  );

  if (!team) {
    return (
      <div className="tm-wait">
        <p>{error || 'Opening the workspace…'}</p>
        <div className="tm-actions">
          {error && (
            <>
              <button className="btn" onClick={reload}>
                Try again
              </button>
              <button className="btn ghost" onClick={() => onSignedOut()}>
                Sign in again
              </button>
            </>
          )}
          {onClose && (
            <button className="btn ghost" onClick={onClose}>
              Close
            </button>
          )}
        </div>
      </div>
    );
  }

  const signOut = async () => {
    await call('POST', '/api/logout', {}).catch(() => {});
    onSignedOut();
  };
  const who = people(team);
  const go = (t) => {
    setOpen(null);
    setTab(t);
  };
  const box = { team, who, call: act, toast: say };
  return (
    <div className="tm">
      <nav className="tm-nav" aria-label="Workspace">
        <div className="tm-brand">{brand}</div>
        <div className="tm-tabs">
          {TABS.map(([id, label, I]) => (
            <button
              key={id}
              className={tab === id ? 'active' : ''}
              aria-current={tab === id ? 'page' : undefined}
              onClick={(e) => {
                go(id);
                e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'center' }); // the row scrolls on a phone
              }}
            >
              <I size={15} /> {label}
            </button>
          ))}
        </div>
        <div className="tm-me">
          <span className="ellip">{team.me.name}</span>
          <button className="icon-btn sm" title="Sign out of the workspace" onClick={signOut}>
            <LogOut size={14} />
          </button>
        </div>
      </nav>
      <div className="tm-main">
        <header className="tm-top">
          <div className="tm-present">
            {who.active.map((p) => (
              <span key={p.id} className={`tm-online ${team.online.includes(p.id) ? 'on' : ''}`} title={team.online.includes(p.id) ? 'Online' : 'Offline'}>
                {p.id === team.me.id ? 'You' : p.name}
              </span>
            ))}
          </div>
          <span className="grow" />
          {!connected && (
            <span className="tm-off">
              <WifiOff size={14} /> Reconnecting
            </span>
          )}
          <FilterChip filter={team.filter} onCheck={() => act('POST', '/api/filter/check', {})} />
          {onClose && (
            <button className="icon-btn" title="Close (Esc)" onClick={onClose}>
              <X />
            </button>
          )}
        </header>
        <div className="tm-body">
          <div className="tm-col">
            {tab === 'activity' && open && (
              <RunView
                key={open}
                id={open}
                {...box}
                live={text[open]}
                onBack={() => setOpen(null)}
                onAgain={(r) => {
                  setDraft((d) => ({ ...d, prompt: r.prompt, workflowId: team.workflows.some((w) => w.id === r.workflow_id) ? r.workflow_id : null, runAs: r.executed_as, files: !!r.files_access }));
                  setOpen(null);
                }}
              />
            )}
            {tab === 'activity' && !open && (
              <>
                <RunBox {...box} draft={draft} setDraft={setDraft} onKeys={() => go('people')} />
                <Feed {...box} text={text} older={older} onOpen={setOpen} />
              </>
            )}
            {tab === 'workflows' && (
              <Workflows
                {...box}
                onRun={(w) => {
                  setDraft((d) => ({ ...d, workflowId: w.id }));
                  go('activity');
                }}
              />
            )}
            {tab === 'files' && <Files {...box} client={client} />}
            {tab === 'history' && <History {...box} />}
            {tab === 'people' && <People {...box} onSignedOut={onSignedOut} extra={extra} />}
          </div>
        </div>
      </div>
      {toast && (
        <div className={`toast fade-in ${toast.bad ? 'error' : ''}`} role="status">
          {toast.t}
        </div>
      )}
    </div>
  );
}
