// Kuro Code SDK example: run the agent from Node.js and watch what it does.
//   node examples/sdk/basic.js /path/to/project
// Uses the provider, model and API key saved in the Kuro Code app on this computer, or the
// environment (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...).
const { query } = require('../../sdk');

(async () => {
  const cwd = process.argv[2] || process.cwd();
  const events = query({
    prompt: 'Find the TODO comments in this project and list them by file.',
    options: {
      cwd,
      permissionMode: 'plan', // read-only
      maxTurns: 30,
      save: false,
      // Decide each step that would need approval. Here: allow read-only shell commands only.
      canUseTool: async ({ toolName, input }) => (toolName === 'Bash' && /^(git (status|log|diff)|ls|dir)\b/.test(input.command) ? { decision: 'allow' } : { decision: 'deny', message: 'Read-only run.' }),
    },
  });
  for await (const e of events) {
    if (e.type === 'tool_start') console.error(`· ${e.name} ${e.summary || ''}`);
    if (e.type === 'result') {
      if (e.isError) {
        console.error(e.error || 'Failed');
        process.exitCode = 1;
      } else console.log(e.result);
    }
  }
})();
