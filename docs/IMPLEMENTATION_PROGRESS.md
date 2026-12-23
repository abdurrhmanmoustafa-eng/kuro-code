# Kuro Code upgrade: implementation progress

This tracks the upgrade of the existing Kuro Code app toward Claude Code-level capability. The app
is extended in place: same Electron + React app, same agent engine (`electron/agent/`), same UI.

Status key: **done** = built, wired to the UI where it applies, and covered by a passing test.
**existing** = already in Kuro Code before this upgrade (verified, not rebuilt). **partial** = works
with the limits noted. **todo** = not started.

## Test commands

| Command | What it covers |
|---|---|
| `node scripts/test-agent.js` | Agent engine against a mock model (OpenAI and Anthropic wire formats) |
| `node scripts/test-team.js` | Model filter and shared workspace |
| `node scripts/test-remote.js` | Phone link: pairing, events, long polling |
| `node scripts/selftest-ui.js` | Drives the real Electron app end to end (`dist/` must be built first) |
| `npx vite build` | UI build |
| `node electron/cli.js --help` | The headless `k3` command (plain Node, no Electron needed) |

## Batch log

| Batch | Scope | Tests at the end of the batch |
|---|---|---|
| Baseline | Before any change | agent 37/37, remote 12/12, UI self-test 64/64 |
| 1 | Core agent loop | agent 45/45, remote 12/12, UI self-test 68/68, vite build ok |
| 2 | Permissions, security, hooks, MCP resources and prompts | agent 61/61, remote 12/12, UI self-test 72/72, vite build ok |
| 3 | Layered instructions, context breakdown, compaction that keeps state | agent 65/65, remote 12/12, UI self-test 75/75, vite build ok |
| 4 | Subagent settings, background tasks, messages, file locks, agent editor; session approvals kept between messages | agent 73/73, remote 12/12, UI self-test 79/79, vite build ok |
| 5 | Shell folder that carries over, MultiEdit, NotebookEdit, LSP client and tool, errors after edits, git Changes panel, worktree sessions, worktree subagents | agent 78/78, remote 12/12, UI self-test 86/86, vite build ok |
| 6 | Session fork, headless `k3` command, SDK, CI example, scheduled tasks, OpenTelemetry export, model health check | agent 85/85, remote 12/12, UI self-test 98/98, vite build ok |
| 7 | Model filter, shared workspace, themes, FunASR voice typing, question pop-ups, task card, Update button | agent 88/88, workspace 25/25, remote 12/12, UI self-test 126/126, vite build ok |

Batch 7 (version 1.5.0) added, outside the priorities below: the model filter (`electron/agent/guard/`), the
shared workspace server and its pages (`server/`, `src/team/`, `electron/team.js`), themes
(`electron/themes.json`), voice typing with FunASR (`electron/agent/funasr.js`), question pop-ups and the
task card (`src/components/Questions.jsx`, `Tasks.jsx`), and the Update button at the top.

## Priority 1: core agent

| Feature | Status | Where / notes |
|---|---|---|
| Multi-step tool loop, streaming | existing | `agent.js` `run()`, provider adapters stream text, thinking and tool input |
| Parallel tool execution | existing | Read/LS/Glob/Grep/Task run together (`concurrent: true`) |
| Error recovery: retries with backoff, backup model, 413 request-size learning | existing | `callModel()` |
| Plan mode with approval before execution | **done** | `ExitPlanMode` tool; plan card in chat (Approve + auto-accept edits / Approve + ask / Keep planning with feedback); approval switches the session's mode mid-run. Tests: engine x2, UI self-test |
| Per-tool cancellation | **done** | Each tool call has its own stop switch tied to the run; `agent.cancelTool(id)`, IPC `agent:cancelTool`, stop button on running tool cards (subagents too). A tool that ignores the signal still releases the run. Tests: engine, UI self-test |
| Stopping the run while an approval waits | **done** | The wait ends at once instead of hanging. Test: engine |
| Infinite-loop prevention | **done** | Identical tool calls with identical results: warning to the model at 3 in a row, run stops at 6 (`stopReason: 'loop'`). Output-limit continuations capped at 5. Test: engine |
| Task completion verification | **done** | If the agent ends its turn with open todo items it set during the run, it is asked once to finish or explain. Ultracode keeps its stricter `TaskComplete` check. Test: engine |
| Session recovery after a crash or quit | **done** | Sessions are saved as running at run start; a quit saves mid-run state. Opening such a session shows a Resume banner (IPC `agent:resume`). History repair gives unfinished tool calls a result, so providers accept the conversation. Tests: engine (both wire formats), UI self-test |
| Persistent execution state | partial | Messages, todos and run state persist (debounced 1.5 s, and on quit). Background shell processes do not survive a restart |
| Context management and compaction | existing | Auto-compaction at a threshold, manual `/compact`; improvements are batch 3 |

## Priority 2: advanced agents (batch 4)

| Feature | Status | Notes |
|---|---|---|
| Subagents with independent context, parallel | existing | `Task` tool; built-in general-purpose / explore / plan; custom agents from `.k3labs/agents` and `.claude/agents` |
| Per-agent model, effort, permission mode, turn limit, tool limits | **done** | Agent file frontmatter (Claude Code format): `model`, `effort`, `permissionMode`, `maxTurns`, `tools`, `disallowedTools`; Task also takes `model`. Models resolve per provider (`resolveModel` in `providers/index.js`): each preset lists its own short names, so nothing Anthropic-specific is in the generic path, and a model the provider does not offer falls back to the session's model with a notice. A definition can make a subagent stricter than the session, never looser (`bypassPermissions` in an Ask session stays Ask). Tests: engine x2 |
| Background agents, progress, cancellation | **done** | `Task` with `run_in_background` returns a task id at once. `TaskOutput` (waits or peeks: todo list and latest text), `TaskStop`. The agent is told when a task finishes, at its next step; if its turn has ended, Kuro Code starts a new turn with the result. Workspace panel shows background subagents with a stop button. Background work survives the end of a turn (its approvals and running tools are not cancelled). Stopped with the session's delete, the spending limit or quitting. Tests: engine x4, UI self-test |
| Agent communication | **done** | `SendMessage` to a running subagent (it reads it at its next step) or to a finished one (it continues with its whole context, in the background) |
| Shared task tracking | **done** | Every subagent call is a task with an id, status, turns and timing (`agent:tasks` IPC); foreground ones can be continued too |
| File-conflict coordination | **done** | Edits to the same file are serialized across the session's agents; an agent that changes a file another agent changed in the last 30 min is told so; the existing changed-on-disk check stops stale edits. Test: engine |
| Agent creation UI | **done** | Settings → Subagents → New subagent: name, when to use it, tools, model, effort, permissions, turn limit, instructions, for all projects or this project; Edit and Remove (to the Recycle Bin) for your own. Test: UI self-test |
| Session state between messages | **fixed** | Each message used to start with a fresh permission state, so "Always allow ... this session" only lasted one message. Sessions now keep it (and their tasks) while Kuro Code is open. Test: UI self-test |
| Coordinator / agent teams | todo | One main agent coordinating subagents is supported; peer-to-peer agent teams are not |

## Priority 3: developer tools (batch 5)

| Feature | Status | Notes |
|---|---|---|
| Shell (Git Bash / PowerShell), background shells | existing | `tools/shell.js` |
| Persistent shell working folder | **done** | After `cd`, later Bash calls run there (Git Bash and PowerShell; exit codes kept). Per session; each subagent keeps its own. The result says when the folder changed. Test: engine |
| MultiEdit | **done** | Several replacements in one file, in order, all or none; can create a file. Checkpoints and approvals as for Edit. Test: engine |
| Notebook editing | **done** | Read shows cells with ids and outputs; `NotebookEdit` replaces (clearing stale outputs), inserts after a cell or deletes; keeps the file's indentation; new cells get nbformat ids. Test: engine |
| LSP client | **done** | `electron/agent/lsp.js`: JSON-RPC over stdio, one server per project and language, restarts at most 3 times. Servers from `settings.lspServers`, plugins' `.lsp.json` (Claude Code format), or installed TypeScript, Python (pyright), Go, Rust and clangd servers. A project's own node_modules servers run only when the project is trusted (that runs the project's code) |
| LSP tool | **done** | goToDefinition, findReferences, hover, documentSymbol, workspaceSymbol, goToImplementation, incoming/outgoing calls, diagnostics, rename (lists the changes; the agent applies them with Edit, so approvals and checkpoints still apply). Positions are 1-based or a symbol name on the line. Read deny rules and the secret-file checks cover it. Offered only when a server is installed. Test: engine (mock server) |
| Errors after edits | **done** | After Edit/Write/MultiEdit/NotebookEdit the language server's new errors and warnings go back to the agent, and the tool card shows a count. Settings → General → Code intelligence turns servers and this check on or off. Test: engine |
| Git Changes panel | **done** | Workspace panel: branch, ahead/behind, changed files with status, diff of a file against the last commit, stage and unstage, commit (staged, or everything), push or publish the branch, recent commits. Test: UI self-test |
| Worktree sessions | **done** | "New session in a worktree" makes `.k3labs/worktrees/<name>` on branch `k3/<name>` (kept out of the main checkout's changes) and opens a session there; the agent is told it is in a worktree. The main checkout lists worktrees with their sessions and can remove one (confirming, a second time when it has uncommitted changes; the branch is kept). Test: UI self-test |
| Worktree subagents | **done** | `Task` with `isolation: "worktree"` (or `isolation: worktree` in an agent file) runs the subagent in its own worktree of the last commit. No changes: removed. Changes: kept, and the agent gets the path, branch, commits and uncommitted files to review and merge. Continuing a removed one recreates it. Test: engine |
| Terminal panel for the user | todo | The agent's commands show live in the chat and Workspace panel; an interactive terminal for the user is not built |

## Priority 4: security (batch 2)

| Feature | Status | Where / notes |
|---|---|---|
| Ask / accept edits / full auto / plan modes | existing | |
| Allow / deny / ask rules: per tool, Bash command prefix and wildcard, file path (Read/Edit families), web domain, MCP server or tool, subagent type | **done** | `electron/agent/permissions.js`, Claude Code syntax. Sources: Kuro Code settings, rules saved per project, `~/.k3labs` and `~/.claude` settings, project `.k3labs/` and `.claude/` settings. Compound commands: allow must cover every part, deny/ask on any part. Settings → Permissions edits them and has a rule checker. Tests: engine x4, UI self-test |
| Non-overridable deny rules | **done** | Checked before mode, session approvals and hooks, in Full auto too. Test: engine, UI self-test |
| Risk assessment | **done** | `assessCommand`: high (force push, reset --hard, rm -rf of drive/home/project, curl \| sh, publish, format, shutdown, firewall, credential files) asks even in Full auto unless a specific allow rule names it; medium is shown on the approval card. Heuristic, not a sandbox. Tests: engine, UI self-test |
| Narrow "Always allow" | **done** | Saves `Bash(npm run:*)`-style rules for the session or the project (stored in Kuro Code settings, never in the repo), instead of allowing the whole tool. Test: engine |
| Permission history | **done** | Every rule-based or user decision is logged (`userData/permission-log.jsonl`, rotated at 2 MB) and shown in Settings → Permissions. Tests: engine, UI self-test |
| Credential protection | **done** | Secret env vars (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, passwords...) removed from agent commands and hooks, with a passthrough list. Credentials files (.env, SSH keys, cloud logins, browser profiles) always ask. Grep skips them when searching folders. Kuro Code's data folder is denied outright. Tests: engine x2 |
| Path traversal protection | **done** | Paths are judged by where they really lead (symlinks, junctions) for Accept edits and rules. Test: engine (junction out of the project) |
| Project trust | **done** | A project's own allow rules and hooks apply only after Trust project; its deny and ask rules always apply. Test: engine |
| Secure IPC validation | **done** | Every IPC handler checks the call comes from Kuro Code's own top-level window on `file://`, not the agent's browser or an iframe; plus the existing preload channel allow-list |
| OS-level sandboxing | todo | Not started. Commands still run with the user's rights; rules and risk checks are the protection |
| Network rules for Bash | partial | WebFetch/Browser have domain rules; commands' own network use is not restricted |

## Priority 5: hooks and extensibility (batch 2)

| Feature | Status | Where / notes |
|---|---|---|
| Skills (SKILL.md), plugins, slash commands, MCP tools | existing | `extensions.js`, `mcp.js` |
| Lifecycle hooks | **done** | `electron/agent/hooks.js`, Claude Code format and JSON protocol (exit 2 blocks; `permissionDecision`, `updatedInput`, `additionalContext`, `decision: block`, `continue: false`). Events: PreToolUse, PostToolUse, UserPromptSubmit, SessionStart (startup, resume), SessionEnd (on delete), Stop, SubagentStop, PreCompact, Notification, PermissionRequest. A hook's "allow" never gets past deny rules, secrets files or high-risk checks. Settings → Hooks lists them by source and shows recent runs. Tests: engine x7, UI self-test |
| Plugin hooks | **done** | `hooks/hooks.json` (or the manifest's `hooks`), with `CLAUDE_PLUGIN_ROOT`. Test: engine |
| MCP resources | **done** | `ListMcpResources` / `ReadMcpResource` tools when a server has resources (read-only). Test: engine |
| MCP prompts | **done** | Listed as `/mcp__server__prompt` slash commands with argument hints. Test: engine |
| SessionEnd on app quit | partial | Runs when a session is deleted; not on quit (the app exits before hook commands could finish) |


## Priority 6: memory and context (batch 3)

| Feature | Status | Notes |
|---|---|---|
| K3.md / CLAUDE.md / AGENTS.md in the project root, user K3.md | existing | `prompts.js` |
| Hierarchical instructions | **done** | `loadProjectInstructions`: `~/.k3labs/K3.md`, `~/.claude/CLAUDE.md`, then every folder from the repository root down to the project (K3.md, CLAUDE.md, AGENTS.md, .k3labs/K3.md, .claude/CLAUDE.md), then the personal K3.local.md / CLAUDE.local.md. Outside a repository only the project folder counts; never above home. 40k characters a file, 120k in all. Test: engine |
| @imports | **done** | `@path` lines pull in other files (relative or `~/`), five levels deep, each file once, not inside code. Test: engine |
| Directory-specific instructions | **done** | The first Read/Edit/Write/LS/Glob/Grep in a subfolder with its own instruction file adds it to that tool result, once per session, with a notice. Tests: engine, UI self-test |
| Project memory notes | existing | `memory.js`, panel section |
| Context inspection | **done** | `Agent.contextReport()` and `context:inspect`: system prompt, instruction files, memory, skills, built-in and MCP tools, conversation, tool results; Workspace panel → Context → What fills it. Token counts are estimates (4 characters a token). Tests: engine, UI self-test |
| Compaction that keeps task state | **done** | Keeps the todo list, plan mode, every file changed in the session (also across earlier compactions), running background commands, and the current text of up to 4 recently used files, which count as read so editing continues without a re-read. Secrets files are never carried. Test: engine |
| /compact with a focus | **done** | `/compact keep the API decisions` passes the focus to the summary. Tests: engine, UI self-test |

## Priority 7: workflows (batch 6)

| Feature | Status | Notes |
|---|---|---|
| Checkpoints and rewind | existing | `checkpoints.js` |
| Browser, web fetch, web search | existing | |
| Phone access (remote control) | existing | |
| Background tasks | **done** (batch 4) | Background shells and background subagents, listed with stop buttons in the Workspace panel; the agent is woken with their results |
| SSH remote sessions | todo | Not built. Sessions run on this computer (or in a worktree of a local repository) |
| Session fork | **done** | Fork button on each session in the sidebar, and `/fork`. Copies the conversation, plan and settings (a running session as it is now) into a new session; the original is untouched. Test: UI self-test |
| Headless mode (`k3` command) | **done** | `electron/cli.js`, `bin: k3`. `k3 -p "prompt"` with piped input, `--output-format text/json/stream-json`, `--permission-mode`, `--allowedTools`/`--disallowedTools` (same rule syntax), `--max-turns`, `--append-system-prompt`, `--resume`, `--continue`, `--no-save`, `--no-mcp`. Same engine, settings, extensions, MCP servers, hooks, rules and memory as the app; sessions show in the app. No window means nothing can be approved: such steps are refused with a reason unless allowed up front. Exit codes 0/1/2. Runs in plain Node. Test: engine |
| SDK | **done** | `sdk/index.js` (+ `index.d.ts`): `run(options)` and `query({ prompt, options })` (async iterator of events, then the result), `canUseTool` callback, `signal`. Example: `examples/sdk/basic.js`. Test: engine |
| CI | **done** | `examples/ci/github-actions-k3-review.yml`: reviews each pull request in plan (read-only) mode and posts the review. API keys come from the environment in CI (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ... or `K3_API_KEY`). The example installs from GitHub, so it needs a published version that includes the `k3` command |
| Scheduled tasks | **done** | Settings → Scheduled tasks: name, prompt, project, schedule (presets or 5-field cron, shown in words with the next run), permission mode (default: ask first). Runs while the app is open; a time missed while it was closed runs once. Each run is a new session; a run still working is not started twice. Pause, run now, open the last run, delete. Test: engine (cron) and UI self-test |
| OpenTelemetry export | **done** | `electron/telemetry.js`, off by default. OTLP/HTTP JSON to the user's collector: metrics (sessions, tokens by type and model, cost, tool calls, API errors, permission decisions) and events (prompt, tool result with duration, API request, API error, tool decision, run end). Prompt text only when allowed; tool inputs and file contents never. Settings → General card with a test button; `K3_ENABLE_TELEMETRY` and the standard `OTEL_EXPORTER_OTLP_*` variables for the `k3` command. Test: engine (local collector) and UI self-test |

## Priority 8: model infrastructure (batch 6)

| Feature | Status | Notes |
|---|---|---|
| Many providers, custom endpoints, model lists | existing | `providers/` |
| Backup model fallback, cost tracking, daily limits | existing | |
| Capability and context-window detection, health checks | **done** | `providers/health.js`, the same for every provider (it only uses the adapter all providers share): Providers → Test now checks the reply, the time, and whether the model calls a tool when asked, and shows the context window. The result is saved per model; starting a session on a model that failed the tool check shows a warning. The Test button now also shows for custom endpoints. Test: engine (both wire formats) and UI self-test |

## Priority 9: UI

Panels are added with each batch. Batch 1: plan review card, per-tool stop button, resume banner. Batch 2: Settings → Permissions (rules, project trust, rule checker, secrets passthrough, decision history), Settings → Hooks (list by source, JSON editor, recent runs), risk badge and reason on approval cards, narrow Always-allow buttons, MCP resource and prompt counts. Batch 3: context breakdown in the Workspace panel; only real warnings count in a finished turn's summary line. Batch 4: subagent editor in Settings, background subagents with stop buttons in the Workspace panel. Fixed: the Skills, Plugins and Subagents folder buttons pointed at the home folder instead of Kuro Code's folder (a batch 3 regression). Batch 5: Changes section and full-size diff view in the Workspace panel (replaces the old branch row), worktree list and new worktree sessions, Settings → General → Code intelligence, error counts and a worktree badge on tool cards, icons and labels for the new tools. Batch 6: fork button on sessions and `/fork`, Settings → Scheduled tasks, Settings → General → OpenTelemetry export, tool-calling result in Providers → Test (now also for custom endpoints).

## If work stops here

Everything marked done is committed. Run the test commands first; they should match the last row of the
batch log.

Not built (each is marked in its table): an interactive terminal panel for the user (a real one needs a
native PTY module), OS-level sandboxing of commands, network rules for the agent's own commands, peer-to-peer
agent teams, SSH remote sessions, keeping background shells alive across a restart, and SessionEnd hooks on quit.
