import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, FileDiff, KeyRound, Play, RotateCw, ShieldAlert, ShieldCheck, Square, Users, Workflow } from '../icons.js';
import Markdown from '../components/Markdown.jsx';
import DiffView from '../components/DiffView.jsx';
import { FilterBadge, KEY_LABEL, STATUS, StatusIcon, When, Who } from './common.jsx';

const ROW_ICON = { workflow: Workflow, key: KeyRound, member: Users, filter: ShieldCheck, run: ShieldAlert };

// ------------------------------------------------------------------ the prompt box
export function RunBox({ team, who, call, toast, draft, setDraft, onKeys }) {
  const [busy, setBusy] = useState(false);
  const area = useRef(null);
  const set = (p) => setDraft((d) => ({ ...d, ...p }));
  const mine = team.me.id;
  const others = who.active.filter((p) => p.id !== mine);
  const runAs = who.active.find((p) => p.id === draft.runAs) || who.get(mine);
  const self = runAs.id === mine;
  const wf = team.workflows.find((w) => w.id === draft.workflowId) || null;

  // Which keys this run may use, and why not when it may not.
  const ownOff = !runAs.key ? (self ? 'You have not saved a key yet' : `${runAs.name} has not saved a key`) : !self && !runAs.shareKey ? `${runAs.name} has not allowed their own key for runs you start` : '';
  const sharedOff = team.sharedKey ? '' : 'There is no shared key yet';
  const mode = draft.keyMode && !(draft.keyMode === 'individual' ? ownOff : sharedOff) ? draft.keyMode : !ownOff ? 'individual' : 'shared';
  const blocked = mode === 'shared' && sharedOff ? (self ? 'Add an API key to run something.' : `${ownOff}, and there is no shared key.`) : '';
  const key = mode === 'shared' ? team.sharedKey : runAs.key;

  const send = async () => {
    if (busy || blocked || (!wf && !draft.prompt.trim())) return;
    setBusy(true);
    try {
      await call('POST', '/api/runs', { prompt: draft.prompt, workflowId: wf ? wf.id : null, runAs: runAs.id, keyMode: mode, files: draft.files });
      set({ prompt: '' }); // the run shows up in the feed by itself
    } catch (e) {
      toast(e.message, true);
    }
    setBusy(false);
  };

  return (
    <section className="tm-box" aria-label="Start a run">
      <textarea
        ref={area}
        value={draft.prompt}
        rows={3}
        aria-label="Prompt"
        placeholder={wf ? `Details for "${wf.name}" (optional)` : self ? 'What should be done in the shared folder?' : `What should be done for ${runAs.name}?`}
        onChange={(e) => set({ prompt: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
        }}
      />
      <div className="tm-box-row">
        <label>
          <span>Run</span>
          <select className="select" value={wf ? wf.id : ''} onChange={(e) => set({ workflowId: e.target.value || null })}>
            <option value="">This prompt</option>
            {team.workflows.map((w) => (
              <option key={w.id} value={w.id}>
                Workflow: {w.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Run as</span>
          <select className="select" value={runAs.id} onChange={(e) => set({ runAs: e.target.value })}>
            <option value={mine}>You</option>
            {others.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>API key</span>
          <select className="select" value={mode} onChange={(e) => set({ keyMode: e.target.value })}>
            <option value="individual" disabled={!!ownOff}>
              {self ? 'Your key' : `${runAs.name}'s key`}
              {ownOff ? ' (not available)' : ''}
            </option>
            <option value="shared" disabled={!!sharedOff}>
              Shared key{sharedOff ? ' (not set)' : ''}
            </option>
          </select>
        </label>
        <label className="tm-check">
          <input type="checkbox" checked={draft.files} onChange={(e) => set({ files: e.target.checked })} /> Can change shared files
        </label>
        <button className="btn primary" onClick={send} disabled={busy || !!blocked || (!wf && !draft.prompt.trim())} title="Ctrl+Enter">
          <Play size={14} /> {self ? 'Run' : `Run for ${runAs.name}`}
        </button>
      </div>
      <div className="tm-box-note">
        {blocked ? (
          <>
            {blocked}{' '}
            <button className="linkish" onClick={onKeys}>
              Open Keys & people
            </button>
          </>
        ) : (
          <>
            {self ? '' : `Labelled as requested by you, executed as ${runAs.name}. `}
            {key ? `Uses ${key.model} from ${key.name}.` : ''}
            {!self && ownOff && mode === 'shared' ? ` ${ownOff}.` : ''}
          </>
        )}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ the feed
function RunCard({ run, who, live, onOpen, onStop }) {
  const going = run.status === 'running' || run.status === 'queued';
  const text = going ? (live && live.text) || '' : run.status === 'failed' ? run.error || run.output : run.output;
  const steps = run.steps.length > 1;
  return (
    <article className={`tm-run ${run.status}`}>
      <button className="tm-run-main" onClick={onOpen}>
        <span className="tm-run-top">
          <StatusIcon status={run.status} />
          <b>{run.title}</b>
          <When at={run.created_at} />
        </span>
        <Who who={who} by={run.requested_by} as={run.executed_as} />
        {steps && (
          <span className="tm-steps">
            {run.steps.map((s, i) => (
              <span key={i} className={s.status}>
                <StatusIcon status={s.status} size={12} /> {s.name}
              </span>
            ))}
          </span>
        )}
        {run.status === 'queued' && <span className="tm-run-text dim">Waiting for another run to finish with the shared folder.</span>}
        {live && live.note && going && <span className="tm-run-text dim">{live.note}</span>}
        {text && <span className={`tm-run-text ${run.status === 'failed' ? 'err' : ''} ${going ? 'live' : ''}`}>{going ? text.slice(-420) : text.slice(0, 420)}</span>}
        <span className="tm-run-foot">
          <FilterBadge status={run.filter_status} />
          <span>
            {run.model}<i>, {KEY_LABEL[run.key_mode]}</i>
          </span>
          {run.files.length > 0 && (
            <span className="tm-files">
              <FileDiff size={13} trigger="none" /> {run.files.slice(0, 3).map((f) => `${f.path} ${f.change}`).join(', ')}
              {run.files.length > 3 ? ` and ${run.files.length - 3} more` : ''}
            </span>
          )}
        </span>
      </button>
      {going && run.source === 'workspace' && (
        <button className="btn small tm-stop" onClick={onStop}>
          <Square size={12} /> Stop
        </button>
      )}
    </article>
  );
}

export function Feed({ team, who, text, call, toast, onOpen, older }) {
  const [more, setMore] = useState(true);
  const items = useMemo(
    () =>
      [
        ...team.runs.map((r) => ({ at: r.created_at, id: r.id, run: r })),
        ...team.activity.filter((a) => !a.action.startsWith('run.') || a.action === 'run.refused').map((a) => ({ at: a.at, id: `a${a.seq}`, act: a })),
      ].sort((a, b) => b.at - a.at),
    [team.runs, team.activity],
  );
  if (!items.length) return <p className="tm-empty">Nothing has run yet. What either of you starts shows up here right away.</p>;
  return (
    <div className="tm-feed" aria-live="polite">
      {items.map(({ id, run, act }) => {
        if (run) return <RunCard key={id} run={run} who={who} live={text[run.id]} onOpen={() => onOpen(run.id)} onStop={() => call('POST', `/api/runs/${run.id}/cancel`, {}).catch((e) => toast(e.message, true))} />;
        const I = ROW_ICON[act.action.split('.')[0]] || Users;
        return (
          <div key={id} className={`tm-row ${act.result}`}>
            <I size={14} trigger="none" />
            <span>
              <b>{who.name(act.requested_by)}</b> {act.requested_by ? act.summary.charAt(0).toLowerCase() + act.summary.slice(1) : act.summary}
            </span>
            <When at={act.at} />
          </div>
        );
      })}
      {more && team.activity.length + team.runs.length >= 50 && (
        <button className="btn small ghost tm-more" onClick={() => older().then((n) => setMore(n > 0)).catch((e) => toast(e.message, true))}>
          Show older
        </button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ one run
export function RunView({ id, team, who, live, call, toast, onBack, onAgain }) {
  const [run, setRun] = useState(null);
  const short = team.runs.find((r) => r.id === id);
  // Fetched again whenever the short version changes: a step ended, a file changed, the run finished.
  const version = short ? `${short.status}|${short.steps.map((s) => s.status).join()}|${short.tokens_out}|${short.files.length}` : '';
  useEffect(() => {
    let on = true;
    call('GET', `/api/runs/${id}`)
      .then((r) => on && setRun(r))
      .catch((e) => on && toast(e.message, true));
    return () => {
      on = false;
    };
  }, [id, version, call]);
  if (!run) return <p className="tm-empty">Opening…</p>;
  const going = run.status === 'running' || run.status === 'queued';
  const liveText = (live && live.text) || run.live;
  const took = run.started_at && run.finished_at ? Math.round((run.finished_at - run.started_at) / 1000) : 0;
  return (
    <div className="tm-detail">
      <button className="btn small ghost tm-back" onClick={onBack}>
        <ArrowLeft size={14} /> Activity
      </button>
      <header>
        <h2>
          <StatusIcon status={run.status} size={18} /> {run.title}
        </h2>
        <Who who={who} by={run.requested_by} as={run.executed_as} />
        <div className="tm-run-foot">
          <span>{(STATUS[run.status] || {}).label}</span>
          <When at={run.created_at} />
          {took > 0 && <span>{took < 90 ? `${took} s` : `${Math.round(took / 60)} min`}</span>}
          <span>
            {run.model}<i> at {run.host}, {KEY_LABEL[run.key_mode]}</i>
          </span>
          <span>{(run.tokens_in + run.tokens_out).toLocaleString()} tokens</span>
          <FilterBadge status={run.filter_status} />
        </div>
      </header>
      {run.error && <div className="notice error">{run.error}</div>}
      {run.filter_notes.map((n) => (
        <div className="notice warn" key={n}>
          <ShieldAlert size={15} /> {n}
        </div>
      ))}
      {run.source === 'workspace' && !going && (
        <div className="tm-actions">
          <button className="btn small" onClick={() => onAgain(run)}>
            <RotateCw size={13} /> Use this prompt again
          </button>
        </div>
      )}
      {run.steps.map((s, i) => (
        <section key={i} className="tm-step">
          <h3>
            <StatusIcon status={s.status} size={15} /> {run.steps.length > 1 ? `${i + 1}. ${s.name}` : 'Result'}
          </h3>
          {(s.prompt || run.prompt) && (
            <details open={run.steps.length === 1}>
              <summary>Prompt</summary>
              <pre className="tm-prompt">{s.prompt || run.prompt}</pre>
            </details>
          )}
          {s.actions && s.actions.length > 0 && (
            <ul className="tm-acts">
              {s.actions.map((a) => (
                <li key={a.id} className={a.failed ? 'failed' : ''}>
                  <b>{a.tool}</b> {a.text}
                  {a.failed ? ' (did not work)' : ''}
                </li>
              ))}
            </ul>
          )}
          {s.status === 'running' ? <Markdown text={live && live.step !== i ? '' : liveText} /> : s.output ? <Markdown text={s.output} /> : s.status === 'done' ? <p className="tiny">No text answer.</p> : null}
        </section>
      ))}
      {run.files.length > 0 && (
        <section className="tm-step">
          <h3>
            <FileDiff size={15} /> Files changed
          </h3>
          {run.files.map((f) => (f.after == null ? <p key={f.path} className="mono tm-file">{f.path} <span className="tiny">{f.change}</span></p> : <DiffView key={f.path} file={f.path} oldText={f.before} newText={f.after} />))}
        </section>
      )}
    </div>
  );
}

