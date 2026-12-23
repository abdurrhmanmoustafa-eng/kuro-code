import React, { useState } from 'react';
import Logo from '../components/Logo.jsx';

// Sign in, or join with an invite code. The desktop app also asks for the workspace's address.
export default function Door({ invite = '', address, onAddress, note, onSubmit }) {
  const [join, setJoin] = useState(!!invite);
  const [f, setF] = useState({ name: '', password: '', invite, shareSessions: true });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await onSubmit(join ? 'join' : 'login', join ? f : { name: f.name, password: f.password, shareSessions: f.shareSessions });
    } catch (x) {
      setErr(String(x.message || x));
      setBusy(false);
    }
  };
  // Pasting an invite link fills in both the address and the code.
  const typedAddress = (v) => {
    const m = /^(https?:\/\/[^\s#]+?)\/?#invite=([\w-]+)$/.exec(v.trim());
    onAddress(m ? m[1] : v);
    if (m) {
      setF({ ...f, invite: m[2] });
      setJoin(true);
    }
  };
  return (
    <form className="tm-door" onSubmit={submit}>
      <Logo size={34} />
      <h1>{join ? 'Join the workspace' : 'Sign in to the workspace'}</h1>
      <p>{note || (join ? 'Use the invite code you were sent, and choose a name and password.' : 'Shared workflows, runs and history for the two of you.')}</p>
      {onAddress && (
        <div className="field">
          <label htmlFor="door-a">Workspace address or invite link</label>
          <input id="door-a" className="input mono" value={address} placeholder="https://team.example.com" autoFocus={!address} onChange={(e) => typedAddress(e.target.value)} />
        </div>
      )}
      {join && (
        <div className="field">
          <label htmlFor="door-i">Invite code</label>
          <input id="door-i" className="input mono" value={f.invite} placeholder="XXXX-XXXX-XXXX-XXXX" autoComplete="off" onChange={set('invite')} />
        </div>
      )}
      <div className="field">
        <label htmlFor="door-n">Name</label>
        <input id="door-n" className="input" value={f.name} maxLength={40} autoComplete="username" autoFocus={!onAddress} onChange={set('name')} />
      </div>
      <div className="field">
        <label htmlFor="door-p">Password</label>
        <input id="door-p" className="input" type="password" value={f.password} autoComplete={join ? 'new-password' : 'current-password'} onChange={set('password')} />
        {join && <span className="help">At least 10 characters.</span>}
      </div>
      {onAddress && (
        <label className="tm-check">
          <input id="door-s" type="checkbox" checked={f.shareSessions} onChange={(e) => setF({ ...f, shareSessions: e.target.checked })} />
          <span>
            Share my Kuro Code sessions
            <span className="tiny">Everyone in the workspace can read and continue all of them, including earlier and imported ones, with the file contents in them. You can turn this off later.</span>
          </span>
        </label>
      )}
      {err && <div className="notice error">{err}</div>}
      <button className="btn primary" type="submit" disabled={busy}>
        {join ? 'Join' : 'Sign in'}
      </button>
      <button
        className="linkish"
        type="button"
        onClick={() => {
          setJoin(!join);
          setErr('');
        }}
      >
        {join ? 'I already have an account' : 'I have an invite code'}
      </button>
    </form>
  );
}
