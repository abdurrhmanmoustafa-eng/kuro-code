import React, { useEffect, useState } from 'react';
import { api, errMsg } from '../api.js';
import { FILTER, stamp } from './FilterChip.jsx';

// Settings → Model filter: the canary question and the fallback provider.
export default function FilterSettings({ toast }) {
  const [f, setF] = useState(null);
  const [key, setKey] = useState('');
  const [status, setStatus] = useState(null);
  useEffect(() => {
    api.invoke('guard:settings').then(setF).catch((e) => toast(errMsg(e), true));
    api.invoke('guard:status').then(setStatus).catch(() => {});
    return api.on('guard:changed', setStatus);
  }, []);
  if (!f) return null;
  const set = (p) => setF({ ...f, ...p });
  const save = async (patch = {}) => {
    try {
      setF(await api.invoke('guard:save', { ...f, fallbackKey: key.trim(), ...patch }));
      setKey('');
      toast('Saved.');
    } catch (e) {
      toast(errMsg(e), true);
    }
  };
  const s = status && status.model ? FILTER[status.status] : null;
  return (
    <>
      <h2>Model filter</h2>
      <p className="desc">
        Watches for a provider answering with a cheaper model than the one you picked. Every reply is checked for its speed, its length and the model name it reports, at no cost. Now and then a short question with a known answer is asked in the background.
      </p>
      {s && (
        <div className="card">
          <div className="card-title">
            <span className={`fdot ${s.cls}`} /> {s.label} <span className="tiny">since {stamp(status.since)}</span>
          </div>
          <div className="card-sub">
            {status.model} at {status.host}. {status.reason || 'Replies look like the model you asked for.'}
          </div>
        </div>
      )}
      <div className="field">
        <label htmlFor="fs-canary">Canary question</label>
        <select
          id="fs-canary"
          className="select"
          value={f.canary}
          onChange={(e) => {
            set({ canary: e.target.value });
            save({ canary: e.target.value });
          }}
        >
          <option value="auto">For large models (recommended)</option>
          <option value="always">For every model</option>
          <option value="off">Off</option>
        </select>
        <span className="help">Asked when Kuro Code opens, every 25 minutes while you use it, and after 2 suspicious replies in a row. It uses a small amount of your tokens each time. Small and local models are skipped, because they are expected to get it wrong.</span>
      </div>
      <h2 className="tm-h">Fallback provider</h2>
      <p className="desc">Optional. If the question is answered wrongly twice in a row, your messages go to this provider until your main one passes again. It will see your conversations, so use one you trust.</p>
      {f.fromEnv && <div className="notice">The fallback is set by FALLBACK_BASE_URL. Anything saved here is used instead.</div>}
      <div className="field">
        <label htmlFor="fs-url">Address</label>
        <input id="fs-url" className="input mono" value={f.fallbackBaseURL} placeholder="https://api.example.com/v1" onChange={(e) => set({ fallbackBaseURL: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="fs-key">API key</label>
        <input id="fs-key" className="input mono" type="password" autoComplete="new-password" value={key} placeholder={f.hasKey ? 'Saved. Leave empty to keep it.' : ''} onChange={(e) => setKey(e.target.value)} />
      </div>
      <div className="row2">
        <div className="field">
          <label htmlFor="fs-model">Model</label>
          <input id="fs-model" className="input mono" value={f.fallbackModel} placeholder="The same name as your model" onChange={(e) => set({ fallbackModel: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="fs-api">API style</label>
          <select id="fs-api" className="select" value={f.fallbackApi} onChange={(e) => set({ fallbackApi: e.target.value })}>
            <option value="">Work it out from the address</option>
            <option value="openai">OpenAI-compatible</option>
            <option value="anthropic">Anthropic-compatible</option>
          </select>
        </div>
      </div>
      <button className="btn primary" onClick={() => save()}>
        Save fallback
      </button>
    </>
  );
}
