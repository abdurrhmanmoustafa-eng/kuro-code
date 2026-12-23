'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'app:info', 'settings:get', 'settings:set', 'keys:status', 'keys:set', 'providers:list', 'models:list', 'provider:test',
  'dialog:openFolder', 'dialog:openFiles', 'project:remember', 'attachments:fromPaths', 'attachments:fromData',
  'sessions:list', 'sessions:load', 'sessions:delete', 'sessions:rename', 'sessions:update', 'sessions:fork', 'images:get', 'schedules:list', 'schedules:describe', 'schedules:save', 'schedules:toggle', 'schedules:delete', 'schedules:runNow', 'telemetry:status', 'telemetry:test',
  'agent:send', 'agent:queue', 'agent:btw', 'agent:stop', 'agent:cancelTool', 'agent:tasks', 'lsp:status', 'lsp:stopAll', 'git:status', 'git:diff', 'git:stage', 'git:unstage', 'git:commit', 'git:push', 'git:log', 'git:worktrees', 'git:worktreeCreate', 'git:worktreeRemove', 'agent:stopTask', 'agent:resume', 'session:rewind', 'session:rewindInfo', 'usage:summary', 'memory:get', 'memory:set', 'agent:respond', 'agent:compact',
  'context:inspect', 'voice:transcribe', 'voice:speak',
  'skills:list', 'skills:create', 'commands:list', 'agents:list', 'agents:save', 'agents:remove',
  'plugins:list', 'plugins:toggle', 'plugins:installFolder', 'plugins:installGit', 'plugins:create', 'plugins:remove',
  'mcp:status', 'mcp:setServers', 'mcp:trustProject', 'mcp:reconnect',
  'shell:openPath', 'shell:openExternal', 'shell:showItem', 'util:contextWindow',
  'update:status', 'update:check', 'update:install',
  'shells:list', 'shells:kill', 'project:info',
  'permissions:get', 'permissions:set', 'permissions:removeSaved', 'permissions:history', 'permissions:check', 'project:trust',
  'hooks:list', 'hooks:setUser', 'hooks:history',
  'browser:state', 'browser:layout', 'browser:control', 'browser:navigate', 'browser:nav', 'browser:open', 'browser:close',
  'remote:info', 'remote:setEnabled', 'remote:pair', 'remote:revoke',
  'voice:engine', 'voice:install', 'voice:cancel', 'voice:uninstall',
  'guard:status', 'guard:check', 'guard:settings', 'guard:save',
  'claude:status', 'claude:import',
  'team:status', 'team:shareSessions', 'team:shareKey', 'team:folder', 'team:enter', 'team:call', 'team:share', 'team:download',
]);
const EVENTS = new Set(['agent:event', 'mcp:changed', 'selftest', 'update:status', 'sessions:changed', 'browser:state', 'remote:changed', 'schedules:changed', 'guard:changed', 'team:event', 'team:state', 'voice:engine', 'theme:changed', 'claude:changed', 'team:key']);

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
