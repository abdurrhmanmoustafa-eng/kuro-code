'use strict';
// Passive checks: they only look at numbers the request already produced, so they cost no tokens.
const SPIKE = 2.5; // tokens/sec this many times above the baseline is suspicious
const MIN_SAMPLES = 5; // replies needed before a baseline counts
const KEEP = 30; // rolling window
const MIN_TOKENS = 64; // shorter replies are too noisy to measure speed

const median = (list) => {
  if (!list.length) return 0;
  const a = [...list].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const push = (list, v) => {
  list.push(v);
  if (list.length > KEEP) list.splice(0, list.length - KEEP);
};

// "openai/gpt-5:free", "gpt-5-2026-01-31" and "gpt-5" are the same model; "gpt-5-mini" is not.
function normalizeModel(id) {
  return String(id || '')
    .toLowerCase()
    .replace(/^.*\//, '')
    .replace(/[:@].*$/, '')
    .replace(/[._\s]/g, '-')
    .replace(/-(latest|preview|exp)\b.*$/, '')
    .replace(/-(20\d{2}-\d{2}-\d{2}|20\d{6}|\d{4})$/, '');
}
function sameModel(requested, served) {
  if (!served || /(^|\/)auto$/i.test(requested || '')) return true;
  return normalizeModel(requested) === normalizeModel(served);
}

const textOf = (blocks) => (blocks || []).filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');

const ASKS_SHORT = /\b(one|single) (word|line|sentence)\b|\b(yes or no|briefly|in short|tl;?dr|short answer|keep it short)\b|\b(reply|respond|answer|return|output)( with)? (only|just|exactly)\b|\bonly (reply|respond|answer|return|output)\b/i;
const WORK = /\b(implement|refactor|debug|design|architect|analy[sz]e|optimi[sz]e|explain (why|how)|compare|migrate|write (a|an|the|some)|build|step[- ]by[- ]step|prove|review|trace|edge cases?)\b/gi;

// Is the newest message a fresh request from a person that clearly needs a real answer?
function isComplex(req) {
  if (req.effort === 'light') return false; // Kuro Code's own quick calls (titles, side questions)
  const last = (req.messages || [])[(req.messages || []).length - 1];
  if (!last || last.role !== 'user' || !Array.isArray(last.content) || last.content.some((b) => b.type === 'tool_result')) return false;
  const text = textOf(last.content);
  if (ASKS_SHORT.test(text)) return false;
  let score = 0;
  if (text.length > 400) score++;
  if (text.length > 1500) score++;
  if (/```|\n\s*(\d+[.)]|[-*])\s+\S/.test(text)) score++;
  score += Math.min(2, (text.match(WORK) || []).length);
  return score >= 2;
}

// Numbers for one finished request.
function measure({ started, first, ended, result, model }) {
  const totalMs = Math.max(1, ended - started);
  const ttftMs = first ? first - started : totalMs;
  const chars = (result.content || []).reduce((n, b) => n + (b.text || b.thinking || (b.input ? JSON.stringify(b.input) : '') || '').length, 0);
  const outputTokens = (result.usage && result.usage.output) || Math.ceil(chars / 4);
  // A server that sends the whole reply at once has no writing time to measure: use the full time.
  const writing = totalMs - ttftMs;
  const tps = outputTokens >= MIN_TOKENS ? Math.round((outputTokens / ((writing >= 250 ? writing : totalMs) / 1000)) * 10) / 10 : null;
  return { requested: model, served: result.served || null, ttftMs, totalMs, outputTokens, tps, responseChars: textOf(result.content).length };
}

// Returns the warnings for one request: [{ kind, text }].
function inspect(route, req, result, m) {
  const out = [];
  // Anthropic may finish a declined reply on another model and says so in the reply; that is not a swap.
  const announced = Array.isArray(result.raw) && result.raw.some((b) => b && b.type === 'fallback');
  if (!announced && !sameModel(m.requested, m.served)) out.push({ kind: 'model', text: `Asked for ${m.requested}, but the reply says it came from ${m.served}.` });
  const base = median(route.tps);
  if (m.tps && route.tps.length >= MIN_SAMPLES && m.tps > base * SPIKE) {
    out.push({ kind: 'speed', text: `${m.tps} tokens/sec is ${(m.tps / base).toFixed(1)}x this model's usual ${base.toFixed(1)}.` });
  }
  const finished = result.stopReason === 'end_turn' && !(result.content || []).some((b) => b.type === 'tool_use');
  if (finished && isComplex(req)) {
    const text = textOf(result.content).trim();
    const usual = route.lengths.length >= MIN_SAMPLES ? median(route.lengths) * 0.15 : 0;
    if (!text.endsWith('?') && m.outputTokens < Math.max(40, usual)) out.push({ kind: 'short', text: `A detailed request got only ${m.outputTokens} tokens back.` });
    m.complex = true;
  }
  return out;
}

module.exports = { inspect, measure, median, push, sameModel, normalizeModel, isComplex, textOf, SPIKE, MIN_SAMPLES };
