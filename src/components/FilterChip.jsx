import React, { useEffect, useRef, useState } from 'react';
import { RotateCw, Settings as SettingsIcon, ShieldAlert, ShieldCheck } from '../icons.js';

// The model filter's status: healthy, warning or fallback, with the time of the last check. Used in
// the app's top bar and in the shared workspace.
export const FILTER = {
  healthy: { label: 'Healthy', cls: 'ok' },
  warning: { label: 'Warning', cls: 'warn' },
  fallback: { label: 'Fallback', cls: 'fallback' },
  unknown: { label: 'Not checked', cls: 'off' },
};
export const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const stamp = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const secs = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const RESULT = { pass: 'passed', fail: 'failed', 'no answer': 'got no answer' };

export default function FilterChip({ filter, onCheck, onSettings, align = 'right' }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => box.current && !box.current.contains(e.target) && setOpen(false);
    const key = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('mousedown', away);
    window.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', key, true);
    };
  }, [open]);
  if (!filter) return null;
  const known = !!filter.model;
  const s = FILTER[known ? filter.status : 'unknown'] || FILTER.unknown;
  const check = async () => {
    setBusy(true);
    setErr('');
    try {
      await onCheck();
    } catch (e) {
      setErr(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
    setBusy(false);
  };
  const c = filter.lastCanary;
  const r = filter.lastRequest;
  const I = s.cls === 'ok' || s.cls === 'off' ? ShieldCheck : ShieldAlert;
  const checking = busy || filter.checking;
  return (
    <div className="fchip-wrap" ref={box}>
      <button className={`ghost-btn fchip ${s.cls}`} onClick={() => setOpen(!open)} aria-expanded={open} title={known ? `Model filter: ${s.label.toLowerCase()}. ${filter.reason || ''}` : 'Model filter: no requests yet'}>
        <I size={15} />
        <span className="fchip-label">{s.label}</span>
        {filter.checkedAt && <time className="fchip-time">{clock(filter.checkedAt)}</time>}
      </button>
      {open && (
        <div className={`fpop fade-in ${align}`} role="dialog" aria-label="Model filter">
          <div className="fpop-head">
            <span className={`fdot ${s.cls}`} />
            <b>{s.label}</b>
            {known && filter.since && <span className="tiny">since {stamp(filter.since)}</span>}
          </div>
          <p className="fpop-why">{known ? filter.reason || 'Replies look like the model you asked for.' : 'Send a message and the filter starts watching the replies.'}</p>
          {known && (
            <dl className="fpop-kv">
              <dt>Model</dt>
              <dd>
                {filter.model} <span className="tiny">{filter.host}</span>
              </dd>
              <dt>Canary check</dt>
              <dd>
                {checking ? 'Asking now…' : c ? `${RESULT[c.result] || c.result} at ${clock(c.at)} (${c.why})` : filter.canary === false ? 'Off for this model' : 'Not asked yet'}
                {!checking && c && c.result === 'fail' && (
                  <span className="tiny mono fpop-ans">
                    expected {c.expected}, got {c.got || 'nothing'}
                  </span>
                )}
              </dd>
              {r && (
                <>
                  <dt>Last reply</dt>
                  <dd className={r.warnings.length ? 'warn-text' : ''}>{r.via === 'fallback' ? `From the fallback (${r.host})` : r.served ? `Reports ${r.served}` : 'Names no model'}</dd>
                  <dt>First token</dt>
                  <dd>
                    {secs(r.ttftMs)} <span className="tiny">of {secs(r.totalMs)} in all</span>
                  </dd>
                  <dt>Speed</dt>
                  <dd>
                    {r.tps ? `${Math.round(r.tps)} tokens/s` : 'Too short to measure'} <span className="tiny">{filter.baseline && filter.baseline.samples ? `usually ${Math.round(filter.baseline.tps)}` : 'learning what is usual'}</span>
                  </dd>
                  <dt>Length</dt>
                  <dd>
                    {r.outputTokens.toLocaleString()} tokens <span className="tiny">{r.responseChars.toLocaleString()} characters</span>
                  </dd>
                </>
              )}
              <dt>Fallback</dt>
              <dd>{filter.fallback && filter.fallback.configured ? filter.fallback.host : 'Not set'}</dd>
            </dl>
          )}
          {filter.log && filter.log.length > 0 && (
            <ol className="fpop-log">
              {filter.log.slice(0, 8).map((e, i) => (
                <li key={`${e.at}-${i}`} className={e.level}>
                  <time>{stamp(e.at)}</time>
                  <span>{e.text}</span>
                </li>
              ))}
            </ol>
          )}
          {err && <div className="err-text tiny">{err}</div>}
          <div className="fpop-foot">
            <button className="btn small" onClick={check} disabled={checking || !known}>
              <RotateCw size={13} className={checking ? 'spin' : ''} /> {checking ? 'Checking' : 'Check now'}
            </button>
            {onSettings && (
              <button
                className="btn small ghost"
                onClick={() => {
                  setOpen(false);
                  onSettings();
                }}
              >
                <SettingsIcon size={13} /> Filter settings
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
