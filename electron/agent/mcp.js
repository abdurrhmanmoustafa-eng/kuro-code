'use strict';
// MCP (Model Context Protocol) client manager. Connects to stdio, Streamable
// HTTP and SSE servers and exposes their tools to the agent as
// mcp__<server>__<tool>. Config uses the same shape as Claude Code's
// "mcpServers": { name: { command, args, env, cwd } | { type: "http"|"sse", url, headers } }.
const crypto = require('crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');

const VERSION = '1.0.0';

function toolName(server, tool) {
  let n = `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (n.length > 64) n = n.slice(0, 55) + '_' + crypto.createHash('md5').update(n).digest('hex').slice(0, 8);
  return n;
}

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => (t = setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms)))]).finally(() => clearTimeout(t));
}

class McpManager {
  constructor({ onChange } = {}) {
    this.servers = new Map();
    this.onChange = onChange || (() => {});
  }

  // Bring connections in line with the given config map.
  async sync(configs) {
    const wanted = configs || {};
    for (const [name, s] of this.servers) {
      if (!wanted[name] || JSON.stringify(wanted[name]) !== JSON.stringify(s.config) || wanted[name].disabled) await this.disconnect(name);
    }
    const jobs = [];
    for (const [name, config] of Object.entries(wanted)) {
      if (config.disabled || this.servers.has(name)) continue;
      jobs.push(this.connect(name, config));
    }
    await Promise.allSettled(jobs);
  }

  async connect(name, config) {
    const entry = { name, config, status: 'connecting', error: null, tools: [], client: null, transport: null, stderr: '' };
    this.servers.set(name, entry);
    this.onChange();
    try {
      const type = config.type || (config.url ? 'http' : 'stdio');
      let transport;
      if (type === 'stdio') {
        if (!config.command) throw new Error('stdio server needs a "command"');
        const env = { ...process.env, ...(config.env || {}) };
        for (const k of Object.keys(env)) if (k.startsWith('ELECTRON_')) delete env[k];
        transport = new StdioClientTransport({ command: config.command, args: config.args || [], env, cwd: config.cwd, stderr: 'pipe' });
        if (transport.stderr) {
          transport.stderr.on('data', (d) => {
            entry.stderr = (entry.stderr + d.toString()).slice(-4000);
          });
        }
      } else if (type === 'http' || type === 'streamable-http') {
        transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers || {} } });
      } else if (type === 'sse') {
        transport = new SSEClientTransport(new URL(config.url), { requestInit: { headers: config.headers || {} } });
      } else {
        throw new Error(`Unknown MCP server type "${type}"`);
      }
      const client = new Client({ name: 'k3-labs', version: VERSION }, { capabilities: {} });
      entry.client = client;
      entry.transport = transport;
      await withTimeout(client.connect(transport), 45000, `Connecting to ${name}`);
      const tools = [];
      let cursor;
      do {
        const res = await withTimeout(client.listTools(cursor ? { cursor } : undefined), 30000, `Listing tools of ${name}`);
        tools.push(...(res.tools || []));
        cursor = res.nextCursor;
      } while (cursor);
      entry.tools = tools;
      // Resources and prompts, for servers that offer them.
      const caps = (client.getServerCapabilities && client.getServerCapabilities()) || {};
      entry.resources = [];
      entry.prompts = [];
      if (caps.resources) {
        try {
          let rc;
          do {
            const res = await withTimeout(client.listResources(rc ? { cursor: rc } : undefined), 30000, `Listing resources of ${name}`);
            entry.resources.push(...(res.resources || []));
            rc = res.nextCursor;
          } while (rc && entry.resources.length < 2000);
          const tpl = await withTimeout(client.listResourceTemplates(), 30000, `Listing resource templates of ${name}`).catch(() => null);
          entry.resourceTemplates = (tpl && tpl.resourceTemplates) || [];
        } catch {
          /* a server that lists no resources still works */
        }
      }
      if (caps.prompts) {
        try {
          const res = await withTimeout(client.listPrompts(), 30000, `Listing prompts of ${name}`);
          entry.prompts = res.prompts || [];
        } catch {
          /* no prompts */
        }
      }
      entry.status = 'connected';
      client.onclose = () => {
        if (this.servers.get(name) === entry && entry.status === 'connected') {
          entry.status = 'error';
          entry.error = 'Connection closed';
          this.onChange();
        }
      };
    } catch (e) {
      entry.status = 'error';
      entry.error = `${e.message}${entry.stderr ? `\n${entry.stderr.trim().slice(-800)}` : ''}`;
      try {
        if (entry.client) await entry.client.close();
      } catch {
        /* ignore */
      }
    }
    this.onChange();
    return entry;
  }

  async disconnect(name) {
    const s = this.servers.get(name);
    this.servers.delete(name);
    if (s && s.client) {
      try {
        await s.client.close();
      } catch {
        /* ignore */
      }
    }
    this.onChange();
  }

  async reconnect(name) {
    const s = this.servers.get(name);
    if (!s) return;
    const config = s.config;
    await this.disconnect(name);
    await this.connect(name, config);
  }

  async closeAll() {
    for (const name of [...this.servers.keys()]) await this.disconnect(name);
  }

  status() {
    return [...this.servers.values()].map((s) => ({
      name: s.name,
      status: s.status,
      error: s.error,
      plugin: s.config.plugin || null,
      type: s.config.type || (s.config.url ? 'http' : 'stdio'),
      tools: s.tools.map((t) => ({ name: t.name, description: (t.description || '').slice(0, 200) })),
      resources: (s.resources || []).length,
      prompts: (s.prompts || []).map((p) => p.name),
    }));
  }

  // Prompts from every connected server, as slash commands: /mcp__server__prompt arg1 arg2
  promptCommands() {
    const out = [];
    for (const s of this.servers.values()) {
      if (s.status !== 'connected') continue;
      for (const p of s.prompts || []) {
        out.push({ name: toolName(s.name, p.name), server: s.name, prompt: p.name, description: p.description || `Prompt from ${s.name}`, arguments: p.arguments || [], argumentHint: (p.arguments || []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(' ') });
      }
    }
    return out;
  }

  // Fill in a prompt: positional words map to its arguments in order; the last one takes the rest.
  async expandPrompt(commandName, argText) {
    const cmd = this.promptCommands().find((c) => c.name === commandName);
    if (!cmd) return null;
    const s = this.servers.get(cmd.server);
    const words = String(argText || '').trim() ? String(argText).trim().split(/\s+/) : [];
    const args = {};
    cmd.arguments.forEach((a, i) => {
      if (i >= words.length) return;
      args[a.name] = i === cmd.arguments.length - 1 ? words.slice(i).join(' ') : words[i];
    });
    const missing = cmd.arguments.filter((a) => a.required && args[a.name] == null).map((a) => a.name);
    if (missing.length) throw new Error(`/${commandName} needs: ${missing.join(', ')}`);
    const res = await withTimeout(s.client.getPrompt({ name: cmd.prompt, arguments: args }), 30000, `Getting prompt ${cmd.prompt}`);
    return (res.messages || [])
      .map((m) => (m.content && m.content.type === 'text' ? m.content.text : m.content && m.content.type === 'resource' ? m.content.resource.text || '' : ''))
      .filter(Boolean)
      .join('\n\n');
  }

  // Tools to browse and read server resources, offered when a connected server has any.
  resourceTools() {
    const withRes = [...this.servers.values()].filter((s) => s.status === 'connected' && ((s.resources || []).length || (s.resourceTemplates || []).length));
    if (!withRes.length) return [];
    const mgr = this;
    return [
      {
        name: 'ListMcpResources',
        readOnly: true,
        concurrent: true,
        description: 'List the resources (documents, records, files) that connected MCP servers offer. Read one with ReadMcpResource.',
        input_schema: { type: 'object', properties: { server: { type: 'string', description: 'Only this server' } } },
        summarize: (i) => i.server || 'all servers',
        async run(input) {
          const lines = [];
          for (const s of mgr.servers.values()) {
            if (s.status !== 'connected' || (input.server && s.name !== input.server)) continue;
            for (const r of (s.resources || []).slice(0, 500)) lines.push(`${s.name}  ${r.uri}  ${r.name || ''}${r.description ? ` - ${r.description}` : ''}`);
            for (const t of s.resourceTemplates || []) lines.push(`${s.name}  ${t.uriTemplate}  (template) ${t.name || ''}`);
          }
          return { content: lines.length ? lines.join('\n') : 'No resources.' };
        },
      },
      {
        name: 'ReadMcpResource',
        readOnly: true,
        concurrent: true,
        description: 'Read one resource from an MCP server by its URI (from ListMcpResources).',
        input_schema: { type: 'object', properties: { server: { type: 'string' }, uri: { type: 'string' } }, required: ['server', 'uri'] },
        summarize: (i) => `${i.server} ${i.uri}`,
        async run(input, ctx) {
          const s = mgr.servers.get(input.server);
          if (!s || s.status !== 'connected') return { isError: true, content: `MCP server "${input.server}" is not connected` };
          try {
            const res = await s.client.readResource({ uri: input.uri }, { signal: ctx.signal, timeout: 120000 });
            const blocks = [];
            for (const c of res.contents || []) {
              if (c.text != null) blocks.push({ type: 'text', text: c.text });
              else if (c.blob && /^image\//.test(c.mimeType || '')) blocks.push({ type: 'image', mediaType: c.mimeType, data: c.blob });
              else blocks.push({ type: 'text', text: `[binary ${c.mimeType || 'data'}, ${c.blob ? Math.round((c.blob.length * 3) / 4) : 0} bytes]` });
            }
            return { content: blocks.length ? blocks : '(empty resource)' };
          } catch (e) {
            return { isError: true, content: `Could not read ${input.uri}: ${e.message}` };
          }
        },
      },
    ];
  }

  // Tool objects in Kuro Code's tool format.
  tools() {
    const out = [];
    for (const s of this.servers.values()) {
      if (s.status !== 'connected') continue;
      for (const t of s.tools) {
        const schema = t.inputSchema && typeof t.inputSchema === 'object' ? { ...t.inputSchema } : {};
        if (schema.type !== 'object') schema.type = 'object';
        if (!schema.properties) schema.properties = {};
        const readOnly = !!(t.annotations && t.annotations.readOnlyHint);
        out.push({
          name: toolName(s.name, t.name),
          description: `[MCP server "${s.name}"] ${t.description || t.name}`.slice(0, 4000),
          input_schema: schema,
          readOnly,
          concurrent: readOnly,
          mcp: true,
          summarize: (i) => `${s.name} → ${t.name}${i && Object.keys(i).length ? ' ' + JSON.stringify(i).slice(0, 120) : ''}`,
          run: (input, ctx) => this.call(s.name, t.name, input, ctx.signal),
        });
      }
    }
    return out;
  }

  async call(server, tool, args, signal) {
    const s = this.servers.get(server);
    if (!s || s.status !== 'connected') return { isError: true, content: `MCP server "${server}" is not connected` };
    try {
      const res = await s.client.callTool({ name: tool, arguments: args || {} }, undefined, { signal, timeout: 600000 });
      const blocks = [];
      for (const c of res.content || []) {
        if (c.type === 'text') blocks.push({ type: 'text', text: c.text });
        else if (c.type === 'image') blocks.push({ type: 'image', mediaType: c.mimeType, data: c.data });
        else if (c.type === 'resource') blocks.push({ type: 'text', text: c.resource && (c.resource.text || `[resource ${c.resource.uri}]`) });
        else if (c.type === 'resource_link') blocks.push({ type: 'text', text: `[resource ${c.uri}] ${c.name || ''}` });
        else blocks.push({ type: 'text', text: `[${c.type} content]` });
      }
      if (res.structuredContent && !blocks.length) blocks.push({ type: 'text', text: JSON.stringify(res.structuredContent, null, 2) });
      return { isError: !!res.isError, content: blocks.length ? blocks : '(no output)' };
    } catch (e) {
      return { isError: true, content: `MCP tool error: ${e.message}` };
    }
  }
}

module.exports = { McpManager, toolName };
