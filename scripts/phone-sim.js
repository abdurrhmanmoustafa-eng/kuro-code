'use strict';
// A stand-in for the iPhone app, to try the phone self-check on the PC before using a real phone.
// It pairs with a pairing link the way the app does (pinned certificate, one-time code), then opens
// a phone-sized window with the same native hooks the app gives the page.
//   npx electron scripts/phone-sim.js "<k3labs://pair?... link>"
const { app, BrowserWindow, session, ipcMain } = require('electron');
const https = require('https');
const crypto = require('crypto');
const path = require('path');

const link = new URL(process.argv.find((a) => a.startsWith('k3labs://')));
const q = link.searchParams;
const host = q.get('h').split(',')[0];
const port = Number(q.get('p'));
const fp = q.get('f');

function post(p, body, token) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const r = https.request({ host, port, path: p, method: 'POST', agent: false, rejectUnauthorized: false, headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      const got = crypto.createHash('sha256').update(res.socket.getPeerCertificate().raw).digest('hex');
      if (got !== fp) return reject(new Error('certificate mismatch'));
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')));
      return undefined;
    });
    r.on('error', reject);
    r.end(data);
  });
}

app.whenReady().then(async () => {
  const paired = await post('/api/pair', { code: q.get('c'), name: 'Simulated iPhone', model: 'iPhone' });
  if (!paired.token) throw new Error(`pairing failed: ${JSON.stringify(paired)}`);
  console.log(`[sim] paired with ${paired.pcName}`);
  const token = paired.token;
  const ses = session.fromPartition('k3-phone-sim');
  const fpB64 = Buffer.from(fp, 'hex').toString('base64');
  ses.setCertificateVerifyProc((req, cb) => cb(req.certificate.fingerprint === `sha256/${fpB64}` ? 0 : -2));
  const win = new BrowserWindow({
    width: 390,
    height: 844,
    useContentSize: true,
    title: 'Simulated iPhone',
    webPreferences: { session: ses, contextIsolation: true, sandbox: false, preload: path.join(__dirname, 'phone-sim-preload.js'), additionalArguments: [`--k3-remote=${encodeURIComponent(JSON.stringify({ token, selfcheck: true, pcName: paired.pcName }))}`] },
  });
  win.webContents.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 K3LabsApp/1.3');
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 3) console.log(`[sim] page error: ${e.message}`);
  });
  ipcMain.on('k3-native', async (_e, msg) => {
    if (msg.type === 'snapshot') {
      const img = await win.webContents.capturePage();
      await post('/api/report', { label: msg.label, png: img.toPNG().toString('base64') }, token).catch(() => {});
      win.webContents.executeJavaScript(`window.__k3SnapDone && window.__k3SnapDone(${JSON.stringify(msg.label)})`);
    } else if (msg.type === 'native') {
      await post('/api/report', { label: msg.label, data: { system: 'simulated', notifications: 'n/a' } }, token).catch(() => {});
    } else if (msg.type === 'notify') {
      console.log(`[sim] notification: ${msg.note.kind} - ${msg.note.text}`);
      await post('/api/report', { label: `notify-${msg.note.kind}`, data: { posted: true, permission: 'simulated', text: msg.note.text } }, token).catch(() => {});
    } else if (msg.type !== 'connection' && msg.type !== 'ready') {
      console.log(`[sim] ${JSON.stringify(msg)}`);
    }
  });
  win.webContents.on('dom-ready', () => {
    win.webContents.executeJavaScript("(function(){var s=document.createElement('script');s.src='/selfcheck.js?'+Date.now();document.head.appendChild(s);})();");
  });
  await win.loadURL(`https://${host}:${port}/`);
});
