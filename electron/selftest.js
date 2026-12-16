'use strict';
// UI self-test: drives the real window against a mock model server, checks the
// results and saves screenshots. Started by scripts/selftest-ui.js.
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run({ win, store, app, browser }) {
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
    await js(`(() => { document.querySelectorAll('.work:not(.open) > .work-toggle').forEach((b) => b.click()); return true; })()`);
    await sleep(150);
  };
  const newSession = async () => {
    await click('.btn-new');
    await waitFor(`!!document.querySelector('.welcome')`, 5000, 'a fresh session');
  };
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
      check('file was written and edited on disk', file.includes('Welcome to K3 Labs'), file);
      check('command output reached the model', /Hello, world! Welcome to K3 Labs/.test(s.lastText), s.lastText);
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
      await waitFor(`document.body.innerText.includes('K3 Labs quick guide')`, 4000, 'the /help text');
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
        await click('.voice-toggle');
        await waitFor(`document.querySelector('.voice-dock') && /Listening/.test(document.querySelector('.voice-dock').innerText)`, 8000, 'voice mode to listen');
        await shot('17-voice-listening');
        await waitFor(`(() => { const v = window.__k3.views.get(window.__k3.active()); return !!v && v.items.some((i) => i.kind === 'user' && /transcribed hello/.test(i.text)); })()`, 25000, 'the spoken message to be sent');
        await waitIdle(20000);
        const s = await state();
        check('voice mode: mic → transcription → agent reply', s.items.some((i) => i.kind === 'user' && /transcribed hello/.test(i.text)) && /mock model/.test(s.lastText), s.lastText);
        await shot('18-voice-reply');
        await click('.voice-toggle');
      });
    }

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
