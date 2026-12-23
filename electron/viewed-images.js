'use strict';
// Images the agent and its subagents looked at (screenshots, picture files, images from connected
// tools), kept next to the session so the chat can show them again after a restart, a context
// summary or a subagent that is long gone. One folder per session: the images, named by their
// content, and index.jsonl with a small preview of each.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_PER_SESSION = 400;
const safeId = (s) => /^[\w-]+$/.test(String(s || ''));
const isImage = (b) => !!b && b.type === 'image' && /^image\/[\w.+-]+$/.test(b.mediaType || '') && typeof b.data === 'string' && b.data.length > 0;

class ViewedImages {
  // thumb(buffer) returns a small data URL, or null if this image type cannot be scaled here.
  constructor(dir, { thumb = () => null } = {}) {
    this.dir = dir;
    this.thumb = thumb;
  }

  folder(sid) {
    if (!safeId(sid)) throw new Error('Unknown session.');
    return path.join(this.dir, sid);
  }

  // [{ id, toolUseId, name, mediaType, thumb }], oldest first
  list(sid) {
    let text;
    try {
      text = fs.readFileSync(path.join(this.folder(sid), 'index.jsonl'), 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of text.split('\n')) {
      try {
        if (line) out.push(JSON.parse(line));
      } catch {
        /* a line cut short by a crash */
      }
    }
    return out;
  }

  add(sid, { toolUseId, name }, blocks) {
    const dir = this.folder(sid);
    const refs = [];
    for (const b of blocks.filter(isImage)) {
      const id = crypto.createHash('sha256').update(b.data).digest('hex').slice(0, 32);
      const buf = Buffer.from(b.data, 'base64');
      const file = path.join(dir, id);
      fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
      let thumb = null;
      try {
        thumb = this.thumb(buf);
      } catch {
        /* shown at full size instead */
      }
      refs.push({ id, toolUseId, name: String(name || 'Image').slice(0, 200), mediaType: b.mediaType, thumb });
    }
    if (!refs.length) return refs;
    fs.appendFileSync(path.join(dir, 'index.jsonl'), refs.map((r) => `${JSON.stringify(r)}\n`).join(''));
    this.prune(sid);
    return refs;
  }

  prune(sid) {
    const all = this.list(sid);
    if (all.length <= MAX_PER_SESSION * 1.25) return;
    const dir = this.folder(sid);
    const keep = all.slice(-MAX_PER_SESSION);
    const used = new Set(keep.map((r) => r.id));
    fs.writeFileSync(path.join(dir, 'index.jsonl.tmp'), keep.map((r) => `${JSON.stringify(r)}\n`).join(''));
    fs.renameSync(path.join(dir, 'index.jsonl.tmp'), path.join(dir, 'index.jsonl'));
    for (const r of all) if (!used.has(r.id)) fs.rmSync(path.join(dir, r.id), { force: true });
  }

  // The full image as a data URL, or null if it is gone.
  get(sid, id) {
    const ref = this.list(sid).find((r) => r.id === id);
    if (!ref || !safeId(id)) return null;
    try {
      return `data:${ref.mediaType};base64,${fs.readFileSync(path.join(this.folder(sid), id)).toString('base64')}`;
    } catch {
      return null;
    }
  }

  copy(from, to) {
    if (fs.existsSync(this.folder(from))) fs.cpSync(this.folder(from), this.folder(to), { recursive: true });
  }

  remove(sid) {
    fs.rmSync(this.folder(sid), { recursive: true, force: true });
  }
}

module.exports = { ViewedImages, isImage };
