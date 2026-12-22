'use strict';
// Removes anything that looks like an API key from text before it is logged, stored or shown.
const PATTERNS = [
  /\b(?:sk|rk|pk|gsk|xai|key|sess|tok)[-_][A-Za-z0-9_-]{8,}/g, // OpenAI, Anthropic, OpenRouter, Groq, xAI...
  /\bAIza[0-9A-Za-z_-]{16,}/g, // Google
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, // JWTs
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(\/\/)[^/\s:@]+:[^/\s@]+@/g, // https://user:password@host
];

function redact(text, ...secrets) {
  let s = String(text == null ? '' : text);
  for (const k of secrets) if (k && String(k).length >= 4) s = s.split(String(k)).join('[key hidden]');
  for (const re of PATTERNS) s = s.replace(re, (m, keep) => `${typeof keep === 'string' && m.startsWith(keep) ? keep : ''}[key hidden]`);
  return s;
}

module.exports = { redact };
