#!/usr/bin/env node
'use strict';
// Starts the shared workspace: npm run server
//   --reset-password <name>   give someone a new password, printed once
const path = require('path');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Kuro Code's server needs Node.js 22.13 or newer. This is ${process.version}.`);
  process.exit(1);
}
const { ModelGuard } = require('../electron/agent/guard');
const { redact } = require('../electron/agent/guard/redact');
const { isInsideReal } = require('../electron/agent/permissions');
const { loadEnv, readConfig, ROOT } = require('./config');
const { open } = require('./db');
const { createApp } = require('./app');
const { openTunnel } = require('./tunnel');

const log = (line) => console.log(`${new Date().toISOString()} ${redact(line)}`);

function checkFolders({ dataDir, filesDir }) {
  // Agents can read everything in the shared folder, so the database, its key and .env stay out of it.
  if (isInsideReal(dataDir, filesDir) || isInsideReal(ROOT, filesDir)) throw new Error('SHARED_FOLDER must not contain the server itself or its data folder. Pick a folder of its own.');
}

async function startServer(config, { onLog = log } = {}) {
  checkFolders(config);
  const db = open(config.dataDir);
  const guard = new ModelGuard({ file: path.join(config.dataDir, 'model-filter.json'), canary: config.canary, getFallback: () => config.fallback, log: onLog, ...config.guardTiming }).install();
  const app = createApp({ config, db, guard, log: onLog });
  await new Promise((resolve, reject) => {
    app.server.once('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error(`Port ${config.port} is already in use. Set another PORT in .env.`) : e));
    app.server.listen(config.port, config.host, resolve);
  });
  const { port } = app.server.address();
  // The first canary, in the background.
  app.runner.filterTarget().then((p) => p && guard.startup(p.cfg, p.model)).catch(() => {});
  return {
    ...app,
    app,
    port,
    db,
    localUrl: `http://localhost:${port}`,
    async stop() {
      await app.close();
      guard.uninstall();
      db.close();
    },
  };
}

async function main() {
  loadEnv();
  const config = readConfig();

  const reset = process.argv.indexOf('--reset-password');
  if (reset > 0) {
    const { Workspace } = require('./workspace');
    const db = open(config.dataDir);
    const user = db.get('users', 'WHERE name_key = ? AND removed_at IS NULL', String(process.argv[reset + 1] || '').toLowerCase());
    if (!user) throw new Error('No one has that name.');
    const password = require('./crypto').newInvite();
    await new Workspace({ db, config }).setPassword(user.id, password);
    console.log(`New password for ${user.name}: ${password}\nThey can change it under Keys & people.`);
    db.close();
    return;
  }

  const s = await startServer(config);
  let tunnel = null;
  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    if (tunnel) tunnel.close();
    await s.stop();
    process.exit(code);
  };
  process.on('SIGINT', () => stop());
  process.on('SIGTERM', () => stop());

  if (config.tunnel) {
    log('Opening a secure address with cloudflared...');
    tunnel = openTunnel({
      port: s.port,
      dataDir: config.dataDir,
      onExit: () => {
        if (!stopping) log('The tunnel closed, so only this computer can reach the workspace. Restart the server to open a new one.');
      },
    });
    try {
      s.app.publicUrl = await tunnel.ready;
    } catch (e) {
      log(`No tunnel: ${e.message}`);
    }
  }

  const lines = ['', '  Kuro Code shared workspace is running', '', `  On this computer:  ${s.localUrl}`];
  if (s.app.publicUrl) lines.push(`  From anywhere:     ${s.app.publicUrl}`);
  if (s.workspace.activeCount() === 0) {
    const inv = s.workspace.createInvite();
    lines.push('', '  No one has joined yet. Open this to create your account (works once):', `  ${s.app.publicUrl || s.localUrl}/#invite=${inv.code}`);
  }
  if (!s.app.publicUrl) lines.push('', '  To reach it from another network, see "Connect from different networks" in server/README.md.');
  console.log(`${lines.join('\n')}\n`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`Could not start: ${redact(e.message)}`);
    process.exit(1);
  });
}

module.exports = { startServer };
