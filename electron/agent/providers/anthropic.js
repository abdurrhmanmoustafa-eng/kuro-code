'use strict';
// Anthropic Messages API adapter (official SDK).
const Anthropic = require('@anthropic-ai/sdk');

// Kuro Code effort level -> Messages API `output_config.effort`.
const EFFORT_MAP = { light: 'low', medium: 'medium', high: 'high', max: 'max', ultracode: 'max' };

// Models that take adaptive thinking + the effort parameter.
function supportsAdaptive(model) {
  return (
    /^claude-(fable|mythos)-/.test(model) ||
    /^claude-(opus|sonnet|haiku)-5/.test(model) ||
    /^claude-(opus|sonnet)-4-[6-9]/.test(model)
  );
}

// Models for which server-side refusal fallbacks are on by default.
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

function maxTokensFor(model, override) {
  if (override) return override;
  if (supportsAdaptive(model)) return 64000;
  if (/^claude-(haiku-4-5|sonnet-4|opus-4)/.test(model)) return 32000;
  return 8192;
}

const ID_RE = /[^a-zA-Z0-9_-]/g;
const safeId = (id) => String(id || 'tool').replace(ID_RE, '_');

function makeClient(cfg) {
  const opts = { apiKey: cfg.apiKey || 'missing-key', maxRetries: 0, timeout: 15 * 60 * 1000 }; // the agent's own visible retries handle failures
  // Always pass the base URL explicitly so a stray ANTHROPIC_BASE_URL in the environment is not picked up.
  opts.baseURL = (cfg.baseURL || 'https://api.anthropic.com').replace(/\/v1\/?$/, '');
  if (cfg.fetch) opts.fetch = cfg.fetch;
  return new Anthropic(opts);
}

// After a mid-output fallback, blocks before the last `fallback` block that the
// API cannot replay (thinking, tool_use, unpaired server tool use, unknown types)
// are omitted; the fallback block itself stays where it was.
function sanitizeEcho(content) {
  const lastFallback = content.map((b) => b.type).lastIndexOf('fallback');
  if (lastFallback < 0) return content;
  const keepBefore = new Set(['text', 'server_tool_use', 'web_search_tool_result', 'web_fetch_tool_result']);
  const before = content.slice(0, lastFallback).filter((b) => keepBefore.has(b.type));
  // drop server_tool_use blocks whose result is missing
  const resultIds = new Set(before.filter((b) => b.tool_use_id).map((b) => b.tool_use_id));
  const paired = before.filter((b) => b.type !== 'server_tool_use' || resultIds.has(b.id));
  return [...paired, ...content.slice(lastFallback)];
}

function toAnthropicBlock(b) {
  switch (b.type) {
    case 'text':
      return b.text ? { type: 'text', text: b.text } : null;
    case 'image':
      return { type: 'image', source: { type: 'base64', media_type: b.mediaType, data: b.data } };
    case 'document':
      if (b.mediaType === 'application/pdf') {
        return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b.data }, title: b.name };
      }
      return { type: 'text', text: b.fallbackText || `[attached document: ${b.name}]` };
    case 'tool_result': {
      let content;
      if (typeof b.content === 'string') content = b.content || '(no output)';
      else {
        content = (b.content || []).map(toAnthropicBlock).filter(Boolean);
        if (!content.length) content = '(no output)';
      }
      return { type: 'tool_result', tool_use_id: safeId(b.toolUseId), content, is_error: !!b.isError };
    }
    case 'tool_use':
      return { type: 'tool_use', id: safeId(b.id), name: b.name, input: b.input || {} };
    default:
      return null;
  }
}

function toAnthropicMessages(messages) {
  const out = [];
  for (const m of messages) {
    let content;
    if (m.role === 'assistant' && m.provider === 'anthropic' && Array.isArray(m.raw)) {
      content = sanitizeEcho(m.raw);
    } else {
      content = (m.content || []).map(toAnthropicBlock).filter(Boolean);
    }
    if (!content.length) content = [{ type: 'text', text: m.role === 'assistant' ? '(no response)' : '(empty)' }];
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) {
      // merge consecutive same-role turns; tool_result blocks must come first in a user turn
      const merged = [...prev.content, ...content];
      if (m.role === 'user') merged.sort((a, b) => (a.type === 'tool_result' ? 0 : 1) - (b.type === 'tool_result' ? 0 : 1));
      prev.content = merged;
    } else {
      out.push({ role: m.role, content });
    }
  }
  return out;
}

function fromAnthropicContent(content) {
  const blocks = [];
  for (const b of content) {
    if (b.type === 'text') blocks.push({ type: 'text', text: b.text });
    else if (b.type === 'thinking' && b.thinking) blocks.push({ type: 'thinking', thinking: b.thinking });
    else if (b.type === 'tool_use') blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
    else if (b.type === 'server_tool_use') blocks.push({ type: 'server_tool', name: b.name, input: b.input });
  }
  return blocks;
}

async function streamTurn({ cfg, model, system, messages, tools, effort, signal, onEvent, settings = {}, toolChoice }) {
  const client = makeClient(cfg);
  const adaptive = supportsAdaptive(model);
  const params = {
    model,
    max_tokens: maxTokensFor(model, cfg.maxTokens),
    system: [{ type: 'text', text: system }],
    messages: toAnthropicMessages(messages),
    cache_control: { type: 'ephemeral' },
  };
  const apiTools = (tools || []).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
    ...(cfg.isDefaultBase ? { eager_input_streaming: true } : {}),
  }));
  if (adaptive && settings.webSearch !== false && cfg.isDefaultBase && !toolChoice) {
    apiTools.push({ type: 'web_search_20260318', name: 'web_search', max_uses: 8 });
  }
  if (apiTools.length) params.tools = apiTools;
  if (toolChoice === 'none' && apiTools.length) params.tool_choice = { type: 'none' };
  if (adaptive) {
    params.thinking = { type: 'adaptive', display: 'summarized' };
    params.output_config = { effort: EFFORT_MAP[effort] || 'high' };
  }
  if (FALLBACK_MODELS.has(model) && cfg.isDefaultBase && settings.refusalFallback !== false) {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }

  let jsonRetries = 0;
  for (;;) {
    const stream = client.beta.messages.stream(params, { signal });
    try {
      for await (const event of stream) {
        if (event.type === 'content_block_start') {
          const cb = event.content_block;
          if (cb.type === 'tool_use') onEvent({ type: 'tool_prepare', id: cb.id, name: cb.name });
          else if (cb.type === 'server_tool_use') onEvent({ type: 'server_tool', name: cb.name });
          else if (cb.type === 'fallback') onEvent({ type: 'notice', level: 'info', text: `Model declined; continuing on ${cb.to && cb.to.model}` });
        } else if (event.type === 'content_block_delta') {
          const d = event.delta;
          if (d.type === 'text_delta') onEvent({ type: 'text_delta', text: d.text });
          else if (d.type === 'thinking_delta') onEvent({ type: 'thinking_delta', text: d.thinking });
          else if (d.type === 'input_json_delta') onEvent({ type: 'tool_input_delta', partial: d.partial_json });
        }
      }
      const msg = await stream.finalMessage();
      const u = msg.usage || {};
      const input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      return {
        content: fromAnthropicContent(msg.content),
        raw: msg.content,
        provider: 'anthropic',
        model: msg.model || model,
        served: msg.model || null, // what the server says answered
        stopReason: msg.stop_reason,
        stopDetails: msg.stop_details || null,
        usage: { input, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0 },
      };
    } catch (err) {
      if (signal && signal.aborted) throw err;
      // Unparseable streamed tool input or a dropped connection: re-issue the turn.
      if (err instanceof Anthropic.APIError || jsonRetries++ >= 2) throw friendlyError(err);
      onEvent({ type: 'notice', level: 'warn', text: 'Stream interrupted, retrying the turn...' });
      onEvent({ type: 'turn_reset' });
    }
  }
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return tag(new Error('Anthropic rejected the API key. Check it in Settings → Providers.'), 401);
  if (err instanceof Anthropic.PermissionDeniedError) return tag(new Error(`Anthropic: permission denied - ${err.message}`), 403);
  if (err instanceof Anthropic.NotFoundError) return tag(new Error(`Anthropic: not found (is the model id right?) - ${err.message}`), 404);
  if (err instanceof Anthropic.RateLimitError) return tag(new Error(`Anthropic rate limit: ${err.message}`), 429);
  if (err instanceof Anthropic.BadRequestError) return tag(new Error(`Anthropic rejected the request: ${err.message}`), 400);
  if (err instanceof Anthropic.APIError) return tag(new Error(`Anthropic API error ${err.status || ''}: ${err.message}`), err.status);
  return err;
}
function tag(e, status) {
  e.status = status;
  return e;
}

async function listModels(cfg) {
  const client = makeClient(cfg);
  const ids = [];
  for await (const m of client.models.list()) ids.push(m.id);
  return ids;
}

module.exports = { streamTurn, listModels, supportsAdaptive, toAnthropicMessages, EFFORT_MAP };
