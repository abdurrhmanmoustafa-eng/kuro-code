'use strict';
// What a model call costs. Prices are US dollars per million tokens. Built in: Anthropic's
// published Claude prices. Any other model is priced only if the user sets a price for it in
// Settings → Usage (settings.prices), so nothing is ever guessed.

const BUILTIN = [
  [/fable-5-2|mythos-5-2/, 8, 40],
  [/fable-5-1|mythos-5-1|fable-5\b|mythos-5\b/, 10, 50],
  [/opus-5-5/, 4, 20],
  [/opus-5\b|opus-4-8|opus-4-7|opus-4-6/, 5, 25],
  [/sonnet-5-5|sonnet-5\b/, 2, 10],
  [/sonnet-4-6/, 3, 15],
  [/haiku-5-5/, 0.1, 0.5],
  [/haiku-4-5/, 1, 5],
];

// Cached input is billed at about a tenth of the normal input price.
const CACHE_READ_FACTOR = 0.1;

function priceFor(model, overrides) {
  const id = String(model || '').toLowerCase();
  const o = overrides && (overrides[model] || overrides[id]);
  if (o && (Number(o.input) > 0 || Number(o.output) > 0)) return { input: Number(o.input) || 0, output: Number(o.output) || 0, source: 'custom' };
  if (!/claude/.test(id)) return null;
  for (const [re, input, output] of BUILTIN) if (re.test(id)) return { input, output, source: 'builtin' };
  return null;
}

// usage: { input, output, cacheRead } where input already includes cached tokens.
function costOf(model, usage, overrides) {
  const p = priceFor(model, overrides);
  if (!p || !usage) return null;
  const cached = Math.min(usage.cacheRead || 0, usage.input || 0);
  const fresh = (usage.input || 0) - cached;
  return (fresh * p.input + cached * p.input * CACHE_READ_FACTOR + (usage.output || 0) * p.output) / 1e6;
}

function builtinTable() {
  return [
    ['Claude Fable 5.2 / Mythos 5.2', 8, 40],
    ['Claude Fable 5.1 / 5', 10, 50],
    ['Claude Opus 5.5', 4, 20],
    ['Claude Opus 5 / 4.8 / 4.7 / 4.6', 5, 25],
    ['Claude Sonnet 5.5 / 5', 2, 10],
    ['Claude Sonnet 4.6', 3, 15],
    ['Claude Haiku 5.5', 0.1, 0.5],
    ['Claude Haiku 4.5', 1, 5],
  ].map(([name, input, output]) => ({ name, input, output }));
}

module.exports = { priceFor, costOf, builtinTable };
