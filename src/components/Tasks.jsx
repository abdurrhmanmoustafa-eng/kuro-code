import React, { useState } from 'react';
import { Check, ChevronDown, ChevronRight } from '../icons.js';

function Mark({ status }) {
  return (
    <span className={`tk-mark ${status}`} aria-hidden="true">
      {status === 'completed' ? <Check size={11} strokeWidth={3} trigger="none" /> : status === 'in_progress' ? <i /> : null}
    </span>
  );
}
const SAY = { completed: 'Done: ', in_progress: 'In progress: ', pending: 'To do: ' };

// The agent's task list, kept at the end of the conversation while it works. When the run is over and
// everything is done it folds to one line; the Workspace panel keeps the full list too.
export default function TaskCard({ view }) {
  const [open, setOpen] = useState(false);
  const todos = view.todos || [];
  if (!todos.length) return null;
  let update = null; // the list as it was last sent since the user's last message
  for (let i = view.items.length - 1; i >= 0 && !update; i--) {
    const it = view.items[i];
    if (it.kind === 'user') break;
    if (it.kind === 'tool' && it.name === 'TodoWrite') update = it;
  }
  const done = todos.filter((t) => t.status === 'completed').length;
  const finished = done === todos.length;
  if (!update && !(view.running && !finished)) return null;
  const folded = finished && !view.running;
  const intro = update && update.input && update.input.intro;
  return (
    <section className={`task-card fade-in ${folded ? 'folded' : ''}`} aria-label="Tasks">
      {folded ? (
        <button className="tk-head" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Mark status="completed" /> All {todos.length} tasks done {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      ) : (
        <div className="tk-intro">
          <span className="grow">{intro || 'Working through these steps.'}</span>
          <span className="tiny tabular">
            {done}/{todos.length}
          </span>
        </div>
      )}
      {(!folded || open) && (
        <ol className="tk-list">
          {todos.map((t, i) => (
            <li key={i} className={t.status}>
              <Mark status={t.status} />
              <span className="sr-only">{SAY[t.status]}</span>
              <span>{t.content}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// What the agent is doing right now, in a few words, for the line above the message box.
export function activity(view, label) {
  if (view.items.some((i) => i.kind === 'ask' && !i.resolved)) return 'Waiting for your answer';
  const doing = (view.todos || []).find((t) => t.status === 'in_progress');
  if (doing) return doing.activeForm || doing.content;
  for (let i = view.items.length - 1; i >= 0; i--) {
    const it = view.items[i];
    if (it.kind === 'user') break;
    if (it.kind === 'tool' && it.status === 'running') return `${label(it.name)}${it.summary ? ` ${String(it.summary).split('\n')[0].slice(0, 80)}` : ''}`;
  }
  return '';
}
