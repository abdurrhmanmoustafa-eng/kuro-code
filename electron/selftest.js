'use strict';
// UI self-test: drives the real window against a mock model server, checks the
// results and saves screenshots. Started by scripts/selftest-ui.js.
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run({ win, store, app }) {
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
      await waitFor(`!!document.querySelector('.todo-panel')`, 8000, 'the plan panel');
      await shot('06-ultracode-running');
      await waitIdle(40000);
      const s = await state();
      const complete = await js(`(document.querySelector('.complete-card') || {}).innerText || ''`);
      check('Ultracode kept going until TaskComplete with all todos done', /ULTRA-REPORT/.test(complete) && s.todos.every((t) => t.status === 'completed'), complete.slice(0, 200));
      check('Ultracode was nudged when it stopped early', s.items.some((i) => i.kind === 'notice'), JSON.stringify(s.items.filter((i) => i.kind === 'notice')));
      await shot('07-ultracode-done');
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

    await step('reload saved session', async () => {
      const id = await js(`(() => { const s = [...document.querySelectorAll('.session-item')].find((e) => e.innerText.includes('showcase')); return s ? true : false; })()`);
      if (!id) throw new Error('showcase session missing from the sidebar');
      await js(`(() => { for (const [k, v] of window.__k3.views) if (v.items.some((i) => i.kind === 'user' && /showcase/.test(i.text || ''))) window.__k3.views.delete(k); return true; })()`);
      await click('.session-item', 'showcase');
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
