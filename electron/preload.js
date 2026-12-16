'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'app:info', 'settings:get', 'settings:set', 'keys:status', 'keys:set', 'providers:list', 'models:list', 'provider:test',
  'dialog:openFolder', 'dialog:openFiles', 'project:remember', 'attachments:fromPaths', 'attachments:fromData',
  'sessions:list', 'sessions:load', 'sessions:delete', 'sessions:rename', 'sessions:update',
  'agent:send', 'agent:queue', 'agent:btw', 'agent:stop', 'session:rewind', 'session:rewindInfo', 'usage:summary', 'memory:get', 'memory:set', 'agent:respond', 'agent:compact', 'voice:transcribe', 'voice:speak',
  'skills:list', 'skills:create', 'commands:list', 'agents:list',
  'plugins:list', 'plugins:toggle', 'plugins:installFolder', 'plugins:installGit', 'plugins:create', 'plugins:remove',
  'mcp:status', 'mcp:setServers', 'mcp:trustProject', 'mcp:reconnect',
  'shell:openPath', 'shell:openExternal', 'shell:showItem', 'util:contextWindow',
  'update:status', 'update:check', 'update:install',
  'shells:list', 'shells:kill', 'project:info',
  'browser:state', 'browser:layout', 'browser:control', 'browser:navigate', 'browser:nav', 'browser:open', 'browser:close',
]);
const EVENTS = new Set(['agent:event', 'mcp:changed', 'selftest', 'update:status', 'sessions:changed', 'browser:state']);

contextBridge.exposeInMainWorld('k3', {
  invoke: (channel, ...args) => (INVOKE.has(channel) ? ipcRenderer.invoke(channel, ...args) : Promise.reject(new Error(`Blocked channel ${channel}`))),
  on: (channel, cb) => {
    if (!EVENTS.has(channel)) return () => {};
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  platform: process.platform,
});
