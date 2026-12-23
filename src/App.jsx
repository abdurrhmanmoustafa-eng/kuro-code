import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errMsg } from './api.js';
import { newView, applyEvent, viewFromSession, CLIENT_ID } from './state.js';
import { FolderPicker, FileViewer } from './components/Remote.jsx';
import Chat from './components/Chat.jsx';
import Composer from './components/Composer.jsx';
import Settings from './components/Settings.jsx';
import { Sidebar, TopBar, Welcome, Toast, ConfirmDialog } from './components/Shell.jsx';
import Panel, { BrowserSlot, BrowserBar, BrowserStatus, BrowserHead } from './components/Panel.jsx';
import { useVoice } from './hooks/useVoice.js';
import TeamWindow from './team/TeamWindow.jsx';
import QuestionPopup from './components/Questions.jsx';
import VoiceSetup from './components/VoiceSetup.jsx';
import UpdatePopup from './components/UpdatePopup.jsx';
import { SUBAGENTS_DEFAULT } from './components/Subagents.jsx';
import { applyTheme } from './theme.js';

const HELP = `### Kuro Code quick guide
- **Ask for anything**: Kuro Code reads and edits files, runs commands, searches the web and spins up **subagents** to work in parallel.
- **Model**: pick any model from any provider in the model menu, or type any model id. Add keys in Settings → Providers.
- **Effort**: Light → Medium → High → Max, plus **Ultracode** for big tasks: it plans, builds and tests autonomously for hours until everything is verified.
- **Permissions**: *Ask* (default) asks before edits and commands, *Accept edits*, *Full auto*, or *Plan* (read-only).
- **Workspace panel** (Ctrl+J): plan, context, running subagents and commands, files changed, and a live **browser** you can watch and take control of.
- **Sessions**: double-click a session (or the title at the top) to rename it. Hover a message you sent and click **Rewind** to undo the agent's file changes from there on.
- **Memory and costs**: the panel shows project notes the agent keeps (say \"remember …\") and what you've spent; set a daily limit and a backup model in Settings.
- **Attach** files, images, PDFs or folders with the paperclip, by pasting, or by dropping them on the window.
- **Voice**: click the mic and talk; FunASR turns it into text on your PC. **Ctrl+Shift+V** starts a hands-free conversation.
- **Questions**: when a choice is yours, the agent asks above the message box. Click an answer, press its number, or type your own.
- **While it works**: type to steer it. A queued message has **Send now** and **Delete**. \`/btw <question>\` asks a quick side question and the agent keeps working.
- **Commands**: \`/clear\` new session · \`/fork\` copy this session to try another direction · \`/compact [focus]\` free up context, keeping what you name · \`/init\` write a K3.md for this project · plus your own commands and skills.
- **Extensions**: skills, plugins and MCP servers live in Settings. Claude Code skills, commands, agents and plugins work too.`;

const INIT_PROMPT =
  'Analyze this project and create a K3.md file at the project root that will guide future AI coding sessions here: how to build, run, test and lint; an architecture overview; key conventions; and gotchas. Keep it concise and specific to this codebase. If a K3.md, CLAUDE.md or AGENTS.md already exists, improve it instead of duplicating it.';

let localSeq = 0;
const lid = () => `${CLIENT_ID}-${++localSeq}`;

// The phone layout: one column, with the sessions and the workspace panel as overlays.
const MOBILE_QUERY = '(max-width: 760px)';
function useMobile() {
  const [m, setM] = useState(() => window.matchMedia(MOBILE_QUERY).matches);
  useEffect(() => {
    const q = window.matchMedia(MOBILE_QUERY);
    const on = () => setM(q.matches);
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);
  return m;
}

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
  const [subagents, setSubagents] = useState(SUBAGENTS_DEFAULT);
  const [attachments, setAttachments] = useState([]);
  const [settingsTab, setSettingsTab] = useState(null);
  const [update, setUpdate] = useState(null);
  useEffect(() => {
    api.invoke('update:status').then(setUpdate).catch(() => {});
    return api.on('update:status', setUpdate);
  }, []);
  const [toastState, setToastState] = useState(null);
  const [voiceMode, setVoiceMode] = useState(false);
  const mobile = useMobile();
  const mobileRef = useRef(mobile);
  mobileRef.current = mobile;
  const [collapsed, setCollapsed] = useState(() => window.matchMedia(MOBILE_QUERY).matches);
  const [folderPick, setFolderPick] = useState(null);
  const [viewFile, setViewFile] = useState(null);
  const fileInput = useRef(null);
  const [ctxWindow, setCtxWindow] = useState(0);
  const [tick, setTick] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [runEnded, setRunEnded] = useState(0);
  const [panelOpen, setPanelOpen] = useState(true);
  const [browser, setBrowser] = useState({ open: false });
  const [browserExpanded, setBrowserExpanded] = useState(false);
  const [confirm, setConfirm] = useState(null);
  const [speech, setSpeech] = useState(null); // FunASR: installed, installing or not
  const [speechOpen, setSpeechOpen] = useState(false);
  useEffect(() => {
    api.invoke('voice:engine').then(setSpeech).catch(() => {});
    return api.on('voice:engine', setSpeech);
  }, []);
  const theme = settings && settings.theme;
  useEffect(() => {
    if (theme) applyTheme(theme);
  }, [theme]);
  useEffect(() => api.on('theme:changed', (id) => setSettings((s) => s && { ...s, theme: id })), []);
  const [teamOpen, setTeamOpen] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false); // an image is open over the window
  const [filter, setFilter] = useState(null); // the model filter's status
  useEffect(() => {
    api.invoke('guard:status').then(setFilter).catch(() => {});
    return api.on('guard:changed', setFilter);
  }, []);
  useEffect(() => {
    api.invoke('browser:state').then(setBrowser).catch(() => {});
    return api.on('browser:state', setBrowser);
  }, []);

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
      setSubagents(st.subagents || SUBAGENTS_DEFAULT);
      setProjectDir(st.lastProject || null);
      setPanelOpen(window.matchMedia(MOBILE_QUERY).matches ? false : st.panelOpen !== false);
      views.current.set('draft', newView(null));
      setReady(true);
      if (!st.onboarded) {
        if (!prov.some((p) => p.hasKey)) setSettingsTab('providers');
        api.invoke('settings:set', { onboarded: true }).then(setSettings);
      }
      // test hooks: the desktop self-test, and the iPhone self-check build
      if (inf.selftest || (window.__K3_REMOTE && window.__K3_REMOTE.selfcheck)) window.__k3 = { views: views.current, active: () => activeRef.current, select: (id) => selectRef.current(id) };
    })().catch((e) => toast(errMsg(e), true));
    const stop = (e) => e.preventDefault();
    document.addEventListener('dragover', stop);
    document.addEventListener('drop', stop);
    return () => {
      document.removeEventListener('dragover', stop);
      document.removeEventListener('drop', stop);
    };
  }, [toast]);

  useEffect(
    () =>
      api.on('sessions:changed', (e) => {
        refreshSessions();
        // Someone else in the workspace changed these: show their version.
        for (const id of (e && e.replaced) || []) {
          const old = views.current.get(id);
          if (!old || old.running) continue;
          api.invoke('sessions:load', id).then((s) => {
            if (views.current.get(id) !== old || old.running) return;
            if (s) views.current.set(id, viewFromSession(s));
            else views.current.delete(id);
            if (!s && activeRef.current === id) {
              setActiveId(null);
              toast('That session is not shared any more.');
            }
            bump();
          });
        }
      }),
    [refreshSessions, bump, toast],
  );
  // The shared workspace's API key was added, changed or removed.
  useEffect(
    () =>
      api.on('team:key', async (key) => {
        await reloadProviders();
        const s = await api.invoke('settings:get');
        setSettings(s);
        if (key && s.provider === 'workspace' && !activeRef.current) {
          setProvider(s.provider);
          setModel(s.model);
        }
      }),
    [reloadProviders],
  );
  useEffect(() => api.on('team:state', () => reloadProviders()), [reloadProviders]);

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
        if (!v && draftInFlight.current && e.type === 'run_start') {
          v = draftInFlight.current;
          adoptDraft(v, e.sessionId);
        }
        if (!v) {
          // a session started from another window: keep the list (and its running dot) current
          if (e.type === 'run_start' || e.type === 'run_end') refreshSessions();
          return;
        }
        applyEvent(v, e);
        if (e.type === 'run_start' || e.type === 'run_end') refreshSessions();
        if (e.type === 'run_end' && e.sessionId === activeRef.current) setRunEnded((n) => n + 1);
        if (e.type === 'tool_start' && e.name === 'Browser' && e.sessionId === activeRef.current && !mobileRef.current) setPanelOpen(true);
        // approving a plan switches the session out of plan mode
        if (e.type === 'mode_changed' && e.agentId === 'main' && e.sessionId === activeRef.current) setMode(e.mode);
        bump();
      }),
    [adoptDraft, bump, refreshSessions],
  );

  const view = (activeId && views.current.get(activeId)) || views.current.get('draft') || newView(null);
  const runningIdsRef = useRef(new Set());
  const { runningIds, ultraIds } = useMemo(() => {
    const r = new Set();
    const u = new Set();
    for (const v of views.current.values()) {
      if (v.running && v.id) {
        r.add(v.id);
        if (v.effort === 'ultracode') u.add(v.id);
      }
    }
    for (const s of sessions) if (s.running && !views.current.has(s.id)) r.add(s.id);
    return { runningIds: r, ultraIds: u };
  }, [tick, sessions]);
  runningIdsRef.current = runningIds;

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

  const forkSession = useCallback(async (id) => {
    try {
      const f = await api.invoke('sessions:fork', id);
      await refreshSessions();
      await selectRef.current(f.id);
      toast(`Forked into "${f.title}". The original is unchanged.`);
    } catch (e) {
      toast(errMsg(e), true);
    }
  }, []);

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
      if (s.subagents) setSubagents(s.subagents);
      setAttachments([]);
    },
    [toast, refreshSessions],
  );

  const deleteSession = useCallback(
    (s) => {
      const working = runningIdsRef.current.has(s.id);
      setConfirm({
        title: 'Delete this session?',
        body: s.shared ? `"${s.title}" will be removed from this computer. ${s.shared.ownerName || 'Its owner'} and the workspace keep it.` : `"${s.title}" will be deleted for good, also for anyone you share it with. This can't be undone.`,
        detail: [
          'The whole conversation, the plan and the agent\'s notes for this session are removed.',
          'Files in your project folder are not touched, including anything the agent created or changed.',
          ...(working ? ['The agent is still working on it. It will be stopped first.'] : []),
        ],
        confirmLabel: 'Delete session',
        onConfirm: async () => {
          setConfirm(null);
          await api.invoke('sessions:delete', s.id);
          views.current.delete(s.id);
          if (activeRef.current === s.id) newSession();
          refreshSessions();
        },
      });
    },
    [newSession, refreshSessions],
  );

  const renameSession = useCallback(
    async (s, title) => {
      try {
        await api.invoke('sessions:rename', s.id, title);
      } catch (e) {
        toast(errMsg(e), true);
      }
      refreshSessions();
    },
    [refreshSessions, toast],
  );

  const togglePanel = useCallback(
    (open) => {
      setPanelOpen((cur) => {
        const next = typeof open === 'boolean' ? open : !cur;
        // the phone's layout choices are its own
        if (!api.remote && !mobileRef.current) api.invoke('settings:set', { panelOpen: next }).then(setSettings).catch(() => {});
        return next;
      });
    },
    [],
  );

  // The phone was away (asleep, out of range) for longer than the PC keeps events: reload what it shows.
  useEffect(
    () =>
      api.on('remote:reset', async () => {
        refreshSessions().catch(() => {});
        api.invoke('browser:state').then(setBrowser).catch(() => {});
        const id = activeRef.current;
        for (const k of [...views.current.keys()]) if (k !== 'draft' && k !== id) views.current.delete(k);
        if (id) {
          const s = await api.invoke('sessions:load', id).catch(() => null);
          if (s) {
            const v = viewFromSession(s);
            v.running = !!s.running;
            views.current.set(id, v);
          }
        }
        bump();
      }),
    [refreshSessions, bump],
  );

  // On the phone the folder dialog and "open file" happen in the app.
  useEffect(() => {
    const pick = (e) => setFolderPick(() => e.detail.resolve);
    const view = (e) => setViewFile(e.detail.path);
    window.addEventListener('k3:pickfolder', pick);
    window.addEventListener('k3:viewfile', view);
    return () => {
      window.removeEventListener('k3:pickfolder', pick);
      window.removeEventListener('k3:viewfile', view);
    };
  }, []);

  // On the phone, a tapped notification opens its session.
  const selectRef = useRef(selectSession);
  selectRef.current = selectSession;
  useEffect(() => {
    const open = (e) => e.detail && e.detail.id && selectRef.current(e.detail.id);
    window.addEventListener('k3:opensession', open);
    return () => window.removeEventListener('k3:opensession', open);
  }, []);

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
  const changeSubagents = (v) => {
    setSubagents(v);
    saveSettings({ subagents: v });
    if (activeId) api.invoke('sessions:update', activeId, { subagents: v });
  };
  const changeMode = (m) => {
    setMode(m);
    if (activeId) api.invoke('sessions:update', activeId, { permissionMode: m });
  };

  // ---------------------------------------------------------------- project folder
  const needsFolder = (id) => {
    const s = sessions.find((x) => x.id === id);
    return !!(s && s.shared && s.shared.project);
  };
  const pickFolder = async () => {
    const dir = await api.invoke('dialog:openFolder');
    if (!dir) return false;
    setSettings(await api.invoke('settings:get'));
    // A session from someone else in the workspace: this is where its project is on this computer.
    if (activeId && !projectDir && needsFolder(activeId)) {
      await api.invoke('team:folder', activeId, dir);
      setProjectDir(dir);
      refreshSessions();
      return dir;
    }
    if (activeId && dir !== projectDir) newSession(dir);
    else setProjectDir(dir);
    return dir;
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
    if (api.remote) {
      if (fileInput.current) fileInput.current.click();
      return;
    }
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
    // /compact can take a focus: /compact keep the API design decisions
    const builtin = /^\/(clear|help|fork)\s*$/.exec(text) || /^\/(compact)(?:\s+([\s\S]+))?$/.exec(text.trim());
    if (builtin && !atts.length) {
      if (builtin[1] === 'clear') return newSession();
      if (builtin[1] === 'fork') return activeRef.current ? forkSession(activeRef.current) : toast('Nothing to fork yet.');
      if (builtin[1] === 'help') {
        v.items.push({ kind: 'assistant', id: lid(), text: HELP, thinking: '', streaming: false });
        return bump();
      }
      if (!activeRef.current) return toast('Nothing to compact yet.');
      v.compacting = true;
      bump();
      try {
        await api.invoke('agent:compact', activeRef.current, (builtin[2] || '').trim());
      } catch (e) {
        v.compacting = false;
        v.items.push({ kind: 'notice', id: lid(), level: 'error', text: errMsg(e) });
      }
      return bump();
    }
    const btw = /^\/btw(?:\s+([\s\S]*))?$/.exec(text);
    if (btw) {
      const question = (btw[1] || '').trim();
      if (!question) return toast('Type a question after /btw, for example: /btw what file are you on?');
      const item = { kind: 'btw', id: lid(), question, state: 'streaming', text: '' };
      v.items.push(item);
      bump();
      try {
        const answer = await api.invoke('agent:btw', { sessionId: activeRef.current, id: item.id, question, provider, model });
        if (!item.text) Object.assign(item, { state: 'done', text: answer });
      } catch (e) {
        Object.assign(item, { state: 'error', error: errMsg(e) });
      }
      return bump();
    }
    // A message typed while the agent waits on a question is the answer to it.
    const open = v.running && !atts.length && text && v.items.find((i) => i.kind === 'ask' && !i.resolved);
    if (open) return respond(open.requestId, { message: text });
    let dir = projectDir;
    if (!dir && activeRef.current && needsFolder(activeRef.current) && !api.remote) {
      toast(`Choose the folder on this computer for "${sessions.find((x) => x.id === activeRef.current).shared.project}".`);
      dir = await pickFolder();
      if (!dir) return window.dispatchEvent(new CustomEvent('k3:insert', { detail: { text: rawText, replace: true } }));
    }
    const sendText = /^\/init\s*$/.test(text) ? INIT_PROMPT : rawText;
    const running = v.running;
    const queueId = running ? lid() : undefined;
    v.items.push({ kind: 'user', id: lid(), text: rawText, attachments: atts.map((a) => ({ name: a.name, kind: a.kind, preview: a.preview })), queued: running, queueId });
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
        clientId: CLIENT_ID,
        display: rawText,
        text: sendText,
        attachments: atts.map((a) => ({ name: a.name, blocks: a.blocks })),
        provider,
        model,
        effort,
        permissionMode: mode,
        subagents,
        projectDir: dir,
        queueId,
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
  // Queued message buttons: "Send now" hands it over at once, "Delete" takes it back.
  const onQueue = useCallback(
    async (item, action) => {
      const v = views.current.get(activeRef.current);
      if (!v || !item.queueId) return;
      const res = await api.invoke('agent:queue', activeRef.current, item.queueId, action).catch(() => 'gone');
      if (action === 'remove') {
        if (res === 'removed') {
          const i = v.items.indexOf(item);
          if (i >= 0) v.items.splice(i, 1);
        } else toast('Too late to delete: the agent already read it.');
      } else if (res === 'now' || res === 'after_tool') {
        item.sendingNow = true;
        if (res === 'after_tool') toast('A tool is running. Your message goes in the moment it finishes.');
      }
      bump();
    },
    [bump, toast],
  );
  // Rewind: put back the files changed from this message on, and go back to it in the conversation.
  const onRewind = useCallback(
    async (item) => {
      const sid = activeRef.current;
      if (!sid || !item.turnId) return;
      let info;
      try {
        info = await api.invoke('session:rewindInfo', sid, item.turnId);
      } catch (e) {
        return toast(errMsg(e), true);
      }
      const name = (p) => p.split(/[\\/]/).pop();
      const restore = info.files.filter((f) => f.action === 'restore').map((f) => name(f.path));
      const remove = info.files.filter((f) => f.action === 'delete').map((f) => name(f.path));
      const list = (a) => (a.length > 6 ? `${a.slice(0, 6).join(', ')} and ${a.length - 6} more` : a.join(', '));
      setConfirm({
        title: 'Rewind to this message?',
        body: 'The conversation goes back to just before this message, and your message is put back in the box so you can edit and resend it.',
        detail: [
          restore.length ? `Files put back the way they were: ${list(restore)}.` : null,
          remove.length ? `Files the agent created, which get deleted: ${list(remove)}.` : null,
          !restore.length && !remove.length ? 'The agent did not change any files after this message.' : null,
          'Changes made by commands it ran (installs, builds, git) are not undone.',
        ].filter(Boolean),
        confirmLabel: 'Rewind',
        onConfirm: async () => {
          setConfirm(null);
          try {
            const r = await api.invoke('session:rewind', sid, item.turnId);
            const s = await api.invoke('sessions:load', sid);
            views.current.set(sid, viewFromSession(s));
            window.dispatchEvent(new CustomEvent('k3:insert', { detail: { text: r.text, replace: true } }));
            const n = r.files.filter((f) => f.action === 'restore' || f.action === 'delete').length;
            const failed = r.files.filter((f) => f.action === 'failed').length;
            toast(failed ? `Rewound, but ${failed} file(s) could not be restored.` : n ? `Rewound. ${n} file${n === 1 ? '' : 's'} put back.` : 'Rewound.', !!failed);
            bump();
          } catch (e) {
            toast(errMsg(e), true);
          }
        },
      });
    },
    [bump, toast],
  );
  const onDismiss = useCallback(
    (item) => {
      const v = views.current.get(activeRef.current) || views.current.get('draft');
      const i = v ? v.items.indexOf(item) : -1;
      if (i >= 0) v.items.splice(i, 1);
      bump();
    },
    [bump],
  );
  const respond = (requestId, response) => api.invoke('agent:respond', requestId, response);
  const cancelTool = useCallback((toolUseId) => activeRef.current && api.invoke('agent:cancelTool', activeRef.current, toolUseId).catch((e) => toast(errMsg(e), true)), []);
  const resumeRun = useCallback(
    async (dismiss) => {
      const id = activeRef.current;
      const v = id && views.current.get(id);
      if (!v) return;
      try {
        await api.invoke('agent:resume', id, { dismiss });
        v.interrupted = false;
        bump();
      } catch (e) {
        toast(errMsg(e), true);
      }
    },
    [bump],
  );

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

  // True once voice typing can start; otherwise offers to install FunASR first.
  const speechReady = () => {
    if (!settings.voice || settings.voice.sttProvider !== 'funasr' || (speech && speech.installed)) return true;
    setSpeechOpen(true);
    return false;
  };

  const toggleVoice = () => {
    if (!voiceMode && !speechReady()) return;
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
    if (voice.state === 'idle' && !speechReady()) return;
    setSpeechOpen(false);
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

  const closeTeam = useCallback(() => setTeamOpen(false), []);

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
      } else if (e.ctrlKey && !e.shiftKey && k === 'j') {
        e.preventDefault();
        togglePanel();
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
  const question = view.running ? view.items.find((i) => i.kind === 'ask' && !i.resolved) : null;
  const browserHidden = !!settingsTab || !!confirm || teamOpen || viewerOpen;
  const closeBrowser = () => {
    setBrowserExpanded(false);
    api.invoke('browser:close');
  };

  // Installing closes Kuro Code, so a working agent is worth a question first.
  const installUpdate = () => {
    const go = () => api.invoke('update:install').catch((e) => toast(errMsg(e), true));
    const n = runningIds.size;
    if (!n) return go();
    setConfirm({
      title: 'Update now?',
      body: `${n === 1 ? 'An agent is' : `${n} agents are`} still working. Updating closes Kuro Code and stops ${n === 1 ? 'it' : 'them'}. You can resume when it opens again.`,
      confirmLabel: 'Update',
      danger: false,
      onConfirm: () => {
        setConfirm(null);
        go();
      },
    });
  };

  return (
    <div className={`app ${mobile ? 'mobile' : ''}`}>
      {mobile && !collapsed && <div className="scrim" onClick={() => setCollapsed(true)} />}
      <Sidebar
        sessions={sessions}
        activeId={activeId}
        runningIds={runningIds}
        ultraIds={ultraIds}
        onSelect={(id) => {
          if (mobile) setCollapsed(true);
          return selectSession(id);
        }}
        onNew={() => {
          if (mobile) setCollapsed(true);
          newSession();
        }}
        onDelete={deleteSession}
        onRename={renameSession}
        onFork={(s) => forkSession(s.id)}
        onSettings={() => setSettingsTab('providers')}
        onPlugins={() => setSettingsTab('plugins')}
        onTeam={() => {
          if (mobile) setCollapsed(true);
          setTeamOpen(true);
        }}
        onCollapse={() => setCollapsed(true)}
        collapsed={collapsed}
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
        <TopBar title={title} canRename={!!activeMeta} onRename={(t) => activeMeta && renameSession(activeMeta, t)} panelOpen={panelOpen} onTogglePanel={() => togglePanel(true)} projectDir={projectDir} collapsed={collapsed} onToggleSidebar={() => setCollapsed(!collapsed)} onPickFolder={pickFolder} onSettings={() => setSettingsTab('providers')} filter={filter} update={api.remote ? null : update} onInstallUpdate={installUpdate} onFilterSettings={() => setSettingsTab('filter')} />
        {!api.remote && <UpdatePopup update={update} busy={runningIds.size > 0} onInstall={installUpdate} />}
        <div className="chat-wrap">
          <Chat view={view} tick={tick} onRespond={respond} onQueue={onQueue} onDismiss={onDismiss} onRewind={onRewind} onCancelTool={cancelTool} onResume={resumeRun} onViewer={setViewerOpen}>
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
          {browser.open && browserExpanded && (
            <div className="browser-stage fade-in">
              <BrowserHead state={browser} expanded onExpand={() => setBrowserExpanded(false)} onClose={closeBrowser} />
              <BrowserBar state={browser} />
              <BrowserStatus state={browser} />
              <BrowserSlot active={!browserHidden} className="b-view" />
            </div>
          )}
        </div>
        <Composer
          view={view}
          running={!!view.running}
          effort={effort}
          setEffort={changeEffort}
          mode={mode}
          setMode={changeMode}
          subagents={subagents}
          setSubagents={changeSubagents}
          projectDir={projectDir}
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
          dock={
            <>
              {speechOpen && <VoiceSetup engine={speech} onInstall={() => api.invoke('voice:install').then(setSpeech)} onCancel={() => api.invoke('voice:cancel')} onClose={() => setSpeechOpen(false)} />}
              {question && <QuestionPopup key={question.requestId} item={question} onRespond={respond} mobile={mobile} />}
            </>
          }
          contextWindow={ctxWindow}
        />
        {dragging && <div className="drop-overlay">Drop to attach</div>}
      </main>
      <Panel
        view={view}
        open={panelOpen}
        onClose={() => togglePanel(false)}
        projectDir={projectDir}
        onPickFolder={pickFolder}
        onOpenFolder={(dir) => newSession(dir)}
        askConfirm={(c) => setConfirm({ ...c, onConfirm: async () => { setConfirm(null); await c.onConfirm(); } })}
        providerName={cur ? cur.name : ''}
        providerId={provider}
        model={model}
        effort={effort}
        mode={mode}
        contextWindow={ctxWindow}
        browser={browser}
        browserExpanded={browserExpanded}
        onExpandBrowser={() => setBrowserExpanded((x) => !x)}
        onCloseBrowser={closeBrowser}
        browserHidden={browserHidden}
        onOpenFile={(p) => api.invoke('shell:openPath', p)}
        onOpenUsage={() => setSettingsTab('usage')}
      />
      {confirm && <ConfirmDialog {...confirm} onCancel={() => setConfirm(null)} />}
      {folderPick && (
        <FolderPicker
          onDone={(dir) => {
            folderPick(dir);
            setFolderPick(null);
          }}
        />
      )}
      {viewFile && <FileViewer path={viewFile} onClose={() => setViewFile(null)} />}
      {api.remote && (
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = [...e.target.files];
            e.target.value = '';
            if (files.length) addFiles(files);
          }}
        />
      )}
      {teamOpen && <TeamWindow onClose={closeTeam} />}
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
          onOpenSession={(id) => {
            setSettingsTab(null);
            refreshSessions().then(() => selectRef.current(id));
          }}
        />
      )}
      <Toast toast={toastState} />
    </div>
  );
}
