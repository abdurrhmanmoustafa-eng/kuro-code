'use strict';
// Tiny stdio MCP server used by the tests: tools add(a, b) and echo(text), one resource, one prompt.
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const server = new Server({ name: 'test-mcp', version: '1.0.0' }, { capabilities: { tools: {}, resources: {}, prompts: {} } });

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [{ uri: 'test://notes/readme', name: 'Readme notes', description: 'Notes for the tests', mimeType: 'text/plain' }],
}));
server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== 'test://notes/readme') throw new Error('no such resource');
  return { contents: [{ uri: req.params.uri, mimeType: 'text/plain', text: 'RESOURCE-BODY-MARKER: hello from the resource' }] };
});
server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [{ name: 'review', description: 'Review a file', arguments: [{ name: 'file', description: 'File to review', required: true }, { name: 'focus', required: false }] }],
}));
server.setRequestHandler(GetPromptRequestSchema, async (req) => ({
  messages: [{ role: 'user', content: { type: 'text', text: `PROMPT-MARKER review ${req.params.arguments.file} focus=${req.params.arguments.focus || 'all'}` } }],
}));

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'add', description: 'Add two numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] }, annotations: { readOnlyHint: true } },
    { name: 'echo', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === 'add') return { content: [{ type: 'text', text: `SUM=${Number(args.a) + Number(args.b)}` }] };
  if (name === 'echo') return { content: [{ type: 'text', text: String(args.text) }] };
  return { isError: true, content: [{ type: 'text', text: `unknown tool ${name}` }] };
});

server.connect(new StdioServerTransport());
