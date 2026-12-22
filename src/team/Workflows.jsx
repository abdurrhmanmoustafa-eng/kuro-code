import React, { useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Play, Plus, Trash, Workflow } from '../icons.js';
import { When } from './common.jsx';

function Editor({ initial, call, toast, onDone }) {
  const [w, setW] = useState({ name: '', description: '', steps: [{ name: '', prompt: '' }], ...initial });
  const [err, setErr] = useState('');
  const steps = (fn) => setW((x) => ({ ...x, steps: fn([...x.steps]) }));
  const setStep = (i, p) => steps((s) => s.map((x, k) => (k === i ? { ...x, ...p } : x)));
  const move = (i, d) =>
    steps((s) => {
      const [x] = s.splice(i, 1);
      s.splice(i + d, 0, x);
      return s;
    });
  const save = async () => {
    try {
      const { name, description, version } = w;
      const body = { name, description, version, steps: w.steps.map((s) => ({ name: s.name, prompt: s.prompt })) };
      await (w.id ? call('PUT', `/api/workflows/${w.id}`, body) : call('POST', '/api/workflows', body));
      toast(w.id ? 'Saved.' : 'Workflow added.');
      onDone();
    } catch (e) {
      setErr(e.message);
    }
  };
  return (
    <div className="tm-form">
      <h2>{w.id ? 'Edit workflow' : 'New workflow'}</h2>
      <div className="field">
        <label htmlFor="wf-name">Name</label>
        <input id="wf-name" className="input" value={w.name} maxLength={80} placeholder="Plan and review" onChange={(e) => setW({ ...w, name: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="wf-desc">What it is for</label>
        <input id="wf-desc" className="input" value={w.description} maxLength={500} placeholder="Optional" onChange={(e) => setW({ ...w, description: e.target.value })} />
      </div>
      <p className="tiny">
        Steps run in order and each one sees the work before it. Write <code>{'{{input}}'}</code> where the text typed for a run should go.
      </p>
      {w.steps.map((s, i) => (
        <div className="card" key={i}>
          <div className="tm-step-head">
            <span className="tm-num">{i + 1}</span>
            <input className="input" value={s.name} maxLength={80} aria-label={`Name of step ${i + 1}`} placeholder={`Step ${i + 1}`} onChange={(e) => setStep(i, { name: e.target.value })} />
            <button className="icon-btn sm" title="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
              <ArrowUp size={14} />
            </button>
            <button className="icon-btn sm" title="Move down" disabled={i === w.steps.length - 1} onClick={() => move(i, 1)}>
              <ArrowDown size={14} />
            </button>
            <button className="icon-btn sm" title="Remove step" disabled={w.steps.length === 1} onClick={() => steps((x) => x.filter((_, k) => k !== i))}>
              <Trash size={14} />
            </button>
          </div>
          <textarea className="textarea sched-prompt" value={s.prompt} aria-label={`Prompt of step ${i + 1}`} placeholder="What should happen in this step?" onChange={(e) => setStep(i, { prompt: e.target.value })} />
        </div>
      ))}
      <button className="btn small" onClick={() => steps((x) => [...x, { name: '', prompt: '' }])} disabled={w.steps.length >= 20}>
        <Plus size={13} /> Add step
      </button>
      {err && <div className="notice error tm-gap">{err}</div>}
      <div className="tm-actions tm-gap">
        <button className="btn primary" onClick={save}>
          {w.id ? 'Save' : 'Add workflow'}
        </button>
        <button className="btn ghost" onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export default function Workflows({ team, who, call, toast, onRun }) {
  const [editing, setEditing] = useState(null);
  const [asking, setAsking] = useState(null);
  if (editing) return <Editor initial={editing} call={call} toast={toast} onDone={() => setEditing(null)} />;
  const remove = async (w) => {
    setAsking(null);
    try {
      await call('DELETE', `/api/workflows/${w.id}`);
      toast('Deleted. Its steps are kept in the history.');
    } catch (e) {
      toast(e.message, true);
    }
  };
  return (
    <>
      <div className="tm-title">
        <h2>Workflows</h2>
        <button className="btn small primary" onClick={() => setEditing({})}>
          <Plus size={13} /> New workflow
        </button>
      </div>
      {!team.workflows.length && <p className="tm-empty">A workflow is a list of prompts that run one after another. Save one here and either of you can run it, for yourself or for the other person.</p>}
      {team.workflows.map((w) => (
        <div className="card" key={w.id}>
          <div className="card-head">
            <Workflow size={16} />
            <div className="grow">
              <div className="card-title">{w.name}</div>
              <div className="card-sub">
                {w.description ? `${w.description} · ` : ''}
                {w.steps.map((s) => s.name).join(' → ')}
              </div>
              <div className="tiny">
                Last changed by {who.name(w.updated_by)}, <When at={w.updated_at} />
              </div>
            </div>
            <div className="tm-actions">
              {asking === w.id ? (
                <>
                  <button className="btn small danger" onClick={() => remove(w)}>
                    Delete for both
                  </button>
                  <button className="btn small ghost" onClick={() => setAsking(null)}>
                    Keep
                  </button>
                </>
              ) : (
                <>
                  <button className="btn small" onClick={() => onRun(w)}>
                    <Play size={13} /> Run
                  </button>
                  <button className="icon-btn sm" title="Edit" onClick={() => setEditing(w)}>
                    <Pencil size={14} />
                  </button>
                  <button className="icon-btn sm" title="Delete" onClick={() => setAsking(w.id)}>
                    <Trash size={14} />
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      ))}
    </>
  );
}
