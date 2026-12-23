# Kuro Code shared workspace

A small server that lets two people work together from different networks: a live feed of what each of you ran, shared workflows and files, runs on each other's behalf, and an audit trail. It also carries the model filter that Kuro Code uses.

One of you hosts it. The other needs only a link.

## Start it on one computer

You need [Node.js](https://nodejs.org) 22.13 or newer.

```powershell
git clone https://github.com/abdurrhmanmoustafa-eng/kuro-code.git
cd kuro-code
npm install
Copy-Item .env.example .env
npm run server
```

On macOS or Linux, use `cp .env.example .env`.

The server prints an invite link that works once. Open it, choose a name and password, and you are the owner. Then, under **Keys & people**, save an API key: your own, the shared workspace key, or both.

## Connect from different networks

Only https works from another computer, because passwords and API keys pass through. Pick one of these.

### A. A temporary address (quickest)

1. Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/). It needs no account and no router settings.
2. Set `TUNNEL=cloudflared` in `.env` and run `npm run server`.
3. The server prints an address ending in `trycloudflare.com`. It works while the server is running, and **it changes every time you start it**.

### B. A permanent address on a small server

Any small Linux server with Docker will do.

1. Point a domain, such as `k3.example.com`, at the server, and open ports 80 and 443.
2. Clone the repository there, copy `.env.example` to `.env`, and set `PUBLIC_URL=https://k3.example.com`.
3. Start it:

   ```bash
   docker compose -f server/docker-compose.yml --env-file .env up -d --build
   docker compose -f server/docker-compose.yml --env-file .env logs workspace
   ```

   The log shows the first invite link. Caddy gets the https certificate and renews it.

### C. A permanent address from your own computer

Put a tunnel with a fixed address in front of `http://localhost:4747`, for example [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) or a named [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/). Set `PUBLIC_URL` to that address. The computer has to stay on.

### Invite your partner

1. In **Keys & people**, click **Invite** and send them the link privately. It works once.
2. They open it in a browser, or in Kuro Code under **Shared workspace** in the sidebar, and choose a name and password.
3. After that, both of you sign in from anywhere with your own name and password.

Forgotten password: run `node server/index.js --reset-password <name>` on the computer that hosts it.

## What each part does

- **Activity**: every run, live, with its steps, output, changed files and filter status.
- **Workflows**: saved prompts with one or more steps. Each step sees the results of the ones before it.
- **Runs on someone's behalf**: choose your partner under **Run as**. The run is labelled `requested_by` you and `executed_as` them, everywhere it appears.
- **Files**: the shared folder that runs read and change.
- **History**: the audit trail: who did what, for whom, when, and the result.

Runs happen on the server, not on anyone's PC. An agent there can only use files in the shared folder: it can't run commands or open web pages.

### API keys

| Key | Who can use it |
|---|---|
| Your own | You. Your partner can use it for runs on your behalf only if you turn that on. |
| Shared workspace key | Either of you, for any run, and in your own Kuro Code: pick **Shared workspace key** in the model menu. |

To share the key you already use in Kuro Code, press **Use this app's current API key as the shared key** under **Shared workspace → Keys & people**. The app sends its requests to this server, which adds the key and passes the answer back, so the key is never on the other person's computer. There is one shared key at a time.

Keys are encrypted (AES-256-GCM) before they are stored. They are never shown again, sent to a browser, or written to a log. Whoever hosts the server controls the computer that decrypts them, so share a workspace only with someone you trust.

### Your own Kuro Code sessions

When you join or sign in from the app, **Share my Kuro Code sessions** is ticked. Everyone in the workspace then sees all your sessions in their sidebar, earlier and imported ones included, and can continue them. Untick it to keep yours private, or change it later under **Shared workspace → Keys & people**; turning it off takes yours back out.

- **What is sent**: the whole conversation, with the file contents and command output in it. API keys found in it are hidden. The project's files themselves are not sent.
- **Project folder**: the first time you continue someone else's session, choose where that project is on your computer. Use Git or similar to keep the files the same.
- **At the same time**: a session someone is working in is locked for the others. If two people changed one while offline, both versions are kept.
- **Deleting**: deleting your own session removes it for everyone. Deleting someone else's only removes it from your computer.

Shared sessions are stored in the server's database, readable by whoever hosts it.

To show your runs in the activity feed too, turn on **Show what I run in Kuro Code in the workspace**.

## Model filter

Some providers answer with a cheaper model than the one you picked. The filter looks for that on every request, in the desktop app and on this server.

- **On every reply, at no cost**: time to first token, total time, tokens per second, length, and the model name in the reply. It warns when the name differs, when the speed is more than 2.5 times that model's usual, or when a detailed request gets a very short answer.
- **In the background**: a short code question with one exact answer, asked at startup, every 25 minutes of use, and after 2 suspicious replies in a row. The numbers change each time, so the answer can't be stored.
- **Status**: `healthy`, `warning` or `fallback`, with the time it changed.
- **Fallback**: when the question fails twice in a row and `FALLBACK_BASE_URL` is set, requests go there until the question passes again.

Small and local models skip the background question, because they are expected to get it wrong. `CANARY=always` asks them too. A warning is a hint, not proof: a provider can also be slow, busy or updated.

## Storage and backups

Everything is in `data/`: the SQLite database, the encryption key and the shared files. Back up that folder, and keep the backup private, because it holds the key. With Docker it is the `data` volume.

`schema.sql` is plain SQL that Postgres and Supabase accept too, with one change noted at its top. The server itself uses SQLite; `db.js` is the only file that talks to the database.

## Code

| File | What it does |
|---|---|
| `index.js` | Starts everything |
| `config.js` | Reads `.env` |
| `app.js` | Web server, sign-in, API, live updates |
| `workspace.js` | People, invites, keys, workflows, runs and the audit trail |
| `shared-sessions.js`, `llm.js` | Kuro Code sessions people share, and the relay for the shared key |
| `runner.js` | Runs prompts and workflows with Kuro Code's agent |
| `crypto.js`, `net.js` | Encryption, passwords, address checks, limits on guessing |
| `db.js`, `schema.sql` | Database |
| `tunnel.js` | The temporary address |
| `../electron/agent/guard/` | The model filter |
| `../src/team/` | The pages |

Tests: `npm run test:team`
