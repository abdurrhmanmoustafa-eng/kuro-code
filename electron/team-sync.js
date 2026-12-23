'use strict';
// Keeps Kuro Code sessions the same for everyone in a shared workspace. Each app compares its own
// sessions with the server's list and sends or fetches what differs, so it also catches up after
// being offline. What belongs to one computer is never taken from someone else: the project folder,
// the permission mode, and the choice of provider and model.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { redact } = require('./agent/guard/redact');

const MAX_SEND = 40 * 1024 * 1024;
const MAX_UNPACKED = 300 * 1024 * 1024;
const EVERY_MS = 30000;

const base = (p) => (p ? String(p).split(/[\\/]/).filter(Boolean).pop() || '' : '');
const str = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);

// Keys that ended up in a conversation are hidden before it is shared.
function hideKeys(v) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map(hideKeys);
  if (v && typeof v === 'object') return v.type === 'image' ? v : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, hideKeys(x)]));
  return v;
}

// Only well-formed messages from someone else's app are kept.
const BLOCK = {
  text: (b) => typeof b.text === 'string',
  thinking: (b) => typeof b.thinking === 'string',
  tool_use: (b) => typeof b.id === 'string' && typeof b.name === 'string' && !!b.input && typeof b.input === 'object',
  tool_result: (b) => typeof b.toolUseId === 'string',
  image: (b) => /^image\/[\w.+-]+$/.test(b.mediaType) && typeof b.data === 'string',
};
const cleanMessages = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((m) => m && ['user', 'assistant'].includes(m.role) && Array.isArray(m.content))
    .map((m) => ({ ...m, content: m.content.filter((b) => b && Object.hasOwn(BLOCK, b.type) && BLOCK[b.type](b)) }))
    .filter((m) => m.content.length);
const cleanTodos = (list) => (Array.isArray(list) ? list : []).filter((t) => t && typeof t === 'object' && typeof t.content === 'string');

function pack(s) {
  const body = JSON.stringify(
    hideKeys({
      title: s.title,
      titleSource: s.titleSource || '',
      project: s.shared ? s.shared.project : base(s.projectDir),
      lastDir: s.lastDir || s.projectDir || '',
      messages: s.messages || [],
      archive: s.archive || [],
      todos: s.todos || [],
      usage: s.usage || { input: 0, output: 0 },
      contextTokens: s.contextTokens || 0,
    }),
  );
  return { body, hash: crypto.createHash('sha256').update(body).digest('hex') };
}

class TeamSync {
  constructor({ store, call, isBusy = () => false, onChange = () => {}, onState = () => {}, log = () => {} }) {
    Object.assign(this, { store, call, isBusy, onChange, onState, log, busy: {}, people: {}, me: null, progress: null, tooBig: 0 });
    this.file = path.join(store.dir, 'team-sync.json');
    this.working = new Map(); // session id -> timer: runs of this app that others are told about
  }

  // { workspace, sessions: { id: { rev, hash, updatedAt, hidden } } } as last agreed with the server.
  ledger() {
    try {
      const l = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (l && l.sessions) return l;
    } catch {
      /* first time */
    }
    return { workspace: null, sessions: {} };
  }

  write(l) {
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(l));
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  sharing() {
    return !!(this.store.getSettings().team || {}).shareSessions;
  }

  start() {
    this.stop();
    this.on = true;
    this.timer = setInterval(() => this.changedHere() && this.poke(), EVERY_MS);
    if (this.timer.unref) this.timer.unref();
    this.poke(0);
  }

  stop() {
    this.on = false;
    clearInterval(this.timer);
    clearTimeout(this.soon);
    this.busy = {};
  }

  changedHere() {
    try {
      return fs.statSync(this.store.indexFile).mtimeMs !== this.seen;
    } catch {
      return false;
    }
  }

  poke(ms = 400) {
    if (!this.on) return;
    clearTimeout(this.soon);
    this.soon = setTimeout(() => this.sync().catch((e) => this.log(`[workspace] sessions: ${e.message}`)), ms);
  }

  // One at a time. Asked again meanwhile, it runs once more afterwards.
  sync() {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.once();
      } while (this.again && this.on);
    })().finally(() => {
      this.running = null;
      this.step(null);
    });
    return this.running;
  }

  step(p) {
    if (!p && !this.progress) return;
    this.progress = p;
    this.onState();
  }

  async once() {
    const r = await this.call('GET', '/api/sessions');
    if (!r.ok) {
      this.old = r.status === 404; // a server from before sessions could be shared
      return;
    }
    this.old = false;
    const list = r.data;
    Object.assign(this, { me: list.me, people: list.people, busy: list.busy });
    this.onState(list);
    try {
      this.seen = fs.statSync(this.store.indexFile).mtimeMs;
    } catch {
      this.seen = 0;
    }
    let led = this.ledger();
    if (led.workspace !== list.workspace) led = { workspace: list.workspace, sessions: {} };
    const here = new Map(this.store.index().map((s) => [s.id, s]));
    const there = new Map(list.sessions.map((s) => [s.id, s]));
    const keep = (id, entry) => {
      if (entry) led.sessions[id] = entry;
      else delete led.sessions[id];
      this.write(led);
    };
    const touched = [];
    const jobs = [];

    for (const far of list.sessions) {
      const known = led.sessions[far.id];
      const row = here.get(far.id);
      if ((known && known.hidden) || this.isBusy(far.id)) continue;
      if (known && !row) {
        // Deleted on this computer: for everyone if it was theirs to delete, otherwise only here.
        if (far.owner === list.me) {
          const d = await this.call('DELETE', `/api/sessions/${far.id}`);
          if (d.ok || d.status === 404) keep(far.id, null);
        } else keep(far.id, { hidden: true });
        continue;
      }
      if (!known || far.rev !== known.rev) jobs.push(() => this.fetch(far, known, row, keep, touched));
      else if (row.updatedAt !== known.updatedAt) jobs.push(() => this.send(far.id, known, keep));
    }
    for (const row of here.values()) {
      if (there.has(row.id) || this.isBusy(row.id)) continue;
      const known = led.sessions[row.id];
      if (known && known.hidden) continue;
      if (known) {
        // Its owner deleted it or stopped sharing. Work done on it here since is kept as an own session.
        if (row.shared && row.shared.owner !== list.me) {
          if (row.updatedAt === known.updatedAt) this.store.deleteSession(row.id);
          else this.keepAsOwn(row.id);
          touched.push(row.id);
          keep(row.id, null);
        } else keep(row.id, { hidden: true });
      } else if (this.sharing() && !(row.shared && row.shared.owner !== list.me)) jobs.push(() => this.send(row.id, null, keep));
    }
    for (const id of Object.keys(led.sessions)) if (!there.has(id) && !here.has(id)) keep(id, null);

    for (const [i, job] of jobs.entries()) {
      if (!this.on) return;
      if (jobs.length > 3) this.step({ done: i, total: jobs.length });
      await job();
    }
    if (touched.length) this.onChange(touched);
  }

  keepAsOwn(id) {
    const s = this.store.loadSession(id);
    if (!s) return;
    delete s.shared;
    this.store.saveSession(s, { keepTime: true });
  }

  async send(id, known, keep) {
    if (this.isBusy(id)) return;
    const s = this.store.loadSession(id);
    if (!s || !(s.messages || []).length) return;
    const { body, hash } = pack(s);
    if (known && known.hash === hash) return keep(id, { ...known, updatedAt: s.updatedAt });
    const data = zlib.gzipSync(body).toString('base64');
    if (data.length > MAX_SEND) {
      this.tooBig++;
      this.log('[workspace] a session is too large to share');
      return keep(id, known ? { ...known, updatedAt: s.updatedAt } : { hidden: true });
    }
    const r = await this.call('PUT', `/api/sessions/${id}`, { title: redact(s.title || 'Session').slice(0, 300), hash, createdAt: s.createdAt, updatedAt: s.updatedAt, baseRev: known ? known.rev : 0, data });
    if (r.ok) return keep(id, { rev: r.data.rev, hash, updatedAt: s.updatedAt });
    if (r.status === 409) this.again = true; // someone else was first: look again
    else this.log(`[workspace] a session was not shared: ${r.error}`);
    return undefined;
  }

  async fetch(far, known, row, keep, touched) {
    let mine = row ? this.store.loadSession(row.id) : null;
    if (mine) {
      const { hash } = pack(mine);
      if (hash === far.hash) return keep(far.id, { rev: far.rev, hash, updatedAt: mine.updatedAt });
      if (!known || hash !== known.hash) {
        // Both sides changed it. Neither is lost: this computer's version becomes a session of its own.
        const { shared, runState, ...copy } = mine;
        this.store.saveSession({ ...copy, id: crypto.randomUUID(), title: `${mine.title} (my copy)`, titleSource: 'user' });
        this.again = true;
      }
    }
    const r = await this.call('GET', `/api/sessions/${far.id}`);
    if (!r.ok) return undefined;
    let j;
    try {
      j = JSON.parse(zlib.gunzipSync(Buffer.from(r.data.data, 'base64'), { maxOutputLength: MAX_UNPACKED }).toString('utf8'));
    } catch {
      this.log('[workspace] a shared session could not be read');
      return undefined;
    }
    if (this.isBusy(far.id)) return undefined; // started here while it was being fetched
    mine = this.store.loadSession(far.id);
    const set = this.store.getSettings();
    const local = mine || { id: far.id, provider: set.provider, model: set.model, effort: set.effort, permissionMode: set.permissionMode, projectDir: null };
    const { runState, interrupted, ...own } = local;
    const project = str(j.project, 200).replace(/[\\/\0]/g, '');
    const owner = r.data.owner;
    // A session made on this computer keeps its folder. Any other needs one chosen here once per project.
    const shared = mine && !mine.shared ? undefined : { owner, ownerName: str(this.people[owner], 40), project };
    const s = {
      ...own,
      title: str(j.title) || 'Session',
      titleSource: str(j.titleSource, 20) || undefined,
      projectDir: own.projectDir || (shared && project && (set.team.folders || {})[`${owner}/${project}`]) || null,
      createdAt: far.createdAt,
      updatedAt: r.data.updatedAt,
      lastDir: str(j.lastDir, 1000),
      messages: cleanMessages(j.messages),
      archive: cleanMessages(j.archive),
      todos: cleanTodos(j.todos),
      usage: { input: num(j.usage && j.usage.input), output: num(j.usage && j.usage.output) },
      contextTokens: num(j.contextTokens),
      ...(shared ? { shared } : {}),
    };
    this.store.saveSession(s, { keepTime: true });
    // The hash of what was saved, so an unchanged session is never sent back.
    keep(far.id, { rev: r.data.rev, hash: pack(s).hash, updatedAt: s.updatedAt });
    touched.push(far.id);
    return undefined;
  }

  // The folder on this computer for a project someone else shared, for all its sessions.
  setFolder(id, dir) {
    const s = this.store.loadSession(id);
    if (!s || !s.shared) return;
    const { owner, project } = s.shared;
    const team = this.store.getSettings().team;
    this.store.setSettings({ team: { ...team, folders: { ...(team.folders || {}), [`${owner}/${project}`]: dir } } });
    for (const row of this.store.index()) {
      if (!row.shared || row.shared.owner !== owner || row.shared.project !== project || this.isBusy(row.id)) continue;
      const x = this.store.loadSession(row.id);
      if (!x) continue;
      x.projectDir = dir;
      this.store.saveSession(x, { keepTime: true });
    }
  }

  // Throws when this session cannot be worked on now. Called before every run.
  check(s) {
    const by = this.busy[s.id];
    if (this.on && by && by !== this.me) throw new Error(`${this.people[by] || 'Someone else'} is working in this session right now. Wait for them to finish, or fork it to work on a copy.`);
    if (s.shared && s.shared.project && !s.projectDir) throw new Error(`Choose the folder for "${s.shared.project}" on this computer first, at the top of the window.`);
  }

  // Tells the others that a run is going on, until end().
  begin(id) {
    if (!this.on || !this.ledger().sessions[id] || this.working.has(id)) return;
    const say = () => this.call('POST', `/api/sessions/${id}/busy`, { on: true });
    say();
    this.working.set(id, setInterval(say, 30000));
  }

  async end(id) {
    const was = this.working.get(id);
    clearInterval(was);
    this.working.delete(id);
    if (!this.on) return;
    await this.sync().catch(() => {});
    if (was && !this.working.has(id)) await this.call('POST', `/api/sessions/${id}/busy`, { on: false });
  }

  // Turning sharing off takes this person's sessions back from the workspace.
  async share(on) {
    this.store.setSettings({ team: { ...this.store.getSettings().team, shareSessions: on === true } });
    if (!on) {
      const r = await this.call('DELETE', '/api/sessions');
      if (!r.ok) throw new Error(r.error);
    }
    const mine = new Set(this.store.index().filter((s) => !s.shared || s.shared.owner === this.me).map((s) => s.id));
    const led = this.ledger();
    for (const id of Object.keys(led.sessions)) if (mine.has(id)) delete led.sessions[id];
    this.write(led);
    this.poke(0);
  }
}

module.exports = { TeamSync, pack };
