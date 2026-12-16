'use strict';
// A scripted mock LLM server for testing K3 Labs without real API keys.
// Speaks the OpenAI Chat Completions and Anthropic Messages streaming
// protocols. The conversation's first user message selects a scenario with
// "#scenario:<name>"; the number of assistant turns so far picks the step.
const http = require('http');

function firstUserText(messages, api) {
  for (const m of messages) {
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    return (m.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  }
  return '';
}

function countImages(messages) {
  let n = 0;
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) if (b.type === 'image' || b.type === 'image_url') n++;
  }
  return n;
}

function lastToolResultText(messages, api) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (api === 'openai' && m.role === 'tool') return m.content;
    if (api === 'anthropic' && m.role === 'user' && Array.isArray(m.content)) {
      const tr = m.content.filter((b) => b.type === 'tool_result');
      if (tr.length) {
        const c = tr[tr.length - 1].content;
        return typeof c === 'string' ? c : (c || []).map((x) => x.text || '').join('\n');
      }
    }
  }
  return '';
}

let idSeq = 0;
const call = (name, input) => ({ id: `toolu_mock_${++idSeq}`, name, input });

// Returns { thinking?, text?, tools?: [{id,name,input}] }
function script(scenario, step, ctx) {
  switch (scenario) {
    case 'memory':
      return [
        { text: 'Saving that.', tools: [call('Memory', { action: 'add', note: 'Run the tests with npm run check' })] },
        { text: `Saved. Memory in my instructions: ${ctx.sys.includes('npm run check') ? 'yes' : 'no'}` },
      ][step];
    case 'basic':
      return [
        { thinking: 'I will create the file first.', text: 'Creating the file.', tools: [call('Write', { file_path: 'hello.txt', content: 'Hello from K3 Labs\n' })] },
        { text: 'Reading it back.', tools: [call('Read', { file_path: 'hello.txt' }), call('Glob', { pattern: '*.txt' })] },
        { tools: [call('Edit', { file_path: 'hello.txt', old_string: 'Hello', new_string: 'Hi' })] },
        { tools: [call('Bash', { command: 'echo k3-ok', description: 'Print a marker' })] },
        { text: `All done. Last tool said: ${ctx.lastResult.trim().split('\n')[0]}` },
      ][step];
    case 'showcase':
      return [
        {
          thinking: 'Plan: create the module, read it back, refine it, then run it to confirm.',
          text: "I'll create a small greeting module, refine it, then run it to confirm it works.",
          tools: [call('Write', { file_path: 'greet.js', content: "function greet(name) {\n  return 'Hello, ' + name;\n}\n\nconsole.log(greet('world'));\n" })],
        },
        { tools: [call('Read', { file_path: 'greet.js' }), call('Edit', { file_path: 'greet.js', old_string: "return 'Hello, ' + name;", new_string: 'return `Hello, ${name}! Welcome to K3 Labs.`;' })] },
        { tools: [call('Bash', { command: 'node greet.js', description: 'Run the module' })] },
        {
          text:
            'Done - **greet.js** is in place and runs cleanly.\n\n### What changed\n- Added a `greet(name)` helper\n- Switched to a template string\n\n```js\nfunction greet(name) {\n  return `Hello, ${name}! Welcome to K3 Labs.`;\n}\n```\n\nOutput: `' +
            ctx.lastResult.trim().split('\n')[0] +
            '`',
        },
      ][step];
    case 'subagent':
      return [
        {
          text: 'Delegating to two subagents in parallel.',
          tools: [
            call('Task', { description: 'List text files', prompt: '#scenario:sub Find the text files.', subagent_type: 'explore' }),
            call('Task', { description: 'List js files', prompt: '#scenario:sub Find the js files.' }),
          ],
        },
        { text: `Subagents reported back. ${ctx.lastResult.includes('SUBAGENT-REPORT') ? 'SUBAGENTS-OK' : 'SUBAGENTS-MISSING'}` },
      ][step];
    case 'sub':
      return [{ tools: [call('Glob', { pattern: '**/*' })] }, { text: `SUBAGENT-REPORT: found files:\n${ctx.lastResult.slice(0, 200)}` }][step];
    case 'skill':
      return [{ tools: [call('Skill', { skill: 'test-skill' })] }, { text: ctx.lastResult.includes('SKILL-BODY-MARKER') ? 'SKILL-OK' : 'SKILL-MISSING' }][step];
    case 'mcp':
      return [{ tools: [call('mcp__testmcp__add', { a: 2, b: 3 })] }, { text: `MCP said ${ctx.lastResult}` }][step];
    case 'ultra':
      return [
        { tools: [call('TodoWrite', { todos: [{ content: 'Write file', status: 'in_progress' }, { content: 'Verify file', status: 'pending' }] })] },
        { text: 'I think I am done.' }, // no tool call -> Ultracode must nudge
        { tools: [call('TaskComplete', { summary: 'too early' })] }, // rejected: todos open
        { tools: [call('TodoWrite', { todos: [{ content: 'Write file', status: 'completed' }, { content: 'Verify file', status: 'completed' }] })] },
        { tools: [call('TaskComplete', { summary: 'ULTRA-REPORT: everything verified.' })] },
      ][step];
    case 'approve':
      return [{ tools: [call('Bash', { command: 'echo should-not-run > denied.txt' })] }, { text: ctx.lastResult.includes('denied') ? 'DENIAL-SEEN' : 'DENIAL-MISSING' }][step];
    case 'vision':
      return [{ text: `I can see ${ctx.images} image(s).` }][step];
    case 'compact':
      return [
        { tools: [call('LS', {})] },
        { tools: [call('LS', {})] },
        { text: ctx.compacted ? 'COMPACTED-CONTINUE' : 'NOT-COMPACTED' },
      ][step];
    case 'browse':
      return [
        { text: 'Opening the test page.', tools: [call('Browser', { action: 'navigate', url: `http://${ctx.host}/page` })] },
        { tools: [call('Browser', { action: 'type', ref: 1, text: 'hello k3' })] },
        { tools: [call('Browser', { action: 'click', ref: 2 })] },
        { tools: [call('Browser', { action: 'ask_user', message: 'Please sign in to the test site, then hand the browser back.' })] },
        { text: `Browser check: ${/CLICKED:hello k3/.test(ctx.lastResult) ? 'BROWSE-OK' : 'BROWSE-MISSING'} ${/handed the browser back/.test(ctx.lastResult) ? 'HANDBACK-OK' : 'HANDBACK-MISSING'}` },
      ][step];
    default:
      return [{ text: `Hello! I am a mock model. You said: ${ctx.first.slice(0, 80)}` }][step] || { text: 'Done.' };
  }
}

function plan(body, api) {
  const messages = body.messages || [];
  const sys = api === 'anthropic' ? JSON.stringify(body.system || '') : String((messages[0] && messages[0].content) || '');
  if (/summarize software engineering sessions/.test(sys)) {
    const tag = (/#scenario:(\w+)/.exec(JSON.stringify(messages)) || [])[0] || '';
    return { text: `SUMMARY-MARKER: the user asked for things (${tag}); work is in progress.` };
  }
  if (/answer a quick side question/.test(sys)) {
    const t = JSON.stringify(messages);
    return { text: `BTW-ANSWER: ${(/Side question: ([^"\\]*)/.exec(t) || [])[1] || ''}${/conversation-so-far/.test(t) ? ' (with context)' : ''}` };
  }
  if (/You name chat sessions/.test(sys)) {
    const t = JSON.stringify(messages);
    return { text: /showcase/.test(t) ? 'Greeting Module Build' : /browse/.test(t) ? 'Browser Form Check' : 'Mock Session Title' };
  }
  const first = firstUserText(messages.filter((m) => m.role !== 'system'), api);
  const scenario = (/#scenario:(\w+)/.exec(first) || [])[1] || 'default';
  const step = messages.filter((m) => m.role === 'assistant').length;
  const ctx = { sys, host: body.__host, first, lastResult: lastToolResultText(messages, api) || '', images: countImages(messages), compacted: /compacted to save context/.test(first) };
  return script(scenario, scenario === 'compact' && ctx.compacted ? 2 : step, ctx) || { text: 'Done (script exhausted).' };
}

function chunks(s, n = 12) {
  const out = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out.length ? out : [''];
}

function writeOpenAI(res, p, model, usageInput) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const id = `chatcmpl-${Date.now()}`;
  const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  send({ role: 'assistant', content: '' });
  if (p.thinking) for (const c of chunks(p.thinking)) send({ reasoning_content: c });
  if (p.text) for (const c of chunks(p.text)) send({ content: c });
  (p.tools || []).forEach((t, index) => {
    send({ tool_calls: [{ index, id: t.id.replace('toolu', 'call'), type: 'function', function: { name: t.name, arguments: '' } }] });
    for (const c of chunks(JSON.stringify(t.input), 7)) send({ tool_calls: [{ index, function: { arguments: c } }] });
  });
  send({}, p.tools && p.tools.length ? 'tool_calls' : 'stop');
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [], usage: { prompt_tokens: usageInput, completion_tokens: 42, total_tokens: usageInput + 42 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeAnthropic(res, p, model, usageInput) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', { message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usageInput, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  let index = 0;
  if (p.thinking) {
    ev('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
    for (const c of chunks(p.thinking)) ev('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: c } });
    ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'mocksig' } });
    ev('content_block_stop', { index });
    index++;
  }
  if (p.text) {
    ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
    for (const c of chunks(p.text)) ev('content_block_delta', { index, delta: { type: 'text_delta', text: c } });
    ev('content_block_stop', { index });
    index++;
  }
  for (const t of p.tools || []) {
    ev('content_block_start', { index, content_block: { type: 'tool_use', id: t.id, name: t.name, input: {} } });
    for (const c of chunks(JSON.stringify(t.input), 7)) ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: c } });
    ev('content_block_stop', { index });
    index++;
  }
  ev('message_delta', { delta: { stop_reason: p.tools && p.tools.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 42 } });
  ev('message_stop', {});
  res.end();
}

function startMockServer({ port = 0, usageInput = 1000 } = {}) {
  const requests = [];
  const state = { usageInput };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = req.url.split('?')[0];
      let body = {};
      try {
        body = raw && /json/.test(req.headers['content-type'] || '') ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      requests.push({ method: req.method, url, headers: req.headers, body, rawLength: raw.length });
      if (body && typeof body === 'object') Object.defineProperty(body, '__host', { value: req.headers.host, enumerable: false });
      const json = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'GET' && url === '/page') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<!doctype html><title>K3 test page</title><body style="font:16px sans-serif;padding:24px"><h1>Test form</h1><input id="name" placeholder="Your name"> <button onclick="document.getElementById(\'out\').textContent=\'CLICKED:\'+document.getElementById(\'name\').value">Press me</button><p id="out"></p></body>');
      }
      if (req.method === 'POST' && url === '/__control') {
        Object.assign(state, body);
        return json(200, { ok: true });
      }
      if (req.method === 'GET' && /\/models$/.test(url)) {
        if (req.headers['anthropic-version']) return json(200, { data: [{ id: 'claude-mock-1', type: 'model', display_name: 'Mock', created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: 'claude-mock-1', last_id: 'claude-mock-1' });
        return json(200, { object: 'list', data: [{ id: 'mock-model-a', object: 'model' }, { id: 'mock-model-b', object: 'model' }] });
      }
      // state.failNext = N: the next N model calls start streaming, then break off with an error
      // event and no status code, the way some providers report a temporary outage.
      if (req.method === 'POST' && /\/(chat\/completions|v1\/messages)$/.test(url) && state.failNext > 0 && !/You name chat sessions/.test(raw)) {
        state.failNext--;
        const message = 'The stream was interrupted by a temporary service issue. Please retry your request.';
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (/messages$/.test(url)) res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message } })}\n\n`);
        else res.end(`data: ${JSON.stringify({ error: { message, type: 'server_error' } })}\n\n`);
        return;
      }
      if (req.method === 'POST' && /\/(chat\/completions|v1\/messages)$/.test(url) && state.failModel && body.model === state.failModel && !/You name chat sessions/.test(raw)) {
        state.failedCalls = (state.failedCalls || 0) + 1;
        return json(503, { error: { message: '503 The service is busy and the admission queue is full. Please retry shortly.', type: 'server_error' } });
      }
      // state.maxBody = N: model calls with a body over N bytes get a 413, like a gateway with a size cap.
      if (req.method === 'POST' && /\/(chat\/completions|v1\/messages)$/.test(url) && state.maxBody && raw.length > state.maxBody) {
        state.rejected = (state.rejected || 0) + 1;
        return json(413, { error: { message: '413 Request payload exceeds the maximum allowed size. Reduce message size or attached media and try again.', type: 'invalid_request_error' } });
      }
      if (req.method === 'POST' && /\/(chat\/completions|v1\/messages)$/.test(url) && /#scenario:slow/.test(raw) && !/user sent this while you were working|You name chat sessions|quick side question/.test(raw)) {
        state.slowCalls = (state.slowCalls || 0) + 1;
        return setTimeout(() => (/messages$/.test(url) ? writeAnthropic : writeOpenAI)(res, { text: 'SLOW-DONE' }, body.model, state.usageInput), state.slowMs || 4000);
      }
      if (req.method === 'POST' && /\/chat\/completions$/.test(url)) {
        if (req.headers.authorization === 'Bearer bad-key') return json(401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } });
        return setTimeout(() => writeOpenAI(res, plan(body, 'openai'), body.model, state.usageInput), state.delayMs || 0);
      }
      if (req.method === 'POST' && /\/v1\/messages$/.test(url)) {
        if (req.headers['x-api-key'] === 'bad-key' || req.headers.authorization === 'Bearer bad-key') return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
        return setTimeout(() => writeAnthropic(res, plan(body, 'anthropic'), body.model, state.usageInput), state.delayMs || 0);
      }
      if (req.method === 'POST' && /\/audio\/transcriptions$/.test(url)) return json(200, { text: 'transcribed hello from the microphone' });
      if (req.method === 'POST' && /\/audio\/speech$/.test(url)) {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        return res.end(Buffer.from('ID3mockmp3'));
      }
      json(404, { error: { message: `mock: no route ${req.method} ${url}` } });
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const { port: p } = server.address();
      resolve({ url: `http://127.0.0.1:${p}`, port: p, requests, state, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

module.exports = { startMockServer };

if (require.main === module) {
  startMockServer({ port: Number(process.env.PORT) || 4517 }).then((s) => console.log(`Mock LLM server listening on ${s.url}`));
}
