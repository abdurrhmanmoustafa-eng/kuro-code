'use strict';
// Language Server Protocol client: code intelligence for the agent (definitions, references,
// symbols, hover, call hierarchy, rename plans) and problems reported right after an edit.
//
// Servers come from, in order: settings.lspServers, plugins' .lsp.json files (the Claude Code
// plugin format), and well-known servers that are installed (on PATH, or in the project's
// node_modules/.bin when the project is trusted, because that runs the project's own code).
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { pathToFileURL, fileURLToPath } = require('url');

const BUILTIN = {
  typescript: {
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensionToLanguage: { '.ts': 'typescript', '.tsx': 'typescriptreact', '.mts': 'typescript', '.cts': 'typescript', '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript' },
  },
  python: { command: 'pyright-langserver', args: ['--stdio'], extensionToLanguage: { '.py': 'python', '.pyi': 'python' } },
  go: { command: 'gopls', args: ['serve'], extensionToLanguage: { '.go': 'go' } },
  rust: { command: 'rust-analyzer', args: [], extensionToLanguage: { '.rs': 'rust' } },
  clangd: { command: 'clangd', args: [], extensionToLanguage: { '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp' } },
};

const SYMBOL_KINDS = ['', 'file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field', 'constructor', 'enum', 'interface', 'function', 'variable', 'constant', 'string', 'number', 'boolean', 'array', 'object', 'key', 'null', 'enum member', 'struct', 'event', 'operator', 'type parameter'];
const SEVERITY = ['', 'error', 'warning', 'info', 'hint'];

const whichCache = new Map();
function which(cmd) {
  if (whichCache.has(cmd)) return whichCache.get(cmd);
  let found = null;
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 });
    found = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || null;
  } catch {
    /* not installed */
  }
  whichCache.set(cmd, found);
  return found;
}

function localBin(root, cmd) {
  const dir = path.join(root, 'node_modules', '.bin');
  for (const name of process.platform === 'win32' ? [`${cmd}.cmd`, `${cmd}.exe`, cmd] : [cmd]) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

const toUri = (file) => pathToFileURL(file).href;
function fromUri(uri) {
  try {
    return path.normalize(fileURLToPath(uri));
  } catch {
    return uri;
  }
}

// --------------------------------------------------------------- client
class LspClient {
  constructor(spec, root) {
    this.spec = spec;
    this.name = spec.name;
    this.root = root;
    this.seq = 1;
    this.pending = new Map();
    this.docs = new Map(); // uri -> version
    this.diags = new Map(); // uri -> { at, items }
    this.waiters = new Set();
    this.buf = Buffer.alloc(0);
    this.state = 'idle';
    this.stderr = '';
    this.capabilities = {};
  }

  start() {
    if (this.ready) return this.ready;
    const { command, args = [], env } = this.spec;
    const opts = { cwd: this.root, env: { ...process.env, ...(env || {}) }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
    // npm puts .cmd shims on Windows, which only run through the shell.
    const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    const q = (s) => (/[\s"]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s);
    this.proc = viaShell ? spawn(q(command), args.map(q), { ...opts, shell: true }) : spawn(command, args, opts);
    this.state = 'starting';
    this.proc.stdout.on('data', (d) => this.onData(d));
    this.proc.stderr.on('data', (d) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    this.proc.on('error', (e) => this.onExit(e.message));
    this.proc.on('exit', (code) => this.onExit(`exited with code ${code}`));
    this.proc.stdin.on('error', () => {});
    this.ready = this.request('initialize', {
      processId: process.pid,
      clientInfo: { name: 'Kuro Code' },
      rootUri: toUri(this.root),
      rootPath: this.root,
      workspaceFolders: [{ uri: toUri(this.root), name: path.basename(this.root) }],
      initializationOptions: this.spec.initializationOptions,
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        textDocument: {
          synchronization: { didSave: true, dynamicRegistration: false },
          publishDiagnostics: { relatedInformation: false, versionSupport: true },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: { linkSupport: true },
          implementation: { linkSupport: true },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          rename: { prepareSupport: true },
          callHierarchy: {},
        },
        workspace: { workspaceFolders: true, symbol: {}, configuration: true },
        window: { workDoneProgress: false },
      },
    }, this.spec.startTimeout || 30000).then((r) => {
      this.capabilities = (r && r.capabilities) || {};
      this.notify('initialized', {});
      if (this.spec.settings) this.notify('workspace/didChangeConfiguration', { settings: this.spec.settings });
      this.state = 'running';
      return this;
    }, (e) => {
      this.stop();
      throw new Error(`The ${this.name} language server did not start: ${e.message}${this.stderr ? `\n${this.stderr.trim().slice(-600)}` : ''}`);
    });
    return this.ready;
  }

  onExit(why) {
    if (this.state === 'stopped' || this.state === 'dead') return;
    this.state = 'dead';
    this.exitReason = why;
    for (const p of this.pending.values()) p.reject(new Error(`language server ${why}`));
    this.pending.clear();
  }

  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const sep = this.buf.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const m = /Content-Length:\s*(\d+)/i.exec(this.buf.slice(0, sep).toString('ascii'));
      if (!m) {
        this.buf = this.buf.slice(sep + 4);
        continue;
      }
      const len = Number(m[1]);
      if (this.buf.length < sep + 4 + len) return;
      const body = this.buf.slice(sep + 4, sep + 4 + len).toString('utf8');
      this.buf = this.buf.slice(sep + 4 + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      this.onMessage(msg);
    }
  }

  onMessage(msg) {
    if (msg.id != null && (msg.result !== undefined || msg.error) && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || 'request failed'));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics' && msg.params) {
      const uri = normUri(msg.params.uri);
      this.diags.set(uri, { at: Date.now(), items: msg.params.diagnostics || [] });
      for (const w of [...this.waiters]) if (w.uri === uri) w.done();
      return;
    }
    if (msg.id != null && msg.method) {
      // Requests from the server: answer the ones that matter, decline the rest.
      let result = null;
      if (msg.method === 'workspace/configuration') result = ((msg.params && msg.params.items) || []).map((it) => configSection(this.spec.settings, it.section));
      else if (msg.method === 'workspace/workspaceFolders') result = [{ uri: toUri(this.root), name: path.basename(this.root) }];
      else if (!/^(client\/(un)?registerCapability|window\/(workDoneProgress\/create|showMessageRequest|showDocument)|workspace\/(semanticTokens|codeLens|inlayHint|diagnostic)\/refresh)$/.test(msg.method)) {
        return this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      }
      this.write({ jsonrpc: '2.0', id: msg.id, result });
    }
  }

  write(obj) {
    if (!this.proc || this.state === 'dead' || this.state === 'stopped') return;
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    try {
      this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
      this.proc.stdin.write(body);
    } catch {
      /* the exit handler reports it */
    }
  }

  request(method, params, timeout = 20000) {
    if (this.state === 'dead') return Promise.reject(new Error(`language server ${this.exitReason || 'stopped'}`));
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeout / 1000)}s`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, params });
  }

  languageFor(file) {
    return (this.spec.extensionToLanguage || {})[path.extname(file).toLowerCase()] || 'plaintext';
  }

  // Send the file's current text to the server (open it, or report a change).
  sync(file) {
    const uri = normUri(toUri(file));
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return uri;
    }
    const v = this.docs.get(uri);
    if (v == null) {
      this.docs.set(uri, 1);
      this.notify('textDocument/didOpen', { textDocument: { uri: toUri(file), languageId: this.languageFor(file), version: 1, text } });
    } else {
      this.docs.set(uri, v + 1);
      this.notify('textDocument/didChange', { textDocument: { uri: toUri(file), version: v + 1 }, contentChanges: [{ text }] });
      this.notify('textDocument/didSave', { textDocument: { uri: toUri(file) }, text });
    }
    return uri;
  }

  // Wait for diagnostics published after `since`; a short pause lets a follow-up batch land.
  waitDiagnostics(uri, since, timeout) {
    const have = () => {
      const d = this.diags.get(uri);
      return d && d.at >= since ? d : null;
    };
    if (have()) return Promise.resolve(have().items);
    return new Promise((resolve) => {
      const w = {
        uri,
        done: () => {
          clearTimeout(w.timer);
          this.waiters.delete(w);
          setTimeout(() => resolve((have() || { items: [] }).items), 200);
        },
      };
      w.timer = setTimeout(() => {
        this.waiters.delete(w);
        resolve(have() ? have().items : null);
      }, timeout);
      this.waiters.add(w);
    });
  }

  stop() {
    if (!this.proc || this.state === 'stopped') return;
    const proc = this.proc;
    const was = this.state;
    this.state = 'stopped';
    if (was === 'running') {
      this.request('shutdown', null, 2000).catch(() => {}).finally(() => {
        this.write({ jsonrpc: '2.0', method: 'exit' });
      });
    }
    setTimeout(() => {
      if (proc.exitCode === null) {
        try {
          if (process.platform === 'win32') spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
          else proc.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }, 2500);
  }
}

function configSection(settings, section) {
  if (!settings || !section) return settings || null;
  let cur = settings;
  for (const k of String(section).split('.')) {
    if (cur && typeof cur === 'object' && k in cur) cur = cur[k];
    else return null;
  }
  return cur;
}

function normUri(uri) {
  // Servers spell Windows drive letters differently (file:///C:/ vs file:///c%3A/).
  return String(uri).replace(/^file:\/\/\/([a-zA-Z])(:|%3A)/i, (m, d) => `file:///${d.toLowerCase()}:`);
}

// --------------------------------------------------------------- manager
class LspManager {
  // opts: { getSettings() -> settings, extensions, isTrusted(dir) -> bool }
  constructor(opts = {}) {
    this.opts = opts;
    this.clients = new Map(); // root|name -> LspClient
    this.restarts = new Map();
  }

  settings() {
    return (this.opts.getSettings && this.opts.getSettings()) || {};
  }

  enabled() {
    return this.settings().lsp !== false;
  }

  // Every configured or detected server for this project: [{ name, source, command, args, extensionToLanguage, installed }]
  servers(root) {
    const s = this.settings();
    const out = [];
    const seen = new Set();
    const add = (name, cfg, source) => {
      if (seen.has(name) || !cfg || cfg.disabled) {
        seen.add(name);
        return;
      }
      seen.add(name);
      out.push({ name, source, ...cfg, args: cfg.args || [], extensionToLanguage: cfg.extensionToLanguage || {}, installed: !!cfg.command });
    };
    for (const [name, cfg] of Object.entries(s.lspServers || {})) add(name, cfg, 'settings');
    const ext = this.opts.extensions;
    if (ext && ext.enabledPlugins) {
      for (const p of ext.enabledPlugins()) {
        const f = path.join(p.dir, '.lsp.json');
        if (!fs.existsSync(f)) continue;
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          for (const [name, cfg] of Object.entries(j.lspServers || j)) {
            const fix = (v) => (typeof v === 'string' ? v.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, p.dir) : v);
            add(name, { ...cfg, command: fix(cfg.command), args: (cfg.args || []).map(fix) }, `plugin ${p.name}`);
          }
        } catch {
          /* bad plugin file */
        }
      }
    }
    const trusted = root && this.opts.isTrusted ? this.opts.isTrusted(root) : false;
    for (const [name, cfg] of Object.entries(BUILTIN)) {
      if (seen.has(name)) continue;
      const local = trusted && root ? localBin(root, cfg.command) : null;
      const found = local || which(cfg.command);
      seen.add(name);
      out.push({ name, source: local ? 'project' : 'built-in', ...cfg, command: found || cfg.command, installed: !!found });
    }
    return out;
  }

  serverSpecFor(file, root) {
    if (!this.enabled()) return null;
    const ext = path.extname(file).toLowerCase();
    if (!ext) return null;
    return this.servers(root).find((s) => s.installed && s.extensionToLanguage[ext]) || null;
  }

  // Languages with a working server, for the tool's description.
  languages(root) {
    if (!this.enabled()) return [];
    return this.servers(root).filter((s) => s.installed).map((s) => ({ name: s.name, extensions: Object.keys(s.extensionToLanguage) }));
  }

  running(root, name) {
    const c = this.clients.get(`${root}|${name}`);
    return c && c.state === 'running' ? c : null;
  }

  async clientFor(file, root) {
    const spec = this.serverSpecFor(file, root);
    if (!spec) return null;
    const key = `${root}|${spec.name}`;
    let c = this.clients.get(key);
    if (c && (c.state === 'dead' || c.state === 'stopped')) {
      const n = (this.restarts.get(key) || 0) + 1;
      this.restarts.set(key, n);
      if (n > 3) throw new Error(`The ${spec.name} language server keeps stopping (${c.exitReason || 'stopped'}). Check Settings → General → Code intelligence.`);
      c = null;
    }
    if (!c) {
      c = new LspClient(spec, root);
      this.clients.set(key, c);
    }
    await c.start();
    return c;
  }

  // Problems in `file` after it changed: [{line, character, severity, message, source}] or null without a server.
  async diagnosticsFor(file, root, { wait = 3000, startWait = 10000 } = {}) {
    let c;
    try {
      const spec = this.serverSpecFor(file, root);
      if (!spec) return null;
      const fresh = !this.running(root, spec.name);
      c = await withTimeout(this.clientFor(file, root), fresh ? startWait : wait);
      if (!c) return null;
      const since = Date.now();
      const uri = c.sync(file);
      const items = await c.waitDiagnostics(uri, since, fresh ? startWait : wait);
      return items == null ? null : items.map((d) => ({
        line: d.range.start.line + 1,
        character: d.range.start.character + 1,
        severity: SEVERITY[d.severity || 1] || 'error',
        message: String(d.message || '').trim(),
        source: d.source || c.name,
        code: d.code,
      }));
    } catch {
      return null;
    }
  }

  status() {
    return [...this.clients.entries()].map(([key, c]) => ({ key, name: c.name, root: c.root, state: c.state, openFiles: c.docs.size, error: c.exitReason || null }));
  }

  stopAll() {
    for (const c of this.clients.values()) c.stop();
    this.clients.clear();
  }
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), ms))]);
}

// Plain-text summary of diagnostics for the agent; errors first.
function formatDiagnostics(items, max = 25) {
  const order = { error: 0, warning: 1, info: 2, hint: 3 };
  const list = items.filter((d) => d.severity === 'error' || d.severity === 'warning').sort((a, b) => order[a.severity] - order[b.severity] || a.line - b.line);
  const lines = list.slice(0, max).map((d) => `  ${d.line}:${d.character} ${d.severity}: ${d.message}${d.code != null ? ` [${d.source} ${d.code}]` : d.source ? ` [${d.source}]` : ''}`);
  if (list.length > max) lines.push(`  … ${list.length - max} more`);
  return { count: list.length, errors: list.filter((d) => d.severity === 'error').length, text: lines.join('\n') };
}

module.exports = { LspManager, LspClient, BUILTIN, SYMBOL_KINDS, formatDiagnostics, toUri, fromUri, normUri };
