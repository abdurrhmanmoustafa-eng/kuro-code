'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const MEMORY_FILES = ['K3.md', 'CLAUDE.md', 'AGENTS.md'];

// Project and user instruction files, in the order they are applied.
function loadProjectInstructions(cwd, home) {
  const found = [];
  const seen = new Set();
  const add = (file, label) => {
    try {
      const real = fs.realpathSync(file);
      if (seen.has(real)) return;
      const text = fs.readFileSync(file, 'utf8').trim();
      if (!text) return;
      seen.add(real);
      found.push({ file, label, text: text.length > 40000 ? text.slice(0, 40000) + '\n[truncated]' : text });
    } catch {
      /* not present */
    }
  };
  if (home) add(path.join(home, 'K3.md'), 'user instructions');
  if (cwd) for (const f of MEMORY_FILES) add(path.join(cwd, f), 'project instructions');
  return found;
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
      `You are a subagent launched by K3 Labs, an AI coding agent, to handle one task on its behalf. You work autonomously and cannot ask the user questions.`,
      `When you finish, reply with a concise, complete report: what you found or changed, with file paths and key details. That report is all the parent agent will see.`,
    );
    if (o.agentDef && o.agentDef.prompt) lines.push('', o.agentDef.prompt.trim());
  } else {
    lines.push(
      `You are K3 Labs, an AI coding agent that runs on the user's computer inside the K3 Labs desktop app. You help with software engineering: writing and editing code, fixing bugs, refactoring, explaining code, running commands and builds, and anything else the user asks for.`,
    );
  }

  lines.push(
    '',
    '# Environment',
    `- Working directory: ${o.cwd}`,
    `- Platform: ${os.platform()} ${os.release()} (${os.arch()})`,
    `- Shell used by the Bash tool: ${o.shellLabel}`,
    `- Git repository: ${isGitRepo(o.cwd) ? 'yes' : 'no'}`,
    `- Today's date: ${new Date().toISOString().slice(0, 10)}`,
    `- Model: ${o.model} (via ${o.providerName})`,
    '',
    '# How to work',
    '- Explore before you change: use Glob, Grep, LS and Read to understand the code. Read a file before you edit it.',
    '- Prefer Edit for changes to existing files and Write for new files. Match the existing style and conventions of the project.',
    '- When several tool calls are independent (reading several files, several searches), make them in the same response so they run in parallel.',
    '- For multi-step work, track the steps with TodoWrite and keep the list current.',
    '- Use the Task tool to hand broad searches or independent sub-tasks to subagents; launch several in one message to run them in parallel.',
    '- Verify your work when you can: run the tests, the build, or the program.',
    '- Be careful with destructive or irreversible commands (deleting files, force-pushing, dropping data); do them only when the user clearly asked.',
    '- Never invent file contents, command output or test results. If something failed, say so.',
    '- Write a short final message: what you did, what you verified, and anything the user needs to know. Use Markdown; put code in fenced blocks.',
  );

  if (o.permissionMode === 'plan') {
    lines.push(
      '',
      '# Plan mode',
      'Plan mode is on. You may read and research but must not change files or run commands that modify anything. Investigate, then present a clear step-by-step plan for the user to approve.',
    );
  }

  if (!o.isSubagent || o.includeEffort) lines.push('', '# Effort', o.effortGuidance);

  if (o.skills && o.skills.length) {
    lines.push('', '# Skills', 'Skills are packaged instructions for specific kinds of task. When a task matches a skill, call the Skill tool with its name before starting, then follow it.');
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
  }
  return lines.join('\n');
}

const COMPACT_SYSTEM =
  'You summarize software engineering sessions so another engineer (or AI agent) can continue the work seamlessly. Be precise and complete; keep file paths, function names, commands, errors and decisions. Do not invent anything.';

function compactPrompt(transcript) {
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
6. Remaining work - pending tasks and the concrete next step.`;
}

module.exports = { buildSystemPrompt, loadProjectInstructions, COMPACT_SYSTEM, compactPrompt };
