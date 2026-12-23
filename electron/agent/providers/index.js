'use strict';
// Provider registry. Kuro Code speaks two wire protocols:
//   - "anthropic": the Anthropic Messages API (official @anthropic-ai/sdk)
//   - "openai":    the OpenAI Chat Completions API, which nearly every other
//                  vendor and local runtime implements (OpenRouter, Gemini,
//                  Groq, DeepSeek, Mistral, xAI, Together, Ollama, LM Studio...)
// Between the two, any model with an API is reachable.

const PRESETS = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    api: 'anthropic',
    baseURL: 'https://api.anthropic.com',
    keyHint: 'sk-ant-...',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    models: [
      'claude-opus-5-5',
      'claude-fable-5-2',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-opus-4-8',
      'claude-haiku-4-5',
    ],
    defaultModel: 'claude-opus-5-5',
    // Short names that subagent definitions (and Claude Code agent files) use.
    aliases: { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' },
    modelPattern: '^claude-',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    api: 'openai',
    baseURL: 'https://api.openai.com/v1',
    keyHint: 'sk-...',
    keyUrl: 'https://platform.openai.com/api-keys',
    reasoning: 'openai',
    streamUsage: true,
    transcription: { model: 'gpt-4o-mini-transcribe' },
    tts: { model: 'gpt-4o-mini-tts', voices: ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer'] },
    models: ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'o3', 'o4-mini'],
    defaultModel: 'gpt-5',
    aliases: { mini: 'gpt-5-mini' },
    modelPattern: '^(gpt-|o\\d|chatgpt-)',
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter (300+ models)',
    api: 'openai',
    baseURL: 'https://openrouter.ai/api/v1',
    keyHint: 'sk-or-...',
    keyUrl: 'https://openrouter.ai/keys',
    reasoning: 'openrouter',
    streamUsage: true,
    headers: { 'X-Title': 'Kuro Code' },
    models: ['anthropic/claude-opus-4.1', 'openai/gpt-5', 'google/gemini-2.5-pro', 'qwen/qwen3-coder', 'deepseek/deepseek-chat-v3.1', 'moonshotai/kimi-k2', 'x-ai/grok-code-fast-1'],
    defaultModel: 'openai/gpt-5',
    modelPattern: '^[\\w.-]+/[\\w.:-]+$',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    api: 'openai',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyHint: 'AIza...',
    keyUrl: 'https://aistudio.google.com/apikey',
    reasoning: 'openai',
    streamUsage: true,
    models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    defaultModel: 'gemini-2.5-pro',
  },
  groq: {
    id: 'groq',
    name: 'Groq',
    api: 'openai',
    baseURL: 'https://api.groq.com/openai/v1',
    keyHint: 'gsk_...',
    keyUrl: 'https://console.groq.com/keys',
    streamUsage: true,
    transcription: { model: 'whisper-large-v3-turbo' },
    models: ['moonshotai/kimi-k2-instruct', 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile'],
    defaultModel: 'moonshotai/kimi-k2-instruct',
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'openai',
    baseURL: 'https://api.deepseek.com/v1',
    keyHint: 'sk-...',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    streamUsage: true,
    models: ['deepseek-chat', 'deepseek-reasoner'],
    defaultModel: 'deepseek-chat',
  },
  mistral: {
    id: 'mistral',
    name: 'Mistral',
    api: 'openai',
    baseURL: 'https://api.mistral.ai/v1',
    keyHint: '...',
    keyUrl: 'https://console.mistral.ai/api-keys',
    models: ['devstral-medium-latest', 'codestral-latest', 'mistral-large-latest'],
    defaultModel: 'devstral-medium-latest',
  },
  xai: {
    id: 'xai',
    name: 'xAI (Grok)',
    api: 'openai',
    baseURL: 'https://api.x.ai/v1',
    keyHint: 'xai-...',
    keyUrl: 'https://console.x.ai',
    streamUsage: true,
    models: ['grok-4', 'grok-code-fast-1'],
    defaultModel: 'grok-code-fast-1',
  },
  together: {
    id: 'together',
    name: 'Together AI',
    api: 'openai',
    baseURL: 'https://api.together.xyz/v1',
    keyHint: '...',
    keyUrl: 'https://api.together.ai/settings/api-keys',
    streamUsage: true,
    models: ['Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8', 'moonshotai/Kimi-K2-Instruct', 'deepseek-ai/DeepSeek-V3'],
    defaultModel: 'Qwen/Qwen3-Coder-480B-A35B-Instruct-FP8',
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama (local)',
    api: 'openai',
    baseURL: 'http://localhost:11434/v1',
    noKey: true,
    models: ['qwen3-coder', 'qwen2.5-coder', 'llama3.1', 'gpt-oss:20b'],
    defaultModel: 'qwen2.5-coder',
  },
  lmstudio: {
    id: 'lmstudio',
    name: 'LM Studio (local)',
    api: 'openai',
    baseURL: 'http://localhost:1234/v1',
    noKey: true,
    models: [],
    defaultModel: '',
  },
  custom: {
    id: 'custom',
    name: 'Custom endpoint',
    api: 'openai',
    baseURL: '',
    keyHint: 'optional',
    custom: true,
    models: [],
    defaultModel: '',
  },
};

// Context windows for models we know. Everything else uses the user's setting.
const KNOWN_CONTEXT = [
  [/^claude-haiku-4-5/, 200000],
  [/^claude-3/, 200000],
  [/^claude-(opus|sonnet)-4-[0-5]/, 200000],
  [/^claude-/, 1000000],
  [/gemini-(2\.5|3)/, 1000000],
  [/gpt-5|gpt-4\.1/, 400000],
  [/^o\d/, 200000],
];

function contextWindowFor(model, fallback) {
  for (const [re, n] of KNOWN_CONTEXT) if (re.test(model || '')) return n;
  return fallback || 128000;
}

// Resolve the effective configuration of one provider: preset + user overrides.
function resolveProvider(providerId, settings, getKey) {
  const preset = PRESETS[providerId];
  if (!preset) throw new Error(`Unknown provider "${providerId}"`);
  const overrides = (settings.providers && settings.providers[providerId]) || {};
  const api = preset.custom ? overrides.api || 'openai' : preset.api;
  return {
    ...preset,
    api,
    baseURL: (overrides.baseURL || preset.baseURL || '').trim(),
    apiKey: getKey ? getKey(providerId) : '',
    customModels: overrides.customModels || [],
    maxTokens: overrides.maxTokens || null,
    isDefaultBase: !overrides.baseURL || overrides.baseURL === preset.baseURL,
  };
}

// The model a subagent should use on this provider. "inherit" (or nothing) keeps the parent's
// model; short names come from the provider's own aliases; a full model id is used when the
// provider is known to serve it. Anything else falls back to the parent's model with a note, so an
// agent file written for one provider never breaks a session on another.
function resolveModel(cfg, requested, fallback) {
  const r = String(requested || '').trim();
  if (!r || /^(inherit|default)$/i.test(r)) return { model: fallback };
  const alias = cfg.aliases && cfg.aliases[r.toLowerCase()];
  if (alias) return { model: alias };
  const known = [...(cfg.models || []), ...(cfg.customModels || [])];
  if (known.includes(r) || cfg.custom || (cfg.modelPattern && new RegExp(cfg.modelPattern).test(r))) return { model: r };
  return { model: fallback, note: `"${r}" is not a model ${cfg.name || 'this provider'} offers, so it uses ${fallback}` };
}

function rawAdapter(api) {
  if (api === 'anthropic') return require('./anthropic');
  return require('./openai');
}

// Every AI request in Kuro Code goes through getAdapter().streamTurn, so a middleware set here sees
// all of them: the chat, subagents, titles, side questions, the command line and the team server.
let middleware = null; // (request, api) => result
function setRequestMiddleware(fn) {
  middleware = fn;
}

function getAdapter(api) {
  const adapter = rawAdapter(api);
  return middleware ? { ...adapter, streamTurn: (req) => middleware(req, api) } : adapter;
}

module.exports = { PRESETS, resolveProvider, resolveModel, getAdapter, rawAdapter, setRequestMiddleware, contextWindowFor };
