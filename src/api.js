// Thin wrapper around the preload bridge.
const bridge = window.k3;

export const api = {
  invoke: (channel, ...args) => bridge.invoke(channel, ...args),
  on: (channel, cb) => bridge.on(channel, cb),
  pathForFile: (file) => bridge.pathForFile(file),
  platform: bridge ? bridge.platform : 'win32',
  remote: !!(bridge && bridge.remote), // running in the iPhone app, talking to the PC over the network
};

export function errMsg(e) {
  const m = String((e && e.message) || e || 'Unknown error');
  return m.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}
