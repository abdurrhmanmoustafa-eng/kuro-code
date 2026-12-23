import React, { useEffect, useState } from 'react';
import { Download } from '../icons.js';
import { api, errMsg } from '../api.js';

const count = (n) => `${n} session${n === 1 ? '' : 's'}`;

// Settings → Claude Code: copy its sessions into Kuro Code.
export default function ClaudeImport({ settings, save, toast }) {
  const [st, setSt] = useState(null);
  const load = () => api.invoke('claude:status').then(setSt).catch((e) => toast(errMsg(e), true));
  useEffect(() => {
    load();
    return api.on('claude:changed', (progress) => (progress ? setSt((s) => s && { ...s, progress }) : load()));
  }, []);
  if (!st) return null;
  const go = async () => {
    setSt({ ...st, progress: { done: 0, total: st.waiting } });
    try {
      const r = await api.invoke('claude:import');
      const parts = [r.added && `${count(r.added)} added`, r.updated && `${r.updated} updated`, r.empty && `${r.empty} empty, skipped`, r.failed && `${r.failed} could not be read`].filter(Boolean);
      toast(parts.length ? `${parts.join(', ')}.` : 'Nothing new to add.', !!r.failed);
    } catch (e) {
      toast(errMsg(e), true);
    }
    load();
  };
  const auto = !!settings.claudeSync;
  return (
    <>
      <h2>Claude Code sessions</h2>
      <p className="desc">
        Copies your Claude Code sessions from this computer into the sidebar, under their project folders, so you can read them and carry on in Kuro Code. The originals are only read, never changed.
      </p>
      <div className="card">
        <div className="card-title">{st.found ? `${count(st.found)} found` : 'No Claude Code sessions found on this computer'}</div>
        <div className="card-sub">
          {st.progress ? `Copying ${Math.min(st.progress.done + 1, st.progress.total)} of ${st.progress.total}…` : `${st.copied} in Kuro Code. ${st.waiting ? `${st.waiting} new or changed.` : 'Nothing new to add.'}`}
        </div>
      </div>
      <button className="btn primary" id="claude-import" onClick={go} disabled={!!st.progress || !st.waiting}>
        <Download size={14} /> {st.progress ? 'Adding…' : 'Add all sessions'}
      </button>
      <div className="field" style={{ marginTop: 24 }}>
        <label>
          <input type="checkbox" checked={auto} onChange={(e) => save({ claudeSync: e.target.checked })} /> Add new ones each time Kuro Code opens
        </label>
        <span className="help">
          A session you continue, rename or delete in Kuro Code stays the way you left it. When you continue one, its conversation is sent to the provider you picked in Kuro Code.
        </span>
      </div>
    </>
  );
}
