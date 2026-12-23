'use strict';
// The Browser tool drives the real browser shown in the Kuro Code side panel (electron/browser.js).
const { truncateMiddle } = require('./util');

const ACTIONS = ['navigate', 'snapshot', 'click', 'type', 'press', 'scroll', 'back', 'forward', 'reload', 'screenshot', 'wait', 'ask_user'];
const BUSY_MS = 2 * 60 * 1000;
const QUIET = new Set(['snapshot', 'screenshot', 'wait']);

function describe(i) {
  switch (i.action) {
    case 'navigate':
      return `Opening ${i.url}`;
    case 'click':
      return i.ref != null ? `Clicking [${i.ref}]` : `Clicking at ${i.x}, ${i.y}`;
    case 'type':
      return `Typing${i.ref != null ? ` into [${i.ref}]` : ''}`;
    case 'press':
      return `Pressing ${i.key}`;
    case 'scroll':
      return `Scrolling ${i.direction || 'down'}`;
    case 'ask_user':
      return 'Waiting for you';
    default:
      return i.action ? i.action.charAt(0).toUpperCase() + i.action.slice(1) : 'Browsing';
  }
}

function render(snap, { full } = {}) {
  const lines = [`URL: ${snap.url}`, `Title: ${snap.title}`, `Scroll: ${snap.scroll.y} of ${snap.scroll.height}px (viewport ${snap.scroll.viewport}px)`, '', 'Interactive elements (use the number as ref):', snap.elements.join('\n') || '(none found)', '', 'Page text:', truncateMiddle(snap.text, full ? 12000 : 5000)];
  return lines.join('\n');
}

const Browser = {
  name: 'Browser',
  kind: 'browser',
  description:
    'Control a real web browser that the user can watch live in the Kuro Code side panel. Use it for pages that need JavaScript, clicking, forms, logging in, or checking a web app you are building (for example http://localhost:5173). For plain reading, WebFetch is faster. ' +
    'Actions: navigate {url}; snapshot (page text plus numbered interactive elements); click {ref} or {x, y}; type {ref, text, submit?, clear?}; press {key} such as Enter, Tab, Escape, ctrl+a; scroll {direction up|down, amount px}; back; forward; reload; screenshot (an image of what is on screen); wait {ms}; ' +
    'ask_user {message}: hand the browser to the user and wait, for anything they must do themselves such as signing in, entering a password, a 2FA code or solving a CAPTCHA. Never type passwords or payment details yourself; ask_user instead. ' +
    'Element numbers come from the latest snapshot and change when the page changes, so snapshot again after navigating. Most actions return a fresh snapshot. The user can take control of the browser at any time; your next action then waits until they hand it back.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ACTIONS },
      url: { type: 'string', description: 'For navigate' },
      ref: { type: 'integer', description: 'Element number from the latest snapshot' },
      x: { type: 'number', description: 'Click position in page pixels (when there is no ref)' },
      y: { type: 'number' },
      text: { type: 'string', description: 'For type' },
      submit: { type: 'boolean', description: 'Press Enter after typing' },
      clear: { type: 'boolean', description: 'Replace the field\'s current text (default true)' },
      key: { type: 'string', description: 'For press' },
      direction: { type: 'string', enum: ['up', 'down'] },
      amount: { type: 'integer', description: 'Pixels to scroll (default 600)' },
      ms: { type: 'integer', description: 'For wait (max 15000)' },
      message: { type: 'string', description: 'For ask_user: what the user should do, shown in the browser panel' },
    },
    required: ['action'],
  },
  approvalFree: (i) => QUIET.has(i.action) || i.action === 'ask_user',
  summarize: (i) => (i.action === 'navigate' ? i.url : i.action === 'type' ? `type "${String(i.text || '').slice(0, 40)}"` : i.action === 'ask_user' ? i.message : describe(i)),
  async run(input, ctx) {
    const b = ctx.services.browser;
    if (!b) return { isError: true, content: 'The browser is not available here.' };
    const a = input.action;
    // There is one browser: helpers working at the same time must not steer it away from each other.
    const me = ctx.agent;
    if (me && me.session) {
      const o = me.session.browserUser;
      const family = (x, y) => x === y || x.startsWith(`${y}>`) || y.startsWith(`${x}>`);
      if (o && o.agent.running && Date.now() - o.at < BUSY_MS && !family(o.agent.id, me.id)) {
        return { isError: true, content: `Another subagent ("${o.agent.label}") is using the browser, and there is only one. Do other work first and try again later, or finish without it and say so in your report.` };
      }
      me.session.browserUser = { agent: me, at: Date.now() };
    }
    // You may be driving: wait until the browser is handed back.
    let note = '';
    if (a !== 'ask_user' && b.control === 'user') {
      b.setAction('Waiting for you to hand the browser back');
      const n = await b.waitForAgentTurn(ctx.signal);
      note = `The user took control of the browser and has now handed it back${n ? ` with this note: ${n}` : ''}. The page may have changed.\n\n`;
    }
    b.setAction(describe(input));
    try {
      const wc = b.ensure();
      let snapAfter = true;
      switch (a) {
        case 'navigate': {
          let u = String(input.url || '').trim();
          if (!u) return { isError: true, content: 'navigate needs a url' };
          if (!/^[a-z]+:\/\//i.test(u)) u = `https://${u}`;
          if (!/^https?:\/\//i.test(u)) return { isError: true, content: 'Only http and https URLs can be opened.' };
          await wc.loadURL(u).catch((e) => {
            if (!/ERR_ABORTED/.test(e.message)) throw e;
          });
          await b.settle(wc);
          break;
        }
        case 'snapshot':
          break;
        case 'click': {
          if (input.ref != null) {
            const c = await b.refCenter(input.ref);
            b.setAction(`Clicking "${c.label}"`);
            await b.clickAt(c.x, c.y);
          } else if (input.x != null && input.y != null) await b.clickAt(input.x, input.y);
          else return { isError: true, content: 'click needs a ref or x and y' };
          await b.settle(wc);
          break;
        }
        case 'type': {
          if (input.ref != null) {
            const c = await b.refCenter(input.ref);
            await b.clickAt(c.x, c.y);
            await sleep(80);
          }
          if (input.clear !== false) await wc.executeJavaScript('(() => { const el = document.activeElement; if (el && el.select) el.select(); else document.execCommand("selectAll"); })()', true);
          await wc.insertText(String(input.text || ''));
          if (input.submit) {
            b.pressKey('Enter');
            await b.settle(wc);
          } else await sleep(200);
          break;
        }
        case 'press':
          if (!input.key) return { isError: true, content: 'press needs a key' };
          b.pressKey(input.key);
          await b.settle(wc, 4000);
          break;
        case 'scroll': {
          const amt = Math.max(50, Math.min(5000, input.amount || 600)) * (input.direction === 'up' ? -1 : 1);
          await wc.executeJavaScript(`window.scrollBy({ top: ${amt}, behavior: 'instant' })`, true);
          await sleep(250);
          break;
        }
        case 'back':
        case 'forward':
          if (a === 'back' ? wc.navigationHistory.canGoBack() : wc.navigationHistory.canGoForward()) {
            if (a === 'back') wc.navigationHistory.goBack();
            else wc.navigationHistory.goForward();
            await b.settle(wc);
          }
          break;
        case 'reload':
          wc.reload();
          await b.settle(wc);
          break;
        case 'wait':
          await sleep(Math.max(100, Math.min(15000, input.ms || 1000)));
          break;
        case 'screenshot': {
          snapAfter = false;
          const data = await b.screenshot();
          const st = b.state();
          if (!data) return { content: `${note}No image available: the browser panel is hidden, so the page is not being drawn. Use snapshot to read the page, or ask the user to open the side panel.\nURL: ${st.url}` };
          return { content: [{ type: 'text', text: `${note}Screenshot of ${st.url} (${st.title})` }, { type: 'image', mediaType: 'image/jpeg', data }] };
        }
        case 'ask_user': {
          const msg = String(input.message || 'Please take over the browser, then hand it back.').slice(0, 400);
          b.help = msg;
          b.takeControl();
          b.setAction('Waiting for you');
          const n = await b.waitForAgentTurn(ctx.signal);
          note = `The user finished and handed the browser back${n ? ` with this note: ${n}` : ''}.\n\n`;
          break;
        }
        default:
          return { isError: true, content: `Unknown browser action "${a}"` };
      }
      if (!snapAfter) return { content: note || 'Done.' };
      const snap = await b.snapshot();
      return { content: note + render(snap, { full: a === 'snapshot' }) };
    } finally {
      b.setAction(null);
    }
  },
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { Browser };
