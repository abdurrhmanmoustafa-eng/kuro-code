'use strict';
// Encryption for saved API keys, password hashing, and sign-in tokens.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// The key that encrypts saved API keys: ENCRYPTION_KEY, or one made on the first start and kept
// beside the database.
function masterKey({ encryptionKey, dataDir }) {
  if (encryptionKey) {
    if (encryptionKey.length < 24) throw new Error('ENCRYPTION_KEY is too short. Make one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
    return crypto.scryptSync(encryptionKey, 'k3-labs-workspace', 32);
  }
  const file = path.join(dataDir, 'secret.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  if (key.length !== 32) throw new Error('data/secret.key is damaged. Restore it from a backup, or delete it and save your API keys again.');
  return key;
}

// `owner` is mixed in, so one person's stored key cannot be moved to another row and used.
function encrypt(key, text, owner) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(owner));
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

function decrypt(key, stored, owner) {
  const [v, iv, tag, data] = String(stored).split(':');
  try {
    if (v !== 'v1') throw new Error('unknown version');
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'), { authTagLength: 16 }).setAAD(Buffer.from(owner)).setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch {
    throw new Error('This API key was saved with a different ENCRYPTION_KEY. Save it again.');
  }
}

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const scrypt = (password, salt) => new Promise((resolve, reject) => crypto.scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (e, k) => (e ? reject(e) : resolve(k))));

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt:${salt.toString('base64')}:${(await scrypt(password, salt)).toString('base64')}`;
}

// With no stored hash it still does the work, so a wrong name takes as long as a wrong password.
async function checkPassword(password, stored) {
  const [, salt, hash] = String(stored || `scrypt:${Buffer.alloc(16).toString('base64')}:${Buffer.alloc(32).toString('base64')}`).split(':');
  const got = await scrypt(String(password || ''), Buffer.from(salt, 'base64'));
  return crypto.timingSafeEqual(got, Buffer.from(hash, 'base64')) && !!stored;
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
const newId = () => crypto.randomUUID();

// Easy to read out loud: no 0/O or 1/I. 80 bits.
function newInvite() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const c = [...crypto.randomBytes(16)].map((b) => abc[b % 32]).join('');
  return c.match(/.{4}/g).join('-');
}
const cleanInvite = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

module.exports = { masterKey, encrypt, decrypt, hashPassword, checkPassword, sha256, newToken, newId, newInvite, cleanInvite };
