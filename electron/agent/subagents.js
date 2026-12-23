'use strict';
// The sub agent switch next to the message box: whether the agent may hand work to subagents, which
// kinds of subagent it may use, and which skills they work with. Saved with each session; the last
// choice is the default for new ones. An empty list means "automatic": any that fits.

const names = (v) => [...new Set((Array.isArray(v) ? v : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 200)))].slice(0, 200);

function normalizeSubagents(v) {
  const o = v && typeof v === 'object' ? v : {};
  return { on: o.on !== false, agents: names(o.agents), skills: names(o.skills) };
}

// The picked ones that exist here. A pick made in another project may name none of this one's: then
// it is automatic again.
function chosen(all, picks) {
  if (!picks.length) return all;
  const some = all.filter((x) => picks.includes(x.name));
  return some.length ? some : all;
}

// What the main agent is told while subagents are on.
function subagentGuidance({ agents, skills }) {
  const lines = [
    'The user turned subagents on: use them to finish sooner whenever a task has parts that do not need each other\'s results. That can be separate features, modules, files, pages, areas to investigate or test suites. For a video made with code it is the scenes, the sound and the captions; for a site, its pages or sections. Do not do such parts one after another yourself:',
    '- Settle first what the parts share (interfaces, names, data formats, style, timing) and do any step the others depend on. Keep this short.',
    '- Then send one Task call per part, all in the same message, so they run at the same time. Two to six at a time is a good size. When they are back, start the next group.',
    '- A subagent sees only its prompt. Give it the goal, the files it may change, the shared decisions, how to check its work, and what to report.',
    '- Never let two subagents change the same file; where that cannot be avoided, use isolation: worktree. There is one Browser, so only one agent at a time may use it. Run heavy steps that use the whole computer, such as a full render, once, yourself, at the end.',
    '- When they report back, read what they changed, put the parts together, and test the whole yourself.',
    'Do small jobs, and steps that must happen in order, yourself: splitting those is slower.',
  ];
  if (agents && agents.length) lines.push('', `The user picked which subagents you may use: ${agents.map((a) => a.name).join(', ')}. Give each part to the one that fits it best.`);
  if (skills && skills.length) {
    lines.push('', 'The user picked the skills subagents work with. Name the ones that fit each part in the skills field of its Task call; they are loaded for the subagent before it starts:');
    for (const s of skills) lines.push(`- ${s.name}: ${s.description || '(no description)'}`);
  }
  return lines.join('\n');
}

const SUBAGENTS_OFF = 'The user turned subagents off. Do all of the work yourself, step by step. If a skill or an instruction file says to launch subagents, do those parts yourself instead.';

module.exports = { normalizeSubagents, chosen, subagentGuidance, SUBAGENTS_OFF };
