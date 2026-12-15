import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errMsg } from './api.js';
import { newView, applyEvent, viewFromSession } from './state.js';
import Chat from './components/Chat.jsx';
import Composer from './components/Composer.jsx';
import Settings from './components/Settings.jsx';
import { Sidebar, TopBar, Welcome, TodoPanel, Toast } from './components/Shell.jsx';
import { useVoice } from './hooks/useVoice.js';

const HELP = `### K3 Labs quick guide
- **Ask for anything**: K3 Labs reads and edits files, runs commands, searches the web and spins up **subagents** to work in parallel.
- **Model**: pick any model from any provider in the model menu, or type any model id. Add keys in Settings → Providers.
- **Effort**: Light → Medium → High → Max, plus **Ultracode** for big tasks: it plans, builds and tests autonomously for hours until everything is verified.
- **Permissions**: *Ask* (default) asks before edits and commands, *Accept edits*, *Full auto*, or *Plan* (read-only).
- **Attach** files, images, PDFs or folders with the paperclip, by pasting, or by dropping them on the window.
- **Voice**: the mic dictates; **Voice** in the top bar starts a hands-free conversation.
- **Commands**: \`/clear\` new session · \`/compact\` free up context · \`/init\` write a K3.md for this project · plus your own commands and skills.
- **Extensions**: skills, plugins and MCP servers live in Settings. Claude Code skills, commands, agents and plugins work too.`;

const INIT_PROMPT =
  'Analyze this project and create a K3.md file at the project root that will guide future AI coding sessions here: how to build, run, test and lint; an architecture overview; key conventions; and gotchas. Keep it concise and specific to this codebase. If a K3.md, CLAUDE.md or AGENTS.md already exists, improve it instead of duplicating it.';

let localSeq = 0;
const lid = () => `l${++localSeq}`;

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export default function App() {
  const [ready, setReady] = useState(false);
  const [info, setInfo] = useState(null);
  const [settings, setSettings] = useState(null);
  const [providers, setProviders] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [commands, setCommands] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [projectDir, setProjectDir] = useState(null);
  const [provider, setProvider] = useState('anthropic');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('high');
  const [mode, setMode] = useState('ask');
  const [attachments, setAttachments] = useState([]);
  const [settingsTab, setSettingsTab] = useState(null);
  const [update, setUpdate] = useState(null);
  useEffect(() => {
    api.invoke('update:status').then(setUpdate).catch(() => {});
    return api.on('update:status', setUpdate);
  }, []);
  const [toastState, setToastState] = useState(null);
  const [voiceMode, setVoiceMode] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [ctxWindow, setCtxWindow] = useState(0);
  const [tick, setTick] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [runEnded, setRunEnded] = useState(0);

  const views = useRef(new Map()); // sessionId | 'draft' -> view
  const draftInFlight = useRef(null);
  const timer = useRef(0);
  const toastTimer = useRef(0);
  const activeRef = useRef(null);
  activeRef.current = activeId;
  const voiceModeRef = useRef(false);
  voiceModeRef.current = voiceMode;

  // Re-render at most ~30 times a second while events stream in.
  const bump = useCallback(() => {
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = 0;
      setTick((t) => t + 1);
    }, 33);
  }, []);

  const toast = useCallback((text, error = false) => {
    setToastState({ text, error });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastState(null), error ? 6000 : 3000);
  }, []);

  const refreshSessions = useCallback(() => api.invoke('sessions:list').then(setSessions), []);
  const reloadProviders = useCallback(() => api.invoke('providers:list').then(setProviders), []);
  const saveSettings = useCallback(async (patch) => {
    const s = await api.invoke('settings:set', patch);
    setSettings(s);
    return s;
  }, []);

  // ---------------------------------------------------------------- boot
  useEffect(() => {
    (async () => {
      const [inf, st, prov, sess] = await Promise.all([api.invoke('app:info'), api.invoke('settings:get'), api.invoke('providers:list'), api.invoke('sessions:list')]);
      setInfo(inf);
      setSettings(st);
      setProviders(prov);
      setSessions(sess);
      setProvider(st.provider);
      setModel(st.model);
      setEffort(st.effort);
      setMode(st.permissionMode);
      setProjectDir(st.lastProject || null);
      views.current.set('draft', newView(null));
      setReady(true);
      if (!st.onboarded) {
        if (!prov.some((p) => p.hasKey)) setSettingsTab('providers');
        api.invoke('settings:set', { onboarded: true }).then(setSettings);
      }
      if (inf.selftest) window.__k3 = { views: views.current, active: () => activeRef.current };
    })().catch((e) => toast(errMsg(e), true));
    const stop = (e) => e.preventDefault();
    document.addEventListener('dragover', stop);
    document.addEventListener('drop', stop);
    return () => {
      document.removeEventListener('dragover', stop);
      document.removeEventListener('drop', stop);
    };
  }, [toast]);

  useEffect(() => {
    if (!ready) return;
    api.invoke('commands:list', projectDir).then(setCommands).catch(() => {});
  }, [projectDir, ready]);

  useEffect(() => {
    if (model) api.invoke('util:contextWindow', model).then(setCtxWindow).catch(() => {});
  }, [model]);

  // ---------------------------------------------------------------- agent events
  const adoptDraft = useCallback((v, sessionId) => {
    v.id = sessionId;
    views.current.set(sessionId, v);
    if (views.current.get('draft') === v) views.current.delete('draft');
    if (draftInFlight.current === v) draftInFlight.current = null;
    if (activeRef.current == null && !views.current.has('draft')) setActiveId(sessionId);
  }, []);

  useEffect(
    () =>
      api.on('agent:event', (e) => {
        let v = views.current.get(e.sessionId);
        if (!v && draftInFlight.current) {
          v = draftInFlight.current;
          adoptDraft(v, e.sessionId);
        }
        if (!v) return;
        applyEvent(v, e);
        if (e.type === 'run_start' || e.type === 'run_end') refreshSessions();
        if (e.type === 'run_end' && e.sessionId === activeRef.current) setRunEnded((n) => n + 1);
        bump();
      }),
    [adoptDraft, bump, refreshSessions],
  );

  const view = (activeId && views.current.get(activeId)) || views.current.get('draft') || newView(null);
  const { runningIds, ultraIds } = useMemo(() => {
    const r = new Set();
    const u = new Set();
    for (const v of views.current.values()) {
      if (v.running && v.id) {
        r.add(v.id);
        if (v.effort === 'ultracode') u.add(v.id);
      }
    }
    return { runningIds: r, ultraIds: u };
  }, [tick, sessions]);

  // ---------------------------------------------------------------- sessions
  const newSession = useCallback(
    (dir) => {
      const d = views.current.get('draft');
      if (!d || d.items.length || draftInFlight.current === d) views.current.set('draft', newView(null));
      setActiveId(null);
      setAttachments([]);
      if (typeof dir === 'string') setProjectDir(dir);
      if (settings) setMode(settings.permissionMode);
      bump();
    },
    [settings, bump],
  );

  const selectSession = useCallback(
    async (id) => {
      if (id === activeRef.current) return;
      const s = await api.invoke('sessions:load', id);
      if (!s) {
        toast('That session no longer exists.', true);
        refreshSessions();
        return;
      }
      let v = views.current.get(id);
      if (!v) {
        v = viewFromSession(s);
        v.running = !!s.running;
        views.current.set(id, v);
      }
      setActiveId(id);
      setProjectDir(s.projectDir || null);
      if (s.provider) setProvider(s.provider);
      if (s.model) setModel(s.model);
      if (s.effort) setEffort(s.effort);
      if (s.permissionMode) setMode(s.permissionMode);
      setAttachments([]);
    },
    [toast, refreshSessions],
  );

  const deleteSession = useCallback(
    async (s) => {
      if (!window.confirm(`Delete "${s.title}"? This removes the conversation history (your project files are not touched).`)) return;
      await api.invoke('sessions:delete', s.id);
      views.current.delete(s.id);
      if (activeRef.current === s.id) newSession();
      refreshSessions();
    },
    [newSession, refreshSessions],
  );

  // ---------------------------------------------------------------- model / effort / mode
  const changeModel = (p, m) => {
    setProvider(p);
    setModel(m);
    // A model id typed by hand stays in the menu, so it is one click away next time.
    const pr = providers.find((x) => x.id === p);
    const patch = { provider: p, model: m };
    if (pr && !pr.models.includes(m)) {
      const prev = (((settings && settings.providers) || {})[p] || {}).customModels || [];
      patch.providers = { [p]: { customModels: [...new Set([...prev, m])] } };
    }
    saveSettings(patch).then(() => patch.providers && reloadProviders());
    if (activeId) api.invoke('sessions:update', activeId, { provider: p, model: m }).catch((e) => toast(errMsg(e), true));
  };
  const changeEffort = (e) => {
    setEffort(e);
    saveSettings({ effort: e });
    if (activeId) api.invoke('sessions:update', activeId, { effort: e });
    if (e === 'ultracode' && mode === 'ask') toast('Ultracode works best in Full auto or Accept edits, so it is not waiting on approvals.');
  };
  const changeMode = (m) => {
    setMode(m);
    if (activeId) api.invoke('sessions:update', activeId, { permissionMode: m });
  };

  // ---------------------------------------------------------------- project folder
  const pickFolder = async () => {
    const dir = await api.invoke('dialog:openFolder');
    if (!dir) return;
    setSettings(await api.invoke('settings:get'));
    if (activeId && dir !== projectDir) newSession(dir);
    else setProjectDir(dir);
  };
  const useFolder = async (dir) => {
    await api.invoke('project:remember', dir);
    setSettings(await api.invoke('settings:get'));
    setProjectDir(dir);
  };

  // ---------------------------------------------------------------- attachments
  const addPaths = async (paths) => {
    if (!paths.length) return;
    const res = await api.invoke('attachments:fromPaths', paths);
    for (const r of res) if (r.kind === 'error') toast(`${r.name}: ${r.error}`, true);
    setAttachments((a) => [...a, ...res.filter((r) => r.kind !== 'error')]);
  };
  const addFiles = async (files) => {
    const paths = [];
    const loose = [];
    for (const f of files) {
      const p = api.pathForFile(f);
      if (p) paths.push(p);
      else loose.push(f);
    }
    try {
      await addPaths(paths);
      for (const f of loose) {
        if (f.size > 25 * 1024 * 1024) {
          toast(`${f.name || 'File'} is too large to attach (25 MB max).`, true);
          continue;
        }
        const dataBase64 = await fileToBase64(f);
        const ext = (f.type.split('/')[1] || 'txt').replace('jpeg', 'jpg');
        const r = await api.invoke('attachments:fromData', { name: f.name || `pasted-${Date.now()}.${ext}`, mimeType: f.type || 'text/plain', dataBase64 });
        setAttachments((a) => [...a, r]);
      }
    } catch (e) {
      toast(errMsg(e), true);
    }
  };
  const attachClick = async () => {
    const paths = await api.invoke('dialog:openFiles');
    await addPaths(paths || []);
  };

  // ---------------------------------------------------------------- send
  const send = async (rawText, opts = {}) => {
    const text = String(rawText || '').trim();
    const atts = opts.attachments || attachments;
    const key = activeRef.current || 'draft';
    let v = views.current.get(key);
    if (!v) {
      v = newView(null);
      views.current.set('draft', v);
    }
    const builtin = /^\/(clear|help|compact)\s*$/.exec(text);
    if (builtin && !atts.length) {
      if (builtin[1] === 'clear') return newSession();
      if (builtin[1] === 'help') {
        v.items.push({ kind: 'assistant', id: lid(), text: HELP, thinking: '', streaming: false });
        return bump();
      }
      if (!activeRef.current) return toast('Nothing to compact yet.');
      v.compacting = true;
      bump();
      try {
        await api.invoke('agent:compact', activeRef.current);
      } catch (e) {
        v.compacting = false;
        v.items.push({ kind: 'notice', id: lid(), level: 'error', text: errMsg(e) });
      }
      return bump();
    }
    const sendText = /^\/init\s*$/.test(text) ? INIT_PROMPT : rawText;
    const running = v.running;
    v.items.push({ kind: 'user', id: lid(), text: rawText, attachments: atts.map((a) => ({ name: a.name, kind: a.kind, preview: a.preview })), queued: running });
    setAttachments([]);
    if (!activeRef.current) draftInFlight.current = v;
    if (!running) {
      v.running = true;
      v.startedAt = Date.now();
      v.effort = effort;
      v.turn = 0;
    }
    bump();
    try {
      const r = await api.invoke('agent:send', {
        sessionId: activeRef.current,
        text: sendText,
        attachments: atts.map((a) => ({ name: a.name, blocks: a.blocks })),
        provider,
        model,
        effort,
        permissionMode: mode,
        projectDir,
      });
      if (!views.current.has(r.sessionId)) adoptDraft(v, r.sessionId);
      refreshSessions();
    } catch (e) {
      if (draftInFlight.current === v) draftInFlight.current = null;
      if (!running) v.running = false;
      const msg = errMsg(e);
      v.items.push({ kind: 'notice', id: lid(), level: 'error', text: msg });
      if (/API key|base URL/i.test(msg)) setSettingsTab('providers');
      bump();
    }
  };

  const stop = () => activeId && api.invoke('agent:stop', activeId);
  const respond = (requestId, response) => api.invoke('agent:respond', requestId, response);

  // ---------------------------------------------------------------- voice
  const voice = useVoice({
    onTranscript: (text, meta) => {
      if (voiceModeRef.current) {
        if (text.trim()) send(text.trim());
        else if (meta && meta.silent) setTimeout(() => voiceModeRef.current && !(views.current.get(activeRef.current || 'draft') || {}).running && voice.startListening(), 300);
      } else if (text.trim()) {
        window.dispatchEvent(new CustomEvent('k3:insert', { detail: { text: text.trim() } }));
      }
    },
    onError: (m) => toast(m, true),
  });

  const toggleVoice = () => {
    if (voiceMode) {
      setVoiceMode(false);
      voice.stopListening(false);
      voice.cancelSpeech();
      return;
    }
    setVoiceMode(true);
    if (!view.running) voice.startListening();
    else toast('Voice mode is on - I will read the answer and then listen.');
  };

  const dictate = () => {
    if (voice.state === 'listening') voice.stopListening(true);
    else if (voice.state === 'idle') voice.startListening({ autoStop: false });
  };

  useEffect(() => {
    if (!runEnded || !voiceModeRef.current) return;
    const v = views.current.get(activeRef.current);
    (async () => {
      const vs = (settings && settings.voice) || {};
      if (v && v.lastText && vs.autoSpeak !== false && v.lastStop !== 'aborted' && v.lastStop !== 'error') await voice.speak(v.lastText, vs);
      if (voiceModeRef.current) voice.startListening();
    })();
  }, [runEnded]);

  // ---------------------------------------------------------------- shortcuts
  useEffect(() => {
    const onKey = (e) => {
      const k = e.key.toLowerCase();
      if (e.ctrlKey && !e.shiftKey && k === 'n') {
        e.preventDefault();
        newSession();
      } else if (e.ctrlKey && !e.shiftKey && k === 'o') {
        e.preventDefault();
        pickFolder();
      } else if (e.ctrlKey && k === ',') {
        e.preventDefault();
        setSettingsTab((t) => (t ? null : 'providers'));
      } else if (e.ctrlKey && !e.shiftKey && k === 'b') {
        e.preventDefault();
        setCollapsed((c) => !c);
      } else if (e.ctrlKey && e.shiftKey && k === 'v') {
        e.preventDefault();
        toggleVoice();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!ready || !settings) return <div className="app" />;

  const cur = providers.find((p) => p.id === provider);
  const needsKey = !!cur && !cur.hasKey && !cur.noKey && !cur.custom;
  const activeMeta = sessions.find((s) => s.id === activeId);
  const title = activeMeta ? activeMeta.title : 'New session';

  return (
    <div className="app">
      <Sidebar
        sessions={sessions}
        activeId={activeId}
        runningIds={runningIds}
        ultraIds={ultraIds}
        onSelect={selectSession}
        onNew={() => newSession()}
        onDelete={deleteSession}
        onSettings={() => setSettingsTab('providers')}
        onPlugins={() => setSettingsTab('plugins')}
        onCollapse={() => setCollapsed(true)}
        collapsed={collapsed}
        update={update}
        onInstallUpdate={() => api.invoke('update:install')}
      />
      <main
        className="main"
        onDragOver={(e) => {
          if ([...e.dataTransfer.types].includes('Files')) {
            e.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget)) setDragging(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          addFiles([...e.dataTransfer.files]);
        }}
      >
        <TopBar title={title} projectDir={projectDir} collapsed={collapsed} onToggleSidebar={() => setCollapsed(!collapsed)} onPickFolder={pickFolder} voiceMode={voiceMode} onToggleVoice={toggleVoice} onSettings={() => setSettingsTab('providers')} />
        <div className={`chat-wrap ${view.todos && view.todos.length ? "has-todos" : ""}`}>
          <Chat view={view} tick={tick} onRespond={respond}>
            {view.items.length === 0 && (
              <Welcome
                projectDir={projectDir}
                recent={settings.recentProjects || []}
                onPickFolder={pickFolder}
                onUseFolder={useFolder}
                needsKey={needsKey}
                providerName={cur ? cur.name : ''}
                onAddKey={() => setSettingsTab('providers')}
                onSuggest={(t) => window.dispatchEvent(new CustomEvent('k3:insert', { detail: { text: t, replace: true } }))}
              />
            )}
          </Chat>
          <TodoPanel todos={view.todos} ultra={view.effort === 'ultracode'} />
        </div>
        <Composer
          view={view}
          running={!!view.running}
          effort={effort}
          setEffort={changeEffort}
          mode={mode}
          setMode={changeMode}
          providers={providers}
          provider={provider}
          model={model}
          setModel={changeModel}
          onOpenSettings={(t) => setSettingsTab(t || 'providers')}
          fetchModels={(id) => api.invoke('models:list', id).catch((e) => Promise.reject(new Error(errMsg(e))))}
          onModelError={(m) => toast(m, true)}
          attachments={attachments}
          removeAttachment={(i) => setAttachments((a) => a.filter((_, j) => j !== i))}
          onAttachClick={attachClick}
          onPasteFiles={addFiles}
          onSend={send}
          onStop={stop}
          commands={commands}
          voice={voice}
          voiceMode={voiceMode}
          onDictate={dictate}
          contextWindow={ctxWindow}
        />
        {dragging && <div className="drop-overlay">Drop to attach</div>}
      </main>
      {settingsTab && (
        <Settings
          tab={settingsTab}
          setTab={setSettingsTab}
          onClose={() => {
            setSettingsTab(null);
            reloadProviders();
            api.invoke('commands:list', projectDir).then(setCommands).catch(() => {});
          }}
          settings={settings}
          saveSettings={saveSettings}
          providers={providers}
          reloadProviders={reloadProviders}
          info={info}
          projectDir={projectDir}
          model={model}
          toast={toast}
        />
      )}
      <Toast toast={toastState} />
    </div>
  );
}
