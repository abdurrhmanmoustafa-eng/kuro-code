import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Cpu, Check, KeyRound, RotateCw, ShieldCheck, ShieldQuestion, Zap, ClipboardList, Pencil } from '../icons.js';

export function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => ref.current && !ref.current.contains(e.target) && setOpen(false);
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return { open, setOpen, ref };
}

export const EFFORT_INFO = {
  light: { bars: 1, desc: 'Quick answers and small edits. Fastest and cheapest.' },
  medium: { bars: 2, desc: 'Balanced for everyday coding work.' },
  high: { bars: 3, desc: 'Thorough: explores first, plans, and verifies with tests.' },
  max: { bars: 4, desc: 'Deepest reasoning. Correctness over speed and cost.' },
  ultracode: { bars: 5, desc: 'Autonomous mode for heavy tasks. Plans, builds, tests and keeps going for hours until everything is verified done.' },
};
const EFFORT_LABEL = { light: 'Light', medium: 'Medium', high: 'High', max: 'Max', ultracode: 'Ultracode' };

export function Bars({ n, ultra }) {
  return (
    <span className={`bars ${ultra ? 'ultra' : ''}`}>
      {[1, 2, 3, 4, 5].map((i) => (
        <i key={i} className={i <= n ? 'on' : ''} style={{ height: 4 + i * 2 }} />
      ))}
    </span>
  );
}

export function EffortPicker({ value, onChange }) {
  const p = usePopover();
  const info = EFFORT_INFO[value] || EFFORT_INFO.high;
  const ultra = value === 'ultracode';
  return (
    <div ref={p.ref} style={{ position: 'relative' }}>
      <button className={`pill-btn ${ultra ? 'ultra' : ''} ${p.open ? 'open' : ''}`} onClick={() => p.setOpen(!p.open)} title="Effort level">
        {ultra ? <Zap size={14} /> : <Bars n={info.bars} />}
        <span>{EFFORT_LABEL[value] || 'High'}</span>
      </button>
      {p.open && (
        <div className="popover effort-pop" style={{ left: 0 }}>
          <div className="pop-title">Effort</div>
          {['light', 'medium', 'high', 'max', 'ultracode'].map((id) => (
            <button
              key={id}
              className={`effort-opt ${value === id ? 'active' : ''} ${id === 'ultracode' ? 'ultra-opt' : ''}`}
              onClick={() => {
                onChange(id);
                p.setOpen(false);
              }}
            >
              {id === 'ultracode' ? <Zap size={16} style={{ color: 'var(--ultra)' }} /> : <Bars n={EFFORT_INFO[id].bars} />}
              <div style={{ flex: 1 }}>
                <div className="eo-title">{EFFORT_LABEL[id]}</div>
                <div className="eo-desc">{EFFORT_INFO[id].desc}</div>
              </div>
              {value === id && <Check size={15} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export const MODES = [
  { id: 'ask', label: 'Ask before changes', short: 'Ask', icon: ShieldQuestion, desc: 'Reads freely; asks before editing files or running commands.' },
  { id: 'acceptEdits', label: 'Auto-accept edits', short: 'Accept edits', icon: Pencil, desc: 'Edits files in the project without asking; asks before commands.' },
  { id: 'auto', label: 'Full auto', short: 'Full auto', icon: ShieldCheck, desc: 'Never asks. Best for Ultracode and trusted projects.' },
  { id: 'plan', label: 'Plan only', short: 'Plan', icon: ClipboardList, desc: 'Researches read-only, then asks you to approve its plan before changing anything.' },
];

export function ModePicker({ value, onChange }) {
  const p = usePopover();
  const m = MODES.find((x) => x.id === value) || MODES[0];
  const Icon = m.icon;
  return (
    <div ref={p.ref} style={{ position: 'relative' }}>
      <button className={`pill-btn ${p.open ? 'open' : ''}`} onClick={() => p.setOpen(!p.open)} title="Permissions">
        <Icon size={15} />
        <span>{m.short}</span>
      </button>
      {p.open && (
        <div className="popover" style={{ left: 0, width: 320 }}>
          <div className="pop-title">Permissions</div>
          <div className="pop-list">
            {MODES.map((x) => {
              const I = x.icon;
              return (
                <button
                  key={x.id}
                  className={`pop-item ${value === x.id ? 'active' : ''}`}
                  onClick={() => {
                    onChange(x.id);
                    p.setOpen(false);
                  }}
                >
                  <I size={15} />
                  <span className="pi-main">
                    <span>{x.label}</span>
                    <span className="pi-desc">{x.desc}</span>
                  </span>
                  {value === x.id && <Check size={14} />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function ModelPicker({ providers, provider, model, onChange, onOpenSettings, fetchModels, onError }) {
  const p = usePopover();
  const [q, setQ] = useState('');
  const [fetched, setFetched] = useState({});
  const [loading, setLoading] = useState('');
  const current = providers.find((x) => x.id === provider);
  useEffect(() => {
    if (!p.open) {
      setQ('');
      return;
    }
    // Keep a custom endpoint's list current: quietly reload it each time the menu opens.
    for (const pr of providers) {
      if (pr.custom && pr.baseURL) {
        fetchModels(pr.id)
          .then((list) => setFetched((f) => ({ ...f, [pr.id]: list })))
          .catch(() => {});
      }
    }
  }, [p.open]);
  const groups = useMemo(() => {
    const ql = q.toLowerCase();
    const ordered = [...providers].sort((a, b) => (b.id === provider) - (a.id === provider) || (b.hasKey || b.noKey) - (a.hasKey || a.noKey));
    return ordered
      .map((pr) => {
        const models = [...new Set([...(pr.models || []), ...(fetched[pr.id] || [])])];
        return { pr, models: models.filter((m) => !ql || m.toLowerCase().includes(ql) || pr.name.toLowerCase().includes(ql)) };
      })
      .filter((g) => g.models.length || (!q && (g.pr.custom || g.pr.id === 'lmstudio')));
  }, [providers, fetched, q, provider]);

  const refresh = async (id) => {
    setLoading(id);
    try {
      const list = await fetchModels(id);
      setFetched((f) => ({ ...f, [id]: list }));
    } catch (e) {
      setFetched((f) => ({ ...f, [id]: [] }));
      if (onError) onError(e.message || String(e));
    } finally {
      setLoading('');
    }
  };

  return (
    <div ref={p.ref} style={{ position: 'relative' }}>
      <button className={`pill-btn ${p.open ? 'open' : ''}`} onClick={() => p.setOpen(!p.open)} title="Model">
        <span className="ellip">{model || 'Choose a model'}</span>
        <span className="dim">{current ? current.name.split(' ')[0] : ''}</span>
        <ChevronDown size={13} />
      </button>
      {p.open && (
        <div className="popover" style={{ left: 0, width: 400 }}>
          <input
            className="pop-search"
            autoFocus
            placeholder="Search models, or type any model id and press Enter"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && q.trim()) {
                onChange(provider, q.trim());
                p.setOpen(false);
              }
            }}
          />
          <div className="pop-list">
            {q.trim() && (
              <button
                className="pop-item"
                onClick={() => {
                  onChange(provider, q.trim());
                  p.setOpen(false);
                }}
              >
                <Cpu size={14} />
                <span className="pi-main">
                  <span className="mono">{q.trim()}</span>
                  <span className="pi-desc">Use this model id with {current ? current.name : 'the current provider'}</span>
                </span>
              </button>
            )}
            {groups.map(({ pr, models }) => {
              const usable = pr.hasKey || pr.noKey || pr.custom;
              return (
                <div key={pr.id}>
                  <div className="pop-group">
                    <span>
                      {pr.name} {!usable && '· no key'}
                    </span>
                    <span style={{ display: 'flex', gap: 10 }}>
                      {usable && (
                        <button onClick={() => refresh(pr.id)} title="Fetch the live model list">
                          {loading === pr.id ? 'Loading…' : <><RotateCw size={12} /> Refresh</>}
                        </button>
                      )}
                      {!usable && (
                        <button
                          onClick={() => {
                            p.setOpen(false);
                            onOpenSettings('providers');
                          }}
                        >
                          <KeyRound size={12} /> Add key
                        </button>
                      )}
                    </span>
                  </div>
                  {models.map((m) => (
                    <button
                      key={m}
                      className={`pop-item ${pr.id === provider && m === model ? 'active' : ''}`}
                      style={{ opacity: usable ? 1 : 0.5 }}
                      onClick={() => {
                        onChange(pr.id, m);
                        p.setOpen(false);
                      }}
                    >
                      <span className="pi-main mono">{m}</span>
                      {pr.id === provider && m === model && <Check size={14} />}
                    </button>
                  ))}
                  {!models.length && <div className="tiny" style={{ padding: '2px 10px 6px' }}>Type a model id above, or fetch the list.</div>}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
