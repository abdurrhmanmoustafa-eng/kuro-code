'use strict';
// Turn files the user attaches (any type) into message content blocks.
//   images      -> image blocks (the model sees them)
//   PDFs        -> document blocks (native on Anthropic/OpenAI, path note elsewhere)
//   text/code   -> inlined text
//   other files -> a note with the path so the agent can work with it via tools
const fs = require('fs');
const path = require('path');
const { IMAGE_TYPES, isBinary } = require('./tools/util');

const MAX_INLINE_TEXT = 250000;

async function fileToBlocks(file, { normalizeImage } = {}) {
  const st = fs.statSync(file);
  const name = path.basename(file);
  const ext = path.extname(file).toLowerCase();
  if (st.isDirectory()) {
    return { kind: 'folder', name, path: file, blocks: [{ type: 'text', text: `<attached-folder path="${file}">The user attached this folder. Explore it with LS/Glob/Read as needed.</attached-folder>` }] };
  }
  if (IMAGE_TYPES[ext]) {
    let data = fs.readFileSync(file);
    let mediaType = IMAGE_TYPES[ext];
    if (normalizeImage) ({ data, mediaType } = await normalizeImage(data, mediaType));
    const b64 = Buffer.from(data).toString('base64');
    return { kind: 'image', name, path: file, size: st.size, preview: `data:${mediaType};base64,${b64}`, blocks: [{ type: 'text', text: `<attached-image path="${file}"/>` }, { type: 'image', mediaType, data: b64, name }] };
  }
  if (ext === '.pdf') {
    if (st.size > 30 * 1024 * 1024) return note(file, name, st.size, 'PDF too large to attach inline');
    const data = fs.readFileSync(file).toString('base64');
    return {
      kind: 'pdf',
      name,
      path: file,
      size: st.size,
      blocks: [{ type: 'document', mediaType: 'application/pdf', data, name, fallbackText: `<attached-file path="${file}" type="pdf" size="${st.size}">This model cannot read PDFs directly; use tools (e.g. pdftotext via Bash) if you need the text.</attached-file>` }],
    };
  }
  const buf = fs.readFileSync(file);
  if (!isBinary(buf)) {
    let text = buf.toString('utf8');
    let truncated = false;
    if (text.length > MAX_INLINE_TEXT) {
      text = text.slice(0, MAX_INLINE_TEXT);
      truncated = true;
    }
    return {
      kind: 'text',
      name,
      path: file,
      size: st.size,
      blocks: [{ type: 'text', text: `<attached-file path="${file}"${truncated ? ' truncated="true"' : ''}>\n${text}\n</attached-file>` }],
    };
  }
  return note(file, name, st.size, 'binary file');
}

function note(file, name, size, why) {
  return { kind: 'file', name, path: file, size, blocks: [{ type: 'text', text: `<attached-file path="${file}" size="${size}">(${why}; not inlined. Use tools to inspect it if needed.)</attached-file>` }] };
}

// Pasted/dropped data without a path on disk (e.g. a screenshot from the clipboard).
function dataToBlocks({ name, mimeType, dataBase64 }) {
  if (/^image\//.test(mimeType)) {
    return { kind: 'image', name, preview: `data:${mimeType};base64,${dataBase64}`, blocks: [{ type: 'image', mediaType: mimeType, data: dataBase64, name }] };
  }
  const text = Buffer.from(dataBase64, 'base64').toString('utf8');
  return { kind: 'text', name, blocks: [{ type: 'text', text: `<attached-file name="${name}">\n${text.slice(0, MAX_INLINE_TEXT)}\n</attached-file>` }] };
}

module.exports = { fileToBlocks, dataToBlocks };
