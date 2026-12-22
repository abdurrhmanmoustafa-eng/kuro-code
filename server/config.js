'use strict';
// Reads .env (if there is one) and the environment. Every setting has a working default, so an
// empty .env is fine for trying it on one computer.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function loadEnv(file = path.join(ROOT, '.env')) {
  if (fs.existsSync(file)) process.loadEnvFile(file); // never replaces variables that are already set
}

const yes = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());
const num = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);

function readConfig(env = process.env) {
  const publicUrl = String(env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (publicUrl && !/^https?:\/\//i.test(publicUrl)) throw new Error('PUBLIC_URL must start with https:// (or http:// for a test on one computer).');
  const canary = String(env.CANARY || 'auto').trim().toLowerCase();
  if (!['auto', 'always', 'off'].includes(canary)) throw new Error('CANARY must be auto, always or off.');
  const tunnel = String(env.TUNNEL || '').trim().toLowerCase();
  if (tunnel && tunnel !== 'cloudflared') throw new Error('TUNNEL must be empty or cloudflared.');
  const dataDir = path.resolve(ROOT, env.DATA_DIR || 'data');
  return {
    port: env.PORT === '0' ? 0 : num(env.PORT, 4747),
    host: String(env.HOST || '127.0.0.1').trim(),
    publicUrl,
    tunnel,
    dataDir,
    filesDir: env.SHARED_FOLDER ? path.resolve(ROOT, env.SHARED_FOLDER) : path.join(dataDir, 'files'),
    encryptionKey: String(env.ENCRYPTION_KEY || '').trim(),
    maxUsers: num(env.MAX_USERS, 2),
    allowHttp: yes(env.ALLOW_HTTP),
    allowPrivateUrls: yes(env.ALLOW_PRIVATE_URLS),
    canary,
    fallback: {
      baseURL: String(env.FALLBACK_BASE_URL || '').trim(),
      apiKey: String(env.FALLBACK_API_KEY || '').trim(),
      model: String(env.FALLBACK_MODEL || '').trim(),
      api: String(env.FALLBACK_API || '').trim(),
    },
    webDir: path.join(ROOT, 'dist'),
  };
}

module.exports = { loadEnv, readConfig, ROOT };
