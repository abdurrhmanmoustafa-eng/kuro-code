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

function childEnv() {
  const env = { ...process.env, K3: '1', GIT_TERMINAL_PROMPT: '0', PAGER: 'cat', GIT_PAGER: 'cat' };
  for (const k of Object.keys(env)) if (k.startsWith('ELECTRON_')) delete env[k];
  return env;
}

function spawnShell(command, cwd, pref) {
  const sh = detectShell(pref);
  let args;
  if (sh.kind === 'bash') args = ['-c', command];
  else if (sh.kind === 'cmd') args = ['/d', '/s', '/c', command];
  else args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`];
  return spawn(sh.path, args, { cwd, env: childEnv(), windowsHide: true, detached: process.platform !== 'win32' });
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
      'Each call starts a fresh shell in the working directory (cd does not persist between calls; chain with &&). Default timeout 2 minutes, max 10. ' +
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
    if (input.run_in_background) {
      const child = spawnShell(input.command, ctx.cwd, pref);
      const id = `shell_${bgSeq++}`;
      const rec = { id, command: input.command, cwd: ctx.cwd, child, output: '', read: 0, exitCode: null, started: Date.now() };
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
      const child = spawnShell(input.command, ctx.cwd, pref);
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
        let text = truncateMiddle(out.replace(/\r\n/g, '\n').trimEnd(), 30000);
        if (timedOut) text += `\n[command timed out after ${timeout / 1000}s and was killed]`;
        if (ctx.signal && ctx.signal.aborted) text += '\n[interrupted by user]';
        const footer = code === 0 ? '' : `\n[exit code ${code}]`;
        resolve({ isError: code !== 0 && !text, content: (text || '(no output)') + footer, exitCode: code });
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

module.exports = { Bash, BashOutput, KillShell, detectShell, killAllBackground, listBackground, killBackground };
