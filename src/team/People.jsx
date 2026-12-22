import React, { useState } from 'react';
import { Check, Copy, KeyRound, Lock, UserPlus } from '../icons.js';
import { Avatar, When } from './common.jsx';

export const Toggle = ({ on, onChange, label }) => <button className={`toggle ${on ? 'on' : ''}`} role="switch" aria-checked={!!on} aria-label={label} onClick={() => onChange(!on)} />;

function KeyForm({ which, saved, providers, call, toast }) {
  const start = saved || { provider: 'anthropic' };
  const [open, setOpen] = useState(!saved);
  const [f, setF] = useState({ provider: start.provider, baseURL: start.baseURL || '', api: start.api || 'openai', model: start.model || '', apiKey: '' });
  const [state, setState] = useState(null); // { busy } or { ok, text }
  const busy = !!(state && state.busy);
  const p = providers.find((x) => x.id === f.provider) || providers[0];
  const set = (x) => {
    setF({ ...f, ...x });
    setState(null);
  };
  const act = async (fn) => {
    setState({ busy: true });
    try {
      setState(await fn());
    } catch (e) {
      setState({ ok: false, text: e.message });
    }
  };
  const save = () =>
    act(async () => {
      await call('PUT', `/api/keys/${which}`, { ...f, model: f.model || p.defaultModel, baseURL: p.custom ? f.baseURL : '' });
      setF((x) => ({ ...x, apiKey: '' }));
      setOpen(false);
      toast('Key saved, encrypted.');
      return null;
    });
  const test = () =>
    act(async () => {
      const r = await call('POST', `/api/keys/${which}/test`, {});
      if (!r.ok) return { ok: false, text: r.error };
      return r.tools === 'no' ? { ok: false, text: `It answers, but cannot use tools: ${r.toolsNote}` } : { ok: true, text: `Works (${r.ms} ms).` };
    });
  const remove = () =>
    act(async () => {
      await call('DELETE', `/api/keys/${which}`);
      toast('Key deleted.');
      return null;
    });
  const id = `key-${which}`;
  return (
    <>
      {saved && (
        <div className="tm-key">
          <KeyRound size={15} trigger="none" />
          <span className="grow">
            {saved.model}{' '}
            <span className="tiny">
              {saved.name}
              {saved.last4 ? `, key ending ${saved.last4}` : ''}
            </span>
          </span>
          <button className="btn small" onClick={test} disabled={busy}>
            Test
          </button>
          <button className="btn small" onClick={() => setOpen(!open)}>
            {open ? 'Close' : 'Change'}
          </button>
          <button className="btn small ghost" onClick={remove} disabled={busy}>
            Delete
          </button>
        </div>
      )}
      {open && (
        <form
          className="tm-keyform"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="row2">
            <div className="field">
              <label htmlFor={`${id}-p`}>Provider</label>
              <select id={`${id}-p`} className="select" value={p.id} onChange={(e) => set({ provider: e.target.value, model: '', baseURL: '' })}>
                {providers.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`${id}-m`}>Model</label>
              <input id={`${id}-m`} className="input mono" list={`${id}-models`} value={f.model} placeholder={p.defaultModel || 'model-id'} onChange={(e) => set({ model: e.target.value })} />
              <datalist id={`${id}-models`}>
                {p.models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
          </div>
          {p.custom && (
            <div className="row2">
              <div className="field">
                <label htmlFor={`${id}-u`}>Address</label>
                <input id={`${id}-u`} className="input mono" value={f.baseURL} placeholder="https://api.example.com/v1" onChange={(e) => set({ baseURL: e.target.value })} />
              </div>
              <div className="field">
                <label htmlFor={`${id}-a`}>API style</label>
                <select id={`${id}-a`} className="select" value={f.api} onChange={(e) => set({ api: e.target.value })}>
                  <option value="openai">OpenAI-compatible</option>
                  <option value="anthropic">Anthropic-compatible</option>
                </select>
              </div>
            </div>
          )}
          <div className="field">
            <label htmlFor={`${id}-k`}>API key</label>
            <input id={`${id}-k`} className="input mono" type="password" autoComplete="new-password" value={f.apiKey} placeholder={saved ? 'Leave empty to keep the saved key' : ''} onChange={(e) => set({ apiKey: e.target.value })} />
          </div>
          <button className="btn primary small" type="submit" disabled={busy}>
            <Lock size={13} /> Save key
          </button>
        </form>
      )}
      {busy && <div className="tiny tm-gap">Working…</div>}
      {state && !busy && <div className={`tiny tm-gap ${state.ok ? 'ok-text' : 'err-text'}`}>{state.text}</div>}
    </>
  );
}

function CopyLine({ label, value }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(value);
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  };
  return (
    <div className="tm-copy">
      <span className="tiny">{label}</span>
      <code>{value}</code>
      <button className="btn small" onClick={copy}>
        {done ? <Check size={13} /> : <Copy size={13} />} {done ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

function Password({ call, toast, onSignedOut }) {
  const [f, setF] = useState(null);
  if (!f) {
    return (
      <button className="btn small" onClick={() => setF({ current: '', next: '' })}>
        Change password
      </button>
    );
  }
  const save = async (e) => {
    e.preventDefault();
    try {
      await call('PUT', '/api/me/password', f);
      onSignedOut('Your password is changed. Sign in with the new one.');
    } catch (x) {
      toast(x.message, true);
    }
  };
  return (
    <form className="tm-keyform" onSubmit={save}>
      <div className="row2">
        <div className="field">
          <label htmlFor="pw-now">Current password</label>
          <input id="pw-now" className="input" type="password" autoComplete="current-password" value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="pw-new">New password</label>
          <input id="pw-new" className="input" type="password" autoComplete="new-password" value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} />
        </div>
      </div>
      <div className="tm-actions">
        <button className="btn small primary" type="submit">
          Change password
        </button>
        <button className="btn small ghost" type="button" onClick={() => setF(null)}>
          Cancel
        </button>
        <span className="tiny">This signs you out everywhere.</span>
      </div>
    </form>
  );
}

export default function People({ team, who, call, toast, onSignedOut, extra }) {
  const [invite, setInvite] = useState(null);
  const [asking, setAsking] = useState(null);
  const me = who.get(team.me.id);
  const owner = team.me.role === 'owner';
  const partner = who.active.find((p) => p.id !== me.id);
  const run = (fn) => fn().catch((e) => toast(e.message, true));
  return (
    <>
      <div className="tm-title">
        <h2>People</h2>
        {owner && who.active.length < team.maxUsers && (
          <button className="btn small primary" onClick={() => run(async () => setInvite(await call('POST', '/api/invites', {})))}>
            <UserPlus size={13} /> Invite
          </button>
        )}
      </div>
      {invite && !partner && (
        <div className="card">
          <div className="card-title">Send this to the person you are inviting</div>
          <div className="card-sub">It works once, until {new Date(invite.expiresAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}. Send it privately: whoever opens it first gets in.</div>
          {invite.link ? <CopyLine label="Link" value={invite.link} /> : <p className="tiny">They open this workspace&apos;s address and type the code.</p>}
          <CopyLine label="Code" value={invite.code} />
        </div>
      )}
      {who.active.map((p) => (
        <div className="tm-person" key={p.id}>
          <Avatar person={p} size={28} />
          <div className="grow">
            <div className="card-title">
              {p.name}
              {p.id === me.id && <span className="badge">you</span>}
              {p.role === 'owner' && <span className="badge">owner</span>}
              <span className={`tm-online ${team.online.includes(p.id) ? 'on' : ''}`}>{team.online.includes(p.id) ? 'online' : 'offline'}</span>
            </div>
            <div className="card-sub">
              {p.key ? `Own key saved for ${p.key.model}` : 'No key of their own'}
              {p.key ? (p.shareKey ? ', also used for runs on their behalf' : ', used only for their own runs') : ''}
            </div>
          </div>
          {owner && p.id !== me.id && asking !== p.id && (
            <button className="btn small ghost" onClick={() => setAsking(p.id)}>
              Remove
            </button>
          )}
          {asking === p.id && (
            <div className="tm-actions">
              <button
                className="btn small danger"
                onClick={() => {
                  setAsking(null);
                  run(() => call('DELETE', `/api/members/${p.id}`));
                }}
              >
                Remove and delete their key
              </button>
              <button className="btn small ghost" onClick={() => setAsking(null)}>
                Keep
              </button>
            </div>
          )}
        </div>
      ))}

      <h2 className="tm-h">Your key</h2>
      <p className="desc">Used when you run something as yourself. It is stored encrypted on the workspace&apos;s computer and never shown again, not even to you.</p>
      <KeyForm key={`mine-${me.key ? me.key.updatedAt : 0}`} which="mine" saved={me.key} providers={team.providers} call={call} toast={toast} />
      <div className="tm-toggle">
        <Toggle on={team.me.shareKey} label="Allow runs on your behalf to use your key" onChange={(on) => run(() => call('PUT', '/api/me/sharing', { on }))} />
        <span>
          Let {partner ? partner.name : 'the other person'} use your key for runs on your behalf
          <span className="tiny">When off, those runs need the shared key. They never see the key itself either way.</span>
        </span>
      </div>

      <h2 className="tm-h">Shared key</h2>
      <p className="desc">Either of you can pick it for any run, including runs on each other&apos;s behalf.</p>
      <KeyForm key={`shared-${team.sharedKey ? team.sharedKey.updatedAt : 0}`} which="shared" saved={team.sharedKey} providers={team.providers} call={call} toast={toast} />
      {team.sharedKey && (
        <div className="tiny tm-gap">
          Saved by {who.name(team.sharedKey.updatedBy)}, <When at={team.sharedKey.updatedAt} />
        </div>
      )}

      {extra}

      <h2 className="tm-h">Sign-in</h2>
      <Password call={call} toast={toast} onSignedOut={onSignedOut} />
    </>
  );
}
