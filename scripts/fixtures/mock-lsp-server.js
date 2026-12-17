'use strict';
// A tiny language server for tests. Language: lines "def NAME" define NAME; any word use refers to it.
// A line containing BAD gets an error diagnostic; a line containing TODO gets a warning.
const docs = new Map(); // uri -> text
let buf = Buffer.alloc(0);

function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function wordAt(text, pos) {
  const line = text.split(/\r?\n/)[pos.line] || '';
  let s = pos.character;
  let e = pos.character;
  while (s > 0 && /\w/.test(line[s - 1])) s--;
  while (e < line.length && /\w/.test(line[e])) e++;
  return line.slice(s, e);
}

function occurrences(word) {
  const out = [];
  for (const [uri, text] of docs) {
    text.split(/\r?\n/).forEach((l, i) => {
      const re = new RegExp(`\\b${word}\\b`, 'g');
      let m;
      while ((m = re.exec(l))) out.push({ uri, range: { start: { line: i, character: m.index }, end: { line: i, character: m.index + word.length } } });
    });
  }
  return out;
}

function definitions(word) {
  const out = [];
  for (const [uri, text] of docs) {
    text.split(/\r?\n/).forEach((l, i) => {
      const m = new RegExp(`^def (${word})\\b`).exec(l);
      if (m) out.push({ uri, range: { start: { line: i, character: 4 }, end: { line: i, character: 4 + word.length } } });
    });
  }
  return out;
}

function symbols(uri) {
  const text = docs.get(uri) || '';
  const out = [];
  text.split(/\r?\n/).forEach((l, i) => {
    const m = /^def (\w+)/.exec(l);
    if (m) {
      const r = { start: { line: i, character: 4 }, end: { line: i, character: 4 + m[1].length } };
      out.push({ name: m[1], kind: 12, range: r, selectionRange: r });
    }
  });
  return out;
}

function publish(uri) {
  const diagnostics = [];
  (docs.get(uri) || '').split(/\r?\n/).forEach((l, i) => {
    const b = l.indexOf('BAD');
    if (b >= 0) diagnostics.push({ range: { start: { line: i, character: b }, end: { line: i, character: b + 3 } }, severity: 1, message: "Unknown name 'BAD'", source: 'mock', code: 'E1' });
    const t = l.indexOf('TODO');
    if (t >= 0) diagnostics.push({ range: { start: { line: i, character: t }, end: { line: i, character: t + 4 } }, severity: 2, message: 'Unfinished work', source: 'mock' });
  });
  // Reported a little later, like a real server.
  setTimeout(() => send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } }), 50);
}

function handle(msg) {
  const p = msg.params || {};
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      // Ask the client something, as real servers do.
      send({ jsonrpc: '2.0', id: 'cfg-1', method: 'workspace/configuration', params: { items: [{ section: 'mock' }] } });
      return reply({ capabilities: { textDocumentSync: 1, definitionProvider: true, referencesProvider: true, hoverProvider: true, documentSymbolProvider: true, workspaceSymbolProvider: true, renameProvider: true, implementationProvider: true, callHierarchyProvider: true }, serverInfo: { name: 'mock-lsp' } });
    case 'initialized':
      return;
    case 'textDocument/didOpen':
      docs.set(p.textDocument.uri, p.textDocument.text);
      return publish(p.textDocument.uri);
    case 'textDocument/didChange':
      docs.set(p.textDocument.uri, p.contentChanges[p.contentChanges.length - 1].text);
      return publish(p.textDocument.uri);
    case 'textDocument/didSave':
      return;
    case 'textDocument/definition':
    case 'textDocument/implementation':
      return reply(definitions(wordAt(docs.get(p.textDocument.uri) || '', p.position)));
    case 'textDocument/references':
      return reply(occurrences(wordAt(docs.get(p.textDocument.uri) || '', p.position)));
    case 'textDocument/hover': {
      const w = wordAt(docs.get(p.textDocument.uri) || '', p.position);
      return reply(w ? { contents: { kind: 'markdown', value: `HOVER-MARKER \`${w}\`: function` } } : null);
    }
    case 'textDocument/documentSymbol':
      return reply(symbols(p.textDocument.uri));
    case 'workspace/symbol': {
      const out = [];
      for (const uri of docs.keys()) for (const s of symbols(uri)) if (s.name.includes(p.query)) out.push({ name: s.name, kind: s.kind, location: { uri, range: s.range } });
      return reply(out);
    }
    case 'textDocument/rename': {
      const changes = {};
      for (const o of occurrences(wordAt(docs.get(p.textDocument.uri) || '', p.position))) (changes[o.uri] = changes[o.uri] || []).push({ range: o.range, newText: p.newName });
      return reply({ changes });
    }
    case 'textDocument/prepareCallHierarchy': {
      const w = wordAt(docs.get(p.textDocument.uri) || '', p.position);
      const d = definitions(w)[0];
      return reply(d ? [{ name: w, kind: 12, uri: d.uri, range: d.range, selectionRange: d.range }] : null);
    }
    case 'callHierarchy/incomingCalls': {
      const name = p.item.name;
      const out = [];
      for (const [uri, text] of docs) {
        let current = null;
        text.split(/\r?\n/).forEach((l, i) => {
          const m = /^def (\w+)/.exec(l);
          if (m) current = { name: m[1], line: i };
          else if (current && new RegExp(`\\b${name}\\b`).test(l)) {
            const r = { start: { line: current.line, character: 4 }, end: { line: current.line, character: 4 + current.name.length } };
            out.push({ from: { name: current.name, kind: 12, uri, range: r, selectionRange: r }, fromRanges: [] });
          }
        });
      }
      return reply(out);
    }
    case 'callHierarchy/outgoingCalls':
      return reply([]);
    case 'shutdown':
      return reply(null);
    case 'exit':
      return process.exit(0);
    default:
      if (msg.id != null && msg.method) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
  }
}

process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const sep = buf.indexOf('\r\n\r\n');
    if (sep < 0) return;
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.slice(0, sep).toString())[1]);
    if (buf.length < sep + 4 + len) return;
    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString('utf8'));
    buf = buf.slice(sep + 4 + len);
    handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
