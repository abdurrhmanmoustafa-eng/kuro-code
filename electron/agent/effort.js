'use strict';
// Effort levels. Each one sets the model's reasoning effort (where the API
// supports it), how long the agent loop may run, and how the agent is told
// to work. Ultracode adds autonomous long-horizon behaviour on top of max.

const ULTRACODE = `Effort: ULTRACODE - autonomous long-horizon mode. You may run for many hours. The user is not watching each step and does not want to be asked questions.
Operating rules:
1. Begin by exploring the codebase, then write a detailed plan as a todo list with TodoWrite: concrete, verifiable steps. Keep exactly one item in_progress and mark items completed as soon as they are done.
2. Work through the whole list end to end. Make reasonable decisions yourself instead of asking; record assumptions for your final report.
3. Verify continuously: build, run the tests, add tests for new behaviour, run the program. Never mark work complete until it is verified.
4. Use the Task tool to run independent research or sub-tasks in parallel with subagents (several Task calls in one message run at the same time).
5. Older context is summarized automatically when it grows large, so keep important state (decisions, paths, remaining work) in the todo list.
6. Start long-running processes (dev servers, watchers) with run_in_background and stop them when you are done.
7. When - and only when - every todo item is completed and verified, call TaskComplete with a full report. If you stop without calling TaskComplete you will be asked to continue.`;

const EFFORTS = {
  light: {
    id: 'light',
    label: 'Light',
    maxTurns: 30,
    subagentEffort: 'light',
    guidance:
      'Effort: LIGHT. Be fast and economical. Do the minimum needed to satisfy the request correctly: few tool calls, a short answer, no exhaustive exploration. Skip verification unless it is cheap.',
  },
  medium: {
    id: 'medium',
    label: 'Medium',
    maxTurns: 80,
    subagentEffort: 'light',
    guidance:
      'Effort: MEDIUM. Balance speed and thoroughness. Explore enough to be confident, make focused changes, and run a quick check (build or tests) when one exists.',
  },
  high: {
    id: 'high',
    label: 'High',
    maxTurns: 200,
    subagentEffort: 'medium',
    guidance:
      'Effort: HIGH. Be thorough. Understand the relevant code before changing it, consider edge cases, keep a todo list for multi-step work, and verify your changes by running the tests or the build.',
  },
  max: {
    id: 'max',
    label: 'Max',
    maxTurns: 500,
    subagentEffort: 'high',
    guidance:
      'Effort: MAX. Correctness matters more than speed or cost. Investigate deeply, plan before acting, use subagents to parallelize research, write or update tests and run them, and review your own diff before you finish.',
  },
  ultracode: {
    id: 'ultracode',
    label: 'Ultracode',
    maxTurns: Infinity,
    subagentEffort: 'high',
    autonomous: true,
    guidance: ULTRACODE,
  },
};

const ORDER = ['light', 'medium', 'high', 'max', 'ultracode'];

function getEffort(id) {
  return EFFORTS[id] || EFFORTS.high;
}

module.exports = { EFFORTS, ORDER, getEffort };
