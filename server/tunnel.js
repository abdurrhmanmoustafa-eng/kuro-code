'use strict';
// TUNNEL=cloudflared: a temporary https address for this server from Cloudflare, with no account, no
// router settings and no open ports. The address changes at every start; server/README.md has the
// permanent options.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function openTunnel({ port, dataDir, onExit }) {
  // An empty settings file, so a tunnel you already use for something else is left alone.
  const settings = path.join(dataDir, 'cloudflared.yml');
  fs.writeFileSync(settings, '');
  const child = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--config', settings, '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('cloudflared gave no address within 45 seconds.')), 45000);
    let seen = '';
    let url = null;
    const read = (chunk) => {
      seen = (seen + chunk).slice(-8000);
      const m = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(seen);
      if (m) url = m[0];
      if (url && /Registered tunnel connection/i.test(seen)) {
        clearTimeout(timer);
        resolve(url);
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error('cloudflared is not installed. Get it from https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/ and start again.') : e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`cloudflared stopped (code ${code}).`));
      if (onExit) onExit(code);
    });
  });
  return { ready, close: () => child.kill() };
}

module.exports = { openTunnel };
