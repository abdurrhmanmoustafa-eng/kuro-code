'use strict';
// Kuro Code sessions that people in the workspace share. The server keeps the newest copy of each and
// tells everyone when one changes; the apps do the merging (electron/team-sync.js).
const { ApiError } = require('./net');
const { text } = require('./workspace');

const BUSY_MS = 90 * 1000; // an app renews this while it works on a session
const MAX_SESSIONS = 5000;

class SharedSessions {
  constructor({ db, workspace, send }) {
    Object.assign(this, { db, ws: workspace, send, busy: new Map() }); // busy: session id -> { user, until }
  }

  busyNow() {
    const now = Date.now();
    for (const [id, b] of this.busy) if (b.until < now) this.busy.delete(id);
    return Object.fromEntries([...this.busy].map(([id, b]) => [id, b.user]));
  }

  list(user) {
    const first = this.db.get('users', 'ORDER BY created_at LIMIT 1');
    return {
      workspace: first.id, // tells one workspace from another, also when its address changes
      me: user.id,
      sharedKey: this.ws.keyInfo('workspace'),
      busy: this.busyNow(),
      people: Object.fromEntries(this.db.all('users', '').map((u) => [u.id, u.name])),
      sessions: this.db.all('shared_sessions', 'ORDER BY updated_at DESC').map((s) => ({ id: s.id, owner: s.owner, title: s.title, rev: s.rev, hash: s.hash, createdAt: s.created_at, updatedAt: s.updated_at, updatedBy: s.updated_by })),
    };
  }

  row(id) {
    const s = this.db.get('shared_sessions', 'WHERE id = ?', id);
    if (!s) throw new ApiError(404, 'That session is not shared any more.');
    return s;
  }

  read(id) {
    const s = this.row(id);
    return { id, rev: s.rev, hash: s.hash, owner: s.owner, updatedAt: s.updated_at, updatedBy: s.updated_by, data: this.db.get('shared_session_data', 'WHERE id = ?', id).data };
  }

  // Anyone here may add to a session. baseRev is the version the change was made on: if someone else
  // saved in between, nothing is overwritten and the app sorts it out.
  save(user, id, body) {
    if (!/^[\w-]{1,100}$/.test(id)) throw new ApiError(400, 'That session id is not valid.');
    const title = text(body.title, 'The title', { max: 300 });
    const hash = text(body.hash, 'The hash', { max: 64 });
    if (typeof body.data !== 'string' || !body.data || !/^[A-Za-z0-9+/]+=*$/.test(body.data)) throw new ApiError(400, 'The session is missing.');
    const time = (v) => (Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), Date.now()) : Date.now());
    const rev = this.db.transaction(() => {
      const old = this.db.get('shared_sessions', 'WHERE id = ?', id);
      if ((old ? old.rev : 0) !== body.baseRev) throw new ApiError(409, 'Someone else changed this session first.');
      if (!old && this.db.all('shared_sessions', '').length >= MAX_SESSIONS) throw new ApiError(409, 'This workspace has too many sessions.');
      const next = { title, hash, rev: body.baseRev + 1, updated_at: time(body.updatedAt), updated_by: user.id };
      if (old) this.db.update('shared_sessions', 'id', id, next);
      else this.db.insert('shared_sessions', { id, owner: user.id, created_at: time(body.createdAt), ...next });
      this.db.remove('shared_session_data', 'WHERE id = ?', id);
      this.db.insert('shared_session_data', { id, data: body.data });
      return next.rev;
    });
    this.send('sessions', { id, by: user.id });
    return { rev };
  }

  remove(user, id) {
    if (this.row(id).owner !== user.id) throw new ApiError(403, 'Only the person who made a session can delete it for everyone.');
    this.drop(id);
    this.send('sessions', { id, by: user.id });
  }

  // When someone stops sharing.
  removeMine(user) {
    const mine = this.db.all('shared_sessions', 'WHERE owner = ?', user.id);
    for (const s of mine) this.drop(s.id);
    if (mine.length) this.ws.record({ by: user.id, action: 'sessions.unshared', summary: 'Stopped sharing their sessions' });
    this.send('sessions', { by: user.id });
  }

  drop(id) {
    this.db.transaction(() => {
      this.db.remove('shared_session_data', 'WHERE id = ?', id);
      this.db.remove('shared_sessions', 'WHERE id = ?', id);
    });
    this.busy.delete(id);
  }

  setBusy(user, id, on) {
    this.row(id);
    const holder = this.busyNow()[id];
    if (holder && holder !== user.id) {
      if (on) throw new ApiError(409, `${this.ws.user(holder).name} is working in this session right now.`);
      return;
    }
    if (on) this.busy.set(id, { user: user.id, until: Date.now() + BUSY_MS });
    else this.busy.delete(id);
    if (on !== !!holder) this.send('busy', this.busyNow());
  }
}

module.exports = { SharedSessions };
