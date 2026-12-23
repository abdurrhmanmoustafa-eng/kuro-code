'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const MEMORY_FILES = ['K3.md', 'CLAUDE.md', 'AGENTS.md'];
// Per-folder instruction files, shared with the team, then personal ones (usually git-ignored).
const FOLDER_FILES = ['K3.md', 'CLAUDE.md', 'AGENTS.md', path.join('.k3labs', 'K3.md'), path.join('.claude', 'CLAUDE.md')];
const LOCAL_FILES = ['K3.local.md', 'CLAUDE.local.md'];
const MAX_FILE = 40000;
const MAX_TOTAL = 120000;
const MAX_IMPORT_DEPTH = 5;

function realOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

// The folders whose instructions apply to cwd: from the repository root (or cwd if it is not in
// one) down to cwd, never above the home folder.
function instructionDirs(cwd, home = os.homedir()) {
  if (!cwd) return [];
  const chain = [];
  let dir = path.resolve(cwd);
  let root = null;
  const homeR = path.resolve(home);
  for (let i = 0; i < 40; i++) {
    chain.push(dir);
    if (fs.existsSync(path.join(dir, '.git'))) {
      root = dir;
      break;
    }
    const up = path.dirname(dir);
    if (up === dir || path.resolve(dir) === homeR) break;
    dir = up;
  }
  return root ? chain.reverse() : [path.resolve(cwd)];
}

// "@path/to/file.md" lines pull another file in (relative to the file that names it, or ~/...).
// Not inside code blocks or inline code. Up to five levels deep.
function expandImports(text, fromFile, home, seen, depth, out) {
  if (depth >= MAX_IMPORT_DEPTH) return text;
  let inFence = false;
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
      if (inFence) return line;
      return line.replace(/(^|\s)@((?:~\/|\.{0,2}\/)?[\w.\-/\\]+\.\w+)(?=\s|$)/g, (m, pre, ref) => {
        if (/`[^`]*$/.test(line.slice(0, line.indexOf(m)))) return m; // inside inline code
        const target = ref.startsWith('~/') ? path.join(home, ref.slice(2)) : path.resolve(path.dirname(fromFile), ref);
        const real = realOrNull(target);
        if (!real || seen.has(real)) return m;
        let body;
        try {
          if (!fs.statSync(real).isFile()) return m;
          body = fs.readFileSync(real, 'utf8').trim();
        } catch {
          return m;
        }
        seen.add(real);
        out.push(target);
        if (body.length > MAX_FILE) body = `${body.slice(0, MAX_FILE)}\n[truncated]`;
        return `${pre}<imported from="${ref}">\n${expandImports(body, target, home, seen, depth + 1, out)}\n</imported>`;
      });
    })
    .join('\n');
}

/**
 * Instruction files, lowest priority first (later ones win where they disagree):
 *   Kuro Code user file (~/.k3labs/K3.md), ~/.claude/CLAUDE.md (with Claude compatibility on),
 *   then each folder from the repository root down to the project: K3.md, CLAUDE.md, AGENTS.md,
 *   .k3labs/K3.md, .claude/CLAUDE.md, and the personal K3.local.md / CLAUDE.local.md.
 * Files can import others with @path. Folders below the project are loaded when the agent first
 * works in them (see folderInstructions).
 */
function loadProjectInstructions(cwd, k3Home, { home = os.homedir(), claudeCompat = true } = {}) {
  const found = [];
  const seen = new Set();
  let total = 0;
  const add = (file, label) => {
    const real = realOrNull(file);
    if (!real || seen.has(real)) return;
    let text;
    try {
      if (!fs.statSync(real).isFile()) return;
      text = fs.readFileSync(real, 'utf8').trim();
    } catch {
      return;
    }
    if (!text) return;
    seen.add(real);
    if (text.length > MAX_FILE) text = `${text.slice(0, MAX_FILE)}\n[truncated]`;
    const imports = [];
    text = expandImports(text, file, home, seen, 0, imports);
    if (total + text.length > MAX_TOTAL) text = `${text.slice(0, Math.max(0, MAX_TOTAL - total))}\n[truncated: instruction files are over ${MAX_TOTAL} characters in all]`;
    total += text.length;
    found.push({ file, label, text, imports });
  };
  if (k3Home) add(path.join(k3Home, 'K3.md'), 'user instructions');
  if (claudeCompat) add(path.join(home, '.claude', 'CLAUDE.md'), 'user instructions');
  const dirs = instructionDirs(cwd, home);
  dirs.forEach((dir, i) => {
    const label = i === dirs.length - 1 ? 'project instructions' : 'parent folder instructions';
    for (const f of FOLDER_FILES) {
      if (!claudeCompat && f.startsWith('.claude')) continue;
      add(path.join(dir, f), label);
    }
    for (const f of LOCAL_FILES) add(path.join(dir, f), 'personal project instructions');
  });
  return found;
}

// Instructions for a folder inside the project that the agent has just started working in:
// every folder from just below cwd down to the file's own folder that has an instruction file not
// loaded yet. `loaded` is a Set of real paths, updated here.
function folderInstructions(filePath, cwd, loaded, { claudeCompat = true, home = os.homedir() } = {}) {
  if (!filePath || !cwd) return [];
  const root = path.resolve(cwd);
  let dir = path.resolve(filePath);
  try {
    if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  } catch {
    dir = path.dirname(dir);
  }
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return [];
  const chain = [];
  for (let d = dir; d !== root && d.startsWith(root); d = path.dirname(d)) chain.unshift(d);
  const out = [];
  for (const d of chain) {
    for (const f of [...FOLDER_FILES, ...LOCAL_FILES]) {
      if (!claudeCompat && f.startsWith('.claude')) continue;
      const file = path.join(d, f);
      const real = realOrNull(file);
      if (!real || loaded.has(real)) continue;
      let text;
      try {
        if (!fs.statSync(real).isFile()) continue;
        text = fs.readFileSync(real, 'utf8').trim();
      } catch {
        continue;
      }
      loaded.add(real);
      if (!text) continue;
      if (text.length > MAX_FILE) text = `${text.slice(0, MAX_FILE)}\n[truncated]`;
      out.push({ file, label: 'folder instructions', text: expandImports(text, file, home, loaded, 0, []) });
    }
  }
  return out;
}

function worktreeLine(cwd) {
  const wt = require('./git').worktreeInfo(cwd);
  if (!wt) return [];
  return [`- Git worktree: this folder is a separate worktree of ${wt.repo}${wt.branch ? ` on branch ${wt.branch}` : ''}. Work and commit here; the main checkout and other worktrees are not yours to change.`];
}

function isGitRepo(cwd) {
  let dir = cwd;
  for (let i = 0; i < 30 && dir; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return false;
}

function buildSystemPrompt(o) {
  const lines = [];
  if (o.isSubagent) {
    lines.push(
      `You are a subagent launched by Kuro Code, an AI coding agent, to handle one task on its behalf. You work autonomously and cannot ask the user questions.`,
      `When you finish, reply with a concise, complete report: what you found or changed, with file paths and key details. That report is all the parent agent will see.`,
    );
    if (o.agentDef && o.agentDef.prompt) lines.push('', o.agentDef.prompt.trim());
  } else {
    lines.push(
      `You are Kuro Code, an AI coding agent that runs on the user's computer inside the Kuro Code desktop app. You help with software engineering: writing and editing code, fixing bugs, refactoring, explaining code, running commands and builds, and anything else the user asks for.`,
    );
  }

  lines.push(
    '',
    '# Environment',
    `- Working directory: ${o.cwd}`,
    `- Platform: ${os.platform()} ${os.release()} (${os.arch()})`,
    `- Shell used by the Bash tool: ${o.shellLabel}`,
    `- Git repository: ${isGitRepo(o.cwd) ? 'yes' : 'no'}`,
    ...worktreeLine(o.cwd),
    `- Today's date: ${new Date().toISOString().slice(0, 10)}`,
    `- Model: ${o.model} (via ${o.providerName})`,
    '',
    '# How to work',
    '- Explore before you change: use Glob, Grep, LS and Read to understand the code. Read a file before you edit it.',
    '- Prefer Edit for changes to existing files and Write for new files. Match the existing style and conventions of the project.',
    '- When several tool calls are independent (reading several files, several searches), make them in the same response so they run in parallel.',
    '- For multi-step work, track the steps with TodoWrite before you start and keep the list current: the user follows it on screen.',
    '- When a request leaves open a choice that is really the user\'s and changes the result, ask with AskUser (if you have it) instead of guessing or writing the question as text.',
    ...(o.canDelegate ? ['- Use the Task tool to hand broad searches or independent sub-tasks to subagents; launch several in one message to run them in parallel.'] : []),
    '- Verify your work when you can: run the tests, the build, or the program.',
    '- Be careful with destructive or irreversible commands (deleting files, force-pushing, dropping data); do them only when the user clearly asked.',
    '- Never invent file contents, command output or test results. If something failed, say so.',
    '- Write a short final message: what you did, what you verified, and anything the user needs to know. Use Markdown; put code in fenced blocks.',
  );

  if (o.permissionMode === 'plan') {
    lines.push(
      '',
      '# Plan mode',
      'Plan mode is on. You may read and research but must not change files or run commands that modify anything. Investigate first, then call ExitPlanMode with a clear step-by-step plan (the files you will change, the approach, and how you will verify it). Once the user approves it, plan mode ends and you carry the plan out in the same run; if they ask for changes, revise it and call ExitPlanMode again.',
    );
  }

  if (!o.isSubagent || o.includeEffort) lines.push('', '# Effort', o.effortGuidance);

  if (o.subagents) lines.push('', '# Subagents', o.subagents);

  if (o.skills && o.skills.length) {
    lines.push('', '# Skills', o.pickedSkills
      ? 'The user picked these skills for your work. Before you start, load the ones that fit your task with the Skill tool (unless they are already in your first message), then follow them.'
      : 'Skills are packaged instructions for specific kinds of task. When a task matches a skill, call the Skill tool with its name before starting, then follow it.');
    for (const s of o.skills) lines.push(`- ${s.name}: ${s.description || '(no description)'}`);
  }

  if (o.memory != null) {
    lines.push(
      '',
      '# Project memory',
      'Use the Memory tool to keep short notes that help in future sessions on this project: how to build, run and test it, conventions, gotchas you found, and preferences the user tells you. When the user says "remember ...", save it. Do not save temporary progress.',
    );
    if (o.memory.trim()) lines.push('Notes saved in earlier sessions (fix or remove any that turn out to be wrong):', '<memory>', o.memory, '</memory>');
  }

  if (o.instructions && o.instructions.length) {
    lines.push('', '# Instructions from the user and project', 'Follow these instructions. They take precedence over the defaults above.');
    for (const ins of o.instructions) lines.push('', `<instructions source="${ins.file}" kind="${ins.label}">`, ins.text, '</instructions>');
    lines.push('', 'Folders inside the project can have their own instruction files; they are shown to you when you first read or edit a file there.');
  }
  return lines.join('\n');
}

const COMPACT_SYSTEM =
  'You summarize software engineering sessions so another engineer (or AI agent) can continue the work seamlessly. Be precise and complete; keep file paths, function names, commands, errors and decisions. Do not invent anything.';

function compactPrompt(transcript, focus) {
  return `Below is the transcript of a coding session between a user and an AI coding agent, with long tool outputs shortened.

<transcript>
${transcript}
</transcript>

Write a detailed handoff summary with these sections:
1. Primary request and intent - the user's requests, quoted verbatim where possible, including later changes of direction.
2. Key technical context - languages, frameworks, architecture, conventions and decisions made.
3. Files and code - every file examined, created or modified, with what changed and why; include short snippets where they matter.
4. Errors and fixes - problems hit and how they were resolved, plus any user feedback.
5. Current state - exactly what was being worked on right before this summary.
6. Remaining work - pending tasks and the concrete next step.${focus ? `\n\nThe user asked this summary to focus on: ${focus}` : ''}`;
}

module.exports = { buildSystemPrompt, loadProjectInstructions, folderInstructions, instructionDirs, COMPACT_SYSTEM, compactPrompt };
