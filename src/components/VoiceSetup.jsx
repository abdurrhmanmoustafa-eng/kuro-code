import React from 'react';
import { Mic, Download, X } from '../icons.js';

const mb = (n) => `${Math.round(n / 1e6)} MB`;

// Installing FunASR, with its progress. Used by the microphone's pop-up and by Settings → Voice.
export function FunAsrInstall({ engine, onInstall, onCancel }) {
  if (!engine) return null;
  const i = engine.installing;
  if (i) {
    const pct = Math.min(100, Math.round((i.received / i.total) * 100));
    return (
      <div className="vs-progress">
        <div className="vs-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Installing FunASR">
          <div style={{ width: `${pct}%` }} />
        </div>
        <span className="tiny tabular">{i.step === 'check' ? 'Checking that it runs…' : `${mb(i.received)} of ${mb(i.total)}`}</span>
        <button className="btn small ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    );
  }
  return (
    <>
      {engine.error && <div className="notice error">{engine.error}</div>}
      {engine.supported ? (
        <button className="btn primary" onClick={onInstall}>
          <Download size={14} /> {engine.error ? 'Try again' : `Install FunASR (${mb(engine.size)})`}
        </button>
      ) : (
        <div className="notice">FunASR in Kuro Code needs 64-bit Windows. Pick another speech-to-text provider in Settings → Voice.</div>
      )}
    </>
  );
}

// Shown above the message box when the microphone is used before FunASR is installed.
export default function VoiceSetup({ engine, onInstall, onCancel, onClose }) {
  return (
    <div className="dock-card fade-in" role="dialog" aria-label="Set up voice typing">
      <div className="dock-head">
        <Mic size={15} />
        <span className="grow">Set up voice typing</span>
        <button className="icon-btn" onClick={onClose} title="Close">
          <X size={14} />
        </button>
      </div>
      {engine && engine.installed ? (
        <p className="dock-text">FunASR is ready. Click the microphone and talk.</p>
      ) : (
        <>
          <p className="dock-text">Kuro Code turns your voice into text with FunASR. It runs on your PC: it is free, needs no key, and your recordings stay here. It is downloaded once and understands English, Chinese, Japanese, Korean and Cantonese.</p>
          <FunAsrInstall engine={engine} onInstall={onInstall} onCancel={onCancel} />
        </>
      )}
    </div>
  );
}
