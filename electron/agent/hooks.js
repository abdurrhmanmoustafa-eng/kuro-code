'use strict';
// Lifecycle hooks: shell commands that run at points in the agent's work, in the same format as
// Claude Code, so existing hook setups carry over.
//
//   { "hooks": { "PreToolUse": [ { "matcher": "Bash|Edit", "hooks": [ { "type": "command", "command": "./check.sh", "timeout": 30 } ] } ] } }
//
// Events: PreToolUse, PostToolUse, UserPromptSubmit, SessionStart, SessionEnd, Stop, SubagentStop,
// PreCompact, Notification, PermissionRequest.
// The command gets the event as JSON on stdin. Exit 0: success (stdout may be JSON with a decision,
// or for UserPromptSubmit and SessionStart, plain text added as context). Exit 2: block; stderr is
// the reason, given to the model. Any other exit code: a warning shown to the user.
//
// Sources: Kuro Code settings ("hooks"), ~/.k3labs/settings.json, ~/.claude/settings.json, enabled
// plugins (hooks/hooks.json), and the project's .k3labs/ and .claude/ settings files. Project hooks
// run only once the user trusts the project, since they run commands on this computer.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnShell, killTree } = require('./tools/shell');
const { settingsFiles, isTrusted } = require('./permissions');

const EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'Stop', 'SubagentStop', 'PreCompact', 'Notification', 'PermissionRequest'];
// Events whose matcher is checked against something (tool name, start source, compact trigger).
const MATCHED = new Set(['PreToolUse', 'PostToolUse', 'PermissionRequest', 'SessionStart', 'PreCompact', 'SessionEnd']);
const DEFAULT_TIMEOUT = 60;
const MAX_OUTPUT = 64 * 1024;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function matcherOk(matcher, value) {
  if (matcher == null || matcher === '' || matcher === '*') return true;
  if (value == null) return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(value);
  } catch {
    return matcher === value;
  }
}

// Flatten one "hooks" object into entries.
function collect(hooksObj, source, extra = {}) {
  const out = [];
  if (!hooksObj || typeof hooksObj !== 'object') return out;
  for (const event of Object.keys(hooksObj)) {
    if (!EVENTS.includes(event)) continue;
    const groups = Array.isArray(hooksObj[event]) ? hooksObj[event] : [];
    for (const g of groups) {
      for (const h of Array.isArray(g && g.hooks) ? g.hooks : []) {
        if (!h || (h.type && h.type !== 'command') || !h.command) continue;
        out.push({ event, matcher: g.matcher || '', command: String(h.command), timeout: Math.max(1, Math.min(Number(h.timeout) || DEFAULT_TIMEOUT, 600)), source, ...extra });
      }
    }
  }
  return out;
}

// Every hook that applies to this project, with where it came from. Untrusted project hooks are
// listed (so the UI can show them) but marked inactive.
function loadHooks({ settings = {}, cwd, home = os.homedir(), k3Home, extensions = null }) {
  const list = [];
  list.push(...collect(settings.hooks, 'Kuro Code settings'));
  const trusted = isTrusted(settings, cwd);
  for (const f of settingsFiles({ cwd, home, k3Home: k3Home || (extensions && extensions.home), claudeCompat: settings.claudeCompat !== false })) {
    const j = readJson(f.file);
    if (!j || !j.hooks) continue;
    list.push(...collect(j.hooks, f.file, f.scope === 'project' && !trusted ? { inactive: 'project not trusted' } : {}));
  }
  if (extensions && typeof extensions.pluginHookFiles === 'function') {
    for (const p of extensions.pluginHookFiles(cwd)) {
      const j = readJson(p.file);
      const hooksObj = j && (j.hooks || j);
      list.push(...collect(hooksObj, `plugin ${p.name}`, { pluginRoot: p.root }));
    }
  }
  return list;
}

class HookRunner {
  /**
   * @param {object} o
   * @param {object} o.settings   Kuro Code settings
   * @param {string} o.cwd        project folder
   * @param {string} [o.home]   the user's home folder
   * @param {string} [o.k3Home] Kuro Code's folder (~/.k3labs)
   * @param {object} [o.extensions]  for plugin hooks
   * @param {string} [o.sessionId]
   * @param {string} [o.transcriptPath]
   * @param {(entry: object) => void} [o.log]  every hook run, for the Hooks panel
   */
  constructor(o) {
    this.o = o;
    this.hooks = loadHooks(o);
  }

  active(event, matchValue) {
    const seen = new Set();
    return this.hooks.filter((h) => {
      if (h.inactive || h.event !== event) return false;
      if (MATCHED.has(event) && !matcherOk(h.matcher, matchValue)) return false;
      const key = `${h.command}\u0000${h.pluginRoot || ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  has(event) {
    return this.hooks.some((h) => !h.inactive && h.event === event);
  }

  execOne(h, payload, signal) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const env = { CLAUDE_PROJECT_DIR: this.o.cwd || '', K3_PROJECT_DIR: this.o.cwd || '', K3_HOOK_EVENT: h.event };
      if (h.pluginRoot) env.CLAUDE_PLUGIN_ROOT = h.pluginRoot;
      const command = h.pluginRoot ? h.command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, h.pluginRoot.replace(/\\/g, '/')) : h.command;
      let child;
      try {
        child = spawnShell(command, this.o.cwd || os.homedir(), this.o.settings && this.o.settings.shell, env);
      } catch (e) {
        resolve({ hook: h, code: -1, stdout: '', stderr: e.message, ms: 0 });
        return;
      }
      let stdout = '';
      let stderr = '';
      let finished = false;
      const finish = (code, timedOut) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve({ hook: h, code, stdout, stderr: timedOut ? `${stderr}\nTimed out after ${h.timeout}s.`.trim() : stderr, ms: Date.now() - t0, timedOut: !!timedOut });
      };
      const timer = setTimeout(() => {
        killTree(child);
        finish(-1, true);
      }, h.timeout * 1000);
      const onAbort = () => {
        killTree(child);
        finish(-1, false);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d) => {
        if (stdout.length < MAX_OUTPUT) stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d) => {
        if (stderr.length < MAX_OUTPUT) stderr += d.toString('utf8');
      });
      child.on('error', (e) => {
        stderr += e.message;
        finish(-1);
      });
      child.on('close', (code) => finish(code == null ? -1 : code));
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(payload));
    });
  }

  /**
   * Run the hooks for one event. Returns what they decided, merged:
   *   blocked/reason        exit 2 or {"decision":"block"} (for PreToolUse: {"permissionDecision":"deny"} too)
   *   permissionDecision    'allow' | 'ask' | 'deny' (PreToolUse, PermissionRequest), deny > ask > allow
   *   updatedInput          replacement tool input (PreToolUse, PermissionRequest)
   *   context               text to add for the model (UserPromptSubmit, SessionStart, PostToolUse)
   *   messages              warnings and systemMessage lines for the user
   *   stop/stopReason       {"continue": false}
   */
  async run(event, data = {}, { matchValue, signal } = {}) {
    const hooks = this.active(event, matchValue);
    const res = { ran: 0, blocked: false, reason: '', permissionDecision: null, permissionReason: '', updatedInput: null, context: [], messages: [], stop: false, stopReason: '' };
    if (!hooks.length) return res;
    const payload = { session_id: this.o.sessionId || '', transcript_path: this.o.transcriptPath || '', cwd: this.o.cwd || '', hook_event_name: event, ...data };
    const outs = await Promise.all(hooks.map((h) => this.execOne(h, payload, signal)));
    const rank = { allow: 1, ask: 2, deny: 3 };
    for (const o of outs) {
      res.ran++;
      const label = o.hook.command.length > 60 ? `${o.hook.command.slice(0, 57)}...` : o.hook.command;
      let json = null;
      const text = o.stdout.trim();
      if (o.code === 0 && text.startsWith('{')) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (o.code === 2) {
        res.blocked = true;
        res.reason = [res.reason, o.stderr.trim() || `Blocked by the ${event} hook "${label}".`].filter(Boolean).join('\n');
      } else if (o.code !== 0) {
        res.messages.push(`${event} hook "${label}" ${o.timedOut ? 'timed out' : `failed (exit ${o.code})`}${o.stderr.trim() ? `: ${o.stderr.trim().slice(0, 300)}` : ''}`);
      } else if (json) {
        const hso = json.hookSpecificOutput || {};
        if (json.continue === false) {
          res.stop = true;
          res.stopReason = json.stopReason || res.stopReason || `Stopped by the ${event} hook.`;
        }
        if (json.systemMessage) res.messages.push(String(json.systemMessage));
        if (json.decision === 'block') {
          res.blocked = true;
          res.reason = [res.reason, json.reason || `Blocked by the ${event} hook "${label}".`].filter(Boolean).join('\n');
        }
        let pd = hso.permissionDecision || (json.decision === 'approve' ? 'allow' : null);
        if (hso.decision && hso.decision.behavior) pd = hso.decision.behavior; // PermissionRequest
        if (pd && rank[pd] && (!res.permissionDecision || rank[pd] > rank[res.permissionDecision])) {
          res.permissionDecision = pd;
          res.permissionReason = hso.permissionDecisionReason || (hso.decision && hso.decision.message) || json.reason || '';
        }
        const upd = hso.updatedInput || (hso.decision && hso.decision.updatedInput);
        if (upd && typeof upd === 'object') res.updatedInput = upd;
        if (hso.additionalContext) res.context.push(String(hso.additionalContext));
      } else if (text && (event === 'UserPromptSubmit' || event === 'SessionStart')) {
        res.context.push(text);
      }
      if (this.o.log) {
        try {
          this.o.log({ time: Date.now(), event, command: o.hook.command, source: o.hook.source, code: o.code, ms: o.ms, timedOut: !!o.timedOut, stdout: o.stdout.slice(0, 2000), stderr: o.stderr.slice(0, 2000) });
        } catch {
          /* logging never breaks a run */
        }
      }
    }
    if (event === 'PreToolUse' && res.permissionDecision === 'deny') {
      res.blocked = true;
      res.reason = res.reason || res.permissionReason || 'Blocked by a PreToolUse hook.';
    }
    return res;
  }
}

module.exports = { HookRunner, loadHooks, EVENTS, matcherOk };
