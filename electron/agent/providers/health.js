'use strict';
// A model health check that works the same on every provider: does it answer, how fast, and does
// it call tools when asked (Kuro Code needs tool calling to read and edit files). Nothing here knows
// about one provider's special features; it only uses the adapter every provider already has.
const { getAdapter, contextWindowFor } = require('./index');

const PROBE_TOOL = {
  name: 'report_number',
  description: 'Report a number back to the program.',
  input_schema: { type: 'object', properties: { n: { type: 'integer', description: 'The number to report' } }, required: ['n'] },
};

const textOf = (r) => (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();

async function checkModel(cfg, model, { signal } = {}) {
  const adapter = getAdapter(cfg.api);
  // guard: false = test this exact provider, never the model filter's fallback.
  const base = { cfg, model, effort: 'light', settings: { webSearch: false }, signal, guard: false, onEvent: () => {} };
  const t0 = Date.now();
  const r = await adapter.streamTurn({
    ...base,
    system: 'You are a connection test. Reply with exactly: OK',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK.' }] }],
    tools: [],
  });
  const out = { ok: true, ms: Date.now() - t0, text: textOf(r).slice(0, 200), model: r.model || model, contextWindow: contextWindowFor(model, cfg.contextWindow) };
  // Tool calling: one tiny tool, and an instruction to call it.
  const t1 = Date.now();
  try {
    const t = await adapter.streamTurn({
      ...base,
      system: 'You are testing tool calling. Use the report_number tool as asked. Do not answer in text.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Call the report_number tool with n set to 7.' }] }],
      tools: [PROBE_TOOL],
    });
    const call = (t.content || []).find((b) => b.type === 'tool_use');
    if (call && call.name === PROBE_TOOL.name && Number(call.input && call.input.n) === 7) out.tools = 'yes';
    else if (call) {
      out.tools = 'partial';
      out.toolsNote = `It called ${call.name} with ${JSON.stringify(call.input).slice(0, 80)} instead of report_number with n = 7.`;
    } else {
      out.tools = 'no';
      out.toolsNote = textOf(t) ? `It answered in text instead of calling the tool: "${textOf(t).slice(0, 80)}"` : 'It answered without calling the tool.';
    }
    out.toolsMs = Date.now() - t1;
  } catch (e) {
    if (signal && signal.aborted) throw e;
    out.tools = 'unsupported';
    out.toolsNote = String(e.message || e).slice(0, 200);
  }
  return out;
}

module.exports = { checkModel, PROBE_TOOL };
