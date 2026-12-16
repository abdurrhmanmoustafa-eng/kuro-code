# K3 Labs

An AI coding agent for your desktop. Bring your own API key and use any model.

## Install

Download **K3-Labs-Setup-x.y.z.exe** from the [latest release](https://github.com/abdurrhmanmoustafa-eng/k3-labs/releases/latest) and run it. You can install it just for your account (no admin needed) or for everyone on the PC. The installer isn't code-signed, so Windows SmartScreen may warn you: choose **More info → Run anyway**.

## Updates

K3 Labs updates itself. A few seconds after it starts, and every 4 hours after that, it checks this repo's releases. When there's a new version it downloads it in the background and shows **Restart** in the sidebar; if you don't restart, the update installs the next time you quit. **Settings → About** has a **Check for updates** button.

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

- **Agent tools**: Read, Write, Edit, LS, Glob, Grep, Bash (Git Bash or PowerShell), background shells, WebFetch, a real Browser, a todo list and Anthropic web search.
- **Model picker**: lists every provider and its models. You can type any model id or fetch the provider's live model list.
- **Effort levels**: Light, Medium, High and Max. On Claude this maps to adaptive thinking and `effort`, and on OpenAI-style models to `reasoning_effort`.
- **Ultracode**: an autonomous mode for heavy tasks. It plans with a todo list and keeps working until every todo is done and it calls `TaskComplete`. It retries temporary provider errors up to 100 times (10 at other effort levels), compacts context automatically and keeps the PC awake. The time limit is set in Settings and defaults to 8 hours.
- **Subagents**: the `Task` tool runs helper agents in parallel, each with its own context. Built-in types are general-purpose, explore and plan. You can add your own in `~/.k3labs/agents`.
- **Voice**: the mic button dictates. **Voice** in the top bar starts a hands-free loop: it listens, sends the message when you pause, then reads the answer aloud. Speech-to-text uses any OpenAI-compatible `/audio/transcriptions` endpoint. Replies are read with Windows voices or a cloud TTS voice.
- **Attachments**: files, images, PDFs and folders. Add them with the paperclip, by pasting or by dragging them onto the window.
- **Skills, slash commands, plugins and MCP servers**: these use the same formats as Claude Code. K3 Labs also reads `~/.claude` and your project's `.claude` folder, so an existing setup works as is.
- **Permission modes**:
  - Ask before changes
  - Auto-accept edits
  - Full auto
  - Plan (read-only)
- **Steering**: type while the agent works and your message reaches it on its next step.
- **Sessions**: saved automatically and resumable from the sidebar. The first message is summarized into a short title. Double-click a session, or click the title at the top, to rename it.
- **Workspace panel** (Ctrl+J to show or hide): the environment, context use, the agent's plan, running subagents and commands (background commands can be stopped there), and the files the agent created or changed.
- **Live browser**: when the agent uses its Browser tool, the page appears in the workspace panel, or bigger over the chat. **Take control** pauses the agent's browser steps so you can click, type or sign in yourself, then **Hand back**. The agent can also ask you to take over, for example to log in. Browser sign-ins are kept between sessions.
- **Retries**: a temporary provider error shows as one line that counts down to the next try and disappears once a retry works. It stays only if every retry fails.
- **Messages while it works**: type while the agent runs and your message is queued for its next step. The queued message has **Send now**, which stops the reply being written and hands your message over at once (if a tool is running, as soon as it finishes), and **Delete**, which takes it back before the agent reads it.
- **/btw**: `/btw <question>` asks a quick side question. It is answered from the conversation so far, without tools, while the agent keeps working, and the agent never sees it.
- **History**: a finished turn folds its steps and any warnings along the way into one "Worked" line. Work from before a compaction stays visible in the chat.
- **Backup model**: in Settings → General, pick a backup provider and model. If your main model keeps failing (busy, overloaded or down), K3 Labs switches to the backup after a few retries and carries on, then tries the main model again after a while (10 minutes by default).
- **Rewind**: hover a message you sent and click **Rewind**. Files the agent changed from that message on are put back the way they were (files it created are deleted), the conversation goes back to before that message, and your message returns to the box to edit and resend. Changes made by commands it ran are not undone.
- **Usage & limits**: the Workspace panel shows what this session and today have cost. Settings → Usage & limits shows the last 14 days and sets a daily spending limit (warning at 80%; the agent stops at the limit unless you turn that off). Claude models use Anthropic's published prices; add a price for any other model, such as your custom endpoint.
- **Project memory**: the agent keeps short notes about each project (how to build and test it, quirks, your preferences) and sees them in every new session there. Say "remember …" to add one. See and edit them in the panel's Memory section. They are stored in the app's data folder, not in your project.
- **Request size**: each request re-sends the conversation, including old tool output. Requests are kept under 8 MB by dropping old images and shortening old tool output, oldest first. If a provider answers "413 payload too large", K3 Labs learns that provider's smaller limit, trims (or compacts) the history to fit and sends the request again on its own.

## Defaults worth knowing

- **Refusal fallback** (Claude Fable 5.2/5.1, Opus 5.5/5 and Sonnet 5.5 on the official API): if the model declines a request, the API retries it on a fallback model. Turn it off in **Settings → General**.
- **Anthropic web search**: on by default for current Claude models. Anthropic bills each search. Turn it off in **Settings → General**.
- **API keys**: encrypted with your Windows account (DPAPI) and sent only to the provider they belong to.

## Develop

```powershell
npm install
npm run dev        # build the UI and start the app
npm test           # engine tests against a mock model server
npm run test:ui    # drives the real window, saves screenshots to selftest-output/
npm run dist       # build the Windows installer into release/
```

The installer build fails if the project folder's path is very long. NSIS can't open files whose full path is over 260 characters. To avoid this, build from a short path such as `C:\dev\k3`.

## Credits

Interface icons are [Kubai Icons](https://github.com/kubai087/kubai-icons) (MIT). Type is Geist and Geist Mono (SIL Open Font License).

## Publish a new version

1. Raise `version` in `package.json` (for example `1.0.0` → `1.0.1`).
2. Run `npm run dist`. It writes the installer, its `.blockmap` and `latest.yml` to `release/`.
3. Make a GitHub release tagged `v1.0.1` with those three files attached:

```powershell
gh release create v1.0.1 release/K3-Labs-Setup-1.0.1.exe release/K3-Labs-Setup-1.0.1.exe.blockmap release/latest.yml --title "K3 Labs 1.0.1" --notes "What changed"
```

Everyone's installed copy picks it up on its next check. All three files are needed: `latest.yml` tells the app what the newest version is and its checksum.

