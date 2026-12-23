'use strict';
// Permission rules, command risk assessment and protected paths.
//
// Rules use the Claude Code syntax, so existing .claude/settings.json files work as they are:
//   "Bash"                      every command
//   "Bash(npm run test:*)"      commands that start with "npm run test"
//   "Bash(git * --force*)"      * matches anything
//   "Read(./secrets/**)"        reads under <project>/secrets   (Read covers Read, LS, Glob, Grep)
//   "Edit(src/**)"              edits under <project>/src       (Edit covers Edit, Write, MultiEdit, NotebookEdit)
//   "Read(~/.aws/**)"           home-relative;  "Read(//c/data/**)" absolute
//   "WebFetch(domain:example.com)"   that host and its subdomains
//   "mcp__github" / "mcp__github__create_issue" / "mcp__github__*"
//   "Task(explore)"             one subagent type
//
// Order of evaluation, first match wins:
//   1. Kuro Code's own data folder (keys, sessions)          -> deny, always
//   2. deny rules                                        -> deny, in every mode, never overridden
//   3. ask rules                                         -> ask, even in Full auto
//   4. credential files, high-risk commands              -> ask, even in Full auto,
//                                                           unless a specific allow rule names them
//   5. allow rules                                       -> allow
//   6. the session's permission mode                     -> decided by the caller

const fs = require('fs');
const os = require('os');
const path = require('path');

const READ_TOOLS = new Set(['Read', 'LS', 'Glob', 'Grep', 'NotebookRead', 'LSP']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

function parseRule(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const m = /^([A-Za-z0-9_*.-]+)\s*(?:\(([\s\S]*)\))?$/.exec(s);
  if (!m) return null;
  return { raw: s, tool: m[1], spec: m[2] == null ? null : m[2].trim() };
}

function parseRules(list) {
  return (Array.isArray(list) ? list : []).map(parseRule).filter(Boolean);
}

// ------------------------------------------------------------------ paths

function norm(p) {
  let s = String(p || '').replace(/\\/g, '/');
  if (/^\/[a-z]\//i.test(s)) s = `${s[1]}:${s.slice(2)}`; // /c/Users -> c:/Users (Git Bash form)
  s = s.replace(/\/+$/, '') || '/';
  return CASE_INSENSITIVE ? s.toLowerCase() : s;
}

function globToRegex(glob) {
  // a trailing "/**" also matches the folder itself
  if (glob.endsWith('/**')) return `${globToRegex(glob.slice(0, -3))}(?:/.*)?`;
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // "**/" matches zero or more folders; a trailing "**" matches everything below
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return re;
}

// Turn a rule's path pattern into an absolute-path regex, Claude Code style.
function pathPatternRegex(spec, { cwd, home }) {
  let p = String(spec).trim().replace(/\\/g, '/');
  let base;
  if (p.startsWith('//')) {
    base = '';
    p = p.slice(1); // "//c/x" -> "/c/x"
    if (/^\/[a-z](\/|$)/i.test(p)) p = `${p[1]}:${p.slice(2)}`;
  } else if (p.startsWith('~/') || p === '~') {
    base = norm(home);
    p = p.slice(1);
  } else if (p.startsWith('/')) {
    base = norm(cwd);
  } else if (p.startsWith('./')) {
    base = norm(cwd);
    p = p.slice(1);
  } else if (!p.includes('/')) {
    // a bare name ("*.env", ".env") matches at any depth, like .gitignore
    base = norm(cwd);
    p = `/**/${p}`;
  } else {
    base = norm(cwd);
    p = `/${p}`;
  }
  if (CASE_INSENSITIVE) p = p.toLowerCase();
  const full = base === '' ? p : `${base}${p}`;
  return new RegExp(`^${globToRegex(full)}$`);
}

// A pattern that names a folder covers everything inside it.
function pathMatches(regex, absPath) {
  let cur = norm(absPath);
  for (let i = 0; i < 64; i++) {
    if (regex.test(cur)) return true;
    const up = cur.replace(/\/[^/]*$/, '');
    if (!up || up === cur) break;
    cur = up;
  }
  return false;
}

// Resolve symlinks and junctions on the deepest part of the path that exists, so a link inside
// the project that points elsewhere is judged by where it really leads.
function realPath(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (let i = 0; i < 64; i++) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
  return path.resolve(p);
}

function isInsideReal(file, dir) {
  const f = norm(realPath(file));
  const d = norm(realPath(dir));
  return f === d || f.startsWith(d.endsWith('/') ? d : `${d}/`);
}

// ------------------------------------------------------------------ sensitive files

const SECRET_FILES = [
  '~/.ssh/**',
  '~/.aws/credentials',
  '~/.aws/config',
  '~/.azure/**',
  '~/.config/gcloud/**',
  '~/.kube/config',
  '~/.docker/config.json',
  '~/.npmrc',
  '~/.pypirc',
  '~/.netrc',
  '~/.git-credentials',
  '~/.config/gh/hosts.yml',
  '~/.gnupg/**',
  '~/.claude/.credentials.json',
  '~/AppData/Roaming/Microsoft/Credentials/**',
  '~/AppData/Local/Microsoft/Credentials/**',
  '~/AppData/Local/Google/Chrome/User Data/**',
  '~/AppData/Local/Microsoft/Edge/User Data/**',
  '~/AppData/Roaming/Mozilla/Firefox/Profiles/**',
  '~/Library/Keychains/**',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  '.env',
  '.env.*',
];
const SECRET_OK = /\.env\.(example|sample|template|dist|defaults)$/i;

function secretRegexes(cwd, home) {
  return SECRET_FILES.map((p) => pathPatternRegex(p, { cwd, home }));
}

// null, or why this file needs the user's say-so
function sensitivePath(abs, { cwd, home, protectedPaths = [] }) {
  if (!abs) return null;
  for (const pp of protectedPaths) {
    if (pp && isInsideReal(abs, pp)) return { level: 'deny', reason: "Kuro Code's own data folder (API keys, sessions, settings)" };
  }
  if (SECRET_OK.test(abs)) return null;
  const real = realPath(abs);
  const rx = secretRegexes(cwd, home);
  // Bare names like ".env" and "*.pem" match anywhere; check by file name too, for paths outside cwd.
  const name = path.basename(real);
  if (rx.some((r) => pathMatches(r, real)) || /^(\.env(\..+)?|id_(rsa|ed25519|ecdsa)[^/]*|.+\.(pem|key|p12|pfx))$/i.test(name)) {
    return { level: 'ask', reason: 'a credentials or secrets file' };
  }
  return null;
}

// ------------------------------------------------------------------ commands

// Split a shell command into its simple commands (outside quotes), on ; && || | and newlines.
function splitCommand(cmd) {
  const parts = [];
  let cur = '';
  let q = null;
  const s = String(cmd || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === q && s[i - 1] !== '\\') q = null;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && s[i + 1] === '&')) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      if ((c === '|' && s[i + 1] === '|') || (c === '&' && s[i + 1] === '&')) i++;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// Drop wrappers that do not change what runs: env assignments, sudo, timeout, nice, command.
function coreCommand(part) {
  let s = part.trim();
  for (let i = 0; i < 6; i++) {
    const before = s;
    s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '');
    s = s.replace(/^(?:sudo(?:\s+-\S+)*|nohup|time|nice(?:\s+-n\s*\d+)?|command|exec|timeout\s+(?:-\S+\s+)*\S+)\s+/, '');
    if (s === before) break;
  }
  return s;
}

function commandMatches(spec, command) {
  const cmd = command.trim().replace(/\s+/g, ' ');
  const sp = spec.trim().replace(/\s+/g, ' ');
  if (sp === '*' || sp === '') return true;
  if (sp.endsWith(':*')) {
    const prefix = sp.slice(0, -2);
    return cmd === prefix || cmd.startsWith(`${prefix} `) || cmd.startsWith(prefix) && /^[\s:]/.test(cmd.slice(prefix.length));
  }
  if (sp.includes('*')) {
    const re = new RegExp(`^${sp.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
    return re.test(cmd);
  }
  return cmd === sp;
}

const HIGH_RISK = [
  [/\brm\s+(-[a-z]*\s+)*-[a-z]*r[a-z]*f?[a-z]*\s+(-\S+\s+)*["']?(\/|~|\$HOME|[a-z]:[\\/]?|\/\*|\.\.?)(["'\s]|$)/i, 'deletes a whole drive, the home folder or the project'],
  [/\brm\s+(-[a-z]*\s+)*-[a-z]*[rf][a-z]*\s+.*--no-preserve-root/i, 'deletes from the root folder'],
  [/\bRemove-Item\b[^|;]*-Recurse[^|;]*\s["']?([a-z]:\\?|\\|~|\$HOME|\$env:USERPROFILE)["']?(\s|$)/i, 'deletes a whole drive or the home folder'],
  [/\b(rd|rmdir)\s+\/s\b[^|;]*\s["']?[a-z]:\\?["']?(\s|$)/i, 'deletes a whole drive'],
  [/\b(mkfs(\.\w+)?|diskpart|fdisk|parted|wipefs)\b|\bformat(\.com)?\s+[a-z]:/i, 'formats or repartitions a disk'],
  [/\bdd\b[^|;]*\bof=\/dev\//i, 'writes straight to a disk device'],
  [/>\s*\/dev\/(sd[a-z]|nvme|disk)/i, 'writes straight to a disk device'],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, 'a fork bomb'],
  [/\b(curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^|;]*\|\s*(sudo\s+)?(sh|bash|zsh|python3?|node|iex|Invoke-Expression|pwsh|powershell)\b/i, 'downloads code and runs it straight away'],
  [/\b(iex|Invoke-Expression)\b[^;]*\b(DownloadString|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b/i, 'downloads code and runs it straight away'],
  [/\bgit\s+push\b[^;|&]*(\s--force\b|\s-f\b|\s--force-with-lease\b|\s\+\S)/i, 'force-pushes, which can overwrite other people\'s commits'],
  [/\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f[a-z]*d|clean\s+-[a-z]*d[a-z]*f|checkout\s+--\s+\.|restore\s+(--staged\s+)?\.)/i, 'throws away uncommitted work'],
  [/\bgit\s+(filter-branch|filter-repo)\b|\bgit\s+push\s+\S+\s+--delete\b|\bgit\s+push\s+\S+\s+:\S/i, 'rewrites or deletes shared git history'],
  [/\b(shutdown|reboot|poweroff|halt|Stop-Computer|Restart-Computer)\b/i, 'shuts down or restarts the computer'],
  [/\breg(\.exe)?\s+(delete|add)\s+HK(LM|EY_LOCAL_MACHINE)/i, 'changes machine-wide registry settings'],
  [/\b(Set-MpPreference|netsh\s+advfirewall|ufw\s+disable|iptables\s+-F|setenforce\s+0|Disable-WindowsOptionalFeature)\b/i, 'changes security or firewall settings'],
  [/\bchmod\s+(-R\s+)?[0-7]*777\s+(\/|~)(\s|$)/i, 'makes system files writable by everyone'],
  [/\b(npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b|\bdocker\s+push\b/i, 'publishes a package for anyone to download'],
  [/\b(gh\s+(repo\s+delete|release\s+delete)|gh\s+api\s+-X\s*DELETE)\b/i, 'deletes something on GitHub'],
  [/\b(crontab\s+-r|schtasks\s+\/delete)\b/i, 'deletes scheduled tasks'],
];
const MEDIUM_RISK = [
  [/\bgit\s+push\b/i, 'pushes commits to a remote'],
  [/\bgit\s+(rebase|commit\s+--amend|branch\s+-D|stash\s+(drop|clear)|tag\s+-d)\b/i, 'rewrites or deletes local git history'],
  [/\brm\s+(-[a-z]*\s+)*-[a-z]*r/i, 'deletes folders'],
  [/\bRemove-Item\b[^|;]*-Recurse/i, 'deletes folders'],
  [/\b(sudo|runas|Start-Process\b[^|;]*-Verb\s+RunAs)\b/i, 'runs as administrator'],
  [/\b(npm|pnpm|yarn)\s+(i|install|add)\s+(-g|--global)\b|\bpip3?\s+install\b|\b(winget|choco|scoop|brew|apt(-get)?|dnf|yum)\s+install\b/i, 'installs software'],
  [/\b(curl|wget)\b[^|;]*\s(-X\s*(POST|PUT|DELETE|PATCH)|--data|-d\s)/i, 'sends data to a server'],
  [/\b(printenv|env)\s*($|\|)|\bGet-ChildItem\s+env:|\bset\s*$|\bdir\s+env:/i, 'prints environment variables, which can contain secrets'],
  [/\b(kill|pkill|killall|taskkill|Stop-Process)\b/i, 'stops other programs'],
  [/\bdocker\s+(rm|rmi|system\s+prune|volume\s+rm)\b/i, 'deletes Docker containers, images or volumes'],
];

// How dangerous a shell command looks. Heuristic: it flags commands for a closer look; it is not
// a sandbox, and deny rules stay the way to forbid something outright.
function assessCommand(command, { home = os.homedir(), cwd, protectedPaths = [] } = {}) {
  const cmd = String(command || '');
  const reasons = [];
  let level = 'low';
  for (const [re, why] of HIGH_RISK) {
    if (re.test(cmd)) {
      level = 'high';
      if (!reasons.includes(why)) reasons.push(why);
    }
  }
  // Commands that read credential files, or reach into Kuro Code's own data folder.
  const lower = cmd.replace(/\\/g, '/').toLowerCase();
  const homeN = norm(home).toLowerCase();
  for (const pp of protectedPaths) {
    const p = norm(pp).toLowerCase();
    if (p && (lower.includes(p) || lower.includes(p.replace(/^([a-z]):/, '/$1')))) {
      level = 'high';
      reasons.push("touches Kuro Code's own data folder (API keys, sessions)");
    }
  }
  if (/(~|\$home|\$env:userprofile|%userprofile%|\$\{?home\}?)\/?\.?(ssh|aws|azure|gnupg|kube|docker\/config|git-credentials|netrc|npmrc|pypirc|config\/gh)\b/i.test(lower) || (homeN && new RegExp(`${homeN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.(ssh|aws|gnupg|kube|git-credentials|netrc)`).test(lower)) || /\bid_(rsa|ed25519|ecdsa)\b/.test(lower)) {
    level = 'high';
    reasons.push('reads or changes credential files (SSH keys, cloud logins)');
  }
  if (level !== 'high') {
    for (const [re, why] of MEDIUM_RISK) {
      if (re.test(cmd)) {
        level = 'medium';
        if (!reasons.includes(why)) reasons.push(why);
      }
    }
  }
  return { level, reasons };
}

// ------------------------------------------------------------------ rules

function toolTarget(toolName, input, cwd, resolve) {
  const i = input || {};
  if (READ_TOOLS.has(toolName) || EDIT_TOOLS.has(toolName)) {
    const p = i.file_path || i.notebook_path || i.path || (toolName === 'Glob' || toolName === 'Grep' || toolName === 'LS' ? cwd : null);
    if (!p) return null;
    try {
      return { kind: 'path', value: resolve(cwd, p) };
    } catch {
      return null;
    }
  }
  if (toolName === 'Bash') return { kind: 'command', value: String(i.command || '') };
  if (toolName === 'WebFetch' || toolName === 'Browser') {
    try {
      return i.url ? { kind: 'url', value: new URL(i.url) } : null;
    } catch {
      return null;
    }
  }
  if (toolName === 'Task') return { kind: 'name', value: i.subagent_type || 'general-purpose' };
  if (toolName === 'Skill') return { kind: 'name', value: i.skill || '' };
  return null;
}

// Does this rule cover the tool call? For Bash, `parts` lists the simple commands.
function ruleMatches(rule, toolName, input, ctx) {
  const t = rule.tool;
  // MCP: mcp__server, mcp__server__*, mcp__server__tool
  if (t.startsWith('mcp__')) {
    if (!toolName.startsWith('mcp__')) return false;
    if (t === toolName) return true;
    if (t.endsWith('__*')) return toolName.startsWith(t.slice(0, -1));
    return t.split('__').length === 2 && toolName.startsWith(`${t}__`);
  }
  const family = t === 'Read' ? READ_TOOLS : t === 'Edit' || t === 'Write' ? EDIT_TOOLS : null;
  if (family ? !family.has(toolName) : t !== toolName && t !== '*') return false;
  if (rule.spec == null || rule.spec === '' || rule.spec === '*') return true;
  const target = toolTarget(toolName, input, ctx.cwd, ctx.resolve);
  if (!target) return false;
  if (target.kind === 'path') return pathMatches(pathPatternRegex(rule.spec, ctx), target.value) || pathMatches(pathPatternRegex(rule.spec, ctx), realPath(target.value));
  if (target.kind === 'url') {
    const m = /^domain:(.+)$/i.exec(rule.spec);
    if (!m) return false;
    const want = m[1].trim().toLowerCase().replace(/^\*\./, '');
    const host = target.value.hostname.toLowerCase();
    return host === want || host.endsWith(`.${want}`);
  }
  if (target.kind === 'name') return rule.spec === target.value;
  if (target.kind === 'command') return ctx.part != null ? commandMatches(rule.spec, ctx.part) : commandMatches(rule.spec, target.value);
  return false;
}

// Bash: a deny or ask rule on any part of a compound command applies to the whole command; an
// allow rule must cover every part (so "npm test && rm -rf x" is not allowed by "Bash(npm test:*)").
function matchList(rules, toolName, input, ctx, mode) {
  if (toolName !== 'Bash') return rules.find((r) => ruleMatches(r, toolName, input, ctx)) || null;
  const parts = splitCommand(input && input.command).map(coreCommand);
  if (!parts.length) return null;
  const whole = (r) => r.spec == null || r.spec === '' || r.spec === '*';
  if (mode === 'any') {
    for (const r of rules) {
      if (r.tool !== 'Bash') continue;
      if (whole(r) || ruleMatches(r, 'Bash', input, ctx) || parts.some((part) => ruleMatches(r, 'Bash', input, { ...ctx, part }))) return r;
    }
    return null;
  }
  let first = null;
  for (const part of parts) {
    const r = rules.find((x) => x.tool === 'Bash' && (whole(x) || ruleMatches(x, 'Bash', input, { ...ctx, part })));
    if (!r) return null;
    first = first || r;
  }
  return first;
}

function specific(rule) {
  return rule && rule.spec != null && rule.spec !== '' && rule.spec !== '*';
}

/**
 * Decide a tool call. Returns { decision: 'deny' | 'ask' | 'allow' | null, reason, source, rule,
 * risk, forced }. null means "no rule applies: let the permission mode decide". `forced` marks an
 * ask that Full auto, Accept edits and session approvals cannot skip.
 */
function evaluate({ toolName, input, rules, cwd, home = os.homedir(), protectedPaths = [], resolve }) {
  const ctx = { cwd, home, resolve: resolve || ((c, p) => path.resolve(c, p)) };
  const r = rules || { allow: [], deny: [], ask: [] };
  const target = toolTarget(toolName, input, cwd, ctx.resolve);
  let risk = null;
  let sensitive = null;
  if (target && target.kind === 'path') sensitive = sensitivePath(target.value, { cwd, home, protectedPaths });
  if (toolName === 'Bash') risk = assessCommand(input && input.command, { home, cwd, protectedPaths });

  if (sensitive && sensitive.level === 'deny') return { decision: 'deny', source: 'protected', reason: `This is ${sensitive.reason}. Agents can never read or change it.`, risk };
  const deny = matchList(r.deny || [], toolName, input, ctx, 'any');
  if (deny) return { decision: 'deny', source: 'rule', rule: deny.raw, reason: `Blocked by the deny rule ${deny.raw}.`, risk };
  const ask = matchList(r.ask || [], toolName, input, ctx, 'any');
  if (ask) return { decision: 'ask', forced: true, source: 'rule', rule: ask.raw, reason: `The ask rule ${ask.raw} needs your approval.`, risk };
  const allow = matchList(r.allow || [], toolName, input, ctx, 'all');
  if (sensitive) {
    if (allow && specific(allow)) return { decision: 'allow', source: 'rule', rule: allow.raw, reason: `Allowed by ${allow.raw}.`, risk };
    return { decision: 'ask', forced: true, source: 'sensitive', reason: `This is ${sensitive.reason}, so it always needs your approval.`, risk };
  }
  if (risk && risk.level === 'high') {
    if (allow && specific(allow)) return { decision: 'allow', source: 'rule', rule: allow.raw, reason: `Allowed by ${allow.raw}.`, risk };
    return { decision: 'ask', forced: true, source: 'risk', reason: `High-risk command: ${risk.reasons.join('; ')}.`, risk };
  }
  if (allow) return { decision: 'allow', source: 'rule', rule: allow.raw, reason: `Allowed by ${allow.raw}.`, risk };
  return { decision: null, risk };
}

// The rule "Always allow" saves for a command: its first word, plus a subcommand when there is one
// ("npm run build" -> "Bash(npm run:*)", "git commit -m x" -> "Bash(git commit:*)").
function suggestRule(toolName, input) {
  if (toolName === 'Bash') {
    const parts = splitCommand(input && input.command).map(coreCommand);
    if (parts.length !== 1) return null;
    const words = parts[0].split(/\s+/);
    if (!words[0] || /[*?$`]/.test(words[0])) return null;
    const sub = words[1] && /^[a-z][\w:-]*$/i.test(words[1]) && !/[/\\.]/.test(words[1]) ? ` ${words[1]}` : '';
    return `Bash(${words[0]}${sub}:*)`;
  }
  if (toolName === 'WebFetch' && input && input.url) {
    try {
      return `WebFetch(domain:${new URL(input.url).hostname})`;
    } catch {
      return 'WebFetch';
    }
  }
  return toolName;
}

// ------------------------------------------------------------------ loading

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function sameDir(a, b) {
  return !!a && !!b && norm(path.resolve(a)) === norm(path.resolve(b));
}

// Settings files that can hold permissions and hooks, in order. Project files hold deny and ask
// rules that always apply; their allow rules and hooks apply only once the user trusts the project.
// home is the user's home folder; k3Home is Kuro Code's own folder (~/.k3labs unless moved).
function settingsFiles({ cwd, home = os.homedir(), k3Home, claudeCompat = true }) {
  const files = [{ file: path.join(k3Home || path.join(home, '.k3labs'), 'settings.json'), scope: 'user' }];
  if (claudeCompat) files.push({ file: path.join(home, '.claude', 'settings.json'), scope: 'user' });
  if (cwd && !sameDir(cwd, home)) {
    files.push({ file: path.join(cwd, '.k3labs', 'settings.json'), scope: 'project' }, { file: path.join(cwd, '.k3labs', 'settings.local.json'), scope: 'project' });
    if (claudeCompat) files.push({ file: path.join(cwd, '.claude', 'settings.json'), scope: 'project' }, { file: path.join(cwd, '.claude', 'settings.local.json'), scope: 'project' });
  }
  return files;
}

function isTrusted(settings, cwd) {
  return (settings.trustedProjects || []).some((p) => sameDir(p, cwd));
}

function loadRules({ settings = {}, cwd, home = os.homedir(), k3Home }) {
  const out = { allow: [], deny: [], ask: [], sources: [], untrustedAllow: 0 };
  const add = (perm, source, allowOk) => {
    if (!perm || typeof perm !== 'object') return;
    for (const kind of ['deny', 'ask', 'allow']) {
      const list = parseRules(perm[kind]);
      if (!list.length) continue;
      if (kind === 'allow' && !allowOk) {
        out.untrustedAllow += list.length;
        continue;
      }
      for (const r of list) out[kind].push({ ...r, source });
      out.sources.push({ source, kind, count: list.length });
    }
  };
  add(settings.permissions, 'Kuro Code settings', true);
  const projectRules = (settings.projectRules || {})[norm(cwd || '')];
  if (projectRules) add(projectRules, 'Saved for this project', true);
  const trusted = isTrusted(settings, cwd);
  for (const f of settingsFiles({ cwd, home, k3Home, claudeCompat: settings.claudeCompat !== false })) {
    const j = readJson(f.file);
    if (j && j.permissions) add(j.permissions, f.file, f.scope === 'user' || trusted);
  }
  return out;
}

module.exports = {
  parseRule,
  parseRules,
  evaluate,
  assessCommand,
  sensitivePath,
  splitCommand,
  coreCommand,
  commandMatches,
  suggestRule,
  loadRules,
  settingsFiles,
  isTrusted,
  isInsideReal,
  realPath,
  norm,
  sameDir,
};
