// The shared workspace inside the desktop app. Requests go through the main process, which holds the
// sign-in, so this window never sees it.
import React, { useEffect, useMemo, useState } from 'react';
import { api, errMsg } from '../api.js';
import { X } from '../icons.js';
import Door from './Door.jsx';
import Team from './Team.jsx';
import { Toggle } from './People.jsx';

const unwrap = (r) => {
  if (r.ok) return r.data;
  throw Object.assign(new Error(r.error), { status: r.status });
};
const invoke = (...a) =>
  api.invoke(...a).catch((e) => {
    throw new Error(errMsg(e));
  });

const appClient = {
  call: async (method, path, body) => unwrap(await invoke('team:call', method, path, body)),
  live(onMessage, onState) {
    const offs = [api.on('team:event', onMessage), api.on('team:state', (s) => (s.signedIn ? onState(s.connected) : onMessage({ type: 'signedOut' })))];
    invoke('team:status').then((s) => !s.connected && onState(false));
    return () => offs.forEach((off) => off && off());
  },
  download: async (path) => {
    if (api.remote) throw new Error('Download shared files from Kuro Code on your computer, or from the workspace page.');
    unwrap(await invoke('team:download', path));
  },
};

function ShareRuns({ status, onChange }) {
  const [note, setNote] = useState('');
  const say = (p) => p.then(() => true).catch((e) => setNote(e.message));
  const useMine = async () => {
    const s = await api.invoke('settings:get');
    setNote('Saving…');
    if (await say(invoke('team:shareKey', s.provider, s.model).then(unwrap))) setNote('Saved. Everyone here can now pick "Shared workspace key" in the model menu.');
  };
  return (
    <>
      <div className="tm-gap">
        <button className="btn small" id="share-key" onClick={useMine}>
          Use this app&apos;s current API key as the shared key
        </button>
        <div className="tiny">Everyone in the workspace can then use it in Kuro Code, on your bill. They never see the key.</div>
        {note && <div className="tiny">{note}</div>}
      </div>
      <h2 className="tm-h">This app&apos;s sessions</h2>
      {status.oldServer && <div className="notice">The workspace server is an older version. Sessions and the shared key work in the app once its host updates and restarts it.</div>}
      <div className="tm-toggle">
        <Toggle on={status.shareSessions} label="Share my Kuro Code sessions" onChange={(on) => say(invoke('team:shareSessions', on).then(onChange))} />
        <span>
          Share my Kuro Code sessions
          <span className="tiny">
            Everyone here can read and continue all of them, including earlier and imported ones, with the file contents in them. API keys found in them are hidden. Turning this off takes yours back out of the workspace.
            {status.progress ? ` Syncing ${status.progress.done + 1} of ${status.progress.total}…` : ''}
          </span>
        </span>
      </div>
      <div className="tm-toggle">
        <Toggle on={status.shareRuns} label="Show what I run in Kuro Code in the workspace" onChange={(on) => invoke('team:share', on).then(onChange)} />
        <span>
          Show what I run in Kuro Code in the workspace
          <span className="tiny">
            From now on, the other person sees each message you send in any project, the final answer, the names of changed files and the filter status. File contents and earlier sessions are not sent.
          </span>
        </span>
      </div>
    </>
  );
}

export default function TeamWindow({ onClose }) {
  const [status, setStatus] = useState(null);
  const [address, setAddress] = useState('');
  const [note, setNote] = useState('');
  useEffect(() => {
    invoke('team:status').then((s) => {
      setStatus(s);
      setAddress(s.address);
    });
    return api.on('team:state', setStatus);
  }, []);
  useEffect(() => {
    const k = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  const brand = useMemo(() => 'Shared workspace', []);
  if (!status) return null;
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="tm-modal fade-in" role="dialog" aria-modal="true" aria-label="Shared workspace">
        {status.signedIn ? (
          <Team
            client={appClient}
            brand={brand}
            onClose={onClose}
            onSignedOut={(why) => {
              setNote(typeof why === 'string' ? why : '');
              invoke('team:status').then(setStatus);
            }}
            extra={<ShareRuns status={status} onChange={setStatus} />}
          />
        ) : (
          <>
            <button className="icon-btn modal-close" onClick={onClose} title="Close (Esc)">
              <X />
            </button>
            <div className="tm-door-wrap">
              <Door
                address={address}
                onAddress={setAddress}
                note={note || 'Work with one other person, from anywhere. One of you hosts the workspace first: see server/README.md in the Kuro Code repository.'}
                onSubmit={async (kind, body) => {
                  unwrap(await invoke('team:enter', kind, address, body));
                  setNote('');
                }}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
