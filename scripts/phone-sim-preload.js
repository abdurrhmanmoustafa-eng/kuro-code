'use strict';
// The native hooks the iPhone app gives the page (window.webkit.messageHandlers.k3 and
// window.__K3_REMOTE), for scripts/phone-sim.js.
const { contextBridge, ipcRenderer } = require('electron');

const arg = process.argv.find((a) => a.startsWith('--k3-remote='));
const cfg = arg ? JSON.parse(decodeURIComponent(arg.slice('--k3-remote='.length))) : {};
contextBridge.exposeInMainWorld('__K3_REMOTE', cfg);
contextBridge.exposeInMainWorld('webkit', {
  messageHandlers: {
    k3: { postMessage: (msg) => ipcRenderer.send('k3-native', msg) },
  },
});
