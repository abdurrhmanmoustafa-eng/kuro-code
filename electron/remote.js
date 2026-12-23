'use strict';
// Phone access: a small HTTPS server the Kuro Code iPhone app connects to.
//
// - It serves the same interface the desktop window shows, plus a bridge script that turns the
//   desktop's window.k3.invoke / on calls into HTTPS requests and a live event stream.
// - Traffic is encrypted with a certificate made on this PC. The phone learns its fingerprint from
//   the pairing QR code and refuses any other certificate, so nobody on the network can listen in
//   or pretend to be this PC.
// - A phone pairs once with a one-time code (good for 10 minutes) and then holds its own token.
//   Only a hash of each token is kept here, and any phone can be removed from Settings → Phone.
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_BODY = 48 * 1024 * 1024; // attachments arrive base64-encoded (25 MB files)
const REPLAY_COUNT = 4000; // events kept so a phone that drops off briefly can catch up
const REPLAY_BYTES = 32 * 1024 * 1024;
const PAIR_TTL = 10 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// ------------------------------------------------------------ a self-signed certificate, no dependencies
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  while (n) {
    b.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const derInt = (buf) => tlv(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
function oid(s) {
  const a = s.split('.').map(Number);
  const out = [40 * a[0] + a[1]];
  for (const n of a.slice(2)) {
    const st = [n & 0x7f];
    let v = n >> 7;
    while (v) {
      st.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...st);
  }
  return tlv(0x06, Buffer.from(out));
}
const utcTime = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
const pem = (label, der) => `-----BEGIN ${label}-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END ${label}-----\n`;

function makeCertificate(commonName) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const sigAlg = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const name = seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(commonName)))));
  const now = Date.now();
  const tbs = seq(
    tlv(0xa0, derInt(Buffer.from([2]))), // v3
    derInt(crypto.randomBytes(16)),
    sigAlg,
    name,
    seq(utcTime(new Date(now - 24 * 3600e3)), utcTime(new Date(now + 3650 * 24 * 3600e3))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const sig = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: pem('CERTIFICATE', der) };
}

function fingerprintOf(certPem) {
  const b64 = certPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return crypto.createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex');
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// Binary data crosses JSON as { __b64: '...' }.
function encodeBinary(v) {
  if (v == null || typeof v !== 'object') return v;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __b64: Buffer.from(v).toString('base64') };
  if (v instanceof ArrayBuffer) return { __b64: Buffer.from(v).toString('base64') };
  if (Array.isArray(v)) return v.map(encodeBinary);
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = encodeBinary(x);
  return out;
}
function decodeBinary(v) {
  if (v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decodeBinary);
  if (typeof v.__b64 === 'string' && Object.keys(v).length === 1) return Buffer.from(v.__b64, 'base64');
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = decodeBinary(x);
  return out;
}

// The addresses a phone might reach this PC on: home Wi-Fi first, then Tailscale-style VPNs.
function addresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|VirtualBox|VMware|Loopback|WSL|Hyper-V|docker|vmnet|utun/i.test(name)) continue;
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const [x, y] = a.address.split('.').map(Number);
      const rank = x === 192 && y === 168 ? 0 : x === 10 ? 1 : x === 172 && y >= 16 && y < 32 ? 2 : x === 100 && y >= 64 && y < 128 ? 3 : 4;
      out.push({ address: a.address, name, rank });
    }
  }
  return out.sort((a, b) => a.rank - b.rank).map((a) => a.address);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };

class RemoteServer {
  /**
   * @param {object} o
   * @param {string} o.dir            where the certificate, paired phones and reports are kept
   * @param {string} o.staticDir      the built interface (dist/)
   * @param {string} o.bridgeFile     remote-bridge.js
   * @param {(channel: string, args: any[], device: object) => any} o.invoke
   * @param {(channel: string) => boolean} o.allow
   * @param {(after: number) => object} o.status   recent finished runs and waiting approvals
   * @param {() => void} [o.onChange]  paired phones or server state changed
   * @param {(line: string) => void} [o.log]
   */
  constructor(o) {
    this.o = o;
    this.server = null;
    this.port = 0;
    this.error = null;
    this.clients = new Set();
    this.replay = [];
    this.replayBytes = 0;
    this.seq = 0;
    this.boot = crypto.randomBytes(4).toString('hex');
    // long polls waiting for the next event, and when each phone last polled
    this.waiters = new Set();
    this.pollSeen = new Map();
    this.pairing = null; // { code, expires }
    this.failures = [];
    this.lastSeenSave = 0;
    fs.mkdirSync(o.dir, { recursive: true });
  }

  log(line) {
    if (this.o.log) this.o.log(line);
  }

  changed() {
    if (this.o.onChange) this.o.onChange();
  }

  // ---------------------------------------------------------------- identity and phones
  identity() {
    if (this.id) return this.id;
    const kf = path.join(this.o.dir, 'key.pem');
    const cf = path.join(this.o.dir, 'cert.pem');
    let key;
    let cert;
    try {
      key = fs.readFileSync(kf, 'utf8');
      cert = fs.readFileSync(cf, 'utf8');
      new crypto.X509Certificate(cert); // eslint-disable-line no-new
    } catch {
      ({ key, cert } = makeCertificate(`Kuro Code on ${os.hostname()}`));
      fs.writeFileSync(kf, key, { mode: 0o600 });
      fs.writeFileSync(cf, cert);
    }
    this.id = { key, cert, fingerprint: fingerprintOf(cert) };
    return this.id;
  }

  get devicesFile() {
    return path.join(this.o.dir, 'devices.json');
  }

  devices() {
    if (!this._devices) {
      try {
        this._devices = JSON.parse(fs.readFileSync(this.devicesFile, 'utf8'));
      } catch {
        this._devices = [];
      }
    }
    return this._devices;
  }

  saveDevices() {
    fs.writeFileSync(this.devicesFile, JSON.stringify(this.devices(), null, 2));
  }

  revoke(id) {
    this._devices = this.devices().filter((d) => d.id !== id);
    this.saveDevices();
    for (const c of [...this.clients]) {
      if (c.device.id === id) {
        try {
          c.res.end();
        } catch {
          /* already closed */
        }
        this.clients.delete(c);
      }
    }
    for (const w of [...this.waiters]) {
      if (w.device.id === id) {
        this.waiters.delete(w);
        clearTimeout(w.timer);
        send(w.res, 401, { ok: false, error: 'This phone was removed.' });
      }
    }
    this.pollSeen.delete(id);
    this.changed();
  }

  // A one-time code, shown on the PC as a QR code the phone scans.
  newPairing() {
    let code = '';
    const bytes = crypto.randomBytes(8);
    for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    this.pairing = { code, expires: Date.now() + PAIR_TTL };
    this.changed();
    return this.pairingInfo();
  }

  pairingInfo() {
    if (!this.pairing || this.pairing.expires < Date.now()) return null;
    const hosts = addresses();
    const q = new URLSearchParams({ v: '1', h: hosts.join(','), p: String(this.port), c: this.pairing.code, f: this.identity().fingerprint, n: os.hostname() });
    return { code: this.pairing.code, expires: this.pairing.expires, link: `k3labs://pair?${q.toString()}`, hosts, port: this.port };
  }

  info() {
    return {
      running: !!this.server,
      port: this.port,
      error: this.error,
      addresses: addresses(),
      fingerprint: this.server ? this.identity().fingerprint : null,
      connected: [...new Set([...[...this.clients].map((c) => c.device.id), ...[...this.pollSeen].filter(([, t]) => Date.now() - t < 40000).map(([id]) => id)])],
      devices: this.devices().map(({ tokenHash, ...d }) => d),
      pairing: this.pairingInfo(),
    };
  }

  // ---------------------------------------------------------------- server
  async start(port) {
    if (this.server && this.port === port) return this.info();
    await this.stop();
    const { key, cert } = this.identity();
    const server = https.createServer({ key, cert, minVersion: 'TLSv1.2' }, (req, res) => {
      this.handle(req, res).catch((e) => {
        this.log(`request failed: ${e.message}`);
        if (!res.headersSent) send(res, 500, { ok: false, error: 'Something went wrong on the PC.' });
        else res.end();
      });
    });
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 70000;
    server.requestTimeout = 0; // the event stream stays open
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (e) {
      this.error = e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Pick another port.` : e.message;
      this.changed();
      throw new Error(this.error);
    }
    server.on('error', (e) => this.log(`server error: ${e.message}`));
    this.server = server;
    this.port = server.address().port;
    this.error = null;
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) c.res.write(': ping\n\n');
    }, 15000);
    this.log(`listening on port ${this.port}`);
    this.changed();
    return this.info();
  }

  async stop() {
    clearInterval(this.heartbeat);
    for (const c of this.clients) {
      try {
        c.res.end();
      } catch {
        /* closed */
      }
    }
    this.clients.clear();
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      try {
        send(w.res, 503, { ok: false, error: 'Stopped' });
      } catch {
        /* closed */
      }
    }
    this.waiters.clear();
    const s = this.server;
    this.server = null;
    if (s) {
      await new Promise((r) => {
        s.close(() => r());
        if (s.closeAllConnections) s.closeAllConnections();
      });
      this.changed();
    }
  }

  // Every event the desktop window gets also goes to connected phones, and is kept for a while so a
  // phone that was asleep for a moment can catch up instead of reloading.
  broadcast(channel, payload) {
    if (!this.server) return;
    const seq = ++this.seq;
    const msg = JSON.stringify({ c: channel, p: encodeBinary(payload) });
    this.replay.push({ seq, msg });
    this.replayBytes += msg.length;
    while (this.replay.length > REPLAY_COUNT || this.replayBytes > REPLAY_BYTES) this.replayBytes -= this.replay.shift().msg.length;
    const line = sseLine(this.boot, seq, msg);
    for (const c of this.clients) c.res.write(line);
    // answer waiting long polls, a few events at a time rather than one request per text chunk
    if (this.waiters.size && !this.pollFlush) {
      this.pollFlush = setTimeout(() => {
        this.pollFlush = null;
        for (const w of [...this.waiters]) this.answerPoll(w);
      }, 40);
    }
  }

  auth(req) {
    const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const h = Buffer.from(sha256(m[1]));
    const d = this.devices().find((x) => x.tokenHash && x.tokenHash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.tokenHash), h));
    if (!d) return null;
    d.lastSeen = Date.now();
    if (Date.now() - this.lastSeenSave > 60000) {
      this.lastSeenSave = Date.now();
      this.saveDevices();
    }
    return d;
  }

  async handle(req, res) {
    const url = new URL(req.url, 'https://k3.local');
    const p = url.pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (p === '/health') return send(res, 200, { ok: true, app: 'k3labs', v: 1 });

    if (p === '/api/pair' && req.method === 'POST') return this.pair(req, res);

    if (p.startsWith('/api/')) {
      const device = this.auth(req);
      if (!device) return send(res, 401, { ok: false, error: 'This phone is not paired with this PC any more. Pair it again from Settings → Phone on the PC.' });
      if (p === '/api/events' && req.method === 'GET') return this.events(req, res, device);
      if (p === '/api/poll' && req.method === 'GET') return this.poll(req, res, device, url);
      if (p === '/api/invoke' && req.method === 'POST') {
        const body = await readJson(req);
        const channel = String(body.channel || '');
        if (!this.o.allow(channel)) return send(res, 403, { ok: false, error: `The phone app can't use ${channel}.` });
        try {
          const result = await this.o.invoke(channel, decodeBinary(Array.isArray(body.args) ? body.args : []), device);
          return send(res, 200, { ok: true, result: encodeBinary(result === undefined ? null : result) });
        } catch (e) {
          return send(res, 200, { ok: false, error: String((e && e.message) || e) });
        }
      }
      if (p === '/api/status' && req.method === 'GET') return send(res, 200, { ok: true, ...this.o.status(Number(url.searchParams.get('after')) || 0) });
      if (p === '/api/report' && req.method === 'POST' && this.o.acceptReports) {
        const body = await readJson(req, 24 * 1024 * 1024);
        const dir = path.join(this.o.dir, 'reports');
        fs.mkdirSync(dir, { recursive: true });
        const label = String(body.label || 'report').replace(/[^\w.-]+/g, '-').slice(0, 60);
        if (body.png) fs.writeFileSync(path.join(dir, `${label}.png`), Buffer.from(String(body.png), 'base64'));
        if (body.data !== undefined) fs.writeFileSync(path.join(dir, `${label}.json`), JSON.stringify(body.data, null, 2));
        this.log(`report ${label}`);
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { ok: false, error: 'Not found' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { ok: false });
    return this.serveStatic(p, res);
  }

  async pair(req, res) {
    const now = Date.now();
    this.failures = this.failures.filter((t) => now - t < 10 * 60 * 1000);
    if (this.failures.length >= 8) return send(res, 429, { ok: false, error: 'Too many wrong codes. Wait a few minutes and make a new code on the PC.' });
    const body = await readJson(req, 64 * 1024);
    const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const want = this.pairing && this.pairing.expires > now ? this.pairing.code : null;
    const ok = want && code.length === want.length && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(want));
    if (!ok) {
      this.failures.push(now);
      return send(res, 403, { ok: false, error: want ? 'That pairing code is wrong or has expired. Make a new one on the PC.' : 'Pairing is not open. Make a new code in Settings → Phone on the PC.' });
    }
    this.pairing = null; // one use only
    const token = crypto.randomBytes(32).toString('base64url');
    const device = { id: crypto.randomUUID(), name: String(body.name || 'iPhone').slice(0, 60), model: String(body.model || '').slice(0, 60), tokenHash: sha256(token), created: now, lastSeen: now };
    this.devices().push(device);
    this.saveDevices();
    this.log(`paired ${device.name}`);
    this.changed();
    return send(res, 200, { ok: true, token, deviceId: device.id, pcName: os.hostname() });
  }

  events(req, res, device) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    if (res.socket) {
      res.socket.setNoDelay(true);
      res.socket.setKeepAlive(true, 20000);
    }
    const last = String(req.headers['last-event-id'] || '');
    const [boot, n] = last.split('.');
    const since = Number(n);
    const first = this.replay.length ? this.replay[0].seq : this.seq + 1;
    let resumed = false;
    if (boot === this.boot && Number.isFinite(since) && since >= first - 1 && since <= this.seq) {
      for (const e of this.replay) if (e.seq > since) res.write(sseLine(this.boot, e.seq, e.msg));
      resumed = true;
    }
    // A fresh start, or too much was missed: the phone reloads what it shows.
    if (!resumed) res.write(`id: ${this.boot}.${this.seq}\ndata: ${JSON.stringify({ c: 'remote:reset', p: { boot: this.boot } })}\n\n`);
    // something at once, so the phone can tell a stream held back by a proxy from a quiet one
    else res.write(': hello\n\n');
    const client = { res, device };
    this.clients.add(client);
    this.changed();
    const done = () => {
      if (this.clients.delete(client)) this.changed();
    };
    req.on('close', done);
    res.on('error', done);
  }

  // The same events as /api/events, for when a stream can't get through: each request returns what
  // happened after `last`, or waits up to 25 seconds for something to happen.
  poll(req, res, device, url) {
    const fresh = !this.pollSeen.has(device.id) || Date.now() - this.pollSeen.get(device.id) > 40000;
    this.pollSeen.set(device.id, Date.now());
    if (fresh) this.changed();
    const [boot, n] = String(url.searchParams.get('last') || '').split('.');
    const since = Number(n);
    const first = this.replay.length ? this.replay[0].seq : this.seq + 1;
    if (boot !== this.boot || !Number.isFinite(since) || since < first - 1 || since > this.seq) {
      return send(res, 200, { ok: true, reset: true, boot: this.boot, last: `${this.boot}.${this.seq}` });
    }
    const w = { res, device, since, timer: null };
    if (since < this.seq) return this.answerPoll(w, true);
    w.timer = setTimeout(() => this.answerPoll(w), 25000);
    this.waiters.add(w);
    req.on('close', () => {
      clearTimeout(w.timer);
      this.waiters.delete(w);
    });
    return undefined;
  }

  answerPoll(w, direct = false) {
    if (!direct && !this.waiters.delete(w)) return;
    clearTimeout(w.timer);
    this.pollSeen.set(w.device.id, Date.now());
    const msgs = [];
    for (const e of this.replay) if (e.seq > w.since) msgs.push(e.msg);
    w.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    w.res.end(`{"ok":true,"last":${JSON.stringify(`${this.boot}.${this.seq}`)},"events":[${msgs.join(',')}]}`);
  }

  serveStatic(p, res) {
    const root = this.o.staticDir;
    let rel = decodeURIComponent(p);
    if (rel === '/' || rel === '') rel = '/index.html';
    // the on-phone self-check script, only while a phone test run is going
    if (rel === '/selfcheck.js' && this.o.acceptReports && this.o.selfcheckFile) {
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(this.o.selfcheckFile));
    }
    if (rel === '/remote-bridge.js') {
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(this.o.bridgeFile));
    }
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(path.normalize(root + path.sep))) return send(res, 404, { ok: false });
    let data;
    try {
      data = fs.readFileSync(file);
    } catch {
      return send(res, 404, { ok: false });
    }
    const ext = path.extname(file).toLowerCase();
    if (ext === '.html') {
      const html = data
        .toString('utf8')
        .replace('<head>', '<head>\n    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />\n    <meta name="apple-mobile-web-app-capable" content="yes" />\n    <script src="/remote-bridge.js"></script>');
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      return res.end(html);
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': /[-.][A-Za-z0-9_-]{8}\.(js|css|woff2?)$/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache' });
    return res.end(data);
  }
}

function sseLine(boot, seq, msg) {
  return `id: ${boot}.${seq}\ndata: ${msg}\n\n`;
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

module.exports = { RemoteServer, makeCertificate, fingerprintOf, addresses, encodeBinary, decodeBinary };
