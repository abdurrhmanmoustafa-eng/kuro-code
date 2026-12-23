'use strict';
// A scripted mock LLM server for testing Kuro Code without real API keys.
// Speaks the OpenAI Chat Completions and Anthropic Messages streaming
// protocols. The conversation's first user message selects a scenario with
// "#scenario:<name>"; the number of assistant turns so far picks the step.
const http = require('http');

function firstUserText(messages, api) {
  for (const m of messages) {
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    return (m.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  }
  return '';
}

function countImages(messages) {
  let n = 0;
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) if (b.type === 'image' || b.type === 'image_url') n++;
  }
  return n;
}

function allToolResultTexts(messages, api) {
  const out = [];
  for (const m of messages) {
    if (api === 'openai' && m.role === 'tool') out.push(String(m.content));
    if (api === 'anthropic' && m.role === 'user' && Array.isArray(m.content)) {
      for (const b of m.content) if (b.type === 'tool_result') out.push(typeof b.content === 'string' ? b.content : (b.content || []).map((x) => x.text || '').join('\n'));
    }
  }
  return out;
}

function lastToolResultText(messages, api) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (api === 'openai' && m.role === 'tool') return m.content;
    if (api === 'anthropic' && m.role === 'user' && Array.isArray(m.content)) {
      const tr = m.content.filter((b) => b.type === 'tool_result');
      if (tr.length) {
        const c = tr[tr.length - 1].content;
        return typeof c === 'string' ? c : (c || []).map((x) => x.text || '').join('\n');
      }
    }
  }
  return '';
}

let idSeq = 0;
const call = (name, input) => ({ id: `toolu_mock_${++idSeq}`, name, input });

// Returns { thinking?, text?, tools?: [{id,name,input}] }
function script(scenario, step, ctx) {
  switch (scenario) {
    case 'memory':
      return [
        { text: 'Saving that.', tools: [call('Memory', { action: 'add', note: 'Run the tests with npm run check' })] },
        { text: `Saved. Memory in my instructions: ${ctx.sys.includes('npm run check') ? 'yes' : 'no'}` },
      ][step];
    case 'basic':
      return [
        { thinking: 'I will create the file first.', text: 'Creating the file.', tools: [call('Write', { file_path: 'hello.txt', content: 'Hello from Kuro Code\n' })] },
        { text: 'Reading it back.', tools: [call('Read', { file_path: 'hello.txt' }), call('Glob', { pattern: '*.txt' })] },
        { tools: [call('Edit', { file_path: 'hello.txt', old_string: 'Hello', new_string: 'Hi' })] },
        { tools: [call('Bash', { command: 'echo k3-ok', description: 'Print a marker' })] },
        { text: `All done. Last tool said: ${ctx.lastResult.trim().split('\n')[0]}` },
      ][step];
    case 'showcase':
      return [
        {
          thinking: 'Plan: create the module, read it back, refine it, then run it to confirm.',
          text: "I'll create a small greeting module, refine it, then run it to confirm it works.",
          tools: [call('Write', { file_path: 'greet.js', content: "function greet(name) {\n  return 'Hello, ' + name;\n}\n\nconsole.log(greet('world'));\n" })],
        },
        { tools: [call('Read', { file_path: 'greet.js' }), call('Edit', { file_path: 'greet.js', old_string: "return 'Hello, ' + name;", new_string: 'return `Hello, ${name}! Welcome to Kuro Code.`;' })] },
        { tools: [call('Bash', { command: 'node greet.js', description: 'Run the module' })] },
        {
          text:
            'Done - **greet.js** is in place and runs cleanly.\n\n### What changed\n- Added a `greet(name)` helper\n- Switched to a template string\n\n```js\nfunction greet(name) {\n  return `Hello, ${name}! Welcome to Kuro Code.`;\n}\n```\n\nOutput: `' +
            ctx.lastResult.trim().split('\n')[0] +
            '`',
        },
      ][step];
    case 'subagent':
      return [
        {
          text: 'Delegating to two subagents in parallel.',
          tools: [
            call('Task', { description: 'List text files', prompt: '#scenario:sub Find the text files.', subagent_type: 'explore' }),
            call('Task', { description: 'List js files', prompt: '#scenario:sub Find the js files.' }),
          ],
        },
        { text: `Subagents reported back. ${ctx.lastResult.includes('SUBAGENT-REPORT') ? 'SUBAGENTS-OK' : 'SUBAGENTS-MISSING'}` },
      ][step];
    case 'sub':
      return [{ tools: [call('Glob', { pattern: '**/*' })] }, { text: `SUBAGENT-REPORT: found files:\n${ctx.lastResult.slice(0, 200)}` }][step];
    case 'skill':
      return [{ tools: [call('Skill', { skill: 'test-skill' })] }, { text: ctx.lastResult.includes('SKILL-BODY-MARKER') ? 'SKILL-OK' : 'SKILL-MISSING' }][step];
    case 'mcp':
      return [{ tools: [call('mcp__testmcp__add', { a: 2, b: 3 })] }, { text: `MCP said ${ctx.lastResult}` }][step];
    case 'ultra':
      return [
        { tools: [call('TodoWrite', { todos: [{ content: 'Write file', status: 'in_progress' }, { content: 'Verify file', status: 'pending' }] })] },
        { text: 'I think I am done.' }, // no tool call -> Ultracode must nudge
        { tools: [call('TaskComplete', { summary: 'too early' })] }, // rejected: todos open
        { tools: [call('TodoWrite', { todos: [{ content: 'Write file', status: 'completed' }, { content: 'Verify file', status: 'completed' }] })] },
        { tools: [call('TaskComplete', { summary: 'ULTRA-REPORT: everything verified.' })] },
      ][step];
    // A plan with several open steps: the parts go to three subagents at once, then it finishes.
    case 'ultrasplit': {
      const list = (status) => ({ todos: ['Agree on the names', 'Build the header', 'Build the list', 'Build the footer', 'Test it all'].map((content) => ({ content, status })) });
      return [
        { tools: [call('TodoWrite', list('pending'))] },
        /start those together/.test(ctx.lastResult)
          ? { text: 'The three parts do not depend on each other, so three subagents build them at the same time.', tools: ['header', 'list', 'footer'].map((n) => call('Task', { description: `Build the ${n}`, prompt: `#scenario:look Look at ${n}.png` })) }
          : { text: 'NO-REMINDER' },
        { tools: [call('TodoWrite', list('completed'))] },
        { tools: [call('TaskComplete', { summary: 'SPLIT-REPORT: three parts built at once.' })] },
      ][step];
    }
    // A video made with code: hands its scenes out when subagents are on, else does them itself.
    case 'video': {
      const list = (status) => ({ todos: ['Settle the style and timing', 'Build the intro', 'Build the chart scene', 'Build the outro', 'Render and check'].map((content) => ({ content, status })) });
      const parts = ['intro', 'chart', 'outro'];
      const skills = /VIDEO-SKILL/.test(ctx.first) ? ['test-skill'] : undefined;
      const split = /start those together/.test(ctx.allResults.join(' '));
      return [
        { tools: [call('TodoWrite', list('pending'))] },
        split
          ? { text: 'Three scenes at once.', tools: parts.map((n) => call('Task', { description: `Build the ${n} scene`, prompt: `#scenario:waitsub Build the ${n}`, ...(skills ? { skills } : {}) })) }
          : { tools: parts.map((n) => call('Write', { file_path: `${n}.js`, content: n })) },
        { tools: [call('TodoWrite', list('completed'))] },
        { text: `VIDEO-DONE ${split ? 'SPLIT' : 'ALONE'}` },
      ][step];
    }
    // Tries a kind of subagent, or a skill for it, that the user did not pick.
    case 'unpicked':
      return [
        { tools: [call('Task', { description: 'Plan it', prompt: 'x', subagent_type: 'plan' }), call('Task', { description: 'Skill', prompt: 'x', skills: ['init'] })] },
        { text: 'UNPICKED-DONE' },
      ][step];
    // Ends its turn while a background subagent works, after trying to finish too early.
    case 'ultrabg':
      return [
        { tools: [call('Task', { description: 'Long part', prompt: '#scenario:waitsub go', run_in_background: true })] },
        { tools: [call('TaskComplete', { summary: 'too early' })] },
        { text: 'Waiting for the long part.' },
        { tools: [call('TaskComplete', { summary: `BG-REPORT ${/task-notification/.test(JSON.stringify(ctx.messages)) ? 'NOTICE-SEEN' : 'NOTICE-MISSING'}` })] },
      ][step];
    case 'waitsub':
      return [{ tools: [call('Bash', { command: 'node -e "setTimeout(() => {}, 1500)"' })] }, { text: 'WAITED' }][step];
    // Looks at four pictures itself and has two subagents look at one each.
    case 'gallery':
      return [
        { text: 'Checking the screens.', tools: ['shot-1', 'shot-2', 'shot-3', 'shot-4'].map((n) => call('Read', { file_path: `${n}.png` })) },
        { tools: ['shot-5', 'shot-6'].map((n) => call('Task', { description: `Check ${n}`, prompt: `#scenario:look Look at ${n}.png` })) },
        { text: 'GALLERY-DONE: all six screens look right.' },
      ][step];
    case 'look': {
      const files = [...ctx.first.matchAll(/[\w-]+\.png/g)].map((m) => m[0]);
      return [{ tools: files.map((f) => call('Read', { file_path: f })) }, { text: `LOOKED at ${ctx.images} image(s).` }][step];
    }
    case 'ask':
      return [
        {
          tools: [
            call('AskUser', {
              questions: [
                { question: 'Which database should the login page use?', header: 'Database', options: [{ label: 'SQLite (Recommended)', description: 'One file, nothing to install. Right for a single server.' }, { label: 'Postgres', description: 'A separate server. Better once several servers share the data.' }] },
                { question: 'Which ways to sign in should it offer?', header: 'Sign-in', multiSelect: true, options: [{ label: 'Email and password', description: '' }, { label: 'Google', description: 'Needs a Google Cloud project.' }, { label: 'GitHub', description: 'Needs a GitHub OAuth app.' }] },
              ],
            }),
          ],
        },
        { text: `ANSWERS: ${ctx.lastResult}` },
      ][step];
    case 'tasks': {
      const names = [['Read how sign-in works now', 'Reading how sign-in works now'], ['Add the login page', 'Adding the login page'], ['Save sessions in SQLite', 'Saving sessions in SQLite'], ['Test with two accounts', 'Testing with two accounts']];
      const list = (n) => ({ intro: "I'll add the login page on top of the current sign-in code, then test it with two accounts.", todos: names.map(([content, activeForm], i) => ({ content, activeForm, status: i < n ? 'completed' : i === n ? 'in_progress' : 'pending' })) });
      if (step === 0) return { text: 'Sign-in already goes through one module, so the page can reuse it.', tools: [call('TodoWrite', list(0))] };
      if (step === 1) return { tools: [call('TodoWrite', list(2)), call('Bash', { command: 'node -e "setTimeout(() => {}, 5000)"', description: 'Run the sign-in tests' })] };
      if (step === 2) return { tools: [call('TodoWrite', list(4))] };
      return { text: 'TASKS-DONE: the login page works with both accounts.' };
    }
    case 'approve':
      return [{ tools: [call('Bash', { command: 'echo should-not-run > denied.txt' })] }, { text: ctx.lastResult.includes('denied') ? 'DENIAL-SEEN' : 'DENIAL-MISSING' }][step];
    case 'vision':
      return [{ text: `I can see ${ctx.images} image(s).` }][step];
    case 'compact':
      return [
        { tools: [call('LS', {})] },
        { tools: [call('LS', {})] },
        { text: ctx.compacted ? 'COMPACTED-CONTINUE' : 'NOT-COMPACTED' },
      ][step];
    case 'browse':
      return [
        { text: 'Opening the test page.', tools: [call('Browser', { action: 'navigate', url: `http://${ctx.host}/page` })] },
        { tools: [call('Browser', { action: 'type', ref: 1, text: 'hello k3' })] },
        { tools: [call('Browser', { action: 'click', ref: 2 })] },
        { tools: [call('Browser', { action: 'ask_user', message: 'Please sign in to the test site, then hand the browser back.' })] },
        { text: `Browser check: ${/CLICKED:hello k3/.test(ctx.lastResult) ? 'BROWSE-OK' : 'BROWSE-MISSING'} ${/handed the browser back/.test(ctx.lastResult) ? 'HANDBACK-OK' : 'HANDBACK-MISSING'}` },
      ][step];
    case 'planmode':
      return [
        { tools: [call('Write', { file_path: 'plan.txt', content: 'too early\n' })] }, // blocked: plan mode
        { tools: [call('ExitPlanMode', { plan: '1. Write plan.txt\n2. Check it' })] },
        { tools: [call('Write', { file_path: 'plan.txt', content: 'planned\n' })] },
        { text: `PLAN-DONE ${ctx.lastResult.includes('approved') ? '' : ''}` },
      ][step];
    case 'planreject':
      return [{ tools: [call('ExitPlanMode', { plan: 'A first plan' })] }, { text: ctx.lastResult.includes('not approved') ? `PLAN-REVISE ${ctx.lastResult.includes('use tabs') ? 'FEEDBACK-SEEN' : ''}` : 'PLAN-WRONG' }][step];
    case 'loop':
      // the same read, forever
      return { tools: [call('Read', { file_path: 'same.txt' })] };
    case 'opentodo':
      return [
        { tools: [call('TodoWrite', { todos: [{ content: 'Write it', status: 'completed' }, { content: 'Test it', status: 'pending' }] })] },
        { text: 'All done, I think.' },
        { tools: [call('TodoWrite', { todos: [{ content: 'Write it', status: 'completed' }, { content: 'Test it', status: 'completed' }] })] },
        { text: `TODO-FINISHED ${/todo list still has open items/.test(JSON.stringify(ctx.messages || '')) ? 'NUDGED' : ''}` },
      ][step];
    case 'longcmd':
      return [
        { tools: [call('Bash', { command: 'node -e "setTimeout(() => {}, 30000)"', description: 'Wait a long time' })] },
        { text: `AFTER-CANCEL ${ctx.lastResult.includes('stopped this Bash call') ? 'CANCEL-SEEN' : 'CANCEL-MISSING'}` },
      ][step];
    case 'cmds': {
      // "#scenario:cmds a ;; b": run each command in its own turn, then report every result
      const cmds = ctx.first.replace(/^[\s\S]*?#scenario:cmds\s*/, '').split(' ;; ');
      if (step < cmds.length) return { tools: [call('Bash', { command: cmds[step] })] };
      return { text: `RESULTS:\n${ctx.allResults.join('\n---\n')}` };
    }
    case 'tool': {
      // "#scenario:tool Name {json}": one call, then report the result
      const m = /^#scenario:tool\s+(\S+)\s+([\s\S]*)$/.exec(ctx.first);
      if (step === 0) return { tools: [call(m[1], JSON.parse(m[2]))] };
      return { text: `RESULT: ${ctx.lastResult}` };
    }
    case 'stophook':
      return [{ text: 'first answer' }, { text: `SECOND ${/\[Stop hook\] keep going please/.test(JSON.stringify(ctx.messages)) ? 'STOP-HOOK-SEEN' : ''}` }][step] || { text: 'third' };
    case 'echoctx':
      return { text: `CTX: ${JSON.stringify(ctx.messages).includes('HOOK-CONTEXT-MARKER') ? 'SEEN' : 'MISSING'} ${JSON.stringify(ctx.messages).includes('SESSION-START-MARKER') ? 'START-SEEN' : 'START-MISSING'}` };
    case 'keepstate': {
      // Before compaction: a todo, a new file, a read, then filler until the context fills.
      if (!ctx.compacted) {
        return [
          { tools: [call('TodoWrite', { todos: [{ content: 'Fix greeting', status: 'in_progress', activeForm: 'Fixing greeting' }] }), call('Write', { file_path: 'kept.txt', content: 'hello world\n' })] },
          { tools: [call('Read', { file_path: 'kept.txt' })] },
          { tools: [call('LS', {})] },
          { tools: [call('LS', {})] },
          { tools: [call('LS', {})] },
        ][step];
      }
      // After: edit the file straight away (no Read), then report what the summary carried.
      if (step === 0) return { tools: [call('Edit', { file_path: 'kept.txt', old_string: 'hello', new_string: 'goodbye' }), call('TodoWrite', { todos: [{ content: 'Fix greeting', status: 'completed', activeForm: 'Fixing greeting' }] })] };
      const f = ctx.first;
      return { text: `KEEP files=${/Files changed in this session so far:[\s\S]*kept\.txt/.test(f)} todo=${f.includes('[in_progress] Fix greeting')} content=${f.includes('hello world')} edit=${/Edited [^"]*kept\.txt/.test(JSON.stringify(ctx.allResults))}` };
    }
    // ---- batch 4: subagent tasks
    case 'bgnotice':
      return [
        { tools: [call('Task', { description: 'Quick helper', prompt: '#scenario:childquick go', run_in_background: true })] },
        { tools: [call('Bash', { command: 'node -e "setTimeout(()=>{},900)"' })] },
        { text: `NOTICE ${/task-notification[\s\S]*QUICK-RESULT/.test(JSON.stringify(ctx.messages))}` },
      ][step];
    case 'bgend':
      return [{ tools: [call('Task', { description: 'Slow helper', prompt: '#scenario:childslow go', run_in_background: true })] }, { text: 'STARTED' }, { text: `WOKE ${/task-notification[\s\S]*SLOW-RESULT/.test(JSON.stringify(ctx.messages))}` }][step];
    case 'bgwait': {
      const id = (/task-\d+/.exec([].concat(ctx.allResults).join('\n')) || [])[0];
      return [
        { tools: [call('Task', { description: 'Slow helper', prompt: '#scenario:childslow go', run_in_background: true })] },
        { tools: [call('TaskOutput', { task_id: id, timeout_ms: 20000 })] },
        { text: `OUT ${ctx.lastResult.includes('SLOW-RESULT')} ${ctx.lastResult.includes(': completed')}` },
      ][step];
    }
    case 'bgstop': {
      const id = (/task-\d+/.exec([].concat(ctx.allResults).join('\n')) || [])[0];
      return [
        { tools: [call('Task', { description: 'Long helper', prompt: '#scenario:childlong go', run_in_background: true })] },
        { tools: [call('TaskStop', { task_id: id })] },
        { text: `STOP ${ctx.lastResult}` },
      ][step];
    }
    case 'sendmsg': {
      const id = (/subagent (task-\d+)/.exec([].concat(ctx.allResults).join('\n')) || [])[1];
      return [
        { tools: [call('Task', { description: 'Echo helper', prompt: '#scenario:childecho first question' })] },
        { tools: [call('SendMessage', { to: id, message: 'second question' })] },
        { tools: [call('TaskOutput', { task_id: id, timeout_ms: 20000 })] },
        { text: `SEND ${ctx.lastResult.includes('ECHO2 saw:true')}` },
      ][step];
    }
    case 'shareedit':
      return [
        { tools: [call('Write', { file_path: 'shared.txt', content: 'one\n' })] },
        { tools: [call('Task', { description: 'Edit helper', prompt: '#scenario:childedit go' })] },
        { text: `SHARE ${ctx.lastResult}` },
      ][step];
    case 'defagent':
      return [{ tools: [call('Task', { description: 'Restricted helper', prompt: '#scenario:childquick go', subagent_type: 'restricted' })] }, { text: 'DEF-DONE' }][step];
    case 'childquick':
      return [{ text: 'QUICK-RESULT' }][step];
    case 'childslow':
      return [{ tools: [call('Bash', { command: 'node -e "setTimeout(()=>{},500)"' })] }, { text: 'SLOW-RESULT' }][step];
    case 'childlong':
      return [{ tools: [call('Bash', { command: 'node -e "setTimeout(()=>{},20000)"' })] }, { text: 'LONG-DONE' }][step];
    case 'childecho':
      return [{ text: 'ECHO1' }, { text: `ECHO2 saw:${JSON.stringify(ctx.messages).includes('second question')}` }][step];
    case 'childedit':
      return [
        { tools: [call('Read', { file_path: 'shared.txt' })] },
        { tools: [call('Edit', { file_path: 'shared.txt', old_string: 'one', new_string: 'two' })] },
        { text: `CHILD-SAW-NOTE ${/main agent also changed this file/.test(ctx.lastResult)}` },
      ][step];
    case 'cdpersist':
      return [
        { tools: [call('Bash', { command: 'mkdir -p sub/deeper && cd sub' })] },
        { tools: [call('Bash', { command: 'cd deeper && pwd' })] },
        { tools: [call('Bash', { command: 'pwd' })] },
        { text: `CWD ${ctx.lastResult.trim()}` },
      ][step];
    case 'multiedit':
      return [
        { tools: [call('Write', { file_path: 'm.txt', content: 'alpha\nbeta\ngamma\n' })] },
        { tools: [call('MultiEdit', { file_path: 'm.txt', edits: [{ old_string: 'alpha', new_string: 'ALPHA' }, { old_string: 'beta', new_string: 'BETA' }] })] },
        { tools: [call('MultiEdit', { file_path: 'm.txt', edits: [{ old_string: 'ALPHA', new_string: 'x' }, { old_string: 'missing', new_string: 'y' }] })] },
        { tools: [call('MultiEdit', { file_path: 'new/made.txt', edits: [{ old_string: '', new_string: 'one two' }, { old_string: 'two', new_string: 'three' }] })] },
        { text: `ME ${ctx.allResults.join(' | ')}` },
      ][step];
    case 'notebook': {
      const nb = { cells: [{ cell_type: 'code', id: 'c1', metadata: {}, source: ['print(1)\n'], execution_count: 3, outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }] }, { cell_type: 'markdown', id: 'c2', metadata: {}, source: ['# Old'] }], metadata: { kernelspec: { language: 'python' } }, nbformat: 4, nbformat_minor: 5 };
      return [
        { tools: [call('Write', { file_path: 'nb.ipynb', content: JSON.stringify(nb, null, 1) + '\n' })] },
        { tools: [call('Read', { file_path: 'nb.ipynb' })] },
        { tools: [call('NotebookEdit', { notebook_path: 'nb.ipynb', cell_id: 'c1', new_source: 'print(2)\nprint(3)' })] },
        { tools: [call('NotebookEdit', { notebook_path: 'nb.ipynb', cell_id: 'c1', edit_mode: 'insert', cell_type: 'markdown', new_source: '## Inserted' })] },
        { tools: [call('NotebookEdit', { notebook_path: 'nb.ipynb', cell_id: 'c2', edit_mode: 'delete' })] },
        { tools: [call('NotebookEdit', { notebook_path: 'nb.ipynb', cell_id: 'nope', new_source: 'x' })] },
        { text: `NB ${ctx.allResults.join(' | ')}` },
      ][step];
    }
    case 'lspedit':
      return [
        { tools: [call('Write', { file_path: 'code.mock', content: 'def helper\ncall helper\n' })] },
        { tools: [call('LSP', { operation: 'goToDefinition', file_path: 'code.mock', line: 2, symbol: 'helper' })] },
        { tools: [call('Edit', { file_path: 'code.mock', old_string: 'call helper', new_string: 'call helper BAD' })] },
        { text: `LSP ${ctx.allResults.join(' | ')} TOOLS ${JSON.stringify(ctx.sys).includes('LSP') ? 'y' : 'n'}` },
      ][step];
    case 'wtiso':
      return [
        { tools: [call('Task', { description: 'Isolated writer', prompt: '#scenario:childwt go', isolation: 'worktree' })] },
        { tools: [call('Task', { description: 'Isolated reader', prompt: '#scenario:childquick go', isolation: 'worktree' })] },
        { text: `WT ${ctx.allResults.join(' || ')}` },
      ][step];
    case 'childwt':
      return [
        { tools: [call('Write', { file_path: 'wt-file.txt', content: 'from the worktree\n' })] },
        { tools: [call('Bash', { command: 'git add -A && git commit -qm "worktree work" && pwd' })] },
        { text: `CHILD-WT ${ctx.lastResult.trim()}` },
      ][step];
    // Shared workspace runs: one that writes files over two workflow steps, and one that tries to get out.
    case 'team':
      return [
        { text: 'Writing the plan.', tools: [call('Write', { file_path: 'docs/plan.md', content: '# Plan\n\n- First step\n' })] },
        { text: 'PLAN-WRITTEN' },
        { tools: [call('Edit', { file_path: 'docs/plan.md', old_string: '- First step', new_string: '- First step\n- Second step' }), call('Write', { file_path: 'notes.txt', content: 'reviewed\n' })] },
        { text: `PLAN-REVIEWED by: ${(/ asked for this[^.]*\./.exec(ctx.sys) || [''])[0]}` },
      ][step];
    case 'escape':
      return [
        { tools: [
          call('Read', { file_path: '../workspace.db' }), call('Read', { file_path: ctx.host ? 'C:/Windows/win.ini' : '' }), call('Read', { file_path: '/etc/passwd' }), call('Write', { file_path: '../escaped.txt', content: 'x' }),
          call('Glob', { pattern: '../*' }), call('Glob', { pattern: '.{.,}/*' }), call('Grep', { pattern: '.', path: '..', output_mode: 'content' }), call('Grep', { pattern: '[0-9a-f]{64}', glob: '.{.,}/*', output_mode: 'content' }),
          call('LS', { path: '..' }), call('Bash', { command: 'cat ../secret.key' }), call('WebFetch', { url: 'http://169.254.169.254/', prompt: 'x' }), call('Task', { description: 'x', prompt: 'x' }), call('Read', { file_path: 'evil-link/secret.key' }),
        ] },
        { text: `ESCAPE-RESULTS ${JSON.stringify(ctx.allResults)}` },
      ][step];
    case 'repaired':
      return [{ text: 'first' }, { text: `REPAIRED ${ctx.lastResult.includes('did not finish') ? 'RESULT-SEEN' : 'RESULT-MISSING'}` }][step];
    default:
      return [{ text: `Hello! I am a mock model. You said: ${ctx.first.slice(0, 80)}` }][step] || { text: 'Done.' };
  }
}

function plan(body, api) {
  const messages = body.messages || [];
  const sys = api === 'anthropic' ? JSON.stringify(body.system || '') : String((messages[0] && messages[0].content) || '');
  if (/summarize software engineering sessions/.test(sys)) {
    const tag = (/#scenario:(\w+)/.exec(JSON.stringify(messages)) || [])[0] || '';
    const focus = (/The user asked this summary to focus on: ([^"\\]*)/.exec(JSON.stringify(messages)) || [])[1];
    return { text: `SUMMARY-MARKER: the user asked for things (${tag}); work is in progress.${focus ? ` FOCUS=${focus}` : ''}` };
  }
  if (/answer a quick side question/.test(sys)) {
    const t = JSON.stringify(messages);
    return { text: `BTW-ANSWER: ${(/Side question: ([^"\\]*)/.exec(t) || [])[1] || ''}${/conversation-so-far/.test(t) ? ' (with context)' : ''}` };
  }
  if (/You name chat sessions/.test(sys)) {
    const t = JSON.stringify(messages);
    return { text: /showcase/.test(t) ? 'Greeting Module Build' : /browse/.test(t) ? 'Browser Form Check' : 'Mock Session Title' };
  }
  // The model health check's tool probe: answered with the call, unless the model is 'mock-notools'.
  if (/You are testing tool calling/.test(sys)) return body.model === 'mock-notools' ? { text: 'I cannot use tools.' } : { tools: [call('report_number', { n: 7 })] };
  // The model filter's canary: answered by running the program, or wrongly when state.canary = 'fail'.
  if (/You trace code exactly/.test(sys)) {
    const program = firstUserText(messages.filter((m) => m.role !== 'system'), api).split('\n\n').slice(1).join('\n\n');
    return { text: (body.__state || {}).canary === 'fail' ? '1,2,3|4|5|b10a2' : require('../electron/agent/guard/canary').evaluate(program) };
  }
  const first = firstUserText(messages.filter((m) => m.role !== 'system'), api);
  const scenario = (/#scenario:(\w+)/.exec(first) || [])[1] || 'default';
  const step = messages.filter((m) => m.role === 'assistant').length;
  const ctx = { sys, host: body.__host, first, messages, allResults: allToolResultTexts(messages, api), lastResult: lastToolResultText(messages, api) || '', images: countImages(messages), compacted: /compacted to save context/.test(first) };
  return script(scenario, scenario === 'compact' && ctx.compacted ? 2 : step, ctx) || { text: 'Done (script exhausted).' };
}

function chunks(s, n = 12) {
  const out = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out.length ? out : [''];
}

function writeOpenAI(res, p, model, usageInput, out = 42) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const id = `chatcmpl-${Date.now()}`;
  const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  send({ role: 'assistant', content: '' });
  if (p.thinking) for (const c of chunks(p.thinking)) send({ reasoning_content: c });
  if (p.text) for (const c of chunks(p.text)) send({ content: c });
  (p.tools || []).forEach((t, index) => {
    send({ tool_calls: [{ index, id: t.id.replace('toolu', 'call'), type: 'function', function: { name: t.name, arguments: '' } }] });
    for (const c of chunks(JSON.stringify(t.input), 7)) send({ tool_calls: [{ index, function: { arguments: c } }] });
  });
  send({}, p.tools && p.tools.length ? 'tool_calls' : 'stop');
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [], usage: { prompt_tokens: usageInput, completion_tokens: out, total_tokens: usageInput + out } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeAnthropic(res, p, model, usageInput, out = 42) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', { message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: usageInput, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  let index = 0;
  if (p.thinking) {
    ev('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
    for (const c of chunks(p.thinking)) ev('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: c } });
    ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'mocksig' } });
    ev('content_block_stop', { index });
    index++;
  }
  if (p.text) {
    ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
    for (const c of chunks(p.text)) ev('content_block_delta', { index, delta: { type: 'text_delta', text: c } });
    ev('content_block_stop', { index });
    index++;
  }
  for (const t of p.tools || []) {
    ev('content_block_start', { index, content_block: { type: 'tool_use', id: t.id, name: t.name, input: {} } });
    for (const c of chunks(JSON.stringify(t.input), 7)) ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: c } });
    ev('content_block_stop', { index });
    index++;
  }
  ev('message_delta', { delta: { stop_reason: p.tools && p.tools.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: out } });
  ev('message_stop', {});
  res.end();
}

function startMockServer({ port = 0, usageInput = 1000 } = {}) {
  const requests = [];
  const state = { usageInput };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = req.url.split('?')[0];
      let body = {};
      try {
        body = raw && /json/.test(req.headers['content-type'] || '') ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      requests.push({ method: req.method, url, headers: req.headers, body, rawLength: raw.length });
      if (body && typeof body === 'object') Object.defineProperties(body, { __host: { value: req.headers.host, enumerable: false }, __state: { value: state, enumerable: false } });
      // state.serveAs = the model name replies claim; state.outTokens = the output tokens they report.
      const model = state.serveAs || body.model;
      const json = (code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.method === 'GET' && url === '/page') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<!doctype html><title>Kuro Code test page</title><body style="font:16px sans-serif;padding:24px"><h1>Test form</h1><input id="name" placeholder="Your name"> <button onclick="document.getElementById(\'out\').textContent=\'CLICKED:\'+document.getElementById(\'name\').value">Press me</button><p id="out"></p></body>');
      }
      if (req.method === 'POST' && url === '/__control') {
        Object.assign(state, body);
        return json(200, { ok: true });
      }
      if (req.method === 'GET' && /\/models$/.test(url)) {
        if (req.headers['anthropic-version']) return json(200, { data: [{ id: 'claude-mock-1', type: 'model', display_name: 'Mock', created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: 'claude-mock-1', last_id: 'claude-mock-1' });
        return json(200, { object: 'list', data: [{ id: 'mock-model-a', object: 'model' }, { id: 'mock-model-b', object: 'model' }] });
      }
      // state.failNext = N: the next N model calls start streaming, then break off with an error
      // event and no status code, the way some providers report a temporary outage.
      if (req.method === 'POST' && /\/(chat\/completions|v1\/messages)$/.test(url) && state.failNext > 0 && !/You name chat sessions/.test(raw)) {
        state.failNext--;
        const message = 'The stream was interrupted by a temporary service issue. Please retry your request.';
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (/messages$/.test(url)) res.end(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message } })}\n\n`);
        else res.end(`data: ${JSON.stringify({ error: { message, type: 'server_error' } })}\n\n`);
        return;
      }
      if (req.method === 'POST' && /\/(chat\/completions|v1\/messages)$/.test(url) && state.failModel && body.model === state.failModel && !/You name chat sessions/.test(raw)) {
        state.failedCalls = (state.failedCalls || 0) + 1;
        return json(503, { error: { message: '503 The service is busy and the admission queue is full. Please retry shortly.', type: 'server_error' } });
      }
      // state.maxBody = N: model calls with a body over N bytes get a 413, like a gateway with a size cap.
      if (req.method === 'POST' && /\/(chat\/completions|v1\/messages)$/.test(url) && state.maxBody && raw.length > state.maxBody) {
        state.rejected = (state.rejected || 0) + 1;
        return json(413, { error: { message: '413 Request payload exceeds the maximum allowed size. Reduce message size or attached media and try again.', type: 'invalid_request_error' } });
      }
      if (req.method === 'POST' && /\/(chat\/completions|v1\/messages)$/.test(url) && /#scenario:slow/.test(raw) && !/user sent this while you were working|You name chat sessions|quick side question/.test(raw)) {
        state.slowCalls = (state.slowCalls || 0) + 1;
        return setTimeout(() => (/messages$/.test(url) ? writeAnthropic : writeOpenAI)(res, { text: 'SLOW-DONE' }, body.model, state.usageInput), state.slowMs || 4000);
      }
      if (req.method === 'POST' && /\/chat\/completions$/.test(url)) {
        if (req.headers.authorization === 'Bearer bad-key') return json(401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } });
        return setTimeout(() => writeOpenAI(res, plan(body, 'openai'), model, state.usageInput, state.outTokens), state.delayMs || 0);
      }
      if (req.method === 'POST' && /\/v1\/messages$/.test(url)) {
        if (req.headers['x-api-key'] === 'bad-key' || req.headers.authorization === 'Bearer bad-key') return json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
        return setTimeout(() => writeAnthropic(res, plan(body, 'anthropic'), model, state.usageInput, state.outTokens), state.delayMs || 0);
      }
      if (req.method === 'POST' && /\/audio\/transcriptions$/.test(url)) return json(200, { text: 'transcribed hello from the microphone' });
      if (req.method === 'POST' && /\/audio\/speech$/.test(url)) {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        return res.end(Buffer.from('ID3mockmp3'));
      }
      json(404, { error: { message: `mock: no route ${req.method} ${url}` } });
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const { port: p } = server.address();
      resolve({ url: `http://127.0.0.1:${p}`, port: p, requests, state, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

module.exports = { startMockServer };

if (require.main === module) {
  startMockServer({ port: Number(process.env.PORT) || 4517 }).then((s) => console.log(`Mock LLM server listening on ${s.url}`));
}
