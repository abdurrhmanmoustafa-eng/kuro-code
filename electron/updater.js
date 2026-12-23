'use strict';
// Auto-update from the GitHub releases named in package.json "build.publish". The installed app
// checks shortly after launch, every half hour and when its window is used again, and downloads a new
// version in the background. The Update button then does the rest: Kuro Code closes, the installer runs
// without its window, and Kuro Code opens again. Nothing is installed without a click.
const { autoUpdater } = require('electron-updater');

const EVERY_MS = 30 * 60 * 1000;
const FOCUS_MS = 10 * 60 * 1000; // coming back to the window checks again after this long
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
  autoUpdater.autoInstallOnAppQuit = false;
  // Looking again never takes away an update that is already downloaded.
  const waiting = () => state.state === 'ready';
  autoUpdater.on('checking-for-update', () => waiting() || set({ state: 'checking' }));
  autoUpdater.on('update-not-available', () => waiting() || set({ state: 'latest', checkedAt: Date.now() }));
  autoUpdater.on('update-available', (info) => (waiting() && state.version === info.version) || set({ state: 'downloading', version: info.version, percent: 0 }));
  autoUpdater.on('download-progress', (p) => waiting() || set({ ...state, state: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (info) => set({ state: 'ready', version: info.version }));
  autoUpdater.on('error', (e) => waiting() || set({ state: 'error', message: String((e && e.message) || e).split('\n')[0].slice(0, 200) }));
  let last = Date.now();
  const check = () => {
    // A downloaded update keeps its button; a newer one that comes out meanwhile takes its place.
    if (['checking', 'downloading'].includes(state.state)) return;
    last = Date.now();
    autoUpdater.checkForUpdates().catch(() => {});
  };
  setTimeout(check, 8000);
  setInterval(check, EVERY_MS);
  app.on('browser-window-focus', () => Date.now() - last > FOCUS_MS && check());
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
    if (!enabled || state.state === 'ready' || state.state === 'downloading') return state;
    await autoUpdater.checkForUpdates().catch(() => {});
    return state;
  });
  h('update:install', () => {
    if (state.state === 'ready') setImmediate(() => autoUpdater.quitAndInstall(true, true));
    return true;
  });
}

module.exports = { init, register, probe };
