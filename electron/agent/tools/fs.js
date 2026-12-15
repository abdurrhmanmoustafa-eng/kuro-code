'use strict';
const fs = require('fs');
const path = require('path');
const fg = require('fast-glob');
const { IGNORE_GLOBS, IMAGE_TYPES, resolvePath, isBinary, truncateMiddle, displayPath, statSafe } = require('./util');

const MAX_LINES = 2000;
const MAX_LINE_LEN = 2000;

function recordRead(ctx, file) {
  const st = statSafe(file);
  ctx.readFiles.set(file, st ? st.mtimeMs : 0);
}

function checkFreshRead(ctx, file, verb) {
  const st = statSafe(file);
  if (!st) return null;
  if (!ctx.readFiles.has(file)) return `You must Read ${file} before you ${verb} it.`;
  const seen = ctx.readFiles.get(file);
  if (seen && Math.abs(st.mtimeMs - seen) > 1) return `${file} changed on disk since you last read it. Read it again before you ${verb} it.`;
  return null;
}

const Read = {
  name: 'Read',
  readOnly: true,
  concurrent: true,
  description:
    'Read a file from the filesystem. Returns text with line numbers (cat -n format). Use offset/limit for large files (default: first 2000 lines). ' +
    'Can also read images (png, jpg, gif, webp), which are shown to you visually, and Jupyter notebooks. Paths may be absolute or relative to the working directory.',
  input_schema: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to read' },
      offset: { type: 'integer', description: 'Line number to start from (1-based)' },
      limit: { type: 'integer', description: 'Number of lines to read' },
    },
    required: ['file_path'],
  },
  summarize: (i, ctx) => displayPath(resolvePath(ctx.cwd, i.file_path), ctx.cwd),
  async run(input, ctx) {
    const file = resolvePath(ctx.cwd, input.file_path);
    const st = statSafe(file);
    if (!st) return { isError: true, content: `File does not exist: ${file}` };
    if (st.isDirectory()) return { isError: true, content: `${file} is a directory. Use LS or Glob to list it.` };
    const ext = path.extname(file).toLowerCase();
    if (IMAGE_TYPES[ext]) {
      let data = fs.readFileSync(file);
      let mediaType = IMAGE_TYPES[ext];
      if (ctx.services && ctx.services.normalizeImage) ({ data, mediaType } = await ctx.services.normalizeImage(data, mediaType));
      recordRead(ctx, file);
      return { content: [{ type: 'text', text: `Image ${file}:` }, { type: 'image', mediaType, data: Buffer.from(data).toString('base64') }] };
    }
    const buf = fs.readFileSync(file);
    if (ext === '.ipynb') {
      try {
        const nb = JSON.parse(buf.toString('utf8'));
        const cells = (nb.cells || []).map((c, i) => `# cell ${i + 1} [${c.cell_type}]\n${[].concat(c.source || []).join('')}`);
        recordRead(ctx, file);
        return { content: truncateMiddle(cells.join('\n\n'), 60000) };
      } catch {
        /* fall through to text */
      }
    }
    if (ext === '.pdf') return { isError: true, content: 'PDF files cannot be read as text with Read. If you need its contents, try a command-line tool such as pdftotext via Bash.' };
    if (isBinary(buf)) return { isError: true, content: `${file} appears to be a binary file (${st.size} bytes).` };
    const lines = buf.toString('utf8').split(/\r?\n/);
    const start = Math.max(1, input.offset || 1);
    const limit = Math.max(1, Math.min(input.limit || MAX_LINES, 10000));
    const slice = lines.slice(start - 1, start - 1 + limit);
    recordRead(ctx, file);
    if (!slice.length) return { content: lines.length <= 1 && !lines[0] ? '(empty file)' : `(file has ${lines.length} lines; offset ${start} is past the end)` };
    const body = slice
      .map((l, i) => `${String(start + i).padStart(6)}\t${l.length > MAX_LINE_LEN ? l.slice(0, MAX_LINE_LEN) + '... [line truncated]' : l}`)
      .join('\n');
    const more = start - 1 + slice.length < lines.length ? `\n\n(${lines.length - (start - 1 + slice.length)} more lines; use offset to continue)` : '';
    return { content: body + more };
  },
};

const Write = {
  name: 'Write',
  kind: 'edit',
  description:
    'Write a file, creating parent folders as needed and overwriting any existing file. You must Read an existing file before overwriting it. Prefer Edit for changing existing files.',
  input_schema: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to write' },
      content: { type: 'string', description: 'The full content of the file' },
    },
    required: ['file_path', 'content'],
  },
  summarize: (i, ctx) => displayPath(resolvePath(ctx.cwd, i.file_path), ctx.cwd),
  preview(input, ctx) {
    const file = resolvePath(ctx.cwd, input.file_path);
    const old = statSafe(file) ? safeRead(file) : '';
    return { type: 'diff', file: displayPath(file, ctx.cwd), oldText: old, newText: input.content };
  },
  async run(input, ctx) {
    const file = resolvePath(ctx.cwd, input.file_path);
    const err = checkFreshRead(ctx, file, 'overwrite');
    if (err) return { isError: true, content: err };
    const existed = !!statSafe(file);
    const old = existed ? safeRead(file) : '';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, input.content, 'utf8');
    recordRead(ctx, file);
    const n = input.content.split('\n').length;
    return {
      content: `${existed ? 'Overwrote' : 'Created'} ${file} (${n} lines)`,
      display: { type: 'diff', file: displayPath(file, ctx.cwd), oldText: cap(old), newText: cap(input.content) },
    };
  },
};

const Edit = {
  name: 'Edit',
  kind: 'edit',
  description:
    'Replace exact text in a file. old_string must match the file exactly (including indentation) and be unique unless replace_all is true. Read the file first. ' +
    'To create a new file use Write.',
  input_schema: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Path of the file to edit' },
      old_string: { type: 'string', description: 'Exact text to replace' },
      new_string: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' },
    },
    required: ['file_path', 'old_string', 'new_string'],
  },
  summarize: (i, ctx) => displayPath(resolvePath(ctx.cwd, i.file_path), ctx.cwd),
  preview(input, ctx) {
    const file = resolvePath(ctx.cwd, input.file_path);
    const old = statSafe(file) ? safeRead(file) : '';
    const r = applyEdit(old, input);
    return { type: 'diff', file: displayPath(file, ctx.cwd), oldText: old, newText: r.error ? old : r.text };
  },
  async run(input, ctx) {
    const file = resolvePath(ctx.cwd, input.file_path);
    if (!statSafe(file)) return { isError: true, content: `File does not exist: ${file}. Use Write to create it.` };
    const err = checkFreshRead(ctx, file, 'edit');
    if (err) return { isError: true, content: err };
    const old = safeRead(file);
    const r = applyEdit(old, input);
    if (r.error) return { isError: true, content: r.error };
    fs.writeFileSync(file, r.text, 'utf8');
    recordRead(ctx, file);
    return {
      content: `Edited ${file} (${r.count} replacement${r.count === 1 ? '' : 's'})`,
      display: { type: 'diff', file: displayPath(file, ctx.cwd), oldText: cap(old), newText: cap(r.text) },
    };
  },
};

function applyEdit(text, { old_string, new_string, replace_all }) {
  if (old_string === new_string) return { error: 'old_string and new_string are identical.' };
  if (old_string === '') return { error: 'old_string is empty. Use Write to create or replace a whole file.' };
  let oldS = old_string;
  let newS = new_string;
  // Files with CRLF line endings: match model-written LF text against them.
  if (!text.includes(oldS) && text.includes('\r\n') && oldS.includes('\n')) {
    oldS = oldS.replace(/\r?\n/g, '\r\n');
    newS = newS.replace(/\r?\n/g, '\r\n');
  }
  const count = text.split(oldS).length - 1;
  if (count === 0) return { error: 'old_string was not found in the file. Read the file again and copy the text exactly, including whitespace.' };
  if (count > 1 && !replace_all) return { error: `old_string occurs ${count} times. Add surrounding context to make it unique, or set replace_all to true.` };
  const out = replace_all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS);
  return { text: out, count: replace_all ? count : 1 };
}

function safeRead(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
const cap = (s) => (s && s.length > 200000 ? s.slice(0, 200000) : s);

const LS = {
  name: 'LS',
  readOnly: true,
  concurrent: true,
  description: 'List the entries of a directory (folders end with /). Defaults to the working directory.',
  input_schema: { type: 'object', properties: { path: { type: 'string', description: 'Directory to list' } } },
  summarize: (i, ctx) => displayPath(resolvePath(ctx.cwd, i.path || '.'), ctx.cwd),
  async run(input, ctx) {
    const dir = resolvePath(ctx.cwd, input.path || '.');
    const st = statSafe(dir);
    if (!st || !st.isDirectory()) return { isError: true, content: `Not a directory: ${dir}` };
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    const lines = entries.slice(0, 1000).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (entries.length > 1000) lines.push(`... and ${entries.length - 1000} more`);
    return { content: `${dir}\n${lines.join('\n') || '(empty)'}` };
  },
};

const Glob = {
  name: 'Glob',
  readOnly: true,
  concurrent: true,
  description:
    'Find files by glob pattern (e.g. "**/*.ts", "src/**/test_*.py"). Returns matching paths sorted by modification time, newest first. Skips node_modules, .git and build folders.',
  input_schema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob pattern' },
      path: { type: 'string', description: 'Directory to search in (default: working directory)' },
    },
    required: ['pattern'],
  },
  summarize: (i) => i.pattern,
  async run(input, ctx) {
    const base = resolvePath(ctx.cwd, input.path || '.');
    const files = await fg(input.pattern, { cwd: base, ignore: IGNORE_GLOBS, dot: true, absolute: true, onlyFiles: true, suppressErrors: true, followSymbolicLinks: false });
    const withTime = files.map((f) => ({ f: path.normalize(f), t: (statSafe(f) || {}).mtimeMs || 0 })).sort((a, b) => b.t - a.t);
    const shown = withTime.slice(0, 250).map((x) => displayPath(x.f, ctx.cwd));
    if (!shown.length) return { content: 'No files found.' };
    return { content: shown.join('\n') + (withTime.length > 250 ? `\n... (${withTime.length - 250} more; narrow the pattern)` : '') };
  },
};

const Grep = {
  name: 'Grep',
  readOnly: true,
  concurrent: true,
  description:
    'Search file contents with a regular expression (JavaScript regex syntax). output_mode: "files_with_matches" (default), "content" (matching lines with line numbers) or "count". ' +
    'Filter files with glob (e.g. "*.js", "**/*.{ts,tsx}"). Skips node_modules, .git, build folders and binary files.',
  input_schema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for' },
      path: { type: 'string', description: 'File or directory to search (default: working directory)' },
      glob: { type: 'string', description: 'Glob filter for file names' },
      output_mode: { type: 'string', enum: ['files_with_matches', 'content', 'count'] },
      case_insensitive: { type: 'boolean' },
      context: { type: 'integer', description: 'Lines of context around each match (content mode)' },
      multiline: { type: 'boolean', description: 'Let the pattern span lines' },
      head_limit: { type: 'integer', description: 'Maximum number of results (default 200)' },
    },
    required: ['pattern'],
  },
  summarize: (i) => i.pattern + (i.glob ? `  (${i.glob})` : ''),
  async run(input, ctx) {
    let re;
    try {
      re = new RegExp(input.pattern, `${input.case_insensitive ? 'i' : ''}${input.multiline ? 'ms' : ''}g`);
    } catch (e) {
      return { isError: true, content: `Invalid regex: ${e.message}` };
    }
    const base = resolvePath(ctx.cwd, input.path || '.');
    const st = statSafe(base);
    if (!st) return { isError: true, content: `Path not found: ${base}` };
    let files;
    if (st.isFile()) files = [base];
    else {
      let g = input.glob || '**/*';
      if (input.glob && !input.glob.includes('/')) g = `**/${input.glob}`;
      files = await fg(g, { cwd: base, ignore: IGNORE_GLOBS, dot: true, absolute: true, onlyFiles: true, suppressErrors: true });
    }
    const mode = input.output_mode || 'files_with_matches';
    const limit = input.head_limit || 200;
    const ctxLines = Math.min(input.context || 0, 10);
    const out = [];
    let total = 0;
    for (const f of files) {
      if (ctx.signal && ctx.signal.aborted) break;
      const fst = statSafe(f);
      if (!fst || fst.size > 2 * 1024 * 1024) continue;
      let buf;
      try {
        buf = fs.readFileSync(f);
      } catch {
        continue;
      }
      if (isBinary(buf)) continue;
      const text = buf.toString('utf8');
      re.lastIndex = 0;
      if (!re.test(text)) continue;
      const rel = displayPath(path.normalize(f), ctx.cwd);
      if (mode === 'files_with_matches') {
        out.push(rel);
      } else {
        const lines = text.split(/\r?\n/);
        const lineRe = new RegExp(input.pattern, input.case_insensitive ? 'i' : '');
        const hits = [];
        lines.forEach((l, i) => {
          if (lineRe.test(l)) hits.push(i);
        });
        if (mode === 'count') out.push(`${rel}:${hits.length}`);
        else {
          const shown = new Set();
          for (const h of hits) {
            for (let k = Math.max(0, h - ctxLines); k <= Math.min(lines.length - 1, h + ctxLines); k++) {
              if (shown.has(k)) continue;
              shown.add(k);
              out.push(`${rel}:${k + 1}${k === h ? ':' : '-'}${lines[k].slice(0, 500)}`);
            }
          }
        }
      }
      total++;
      if (out.length >= limit) break;
    }
    if (!out.length) return { content: 'No matches found.' };
    const shown = out.slice(0, limit);
    return { content: truncateMiddle(shown.join('\n'), 40000) + (out.length > limit ? `\n... (results limited to ${limit})` : '') };
  },
};

module.exports = { Read, Write, Edit, LS, Glob, Grep, applyEdit };
