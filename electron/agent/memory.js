'use strict';
// Project memory: short notes the agent keeps about a project (how to build and test it, quirks,
// the user's preferences) so they carry over between sessions. Stored in the app's data folder,
// one Markdown file per project, never inside the project itself. The user can edit them.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_CHARS = 8000;
const MAX_NOTE = 400;

class ProjectMemory {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  key(cwd) {
    const norm = path.resolve(cwd || 'global').replace(/[\\/]+$/, '');
    return crypto.createHash('sha1').update(process.platform === 'win32' ? norm.toLowerCase() : norm).digest('hex').slice(0, 16);
  }

  file(cwd) {
    return path.join(this.dir, `${this.key(cwd)}.md`);
  }

  notes(cwd) {
    try {
      return fs
        .readFileSync(this.file(cwd), 'utf8')
        .split(/\r?\n/)
        .filter((l) => /^\s*[-*]\s+\S/.test(l))
        .map((l) => l.replace(/^\s*[-*]\s+/, '').trim());
    } catch {
      return [];
    }
  }

  save(cwd, notes) {
    const body = `<!-- Kuro Code project memory for ${path.resolve(cwd || 'global')} -->\n${notes.map((n) => `- ${n}`).join('\n')}\n`;
    fs.writeFileSync(this.file(cwd), body);
    return notes;
  }

  // The user's own edit from the app: one note per line.
  setText(cwd, text) {
    const notes = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*[-*]\s+/, '').trim())
      .filter(Boolean)
      .map((n) => n.slice(0, MAX_NOTE));
    return this.save(cwd, notes);
  }

  text(cwd) {
    return this.notes(cwd).map((n) => `- ${n}`).join('\n');
  }
}

const one = (s) => String(s || '').replace(/\s+/g, ' ').trim();

const MemoryTool = {
  name: 'Memory',
  readOnly: true, // writes only to the app's own notes, never to the project, so no approval
  description:
    'Save, update or remove a short note in your memory for this project. Notes are shown to you at the start of every future session here. ' +
    'Save durable facts: how to build, run and test the project, conventions, gotchas you discovered, and preferences or instructions the user gives you ' +
    '(always save when the user says "remember ..."). Do not save temporary task progress. Keep each note to one short sentence. ' +
    'Actions: add {note}; replace {old, note} (old is a unique part of the existing note); remove {old}.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['add', 'replace', 'remove'] },
      note: { type: 'string', description: 'The note text (add, replace).' },
      old: { type: 'string', description: 'A unique part of the existing note (replace, remove).' },
    },
    required: ['action'],
  },
  summarize: (i) => `${i.action} ${one(i.note || i.old).slice(0, 60)}`,
  async run(input, ctx) {
    const mem = ctx.services.memory;
    const cwd = ctx.cwd;
    let notes = mem.notes(cwd);
    const find = () => {
      const q = one(input.old).toLowerCase();
      if (!q) return { error: 'Give "old": a unique part of the note to change.' };
      const hits = notes.map((n, i) => [n, i]).filter(([n]) => n.toLowerCase().includes(q));
      if (!hits.length) return { error: `No note contains "${input.old}". Current notes:\n${mem.text(cwd) || '(none)'}` };
      if (hits.length > 1) return { error: `"${input.old}" matches ${hits.length} notes; use a longer part.` };
      return { i: hits[0][1] };
    };
    const note = one(input.note).slice(0, MAX_NOTE);
    if (input.action === 'add') {
      if (!note) return { isError: true, content: 'Give the note to save.' };
      if (notes.some((n) => n.toLowerCase() === note.toLowerCase())) return { content: 'That note is already saved.' };
      notes.push(note);
    } else if (input.action === 'replace' || input.action === 'remove') {
      const f = find();
      if (f.error) return { isError: true, content: f.error };
      if (input.action === 'remove') notes.splice(f.i, 1);
      else {
        if (!note) return { isError: true, content: 'Give the new note text.' };
        notes[f.i] = note;
      }
    } else return { isError: true, content: 'Unknown action.' };
    if (notes.join('\n').length > MAX_CHARS) return { isError: true, content: `Memory is full (${MAX_CHARS} characters). Remove or merge old notes first. Current notes:\n${mem.text(cwd)}` };
    notes = mem.save(cwd, notes);
    ctx.agent.emit({ type: 'memory', count: notes.length });
    return { content: `Memory updated (${notes.length} notes).` };
  },
};

module.exports = { ProjectMemory, MemoryTool };
