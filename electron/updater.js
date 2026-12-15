'use strict';
// Auto-update from the GitHub releases named in package.json "build.publish". The installed app
// checks shortly after launch and every few hours, downloads a new version in the background, and
// installs it on quit - or right away when the user clicks Restart.
const { autoUpdater } = require('electron-updater');

const HOURS = 4;
let state = { state: 'idle' };
let send = () => {};
let enabled = false;

function set(next) {
  state = next;
  send('update:status', state);
}

function init({ app, emit, selftest }) {
  send = emit;
  // Only an installed build can update itself; dev runs and self-tests skip it.
  enabled = app.isPackaged && !selftest;
  if (!enabled) {
    state = { state: 'disabled', reason: app.isPackaged ? 'self-test' : 'development build' };
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => set({ state: 'checking' }));
  autoUpdater.on('update-not-available', () => set({ state: 'latest', checkedAt: Date.now() }));
  autoUpdater.on('update-available', (info) => set({ state: 'downloading', version: info.version, percent: 0 }));
  autoUpdater.on('download-progress', (p) => set({ ...state, state: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => set({ state: 'ready', version: info.version }));
  autoUpdater.on('error', (e) => set({ state: 'error', message: String((e && e.message) || e).split('\n')[0].slice(0, 200) }));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 8000);
  setInterval(check, HOURS * 3600 * 1000);
}

// Release check without any window: K3_UPDATE_PROBE=<file> makes an installed build look for an
// update, download it and verify its checksum, write what happened to <file>, then quit.
async function probe(app, file) {
  const fs = require('fs');
  const out = { current: app.getVersion() };
  try {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    const r = await autoUpdater.checkForUpdates();
    out.latest = r && r.updateInfo ? r.updateInfo.version : null;
    out.files = r && r.updateInfo ? r.updateInfo.files.map((f) => f.url) : [];
    if (r && r.isUpdateAvailable) {
      const paths = await autoUpdater.downloadUpdate();
      out.downloaded = paths;
      out.verified = true;
    }
  } catch (e) {
    out.error = String((e && e.message) || e).split('\n')[0];
  }
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  app.exit(0);
}

function register(h) {
  h('update:status', () => state);
  h('update:check', async () => {
    if (!enabled) return state;
    await autoUpdater.checkForUpdates().catch(() => {});
    return state;
  });
  h('update:install', () => {
    if (state.state === 'ready') setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return true;
  });
}

module.exports = { init, register, probe };
