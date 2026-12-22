'use strict';
// The shared workspace: people, saved API keys, workflows, and the activity feed that doubles as the
// audit trail. Running things is in runner.js; HTTP and WebSockets are in app.js.
const { EventEmitter } = require('events');
const { PRESETS } = require('../electron/agent/providers');
const { ApiError, checkProviderUrl } = require('./net');
const secrets = require('./crypto');

const DAY = 24 * 3600 * 1000;
const SESSION_DAYS = 30;
const INVITE_DAYS = 7;
const SHARED = 'workspace'; // the owner name of the shared key

// Checks one text field from a request and returns it trimmed.
function text(value, label, { max = 200, required = true } = {}) {
  const s = value == null ? '' : typeof value === 'string' ? value.trim() : null;
  if (s === null) throw new ApiError(400, `${label} must be text.`);
  if (required && !s) throw new ApiError(400, `${label} is needed.`);
  if (s.length > max) throw new ApiError(400, `${label} is too long (${max.toLocaleString('en-US')} characters at most).`);
  return s;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

class Workspace extends EventEmitter {
  constructor({ db, config }) {
    super();
    this.db = db;
    this.config = config;
    this.key = secrets.masterKey(config);
  }

  // ---------------------------------------------------------------- activity and audit
  // Every action goes through here: one row for the audit trail, and one live update for everyone.
  record({ by = null, as = by, action, target = null, summary, result = 'ok', detail = {} }) {
    const row = { at: Date.now(), requested_by: by, executed_as: as, action, target, summary: summary.slice(0, 500), result, detail };
    row.seq = this.db.insert('activity', row);
    this.emit('activity', row);
    return row;
  }

  activity({ before, limit } = {}) {
    return this.db.all('activity', 'WHERE seq < ? ORDER BY seq DESC LIMIT ?', Number(before) || Number.MAX_SAFE_INTEGER, Math.min(500, Math.max(1, Number(limit) || 100)));
  }

  // ---------------------------------------------------------------- people
  members() {
    return this.db.all('users', 'ORDER BY created_at').map((u) => ({ id: u.id, name: u.name, role: u.role, shareKey: !!u.share_key, removed: !!u.removed_at, key: this.keyInfo(u.id) }));
  }

  user(id) {
    const u = this.db.get('users', 'WHERE id = ? AND removed_at IS NULL', String(id || ''));
    if (!u) throw new ApiError(404, 'That person is not in this workspace.');
    return u;
  }

  activeCount() {
    return this.db.all('users', 'WHERE removed_at IS NULL').length;
  }

  // A new invite replaces any unused one, so only the latest link works.
  createInvite(by = null) {
    if (by && this.activeCount() >= this.config.maxUsers) throw new ApiError(409, `This workspace is for ${plural(this.config.maxUsers, 'person').replace('persons', 'people')} and is full. Remove someone first, or raise MAX_USERS.`);
    const code = secrets.newInvite();
    const now = Date.now();
    const expiresAt = now + INVITE_DAYS * DAY;
    this.db.remove('invites', 'WHERE used_by IS NULL');
    this.db.insert('invites', { code_hash: secrets.sha256(secrets.cleanInvite(code)), role: by ? 'member' : 'owner', created_by: by, created_at: now, expires_at: expiresAt });
    if (by) this.record({ by, action: 'invite.created', summary: 'Made an invite link' });
    return { code, expiresAt };
  }

  async join({ invite, name, password }) {
    const n = text(name, 'Your name', { max: 40 });
    this.checkPasswordRules(password);
    const hash = secrets.sha256(secrets.cleanInvite(invite));
    const password_hash = await secrets.hashPassword(password);
    const user = this.db.transaction(() => {
      const inv = this.db.get('invites', 'WHERE code_hash = ?', hash);
      if (!inv || inv.used_by || inv.expires_at < Date.now()) throw new ApiError(403, 'This invite code is not valid any more. Ask for a new one.');
      if (this.activeCount() >= this.config.maxUsers) throw new ApiError(409, 'This workspace is full.');
      if (this.db.get('users', 'WHERE name_key = ?', n.toLowerCase())) throw new ApiError(409, 'That name is taken. Pick another.');
      const u = { id: secrets.newId(), name: n, name_key: n.toLowerCase(), password_hash, role: inv.role, share_key: 0, created_at: Date.now() };
      this.db.insert('users', u);
      this.db.update('invites', 'code_hash', hash, { used_by: u.id });
      return u;
    });
    this.record({ by: user.id, action: 'member.joined', target: user.id, summary: user.role === 'owner' ? 'Created the workspace' : 'Joined the workspace' });
    this.emit('members');
    return user;
  }

  checkPasswordRules(password) {
    if (typeof password !== 'string' || password.length < 10) throw new ApiError(400, 'Use a password of at least 10 characters.');
    if (password.length > 200) throw new ApiError(400, 'That password is too long.');
  }

  async login({ name, password }) {
    const u = this.db.get('users', 'WHERE name_key = ? AND removed_at IS NULL', String(name || '').trim().toLowerCase());
    const right = await secrets.checkPassword(String(password || '').slice(0, 200), u && u.password_hash);
    if (!right) throw new ApiError(401, 'The name or password is wrong.');
    return u;
  }

  async changePassword(userId, { current, next }) {
    const u = this.user(userId);
    if (!(await secrets.checkPassword(String(current || '').slice(0, 200), u.password_hash))) throw new ApiError(403, 'Your current password is wrong.');
    await this.setPassword(u.id, next);
    this.record({ by: u.id, action: 'member.password', target: u.id, summary: 'Changed their password' });
  }

  // Signs the person out everywhere.
  async setPassword(userId, password) {
    this.checkPasswordRules(password);
    this.db.update('users', 'id', userId, { password_hash: await secrets.hashPassword(password) });
    this.db.remove('sessions', 'WHERE user_id = ?', userId);
    this.emit('signedOut', userId);
  }

  setShareKey(userId, on) {
    this.db.update('users', 'id', userId, { share_key: on ? 1 : 0 });
    this.record({ by: userId, action: 'key.sharing', target: userId, summary: on ? 'Allowed runs on their behalf to use their API key' : 'Stopped runs on their behalf from using their API key' });
    this.emit('members');
  }

  removeMember(by, id) {
    const u = this.user(id);
    if (by.role !== 'owner') throw new ApiError(403, 'Only the owner can remove people.');
    if (u.id === by.id) throw new ApiError(400, 'You cannot remove yourself.');
    this.db.transaction(() => {
      this.db.update('users', 'id', u.id, { removed_at: Date.now(), name_key: `removed:${u.id}`, share_key: 0 });
      this.db.remove('api_keys', 'WHERE owner = ?', u.id);
      this.db.remove('sessions', 'WHERE user_id = ?', u.id);
    });
    this.record({ by: by.id, action: 'member.removed', target: u.id, summary: `Removed ${u.name}` });
    this.emit('signedOut', u.id);
    this.emit('members');
  }

  // ---------------------------------------------------------------- sign-in tokens
  startSession(userId, device) {
    const token = secrets.newToken();
    const now = Date.now();
    this.db.remove('sessions', 'WHERE expires_at < ?', now);
    this.db.insert('sessions', { token_hash: secrets.sha256(token), user_id: userId, device, created_at: now, expires_at: now + SESSION_DAYS * DAY });
    return { token, maxAge: SESSION_DAYS * DAY };
  }

  sessionUser(token) {
    if (!token) return null;
    const s = this.db.get('sessions', 'WHERE token_hash = ? AND expires_at > ?', secrets.sha256(token), Date.now());
    return s ? this.db.get('users', 'WHERE id = ? AND removed_at IS NULL', s.user_id) : null;
  }

  endSession(token) {
    this.db.remove('sessions', 'WHERE token_hash = ?', secrets.sha256(token));
  }

  // ---------------------------------------------------------------- API keys
  // What the screens may know about a saved key: never the key itself.
  keyInfo(owner) {
    const k = this.db.get('api_keys', 'WHERE owner = ?', owner);
    return k ? { provider: k.provider, name: (PRESETS[k.provider] || {}).name || k.provider, api: k.api, baseURL: k.base_url, model: k.model, last4: k.last4, updatedBy: k.updated_by, updatedAt: k.updated_at } : null;
  }

  async saveKey(by, owner, body) {
    const preset = Object.hasOwn(PRESETS, body.provider) ? PRESETS[body.provider] : null;
    if (!preset || (preset.noKey && !this.config.allowPrivateUrls)) throw new ApiError(400, 'Pick a provider from the list.');
    const old = this.db.get('api_keys', 'WHERE owner = ?', owner);
    const baseURL = await checkProviderUrl(text(body.baseURL, 'The address', { max: 300, required: false }) || preset.baseURL, this.config);
    const model = text(body.model, 'The model', { max: 120 });
    const api = preset.custom ? (body.api === 'anthropic' ? 'anthropic' : 'openai') : preset.api;
    let key = text(body.apiKey, 'The API key', { max: 600, required: false });
    if (/\s/.test(key)) throw new ApiError(400, 'The API key has a space or line break in it. Copy it again.');
    if (!key && !preset.noKey) {
      // Changing only the model keeps the key. A new address needs it typed again, so a saved key is
      // never sent somewhere the person who saved it did not choose.
      if (!old) throw new ApiError(400, 'The API key is needed.');
      if (old.base_url !== baseURL) throw new ApiError(400, 'Enter the API key again when you change the provider or address.');
      key = secrets.decrypt(this.key, old.secret, owner);
    }
    const row = { owner, provider: preset.id, api, base_url: baseURL, model, secret: secrets.encrypt(this.key, key, owner), last4: key.length >= 12 ? key.slice(-4) : '', updated_by: by.id, updated_at: Date.now() };
    this.db.transaction(() => {
      this.db.remove('api_keys', 'WHERE owner = ?', owner);
      this.db.insert('api_keys', row);
    });
    this.record({ by: by.id, action: 'key.saved', target: owner, summary: `${owner === SHARED ? 'Saved the shared workspace key' : 'Saved their own API key'} (${preset.name}, ${model})` });
    this.emit('members');
    return this.keyInfo(owner);
  }

  deleteKey(by, owner) {
    if (!this.db.remove('api_keys', 'WHERE owner = ?', owner)) throw new ApiError(404, 'There is no saved key.');
    this.record({ by: by.id, action: 'key.deleted', target: owner, summary: owner === SHARED ? 'Deleted the shared workspace key' : 'Deleted their own API key' });
    this.emit('members');
  }

  // The provider settings for a saved key, with the key decrypted. Never leaves the server.
  async providerFor(owner) {
    const k = this.db.get('api_keys', 'WHERE owner = ?', owner);
    if (!k) return null;
    await checkProviderUrl(k.base_url, this.config);
    const preset = PRESETS[k.provider] || PRESETS.custom;
    const isDefaultBase = k.base_url === String(preset.baseURL || '').replace(/\/+$/, '');
    return { model: k.model, cfg: { ...preset, api: k.api, baseURL: k.base_url, apiKey: secrets.decrypt(this.key, k.secret, owner), customModels: [], maxTokens: null, isDefaultBase } };
  }

  // Which saved key a run uses. Someone else's own key is only used if they allowed it.
  keyOwner({ keyMode, requester, runAs }) {
    if (keyMode === 'shared') {
      if (!this.keyInfo(SHARED)) throw new ApiError(400, 'There is no shared workspace key yet. Add one under Keys & people.');
      return SHARED;
    }
    if (keyMode !== 'individual') throw new ApiError(400, 'Choose which API key to use.');
    if (runAs.id !== requester.id && !runAs.share_key) throw new ApiError(403, `${runAs.name} has not allowed runs on their behalf to use their own key. Use the shared workspace key, or ask them to allow it.`);
    if (!this.keyInfo(runAs.id)) throw new ApiError(400, runAs.id === requester.id ? 'You have not saved an API key yet. Add it under Keys & people.' : `${runAs.name} has not saved an API key.`);
    return runAs.id;
  }

  // ---------------------------------------------------------------- workflows
  workflows() {
    return this.db.all('workflows', 'ORDER BY updated_at DESC');
  }

  workflow(id) {
    const w = this.db.get('workflows', 'WHERE id = ?', String(id || ''));
    if (!w) throw new ApiError(404, 'That workflow does not exist any more.');
    return w;
  }

  readWorkflow(body) {
    if (!Array.isArray(body.steps) || !body.steps.length) throw new ApiError(400, 'Add at least one step.');
    if (body.steps.length > 20) throw new ApiError(400, 'A workflow can have 20 steps at most.');
    return {
      name: text(body.name, 'The name', { max: 80 }),
      description: text(body.description, 'The description', { max: 500, required: false }),
      steps: body.steps.map((s, i) => ({
        name: text(s && s.name, `The name of step ${i + 1}`, { max: 80, required: false }) || `Step ${i + 1}`,
        prompt: text(s && s.prompt, `The prompt of step ${i + 1}`, { max: 20000 }),
      })),
    };
  }

  createWorkflow(by, body) {
    const now = Date.now();
    const w = { id: secrets.newId(), ...this.readWorkflow(body), version: 1, created_by: by.id, updated_by: by.id, created_at: now, updated_at: now };
    this.db.insert('workflows', w);
    this.record({ by: by.id, action: 'workflow.created', target: w.id, summary: `Created the workflow "${w.name}"` });
    this.emit('workflows');
    return w;
  }

  // The version number stops two people from silently overwriting each other.
  updateWorkflow(by, id, body) {
    const old = this.workflow(id);
    if (Number(body.version) !== old.version) throw new ApiError(409, 'Someone changed this workflow while you were editing. Close it and open it again to see their version.');
    const next = this.readWorkflow(body);
    const changed = [];
    if (next.name !== old.name) changed.push('name');
    if (next.description !== old.description) changed.push('description');
    next.steps.forEach((s, i) => {
      const o = old.steps[i];
      if (!o) changed.push(`added "${s.name}"`);
      else if (o.prompt !== s.prompt || o.name !== s.name) changed.push(`"${s.name}"`);
    });
    if (old.steps.length > next.steps.length) changed.push(`removed ${plural(old.steps.length - next.steps.length, 'step')}`);
    if (!changed.length) return old;
    this.db.update('workflows', 'id', id, { ...next, version: old.version + 1, updated_by: by.id, updated_at: Date.now() });
    this.record({ by: by.id, action: 'workflow.updated', target: id, summary: `Changed the workflow "${next.name}": ${changed.join(', ')}` });
    this.emit('workflows');
    return this.workflow(id);
  }

  // The steps go into the audit trail, so a deleted workflow can be put back by hand.
  deleteWorkflow(by, id) {
    const w = this.workflow(id);
    this.db.remove('workflows', 'WHERE id = ?', id);
    this.record({ by: by.id, action: 'workflow.deleted', target: id, summary: `Deleted the workflow "${w.name}"`, detail: { steps: w.steps } });
    this.emit('workflows');
  }
}

module.exports = { Workspace, text, plural, SHARED };
