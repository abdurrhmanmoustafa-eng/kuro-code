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
    if (api.remote) throw new Error('Download shared files from K3 Labs on your computer, or from the workspace page.');
    unwrap(await invoke('team:download', path));
  },
};

function ShareRuns({ status, onChange }) {
  return (
    <>
      <h2 className="tm-h">This app&apos;s sessions</h2>
      <div className="tm-toggle">
        <Toggle on={status.shareRuns} label="Show what I run in K3 Labs in the workspace" onChange={(on) => invoke('team:share', on).then(onChange)} />
        <span>
          Show what I run in K3 Labs in the workspace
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
                note={note || 'Work with one other person, from anywhere. One of you hosts the workspace first: see server/README.md in the K3 Labs repository.'}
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
