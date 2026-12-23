import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Paperclip, Mic, ArrowUp, X, FileText, ImageIcon, Folder, Zap, LoaderCircle } from '../icons.js';
import { ModelPicker, EffortPicker, ModePicker } from './Pickers.jsx';
import SubagentPicker from './Subagents.jsx';
import { activity } from './Tasks.jsx';
import { toolLabel } from './Chat.jsx';

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}h ${m}m ${sec}s` : m ? `${m}m ${sec}s` : `${sec}s`;
}
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n || 0));

function ContextRing({ used, total }) {
  if (!total) return null;
  const pct = Math.min(1, used / total);
  const r = 7;
  const c = 2 * Math.PI * r;
  const color = pct > 0.8 ? 'var(--warn)' : 'var(--text-2)';
  return (
    <span className="ctx-meter" title={`Context: ${used.toLocaleString()} of ${total.toLocaleString()} tokens. Kuro Code summarizes older messages automatically when it fills up.`}>
      <svg width="16" height="16" viewBox="0 0 18 18">
        <circle cx="9" cy="9" r={r} stroke="var(--line-3)" strokeWidth="2" fill="none" />
        <circle cx="9" cy="9" r={r} stroke={color} strokeWidth="2" fill="none" strokeDasharray={`${c * pct} ${c}`} transform="rotate(-90 9 9)" strokeLinecap="round" />
      </svg>
      {Math.round(pct * 100)}%
    </span>
  );
}

export default function Composer(props) {
  const {
    view, running, effort, setEffort, mode, setMode, subagents, setSubagents, projectDir, providers, provider, model, setModel, onOpenSettings, fetchModels,
    attachments, removeAttachment, onAttachClick, onPasteFiles, onSend, onStop, commands, voice, voiceMode, onDictate, contextWindow, onModelError, dock,
  } = props;
  const [text, setText] = useState('');
  const [sel, setSel] = useState(0);
  const [now, setNow] = useState(Date.now());
  const ta = useRef(null);
  const ultra = effort === 'ultracode';

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 280)}px`;
  }, [text]);

  // external text insertion (dictation, suggestions)
  useEffect(() => {
    const onInsert = (e) => {
      setText((t) => (e.detail.replace ? e.detail.text : t ? `${t} ${e.detail.text}` : e.detail.text));
      setTimeout(() => ta.current && ta.current.focus(), 0);
    };
    window.addEventListener('k3:insert', onInsert);
    return () => window.removeEventListener('k3:insert', onInsert);
  }, []);

  const slash = useMemo(() => {
    const m = /^\/([\w:.-]*)$/.exec(text);
    if (!m) return null;
    const q = m[1].toLowerCase();
    return (commands || []).filter((c) => c.name.toLowerCase().includes(q)).slice(0, 12);
  }, [text, commands]);

  useEffect(() => setSel(0), [slash && slash.length]);

  const submit = () => {
    if (!text.trim() && !attachments.length) return;
    const t = text;
    setText('');
    onSend(t);
  };

  const pick = (c) => {
    setText(`/${c.name} `);
    ta.current && ta.current.focus();
  };

  const onKeyDown = (e) => {
    if (slash && slash.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSel((s) => (s + 1) % slash.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSel((s) => (s - 1 + slash.length) % slash.length);
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && slash[sel] && `/${slash[sel].name}` !== text.trim())) {
        e.preventDefault();
        pick(slash[sel]);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
    if (e.key === 'Escape' && running) onStop();
  };

  const onPaste = (e) => {
    const files = [...(e.clipboardData.files || [])];
    if (files.length) {
      e.preventDefault();
      onPasteFiles(files);
    }
  };

  const elapsed = running && view && view.startedAt ? Math.max(0, Math.max(now, Date.now()) - view.startedAt) : 0;
  const doing = running && view && !view.compacting ? activity(view, toolLabel) : '';
  const dictating = voice.state === 'listening' && !voiceMode;

  return (
    <div className="composer-wrap">
      <div className="composer-inner">
        {running && (
          <div className={`run-bar ${ultra ? 'ultra' : ''}`}>
            <div className="spinner" />
            {ultra && (
              <span className="ultra-pill">
                <Zap size={12} /> ULTRACODE
              </span>
            )}
            <span className="doing" title={doing}>
              {doing || (view && view.compacting ? 'Summarizing context' : ultra ? 'Working on its own' : 'Working')}
            </span>
            <span className="run-meta">
              {fmtElapsed(elapsed)} · turn {view ? view.turn : 0}
              {view && view.totalOutput ? ` · ${fmtTok(view.totalInput + view.totalOutput)} tokens` : ''}
            </span>
            <span className="keys">Type to steer · Esc to stop</span>
          </div>
        )}
        {dock}
        {voiceMode && (
          <div className="voice-dock fade-in">
            <div className={`orb ${voice.state === 'speaking' ? 'speaking' : voice.state === 'transcribing' || running ? 'busy' : ''}`} style={{ transform: voice.state === 'listening' ? `scale(${1 + voice.level * 0.6})` : undefined }} />
            <div className="vd-text">
              <div className="vd-state">
                {voice.state === 'listening' ? 'Listening' : voice.state === 'transcribing' ? 'Transcribing' : voice.state === 'speaking' ? 'Speaking' : running ? 'Kuro Code is working' : 'Voice mode'}
              </div>
              <div className="vd-sub">{voice.state === 'listening' ? 'Talk naturally. It sends when you pause.' : voice.state === 'speaking' ? 'Skip to talk again.' : 'Hands-free conversation is on.'}</div>
            </div>
            {voice.state === 'speaking' && (
              <button className="btn small" onClick={voice.cancelSpeech}>
                Skip
              </button>
            )}
            {voice.state === 'listening' && (
              <button className="btn small" onClick={() => voice.stopListening(true)}>
                Send now
              </button>
            )}
          </div>
        )}
        <div className={`composer ${ultra ? 'ultra' : ''}`}>
          {slash && slash.length > 0 && (
            <div className="popover slash-pop">
              <div className="pop-list">
                {slash.map((c, i) => (
                  <button key={c.name} className={`pop-item ${i === sel ? 'sel' : ''}`} onMouseEnter={() => setSel(i)} onClick={() => pick(c)}>
                    <span className="cmd mono">/{c.name}</span>
                    <span className="pi-main">
                      <span className="pi-desc">{c.description}</span>
                    </span>
                    <span className="tiny">{c.builtin ? 'built-in' : c.source}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {attachments.length > 0 && (
            <div className="att-row">
              {attachments.map((a, i) => (
                <span key={i} className="att" title={a.path || a.name}>
                  {a.kind === 'image' && a.preview ? <img src={a.preview} alt="" /> : a.kind === 'folder' ? <Folder size={14} /> : a.kind === 'image' ? <ImageIcon size={14} /> : <FileText size={14} />}
                  <span className="an">{a.name}</span>
                  <button onClick={() => removeAttachment(i)} title="Remove">
                    <X size={13} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={ta}
            rows={1}
            value={text}
            placeholder={doing === 'Waiting for your answer' ? 'Pick an answer above, or type one here…' : running ? 'Steer Kuro Code while it works…' : ultra ? 'Describe the big task. Ultracode plans it, builds it and checks it…' : 'Ask anything. / for commands and skills'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            autoFocus
          />
          <div className="composer-bar">
            <button className="icon-btn" title="Attach files, images or folders" onClick={onAttachClick}>
              <Paperclip />
            </button>
            <button className={`icon-btn mic-btn ${dictating ? 'rec' : ''}`} title={dictating ? 'Stop dictation' : 'Dictate'} onClick={onDictate} disabled={voiceMode}>
              {voice.state === 'transcribing' && !voiceMode ? <LoaderCircle className="spin" /> : <Mic />}
            </button>
            <span className="divider" />
            <ModelPicker providers={providers} provider={provider} model={model} onChange={setModel} onOpenSettings={onOpenSettings} fetchModels={fetchModels} onError={onModelError} />
            <EffortPicker value={effort} onChange={setEffort} />
            <ModePicker value={mode} onChange={setMode} />
            <SubagentPicker value={subagents} onChange={setSubagents} projectDir={projectDir} onOpenSettings={onOpenSettings} />
            <span className="grow" />
            <ContextRing used={(view && view.contextTokens) || 0} total={(view && view.contextWindow) || contextWindow} />
            {running && !text.trim() ? (
              <button className="send-btn stop" title="Stop (Esc)" onClick={onStop}>
                <span style={{ width: 10, height: 10, borderRadius: 2, background: 'currentColor', display: 'block' }} />
              </button>
            ) : (
              <button className={`send-btn ${ultra ? 'ultra' : ''}`} title={running ? 'Send to the running agent' : 'Send (Enter)'} disabled={!text.trim() && !attachments.length} onClick={submit}>
                <ArrowUp size={16} strokeWidth={2.4} trigger="none" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
