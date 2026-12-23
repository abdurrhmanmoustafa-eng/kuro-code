import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, errMsg } from '../api.js';
import { ArrowDown, ArrowUp, Check, ChevronRight, CornerDownLeft, FileText, Folder, FolderOpen, FolderPlus, Home, LoaderCircle, QrCode, Smartphone, Trash, X } from '../icons.js';

const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || p;

// ------------------------------------------------------------------ phone: choose a folder on the PC
export function FolderPicker({ onDone }) {
  const [dir, setDir] = useState(null);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const open = useCallback(async (p) => {
    setErr('');
    try {
      const r = await api.invoke('remote:listDir', p || '');
      setData(r);
      setDir(r.path);
    } catch (e) {
      setErr(errMsg(e));
    }
  }, []);
  useEffect(() => {
    open('');
  }, [open]);
  const make = async () => {
    try {
      const p = await api.invoke('remote:makeDir', dir, name);
      setNaming(false);
      setName('');
      await open(p);
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  const atHome = data && data.path === data.home;
  return (
    <div className="modal-back sheet-back" onClick={() => onDone(null)}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="icon-btn" onClick={() => onDone(null)} title="Cancel">
            <X />
          </button>
          <div className="sheet-title">Choose a project folder</div>
          <button className="btn small primary" disabled={!dir || dir === 'drives'} onClick={() => onDone(dir)}>
            Use
          </button>
        </div>
        <div className="fp-path">
          <button className="icon-btn sm" disabled={!data || !data.parent} onClick={() => open(data.parent)} title="Up one folder">
            <ArrowUp size={14} />
          </button>
          <button className="icon-btn sm" onClick={() => open('')} title="Home folder">
            <Home size={14} />
          </button>
          <span className="fp-cur mono">{dir === 'drives' ? 'This PC' : dir || '…'}</span>
        </div>
        {err && <div className="notice error fp-err">{err}</div>}
        <div className="fp-list">
          {atHome && data.recent && data.recent.length > 0 && (
            <>
              <div className="fp-group">Recent projects</div>
              {data.recent.slice(0, 6).map((p) => (
                <button key={p} className="fp-item" onClick={() => onDone(p)}>
                  <FolderOpen size={15} />
                  <span className="grow">
                    <span className="fp-name">{base(p)}</span>
                    <span className="fp-sub mono">{p}</span>
                  </span>
                  <Check size={14} />
                </button>
              ))}
              <div className="fp-group">Folders</div>
            </>
          )}
          {data &&
            data.dirs.map((d) => {
              const full = data.absolute ? d : `${data.path}${data.path.endsWith(data.sep || '\\') ? '' : data.sep || '\\'}${d}`;
              return (
                <button key={d} className="fp-item" onClick={() => open(full)}>
                  <Folder size={15} />
                  <span className="grow fp-name">{d}</span>
                  <ChevronRight size={14} />
                </button>
              );
            })}
          {data && !data.dirs.length && <div className="p-empty fp-empty">No folders in here.</div>}
        </div>
        <div className="sheet-foot">
          {naming ? (
            <div className="fp-new">
              <input className="input" autoFocus placeholder="New folder name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && name.trim() && make()} />
              <button className="btn small primary" disabled={!name.trim()} onClick={make}>
                Create
              </button>
              <button className="btn small ghost" onClick={() => setNaming(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <button className="btn small" disabled={!dir || dir === 'drives'} onClick={() => setNaming(true)}>
              <FolderPlus size={14} /> New folder here
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ phone: read a file from the PC
export function FileViewer({ path: p, onClose }) {
  const [f, setF] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api.invoke('remote:readFile', p).then(setF, (e) => setErr(errMsg(e)));
  }, [p]);
  return (
    <div className="modal-back sheet-back" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <button className="icon-btn" onClick={onClose} title="Close">
            <X />
          </button>
          <div className="sheet-title ellip">
            <FileText size={14} /> {base(p)}
          </div>
          <span />
        </div>
        <div className="fv-path mono">{p}</div>
        <div className="fv-body">
          {err && <div className="notice error">{err}</div>}
          {!f && !err && (
            <div className="prep">
              <LoaderCircle size={14} className="spin" /> Loading
            </div>
          )}
          {f && f.binary && <div className="p-empty">This file isn't text, so it can't be shown here.</div>}
          {f && f.text != null && (
            <pre className="tool-pre fv-pre">
              {f.text}
              {f.truncated ? '\n\n… (only the first 512 KB is shown)' : ''}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ phone: the live browser
// The page is drawn on the PC, so the phone shows a fresh picture of it about once a second. When you
// have taken control, a tap clicks that spot on the real page and the box below types into it.
export function RemoteBrowser({ active, className }) {
  const [shot, setShot] = useState(null);
  const [control, setControl] = useState('agent');
  const [text, setText] = useState('');
  const [hint, setHint] = useState('');
  const timer = useRef(0);
  const alive = useRef(true);
  const load = useCallback(async () => {
    try {
      const r = await api.invoke('remote:browserShot');
      if (alive.current && r && r.data) setShot(r);
    } catch {
      /* try again shortly */
    }
  }, []);
  useEffect(() => {
    api.invoke('browser:state').then((s) => s && setControl(s.control), () => {});
    return api.on('browser:state', (s) => s && setControl(s.control));
  }, []);
  useEffect(() => {
    alive.current = true;
    if (!active) return undefined;
    const loop = async () => {
      await load();
      if (alive.current) timer.current = setTimeout(loop, document.hidden ? 3000 : 800);
    };
    loop();
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
    };
  }, [active, load]);
  const flash = (m) => {
    setHint(m);
    setTimeout(() => setHint(''), 2500);
  };
  const act = (ch, ...args) =>
    api
      .invoke(ch, ...args)
      .then(() => setTimeout(load, 350))
      .catch((e) => flash(errMsg(e)));
  const user = control === 'user';
  return (
    <div className={`${className || ''} rb`}>
      <div
        className={`rb-shot ${user ? 'live' : ''}`}
        onClick={(e) => {
          if (!user) return flash('Tap "Take control" to use the page yourself.');
          const r = e.currentTarget.querySelector('img');
          if (!r) return undefined;
          const b = r.getBoundingClientRect();
          return act('remote:browserTap', (e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height);
        }}
      >
        {shot ? (
          <img src={`data:image/jpeg;base64,${shot.data}`} alt="The agent's browser" draggable={false} />
        ) : (
          <div className="b-placeholder">
            <LoaderCircle size={14} className="spin" /> Loading the page
          </div>
        )}
        {hint && <div className="rb-hint">{hint}</div>}
      </div>
      {user && (
        <div className="rb-keys">
          <input
            className="b-url"
            placeholder="Type into the page"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && text) {
                act('remote:browserType', text);
                setText('');
              }
            }}
          />
          <button className="icon-btn sm" title="Type it" disabled={!text} onClick={() => (act('remote:browserType', text), setText(''))}>
            <Check size={14} />
          </button>
          <button className="icon-btn sm" title="Press Enter" onClick={() => act('remote:browserKey', 'Enter')}>
            <CornerDownLeft size={14} />
          </button>
          <button className="icon-btn sm" title="Scroll up" onClick={() => act('remote:browserScroll', 500)}>
            <ArrowUp size={14} />
          </button>
          <button className="icon-btn sm" title="Scroll down" onClick={() => act('remote:browserScroll', -500)}>
            <ArrowDown size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ desktop: Settings → Phone
function ago(t) {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

export function PhoneSettings({ settings, toast }) {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [port, setPort] = useState(String((settings.remote && settings.remote.port) || 47821));
  const [, setNow] = useState(0);
  const refresh = useCallback(() => api.invoke('remote:info').then(setInfo).catch(() => {}), []);
  useEffect(() => {
    refresh();
    const off = api.on('remote:changed', refresh);
    const t = setInterval(() => setNow((n) => n + 1), 1000);
    return () => {
      off();
      clearInterval(t);
    };
  }, [refresh]);
  const [enabled, setEnabled] = useState(!!(settings.remote && settings.remote.enabled));
  // follow the server's real state, whoever turned it on or off
  useEffect(() => {
    if (info && !busy && !info.error) setEnabled(!!info.running);
  }, [info, busy]);
  const toggle = async (on, p = port) => {
    setBusy(true);
    setEnabled(on);
    try {
      setInfo(await api.invoke('remote:setEnabled', on, Number(p)));
    } catch (e) {
      toast(errMsg(e), true);
      refresh();
    }
    setBusy(false);
  };
  const pair = async () => {
    try {
      setInfo(await api.invoke('remote:pair'));
    } catch (e) {
      toast(errMsg(e), true);
    }
  };
  const on = info && info.running;
  const pairing = info && info.pairing && info.pairing.expires > Date.now() ? info.pairing : null;
  const left = pairing ? Math.max(0, Math.round((pairing.expires - Date.now()) / 1000)) : 0;
  return (
    <div>
      <h2>Phone</h2>
      <p className="desc">Use Kuro Code from the Kuro Code iPhone app: start sessions in any project on this PC, watch the agent work, approve its steps, and get a notification when it finishes or needs you. The phone talks to this PC directly over your network, encrypted.</p>
      <div className="card">
        <div className="card-head">
          <Smartphone size={16} />
          <div className="grow">
            <div className="card-title">
              Let my phone connect
              {on && <span className="status-dot ok" />}
            </div>
            <div className="card-sub">
              {info && info.error ? (
                <span className="err-text">{info.error}</span>
              ) : on ? (
                <>
                  On, at {info.addresses.length ? info.addresses.map((a) => `${a}:${info.port}`).join(', ') : `port ${info.port}`}
                </>
              ) : (
                'Off. Nothing on the network can reach Kuro Code.'
              )}
            </div>
          </div>
          <button className={`toggle ${enabled ? 'on' : ''}`} disabled={busy} onClick={() => toggle(!enabled)} aria-label="Let my phone connect" />
        </div>
      </div>

      {on && (
        <div className="card phone-pair">
          {pairing ? (
            <div className="pair-box">
              <img className="pair-qr" src={pairing.qr} alt="Pairing QR code" />
              <div className="grow">
                <div className="card-title">Scan this with your iPhone</div>
                <ol className="pair-steps">
                  <li>Open the Kuro Code app on your iPhone and tap Scan the QR code. The iPhone Camera app works too.</li>
                  <li>Your phone and this PC need to be on the same Wi-Fi, or both on Tailscale.</li>
                </ol>
                <div className="tiny">
                  Code <span className="mono pair-code">{pairing.code}</span> · works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
                </div>
                <div className="pair-actions">
                  <button className="btn small" onClick={() => navigator.clipboard.writeText(pairing.link).then(() => toast('Pairing link copied.'))}>
                    Copy pairing link
                  </button>
                  <button className="btn small ghost" onClick={pair}>
                    New code
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="card-head">
              <QrCode size={16} />
              <div className="grow">
                <div className="card-title">Pair a phone</div>
                <div className="card-sub">Shows a QR code your iPhone scans once. After that it connects on its own.</div>
              </div>
              <button className="btn small primary" onClick={pair}>
                Pair a phone
              </button>
            </div>
          )}
        </div>
      )}

      <h3 className="sub-h">Paired phones</h3>
      {info && info.devices.length ? (
        info.devices.map((d) => (
          <div className="card" key={d.id}>
            <div className="card-head">
              <Smartphone size={16} />
              <div className="grow">
                <div className="card-title">
                  {d.name}
                  {info.connected.includes(d.id) && <span className="badge">connected</span>}
                </div>
                <div className="card-sub">
                  {d.model ? `${d.model} · ` : ''}paired {new Date(d.created).toLocaleDateString()} · last seen {ago(d.lastSeen)}
                </div>
              </div>
              <button className="btn small danger" onClick={() => api.invoke('remote:revoke', d.id).then(setInfo)}>
                <Trash size={13} /> Remove
              </button>
            </div>
          </div>
        ))
      ) : (
        <div className="p-empty">No phones yet.</div>
      )}

      <h3 className="sub-h">Connection</h3>
      <div className="field">
        <label>Port</label>
        <div className="key-row">
          <input className="input" style={{ maxWidth: 140 }} value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))} />
          <button className="btn small" disabled={!enabled || busy || !info || Number(port) === info.port} onClick={() => toggle(true, port)}>
            Apply
          </button>
        </div>
        <div className="help">
          The first time you turn this on, Windows may ask whether Kuro Code can use the network. Allow it on private networks. Away from home? Install Tailscale on this PC and on your iPhone; the app tries the Tailscale address by itself.
        </div>
      </div>
      {info && info.fingerprint && (
        <div className="kv">
          <div className="k">Certificate</div>
          <div className="v mono">{info.fingerprint.match(/.{1,4}/g).slice(0, 8).join(' ')} …</div>
        </div>
      )}
    </div>
  );
}

export { base as baseName };
