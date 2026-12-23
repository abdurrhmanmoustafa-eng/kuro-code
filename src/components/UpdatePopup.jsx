import React, { useEffect, useState } from 'react';
import { Download, X } from '../icons.js';
import { api } from '../api.js';

const RELEASES = 'https://github.com/abdurrhmanmoustafa-eng/kuro-code/releases';

/**
 * The small pop-up for a new version. It shows up as soon as one is found; "Update" installs it, or
 * waits for the download first. "Later" puts it away until the next start, or until a newer version.
 */
export default function UpdatePopup({ update, busy, onInstall }) {
  const [hidden, setHidden] = useState(null);
  const [wanted, setWanted] = useState(false);
  const ready = !!update && update.state === 'ready';
  const loading = !!update && update.state === 'downloading';
  useEffect(() => {
    if (!wanted) return;
    if (ready) onInstall();
    if (ready || (update && update.state === 'error')) setWanted(false);
  }, [wanted, ready, update]);
  if (!(ready || loading) || hidden === update.version) return null;
  const pct = update.percent || 0;
  return (
    <div className="update-pop fade-in" role="status">
      <span className="up-icon">
        <Download size={15} />
      </span>
      <div className="up-main">
        <div className="up-title">Kuro Code {update.version} is {ready ? 'ready' : 'available'}</div>
        <div className="up-sub">
          {wanted ? `Installs when the download is done… ${pct}%` : loading ? `Downloading… ${pct}%` : busy ? 'Updating stops the agent that is working.' : 'Kuro Code closes and opens again.'}
        </div>
        {loading && (
          <div className="up-bar">
            <i style={{ width: `${pct}%` }} />
          </div>
        )}
        <div className="up-actions">
          <button className="btn small primary" disabled={wanted} onClick={() => (ready ? onInstall() : setWanted(true))}>
            Update
          </button>
          <button className="btn small" onClick={() => api.invoke('shell:openExternal', `${RELEASES}/tag/v${update.version}`)}>
            What's new
          </button>
        </div>
      </div>
      <button
        className="icon-btn sm"
        title="Later"
        aria-label="Later"
        onClick={() => {
          setWanted(false);
          setHidden(update.version);
        }}
      >
        <X size={14} />
      </button>
    </div>
  );
}
