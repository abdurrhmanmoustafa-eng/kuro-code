'use strict';
// File checkpoints for "Rewind". Before the agent's first Write or Edit to a file during a turn
// (one user message and everything the agent does for it), the file's current content is saved.
// Rewinding to a message puts every file changed from that turn on back the way it was.
const fs = require('fs');
const path = require('path');

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const safeId = (s) => /^[\w-]+$/.test(String(s || ''));

class Checkpoints {
  constructor(dir) {
    this.dir = dir;
  }

  sessionDir(sid) {
    return path.join(this.dir, sid);
  }

  order(sid) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.sessionDir(sid), 'order.json'), 'utf8'));
    } catch {
      return [];
    }
  }

  load(sid, turnId) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.sessionDir(sid), `${turnId}.json`), 'utf8'));
    } catch {
      return null;
    }
  }

  // Called just before a file is written. Only the first write in a turn is recorded.
  record(sid, turnId, file) {
    if (!safeId(sid) || !safeId(turnId) || !file) return;
    const dir = this.sessionDir(sid);
    fs.mkdirSync(dir, { recursive: true });
    let cp = this.load(sid, turnId);
    if (!cp) {
      cp = { turnId, at: Date.now(), files: {} };
      const order = this.order(sid);
      if (!order.includes(turnId)) {
        order.push(turnId);
        fs.writeFileSync(path.join(dir, 'order.json'), JSON.stringify(order));
      }
    }
    if (cp.files[file]) return;
    let entry;
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) return;
      entry = st.size > MAX_FILE_BYTES ? { existed: true, skipped: true } : { existed: true, b64: fs.readFileSync(file).toString('base64') };
    } catch {
      entry = { existed: false };
    }
    cp.files[file] = entry;
    fs.writeFileSync(path.join(dir, `${turnId}.json`), JSON.stringify(cp));
  }

  // For each file changed from `turnId` on: its content from before that turn.
  before(sid, turnId) {
    const order = this.order(sid);
    const i = order.indexOf(turnId);
    const out = new Map();
    if (i < 0) return { out, later: [] };
    const later = order.slice(i);
    for (const t of later) {
      const cp = this.load(sid, t);
      if (!cp) continue;
      for (const [file, entry] of Object.entries(cp.files)) if (!out.has(file)) out.set(file, entry);
    }
    return { out, later };
  }

  preview(sid, turnId) {
    const { out } = this.before(sid, turnId);
    return [...out.entries()].map(([file, e]) => ({ path: file, action: !e.existed ? 'delete' : e.skipped ? 'skip' : 'restore' }));
  }

  restore(sid, turnId) {
    const { out, later } = this.before(sid, turnId);
    const done = [];
    for (const [file, e] of out) {
      try {
        if (!e.existed) {
          if (fs.existsSync(file)) fs.unlinkSync(file);
          done.push({ path: file, action: 'delete' });
        } else if (e.skipped) {
          done.push({ path: file, action: 'skip' });
        } else {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, Buffer.from(e.b64, 'base64'));
          done.push({ path: file, action: 'restore' });
        }
      } catch (err) {
        done.push({ path: file, action: 'failed', error: err.message });
      }
    }
    const dir = this.sessionDir(sid);
    for (const t of later) {
      try {
        fs.unlinkSync(path.join(dir, `${t}.json`));
      } catch {
        /* already gone */
      }
    }
    if (later.length) fs.writeFileSync(path.join(dir, 'order.json'), JSON.stringify(this.order(sid).filter((t) => !later.includes(t))));
    return done;
  }

  deleteSession(sid) {
    if (!safeId(sid)) return;
    fs.rmSync(this.sessionDir(sid), { recursive: true, force: true });
  }
}

module.exports = { Checkpoints };
