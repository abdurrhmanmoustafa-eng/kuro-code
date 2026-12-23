import React, { useEffect, useState } from 'react';
import { CalendarClock, Plus, Play, Trash as Trash2, FolderOpen } from '../icons.js';
import { api, errMsg } from '../api.js';

const PRESETS = [
  ['Every hour', '0 * * * *'],
  ['Every day at 09:00', '0 9 * * *'],
  ['Weekdays at 09:00', '0 9 * * 1-5'],
  ['Mondays at 09:00', '0 9 * * 1'],
  ['Custom', ''],
];
const MODES = [
  ['ask', 'Ask first: steps that need approval wait for you'],
  ['plan', 'Plan only: reads and reports, changes nothing'],
  ['acceptEdits', 'Accept edits: file edits go ahead, commands ask'],
  ['auto', 'Full auto: no approvals (deny rules still apply)'],
];
const EMPTY = { name: '', prompt: '', cron: '0 9 * * 1-5', projectDir: '', permissionMode: 'ask', enabled: true };

function when(t) {
  if (!t) return '';
  const d = new Date(t);
  const same = d.toDateString() === new Date().toDateString();
  return same ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function Form({ initial, projectDir, onDone, onCancel, toast }) {
  const [f, setF] = useState({ ...EMPTY, projectDir: projectDir || '', ...initial });
  const [preview, setPreview] = useState(null);
  const [err, setErr] = useState('');
  const preset = PRESETS.find(([, c]) => c === f.cron) ? f.cron : '';
  useEffect(() => {
    let live = true;
    api.invoke('schedules:describe', f.cron).then((p) => live && setPreview(p));
    return () => {
      live = false;
    };
  }, [f.cron]);
  const set = (patch) => setF((x) => ({ ...x, ...patch }));
  const pick = async () => {
    const dir = await api.invoke('dialog:openFolder');
    if (dir) set({ projectDir: dir });
  };
  const save = async () => {
    try {
      setErr('');
      await api.invoke('schedules:save', f);
      toast(f.id ? 'Schedule saved.' : 'Schedule added. It runs while Kuro Code is open.');
      onDone();
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  return (
    <div className="card sched-form">
      <div className="field">
        <label>Name</label>
        <input className="input" value={f.name} placeholder="Morning check" onChange={(e) => set({ name: e.target.value })} />
      </div>
      <div className="field">
        <label>What should it do?</label>
        <textarea className="textarea sched-prompt" value={f.prompt} placeholder="Run the tests. If any fail, find out why and write a short report." onChange={(e) => set({ prompt: e.target.value })} />
      </div>
      <div className="field">
        <label>Project folder</label>
        <div className="sched-row">
          <input className="input mono" value={f.projectDir} placeholder="C:\\path\\to\\project" onChange={(e) => set({ projectDir: e.target.value })} />
          <button className="btn small" onClick={pick}>
            <FolderOpen size={14} /> Choose
          </button>
        </div>
      </div>
      <div className="field">
        <label>When</label>
        <div className="sched-row">
          <select className="select" value={preset} onChange={(e) => e.target.value && set({ cron: e.target.value })}>
            {PRESETS.map(([label, c]) => (
              <option key={label} value={c}>
                {label}
              </option>
            ))}
          </select>
          <input className="input mono" value={f.cron} onChange={(e) => set({ cron: e.target.value })} title="minute hour day month weekday" />
        </div>
        <span className="help">
          {preview ? (preview.ok ? `${preview.text}. Next: ${when(preview.next)}.` : preview.text) : ' '} Five cron fields in local time: minute hour day month weekday. It runs while Kuro Code is open; a time missed while it was closed runs once when it opens.
        </span>
      </div>
      <div className="field">
        <label>Permissions</label>
        <select className="select" value={f.permissionMode} onChange={(e) => set({ permissionMode: e.target.value })}>
          {MODES.map(([m, label]) => (
            <option key={m} value={m}>
              {label}
            </option>
          ))}
        </select>
        <span className="help">Your permission rules and hooks apply as in any session. With "Ask first", a step that needs approval waits in the session and you get a notification.</span>
      </div>
      {err && <div className="err-text tiny">{err}</div>}
      <div className="sched-row" style={{ marginTop: 6 }}>
        <button className="btn primary" onClick={save}>
          {f.id ? 'Save' : 'Add schedule'}
        </button>
        <button className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export default function Schedules({ projectDir, toast, onOpenSession }) {
  const [list, setList] = useState([]);
  const [editing, setEditing] = useState(null);
  const load = () => api.invoke('schedules:list').then(setList).catch((e) => toast(errMsg(e), true));
  useEffect(() => {
    load();
    const off = api.on('schedules:changed', load);
    const t = setInterval(load, 15000);
    return () => {
      off && off();
      clearInterval(t);
    };
  }, []);
  const MODE = { plan: 'plan only', ask: 'asks first', acceptEdits: 'accepts edits', auto: 'full auto' };
  const run = async (s) => {
    try {
      const sid = await api.invoke('schedules:runNow', s.id);
      toast(`Started "${s.name}".`);
      load();
      if (onOpenSession) onOpenSession(sid);
    } catch (e) {
      toast(errMsg(e), true);
    }
  };
  return (
    <>
      <h2>Scheduled tasks</h2>
      <p className="desc">
        Prompts that Kuro Code runs on a schedule in a project folder: a morning test run, a weekly dependency check, a nightly summary of new commits. Each run is a new session you can open from the sidebar.
        They run while Kuro Code is open (it can stay in the background).
      </p>
      {editing ? (
        <Form
          initial={editing}
          projectDir={projectDir}
          toast={toast}
          onCancel={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            load();
          }}
        />
      ) : (
        <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
          <button className="btn primary" onClick={() => setEditing({})}>
            <Plus size={14} /> New scheduled task
          </button>
        </div>
      )}
      {!list.length && !editing && <div className="tiny">No scheduled tasks yet.</div>}
      {list.map((s) => (
        <div className={`card sched-card ${s.enabled ? '' : 'off'}`} key={s.id}>
          <div className="card-head">
            <CalendarClock size={16} />
            <div className="grow">
              <div className="card-title">
                {s.name} {s.running && <span className="badge ok-badge">running</span>}
                {!s.enabled && <span className="badge">paused</span>}
              </div>
              <div className="card-sub">
                {s.describe}
                {s.enabled && s.next ? ` · next ${when(s.next)}` : ''}
                {s.lastRun ? ` · last ${when(s.lastRun)}` : ''}
              </div>
              <div className="tag-list">
                <span className="tag" title={s.projectDir}>
                  {s.projectDir.split(/[\\/]/).filter(Boolean).pop()}
                </span>
                <span className="tag">{MODE[s.permissionMode] || s.permissionMode}</span>
                <span className="tag mono">{s.cron}</span>
              </div>
              {s.lastError && <div className="err-text tiny">Last run failed: {s.lastError}</div>}
            </div>
            {!editing && (
              <div className="sched-actions">
                <button className={`toggle ${s.enabled ? 'on' : ''}`} title={s.enabled ? 'Pause' : 'Resume'} aria-pressed={!!s.enabled} onClick={() => api.invoke('schedules:toggle', s.id, !s.enabled).then(load)} />
                <button className="btn small ghost" title="Run now" onClick={() => run(s)} disabled={s.running}>
                  <Play size={13} /> Run now
                </button>
                {s.lastSessionId && onOpenSession && (
                  <button className="btn small ghost" onClick={() => onOpenSession(s.lastSessionId)}>
                    Last run
                  </button>
                )}
                <button className="btn small ghost" onClick={() => setEditing(s)}>
                  Edit
                </button>
                <button
                  className="icon-btn sm"
                  title="Delete schedule"
                  onClick={() => {
                    if (window.confirm(`Delete the scheduled task "${s.name}"? Its past sessions stay.`)) api.invoke('schedules:delete', s.id).then(load);
                  }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            )}
          </div>
        </div>
      ))}
    </>
  );
}
