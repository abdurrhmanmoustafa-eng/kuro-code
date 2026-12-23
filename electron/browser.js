'use strict';
// The agent's browser: one real Chromium page that lives inside the Kuro Code window. It is drawn in
// the right-hand panel (or expanded over the chat), so you can watch every step the agent takes,
// and because it is a real page you can click and type in it yourself. "Take control" pauses the
// agent's browser actions until you hand it back, which is how you sign in to something for it.
const { WebContentsView } = require('electron');

const PAGE_WIDTH = 1280; // the page lays out as a normal desktop site, scaled down to fit the panel
const HIDDEN = { x: 0, y: 0, width: PAGE_WIDTH, height: 800 };

// Runs inside the page: tags visible interactive elements with numbers the agent can refer to.
const SNAPSHOT_JS = `(() => {
  const sel = 'a[href],button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
  document.querySelectorAll('[data-k3-ref]').forEach((e) => e.removeAttribute('data-k3-ref'));
  const out = [];
  let n = 0;
  const vh = innerHeight, vw = innerWidth;
  for (const el of document.querySelectorAll(sel)) {
    if (n >= 250) break;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || +st.opacity === 0) continue;
    if (el.disabled) continue;
    const ref = ++n;
    el.setAttribute('data-k3-ref', ref);
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type') || el.getAttribute('role') || '';
    let label = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    if (!label && tag === 'a') label = (el.getAttribute('href') || '').slice(0, 80);
    const extra = [];
    if ((tag === 'input' || tag === 'textarea') && type !== 'checkbox' && type !== 'radio') {
      if (el.getAttribute('placeholder')) extra.push('placeholder="' + el.getAttribute('placeholder').slice(0, 40) + '"');
      if (el.value) extra.push(type === 'password' ? 'value=(hidden)' : 'value="' + String(el.value).slice(0, 40) + '"');
    }
    if (el.checked) extra.push('checked');
    const inView = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    out.push('[' + ref + '] ' + tag + (type ? ' ' + type : '') + (label ? ' "' + label + '"' : '') + (extra.length ? ' ' + extra.join(' ') : '') + (inView ? '' : ' (off screen)'));
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim();
  return { url: location.href, title: document.title, text: text.slice(0, 12000), textLength: text.length, elements: out, scroll: { y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: vh } };
})()`;

const KEYS = { enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace', delete: 'Delete', space: 'Space', up: 'Up', down: 'Down', left: 'Left', right: 'Right', arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown' };

class BrowserController {
  constructor({ getWin, emit }) {
    this.getWin = getWin;
    this.emit = emit; // (channel, payload)
    this.view = null;
    this.layoutRect = null;
    this.control = 'agent';
    this.help = null; // message shown when the agent asks you to take over
    this.action = null;
    this.waiters = [];
    this.everOpened = false;
  }

  get wc() {
    return this.view && !this.view.webContents.isDestroyed() ? this.view.webContents : null;
  }

  ensure() {
    const win = this.getWin();
    if (!win) throw new Error('The app window is closed.');
    if (this.wc) return this.wc;
    this.view = new WebContentsView({
      webPreferences: { partition: 'persist:k3-browser', contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    this.view.setBackgroundColor('#ffffff');
    win.contentView.addChildView(this.view);
    const wc = this.view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) setImmediate(() => wc.loadURL(url).catch(() => {}));
      return { action: 'deny' };
    });
    const push = () => this.pushState();
    for (const ev of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(ev, push);
    wc.on('render-process-gone', () => {
      this.view = null;
      this.pushState();
    });
    this.everOpened = true;
    this.applyLayout();
    return wc;
  }

  // The renderer reports where the browser should be drawn (CSS pixels), or null when it is hidden.
  setLayout(rect) {
    this.layoutRect = rect && rect.width > 20 && rect.height > 20 ? rect : null;
    this.applyLayout();
  }

  // While the phone is watching and the desktop is not showing the page, keep it painting just
  // outside the window so pictures of it stay current.
  setRemoteViewing(on) {
    if (this.remoteViewing === on) return;
    this.remoteViewing = on;
    this.applyLayout();
  }

  applyLayout() {
    const win = this.getWin();
    if (!this.view || !win) return;
    const r = this.layoutRect;
    if (!r && this.remoteViewing) {
      this.view.setBounds({ x: -PAGE_WIDTH - 200, y: 0, width: PAGE_WIDTH, height: 900 });
      this.view.setVisible(true);
      this.wc && this.wc.setZoomFactor(1);
      return;
    }
    if (!r) {
      this.view.setVisible(false);
      this.view.setBounds(HIDDEN);
      this.wc && this.wc.setZoomFactor(1);
      return;
    }
    const z = win.webContents.getZoomFactor() || 1;
    const bounds = { x: Math.round(r.x * z), y: Math.round(r.y * z), width: Math.round(r.width * z), height: Math.round(r.height * z) };
    this.view.setBounds(bounds);
    this.view.setVisible(true);
    // Narrow panels show the page like a small tablet rather than a postage stamp.
    this.wc && this.wc.setZoomFactor(Math.max(0.4, Math.min(1, bounds.width / PAGE_WIDTH)));
  }

  state() {
    const wc = this.wc;
    return {
      open: !!wc,
      url: wc ? wc.getURL() : '',
      title: wc ? wc.getTitle() : '',
      loading: wc ? wc.isLoading() : false,
      canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
      canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
      control: this.control,
      help: this.help,
      action: this.action,
      waiting: this.waiters.length > 0,
    };
  }

  pushState() {
    this.emit('browser:state', this.state());
  }

  setAction(text) {
    this.action = text;
    this.pushState();
  }

  // ------------------------------------------------------------- you
  takeControl() {
    this.control = 'user';
    this.pushState();
  }

  handBack(note) {
    this.control = 'agent';
    this.help = null;
    const w = this.waiters.splice(0);
    for (const fn of w) fn(note || '');
    this.pushState();
  }

  async userNavigate(url) {
    const wc = this.ensure();
    let u = String(url || '').trim();
    if (!u) return;
    if (!/^[a-z]+:\/\//i.test(u)) u = /\s/.test(u) || !/\./.test(u) ? `https://duckduckgo.com/?q=${encodeURIComponent(u)}` : `https://${u}`;
    if (!/^https?:\/\//i.test(u)) throw new Error('Only http and https pages can be opened.');
    await wc.loadURL(u).catch(() => {});
  }

  userNav(what) {
    const wc = this.wc;
    if (!wc) return;
    if (what === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (what === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (what === 'reload') wc.reload();
    else if (what === 'stop') wc.stop();
  }

  close() {
    const win = this.getWin();
    if (this.view && win) {
      try {
        win.contentView.removeChildView(this.view);
      } catch {
        /* already detached */
      }
      if (this.wc) this.wc.close();
    }
    this.view = null;
    this.handBack();
    this.action = null;
    this.pushState();
  }

  // ------------------------------------------------------------- the agent
  // While you are in control, the agent's browser steps wait here until you hand it back.
  waitForAgentTurn(signal) {
    if (this.control === 'agent') return Promise.resolve(null);
    this.pushState();
    return new Promise((resolve, reject) => {
      const done = (note) => resolve(note);
      this.waiters.push(done);
      this.pushState();
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            this.waiters = this.waiters.filter((f) => f !== done);
            this.pushState();
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
          },
          { once: true },
        );
      }
    });
  }

  async settle(wc, ms = 8000) {
    const t0 = Date.now();
    await sleep(150);
    while (wc.isLoading() && Date.now() - t0 < ms) await sleep(100);
    await sleep(250);
  }

  async snapshot() {
    const wc = this.ensure();
    return wc.executeJavaScript(SNAPSHOT_JS, true);
  }

  async refCenter(ref) {
    const wc = this.ensure();
    const r = await wc.executeJavaScript(
      `(() => { const el = document.querySelector('[data-k3-ref="${Number(ref)}"]'); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.tagName).replace(/\\s+/g, ' ').trim().slice(0, 60) }; })()`,
      true,
    );
    if (!r) throw new Error(`No element [${ref}] on the page. Take a new snapshot; numbers change when the page changes.`);
    return r;
  }

  async clickAt(x, y) {
    const wc = this.ensure();
    const z = wc.getZoomFactor() || 1;
    const px = Math.round(x * z);
    const py = Math.round(y * z);
    wc.sendInputEvent({ type: 'mouseMove', x: px, y: py });
    wc.sendInputEvent({ type: 'mouseDown', x: px, y: py, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: px, y: py, button: 'left', clickCount: 1 });
  }

  pressKey(key) {
    const wc = this.ensure();
    const parts = String(key).split('+');
    const base = parts.pop();
    const keyCode = KEYS[base.toLowerCase()] || base;
    const modifiers = parts.map((m) => m.toLowerCase()).map((m) => (m === 'ctrl' ? 'control' : m === 'cmd' ? 'meta' : m));
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    if (keyCode.length === 1 && !modifiers.some((m) => m === 'control' || m === 'meta' || m === 'alt')) wc.sendInputEvent({ type: 'char', keyCode, modifiers });
    if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  }

  async screenshot() {
    const wc = this.ensure();
    const img = await wc.capturePage();
    if (img.isEmpty()) return null;
    const { width } = img.getSize();
    const scaled = width > 1280 ? img.resize({ width: 1280, quality: 'good' }) : img;
    return scaled.toJPEG(70).toString('base64');
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { BrowserController };
