'use strict';
// Skills, plugins, slash commands and subagent definitions.
//
// Layout (Kuro Code reads Claude Code's layout too, so existing skills and
// plugins work unchanged):
//   ~/.k3labs/skills/<name>/SKILL.md        user skills
//   ~/.k3labs/commands/<name>.md            user slash commands
//   ~/.k3labs/agents/<name>.md              user subagent definitions
//   ~/.k3labs/plugins/<plugin>/             installed plugins
//   <project>/.k3labs/{skills,commands,agents}/   project-level
//   ~/.claude/... and <project>/.claude/...         Claude Code compatible
//
// A plugin folder holds a manifest (plugin.json, .claude-plugin/plugin.json
// or .k3-plugin/plugin.json) and any of: skills/, commands/, agents/,
// .mcp.json (MCP servers).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const YAML = require('yaml');

function parseFrontmatter(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: {}, body: text };
  let data = {};
  try {
    data = YAML.parse(m[1]) || {};
  } catch {
    // tolerate loose "key: value" frontmatter that is not strict YAML
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([\w-]+):\s*(.*)$/.exec(line);
      if (kv) data[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
    }
  }
  return { data, body: text.slice(m[0].length) };
}

const readText = (f) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null;
  }
};
const isDir = (d) => {
  try {
    return fs.statSync(d).isDirectory();
  } catch {
    return false;
  }
};
const listDirs = (d) => (isDir(d) ? fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)) : []);
const listMd = (d) => (isDir(d) ? fs.readdirSync(d).filter((f) => f.toLowerCase().endsWith('.md')).map((f) => path.join(d, f)) : []);

const BUILTIN_AGENTS = [
  {
    name: 'general-purpose',
    description: 'General agent for multi-step research or coding sub-tasks. Has every tool.',
    tools: null,
    prompt: '',
    source: 'built-in',
  },
  {
    name: 'explore',
    description: 'Fast read-only agent for finding code: searches files, reads them and reports locations and findings. Cannot modify anything.',
    tools: ['Read', 'Glob', 'Grep', 'LS', 'WebFetch'],
    prompt: 'You are a read-only exploration agent. Search broadly, read what matters and report precise file paths, line numbers and findings. Do not attempt to modify anything.',
    source: 'built-in',
  },
  {
    name: 'plan',
    description: 'Read-only software architect: investigates the code and returns a step-by-step implementation plan.',
    tools: ['Read', 'Glob', 'Grep', 'LS', 'WebFetch'],
    prompt: 'You are a software architect. Investigate the relevant code, then return a concrete step-by-step implementation plan naming the files to change, the approach, trade-offs and risks.',
    source: 'built-in',
  },
];

class Extensions {
  constructor({ home, builtinPluginsDir, getSettings }) {
    this.home = home || path.join(os.homedir(), '.k3labs');
    this.builtinPluginsDir = builtinPluginsDir;
    this.getSettings = getSettings || (() => ({}));
    for (const d of ['skills', 'commands', 'agents', 'plugins']) fs.mkdirSync(path.join(this.home, d), { recursive: true });
  }

  get claudeCompat() {
    return this.getSettings().claudeCompat !== false;
  }

  // ---- plugins ----
  readPlugin(dir, builtin) {
    const manifestFile = ['plugin.json', path.join('.claude-plugin', 'plugin.json'), path.join('.k3-plugin', 'plugin.json')]
      .map((f) => path.join(dir, f))
      .find((f) => fs.existsSync(f));
    let manifest = {};
    if (manifestFile) {
      try {
        manifest = JSON.parse(readText(manifestFile));
      } catch {
        manifest = {};
      }
    }
    const name = manifest.name || path.basename(dir);
    const disabled = new Set(this.getSettings().disabledPlugins || []);
    const p = {
      name,
      dir,
      builtin: !!builtin,
      version: manifest.version || '',
      description: manifest.description || '',
      author: typeof manifest.author === 'string' ? manifest.author : (manifest.author && manifest.author.name) || '',
      enabled: !disabled.has(name),
      manifest,
    };
    p.counts = {
      skills: listDirs(path.join(dir, 'skills')).filter((d) => fs.existsSync(path.join(d, 'SKILL.md'))).length,
      commands: listMd(path.join(dir, 'commands')).length,
      agents: listMd(path.join(dir, 'agents')).length,
      mcpServers: Object.keys(this.pluginMcpConfig(p)).length,
      hooks: this.pluginHookFile(p) ? 1 : 0,
    };
    return p;
  }

  // A plugin's hooks live in hooks/hooks.json, or wherever its manifest's "hooks" points.
  pluginHookFile(p) {
    const rel = typeof p.manifest.hooks === 'string' ? p.manifest.hooks.replace(/\$\{CLAUDE_PLUGIN_ROOT\}[\\/]?/g, '') : path.join('hooks', 'hooks.json');
    const f = path.resolve(p.dir, rel);
    return f.startsWith(path.resolve(p.dir)) && fs.existsSync(f) ? f : null;
  }

  pluginHookFiles() {
    return this.enabledPlugins()
      .map((p) => ({ name: p.name, root: p.dir, file: this.pluginHookFile(p) }))
      .filter((x) => x.file);
  }

  plugins() {
    const out = [];
    if (this.builtinPluginsDir) for (const d of listDirs(this.builtinPluginsDir)) out.push(this.readPlugin(d, true));
    for (const d of listDirs(path.join(this.home, 'plugins'))) out.push(this.readPlugin(d, false));
    return out;
  }

  enabledPlugins() {
    return this.plugins().filter((p) => p.enabled);
  }

  pluginMcpConfig(p) {
    let servers = {};
    const mcpFile = path.join(p.dir, '.mcp.json');
    if (fs.existsSync(mcpFile)) {
      try {
        const j = JSON.parse(readText(mcpFile));
        servers = j.mcpServers || j;
      } catch {
        /* ignore */
      }
    }
    if (p.manifest && p.manifest.mcpServers && typeof p.manifest.mcpServers === 'object') servers = { ...servers, ...p.manifest.mcpServers };
    // substitute plugin-root variables
    const sub = (v) =>
      typeof v === 'string'
        ? v.replace(/\$\{(CLAUDE|K3)_PLUGIN_ROOT\}/g, p.dir)
        : Array.isArray(v)
          ? v.map(sub)
          : v && typeof v === 'object'
            ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sub(x)]))
            : v;
    return sub(servers);
  }

  pluginMcpServers() {
    const all = {};
    for (const p of this.enabledPlugins()) {
      for (const [name, cfg] of Object.entries(this.pluginMcpConfig(p))) all[`${p.name}-${name}`] = { ...cfg, plugin: p.name };
    }
    return all;
  }

  installFromFolder(src) {
    const p = this.readPlugin(src, false);
    const dest = path.join(this.home, 'plugins', p.name.replace(/[^\w.-]/g, '_'));
    if (fs.existsSync(dest)) throw new Error(`A plugin named "${p.name}" is already installed.`);
    fs.cpSync(src, dest, { recursive: true, filter: (s) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(s.slice(src.length)) });
    return this.readPlugin(dest, false);
  }

  installFromGit(url) {
    const base = url.replace(/\.git$/, '').split(/[\\/]/).filter(Boolean).pop() || 'plugin';
    const dest = path.join(this.home, 'plugins', base.replace(/[^\w.-]/g, '_'));
    if (fs.existsSync(dest)) return Promise.reject(new Error(`A plugin folder "${base}" already exists.`));
    return new Promise((resolve, reject) => {
      execFile('git', ['clone', '--depth', '1', url, dest], { windowsHide: true, timeout: 180000 }, (err, _o, stderr) => {
        if (err) return reject(new Error(`git clone failed: ${stderr || err.message}`));
        resolve(this.readPlugin(dest, false));
      });
    });
  }

  createPlugin(name, description) {
    const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'my-plugin';
    const dir = path.join(this.home, 'plugins', slug);
    if (fs.existsSync(dir)) throw new Error(`Plugin "${slug}" already exists`);
    fs.mkdirSync(path.join(dir, 'skills', 'example-skill'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'commands'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: slug, version: '0.1.0', description: description || '' }, null, 2));
    fs.writeFileSync(
      path.join(dir, 'skills', 'example-skill', 'SKILL.md'),
      `---\nname: example-skill\ndescription: Describe when the agent should use this skill.\n---\n\nInstructions for the agent go here.\n`,
    );
    fs.writeFileSync(path.join(dir, 'commands', 'hello.md'), `---\ndescription: Example command\n---\n\nSay hello and summarize this project. $ARGUMENTS\n`);
    fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {} }, null, 2));
    return this.readPlugin(dir, false);
  }

  removePlugin(name) {
    const p = this.plugins().find((x) => x.name === name && !x.builtin);
    if (!p) throw new Error(`No removable plugin named ${name}`);
    return p.dir;
  }

  // ---- skills ----
  skillRoots(cwd) {
    const roots = [];
    roots.push({ dir: path.join(this.home, 'skills'), source: 'user' });
    if (this.claudeCompat) roots.push({ dir: path.join(os.homedir(), '.claude', 'skills'), source: 'user (Claude Code)' });
    if (cwd) {
      roots.push({ dir: path.join(cwd, '.k3labs', 'skills'), source: 'project' });
      if (this.claudeCompat) roots.push({ dir: path.join(cwd, '.claude', 'skills'), source: 'project (Claude Code)' });
    }
    for (const p of this.enabledPlugins()) roots.push({ dir: path.join(p.dir, 'skills'), source: `plugin ${p.name}`, plugin: p.name });
    return roots;
  }

  skills(cwd) {
    const seen = new Map();
    for (const root of this.skillRoots(cwd)) {
      for (const d of listDirs(root.dir)) {
        const file = path.join(d, 'SKILL.md');
        const text = readText(file);
        if (text == null) continue;
        const { data, body } = parseFrontmatter(text);
        const base = String(data.name || path.basename(d));
        const name = root.plugin ? `${root.plugin}:${base}` : base;
        if (seen.has(name)) continue;
        seen.set(name, { name, description: String(data.description || '').trim(), dir: d, file, source: root.source, body });
      }
    }
    return [...seen.values()];
  }

  findSkill(name, cwd) {
    const all = this.skills(cwd);
    const n = String(name || '').replace(/^\//, '');
    return all.find((s) => s.name === n) || all.find((s) => s.name.split(':').pop() === n) || null;
  }

  createSkill({ name, description, body, scope, cwd }) {
    const slug = String(name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!slug) throw new Error('Skill name is required');
    const root = scope === 'project' && cwd ? path.join(cwd, '.k3labs', 'skills') : path.join(this.home, 'skills');
    const dir = path.join(root, slug);
    if (fs.existsSync(dir)) throw new Error(`Skill "${slug}" already exists`);
    fs.mkdirSync(dir, { recursive: true });
    const fm = YAML.stringify({ name: slug, description: description || '' }).trim();
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${fm}\n---\n\n${body || ''}\n`);
    return dir;
  }

  // ---- slash commands ----
  commands(cwd) {
    const roots = [{ dir: path.join(this.home, 'commands'), source: 'user' }];
    if (this.claudeCompat) roots.push({ dir: path.join(os.homedir(), '.claude', 'commands'), source: 'user (Claude Code)' });
    if (cwd) {
      roots.push({ dir: path.join(cwd, '.k3labs', 'commands'), source: 'project' });
      if (this.claudeCompat) roots.push({ dir: path.join(cwd, '.claude', 'commands'), source: 'project (Claude Code)' });
    }
    for (const p of this.enabledPlugins()) roots.push({ dir: path.join(p.dir, 'commands'), source: `plugin ${p.name}`, plugin: p.name });
    const out = new Map();
    for (const r of roots) {
      for (const f of listMd(r.dir)) {
        const { data, body } = parseFrontmatter(readText(f) || '');
        const base = path.basename(f, '.md');
        const name = r.plugin ? `${r.plugin}:${base}` : base;
        if (!out.has(name)) out.set(name, { name, description: String(data.description || body.trim().split('\n')[0] || '').slice(0, 140), argumentHint: data['argument-hint'] || '', body, file: f, source: r.source });
      }
    }
    return [...out.values()];
  }

  expandCommand(name, args, cwd) {
    const cmd = this.commands(cwd).find((c) => c.name === name || c.name.split(':').pop() === name);
    if (!cmd) return null;
    const argv = String(args || '').trim().split(/\s+/).filter(Boolean);
    let text = cmd.body.replace(/\$ARGUMENTS/g, args || '').replace(/\$(\d+)/g, (_m, n) => argv[Number(n) - 1] || '');
    if (!/\$ARGUMENTS/.test(cmd.body) && args) text += `\n\nArguments: ${args}`;
    return text.trim();
  }

  // ---- subagent definitions ----
  agents(cwd) {
    const roots = [{ dir: path.join(this.home, 'agents'), source: 'user' }];
    if (this.claudeCompat) roots.push({ dir: path.join(os.homedir(), '.claude', 'agents'), source: 'user (Claude Code)' });
    if (cwd) {
      roots.push({ dir: path.join(cwd, '.k3labs', 'agents'), source: 'project' });
      if (this.claudeCompat) roots.push({ dir: path.join(cwd, '.claude', 'agents'), source: 'project (Claude Code)' });
    }
    for (const p of this.enabledPlugins()) roots.push({ dir: path.join(p.dir, 'agents'), source: `plugin ${p.name}`, plugin: p.name });
    const out = new Map(BUILTIN_AGENTS.map((a) => [a.name, a]));
    for (const r of roots) {
      for (const f of listMd(r.dir)) {
        const { data, body } = parseFrontmatter(readText(f) || '');
        const base = String(data.name || path.basename(f, '.md'));
        const name = r.plugin ? `${r.plugin}:${base}` : base;
        const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((t) => String(t).trim()).filter(Boolean);
        const tools = list(data.tools);
        const disallowed = list(data.disallowedTools);
        const mode = String(data.permissionMode || '').trim();
        if (!out.has(name)) {
          out.set(name, {
            name,
            description: String(data.description || ''),
            tools: tools.length ? tools : null,
            disallowedTools: disallowed.length ? disallowed : null,
            model: data.model ? String(data.model) : null,
            effort: data.effort ? String(data.effort) : null,
            // bypassPermissions (Claude Code) is the same as Full auto here.
            permissionMode: { default: 'ask', ask: 'ask', acceptEdits: 'acceptEdits', plan: 'plan', auto: 'auto', bypassPermissions: 'auto' }[mode] || null,
            maxTurns: Number(data.maxTurns) > 0 ? Math.floor(Number(data.maxTurns)) : null,
            isolation: String(data.isolation || '').trim() === 'worktree' ? 'worktree' : null,
            prompt: body,
            source: r.source,
            scope: r.plugin ? 'plugin' : r.source.startsWith('project') ? 'project' : 'user',
            editable: !r.plugin,
            file: f,
          });
        }
      }
    }
    return [...out.values()];
  }

  // A subagent definition as a Markdown file, in the Claude Code format, for the user or the project.
  agentDirs(cwd) {
    const dirs = [path.join(this.home, 'agents'), path.join(os.homedir(), '.claude', 'agents')];
    if (cwd) dirs.push(path.join(cwd, '.k3labs', 'agents'), path.join(cwd, '.claude', 'agents'));
    return dirs;
  }

  saveAgent(spec, cwd) {
    const name = String(spec.name || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,48}$/.test(name)) throw new Error('Use lowercase letters, digits and dashes for the name, such as test-runner.');
    if (BUILTIN_AGENTS.some((a) => a.name === name)) throw new Error(`"${name}" is a built-in subagent; pick another name.`);
    const description = String(spec.description || '').trim();
    if (!description) throw new Error('Add a description: it tells the agent when to use this subagent.');
    const dir = spec.scope === 'project' && cwd ? path.join(cwd, '.k3labs', 'agents') : path.join(this.home, 'agents');
    const file = path.join(dir, `${name}.md`);
    if (fs.existsSync(file) && !spec.overwrite) throw new Error(`A subagent named "${name}" already exists there.`);
    const fm = { name, description };
    const tools = (Array.isArray(spec.tools) ? spec.tools : String(spec.tools || '').split(',')).map((t) => String(t).trim()).filter(Boolean);
    if (tools.length) fm.tools = tools.join(', ');
    for (const k of ['model', 'effort', 'permissionMode']) if (spec[k] && String(spec[k]).trim()) fm[k] = String(spec[k]).trim();
    if (Number(spec.maxTurns) > 0) fm.maxTurns = Math.floor(Number(spec.maxTurns));
    if (spec.isolation === 'worktree') fm.isolation = 'worktree';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `---\n${YAML.stringify(fm).trim()}\n---\n\n${String(spec.prompt || '').trim()}\n`);
    return file;
  }

  // Only definition files in the agents folders Kuro Code reads, never anything else.
  isAgentFile(file, cwd) {
    const abs = path.resolve(String(file || ''));
    return abs.toLowerCase().endsWith('.md') && this.agentDirs(cwd).some((d) => path.dirname(abs).toLowerCase() === path.resolve(d).toLowerCase());
  }

  findAgent(name, cwd) {
    const all = this.agents(cwd);
    return all.find((a) => a.name === name) || all.find((a) => a.name.split(':').pop() === name) || null;
  }
}

module.exports = { Extensions, parseFrontmatter };
