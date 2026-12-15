'use strict';
const fs = require('fs');
const path = require('path');

const IGNORE_DIRS = ['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'coverage', '__pycache__', '.venv', 'venv', 'target', '.cache', '.turbo', '.idea'];
const IGNORE_GLOBS = IGNORE_DIRS.map((d) => `**/${d}/**`);

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

// Resolve a model-supplied path against the working directory. Accepts
// Windows paths, POSIX paths and Git-Bash style "/c/Users/..." paths.
function resolvePath(cwd, p) {
  if (!p || typeof p !== 'string') throw new Error('A path is required');
  let s = p.trim().replace(/^["']|["']$/g, '');
  if (process.platform === 'win32') {
    const m = /^\/([a-zA-Z])(\/.*)?$/.exec(s);
    if (m) s = `${m[1].toUpperCase()}:${(m[2] || '/').replace(/\//g, '\\')}`;
  }
  if (s.startsWith('~')) s = path.join(require('os').homedir(), s.slice(1));
  return path.isAbsolute(s) ? path.normalize(s) : path.resolve(cwd, s);
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function truncateMiddle(text, max = 30000) {
  if (!text || text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n\n... [${text.length - max} characters truncated] ...\n\n${text.slice(-tail)}`;
}

function displayPath(p, cwd) {
  if (cwd && isInside(p, cwd)) return path.relative(cwd, p) || '.';
  return p;
}

function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

// Minimal JSON-schema check used on every tool input before it runs
// (streamed tool inputs are not validated server-side).
function validateInput(schema, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Tool input must be a JSON object';
  if (input.__invalid_json !== undefined) return `Tool input was not valid JSON: ${String(input.__invalid_json).slice(0, 300)}`;
  if (!schema || !schema.properties) return null;
  for (const key of schema.required || []) {
    if (input[key] === undefined || input[key] === null) return `Missing required parameter "${key}"`;
  }
  for (const [key, val] of Object.entries(input)) {
    const prop = schema.properties[key];
    if (!prop || !prop.type || val === undefined || val === null) continue;
    const types = Array.isArray(prop.type) ? prop.type : [prop.type];
    const actual = Array.isArray(val) ? 'array' : typeof val;
    const ok = types.some((t) => t === actual || (t === 'integer' && actual === 'number') || (t === 'number' && actual === 'number'));
    if (!ok) return `Parameter "${key}" should be ${types.join(' or ')}, got ${actual}`;
  }
  return null;
}

module.exports = { IGNORE_DIRS, IGNORE_GLOBS, IMAGE_TYPES, resolvePath, isInside, isBinary, truncateMiddle, displayPath, statSafe, validateInput };
