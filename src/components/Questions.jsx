import React, { useEffect, useRef, useState } from 'react';
import { MessageCircleQuestion, Check, ChevronRight, ArrowLeft } from '../icons.js';

const empty = () => ({ picked: [], other: '' });
const answered = (a) => a.picked.length > 0 || a.other.trim() !== '';

// The agent's questions, popped up above the message box. Pick with the mouse, the arrow keys or the
// number keys, or type an answer. One click answers a single question with one choice.
export default function QuestionPopup({ item, onRespond, mobile }) {
  const qs = item.questions;
  const [at, setAt] = useState(0);
  const [answers, setAnswers] = useState(() => qs.map(empty));
  const [sent, setSent] = useState(false);
  const box = useRef(null);
  const q = qs[at];
  const a = answers[at];
  const last = at === qs.length - 1;

  useEffect(() => {
    if (mobile) return; // focusing would open the phone's keyboard
    const typing = document.querySelector('.composer textarea');
    if (typing && typing.value.trim()) return; // do not take the keyboard from a half-written message
    const first = box.current && box.current.querySelector('.q-opt, .q-other');
    if (first) first.focus();
  }, [at, mobile]);

  const finish = (all) => {
    if (sent) return;
    setSent(true);
    onRespond(item.requestId, { answers: all.map((x) => ({ selected: x.picked, other: x.other.trim() })) });
  };
  const next = (all) => (last ? finish(all) : setAt(at + 1));
  const put = (v) => {
    const all = answers.map((x, i) => (i === at ? v : x));
    setAnswers(all);
    return all;
  };
  const choose = (label) => {
    if (q.multiSelect) put({ ...a, picked: a.picked.includes(label) ? a.picked.filter((x) => x !== label) : [...a.picked, label] });
    else next(put({ picked: [label], other: '' }));
  };
  const onKeyDown = (e) => {
    const inText = e.target.tagName === 'INPUT';
    if (!inText && /^[1-9]$/.test(e.key) && q.options[e.key - 1]) {
      e.preventDefault();
      choose(q.options[e.key - 1].label);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const all = [...box.current.querySelectorAll('.q-opt, .q-other')];
      const i = all.indexOf(document.activeElement);
      e.preventDefault();
      all[(i + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length].focus();
    }
  };

  return (
    <div className="dock-card q-pop fade-in" role="dialog" aria-label="Kuro Code has a question" ref={box} onKeyDown={onKeyDown}>
      <div className="dock-head">
        <MessageCircleQuestion size={15} />
        {qs.length > 1 ? (
          <div className="q-tabs grow">
            {qs.map((x, i) => (
              <button key={i} className={`q-tab ${i === at ? 'on' : ''}`} onClick={() => setAt(i)}>
                {answered(answers[i]) && <Check size={11} />} {x.header || `Question ${i + 1}`}
              </button>
            ))}
          </div>
        ) : (
          <span className="grow">{q.header || 'Kuro Code has a question'}</span>
        )}
        <button className="btn small ghost" onClick={() => onRespond(item.requestId, null)} title="Let Kuro Code decide">
          Skip
        </button>
      </div>
      <div className="q-text">{q.question}</div>
      <div className="q-opts" role={q.multiSelect ? 'group' : 'radiogroup'} aria-label={q.question}>
        {q.options.map((o, i) => {
          const on = a.picked.includes(o.label);
          return (
            <button key={i} className={`q-opt ${on ? 'on' : ''}`} role={q.multiSelect ? 'checkbox' : 'radio'} aria-checked={on} onClick={() => choose(o.label)}>
              <span className={`q-num ${q.multiSelect ? 'box' : ''}`}>{on ? <Check size={12} strokeWidth={2.4} /> : q.multiSelect ? '' : i + 1}</span>
              <span className="q-body">
                <span className="q-label">{o.label}</span>
                {o.description && <span className="q-desc">{o.description}</span>}
              </span>
            </button>
          );
        })}
        <div className="q-type">
          <input
            className="q-other"
            value={a.other}
            placeholder={q.options.length ? 'Or type your own answer' : 'Type your answer'}
            aria-label="Your own answer"
            onChange={(e) => put({ picked: q.multiSelect ? a.picked : [], other: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && answered(a) && next(answers)}
          />
        </div>
      </div>
      {(qs.length > 1 || q.multiSelect || a.other.trim()) && (
        <div className="q-foot">
          {at > 0 && (
            <button className="btn small ghost" onClick={() => setAt(at - 1)}>
              <ArrowLeft size={13} /> Back
            </button>
          )}
          <span className="grow" />
          {q.multiSelect && <span className="tiny">Pick any that apply</span>}
          <button className="btn small primary" disabled={!answered(a) || sent} onClick={() => next(answers)}>
            {last ? 'Send answer' : 'Next'} {!last && <ChevronRight size={13} />}
          </button>
        </div>
      )}
    </div>
  );
}

const said = (a) => [...((a && a.selected) || []), a && a.other].filter(Boolean).join(', ');

// The same questions in the conversation: a pointer while they are open, then what was answered.
export function QuestionCard({ item }) {
  if (!item.resolved) {
    return (
      <div className="q-wait fade-in">
        <MessageCircleQuestion size={14} /> Waiting for your answer below.
      </div>
    );
  }
  const r = item.response;
  return (
    <div className="approval ask resolved">
      {item.questions.map((q, i) => (
        <div key={i} className="q-done">
          <h4>
            <MessageCircleQuestion size={14} /> {q.question}
          </h4>
          <div className="q-answer">{(r && r.answers && said(r.answers[i])) || (r && r.message) || (typeof r === 'string' && r) || 'Skipped'}</div>
        </div>
      ))}
    </div>
  );
}
