'use strict';
// Git helpers for the Changes panel, worktree sessions and subagents that work in their own worktree.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const WORKTREE_DIR = path.join('.k3labs', 'worktrees');

function git(args, cwd, { timeout = 20000, maxBuffer = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, maxBuffer, windowsHide: true, encoding: 'buffer', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout ? stdout.toString('utf8') : '', stderr: stderr ? stderr.toString('utf8').trim() : err ? err.message : '', buffer: stdout });
    });
  });
}

async function must(args, cwd, opts) {
  const r = await git(args, cwd, opts);
  if (r.code !== 0) throw new Error(r.stderr || `git ${args[0]} failed`);
  return r.stdout;
}

async function repoRoot(dir) {
  if (!dir) return null;
  const r = await git(['rev-parse', '--show-toplevel'], dir, { timeout: 5000 });
  return r.code === 0 ? path.normalize(r.stdout.trim()) : null;
}

// Synchronous check used in the system prompt: is this folder a linked worktree, and of what?
function worktreeInfo(dir) {
  let d = path.resolve(dir || '.');
  for (;;) {
    const g = path.join(d, '.git');
    let st = null;
    try {
      st = fs.statSync(g);
    } catch {
      /* keep looking up */
    }
    if (st) {
      if (st.isDirectory()) return null;
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, 'utf8'));
      if (!m) return null;
      const gitdir = path.resolve(d, m[1].trim());
      const wt = /[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(gitdir);
      if (!wt) return null;
      let branch = null;
      try {
        const head = fs.readFileSync(path.join(gitdir, 'HEAD'), 'utf8').trim();
        branch = head.startsWith('ref: refs/heads/') ? head.slice(16) : head.slice(0, 12);
      } catch {
        /* detached or unreadable */
      }
      return { path: d, repo: path.dirname(gitdir.slice(0, wt.index + 5)), branch };
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

const STATUS = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed', U: 'conflict', '?': 'untracked' };

// Branch, upstream, ahead/behind and every changed file.
async function status(dir) {
  const root = await repoRoot(dir);
  if (!root) return { repo: false };
  const r = await git(['status', '--porcelain=v1', '--branch', '-z', '--untracked-files=all'], root);
  if (r.code !== 0) return { repo: true, root, error: r.stderr };
  const parts = r.stdout.split('\0');
  let branch = null;
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const h = p.slice(3);
      const m = /^(?:No commits yet on |Initial commit on )?(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/.exec(h);
      if (m) {
        branch = m[1] === 'HEAD (no branch)' ? null : m[1];
        upstream = m[2] || null;
        const a = /ahead (\d+)/.exec(m[3] || '');
        const b = /behind (\d+)/.exec(m[3] || '');
        ahead = a ? Number(a[1]) : 0;
        behind = b ? Number(b[1]) : 0;
      }
      continue;
    }
    const x = p[0];
    const y = p[1];
    const file = p.slice(3);
    let from = null;
    if (x === 'R' || x === 'C') from = parts[++i];
    const conflict = x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
    const code = conflict ? 'U' : x === '?' ? '?' : x !== ' ' ? x : y;
    files.push({ path: file.replace(/\/$/, ''), from, staged: x !== ' ' && x !== '?' && !conflict, unstaged: y !== ' ' || x === '?', code, label: STATUS[code] || 'changed' });
  }
  const wt = worktreeInfo(root);
  const rem = await git(['remote'], root, { timeout: 5000 });
  const remotes = rem.code === 0 ? rem.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  return { repo: true, root, branch, upstream, ahead, behind, files, worktree: wt, remotes };
}

async function showFile(root, ref, file) {
  const r = await git(['show', `${ref}:${file.replace(/\\/g, '/')}`], root);
  return r.code === 0 ? r.buffer : null;
}

const isBinary = (buf) => !!buf && buf.slice(0, 8000).includes(0);

// Old and new text of one file, for the diff view: HEAD against the working tree (or the index when staged).
async function fileDiff(dir, file, { staged = false } = {}) {
  const root = await repoRoot(dir);
  if (!root) throw new Error('Not a git repository');
  const abs = path.resolve(root, file);
  if (!abs.startsWith(root)) throw new Error('That file is outside the repository');
  const oldBuf = await showFile(root, 'HEAD', file);
  let newBuf = null;
  if (staged) newBuf = await showFile(root, '', file);
  else {
    try {
      newBuf = fs.readFileSync(abs);
    } catch {
      newBuf = null;
    }
  }
  if (isBinary(oldBuf) || isBinary(newBuf)) return { file, binary: true };
  const cap = (b) => (b ? b.toString('utf8').slice(0, 400000) : '');
  return { file, oldText: cap(oldBuf), newText: cap(newBuf) };
}

async function stage(dir, files) {
  const root = await repoRoot(dir);
  await must(['add', '--', ...files], root);
}

async function unstage(dir, files) {
  const root = await repoRoot(dir);
  const head = await git(['rev-parse', '--verify', 'HEAD'], root);
  if (head.code === 0) await must(['reset', '-q', 'HEAD', '--', ...files], root);
  else await must(['rm', '--cached', '-q', '--', ...files], root);
}

// Commit what is staged, or everything when nothing is staged and `all` is set.
async function commit(dir, message, { all = false } = {}) {
  const root = await repoRoot(dir);
  if (!root) throw new Error('Not a git repository');
  if (!String(message || '').trim()) throw new Error('Write a commit message first.');
  const st = await status(root);
  const staged = st.files.filter((f) => f.staged).length;
  if (!staged) {
    if (!all) throw new Error('Nothing is staged.');
    if (!st.files.length) throw new Error('There is nothing to commit.');
    await must(['add', '-A'], root);
  }
  const out = await must(['commit', '-q', '-m', String(message)], root);
  const hash = (await must(['rev-parse', '--short', 'HEAD'], root)).trim();
  return { hash, output: out.trim() };
}

async function log(dir, n = 8) {
  const root = await repoRoot(dir);
  if (!root) return [];
  const r = await git(['log', `-${n}`, '--pretty=format:%h%x1f%s%x1f%an%x1f%cr'], root);
  if (r.code !== 0) return [];
  return r.stdout.split('\n').filter(Boolean).map((l) => {
    const [hash, subject, author, when] = l.split('\x1f');
    return { hash, subject, author, when };
  });
}

async function push(dir) {
  const root = await repoRoot(dir);
  const st = await status(root);
  if (!st.branch) throw new Error('Not on a branch.');
  const args = st.upstream ? ['push'] : ['push', '-u', 'origin', st.branch];
  const r = await git(args, root, { timeout: 120000 });
  if (r.code !== 0) throw new Error(r.stderr || 'git push failed');
  return { output: r.stderr || r.stdout };
}

// ------------------------------------------------------------- worktrees
async function commonDir(root) {
  const d = (await must(['rev-parse', '--git-common-dir'], root)).trim();
  return path.resolve(root, d);
}

// The folder of the main checkout, even when called from inside a worktree.
async function mainRoot(dir) {
  const root = await repoRoot(dir);
  if (!root) return null;
  const common = await commonDir(root);
  return path.basename(common) === '.git' ? path.dirname(common) : root;
}

function slug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 48);
}

// New worktree in <repo>/.k3labs/worktrees/<name> on branch k3/<name>, from `base` (default HEAD).
async function createWorktree(dir, name, { base = 'HEAD', branchPrefix = 'k3/' } = {}) {
  const repo = await mainRoot(dir);
  if (!repo) throw new Error('This folder is not a git repository.');
  const head = await git(['rev-parse', '--verify', 'HEAD'], repo);
  if (head.code !== 0) throw new Error('The repository has no commits yet. Make a first commit before using worktrees.');
  let s = slug(name) || `session-${Date.now().toString(36)}`;
  let wtPath = path.join(repo, WORKTREE_DIR, s);
  let branch = `${branchPrefix}${s}`;
  for (let i = 2; fs.existsSync(wtPath) || (await git(['rev-parse', '--verify', `refs/heads/${branch}`], repo)).code === 0; i++) {
    wtPath = path.join(repo, WORKTREE_DIR, `${s}-${i}`);
    branch = `${branchPrefix}${s}-${i}`;
  }
  // Keep the worktrees folder out of the main checkout's changes.
  try {
    const excl = path.join(await commonDir(repo), 'info', 'exclude');
    const cur = fs.existsSync(excl) ? fs.readFileSync(excl, 'utf8') : '';
    if (!/^\/?\.k3labs\/worktrees\/?$/m.test(cur)) {
      fs.mkdirSync(path.dirname(excl), { recursive: true });
      fs.appendFileSync(excl, `${cur && !cur.endsWith('\n') ? '\n' : ''}/.k3labs/worktrees/\n`);
    }
  } catch {
    /* not fatal */
  }
  await must(['worktree', 'add', '-b', branch, wtPath, base], repo, { timeout: 120000 });
  return { path: wtPath, branch, repo, base };
}

async function listWorktrees(dir) {
  const repo = await mainRoot(dir);
  if (!repo) return [];
  const out = await must(['worktree', 'list', '--porcelain'], repo);
  const list = [];
  let cur = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: path.normalize(line.slice(9)), branch: null, head: null, main: !list.length };
      list.push(cur);
    } else if (cur && line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5, 17);
    else if (cur && line === 'locked') cur.locked = true;
    else if (cur && line.startsWith('prunable')) cur.prunable = true;
  }
  return list;
}

// Uncommitted files and commits made since `base` in a worktree.
async function worktreeChanges(wtPath, base) {
  const st = await status(wtPath);
  let commits = 0;
  if (base) {
    const r = await git(['rev-list', '--count', `${base}..HEAD`], wtPath);
    commits = r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
  }
  return { dirty: (st.files || []).length, commits, branch: st.branch };
}

// Remove a worktree; refuses when it has uncommitted changes unless `force`. Deletes its branch only when merged or asked.
async function removeWorktree(dir, wtPath, { force = false, deleteBranch = false } = {}) {
  const repo = await mainRoot(dir);
  if (!repo) throw new Error('Not a git repository');
  const list = await listWorktrees(repo);
  const wt = list.find((w) => !w.main && path.resolve(w.path).toLowerCase() === path.resolve(wtPath).toLowerCase());
  if (!wt) throw new Error('That folder is not a worktree of this repository.');
  const args = ['worktree', 'remove', ...(force ? ['--force'] : []), wt.path];
  const r = await git(args, repo, { timeout: 60000 });
  if (r.code !== 0) throw new Error(/contains modified or untracked files/.test(r.stderr) ? 'The worktree has uncommitted changes. Commit them or remove it anyway.' : r.stderr);
  if (deleteBranch && wt.branch) await git(['branch', force ? '-D' : '-d', wt.branch], repo);
  return { removed: wt.path, branch: wt.branch };
}

module.exports = { git, repoRoot, mainRoot, worktreeInfo, status, fileDiff, stage, unstage, commit, log, push, createWorktree, listWorktrees, worktreeChanges, removeWorktree, WORKTREE_DIR, slug };
