'use strict';
// UI self-test: drives the real window against a mock model server, checks the
// results and saves screenshots. Started by scripts/selftest-ui.js.
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run({ win, store, app, browser, checkSchedules }) {
  const out = process.env.K3_SELFTEST_OUT || path.join(app.getPath('temp'), 'k3-selftest');
  const project = process.env.K3_SELFTEST_PROJECT;
  const mock = process.env.K3_MOCK_URL;
  fs.mkdirSync(out, { recursive: true });
  const results = [];
  const consoleErrors = [];
  const log = (...a) => console.log('[selftest]', ...a);
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail: String(detail).slice(0, 500) });
    log(ok ? 'PASS' : 'FAIL', name, detail ? `- ${String(detail).slice(0, 240)}` : '');
  };
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const shot = async (name) => {
    await sleep(250);
    let img;
    for (let i = 0; ; i++) {
      try {
        img = await win.webContents.capturePage();
        if (!img.isEmpty()) break;
      } catch (e) {
        if (i >= 4) throw e;
      }
      if (i >= 4) break;
      await sleep(500);
    }
    fs.writeFileSync(path.join(out, `${name}.png`), img.toPNG());
    return img.getSize();
  };
  const waitFor = async (code, ms = 20000, label = code) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try {
        if (await js(code)) return true;
      } catch {
        /* page not ready */
      }
      await sleep(120);
    }
    throw new Error(`Timed out after ${ms}ms waiting for ${label}`);
  };
  const click = (selector, text) =>
    js(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = ${text ? `els.find((e) => e.textContent.includes(${JSON.stringify(text)}))` : 'els[0]'};
      if (!el) return false;
      el.click();
      return true;
    })()`).then((ok) => {
      if (!ok) throw new Error(`Nothing to click for ${selector}${text ? ` "${text}"` : ''}`);
    });
  const type = (text) =>
    js(`(() => {
      const ta = document.querySelector('.composer textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
  const send = async (text) => {
    await type(text);
    await sleep(120);
    await click('.send-btn:not(.stop)');
  };
  const state = () =>
    js(`(() => {
      const v = window.__k3.views.get(window.__k3.active());
      if (!v) return null;
      return { running: v.running, lastStop: v.lastStop, todos: v.todos, lastText: v.lastText, items: v.items.map((i) => ({ kind: i.kind, name: i.name, status: i.status, level: i.level, text: String(i.text || i.summary || '').slice(0, 300) })) };
    })()`);
  const waitIdle = (ms = 30000) =>
    waitFor(`(() => { const v = window.__k3.views.get(window.__k3.active()); return !!v && !v.running && v.items.length > 1; })()`, ms, 'the run to finish');
  // Finished runs fold their steps behind "Worked for ..."; open them to inspect tool cards.
  const expandWork = async () => {
    await js(`(() => { document.querySelectorAll('.work:not(.open) .work-toggle').forEach((b) => b.click()); return true; })()`);
    await sleep(150);
  };
  const newSession = async () => {
    await click('.btn-new');
    await waitFor(`!!document.querySelector('.welcome')`, 5000, 'a fresh session');
  };
  const voiceKey = () => js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, shiftKey: true })); true`);
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      check(name, false, e.message);
      try {
        await shot(`error-${name.replace(/\W+/g, '-')}`);
      } catch {
        /* ignore */
      }
    }
  };

  win.webContents.on('console-message', (e) => {
    const lvl = e.level;
    const msg = e.message;
    if (lvl === 'error' || lvl === 3) consoleErrors.push(String(msg).slice(0, 300));
  });

  try {
    store.setSettings({
      provider: 'custom',
      model: 'mock-coder',
      effort: 'high',
      permissionMode: 'auto',
      onboarded: true,
      claudeCompat: false,
      providers: { custom: { baseURL: `${mock}/v1`, api: 'openai', customModels: ['mock-coder'] } },
      voice: { sttProvider: 'custom', sttModel: 'whisper-1', ttsEngine: 'cloud', ttsProvider: 'custom', ttsModel: 'tts-1', ttsVoice: 'alloy', autoSpeak: true },
      lastProject: project,
      recentProjects: [project],
    });
    win.webContents.reload();
    await sleep(400);
    await waitFor(`!!document.querySelector('.composer textarea') && !!window.__k3`, 30000, 'the app UI');

    await step('welcome screen', async () => {
      const t = await js(`document.body.innerText`);
      check('welcome screen renders', t.includes('What should we build?') && t.includes('mock-coder'), t.slice(0, 200));
      await sleep(800);
      await shot('01-welcome');
    });

    await step('tool run', async () => {
      await send('#scenario:showcase Build a tiny greeting module and run it');
      await waitIdle();
      const s = await state();
      const tools = s.items.filter((i) => i.kind === 'tool');
      check('agent ran Write/Read/Edit/Bash through the UI', ['Write', 'Read', 'Edit', 'Bash'].every((n) => tools.some((t) => t.name === n && t.status === 'done')), JSON.stringify(tools.map((t) => `${t.name}:${t.status}`)));
      const file = fs.existsSync(path.join(project, 'greet.js')) ? fs.readFileSync(path.join(project, 'greet.js'), 'utf8') : '';
      check('file was written and edited on disk', file.includes('Welcome to Kuro Code'), file);
      check('command output reached the model', /Hello, world! Welcome to Kuro Code/.test(s.lastText), s.lastText);
      const folded = await js(`(() => { const b = document.querySelector('.work-toggle'); return b ? b.textContent.replace(/\\s+/g, ' ').trim() : ''; })()`);
      await waitFor(`[...document.querySelectorAll('.session-item .s-title')].some((e) => e.textContent === 'Greeting Module Build')`, 8000, 'the summarized title');
      check('first message becomes a short summarized title', true);
      check('finished run folds its steps behind one line', /Worked for \d+s · 4 steps/.test(folded), folded);
      await shot('02-tool-run');
      await expandWork();
      const dom = await js(`({ tools: document.querySelectorAll('.tool').length, code: !!document.querySelector('.codeblock .hljs'), h3: !!document.querySelector('.md h3') })`);
      check('markdown, code highlighting and tool cards render', dom.tools >= 4 && dom.code && dom.h3, JSON.stringify(dom));
      await click('.tool-head', 'Edit');
      await waitFor(`!!document.querySelector('.diff .diff-line.add')`, 5000, 'the diff view');
      check('edit diff renders', true);
      await js(`document.querySelector('.diff').scrollIntoView({ block: 'center' }), true`);
      await shot('03-diff');
    });

    await step('subagents', async () => {
      await newSession();
      await send('#scenario:subagent Survey this project with helpers');
      await waitIdle();
      const s = await state();
      check('two subagents ran and reported back', /SUBAGENTS-OK/.test(s.lastText), s.lastText);
      await expandWork();
      const dom = await js(`({ cards: document.querySelectorAll('.tool.subagent').length, nested: document.querySelectorAll('.sub-items .tool').length })`);
      check('subagent cards show their own tool calls', dom.cards === 2 && dom.nested >= 2, JSON.stringify(dom));
      await shot('04-subagents');
    });

    await step('ultracode', async () => {
      await newSession();
      await click('.pill-btn[title="Effort level"]');
      await shot('05-effort-menu');
      await click('.effort-opt.ultra-opt');
      await waitFor(`!!document.querySelector('.composer.ultra')`, 3000, 'the Ultracode composer');
      await send('#scenario:ultra Build the feature end to end and verify it');
      await waitFor(`!!document.querySelector('.run-bar .ultra-pill')`, 8000, 'the Ultracode status bar');
      await waitFor(`!!document.querySelector('.panel .todo-list li')`, 8000, 'the plan in the workspace panel');
      await shot('06-ultracode-running');
      await waitIdle(40000);
      const s = await state();
      const complete = await js(`(document.querySelector('.complete-card') || {}).innerText || ''`);
      check('Ultracode kept going until TaskComplete with all todos done', /ULTRA-REPORT/.test(complete) && s.todos.every((t) => t.status === 'completed'), complete.slice(0, 200));
      check('Ultracode was nudged when it stopped early', s.items.some((i) => i.kind === 'notice'), JSON.stringify(s.items.filter((i) => i.kind === 'notice')));
      await shot('07-ultracode-done');
      const panel = await js(`(() => { const p = document.querySelector('.panel'); return p ? p.innerText : ''; })()`);
      check('workspace panel shows environment, context, plan and running', ['Environment', 'Context', 'Plan', 'Running', 'mock-coder', 'Ultracode'].every((w) => panel.includes(w)) && /\d+\/\d+/.test(panel), panel.slice(0, 300));
      await click('.pill-btn[title="Effort level"]');
      await click('.effort-opt', 'High');
    });

    await step('approval', async () => {
      await newSession();
      await click('.pill-btn[title="Permissions"]');
      await click('.pop-item', 'Ask before changes');
      await send('#scenario:approve Write a marker file');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`, 10000, 'the approval card');
      await shot('08-approval');
      // Switch models while the run is waiting: the endpoint's own model list is in the menu.
      await click('.pill-btn[title="Model"]');
      await waitFor(`[...document.querySelectorAll('.pop-item')].some((e) => e.textContent.includes('mock-model-b'))`, 6000, 'the endpoint models in the menu');
      await shot('08b-switch-model-mid-run');
      await click('.pop-item', 'mock-model-b');
      await waitFor(`document.body.innerText.includes('Switched to mock-model-b')`, 4000, 'the switch notice');
      await click('.approval .btn.danger');
      await waitIdle();
      const s = await state();
      check('denied command did not run and the model was told', /DENIAL-SEEN/.test(s.lastText) && !fs.existsSync(path.join(project, 'denied.txt')), s.lastText);
      const used = await js(`(async () => { const v = window.__k3.views.get(window.__k3.active()); const ss = await window.k3.invoke('sessions:load', v.id); return ss.messages.filter((m) => m.role === 'assistant').map((m) => m.model); })()`);
      check('switching model mid-run takes effect at the next step', used[0] === 'mock-coder' && used[used.length - 1] === 'mock-model-b', JSON.stringify(used));
      await click('.pill-btn[title="Model"]');
      await click('.pop-item', 'mock-coder');
      await click('.pill-btn[title="Permissions"]');
      await click('.pop-item', 'Full auto');
    });

await step('plan mode', async () => {
      await newSession();
      await click('.pill-btn[title="Permissions"]');
      await click('.pop-item', 'Plan only');
      await send('#scenario:planmode add a file');
      await waitFor(`!!document.querySelector('.plan-card:not(.resolved)')`, 15000, 'the plan card');
      const card = await js(`document.querySelector('.plan-card').innerText`);
      await shot('08c-plan-review');
      check('plan mode blocks changes and shows the plan for approval', /Write plan\.txt/.test(card) && !fs.existsSync(path.join(project, 'plan.txt')), card.slice(0, 200));
      await click('.plan-card .btn', 'Approve, auto-accept edits');
      await waitIdle();
      const s = await state();
      const pill = await js(`document.querySelector('.pill-btn[title="Permissions"]').innerText`);
      const written = fs.existsSync(path.join(project, 'plan.txt')) && fs.readFileSync(path.join(project, 'plan.txt'), 'utf8');
      check('approving the plan leaves plan mode and the agent carries it out', written === 'planned\n' && /PLAN-DONE/.test(s.lastText) && /Accept edits/.test(pill), `${pill} | ${s.lastText}`);
      fs.rmSync(path.join(project, 'plan.txt'), { force: true });
      await click('.pill-btn[title="Permissions"]');
      await click('.pop-item', 'Full auto');
    });

    await step('stop one tool', async () => {
      await newSession();
      await send('#scenario:longcmd');
      await waitFor(`!!document.querySelector('.tool-stop')`, 15000, 'the stop button on the running command');
      await shot('08d-stop-tool');
      const t0 = Date.now();
      await click('.tool-stop');
      await waitIdle(20000);
      const s = await state();
      await expandWork();
      const card = await js(`[...document.querySelectorAll('.tool')].map((e) => e.innerText).join(' | ')`);
      check('stopping one command lets the run carry on', /CANCEL-SEEN/.test(s.lastText) && Date.now() - t0 < 15000 && /stopped/.test(card), `${s.lastText} | ${card.slice(0, 120)}`);
    });

    await step('resume an interrupted run', async () => {
      // A session saved mid-run, as if Kuro Code had closed while a command was running.
      const ss = store.newSession({ projectDir: project, title: 'Interrupted run', provider: 'custom', model: 'mock-coder', effort: 'high', permissionMode: 'auto' });
      ss.messages = [
        { role: 'user', content: [{ type: 'text', text: '#scenario:repaired start' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_selftest_crash', name: 'Bash', input: { command: 'echo hi' } }] },
      ];
      ss.runState = { running: true, since: Date.now() };
      store.saveSession(ss);
      await js(`window.__k3.select(${JSON.stringify(ss.id)})`);
      await waitFor(`!!document.querySelector('.resume-banner')`, 8000, 'the resume banner');
      await shot('08e-resume');
      await click('.resume-banner .btn', 'Resume');
      await waitFor(`(() => { const v = window.__k3.views.get(window.__k3.active()); return v && !v.running && /REPAIRED/.test(v.lastText || ''); })()`, 20000, 'the resumed run');
      const s = await state();
      const after = store.loadSession(ss.id);
      check('an interrupted run offers to resume and continues safely', /RESULT-SEEN/.test(s.lastText) && !after.runState && !(await js(`!!document.querySelector('.resume-banner')`)), s.lastText);
    });

    await step('permission rules and risk', async () => {
      // A deny rule added in Settings -> Permissions blocks the command, even in Full auto.
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'Permissions');
      await waitFor(`document.querySelector('.modal-body h2') && document.querySelector('.modal-body h2').textContent === 'Permissions'`, 4000, 'the Permissions tab');
      await js(`(() => {
        const card = [...document.querySelectorAll('.modal-body .card')].find((c) => c.innerText.startsWith('Deny'));
        const input = card.querySelector('input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Bash(node -e:*)');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(100);
      await js(`[...document.querySelectorAll('.modal-body .card')].find((c) => c.innerText.startsWith('Deny')).querySelector('.btn').click(), true`);
      await waitFor(`[...document.querySelectorAll('.modal-body .rule-row')].some((r) => r.innerText.includes('Bash(node -e:*)'))`, 4000, 'the saved deny rule');
      await shot('16c-settings-permissions');
      await click('.modal-close');
      await newSession();
      await send('#scenario:cmds node -e "require(\'fs\').writeFileSync(\'deny-made.txt\', \'x\')"');
      await waitIdle();
      let s = await state();
      check('a deny rule from Settings blocks the command in Full auto', /deny rule Bash\(node -e:\*\)/.test(s.lastText) && !fs.existsSync(path.join(project, 'deny-made.txt')), s.lastText.slice(0, 200));
      await js(`window.k3.invoke('permissions:set', { deny: [] })`);
      // A force push asks first even in Full auto, and the card says why.
      await newSession();
      await send('#scenario:cmds git push --force origin main');
      await waitFor(`!!document.querySelector('.approval:not(.resolved) .risk-badge.high')`, 10000, 'the high-risk approval');
      const why = await js(`document.querySelector('.approval:not(.resolved) .approval-why').innerText`);
      await shot('16d-high-risk-approval');
      await click('.approval .btn.danger');
      await waitIdle();
      check('high-risk commands ask even in Full auto and say why', /force-push/.test(why), why);
      const hist = await js(`window.k3.invoke('permissions:history')`);
      check('permission decisions are recorded in the history', hist.some((h) => h.decision === 'deny' && h.source === 'rule') && hist.some((h) => h.decision === 'deny' && h.source === 'user'), JSON.stringify(hist.slice(0, 3)).slice(0, 200));
    });

    await step('hooks', async () => {
      const hookFile = path.join(out, 'selftest-hook.js').replace(/\\/g, '/');
      fs.writeFileSync(hookFile, "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const i=JSON.parse(s);if(/hook-blocked-marker/.test(i.tool_input.command)){process.stderr.write('SELFTEST HOOK SAYS NO');process.exit(2);}})");
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'Hooks');
      await waitFor(`document.querySelector('.modal-body h2') && document.querySelector('.modal-body h2').textContent === 'Hooks'`, 4000, 'the Hooks tab');
      const cfg = JSON.stringify({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node "${hookFile}"` }] }] }, null, 2);
      await js(`(() => {
        const ta = document.querySelector('.modal-body textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, ${JSON.stringify(cfg)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(100);
      await click('.modal-body .btn.primary', 'Save hooks');
      await waitFor(`[...document.querySelectorAll('.hook-row')].some((r) => r.innerText.includes('selftest-hook.js'))`, 4000, 'the saved hook in the list');
      await shot('16e-settings-hooks');
      await click('.modal-close');
      await newSession();
      await send('#scenario:cmds echo hook-blocked-marker');
      await waitIdle();
      const s = await state();
      check('a PreToolUse hook saved in Settings blocks a command and tells the agent why', /SELFTEST HOOK SAYS NO/.test(s.lastText), s.lastText.slice(0, 200));
      await js(`window.k3.invoke('hooks:setUser', {})`);
    });

    await step('instructions, context and compact', async () => {
      // A project instruction file and a subfolder one.
      fs.writeFileSync(path.join(project, 'CLAUDE.md'), 'Selftest project rules: keep it simple.');
      fs.mkdirSync(path.join(project, 'web'), { recursive: true });
      fs.writeFileSync(path.join(project, 'web', 'K3.md'), 'WEB-FOLDER-RULES');
      fs.writeFileSync(path.join(project, 'web', 'page.txt'), 'page');
      await newSession();
      await send('#scenario:tool Read {"file_path": "web/page.txt"}');
      await waitIdle();
      let s = await state();
      check('a subfolder instruction file reaches the agent on first use', /WEB-FOLDER-RULES/.test(s.lastText), s.lastText.slice(0, 160));
      await click('.panel .link-btn', 'What fills it');
      await waitFor(`document.querySelectorAll('.ctx-part').length >= 4`, 6000, 'the context breakdown');
      const parts = await js(`[...document.querySelectorAll('.ctx-part .ctx-label')].map((e) => e.textContent)`);
      const files = await js(`[...document.querySelectorAll('.ctx-files > div')].map((e) => e.textContent).join(' | ')`);
      check('the context breakdown lists instruction files, tools and tool results', parts.includes('Instruction files') && parts.some((p) => /^Built-in tools/.test(p)) && parts.includes('Tool results') && /CLAUDE\.md/.test(files), parts.join(', ') + ' / ' + files);
      await js(`document.querySelector('.ctx-details').scrollIntoView({ block: 'center' }), true`);
      await shot('16f-context-breakdown');
      await click('.panel .link-btn', 'Hide breakdown');
      await send('/compact keep the web folder notes');
      await waitFor(`!!document.querySelector('.compact-card')`, 10000, 'the compaction card');
      await js(`document.querySelector('.compact-card').open = true, true`);
      const sum = await js(`document.querySelector('.compact-card').innerText`);
      check('/compact passes what to keep to the summary', /FOCUS=keep the web folder notes/.test(sum), sum.slice(0, 200));
      fs.unlinkSync(path.join(project, 'CLAUDE.md'));
    });

    await step('always allow lasts the session', async () => {
      await newSession();
      await click('.pill-btn[title="Permissions"]');
      await click('.pop-item', 'Ask before changes');
      await send('#scenario:cmds git --version');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`, 10000, 'the first approval');
      const label = await js(`[...document.querySelectorAll('.approval:not(.resolved) .btn')].map((b) => b.innerText).join(' | ')`);
      await click('.approval:not(.resolved) .btn', 'Always allow');
      await waitIdle();
      await send('#scenario:cmds git --version');
      await waitIdle();
      const asked = await js(`window.__k3.views.get(window.__k3.active()).items.filter((i) => i.kind === 'approval').length`);
      check('an "Always allow" choice still applies to the next message in the session', asked === 1, `${asked} approval cards; buttons: ${label}`);
      await click('.pill-btn[title="Permissions"]');
      await click('.pop-item', 'Full auto');
    });

    await step('subagents and background tasks', async () => {
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'Subagents');
      const desc = await js(`document.querySelector('.modal-body .desc').innerText`);
      check("the Subagents tab names Kuro Code's own agents folder", desc.includes(`${process.env.K3_HOME}\\agents`), desc.slice(0, 300));
      await click('.modal-body .btn.primary', 'New subagent');
      const fill = (sel, value) =>
        js(`(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
          el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
          return true;
        })()`);
      await fill('.agent-form .field:nth-child(1) input', 'test-runner');
      await fill('.agent-form .field:nth-child(2) input', 'Runs the tests and reports failures');
      await click('.agent-form .tag-toggle', 'Read');
      await click('.agent-form .tag-toggle', 'Bash');
      await fill('.agent-form .agent-form-row .field:nth-child(2) select', 'light');
      await fill('.agent-form .agent-form-row .field:nth-child(3) select', 'plan');
      await fill('.agent-form textarea', 'Run the tests. Do not change files.');
      await sleep(100);
      await shot('16g-new-subagent');
      await click('.agent-form .btn.primary', 'Create subagent');
      await waitFor(`[...document.querySelectorAll('.modal-body .card-title')].some((e) => e.textContent.includes('test-runner'))`, 4000, 'the new subagent');
      const card = await js(`[...document.querySelectorAll('.modal-body .card')].find((c) => c.innerText.includes('test-runner')).innerText`);
      const file = path.join(process.env.K3_HOME, 'agents', 'test-runner.md');
      const saved = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      check('a subagent made in Settings is saved in the Claude Code format and listed', /tools: Read, Bash/.test(saved) && /effort: light/.test(saved) && /permissionMode: plan/.test(saved) && /light effort/.test(card) && /read only/.test(card), saved.slice(0, 200) + ' / ' + card);
      await shot('16h-subagents');
      await click('.modal-close');
      // A background task that finishes after the turn: the session wakes up by itself.
      await newSession();
      await send('#scenario:bgend go');
      await waitFor(`(() => { const v = window.__k3.views.get(window.__k3.active()); return !!v && /WOKE/.test(v.lastText || ''); })()`, 20000, 'the agent to pick up the finished task');
      await waitIdle();
      const s = await state();
      const row = await js(`[...document.querySelectorAll('.panel .p-item')].map((e) => e.textContent).join(' | ')`);
      check('a background subagent finishing after the turn wakes the agent with its result', s.lastText === 'WOKE true' && /Slow helper/.test(row) && /background/.test(row), `${s.lastText} / ${row}`);
      await shot('16i-background-task');
    });

    await step('changes panel: diff, stage, commit', async () => {
      const { execFileSync } = require('child_process');
      const g = (...a) => execFileSync('git', a, { cwd: project, encoding: 'utf8' });
      g('init', '-q', '-b', 'main');
      g('config', 'user.email', 'selftest@example.com');
      g('config', 'user.name', 'Self Test');
      g('add', '-A');
      g('commit', '-qm', 'Initial demo');
      fs.appendFileSync(path.join(project, 'notes.txt'), 'a new line from the self-test\n');
      fs.writeFileSync(path.join(project, 'feature.txt'), 'feature\n');
      await newSession();
      await send('hello');
      await waitIdle();
      globalThis.__k3MainSession = await js('window.__k3.active()');
      await waitFor(`document.querySelectorAll('.git-file').length >= 2`, 12000, 'the changed files');
      const rows = await js(`[...document.querySelectorAll('.git-file-name')].map((e) => e.textContent)`);
      check('the Changes section lists changed and new files with their status', rows.some((r) => /^Mnotes\.txt/.test(r)) && rows.some((r) => /^Nfeature\.txt/.test(r)), rows.join(' | '));
      await click('.git-file-name', 'notes.txt');
      await waitFor(`!!document.querySelector('.diff-modal .diff-line.add')`, 5000, 'the diff');
      const added = await js(`[...document.querySelectorAll('.diff-modal .diff-line.add')].map((e) => e.textContent).join(' ')`);
      check('clicking a file shows its diff against the last commit', added.includes('a new line from the self-test'), added.slice(0, 200));
      await shot('16j-diff');
      await click('.diff-modal .modal-close');
      await js(`(() => { const row = [...document.querySelectorAll('.git-file')].find((e) => e.textContent.includes('feature.txt')); row.querySelector('.icon-btn').click(); return true; })()`);
      await waitFor(`[...document.querySelectorAll('.git-file.staged')].some((e) => e.textContent.includes('feature.txt'))`, 6000, 'feature.txt staged');
      await js(`(() => { const el = document.querySelector('.git-msg'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, 'Add the feature file'); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleep(100);
      const label = await js(`document.querySelector('.git-commit .btn').textContent`);
      await shot('16k-changes');
      await click('.git-commit .btn');
      await waitFor(`/Committed/.test((document.querySelector('.git-note') || {}).textContent || '')`, 8000, 'the commit');
      const last = g('log', '-1', '--name-only', '--pretty=format:%s').trim().split('\n');
      const left = g('status', '--porcelain').trim();
      check('Commit commits only what is staged', label === 'Commit 1 staged' && last[0] === 'Add the feature file' && last.slice(1).join(',') === 'feature.txt' && /notes\.txt/.test(left) && !/feature/.test(left), `${label} / ${last.join(',')} / ${left}`);
    });

    await step('worktree sessions and code intelligence', async () => {
      const { execFileSync } = require('child_process');
      const g = (...a) => execFileSync('git', a, { cwd: project, encoding: 'utf8' });
      await click('.git-wt .link-btn', 'New session in a worktree');
      await js(`(() => { const el = document.querySelector('.git-wt-new .input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'ui wt'); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleep(80);
      await click('.git-wt-new .btn', 'Create');
      const wtPath = path.join(project, '.k3labs', 'worktrees', 'ui-wt');
      await waitFor(`/Worktree of demo-project/.test((document.querySelector('.git-wt-note') || {}).textContent || '')`, 12000, 'the worktree session');
      const env = await js(`document.querySelector('.panel .p-row.link').textContent`);
      check('"New session in a worktree" makes a worktree on its own branch and starts a session there', fs.existsSync(path.join(wtPath, 'README.md')) && /k3\/ui-wt/.test(g('branch', '--list', 'k3/ui-wt')) && env.includes('ui-wt') && !/ui-wt|\.k3labs/.test(g('status', '--porcelain')), `${env} / ${g('worktree', 'list')}`);
      await send('#scenario:cmds git rev-parse --abbrev-ref HEAD');
      await waitIdle();
      const v = await state();
      check('the agent in that session works in the worktree', /k3\/ui-wt/.test(v.lastText || ''), (v.lastText || '').slice(0, 200));
      await shot('16l-worktree-session');
      // Back to the main checkout, which lists the worktree and can remove it.
      await js(`window.__k3.select(${JSON.stringify(globalThis.__k3MainSession)})`);
      await waitFor(`[...document.querySelectorAll('.git-wt .p-item')].some((e) => e.textContent.includes('k3/ui-wt'))`, 10000, 'the worktree listed in the main session');
      await js(`(() => { const row = [...document.querySelectorAll('.git-wt .p-item')].find((e) => e.textContent.includes('k3/ui-wt')); row.querySelector('.icon-btn[title^="Remove"]').click(); return true; })()`);
      await waitFor(`!!document.querySelector('.confirm')`, 4000, 'the confirm dialog');
      await click('.confirm-actions .btn', 'Remove worktree');
      await waitFor(`/Removed the worktree/.test((document.querySelector('.git-note') || {}).textContent || '')`, 10000, 'the removal');
      check('removing a worktree from the panel deletes the folder and keeps the branch', !fs.existsSync(wtPath) && /k3\/ui-wt/.test(g('branch', '--list', 'k3/ui-wt')), g('worktree', 'list'));
      // Code intelligence card in Settings → General.
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'General');
      await waitFor(`document.querySelectorAll('.lsp-card .lsp-row').length >= 5`, 8000, 'the language server list');
      const names = await js(`[...document.querySelectorAll('.lsp-card .lsp-name')].map((e) => e.textContent).join(',')`);
      check('Settings → General lists the language servers Kuro Code can use', /typescript/.test(names) && /python/.test(names) && /rust/.test(names), names);
      await js(`document.querySelector('.lsp-card').scrollIntoView()`);
      await shot('16m-code-intelligence');
      await click('.modal-close');
      await newSession();
    });

    await step('viewed images', async () => {
      const urls = await js(`[1, 2, 3, 4, 5, 6].map((n) => {
        const c = document.createElement('canvas'); c.width = 1280; c.height = 800;
        const g = c.getContext('2d');
        g.fillStyle = '#111827'; g.fillRect(0, 0, 1280, 800); g.fillStyle = '#0b1220'; g.fillRect(0, 0, 280, 800);
        g.fillStyle = 'hsl(' + n * 55 + ' 70% 60%)'; g.fillRect(330, 60, 420, 60); g.fillRect(330, 170, 860, 300);
        g.font = 'bold 60px sans-serif'; g.fillText('Screen ' + n, 330, 600);
        return c.toDataURL('image/png');
      })`);
      urls.forEach((u, i) => fs.writeFileSync(path.join(project, `shot-${i + 1}.png`), Buffer.from(u.split(',')[1], 'base64')));
      await newSession();
      await send('#scenario:gallery Check the screens');
      await waitFor(`document.querySelectorAll('.tool .thumb img').length >= 4`, 10000, 'previews while it works');
      await waitIdle();
      const row = () => js(`(() => { const r = document.querySelector('.work-row'); return r && { n: r.querySelectorAll('.thumb img').length, more: (r.querySelector('.thumb-more') || {}).textContent, small: [...r.querySelectorAll('.thumb img')].every((i) => i.src.length < 20000 && i.naturalWidth > 0) }; })()`);
      const live = await row();
      check('images the agent and its subagents looked at show as previews on the folded line', live && live.n === 3 && live.more === '+3' && live.small, JSON.stringify(live));
      await shot('09a-viewed-images');
      const box = () => js(`(() => { const l = document.querySelector('.lightbox'); if (!l) return null; const i = l.querySelector('.lb-stage img'); return { count: l.querySelector('.lb-nav span').textContent.trim(), name: l.querySelector('.lb-name').textContent, w: i && !i.classList.contains('small') ? i.naturalWidth : 0, inside: l.contains(document.activeElement) }; })()`);
      const key = (k) => js(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true, cancelable: true })); true`);
      const full = `!!document.querySelector('.lb-stage img:not(.small)') && document.querySelector('.lb-stage img').naturalWidth === 1280`;
      await js(`[...document.querySelectorAll('.work-row .thumb')].pop().click()`);
      await waitFor(full, 5000, 'the full-size image');
      const last = await box();
      check('clicking a preview opens the full image with its place in the chat', last.count === '6 of 6' && last.name === 'shot-6.png' && last.w === 1280 && last.inside, JSON.stringify(last));
      await key('ArrowLeft');
      await key('ArrowLeft');
      await waitFor(full, 5000, 'the image two back');
      await shot('09b-image-viewer');
      const back = await box();
      check('the arrow keys step through the images', back.count === '4 of 6' && back.name === 'shot-4.png', JSON.stringify(back));
      await click('.lb-nav .lb-btn[title="Next"]');
      const next = await box();
      await key('Escape');
      await sleep(100);
      check('the arrow button moves on and Escape closes it', next.count === '5 of 6' && (await box()) === null, JSON.stringify(next));
      const id = await js('window.__k3.active()');
      await newSession();
      await js(`window.__k3.views.delete('${id}')`);
      await click('.session-item:not(.active)'); // the newest one
      await waitFor(`!!document.querySelector('.work-row')`, 8000, 'the saved session');
      const again = await row();
      check('the previews are still there after the session is loaded again', again && again.n === 3 && again.more === '+3' && again.small, JSON.stringify(again));
      const copy = await js(`window.k3.invoke('sessions:fork', '${id}').then((f) => window.k3.invoke('sessions:load', f.id)).then((s) => s.viewedImages.length + ':' + s.id)`);
      const dir = path.join(app.getPath('userData'), 'viewed-images', copy.split(':')[1]);
      const had = fs.existsSync(dir);
      await js(`window.k3.invoke('sessions:delete', '${copy.split(':')[1]}')`);
      check('a copy of the session keeps its images, and deleting it removes them', copy.startsWith('6:') && had && !fs.existsSync(dir), copy);
      for (let i = 1; i <= 6; i++) fs.rmSync(path.join(project, `shot-${i}.png`), { force: true });
      await newSession();
    });

    await step('attachments', async () => {
      await newSession();
      await js(`(async () => {
        const c = document.createElement('canvas');
        c.width = 320; c.height = 200;
        const g = c.getContext('2d');
        const grad = g.createLinearGradient(0, 0, 320, 200);
        grad.addColorStop(0, '#2dd4ee'); grad.addColorStop(1, '#3b82f6');
        g.fillStyle = grad; g.fillRect(0, 0, 320, 200);
        g.fillStyle = '#041522'; g.font = 'bold 36px sans-serif'; g.fillText('mockup.png', 50, 112);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
        const dt = new DataTransfer();
        dt.items.add(new File([blob], 'mockup.png', { type: 'image/png' }));
        dt.items.add(new File(['name,score\\nada,10\\n'], 'scores.csv', { type: 'text/csv' }));
        document.querySelector('.composer textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        return true;
      })()`);
      await waitFor(`document.querySelectorAll('.att-row .att').length === 2`, 8000, 'two attachment chips');
      await type('#scenario:vision What do you see in this image?');
      await shot('09-attachments');
      await click('.send-btn:not(.stop)');
      await waitIdle();
      const s = await state();
      check('pasted image reached the model as an image', /I can see 1 image/.test(s.lastText), s.lastText);
      const dom = await js(`({ img: !!document.querySelector('.msg-user .atts img'), chip: document.querySelector('.msg-user .atts') ? document.querySelector('.msg-user .atts').innerText : '' })`);
      check('sent attachments show in the message', dom.img && /scores\.csv/.test(dom.chip), JSON.stringify(dom));
      await shot('10-vision-reply');
    });

    await step('slash commands', async () => {
      await type('/');
      await waitFor(`!!document.querySelector('.slash-pop')`, 4000, 'the slash menu');
      const items = await js(`[...document.querySelectorAll('.slash-pop .pop-item .mono')].map((e) => e.textContent)`);
      check('slash menu lists built-ins, plugin commands and skills', ['/clear', '/compact', '/init'].every((c) => items.includes(c)) && items.some((c) => /review/.test(c)) && items.some((c) => /test-driven/.test(c)), items.join(' '));
      await shot('11-slash-menu');
      await type('/help');
      await sleep(100);
      await click('.send-btn:not(.stop)');
      await waitFor(`document.body.innerText.includes('Kuro Code quick guide')`, 4000, 'the /help text');
      check('/help shows the guide', true);
    });

    await step('model picker', async () => {
      await click('.pill-btn[title="Model"]');
      await waitFor(`!!document.querySelector('.pop-search')`, 3000, 'the model menu');
      const groups = await js(`[...document.querySelectorAll('.pop-group span:first-child')].map((e) => e.textContent.trim())`);
      check('model menu lists every provider', ['Anthropic', 'OpenAI', 'OpenRouter', 'Google Gemini', 'Ollama'].every((n) => groups.some((g) => g.startsWith(n))), groups.join(' | '));
      await shot('12-model-picker');
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true`);
    });

    await step('settings', async () => {
      await click('.topbar .icon-btn[title^="Settings"]');
      await waitFor(`!!document.querySelector('.modal .provider-card')`, 4000, 'settings');
      await click('.provider-card .btn.primary', 'onnect');
      await waitFor(`(() => { const c = document.querySelector('.model-chips'); return !!c && c.innerText.includes('mock-model-a') && c.innerText.includes('mock-model-b'); })()`, 6000, 'the endpoint model list');
      check('custom endpoint loads all of its models with one click', true);
      await js(`document.querySelector('.model-chips').scrollIntoView({ block: 'center' }), true`);
      await shot('13-settings-providers');
      await click('.modal-nav button', 'Plugins');
      await waitFor(`document.querySelector('.modal-body') && document.querySelector('.modal-body').innerText.includes('k3-essentials')`, 4000, 'the plugin list');
      check('built-in plugin is listed', true);
      await shot('14-settings-plugins');
      await click('.modal-nav button', 'MCP servers');
      await waitFor(`document.querySelector('.modal-body h2') && document.querySelector('.modal-body h2').textContent === 'MCP servers'`, 4000, 'the MCP tab');
      await click('.modal-body .btn.ghost', 'Insert example');
      await shot('15-settings-mcp');
      await click('.modal-nav button', 'Voice');
      await shot('16-settings-voice');
      await click('.modal-nav button', 'Subagents');
      await waitFor(`document.querySelector('.modal-body').innerText.includes('code-reviewer')`, 4000, 'the subagent list');
      check('subagent definitions are listed', true);
      await click('.modal-nav button', 'About');
      await waitFor(`document.querySelector('.modal-body').innerText.includes('Check for updates')`, 4000, 'the update row');
      check('About shows the update controls', true);
      await shot('16b-settings-about');
      await click('.modal-close');
    });

    await step('voice services', async () => {
      const text = await js(`window.k3.invoke('voice:transcribe', new Uint8Array([26, 69, 223, 163]).buffer, 'audio/webm')`);
      check('speech-to-text request works', text === 'transcribed hello from the microphone', text);
      const b64 = await js(`window.k3.invoke('voice:speak', 'Hello there')`);
      check('text-to-speech request works', typeof b64 === 'string' && b64.length > 4, String(b64).slice(0, 40));
    });

    if (process.env.K3_FAKE_AUDIO) {
      await step('voice mode', async () => {
        await newSession();
        check('the Voice button is gone from the top bar', !/voice/i.test(await js(`document.querySelector('.topbar').innerText + document.querySelector('.topbar').innerHTML`)));
        await voiceKey();
        await waitFor(`document.querySelector('.voice-dock') && /Listening/.test(document.querySelector('.voice-dock').innerText)`, 8000, 'voice mode to listen');
        await shot('17-voice-listening');
        await waitFor(`(() => { const v = window.__k3.views.get(window.__k3.active()); return !!v && v.items.some((i) => i.kind === 'user' && /transcribed hello/.test(i.text)); })()`, 25000, 'the spoken message to be sent');
        await waitIdle(20000);
        const s = await state();
        check('voice mode: mic → transcription → agent reply', s.items.some((i) => i.kind === 'user' && /transcribed hello/.test(i.text)) && /mock model/.test(s.lastText), s.lastText);
        await shot('18-voice-reply');
        await voiceKey();
      });
    }

    await step('voice typing with FunASR', async () => {
      await newSession();
      store.setSettings({ voice: { sttProvider: 'funasr' }, lastProject: project }); // an earlier step left a deleted folder open
      win.webContents.reload();
      await sleep(400);
      await waitFor(`!!document.querySelector('.mic-btn') && !!window.__k3`, 20000, 'the app UI');
      await click('.mic-btn');
      await waitFor(`!!document.querySelector('.dock-card')`, 4000, 'the FunASR setup');
      const card = await js(`document.querySelector('.dock-card').innerText`);
      check('the first use of the microphone offers to install FunASR and says what it costs', /Install FunASR \(261 MB\)/.test(card) && /runs on your PC/.test(card), card);
      await shot('19-funasr-setup');
      await click('.dock-card .icon-btn');
      // K3_SELFTEST_FUNASR: a finished FunASR install to test with, so the test does not download it.
      const ready = process.env.K3_SELFTEST_FUNASR;
      if (ready) {
        fs.cpSync(ready, process.env.K3_FUNASR_DIR, { recursive: true });
        win.webContents.reload();
        await sleep(400);
        await waitFor(`!!document.querySelector('.mic-btn') && !!window.__k3`, 20000, 'the app UI');
        await sleep(500);
        await click('.mic-btn');
        await waitFor(`!!document.querySelector('.mic-btn.rec')`, 8000, 'the microphone');
        await sleep(9000);
        await click('.mic-btn');
        await waitFor(`/run the tests/i.test(document.querySelector('.composer textarea').value)`, 30000, 'the typed text');
        check('speech from the microphone is typed by FunASR on this PC', true, await js(`document.querySelector('.composer textarea').value`));
        await shot('19b-funasr-typed');
        await type('');
      }
      store.setSettings({ voice: { sttProvider: 'custom' } });
      win.webContents.reload();
      await sleep(400);
      await waitFor(`!!document.querySelector('.mic-btn') && !!window.__k3`, 20000, 'the app UI');
    });

    await step('questions from the agent', async () => {
      await newSession();
      await send('#scenario:ask one');
      await waitFor(`!!document.querySelector('.q-pop')`, 15000, 'the question');
      await sleep(300);
      const pop = await js(`document.querySelector('.q-pop').innerText`);
      check('the agent\'s question pops up with its options explained', /Which database/.test(pop) && /SQLite \(Recommended\)/.test(pop) && /One file, nothing to install/.test(pop) && /Sign-in/.test(pop), pop);
      check('the first option has the keyboard', await js(`document.activeElement === document.querySelector('.q-opt')`));
      await shot('19c-question');
      await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true })); true`);
      await waitFor(`/Which ways to sign in/.test(document.querySelector('.q-text').innerText)`, 3000, 'the second question');
      await click('.q-opt', 'Email and password');
      await click('.q-opt', 'GitHub');
      await sleep(150);
      await shot('19d-question-multi');
      await click('.q-foot .btn', 'Send answer');
      await waitIdle();
      let s = await state();
      check('the answers reach the agent', /Postgres/.test(s.lastText) && /Email and password, GitHub/.test(s.lastText) && !(await js(`!!document.querySelector('.q-pop')`)), s.lastText);
      await expandWork();
      check('what was answered stays in the conversation', /Email and password, GitHub/.test(await js(`(document.querySelector('.q-done:last-child') || {}).innerText || ''`)));
      await newSession();
      await send('#scenario:ask two');
      await waitFor(`!!document.querySelector('.q-pop')`, 15000, 'the question');
      await send('Use a text file for now');
      await waitIdle();
      s = await state();
      check('a message typed while a question is open answers it', /the user wrote:\s+Use a text file for now/.test(s.lastText), s.lastText);
    });

    await step('the task card', async () => {
      await newSession();
      await send('#scenario:tasks go');
      await waitFor(`document.querySelectorAll('.task-card li.completed').length === 2`, 20000, 'the task card');
      const card = await js(`document.querySelector('.task-card').innerText`);
      check('tasks pop up in the conversation with what the agent is about to do', /I'll add the login page/.test(card) && /2\/4/.test(card) && /Test with two accounts/.test(card), card);
      check('the line above the message box says what is happening', /Saving sessions in SQLite/.test(await js(`document.querySelector('.run-bar').innerText`)), await js(`document.querySelector('.run-bar').innerText`));
      await shot('19e-tasks');
      await waitIdle(30000);
      check('a finished list folds to one line', /All 4 tasks done/.test(await js(`document.querySelector('.task-card.folded').innerText`)));
      await shot('19f-tasks-done');
    });

    await step('themes', async () => {
      const bg = () => js(`getComputedStyle(document.body).backgroundColor`);
      check('Midnight Slate is the default', (await bg()) === 'rgb(17, 21, 34)', await bg());
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'Appearance');
      await waitFor(`document.querySelectorAll('.theme').length === 6`, 4000, 'the themes');
      await shot('19g-themes');
      const want = { 'Smoky Lavender': 'rgb(23, 21, 28)', 'Warm Mocha': 'rgb(33, 27, 26)', 'Forest & Olive': 'rgb(23, 37, 31)', 'Burgundy Rose': 'rgb(29, 16, 21)', Graphite: 'rgb(11, 11, 12)' };
      const seen = {};
      for (const name of Object.keys(want)) {
        await click('.theme', name);
        await sleep(150);
        seen[name] = await bg();
        await click('.modal-close');
        await shot(`19h-theme-${name.split(' ').pop().toLowerCase()}`);
        await click('.topbar .icon-btn[title^="Settings"]');
        await click('.modal-nav button', 'Appearance');
      }
      check('each theme repaints the whole app', JSON.stringify(seen) === JSON.stringify(want), JSON.stringify(seen));
      win.webContents.reload();
      await sleep(400);
      await waitFor(`!!document.querySelector('.composer textarea') && !!window.__k3`, 20000, 'the app UI');
      check('the chosen theme is kept', store.getSettings().theme === 'graphite' && (await bg()) === want.Graphite);
      await js(`window.k3.invoke('settings:set', { theme: 'slate' })`);
      await waitFor(`getComputedStyle(document.body).backgroundColor === 'rgb(17, 21, 34)'`, 3000, 'the default theme');
    });

    await step('Claude Code sessions', async () => {
      const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'demo');
      fs.mkdirSync(dir, { recursive: true });
      const at = new Date().toISOString();
      const line = (type, uuid, parentUuid, text) => JSON.stringify({ type, uuid, parentUuid, cwd: project, timestamp: at, message: { role: type, id: uuid, content: [{ type: 'text', text }] } });
      fs.writeFileSync(path.join(dir, 'demo-1.jsonl'), [line('user', 'u', null, 'Tidy the parser from Claude Code'), line('assistant', 'a', 'u', 'The parser is tidy now.')].join('\n'));
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'Claude Code');
      await waitFor(`!!document.querySelector('#claude-import') && !document.querySelector('#claude-import').disabled`, 4000, 'the import button');
      await click('#claude-import');
      await waitFor(`/1 in Kuro Code/.test(document.querySelector('.modal-body').innerText)`, 8000, 'the import');
      await shot('19j-claude-import');
      await click('.modal-close');
      await waitFor(`[...document.querySelectorAll('.s-title')].some((e) => /Tidy the parser/.test(e.textContent))`, 4000, 'the session in the sidebar');
      await click('.session-item', 'Tidy the parser');
      await waitFor(`/The parser is tidy now/.test(document.body.innerText)`, 4000, 'the conversation');
      await send('and now?');
      await waitIdle();
      const s = await state();
      const saved = store.loadSession('cc-demo-1');
      check('a Claude Code session is added, opens and continues', s.lastText === 'Done.' && saved.messages.length === 4, `${s.lastText} ${saved.messages.length}`);
    });

    await step('the sub agent switch', async () => {
      await newSession();
      const sw = () => js(`document.querySelector('.sub-switch').getAttribute('aria-checked')`);
      check('sub agents start switched on', (await sw()) === 'true', await sw());
      await click('.sub-more');
      await waitFor(`[...document.querySelectorAll('.sub-pop .pop-item')].some((e) => e.textContent.includes('general-purpose')) && document.querySelectorAll('.sub-pop .pop-item').length > 3`, 5000, 'the sub agents and skills');
      await click('.sub-pop .pop-item', 'general-purpose');
      const skill = await js(`(() => { const all = [...document.querySelectorAll('.sub-pop .pop-item')]; const el = all[all.length - 1]; el.click(); return el.querySelector('.ellip').textContent; })()`);
      await waitFor(`(document.querySelector('.sub-count') || {}).textContent === '2'`, 3000, 'the count of picks');
      await shot('19g-sub-agents');
      const inView = await js(`(() => { const r = document.querySelector('.sub-pop').getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()`);
      check('the menu fits in the window', inView);
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`);
      await send('#scenario:video make a video');
      await waitIdle(30000);
      let s = await state();
      const id = await js('window.__k3.active()');
      const saved = () => store.loadSession(id).subagents;
      check('switched on, the task is split and the picks are saved with the session', /VIDEO-DONE SPLIT/.test(s.lastText) && saved().on && saved().agents.join() === 'general-purpose' && saved().skills.join() === skill, `${s.lastText} ${JSON.stringify(saved())}`);
      await click('.sub-switch');
      await waitFor(`document.querySelector('.sub-switch').getAttribute('aria-checked') === 'false'`, 3000, 'the switch to turn off');
      await shot('19h-sub-agents-off');
      await newSession();
      check('the choice carries over to a new session', (await sw()) === 'false');
      await send('#scenario:video make a video');
      await waitIdle(30000);
      s = await state();
      check('switched off, one agent does it all', /VIDEO-DONE ALONE/.test(s.lastText) && (await js(`document.querySelectorAll('.tool.subagent').length`)) === 0, s.lastText);
      await click('.sub-switch');
      store.setSettings({ subagents: { on: true, agents: [], skills: [] } });
      await click('.sub-more');
      for (let i = 0; i < 2; i++) await click('.sub-pop .pop-group button', 'Clear');
      await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`);
    });

    await step('the update pop-up', async () => {
      const text = () => js(`(document.querySelector('.update-pop') || {}).innerText || ''`);
      win.webContents.send('update:status', { state: 'downloading', version: '9.9.9', percent: 40 });
      await waitFor(`!!document.querySelector('.update-pop')`, 3000, 'the update pop-up');
      const early = await text();
      await shot('19i-update-downloading');
      await click('.update-pop .btn.primary');
      await waitFor(`document.querySelector('.update-pop').innerText.includes('Installs when')`, 3000, 'the wait for the download');
      win.webContents.send('update:status', { state: 'ready', version: '9.9.9' });
      await waitFor(`!!document.querySelector('.topbar .update-btn')`, 3000, 'the update button');
      const ready = await text();
      check('a new version pops up with an Update button', /9\.9\.9 is available/.test(early) && /40%/.test(early) && /9\.9\.9 is ready/.test(ready), `${early} | ${ready}`.replace(/\s+/g, ' '));
      await shot('19j-update-ready');
      await click('.update-pop [title="Later"]');
      await sleep(100);
      check('Later puts it away and the top bar button stays', (await text()) === '' && (await js(`!!document.querySelector('.topbar .update-btn')`)));
      win.webContents.send('update:status', { state: 'latest' });
    });

    await step('retry status', async () => {
      await newSession();
      await fetch(`${mock}/__control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ failNext: 2 }) });
      await send('#scenario:basic make a file');
      await waitFor(`/retrying in \\d+s \\(retry 1 of 10\\)/.test((document.querySelector('.retry-line') || {}).innerText || '')`, 8000, 'the retry countdown');
      const first = await js(`document.querySelector('.retry-line').innerText`);
      await shot('20-retry-countdown');
      await waitFor(`/retry 2 of 10/.test((document.querySelector('.retry-line') || {}).innerText || '')`, 10000, 'the second retry on the same line');
      const lines = await js(`document.querySelectorAll('.retry-line').length`);
      await waitIdle(30000);
      const s = await state();
      const gone = await js(`document.querySelectorAll('.retry-line').length === 0`);
      check('retry shows one live line that counts down and clears on success', /retrying in \d+s/.test(first) && lines === 1 && gone && /k3-ok/.test(s.lastText) && !s.items.some((i) => i.kind === 'notice' && /retry/.test(i.text)), `${first} | lines=${lines} gone=${gone}`);
    });

    await step('warnings fold into the finished work', async () => {
      // the retry session just finished; add a warning from along the way, then send a new message
      await js(`(() => { const v = window.__k3.views.get(window.__k3.active()); const i = v.items.findIndex((x) => x.kind === 'tool'); v.items.splice(i, 0, { kind: 'notice', id: 'warn-test', level: 'warn', text: 'WARN-TEST provider busy - retrying' }); return true; })()`);
      await send('hello again');
      await waitIdle(20000);
      await sleep(200);
      const visible = await js(`[...document.querySelectorAll('.chat-inner > .notice')].some((n) => /WARN-TEST/.test(n.innerText))`);
      const toggle = await js(`[...document.querySelectorAll('.work-toggle')].map((b) => b.innerText).join(' | ')`);
      check('warnings from a finished turn fold in with its work', !visible && /1 warning/.test(toggle), toggle);
    });

    await step('queued messages and /btw', async () => {
      await newSession();
      await fetch(`${mock}/__control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slowMs: 8000 }) });
      const t0 = Date.now();
      await send('#scenario:slow take your time');
      await waitFor(`(() => { const v = window.__k3.views.get(window.__k3.active()); return !!v && v.running; })()`, 5000, 'the run to start');
      await sleep(400);
      await send('/btw what are you doing');
      await waitFor(`/BTW-ANSWER: what are you doing \\(with context\\)/.test((document.querySelector('.btw-card') || {}).innerText || '')`, 8000, 'the /btw answer');
      const stillRunning = await js(`window.__k3.views.get(window.__k3.active()).running`);
      check('/btw answers a side question while the agent keeps working', stillRunning);
      await send('queued one');
      await waitFor(`!!document.querySelector('.msg-user.queued .q-btn')`, 3000, 'the queued message buttons');
      await shot('23-queued-message');
      await click('.msg-user.queued .q-btn', 'Delete');
      await waitFor(`![...document.querySelectorAll('.msg-user')].some((m) => /queued one/.test(m.innerText))`, 3000, 'the queued message to be deleted');
      check('a queued message can be deleted before it is sent', true);
      await send('queued two now');
      await waitFor(`!!document.querySelector('.msg-user.queued .q-btn')`, 3000, 'the queued message buttons');
      await click('.msg-user.queued .q-btn', 'Send now');
      await waitIdle(6000);
      const took = Date.now() - t0;
      const s = await state();
      const posts = await (await fetch(`${mock}/__control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ slowMs: 4000 }) })).json();
      check('"Send now" hands the message over without waiting for the agent', took < 7500 && !s.items.some((i) => i.kind === 'user' && /queued/.test(i.text) && i.status) && !/SLOW-DONE/.test(s.lastText), `took ${took}ms, last: ${s.lastText}`);
      await shot('24-btw-and-send-now');
      void posts;
    });

    await step('browser', async () => {
      await newSession();
      await send('#scenario:browse check the form');
      await waitFor(`!!document.querySelector('.panel-browser .b-view')`, 15000, 'the live browser in the panel');
      await waitFor(`!!document.querySelector('.b-help')`, 20000, 'the agent asking for help');
      const help = await js(`document.querySelector('.b-help').innerText`);
      check('agent browser opens in the panel and asks you to take over', /sign in/.test(help), help);
      const page = await browser.wc.executeJavaScript('document.getElementById("out").textContent');
      check('agent typed and clicked in the real page', page === 'CLICKED:hello k3', page);
      await shot('21-browser-panel');
      const img = await browser.wc.capturePage();
      if (!img.isEmpty()) fs.writeFileSync(path.join(out, '21b-browser-page.png'), img.toPNG());
      await click('.b-help .btn', 'hand back');
      await waitIdle(20000);
      const s = await state();
      check('handing the browser back lets the agent continue', /BROWSE-OK/.test(s.lastText) && /HANDBACK-OK/.test(s.lastText), s.lastText);
      await click('.b-head .btn', 'Take control');
      await waitFor(`/You're in control/.test(document.querySelector('.panel-browser').innerText)`, 4000, 'manual control');
      await click('.b-head .icon-btn[title="Bigger view"]');
      await waitFor(`!!document.querySelector('.browser-stage .b-view')`, 4000, 'the large browser view');
      await shot('22-browser-expanded');
      await click('.b-head .btn', 'Hand back');
      await click('.browser-stage .icon-btn[title="Back to the side panel"]');
      check('take control, hand back and the large view work', true);
      await click('.panel-top .icon-btn');
      await waitFor(`!document.querySelector('.panel')`, 3000, 'the panel to hide');
      await click('.topbar .icon-btn[title^="Show workspace panel"]');
      await waitFor(`!!document.querySelector('.panel')`, 3000, 'the panel to come back');
      check('workspace panel hides and shows', true);
    });

    await step('rewind', async () => {
      await newSession();
      const f = path.join(project, 'hello.txt');
      try {
        fs.unlinkSync(f);
      } catch {
        /* not there */
      }
      await send('#scenario:basic make a file');
      await waitIdle(30000);
      check('the agent created a file to rewind', fs.existsSync(f));
      await waitFor(`!!document.querySelector('.user-actions .q-btn')`, 3000, 'the Rewind button');
      await click('.user-actions .q-btn', 'Rewind');
      await waitFor(`!!document.querySelector('.confirm')`, 3000, 'the rewind dialog');
      const txt = await js(`document.querySelector('.confirm').innerText`);
      await shot('25-rewind-dialog');
      await click('.confirm .btn', 'Rewind');
      await waitFor(`!document.querySelector('.confirm') && document.querySelectorAll('.msg-user').length === 0`, 5000, 'the conversation to go back');
      const box = await js(`document.querySelector('.composer textarea').value`);
      check('rewind explains the file changes, removes the created file and puts the message back', /hello\.txt/.test(txt) && /not undone/.test(txt) && !fs.existsSync(f) && /scenario:basic make a file/.test(box), `${txt.replace(/\s+/g, ' ').slice(0, 160)} | box=${box}`);
      await type('');
    });

    await step('memory and cost', async () => {
      await newSession();
      await send('#scenario:memory remember how to run the tests');
      await waitIdle(20000);
      await waitFor(`/npm run check/.test((document.querySelector('.panel') || {}).innerText || '')`, 5000, 'the note in the Memory section');
      check('the agent saves a project note and the panel shows it', true);
      const costRow = await js(`[...document.querySelectorAll('.panel .p-row')].map((r) => r.innerText).find((t) => /today/.test(t)) || ''`);
      check('the panel shows session and daily cost', /\$\d+\.\d\d/.test(costRow) && /today/.test(costRow), costRow.replace(/\s+/g, ' '));
      await shot('26-memory-and-cost');
      await js(`(() => { const r = [...document.querySelectorAll('.panel .p-row')].find((x) => /today/.test(x.innerText)); r.click(); return true; })()`);
      await waitFor(`/Daily spending limit/.test((document.querySelector('.modal') || {}).innerText || '')`, 4000, 'the Usage settings');
      await shot('27-usage-settings');
      await click('.modal-nav button', 'General');
      await waitFor(`/Backup model/.test(document.querySelector('.modal').innerText)`, 3000, 'the backup model setting');
      check('Usage & limits and the backup model setting open', true);
      await js(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); return true; })()`);
      await sleep(200);
    });

    // ---------------------------------------------------------------- the phone app's interface
    const { BrowserWindow, session: esession } = require('electron');
    const https = require('https');
    const crypto = require('crypto');
    let phone = null;
    let phoneInfo = null;
    let phoneToken = null;
    const pjs = (code) => phone.webContents.executeJavaScript(code, true);
    const pwait = async (code, ms = 15000, label = code) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        try {
          if (await pjs(code)) return true;
        } catch {
          /* page not ready */
        }
        await sleep(120);
      }
      throw new Error(`Timed out after ${ms}ms waiting on the phone for ${label}`);
    };
    const pclick = (selector, text) =>
      pjs(`(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const el = ${text ? `els.find((e) => e.textContent.includes(${JSON.stringify(text)}))` : 'els[0]'};
        if (!el) return false;
        el.click();
        return true;
      })()`).then((ok) => {
        if (!ok) throw new Error(`Nothing to tap on the phone for ${selector}${text ? ` "${text}"` : ''}`);
      });
    const pshot = async (name) => {
      await sleep(350);
      const img = await phone.webContents.capturePage();
      fs.writeFileSync(path.join(out, `${name}.png`), img.toPNG());
    };
    const psend = async (text) => {
      await pjs(`(() => {
        const ta = document.querySelector('.composer textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, ${JSON.stringify(text)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(150);
      await pclick('.send-btn:not(.stop)');
    };
    const pidle = (ms = 30000) => pwait(`(() => { const v = window.__k3 && window.__k3.views.get(window.__k3.active()); return !!v && !v.running && v.items.length > 1; })()`, ms, 'the run to finish');
    const pinnedPost = (port, fp, p, body) =>
      new Promise((resolve, reject) => {
        const data = Buffer.from(JSON.stringify(body));
        const r = https.request({ host: '127.0.0.1', port, path: p, method: 'POST', agent: false, rejectUnauthorized: false, headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
          const got = crypto.createHash('sha256').update(res.socket.getPeerCertificate().raw).digest('hex');
          if (got !== fp) return reject(new Error('the PC certificate did not match the pinned one'));
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
          return undefined;
        });
        r.on('error', reject);
        r.end(data);
      });

    await step('phone: turn on and pair', async () => {
      const port = 47000 + Math.floor(Math.random() * 2000);
      phoneInfo = await js(`window.k3.invoke('remote:setEnabled', true, ${port})`);
      check('phone access starts an HTTPS server with its own certificate', phoneInfo.running && phoneInfo.port === port && /^[0-9a-f]{64}$/.test(phoneInfo.fingerprint || ''), JSON.stringify({ running: phoneInfo.running, port: phoneInfo.port, error: phoneInfo.error }));
      await js(`window.k3.invoke('project:remember', ${JSON.stringify(project)})`);
      await click('.side-foot button', 'Settings');
      await click('.modal-nav button', 'Phone');
      await waitFor(`/Let my phone connect/.test(document.querySelector('.modal').innerText)`, 4000, 'the Phone settings');
      await click('.modal .btn', 'Pair a phone');
      await waitFor(`!!document.querySelector('.pair-qr') && document.querySelector('.pair-qr').naturalWidth > 0`, 4000, 'the pairing QR code');
      const code = await js(`document.querySelector('.pair-code').textContent`);
      await shot('28-phone-pairing');
      const r = await pinnedPost(port, phoneInfo.fingerprint, '/api/pair', { code, name: 'Test iPhone', model: 'iPhone' });
      phoneToken = r.token;
      await waitFor(`/Test iPhone/.test(document.querySelector('.modal').innerText) && !document.querySelector('.pair-qr')`, 4000, 'the paired phone in the list');
      await shot('29-phone-paired');
      check('the QR code pairs a phone once, and the PC lists it', !!phoneToken && r.pcName, code);
      await click('.modal-close');
    });

    await step('phone: the interface on a phone screen', async () => {
      const fpB64 = Buffer.from(phoneInfo.fingerprint, 'hex').toString('base64');
      const ses = esession.fromPartition('k3-phone-test');
      ses.setCertificateVerifyProc((req, cb) => cb(req.certificate.fingerprint === `sha256/${fpB64}` ? 0 : -2));
      phone = new BrowserWindow({ width: 390, height: 844, useContentSize: true, show: false, ...(process.env.K3_SELFTEST_SHOW ? {} : { x: -3000, y: -3000, skipTaskbar: true }), webPreferences: { session: ses, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
      phone.webContents.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148');
      phone.webContents.on('console-message', (e) => {
        if (e.level === 'error' || e.level === 3) consoleErrors.push(`phone: ${String(e.message).slice(0, 300)}`);
      });
      phone.showInactive();
      await phone.loadURL(`https://127.0.0.1:${phoneInfo.port}/#token=${encodeURIComponent(phoneToken)}`);
      await pwait(`!!document.querySelector('.app .composer textarea')`, 15000, 'the interface');
      await pwait(`!document.documentElement.classList.contains('offline')`, 5000, 'the live connection');
      const st = await pjs(`({ remote: document.documentElement.classList.contains('remote'), mobile: !!document.querySelector('.app.mobile'), drawer: !!document.querySelector('.sidebar:not(.collapsed)'), panel: !!document.querySelector('.panel'), width: innerWidth, text: document.body.innerText.slice(0, 200) })`);
      await pshot('p01-phone-home');
      check('the PC interface loads on a phone screen in one column', st.remote && st.mobile && !st.drawer && !st.panel && st.width <= 430, JSON.stringify(st));
      await pclick('.topbar .icon-btn[title^="Show sidebar"]');
      await pwait(`!!document.querySelector('.sidebar:not(.collapsed)') && document.querySelectorAll('.session-item').length > 0`, 4000, 'the sessions drawer');
      const n = await pjs(`document.querySelectorAll('.session-item').length`);
      await pshot('p02-phone-sessions');
      check("the PC's sessions slide in as a drawer", n >= 3, `${n} sessions`);
      await pclick('.scrim');
    });

    await step('phone: pick a project folder on the PC and code', async () => {
      await pclick('.crumb-project');
      await pwait(`[...document.querySelectorAll('.sheet .fp-item')].some((e) => e.textContent.includes('demo-project'))`, 6000, 'the folder list');
      await pshot('p03-phone-folder-picker');
      await pclick('.sheet .fp-item', 'demo-project');
      await pwait(`document.querySelector('.crumb-project').textContent.includes('demo-project')`, 4000, 'the chosen folder');
      const before = await js(`document.querySelectorAll('.session-item').length`);
      await pjs(`window.__notes = []; window.k3.on('remote:notify', (n) => window.__notes.push(n)); true`);
      const f = path.join(project, 'hello.txt');
      try {
        fs.unlinkSync(f);
      } catch {
        /* not there */
      }
      await psend('#scenario:basic make a file');
      await pidle(30000);
      const text = await pjs(`document.querySelector('.chat').innerText`);
      await pshot('p04-phone-run');
      check('a session started on the phone runs on the PC and streams back', fs.existsSync(f) && /k3-ok/.test(text), text.slice(-160));
      await waitFor(`document.querySelectorAll('.session-item').length > ${before}`, 5000, 'the new session on the desktop');
      check('the desktop lists the session the phone started', true);
      const notes = await pjs(`window.__notes`);
      check('the phone gets a notification when the run finishes', notes.some((x) => x.kind === 'done' && /k3-ok/.test(x.text)), JSON.stringify(notes).slice(0, 240));
    });

    await step('phone: messages show on both screens, approvals from the phone', async () => {
      const id = await pjs(`window.__k3.active()`);
      await click('.session-item');
      await waitFor(`window.__k3.active() === ${JSON.stringify(id)}`, 4000, 'the desktop to open the same session');
      await psend('#scenario:memory sent from the phone');
      await pidle(20000);
      await waitFor(`(() => { const v = window.__k3.views.get(window.__k3.active()); return v && v.items.some((i) => i.kind === 'user' && /sent from the phone/.test(i.text)) && !v.running; })()`, 6000, 'the message on the desktop');
      check('a message sent from the phone appears on the desktop too', true);
      // a fresh session on the phone (the mock model runs one script per session)
      await pclick('.topbar .icon-btn[title^="Show sidebar"]');
      await pclick('.sidebar .btn-new');
      await pwait(`!!document.querySelector('.welcome')`, 4000, 'a new session');
      await pclick('.pill-btn[title="Permissions"]');
      await pclick('.pop-item', 'Ask before changes');
      await pjs(`window.__notes = []; true`);
      const before = await js(`document.querySelectorAll('.session-item').length`);
      await psend('#scenario:approve Write a marker file');
      try {
        await pwait(`!!document.querySelector('.approval:not(.resolved)')`, 10000, 'the approval card');
      } catch (e) {
        await pshot('p05-fail');
        const dump = await pjs(`JSON.stringify({ text: document.querySelector('.chat').innerText.slice(-600), mode: (document.querySelector('.pill-btn[title="Permissions"]') || {}).textContent, v: (() => { const v = window.__k3.views.get(window.__k3.active()); return v && v.items.slice(-6).map((i) => [i.kind, i.name, i.status, String(i.text || '').slice(0, 80)]); })() })`);
        throw new Error(e.message + ' ' + dump);
      }
      // the desktop opens the session after the request went out: it still gets the card
      await waitFor(`document.querySelectorAll('.session-item').length > ${before}`, 5000, 'the new session on the desktop');
      await click('.session-item');
      await waitFor(`!!document.querySelector('.approval:not(.resolved)')`, 5000, 'the same approval on the desktop');
      check('a waiting approval shows on any screen that opens the session later', true);
      await shot('30-desktop-sees-phone-approval');
      await pshot('p05-phone-approval');
      const notes = await pjs(`window.__notes`);
      await pclick('.approval .btn.primary', 'Allow');
      await pidle(15000);
      await waitFor(`!document.querySelector('.approval:not(.resolved)')`, 5000, 'the desktop approval to close');
      const text = await pjs(`document.querySelector('.chat').innerText`);
      check('approving a step on the phone lets it run (and clears it on the desktop)', /DENIAL-MISSING/.test(text) && fs.existsSync(path.join(project, 'denied.txt')), text.slice(-120));
      check('the phone gets a notification when the agent waits for approval', notes.some((x) => x.kind === 'approval' && /Bash/.test(x.text)), JSON.stringify(notes).slice(0, 200));
      try {
        fs.unlinkSync(path.join(project, 'denied.txt'));
      } catch {
        /* gone */
      }
      await pclick('.pill-btn[title="Permissions"]');
      await pclick('.pop-item', 'Full auto');
    });

    await step('phone: workspace, settings, files and the browser', async () => {
      await pclick('.topbar .icon-btn[title^="Show workspace panel"]');
      await pwait(`(() => { const p = document.querySelector('.panel'); return !!p && p.getBoundingClientRect().width >= innerWidth - 1; })()`, 4000, 'the workspace panel');
      const panel = await pjs(`document.querySelector('.panel').innerText`);
      await pshot('p06-phone-panel');
      check('the workspace panel covers the chat on a phone', /Environment/.test(panel) && /demo-project/.test(panel), panel.slice(0, 160));
      await pclick('.panel-top .icon-btn');
      await pclick('.topbar .icon-btn[title^="Settings"]');
      await pwait(`!!document.querySelector('.modal')`, 4000, 'settings');
      const tabs = await pjs(`[...document.querySelectorAll('.modal-nav button')].map((b) => b.textContent.trim())`);
      const full = await pjs(`document.querySelector('.modal').getBoundingClientRect().width >= innerWidth - 1`);
      await pshot('p07-phone-settings');
      check('settings fill the phone screen, without the PC-only Phone tab', full && tabs.includes('Providers & keys') && !tabs.includes('Phone'), tabs.join(', '));
      await pclick('.modal-close');
      await pjs(`window.k3.invoke('shell:openPath', ${JSON.stringify(path.join(project, 'README.md'))})`);
      await pwait(`!!document.querySelector('.fv-pre')`, 5000, 'the file viewer');
      const ftext = await pjs(`document.querySelector('.fv-pre').textContent`);
      await pshot('p08-phone-file');
      check('opening a file from the phone shows it there', /# Demo project/.test(ftext), ftext.slice(0, 60));
      await pclick('.sheet .icon-btn[title="Close"]');
      const shotRes = await pjs(`window.k3.invoke('browser:open').then(() => new Promise((r) => setTimeout(r, 800))).then(() => window.k3.invoke('remote:browserShot'))`);
      check('the live browser reaches the phone as pictures', shotRes && shotRes.data && shotRes.data.length > 500 && shotRes.width > 300, shotRes ? `${shotRes.width}x${shotRes.height}, ${(shotRes.data || '').length} chars` : 'nothing');
      // with the desktop panel closed the page has no place on screen: it still has to reach the phone
      const hadPanel = await js(`!!document.querySelector('.panel')`);
      if (hadPanel) await click('.panel-top .icon-btn[title^="Hide panel"]');
      await sleep(400);
      const hidden = await pjs(`window.k3.invoke('remote:browserShot')`);
      const ink = hidden && hidden.data ? new Set(Buffer.from(hidden.data, 'base64').subarray(600, 4000)).size : 0;
      check('the live browser still reaches the phone when the desktop panel is closed', hidden && hidden.width > 300 && ink > 40, hidden ? `${hidden.width}x${hidden.height}, ${ink} distinct bytes` : 'nothing');
      fs.writeFileSync(path.join(out, 'p09-phone-browser-hidden.jpg'), Buffer.from((hidden && hidden.data) || '', 'base64'));
      if (hadPanel) await click('.topbar .icon-btn[title^="Show workspace panel"]');
      const tap = await pjs(`window.k3.invoke('remote:browserTap', 0.5, 0.5).then(() => 'ok', (e) => e.message)`);
      check('taps on the page are refused until you take control', /Take control/.test(tap), tap);
      await pjs(`window.k3.invoke('browser:close')`);
    });

    await step('phone: turn off', async () => {
      if (phone && !phone.isDestroyed()) phone.destroy();
      const info = await js(`window.k3.invoke('remote:setEnabled', false)`);
      check('turning phone access off stops the server', !info.running);
    });

    await step('rename and delete', async () => {
      await js(`window.__confirmCalled = false; window.confirm = () => { window.__confirmCalled = true; return true; }; true`);
      await js(`(() => { const it = [...document.querySelectorAll('.session-item')].find((e) => /Mock Session Title|make a file/.test(e.innerText)); it.querySelector('.s-act[title="Rename"]').click(); return true; })()`);
      await waitFor(`!!document.querySelector('.session-item .rename-input')`, 3000, 'the rename box');
      await js(`(() => { const i = document.querySelector('.session-item .rename-input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'Renamed by test'); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
      await waitFor(`[...document.querySelectorAll('.session-item .s-title')].some((e) => e.textContent === 'Renamed by test')`, 4000, 'the new name');
      check('sessions can be renamed', true);
      await js(`(() => { const it = [...document.querySelectorAll('.session-item')].find((e) => e.innerText.includes('Renamed by test')); it.querySelector('.s-del').click(); return true; })()`);
      await waitFor(`!!document.querySelector('.confirm')`, 3000, 'the delete confirmation');
      const txt = await js(`document.querySelector('.confirm').innerText`);
      await shot('23-delete-confirm');
      await click('.confirm .btn', 'Delete session');
      await waitFor(`![...document.querySelectorAll('.session-item .s-title')].some((e) => e.textContent === 'Renamed by test')`, 4000, 'the session to go');
      const sys = await js(`window.__confirmCalled`);
      check('delete asks in an in-app dialog that explains what happens', /Delete this session\?/.test(txt) && /can't be undone/.test(txt) && /not touched/.test(txt) && !sys, txt);
    });

    await step('reload saved session', async () => {
      const id = await js(`(() => { const s = [...document.querySelectorAll('.session-item')].find((e) => e.innerText.includes('Greeting Module Build')); return s ? true : false; })()`);
      if (!id) throw new Error('showcase session missing from the sidebar');
      await js(`(() => { for (const [k, v] of window.__k3.views) if (v.items.some((i) => i.kind === 'user' && /showcase/.test(i.text || ''))) window.__k3.views.delete(k); return true; })()`);
      await click('.session-item', 'Greeting Module Build');
      await waitFor(`!!document.querySelector('.work-toggle')`, 5000, 'the saved session to load');
      await expandWork();
      await waitFor(`document.querySelectorAll('.tool').length >= 4`, 3000, 'its tool calls');
      const count = await js(`document.querySelectorAll('.session-item').length`);
      check('saved session reloads from disk with its tool calls', true, `${count} sessions in sidebar`);
      await shot('19-reloaded-session');
    });

    await step('fork a session', async () => {
      const before = await js(`document.querySelectorAll('.session-item').length`);
      await js(`(() => { const it = [...document.querySelectorAll('.session-item')].find((e) => e.innerText.includes('Greeting Module Build')); it.querySelector('.s-act[title^="Fork"]').click(); return true; })()`);
      await waitFor(`[...document.querySelectorAll('.session-item .s-title')].some((e) => e.textContent === 'Greeting Module Build (fork)')`, 6000, 'the fork in the sidebar');
      await waitFor(`document.querySelector('.session-item.active') && document.querySelector('.session-item.active').innerText.includes('(fork)')`, 6000, 'the fork to open');
      await expandWork();
      await waitFor(`document.querySelectorAll('.tool').length >= 4`, 5000, 'the copied tool calls');
      const after = await js(`document.querySelectorAll('.session-item').length`);
      const orig = await js(`[...document.querySelectorAll('.session-item .s-title')].some((e) => e.textContent === 'Greeting Module Build')`);
      check('fork copies a session (with its tool calls) into a new one and keeps the original', after === before + 1 && orig, `${before} -> ${after}`);
      await shot('24-forked-session');
      await send('FORK-CONTINUES here');
      await waitFor(`(() => { const v = window.__k3.views.get(window.__k3.active()); return !!v && !v.running && v.items.some((i) => i.kind === 'user' && /FORK-CONTINUES/.test(i.text || '')) && v.items[v.items.length - 1].kind !== 'user'; })()`, 30000, 'the fork to answer');
      await new Promise((r) => setTimeout(r, 500));
      const forkId = await js(`window.__k3.active()`);
      const fork = store.loadSession(forkId);
      const origS = store.listSessions().find((x) => x.title === 'Greeting Module Build');
      const origMsgs = origS ? store.loadSession(origS.id).messages.length : -1;
      check('the fork goes on by itself; the original is unchanged', fork && fork.forkedFrom === (origS && origS.id) && fork.messages.length > origMsgs && JSON.stringify(fork.messages).includes('FORK-CONTINUES') && !JSON.stringify(store.loadSession(origS.id).messages).includes('FORK-CONTINUES'), `fork ${fork && fork.messages.length} vs original ${origMsgs}`);
    });

    await step('scheduled tasks', async () => {
      await js(`window.confirm = () => true; true`);
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'Scheduled tasks');
      await waitFor(`!!document.querySelector('.modal .btn.primary') && document.querySelector('.modal').innerText.includes('New scheduled task')`, 5000, 'the scheduled tasks page');
      await click('.modal .btn.primary', 'New scheduled task');
      await waitFor(`!!document.querySelector('.sched-form')`, 3000, 'the form');
      const setVal = (sel, val, tag = 'HTMLInputElement') => js(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(window.${tag}.prototype, 'value').set.call(i, ${JSON.stringify(val)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await setVal('.sched-form .field:nth-of-type(1) .input', 'Nightly check');
      await setVal('.sched-form .sched-prompt', '#scenario:cmds echo SCHED-RAN', 'HTMLTextAreaElement');
      await setVal('.sched-form .field:nth-of-type(3) .input', project);
      await js(`(() => { const s = document.querySelector('.sched-form .select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '0 9 * * 1-5'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      await waitFor(`/Weekdays at 09:00\\. Next:/.test(document.querySelector('.sched-form').innerText)`, 4000, 'the schedule in words');
      await shot('25-schedule-form');
      await click('.sched-form .btn.primary', 'Add schedule');
      await waitFor(`!!document.querySelector('.sched-card')`, 4000, 'the new schedule');
      const card = await js(`document.querySelector('.sched-card').innerText`);
      check('a scheduled task is added with its schedule in words and its next run', /Nightly check/.test(card) && /Weekdays at 09:00/.test(card) && /next/.test(card) && /asks first/.test(card), card);
      await shot('26-schedules');
      await click('.sched-card .btn', 'Run now');
      await waitFor(`!document.querySelector('.modal-nav')`, 5000, 'Settings to close');
      await waitFor(`document.querySelector('.session-item.active') && document.querySelector('.session-item.active').innerText.includes('Nightly check')`, 8000, 'the scheduled session');
      await waitFor(`/SCHED-RAN/.test((window.__k3.views.get(window.__k3.active()) || {}).lastText || '')`, 30000, 'the scheduled task to finish');
      const st = await state();
      check('"Run now" starts the task as a new session in its project', /SCHED-RAN/.test(st.lastText || ''), (st.lastText || '').slice(0, 200));
      // The schedule itself: make it due, as if 09:00 had just passed, and let the scheduler check.
      const sched = store.getSettings().schedules[0];
      const sessionsBefore = store.listSessions().filter((x) => /Nightly check/.test(x.title)).length;
      store.setSettings({ schedules: [{ ...sched, cron: '* * * * *', lastChecked: Date.now() - 3 * 60000 }] });
      checkSchedules();
      await new Promise((r) => setTimeout(r, 600));
      await waitFor(`[...document.querySelectorAll('.session-item .s-title')].filter((e) => e.textContent.includes('Nightly check')).length >= 2`, 8000, 'the scheduled run in the sidebar');
      const after = store.getSettings().schedules[0];
      const sessionsAfter = store.listSessions().filter((x) => /Nightly check/.test(x.title)).length;
      check('when its time comes the scheduler starts the task once', sessionsAfter === sessionsBefore + 1 && after.lastRun && !after.lastError && after.lastSessionId, JSON.stringify({ sessionsBefore, sessionsAfter, lastError: after.lastError }));
      checkSchedules();
      check('it does not start again in the same minute', store.listSessions().filter((x) => /Nightly check/.test(x.title)).length === sessionsAfter);
      await new Promise((r) => setTimeout(r, 2500));
      // Pause and delete from Settings.
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'Scheduled tasks');
      await waitFor(`!!document.querySelector('.sched-card')`, 4000, 'the schedule list');
      await js(`document.querySelector('.sched-card .toggle').click(); true`);
      await waitFor(`document.querySelector('.sched-card').classList.contains('off')`, 4000, 'the schedule to pause');
      check('a schedule can be paused', store.getSettings().schedules[0].enabled === false);
      await js(`document.querySelector('.sched-card .icon-btn[title="Delete schedule"]').click(); true`);
      await waitFor(`!document.querySelector('.sched-card')`, 4000, 'the schedule to go');
      check('a schedule can be deleted; its sessions stay', (store.getSettings().schedules || []).length === 0 && store.listSessions().some((x) => /Nightly check/.test(x.title)));
      await click('.modal-close');
    });

    await step('OpenTelemetry export and the model check', async () => {
      const http = require('http');
      const got = [];
      const col = http.createServer((req, res) => {
        let b = '';
        req.on('data', (d) => (b += d));
        req.on('end', () => {
          got.push({ url: req.url, auth: req.headers.authorization, body: b });
          res.end('{}');
        });
      });
      await new Promise((r) => col.listen(0, '127.0.0.1', r));
      try {
        await click('.topbar .icon-btn[title^="Settings"]');
        await click('.modal-nav button', 'General');
        await waitFor(`!!document.querySelector('.otel-card')`, 5000, 'the telemetry card');
        await js(`document.querySelector('.otel-card').scrollIntoView(); document.querySelector('.otel-card .toggle').click(); true`);
        await waitFor(`!!document.querySelector('.otel-fields')`, 3000, 'the collector fields');
        const setVal = (sel, val) => js(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(val)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
        await setVal('.otel-fields .field:nth-of-type(1) .input', `http://127.0.0.1:${col.address().port}`);
        await setVal('.otel-fields .field:nth-of-type(2) .input', 'Authorization=Bearer%20selftest');
        await click('.otel-card .btn', 'Send a test event');
        await waitFor(`/The collector accepted it/.test(document.querySelector('.otel-card').innerText)`, 8000, 'the test result');
        check('Settings → General: the OpenTelemetry test event reaches the collector with its headers', got.some((g) => g.url === '/v1/logs' && g.auth === 'Bearer selftest' && g.body.includes('k3.test')), JSON.stringify(got.map((g) => g.url)));
        await js(`[...document.querySelectorAll('.otel-card .tiny')].find((e) => /accepted/.test(e.innerText)).scrollIntoView({ block: 'center' }); true`);
        await shot('27-telemetry');
        await click('.modal-close');
        // A session's events and metrics go out too (interval 1s for the test).
        store.setSettings({ telemetry: { ...store.getSettings().telemetry, interval: 1 } });
        got.length = 0;
        await newSession();
        await send('#scenario:cmds echo OTEL');
        await waitIdle(30000);
        await waitFor(`true`, 100);
        const t0 = Date.now();
        while (Date.now() - t0 < 6000 && !(got.some((g) => g.url === '/v1/metrics') && got.some((g) => g.url === '/v1/logs' && g.body.includes('k3.tool_result')))) await new Promise((r) => setTimeout(r, 200));
        const all = got.map((g) => g.body).join('\n');
        check('a session\'s tool calls, tokens and prompts are exported (prompt text left out)', /k3\.tool_result/.test(all) && /k3\.token\.usage/.test(all) && /k3\.user_prompt/.test(all) && !/echo OTEL/.test(all), all.slice(0, 300));
        store.setSettings({ telemetry: { ...store.getSettings().telemetry, enabled: false } });
      } finally {
        col.close();
      }
      // The provider check also tests tool calling.
      await click('.topbar .icon-btn[title^="Settings"]');
      await click('.modal-nav button', 'Providers');
      await waitFor(`[...document.querySelectorAll('.modal .btn')].some((b) => b.innerText.trim() === 'Test')`, 5000, 'the Test button');
      await js(`(() => { const b = [...document.querySelectorAll('.modal .btn')].find((x) => x.innerText.trim() === 'Test'); const i = b.parentElement.querySelector('input.input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'mock-coder'); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await js(`[...document.querySelectorAll('.modal .btn')].find((x) => x.innerText.trim() === 'Test').click(); true`);
      await waitFor(`/calls tools|did not call tools|tool calling failed/.test(document.querySelector('.modal').innerText)`, 10000, 'the model check');
      const txt = await js(`[...document.querySelectorAll('.modal .tiny')].map((e) => e.innerText).find((t) => /Connected in/.test(t)) || ''`);
      await js(`[...document.querySelectorAll('.modal .tiny')].find((e) => /Connected in/.test(e.innerText)).scrollIntoView({ block: 'center' }); true`);
      check('Providers → Test checks the connection and whether the model calls tools', /Connected in \d+ms/.test(txt) && /calls tools/.test(txt) && /Context window/.test(txt), txt);
      const caps = ((store.getSettings().providers.custom || {}).capabilities || {})['mock-coder'];
      check('the result is remembered for the model', caps && caps.tools === 'yes', JSON.stringify(caps));
      await shot('28-model-check');
      await click('.modal-close');
    });

    const control = (body) => fetch(`${mock}/__control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    // Fills a React input, text area or select.
    const fill = (sel, val) =>
      js(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); const p = i.tagName === 'SELECT' ? HTMLSelectElement : i.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(p.prototype, 'value').set.call(i, ${JSON.stringify(val)}); i.dispatchEvent(new Event(i.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true; })()`);
    const text = (sel) => js(`(document.querySelector(${JSON.stringify(sel)}) || {}).innerText || ''`);

    await step('model filter', async () => {
      const chip = () => text('.topbar .fchip');
      check('the top bar shows the model filter with its status and time', /Healthy|Warning/.test(await chip()) && /\d\d:\d\d/.test(await chip()), await chip());
      await click('.topbar .fchip');
      await click('.fpop .btn', 'Filter settings');
      await waitFor(`!!document.querySelector('#fs-canary')`, 5000, 'the filter settings');
      await fill('#fs-canary', 'always');
      await fill('#fs-url', mock.replace('127.0.0.1', 'localhost') + '/v1');
      await fill('#fs-key', 'sk-selftest-fallback-1111');
      await fill('#fs-model', 'backup-coder');
      await click('.modal .btn.primary', 'Save fallback');
      await waitFor(`/Saved. Leave empty/.test(document.querySelector('#fs-key').placeholder)`, 5000, 'the fallback to be saved');
      const saved = fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8') + fs.readFileSync(path.join(app.getPath('userData'), 'secrets.json'), 'utf8');
      check('the fallback key is stored encrypted and kept out of the settings', !saved.includes('sk-selftest-fallback') && !!store.getKey('_fallback') && !('_fallback' in store.keyStatus()));
      await shot('29-filter-settings');
      await click('.modal-close');
      await control({ canary: 'fail' });
      await newSession();
      await send('hello filter');
      await waitIdle();
      await waitFor(`/Warning/.test(document.querySelector('.topbar .fchip').innerText)`, 10000, 'the first failed canary');
      await click('.topbar .fchip');
      await click('.fpop .btn', 'Check now');
      await waitFor(`/Fallback/.test(document.querySelector('.topbar .fchip').innerText)`, 10000, 'the fallback');
      await shot('30-filter-fallback');
      await click('.topbar .fchip');
      await send('hello again');
      await waitIdle();
      await click('.topbar .fchip');
      const pop = await text('.fpop');
      check('two failed canaries send messages to the fallback', /From the fallback \(localhost/.test(pop) && /failed twice in a row/.test(pop), pop.slice(0, 400));
      await control({ canary: 'pass' });
      await click('.fpop .btn', 'Check now');
      await waitFor(`/Healthy/.test(document.querySelector('.topbar .fchip').innerText)`, 10000, 'the recovery');
      check('a passing canary switches back', true);
      const file = fs.readFileSync(path.join(app.getPath('userData'), 'model-filter.json'), 'utf8');
      check('no key is written to the filter log', !file.includes('sk-selftest') && /-> fallback/.test(file));
      await click('.topbar .fchip');
      await js(`window.k3.invoke('guard:save', { canary: 'off' })`);
    });

    await step('shared workspace', async () => {
      await click('.btn-team');
      await waitFor(`!!document.querySelector('.tm-door')`, 5000, 'the sign-in form');
      await fill('#door-a', process.env.K3_TEAM_INVITE);
      await waitFor(`!!document.querySelector('#door-i') && /-/.test(document.querySelector('#door-i').value) && !/invite/.test(document.querySelector('#door-a').value)`, 3000, 'the invite link to fill the form');
      await shot('31-workspace-join');
      await fill('#door-n', 'Alex');
      await fill('#door-p', 'selftest password two');
      await click('.tm-door .btn.primary');
      await waitFor(`!!document.querySelector('.tm-box')`, 10000, 'the workspace');
      await waitFor(`document.querySelectorAll('.tm-present .on').length === 1`, 8000, 'the live connection');
      const token = JSON.parse(store.getKey('_team')).token;
      const onDisk = fs.readFileSync(path.join(app.getPath('userData'), 'secrets.json'), 'utf8') + fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8');
      check('joining with an invite link signs the app in, with the sign-in stored encrypted', token.length > 20 && !onDisk.includes(token));
      // Sam's session arrives, opens, and continues here with the shared key.
      await waitFor(`[...document.querySelectorAll('.session-item')].some((e) => /Sam's session/.test(e.textContent) && !!e.querySelector('.s-by'))`, 10000, "Sam's session");
      await waitFor(`window.k3.invoke('providers:list').then((l) => l[0].id === 'workspace')`, 5000, 'the shared key in the model menu');
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`);
      await click('.session-item', "Sam's session");
      await waitFor(`/Written on another computer/.test(document.body.innerText)`, 4000, "Sam's conversation");
      await shot('31b-workspace-shared-session');
      const needs = await js(`window.k3.invoke('agent:send', { sessionId: 'sam-1', text: 'and now?', provider: 'workspace', model: 'mock-coder' }).then(() => 'sent', (e) => e.message)`);
      check('a session from someone else asks for its folder first', /Choose the folder for "sams-app"/.test(needs), needs);
      await js(`window.k3.invoke('team:folder', 'sam-1', ${JSON.stringify(project)}).then(() => window.k3.invoke('agent:send', { sessionId: 'sam-1', text: 'and now?', provider: 'workspace', model: 'mock-coder' }))`);
      await waitIdle();
      await waitFor(`/I am a mock model/.test(document.body.innerText)`, 10000, 'the answer');
      const cont = store.loadSession('sam-1');
      check('it then continues with the shared key', cont.provider === 'workspace' && cont.messages.at(-1).role === 'assistant' && /mock model/.test(JSON.stringify(cont.messages.at(-1))), JSON.stringify(cont.messages.at(-1)).slice(0, 300));
      await click('.btn-team');
      await waitFor(`!!document.querySelector('.tm-box')`, 10000, 'the workspace again');
      // Run Sam's workflow on Sam's behalf with the shared key.
      const opt = (label) => js(`[...document.querySelectorAll('.tm-box option')].find((o) => o.textContent.includes(${JSON.stringify(label)})).value`);
      await fill('.tm-box label:nth-of-type(1) select', await opt('Plan and review'));
      await fill('.tm-box label:nth-of-type(2) select', await opt('Sam'));
      await fill('.tm-box textarea', 'a login page');
      await sleep(100);
      await shot('32-workspace-delegate');
      check('it says who the run is requested by and executed as', /requested by you, executed as Sam/.test(await text('.tm-box-note')), await text('.tm-box-note'));
      await click('.tm-box .btn.primary');
      await waitFor(`!!document.querySelector('.tm-run.done')`, 30000, 'the delegated run');
      check('starting a run shows no error message', !(await text('.toast.error')), await text('.toast.error'));
      const card = await text('.tm-run.done');
      check('a delegated run shows both people, its steps, files and filter status', /Requested by[\s\S]*You[\s\S]*Executed as[\s\S]*Sam/.test(card) && /Plan[\s\S]*Review/.test(card) && /docs\/plan\.md created/.test(card) && /Filter: (healthy|warning)/.test(card), card.slice(0, 400));
      await shot('33-workspace-activity');
      await click('.tm-run.done .tm-run-main');
      await waitFor(`!!document.querySelector('.tm-detail .diff')`, 8000, 'the run details');
      await shot('34-workspace-run');
      await click('.tm-tabs button', 'History');
      await waitFor(`/run\\.done/.test(document.querySelector('.tm-table').innerText)`, 5000, 'the history');
      await shot('35-workspace-history');
      // Sessions from this app are shared only once their owner says so.
      await click('.tm-tabs button', 'Keys');
      await waitFor(`/Show what I run in Kuro Code/.test(document.querySelector('.tm-col').innerText)`, 5000, 'the sharing switch');
      check('sharing this app\'s sessions is off to begin with', !store.getSettings().team.shareRuns);
      await shot('36-workspace-people');
      await js(`document.querySelector('[aria-label="Show what I run in Kuro Code in the workspace"]').click(); true`);
      await waitFor(`!!document.querySelector('[aria-label="Show what I run in Kuro Code in the workspace"].on')`, 3000, 'the switch');
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`);
      await waitFor(`!document.querySelector('.tm-modal')`, 3000, 'the workspace to close');
      await newSession();
      await send('#scenario:files SHARED-FROM-APP');
      await waitIdle(40000);
      await click('.btn-team');
      await waitFor(`[...document.querySelectorAll('.tm-run.done')].some((e) => /SHARED-FROM-APP/.test(e.innerText) || /their own Kuro Code/.test(e.innerText))`, 10000, 'the shared session');
      check('a session run in the app then shows in the workspace', true);
      await shot('37-workspace-shared-session');
      await js(`window.k3.invoke('team:share', false)`);
      const blocked = await js(`window.k3.invoke('team:call', 'GET', 'https://example.com/')`);
      check('the window can only reach the workspace\'s own API', blocked.ok === false && blocked.status === 400, JSON.stringify(blocked));
      await click('.tm-me .icon-btn');
      await waitFor(`!!document.querySelector('.tm-door')`, 5000, 'signing out');
      check('signing out deletes the saved sign-in', !store.getKey('_team'));
      await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`);
    });

    check('no renderer console errors', consoleErrors.length === 0, consoleErrors.join(' | '));
  } catch (e) {
    check('self-test harness', false, e.stack || e.message);
  }

  const failed = results.filter((r) => !r.ok).length;
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ passed: results.length - failed, failed, results, consoleErrors }, null, 2));
  log(`${results.length - failed}/${results.length} checks passed`);
  setTimeout(() => app.exit(failed ? 1 : 0), 300);
}

module.exports = { run };
