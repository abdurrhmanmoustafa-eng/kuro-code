'use strict';
// OpenAI Chat Completions adapter. Works with OpenAI and every
// OpenAI-compatible endpoint (OpenRouter, Gemini, Groq, DeepSeek, Mistral,
// xAI, Together, Ollama, LM Studio, vLLM, custom servers...).
const OpenAI = require('openai');

const EFFORT_MAP = { light: 'low', medium: 'medium', high: 'high', max: 'high', ultracode: 'high' };

function isReasoningModel(model) {
  return /(^|\/)(o\d|gpt-5|gemini-(2\.5|3)|gpt-oss)/i.test(model || '');
}

function makeClient(cfg) {
  return new OpenAI({
    apiKey: cfg.apiKey || 'not-needed',
    baseURL: cfg.baseURL,
    defaultHeaders: cfg.headers || undefined,
    ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
    maxRetries: 0, // the agent's own visible retries handle failures
    timeout: 15 * 60 * 1000,
  });
}

function dataUrl(b) {
  return `data:${b.mediaType};base64,${b.data}`;
}

function userParts(blocks, cfg) {
  const parts = [];
  for (const b of blocks) {
    if (b.type === 'text' && b.text) parts.push({ type: 'text', text: b.text });
    else if (b.type === 'image') parts.push({ type: 'image_url', image_url: { url: dataUrl(b) } });
    else if (b.type === 'document') {
      if (b.mediaType === 'application/pdf' && cfg.id === 'openai') {
        parts.push({ type: 'file', file: { filename: b.name || 'document.pdf', file_data: dataUrl(b) } });
      } else {
        parts.push({ type: 'text', text: b.fallbackText || `[attached document: ${b.name}]` });
      }
    }
  }
  return parts;
}

function collapse(parts) {
  if (!parts.length) return '';
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => p.text).join('\n\n');
  return parts;
}

function toOpenAIMessages(system, messages, cfg) {
  const out = [{ role: 'system', content: system }];
  for (const m of messages) {
    const blocks = m.content || [];
    if (m.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const calls = blocks
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } }));
      const msg = { role: 'assistant', content: text || (calls.length ? null : '(no response)') };
      if (calls.length) msg.tool_calls = calls;
      out.push(msg);
      continue;
    }
    // user turn: tool results become `tool` messages; images inside tool
    // results (and normal user content) follow as a user message.
    const extra = [];
    for (const b of blocks) {
      if (b.type !== 'tool_result') continue;
      let text;
      if (typeof b.content === 'string') text = b.content;
      else {
        const items = b.content || [];
        text = items.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
        const imgs = items.filter((x) => x.type === 'image');
        if (imgs.length) {
          text += `\n[${imgs.length} image(s) attached below]`;
          extra.push({ type: 'text', text: `Image output of tool call ${b.toolUseId}:` });
          for (const img of imgs) extra.push({ type: 'image_url', image_url: { url: dataUrl(img) } });
        }
      }
      out.push({ role: 'tool', tool_call_id: b.toolUseId, content: (b.isError ? 'ERROR: ' : '') + (text || '(no output)') });
    }
    const parts = [...extra, ...userParts(blocks.filter((b) => b.type !== 'tool_result'), cfg)];
    if (parts.length) {
      const prev = out[out.length - 1];
      if (prev.role === 'user') {
        const merged = [...(Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content }]), ...parts];
        prev.content = collapse(merged);
      } else out.push({ role: 'user', content: collapse(parts) });
    }
  }
  return out;
}

let callSeq = 0;

async function streamTurn({ cfg, model, system, messages, tools, effort, signal, onEvent, toolChoice }) {
  const client = makeClient(cfg);
  const params = {
    model,
    messages: toOpenAIMessages(system, messages, cfg),
    stream: true,
  };
  if (tools && tools.length) {
    params.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));
    if (toolChoice === 'none') params.tool_choice = 'none';
  }
  if (cfg.streamUsage) params.stream_options = { include_usage: true };
  if (cfg.maxTokens) params.max_tokens = cfg.maxTokens;
  if (cfg.reasoning === 'openai' && isReasoningModel(model)) params.reasoning_effort = EFFORT_MAP[effort] || 'medium';
  if (cfg.reasoning === 'openrouter') params.reasoning = { effort: EFFORT_MAP[effort] || 'medium' };

  let attempt = 0;
  for (;;) {
    try {
      return await runStream(client, params, signal, onEvent, model);
    } catch (err) {
      if (signal && signal.aborted) throw err;
      const msg = String((err && err.message) || '');
      // Some compatible servers reject optional fields; drop them and retry once.
      if (attempt++ === 0 && err.status === 400 && /stream_options|reasoning|max_tokens/i.test(msg)) {
        delete params.stream_options;
        delete params.reasoning_effort;
        delete params.reasoning;
        delete params.max_tokens;
        continue;
      }
      throw friendlyError(err, cfg);
    }
  }
}

async function runStream(client, params, signal, onEvent, model) {
  const stream = await client.chat.completions.create(params, { signal });
  let text = '';
  let thinking = '';
  let finish = null;
  let usage = null;
  let served = null; // what the server says answered
  const calls = [];
  for await (const chunk of stream) {
    if (chunk.usage) usage = chunk.usage;
    if (chunk.model) served = chunk.model;
    const choice = chunk.choices && chunk.choices[0];
    if (!choice) continue;
    const d = choice.delta || {};
    if (typeof d.content === 'string' && d.content) {
      text += d.content;
      onEvent({ type: 'text_delta', text: d.content });
    }
    const r = d.reasoning_content != null ? d.reasoning_content : d.reasoning;
    if (typeof r === 'string' && r) {
      thinking += r;
      onEvent({ type: 'thinking_delta', text: r });
    }
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : calls.length;
        if (!calls[idx]) {
          calls[idx] = { id: '', name: '', args: '' };
        }
        const acc = calls[idx];
        if (tc.id) acc.id = tc.id;
        const fn = tc.function || {};
        if (fn.name) {
          if (!acc.name) {
            acc.name = fn.name;
            onEvent({ type: 'tool_prepare', id: acc.id, name: fn.name });
          } else if (acc.name !== fn.name) acc.name += fn.name;
        }
        if (fn.arguments) {
          acc.args += fn.arguments;
          onEvent({ type: 'tool_input_delta', partial: fn.arguments });
        }
      }
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  const content = [];
  if (thinking) content.push({ type: 'thinking', thinking });
  if (text) content.push({ type: 'text', text });
  for (const c of calls.filter(Boolean)) {
    let input;
    try {
      input = c.args.trim() ? JSON.parse(c.args) : {};
    } catch {
      input = { __invalid_json: c.args };
    }
    content.push({ type: 'tool_use', id: c.id || `call_${Date.now().toString(36)}_${callSeq++}`, name: c.name, input });
  }
  const hasTools = content.some((b) => b.type === 'tool_use');
  const stopReason =
    finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'refusal' : hasTools ? 'tool_use' : 'end_turn';
  const u = usage || {};
  return {
    content,
    raw: null,
    provider: 'openai',
    model,
    served,
    stopReason,
    usage: {
      input: u.prompt_tokens || 0,
      output: u.completion_tokens || 0,
      cacheRead: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0,
      estimated: !usage,
    },
  };
}

function friendlyError(err, cfg) {
  const status = err && err.status;
  let message = (err && err.message) || String(err);
  if (status === 401) message = `${cfg.name} rejected the API key. Check it in Settings → Providers.`;
  else if (status === 404) message = `${cfg.name}: model or endpoint not found - ${message}`;
  else if (status === 429) message = `${cfg.name} rate limit: ${message}`;
  else if (err && /ECONNREFUSED|fetch failed|Connection error/i.test(message)) message = `Could not reach ${cfg.baseURL} - is the server running? (${message})`;
  else if (status) message = `${cfg.name} error ${status}: ${message}`;
  const e = new Error(message);
  e.status = status;
  e.cause = err;
  return e;
}

async function listModels(cfg) {
  const client = makeClient(cfg);
  const ids = [];
  const page = await client.models.list();
  for await (const m of page) ids.push(m.id);
  return ids.sort();
}

module.exports = { streamTurn, listModels, toOpenAIMessages, isReasoningModel };
