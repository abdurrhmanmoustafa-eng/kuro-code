'use strict';
// The LSP tool: ask the project's language server about code instead of searching text.
const fs = require('fs');
const path = require('path');
const { resolvePath, displayPath, statSafe } = require('./util');
const { SYMBOL_KINDS, formatDiagnostics, fromUri, toUri } = require('../lsp');

const OPERATIONS = ['goToDefinition', 'findReferences', 'hover', 'documentSymbol', 'workspaceSymbol', 'goToImplementation', 'incomingCalls', 'outgoingCalls', 'diagnostics', 'rename'];
const MAX_RESULTS = 100;

const lineCache = new Map();
function lineText(file, line) {
  try {
    let lines = lineCache.get(file);
    if (!lines) {
      lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lineCache.set(file, lines);
    }
    return (lines[line] || '').trim().slice(0, 160);
  } catch {
    return '';
  }
}

function fmtLoc(loc, cwd) {
  const uri = loc.uri || loc.targetUri;
  const range = loc.range || loc.targetSelectionRange || loc.targetRange;
  const file = fromUri(uri);
  const l = range.start.line;
  const text = lineText(file, l);
  return `${displayPath(file, cwd)}:${l + 1}:${range.start.character + 1}${text ? `  ${text}` : ''}`;
}

function listLocs(res, cwd, empty) {
  const locs = res == null ? [] : Array.isArray(res) ? res : [res];
  if (!locs.length) return empty;
  lineCache.clear();
  const lines = locs.slice(0, MAX_RESULTS).map((l) => fmtLoc(l, cwd));
  if (locs.length > MAX_RESULTS) lines.push(`… ${locs.length - MAX_RESULTS} more`);
  return `${locs.length} location${locs.length === 1 ? '' : 's'}:\n${lines.join('\n')}`;
}

function hoverText(h) {
  if (!h || !h.contents) return '';
  const c = h.contents;
  const one = (x) => (typeof x === 'string' ? x : x.value || '');
  return (Array.isArray(c) ? c.map(one) : [one(c)]).filter(Boolean).join('\n\n').trim();
}

function symbolLines(syms, cwd, depth = 0, out = []) {
  for (const s of syms || []) {
    if (out.length >= 300) break;
    const range = s.selectionRange || s.range || (s.location && s.location.range);
    const where = s.location && !s.selectionRange ? `${displayPath(fromUri(s.location.uri), cwd)}:${range.start.line + 1}` : `line ${range.start.line + 1}`;
    out.push(`${'  '.repeat(depth)}${s.name} (${SYMBOL_KINDS[s.kind] || 'symbol'}) ${where}${s.containerName ? ` in ${s.containerName}` : ''}`);
    if (s.children) symbolLines(s.children, cwd, depth + 1, out);
  }
  return out;
}

// The position to ask about: 1-based line and column, or the first match of `symbol` on that line.
function position(input, file) {
  const line = Number(input.line);
  if (!Number.isInteger(line) || line < 1) throw new Error('line (1-based) is required for this operation.');
  let ch = input.character != null ? Number(input.character) : null;
  const text = (fs.readFileSync(file, 'utf8').split(/\r?\n/)[line - 1]) ?? null;
  if (text == null) throw new Error(`${file} has no line ${line}.`);
  if (input.symbol) {
    const re = new RegExp(`(^|[^\\w$])(${String(input.symbol).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![\\w$])`);
    const m = re.exec(text);
    if (!m) throw new Error(`"${input.symbol}" is not on line ${line}: ${text.trim().slice(0, 120)}`);
    ch = m.index + m[1].length + 1;
  }
  if (!Number.isInteger(ch) || ch < 1) throw new Error('Give character (1-based column) or symbol (a name on that line).');
  return { line: line - 1, character: ch - 1 };
}

const LSP = {
  name: 'LSP',
  readOnly: true,
  description(ctx) {
    return (
      'Ask the language server about code (more exact than text search): goToDefinition, findReferences, hover (type and docs), documentSymbol (outline of a file), ' +
      'workspaceSymbol (find a symbol by name across the project), goToImplementation, incomingCalls / outgoingCalls (call hierarchy), diagnostics (errors and warnings in a file), ' +
      'and rename (lists every change a rename needs; apply them yourself with Edit/MultiEdit). Positions are 1-based; give symbol (a name on that line) instead of character if unsure of the column.' +
      (ctx && ctx.languages ? ` Servers available for: ${ctx.languages}.` : '')
    );
  },
  input_schema: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: OPERATIONS },
      file_path: { type: 'string', description: 'File to ask about (for workspaceSymbol: any file in the language)' },
      line: { type: 'integer', description: 'Line number (1-based)' },
      character: { type: 'integer', description: 'Column (1-based)' },
      symbol: { type: 'string', description: 'Name on that line to use as the position, instead of character' },
      query: { type: 'string', description: 'Symbol name to search for (workspaceSymbol)' },
      new_name: { type: 'string', description: 'New name (rename)' },
    },
    required: ['operation', 'file_path'],
  },
  summarize: (i, ctx) => `${i.operation} ${displayPath(resolvePath(ctx.cwd, i.file_path || '.'), ctx.cwd)}${i.line ? `:${i.line}` : ''}${i.symbol ? ` ${i.symbol}` : i.query ? ` ${i.query}` : ''}`,
  async run(input, ctx) {
    const lsp = ctx.services && ctx.services.lsp;
    if (!lsp) return { isError: true, content: 'Code intelligence is off. Turn it on in Settings → General.' };
    if (!OPERATIONS.includes(input.operation)) return { isError: true, content: `operation must be one of ${OPERATIONS.join(', ')}` };
    const file = resolvePath(ctx.cwd, input.file_path);
    const st = statSafe(file);
    if (!st || st.isDirectory()) return { isError: true, content: `File does not exist: ${file}` };
    const root = ctx.projectRoot || ctx.cwd;
    let client;
    try {
      client = await lsp.clientFor(file, root);
    } catch (e) {
      return { isError: true, content: e.message };
    }
    if (!client) {
      const langs = lsp.languages(root).map((l) => l.extensions.join(' ')).join(', ');
      return { isError: true, content: `No language server handles ${path.extname(file) || 'this file'}${langs ? ` (servers here cover: ${langs})` : ''}. Use Grep and Read instead.` };
    }
    client.sync(file);
    const doc = { uri: toUri(file) };
    const op = input.operation;
    try {
      if (op === 'diagnostics') {
        const items = await lsp.diagnosticsFor(file, root, { wait: 5000, startWait: 15000 });
        if (items == null) return { content: 'The language server sent no diagnostics for this file (it may not report them until the file changes).' };
        const all = items.length;
        const f = formatDiagnostics(items, 60);
        return { content: f.count ? `${f.count} problem${f.count === 1 ? '' : 's'} (${f.errors} error${f.errors === 1 ? '' : 's'}) in ${displayPath(file, ctx.cwd)}:\n${f.text}` : `No errors or warnings in ${displayPath(file, ctx.cwd)}${all ? ` (${all} hints)` : ''}.` };
      }
      if (op === 'documentSymbol') {
        const r = await client.request('textDocument/documentSymbol', { textDocument: doc });
        const lines = symbolLines(r, ctx.cwd);
        return { content: lines.length ? `Symbols in ${displayPath(file, ctx.cwd)}:\n${lines.join('\n')}` : 'No symbols found.' };
      }
      if (op === 'workspaceSymbol') {
        if (!input.query) return { isError: true, content: 'query is required for workspaceSymbol.' };
        const r = await client.request('workspace/symbol', { query: String(input.query) });
        const lines = symbolLines((r || []).slice(0, MAX_RESULTS), ctx.cwd);
        return { content: lines.length ? `${(r || []).length} symbol${(r || []).length === 1 ? '' : 's'} matching "${input.query}":\n${lines.join('\n')}` : `No symbols match "${input.query}".` };
      }
      const pos = position(input, file);
      const at = { textDocument: doc, position: pos };
      if (op === 'goToDefinition') return { content: listLocs(await client.request('textDocument/definition', at), ctx.cwd, 'No definition found.') };
      if (op === 'goToImplementation') return { content: listLocs(await client.request('textDocument/implementation', at), ctx.cwd, 'No implementation found.') };
      if (op === 'findReferences') return { content: listLocs(await client.request('textDocument/references', { ...at, context: { includeDeclaration: true } }), ctx.cwd, 'No references found.') };
      if (op === 'hover') return { content: hoverText(await client.request('textDocument/hover', at)) || 'Nothing to show here.' };
      if (op === 'incomingCalls' || op === 'outgoingCalls') {
        const items = await client.request('textDocument/prepareCallHierarchy', at);
        if (!items || !items.length) return { content: 'No function at that position.' };
        const calls = await client.request(`callHierarchy/${op}`, { item: items[0] });
        if (!calls || !calls.length) return { content: op === 'incomingCalls' ? `Nothing calls ${items[0].name}.` : `${items[0].name} calls nothing.` };
        const lines = calls.slice(0, MAX_RESULTS).map((c) => {
          const it = c.from || c.to;
          return `${it.name} (${SYMBOL_KINDS[it.kind] || 'symbol'}) ${displayPath(fromUri(it.uri), ctx.cwd)}:${it.selectionRange.start.line + 1}`;
        });
        return { content: `${op === 'incomingCalls' ? 'Called by' : 'Calls'} (${calls.length}):\n${lines.join('\n')}` };
      }
      if (op === 'rename') {
        if (!input.new_name) return { isError: true, content: 'new_name is required for rename.' };
        const we = await client.request('textDocument/rename', { ...at, newName: String(input.new_name) });
        const changes = [];
        for (const [u, edits] of Object.entries((we && we.changes) || {})) changes.push({ uri: u, edits });
        for (const dc of (we && we.documentChanges) || []) if (dc.textDocument && dc.edits) changes.push({ uri: dc.textDocument.uri, edits: dc.edits });
        if (!changes.length) return { content: 'The language server proposes no changes for this rename.' };
        lineCache.clear();
        const total = changes.reduce((n, c) => n + c.edits.length, 0);
        const out = [`Renaming needs ${total} change${total === 1 ? '' : 's'} in ${changes.length} file${changes.length === 1 ? '' : 's'}. Nothing was changed yet: apply these with Edit or MultiEdit.`];
        for (const c of changes) {
          const f = fromUri(c.uri);
          out.push(`\n${displayPath(f, ctx.cwd)}:`);
          for (const e of c.edits.slice(0, 200)) out.push(`  ${e.range.start.line + 1}:${e.range.start.character + 1} → "${e.newText}"   ${lineText(f, e.range.start.line)}`);
        }
        return { content: out.join('\n') };
      }
    } catch (e) {
      return { isError: true, content: `${op} failed: ${e.message}` };
    }
    return { isError: true, content: 'Unknown operation.' };
  },
};

module.exports = { LSP, OPERATIONS };
