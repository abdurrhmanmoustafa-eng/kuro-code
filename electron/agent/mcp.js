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
    }));
  }

  // Tool objects in K3 Labs's tool format.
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
