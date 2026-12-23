'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { truncateMiddle } = require('./util');

let cachedShell = null;

// Pick the shell the Bash tool runs in. On Windows prefer Git Bash (models
// write better bash than PowerShell), falling back to PowerShell.
function detectShell(pref = 'auto') {
  if (cachedShell && cachedShell.pref === pref) return cachedShell;
  let shell;
  if (process.platform !== 'win32') {
    shell = { kind: 'bash', path: fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh', label: 'bash' };
  } else if (pref === 'powershell') {
    shell = { kind: 'powershell', path: 'powershell.exe', label: 'Windows PowerShell' };
  } else if (pref === 'cmd') {
    shell = { kind: 'cmd', path: process.env.ComSpec || 'cmd.exe', label: 'cmd.exe' };
  } else {
    const candidates = [
      process.env.K3_GIT_BASH,
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Programs\\Git\\bin\\bash.exe'),
    ].filter(Boolean);
    try {
      const git = execFileSync('where', ['git'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim();
      if (git) candidates.push(path.join(path.dirname(path.dirname(git)), 'bin', 'bash.exe'));
    } catch {
      /* git not on PATH */
    }
    const bash = pref !== 'powershell' && candidates.find((c) => fs.existsSync(c));
    shell = bash ? { kind: 'bash', path: bash, label: 'Git Bash' } : { kind: 'powershell', path: 'powershell.exe', label: 'Windows PowerShell' };
  }
  cachedShell = { ...shell, pref };
  return cachedShell;
}

// Secrets in Kuro Code's own environment (provider API keys, tokens, passwords) are kept out of the
// commands the agent runs, so a command cannot print or send them. settings.shellEnvPassthrough
// lists names to let through anyway (for example NPM_TOKEN for a publish script).
const SECRET_ENV = /(^|_)(API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?|AUTH)($|_)|^(AWS_SESSION_TOKEN|AZURE_CLIENT_SECRET|GOOGLE_APPLICATION_CREDENTIALS|DATABASE_URL)$/i;
// The SSH agent socket lets git use keys without exposing them, so pushes over SSH keep working.
const KEEP_ENV = /^(GIT_ASKPASS|SSH_ASKPASS|SSH_AUTH_SOCK|TOKENIZERS_PARALLELISM|PYTHONDONTWRITEBYTECODE)$/i;

function isSecretEnv(name) {
  return SECRET_ENV.test(name) && !KEEP_ENV.test(name);
}

function childEnv(extra, passthrough) {
  const env = { ...process.env, K3: '1', GIT_TERMINAL_PROMPT: '0', PAGER: 'cat', GIT_PAGER: 'cat' };
  const allow = new Set((passthrough || []).map((s) => String(s).toUpperCase()));
  for (const k of Object.keys(env)) {
    if (k.startsWith('ELECTRON_')) delete env[k];
    else if (isSecretEnv(k) && !allow.has(k.toUpperCase())) delete env[k];
  }
  return Object.assign(env, extra || {});
}

function spawnShell(command, cwd, pref, extraEnv, passthrough) {
  const sh = detectShell(pref);
  let args;
  if (sh.kind === 'bash') args = ['-c', command];
  else if (sh.kind === 'cmd') args = ['/d', '/s', '/c', command];
  else args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`];
  return spawn(sh.path, args, { cwd, env: childEnv(extraEnv, passthrough), windowsHide: true, detached: process.platform !== 'win32' });
}

// The shell's working folder carries over between Bash calls: the command is followed by a line
// that prints the folder it ended in, which is read back and taken out of the output.
const CWD_MARK = '__K3_CWD__';
function withCwdReport(command, kind) {
  if (kind === 'bash') return `${command}\n__k3_ec=$?\nprintf '\\n${CWD_MARK}%s\\n' "$(pwd -W 2>/dev/null || pwd)"\nexit $__k3_ec`;
  if (kind === 'powershell') return `${command}\n$__k3ok = $?; $__k3lec = $LASTEXITCODE\nWrite-Output ("${CWD_MARK}" + (Get-Location).ProviderPath)\nif ($__k3ok) { exit 0 } elseif ($__k3lec) { exit $__k3lec } else { exit 1 }`;
  return command;
}
function takeCwdReport(out) {
  const i = out.lastIndexOf(CWD_MARK);
  if (i < 0) return { out, dir: null };
  const end = out.indexOf('\n', i);
  const dir = out.slice(i + CWD_MARK.length, end < 0 ? undefined : end).trim();
  let before = out.slice(0, i);
  if (before.endsWith('\r\n')) before = before.slice(0, -2);
  else if (before.endsWith('\n')) before = before.slice(0, -1);
  return { out: before + (end < 0 ? '' : out.slice(end + 1)), dir: dir ? path.normalize(dir) : null };
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

// Background shells live for the whole app session.
const background = new Map();
let bgSeq = 1;

function shellLabel(pref) {
  return detectShell(pref).label;
}

const Bash = {
  name: 'Bash',
  kind: 'command',
  get description() {
    return (
      `Run a shell command in the working directory and return its combined stdout/stderr and exit code. The shell is ${shellLabel()}. ` +
      'The shell\'s working folder carries over between calls (after cd, later commands run there); it starts in the project folder. Default timeout 2 minutes, max 10. ' +
      'Set run_in_background for long-running processes such as dev servers or watchers, then read their output with BashOutput and stop them with KillShell. ' +
      'Prefer the Read/Glob/Grep/Edit tools over cat/find/grep/sed for files.'
    );
  },
  input_schema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command to run' },
      description: { type: 'string', description: 'Five-to-ten word description of what the command does' },
      timeout: { type: 'integer', description: 'Timeout in milliseconds (max 600000)' },
      run_in_background: { type: 'boolean', description: 'Start the command in the background and return immediately' },
    },
    required: ['command'],
  },
  summarize: (i) => i.command,
  async run(input, ctx) {
    const pref = (ctx.settings && ctx.settings.shell) || 'auto';
    const pass = ctx.settings && ctx.settings.shellEnvPassthrough;
    // Where the last command left the shell, if that folder still exists.
    let dir = (ctx.getShellCwd && ctx.getShellCwd()) || ctx.cwd;
    if (dir !== ctx.cwd && !fs.existsSync(dir)) dir = ctx.cwd;
    if (input.run_in_background) {
      const child = spawnShell(input.command, dir, pref, null, pass);
      const id = `shell_${bgSeq++}`;
      const rec = { id, command: input.command, cwd: dir, child, output: '', read: 0, exitCode: null, started: Date.now() };
      const onData = (d) => {
        rec.output += d.toString('utf8');
        if (rec.output.length > 2_000_000) rec.output = rec.output.slice(-1_000_000);
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('close', (code) => (rec.exitCode = code));
      child.on('error', (e) => {
        rec.output += `\n[spawn error] ${e.message}`;
        rec.exitCode = -1;
      });
      background.set(id, rec);
      return { content: `Started in background with id ${id}. Use BashOutput with shell_id "${id}" to read output, KillShell to stop it.` };
    }
    const timeout = Math.min(Math.max(input.timeout || 120000, 1000), 600000);
    return await new Promise((resolve) => {
      const kind = detectShell(pref).kind;
      const child = spawnShell(ctx.setShellCwd ? withCwdReport(input.command, kind) : input.command, dir, pref, null, pass);
      let out = '';
      let timedOut = false;
      const onData = (d) => {
        out += d.toString('utf8');
        if (out.length > 5_000_000) out = out.slice(-2_000_000);
        if (ctx.onProgress) ctx.onProgress(d.toString('utf8'));
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeout);
      const onAbort = () => killTree(child);
      if (ctx.signal) ctx.signal.addEventListener('abort', onAbort, { once: true });
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ isError: true, content: `Failed to start shell: ${e.message}` });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
        const rep = takeCwdReport(out.replace(/\r\n/g, '\n'));
        let moved = '';
        if (rep.dir && ctx.setShellCwd && fs.existsSync(rep.dir) && path.resolve(rep.dir).toLowerCase() !== path.resolve(dir).toLowerCase()) {
          ctx.setShellCwd(rep.dir);
          moved = `\n[the shell is now in ${rep.dir}]`;
        }
        let text = truncateMiddle(rep.out.trimEnd(), 30000);
        if (timedOut) text += `\n[command timed out after ${timeout / 1000}s and was killed]`;
        if (ctx.signal && ctx.signal.aborted) text += '\n[interrupted by user]';
        const footer = code === 0 ? '' : `\n[exit code ${code}]`;
        resolve({ isError: code !== 0 && !text, content: (text || '(no output)') + footer + moved, exitCode: code });
      });
    });
  },
};

const BashOutput = {
  name: 'BashOutput',
  readOnly: true,
  concurrent: true,
  description: 'Read new output from a background shell started with Bash run_in_background, and whether it is still running.',
  input_schema: { type: 'object', properties: { shell_id: { type: 'string' } }, required: ['shell_id'] },
  summarize: (i) => i.shell_id,
  async run(input) {
    const rec = background.get(input.shell_id);
    if (!rec) return { isError: true, content: `No background shell ${input.shell_id}. Active: ${[...background.keys()].join(', ') || 'none'}` };
    const fresh = rec.output.slice(rec.read);
    rec.read = rec.output.length;
    const status = rec.exitCode === null ? 'running' : `exited with code ${rec.exitCode}`;
    return { content: `[${status}]\n${truncateMiddle(fresh, 30000) || '(no new output)'}` };
  },
};

const KillShell = {
  name: 'KillShell',
  readOnly: true,
  description: 'Stop a background shell started with Bash run_in_background.',
  input_schema: { type: 'object', properties: { shell_id: { type: 'string' } }, required: ['shell_id'] },
  summarize: (i) => i.shell_id,
  async run(input) {
    const rec = background.get(input.shell_id);
    if (!rec) return { isError: true, content: `No background shell ${input.shell_id}` };
    killTree(rec.child);
    background.delete(input.shell_id);
    return { content: `Stopped ${input.shell_id}` };
  },
};

function killAllBackground() {
  for (const rec of background.values()) killTree(rec.child);
  background.clear();
}

function listBackground() {
  return [...background.values()].map((r) => ({ id: r.id, command: r.command, cwd: r.cwd || '', started: r.started, running: r.exitCode === null, exitCode: r.exitCode, tail: r.output.slice(-1500) }));
}

function killBackground(id) {
  const rec = background.get(id);
  if (!rec) return false;
  killTree(rec.child);
  background.delete(id);
  return true;
}

module.exports = { withCwdReport, takeCwdReport, Bash, BashOutput, KillShell, detectShell, killAllBackground, listBackground, killBackground, spawnShell, killTree, childEnv, isSecretEnv };
