'use strict';
// The canary: one short code-tracing question with exactly one right answer.
//
// Each check gets fresh numbers, so a proxy cannot store the answer, and the expected answer comes
// from running the same few lines here. The program mixes JavaScript edge cases that weak models
// get wrong (text sort of numbers, a shared `var` in closures, `finally` after `return`, integer
// keys first, rounding of negative halves). Numbers are only used when falling for any one trap
// changes the printed line, so a model cannot pass by luck on the hard parts.
const vm = require('vm');

const SYSTEM = 'You trace code exactly. Work it out step by step in your head, then reply with only the line the program prints: no explanation, no code block.';

function source({ xs, k }) {
  return [
    `const xs = [${xs.join(', ')}];`,
    'const fns = [];',
    `for (var i = 0; i < 3; i++) fns.push((x) => x * i - ${k});`,
    'const picked = xs.sort().slice(1, 4).map((n, j) => (n % 7) * (j - 1));',
    'const take = () => { try { return picked[0]; } finally { picked.reverse(); } };',
    'const first = take();',
    'const r = first + fns[1](picked[0]);',
    'const o = { b: 1, 10: 2, a: 3, 2: 4 };',
    'console.log([picked.join(","), r, Math.round(-r / 2), Object.keys(o).join("")].join("|"));',
  ].join('\n');
}

// Run the program here (it is our own text, never the model's) and return what it prints.
function evaluate(src) {
  let out = '';
  vm.runInNewContext(src, { console: { log: (s) => (out = String(s)) } }, { timeout: 1000 });
  return out;
}

// The same program with one edge case misread.
const MISREADS = [
  (s) => s.replace('xs.sort()', 'xs.sort((a, b) => a - b)'),
  (s) => s.replace('for (var i', 'for (let i'),
  (s) => s.replace('finally { picked.reverse(); }', 'finally {}'),
  (s) => s.replace('Math.round(-r / 2)', '-Math.round(r / 2)'),
];

function make(random = Math.random) {
  const int = (a, b) => a + Math.floor(random() * (b - a + 1));
  for (;;) {
    const xs = [int(101, 199), int(20, 99), int(3, 9), int(1000, 1999), int(11, 19)];
    for (let i = xs.length - 1; i > 0; i--) {
      const j = int(0, i);
      [xs[i], xs[j]] = [xs[j], xs[i]];
    }
    const src = source({ xs, k: int(2, 9) });
    const expected = evaluate(src);
    if (new Set(xs).size === xs.length && MISREADS.every((m) => evaluate(m(src)) !== expected)) {
      return { system: SYSTEM, prompt: `What does this JavaScript (Node.js) program print?\n\n${src}`, expected };
    }
  }
}

// The model's answer: its last line of text, without quotes, code marks or an "Output:" label.
function readAnswer(text) {
  const lines = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .split('\n')
    .map((l) => l.replace(/```\w*|[`*"']/g, '').replace(/^\s*(the )?(program )?(output|prints?|answer)( is)?\s*:?\s*/i, '').trim())
    .filter(Boolean);
  return (lines.pop() || '').replace(/\s+/g, '').replace(/\.$/, '');
}

const passes = (text, expected) => readAnswer(text) === expected.replace(/\s+/g, '');

// Models sold as small or run on this computer are not expected to pass, so a failure would say
// nothing about spoofing. They keep the passive checks.
const SMALL = /(^|[-_/:.\s])(mini|nano|haiku|flash|lite|small|tiny|instant|air|code-fast|\d{1,2}b)([-_/:.\s]|$)/i;
const LOCAL = /^https?:\/\/(localhost|127\.|\[::1\]|0\.0\.0\.0)/i;
const applies = (cfg, model) => !SMALL.test(model || '') && !cfg.noKey && !LOCAL.test(cfg.baseURL || '');

module.exports = { make, evaluate, readAnswer, passes, applies, SYSTEM };
