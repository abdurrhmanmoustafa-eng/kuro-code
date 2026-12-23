# Kuro Code

An AI coding agent for your desktop. Bring your own API key and use any model.

Kuro Code was called K3 Labs before version 1.8.0. Updating keeps your sessions, keys and settings. The `k3` command, `K3.md` files and `.k3labs` folders keep their names, so existing setups still work.

## Install

Download **Kuro-Code-Setup-x.y.z.exe** from the [latest release](https://github.com/abdurrhmanmoustafa-eng/kuro-code/releases/latest) and run it. You can install it just for your account (no admin needed) or for everyone on the PC. The installer isn't code-signed, so Windows SmartScreen may warn you: choose **More info → Run anyway**.

## Updates

Kuro Code looks for new versions by itself: a few seconds after it starts, every half hour after that, and when you come back to its window. When there is one, a small pop-up appears and the download starts in the background. Click **Update** and Kuro Code closes, installs it and opens again. You always go straight to the newest version, however many you skipped. The X puts the pop-up away until the next start; the **Update** button at the top stays. Nothing is installed without your click. **Settings → About → Check for updates** looks right away.

## First run

1. Open **Settings → Providers & keys** and paste a key. Any of these works:
   - Anthropic
   - OpenAI
   - OpenRouter (300+ models with one key)
   - Google Gemini
   - Groq
   - DeepSeek
   - Mistral
   - xAI
   - Together
   - Ollama or LM Studio (local models, no key)
   - Any OpenAI- or Anthropic-compatible endpoint
2. Pick a project folder.
3. Pick a model and an effort level.
4. Describe what you want built.

## Features

- **Agent tools**: Read, Write, Edit, MultiEdit, NotebookEdit (Jupyter cells), LS, Glob, Grep, Bash (Git Bash or PowerShell; `cd` carries over to later commands), background shells, WebFetch, a real Browser, a todo list and Anthropic web search.
- **Code intelligence**: when a language server is installed (TypeScript, pyright, gopls, rust-analyzer, clangd, or any you add under `lspServers` or with a plugin's `.lsp.json`), the agent can jump to definitions, find references, list symbols, follow calls and plan renames, and it sees new type errors right after each edit. Settings → General → Code intelligence.
- **Git**: the Workspace panel's Changes section shows what changed, opens a full diff of any file, and lets you stage, commit and push. "New session in a worktree" gives a session its own checkout on its own branch, so it can't clash with work in the main folder. Subagents can also work in their own worktree (`isolation: "worktree"`).
- **Model picker**: lists every provider and its models. You can type any model id or fetch the provider's live model list.
- **Effort levels**: Light, Medium, High and Max. On Claude this maps to adaptive thinking and `effort`, and on OpenAI-style models to `reasoning_effort`.
- **Images in the chat**: every screenshot or picture the agent or its subagents look at shows as a small preview on its line. Click one to see it full size and step through all of them with the arrow keys. They are kept with the session on this computer and deleted with it.
- **Ultracode**: an autonomous mode for heavy tasks. It plans with a todo list and keeps working until every todo is done and it calls `TaskComplete`. It retries temporary provider errors up to 100 times (10 at other effort levels), compacts context automatically and keeps the PC awake. The time limit is set in Settings and defaults to 8 hours.
- **Sub agents switch** (next to the message box, at every effort level): on, a task with parts that don't depend on each other is split between sub agents that work at the same time, such as the scenes of a video made with code. Off, one agent does everything, with Ultracode too. The arrow next to it lets you pick which sub agents may be used and which skills they work with; pick none and Kuro Code chooses. It is saved with each session, and sub agents use extra tokens. From a terminal, `--no-subagents` turns them off.
- **Subagents**: the `Task` tool runs helper agents in parallel, each with its own context. Built-in types are general-purpose, explore and plan. Make your own in Settings → Subagents (or as Markdown files in `~/.k3labs/agents`, `.k3labs/agents` or the Claude Code folders), each with its own tools, model, effort, permissions and turn limit. A subagent never gets more permissions than the session. The agent can run subagents in the background and keep working: it is told when one finishes (even after its turn ended), can read their progress, send them messages or stop them, and you can stop them from the Workspace panel. Two agents never edit the same file at the same moment.
- **Voice typing**: the mic button turns speech into text with [FunASR](https://github.com/modelscope/FunASR), which runs on your PC. It is free, needs no key, and your recordings stay on the computer. The first time you click the mic, Kuro Code offers to install it (261 MB, once). It understands English, Chinese, Japanese, Korean and Cantonese. Settings → Voice can use an online service instead. **Ctrl+Shift+V** starts a hands-free loop: it listens, sends the message when you pause, then reads the answer aloud.
- **Questions**: when a choice is yours to make, the agent asks. The question pops up above the message box with its options explained; pick with the mouse or the number keys, or type your own answer.
- **Task card**: on longer jobs, the agent's plan pops up in the conversation and ticks off as it goes.
- **Claude Code sessions** (Settings → Claude Code): copies your Claude Code sessions from this computer into the sidebar, so you can read them and carry on in Kuro Code. It can add new ones each time Kuro Code opens. Claude Code's own files are never changed.
- **Themes** (Settings → Appearance): Midnight Slate (the default), Smoky Lavender, Warm Mocha, Forest & Olive, Burgundy Rose, and Graphite, the original look.
- **Model filter**: the shield at the top shows whether your provider is really answering with the model you picked. Every reply is checked for speed, length and the model name it reports, and a short question with a known answer is asked in the background now and then. If that question fails twice in a row, requests can switch to a fallback provider on their own (Settings → Model filter). [How it works](server/README.md#model-filter).
- **Shared workspace**: work with one other person on a different network. Everyone in it can open and continue each other's Kuro Code sessions and use one shared API key (which stays on the host's computer). You also see each other's runs live, share workflows and files, start runs on each other's behalf, and keep a history of who did what. One of you hosts a small server: [setup guide](server/README.md).
- **Attachments**: files, images, PDFs and folders. Add them with the paperclip, by pasting or by dragging them onto the window.
- **Skills, slash commands, plugins and MCP servers**: these use the same formats as Claude Code. Kuro Code also reads `~/.claude` and your project's `.claude` folder, so an existing setup works as is. MCP servers' resources can be listed and read by the agent, and their prompts show up as slash commands (`/mcp__server__prompt`).
- **Permission modes**:
  - Ask before changes
  - Auto-accept edits
  - Full auto
  - Plan: the agent researches without changing anything, then shows its plan. Approve it (and pick whether edits still need your OK) and it carries the plan out in the same run, or send it back with notes.
- **Permission rules** (Settings → Permissions): allow, ask and deny rules in the Claude Code format, such as `Bash(npm run test:*)`, `Read(./secrets/**)`, `Edit(src/**)`, `WebFetch(domain:github.com)` or `mcp__github`. Rules in `~/.claude/settings.json`, `.claude/settings.json` and `.k3labs/settings.json` apply too. Deny rules win in every mode. A project's own allow rules and hooks stay off until you trust the project, since they come from the repository. **Always allow** on an approval saves a narrow rule (for example `Bash(npm run:*)`), for the session or for the project. Every decision is listed under Recent decisions.
- **Safety checks that apply even in Full auto**: high-risk commands (force pushes, `git reset --hard`, deleting a drive or the home folder, piping a download into a shell, publishing a package) and credentials files (`.env`, SSH keys, cloud logins) ask first and say why. Kuro Code's own data folder (your API keys) is off limits to the agent. Secret environment variables (API keys, tokens, passwords) are removed from the commands the agent runs; list any it should still see in Settings → Permissions. Searches skip `.env` files.
- **Hooks** (Settings → Hooks): commands that run at points in the agent's work, in the Claude Code hook format: PreToolUse, PostToolUse, UserPromptSubmit, SessionStart, SessionEnd, Stop, SubagentStop, PreCompact, Notification and PermissionRequest. A hook gets the event as JSON on stdin; exit code 2 blocks the step and tells the agent why. Plugins can bring hooks in `hooks/hooks.json`.
- **Stop one step**: a running command or subagent has its own stop button; the agent carries on without it.
- **Resume after a crash**: if Kuro Code closes while the agent is working, the session offers to pick up where it stopped.
- **Loop guard**: if the agent repeats the same action with the same result, it is told to change approach, and the run stops if it keeps going.
- **Steering**: type while the agent works and your message reaches it on its next step.
- **Fork**: the fork button on a session (or `/fork`) copies it into a new session, so you can try another direction and keep the original as it is.
- **Scheduled tasks** (Settings → Scheduled tasks): a prompt that runs in a project on a schedule, such as weekdays at 09:00 or every hour. Each run is a new session. Runs happen while Kuro Code is open; a time missed while it was closed runs once when it opens. Each schedule has its own permission mode, and "ask first" is the default.
- **OpenTelemetry** (Settings → General): optionally send usage metrics and events (sessions, tokens, cost, tool calls, errors, permission decisions) to your own OTLP collector. It is off by default. Prompt text is only sent if you allow it.
- **Model check**: Providers → Test checks that the model answers and that it calls tools. Kuro Code needs tool calling to read and edit files. If a model fails the tool check, a session on it starts with a warning.
- **Sessions**: saved automatically and resumable from the sidebar. The first message is summarized into a short title. Double-click a session, or click the title at the top, to rename it.
- **Workspace panel** (Ctrl+J to show or hide): the environment, context use, the agent's plan, running subagents and commands (background commands can be stopped there), and the files the agent created or changed.
- **Live browser**: when the agent uses its Browser tool, the page appears in the workspace panel, or bigger over the chat. **Take control** pauses the agent's browser steps so you can click, type or sign in yourself, then **Hand back**. The agent can also ask you to take over, for example to log in. Browser sign-ins are kept between sessions.
- **Retries**: a temporary provider error shows as one line that counts down to the next try and disappears once a retry works. It stays only if every retry fails.
- **Messages while it works**: type while the agent runs and your message is queued for its next step. The queued message has **Send now**, which stops the reply being written and hands your message over at once (if a tool is running, as soon as it finishes), and **Delete**, which takes it back before the agent reads it.
- **/btw**: `/btw <question>` asks a quick side question. It is answered from the conversation so far, without tools, while the agent keeps working, and the agent never sees it.
- **History**: a finished turn folds its steps and any warnings along the way into one "Worked" line. Work from before a compaction stays visible in the chat.
- **Backup model**: in Settings → General, pick a backup provider and model. If your main model keeps failing (busy, overloaded or down), Kuro Code switches to the backup after a few retries and carries on, then tries the main model again after a while (10 minutes by default).
- **Rewind**: hover a message you sent and click **Rewind**. Files the agent changed from that message on are put back the way they were (files it created are deleted), the conversation goes back to before that message, and your message returns to the box to edit and resend. Changes made by commands it ran are not undone.
- **Usage & limits**: the Workspace panel shows what this session and today have cost. Settings → Usage & limits shows the last 14 days and sets a daily spending limit (warning at 80%; the agent stops at the limit unless you turn that off). Claude models use Anthropic's published prices; add a price for any other model, such as your custom endpoint.
- **Instruction files**: Kuro Code reads `K3.md`, `CLAUDE.md` and `AGENTS.md` (and `.claude/CLAUDE.md`) from your project and every folder up to the repository root, your personal `~/.claude/CLAUDE.md` and `~/.k3labs/K3.md`, and git-ignored `K3.local.md` / `CLAUDE.local.md`. A line like `@docs/style.md` pulls another file in. A subfolder's own instruction file is shown to the agent the first time it works in that folder.
- **Context**: Workspace panel → Context → **What fills it** shows how much the system prompt, instruction files, tools, conversation and tool results take. `/compact` frees up space; add what to keep, as in `/compact keep the API decisions`. A compaction keeps the todo list, the files changed so far and the current text of the files in use, so the agent carries on where it was.
- **Project memory**: the agent keeps short notes about each project (how to build and test it, quirks, your preferences) and sees them in every new session there. Say "remember …" to add one. See and edit them in the panel's Memory section. They are stored in the app's data folder, not in your project.
- **Request size**: each request re-sends the conversation, including old tool output. Requests are kept under 8 MB by dropping old images and shortening old tool output, oldest first. If a provider answers "413 payload too large", Kuro Code learns that provider's smaller limit, trims (or compacts) the history to fit and sends the request again on its own.

## iPhone app

Use Kuro Code from your iPhone: start sessions in any project on your PC, pick folders, watch the agent work, approve its steps, answer its questions, see the live browser, and get a notification when it finishes or needs you. The agent still runs on your PC; the phone is a second screen for it.

- **Pairing**: on the PC, open **Settings → Phone**, turn on **Let my phone connect** and click **Pair a phone**. Scan the QR code with the Kuro Code app (or the iPhone Camera app). The code works once and for 10 minutes.
- **Network**: the phone and PC need to be on the same Wi-Fi, or both on [Tailscale](https://tailscale.com) to use it away from home. The first time you turn it on, Windows asks whether Kuro Code may use the network: allow it on private networks.
- **Security**: the connection is HTTPS to a certificate your PC makes for itself; the phone trusts only that certificate (its fingerprint is in the QR code). Each phone gets its own key, kept on the PC only as a hash. **Remove** a phone in Settings → Phone and it is cut off at once.
- **Notifications**: while the app is open or was just closed, notifications arrive at once. When it has been closed a while, iPhone wakes it now and then (iOS decides when, often every 15 minutes to a few hours) to check for news. Instant notifications with the app closed need Apple push, which needs a paid Apple Developer account.
- **Install**: the app is in `ios/` and is built and installed with [xtool](https://github.com/xtool-org/xtool) running in WSL. With the iPhone on a USB cable, run `powershell -ExecutionPolicy Bypass -File ios\install.ps1` (one-time setup is at the top of that file). With a free Apple ID the app works for 7 days; run it again to renew.

## Defaults worth knowing

- **Refusal fallback** (Claude Fable 5.2/5.1, Opus 5.5/5 and Sonnet 5.5 on the official API): if the model declines a request, the API retries it on a fallback model. Turn it off in **Settings → General**.
- **Anthropic web search**: on by default for current Claude models. Anthropic bills each search. Turn it off in **Settings → General**.
- **API keys**: encrypted with your Windows account (DPAPI) and sent only to the provider they belong to.

## Command line, SDK and CI

The same agent runs without the window, in a terminal, a script or a CI job. It uses the app's settings, permission rules, hooks, MCP servers and API keys on this computer. Elsewhere, API keys come from the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and so on, or `K3_API_KEY` for a custom endpoint). Its sessions show up in the app.

```powershell
node electron/cli.js -p "Why does the build fail?" --permission-mode plan
git diff | node electron/cli.js -p "Review this change" --output-format json
node electron/cli.js -p "Fix the failing test" --allowedTools "Edit,Bash(npm test:*)" --max-turns 30
```

Installed as a package, the command is `k3`. Run `k3 --help` for every option.

No one is there to approve a step, so any step that would ask is refused with a reason. To let steps through, allow them up front with `--allowedTools` or a permission mode. Deny rules still apply.

The SDK (`sdk/index.js`, with types) exposes the same engine to Node.js code. `query()` streams events, and `canUseTool` decides each step that would need approval. See `examples/sdk/basic.js`. For CI, `examples/ci/github-actions-k3-review.yml` reviews each pull request in read-only mode and posts the review as a comment.

## Develop

```powershell
npm install
npm run dev        # build the UI and start the app
npm test           # engine tests against a mock model server
npm run test:ui    # drives the real window, saves screenshots to selftest-output/
npm run dist       # build the Windows installer into release/
node scripts/test-remote.js          # phone connection tests
npm run server     # host the shared workspace (see server/README.md)
npm run test:team  # model filter and shared workspace tests
node scripts/phone-test.js --pairing-out pairing.json   # test copy for the iPhone self-check build
```

The installer build fails if the project folder's path is very long. NSIS can't open files whose full path is over 260 characters. To avoid this, build from a short path such as `C:\dev\k3`.

## Credits

Interface icons are [Kubai Icons](https://github.com/kubai087/kubai-icons) (MIT). Type is Geist and Geist Mono (SIL Open Font License). Voice typing uses [FunASR](https://github.com/modelscope/FunASR) (MIT) with the SenseVoiceSmall and FSMN-VAD models, downloaded from their publishers when you install it.

## Publish a new version

1. Raise `version` in `package.json` (for example `1.0.0` → `1.0.1`).
2. Run `npm run dist`. It writes the installer, its `.blockmap` and `latest.yml` to `release/`.
3. Make a GitHub release tagged `v1.0.1` with those three files attached:

```powershell
gh release create v1.0.1 release/Kuro-Code-Setup-1.0.1.exe release/Kuro-Code-Setup-1.0.1.exe.blockmap release/latest.yml --title "Kuro Code 1.0.1" --notes "What changed"
```

Everyone's installed copy picks it up on its next check. All three files are needed: `latest.yml` tells the app what the newest version is and its checksum.

