#!/usr/bin/env node
'use strict';
// k3: run Kuro Code's agent from a terminal, a script or CI.  `k3 --help` for the options.
const { run, MODES, ENV_KEYS } = require('./headless');

const HELP = `Kuro Code, headless

Usage:
  k3 -p "prompt" [options]
  some-command | k3 -p "what does this output mean?"

Options:
  -p, --print <prompt>          Run once and print the result. Piped input is added to the prompt.
  --cwd <folder>                Project folder (default: the current folder)
  --provider <id>               anthropic, openai, openrouter, gemini, ... (default: the app's)
  --model <id>                  Model (default: the app's)
  --effort <level>              light, medium, high or max
  --permission-mode <mode>      ${MODES.join(', ')} (default ask: steps that need approval are refused)
  --allowedTools <rules>        Allow these without asking, e.g. "Edit,Bash(npm test:*)"
  --disallowedTools <rules>     Never allow these
  --max-turns <n>               Stop after n model calls
  --append-system-prompt <text> Extra instructions for this run
  --output-format <format>      text (default), json, or stream-json (one event per line)
  --resume <session-id>         Continue a saved session
  -c, --continue                Continue the latest session in this folder
  --no-save                     Do not save the session (it is listed in the app otherwise)
  --no-mcp                      Do not start MCP servers
  --no-subagents                Do all the work in one agent
  --base-url <url>              Override the provider's API address
  -h, --help                    Show this help

API keys come from the app on this computer when it can read them, or from the environment:
${Object.entries(ENV_KEYS).map(([p, v]) => `  ${p.padEnd(11)} ${v.join(' or ')}`).join('\n')}

Exit codes: 0 done, 1 the run failed, 2 bad arguments.`;

function parse(argv) {
  const o = { outputFormat: 'text' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, null];
    const val = () => {
      if (inline != null) return inline;
      if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
      return argv[++i];
    };
    switch (flag) {
      case '-h':
      case '--help':
        o.help = true;
        break;
      case '-p':
      case '--print':
        o.print = true;
        if (inline != null) o.prompt = inline;
        else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) o.prompt = argv[++i];
        break;
      case '--cwd':
        o.cwd = val();
        break;
      case '--provider':
        o.provider = val();
        break;
      case '--model':
        o.model = val();
        break;
      case '--effort':
        o.effort = val();
        break;
      case '--permission-mode':
        o.permissionMode = val();
        break;
      case '--allowedTools':
      case '--allowed-tools':
        o.allowedTools = val();
        break;
      case '--disallowedTools':
      case '--disallowed-tools':
        o.disallowedTools = val();
        break;
      case '--max-turns':
        o.maxTurns = Number(val());
        if (!(o.maxTurns > 0)) throw new Error('--max-turns needs a positive number');
        break;
      case '--append-system-prompt':
        o.appendSystemPrompt = val();
        break;
      case '--output-format':
        o.outputFormat = val();
        if (!['text', 'json', 'stream-json'].includes(o.outputFormat)) throw new Error('--output-format must be text, json or stream-json');
        break;
      case '--resume':
        o.resume = val();
        break;
      case '-c':
      case '--continue':
        o.continue = true;
        break;
      case '--no-save':
        o.save = false;
        break;
      case '--no-subagents':
        o.subagents = false;
        break;
      case '--no-mcp':
        o.mcp = false;
        break;
      case '--base-url':
        o.baseURL = val();
        break;
      default:
        if (!a.startsWith('-') && o.print && o.prompt == null) o.prompt = a;
        else throw new Error(`Unknown option ${a}. See k3 --help.`);
    }
  }
  return o;
}

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (data += d));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

async function main(argv = process.argv.slice(2), io = { out: process.stdout, err: process.stderr, stdin: readStdin }) {
  let o;
  try {
    o = parse(argv);
  } catch (e) {
    io.err.write(`k3: ${e.message}\n`);
    return 2;
  }
  if (o.help || !o.print) {
    (o.help ? io.out : io.err).write(`${HELP}\n`);
    return o.help ? 0 : 2;
  }
  const piped = await io.stdin();
  const prompt = [o.prompt, piped && piped.trim() ? `<stdin>\n${piped.trim()}\n</stdin>` : ''].filter(Boolean).join('\n\n');
  if (!prompt.trim()) {
    io.err.write('k3: give a prompt after -p, or pipe one in.\n');
    return 2;
  }
  const ac = new AbortController();
  const onSig = () => ac.abort();
  process.once('SIGINT', onSig);
  const onEvent =
    o.outputFormat === 'stream-json'
      ? (e) => io.out.write(`${JSON.stringify(e)}\n`)
      : (e) => {
          // Plain text and json: say what the agent is doing on stderr, so stdout holds only the answer.
          if (e.type === 'tool_start' && e.summary) io.err.write(`· ${e.name} ${String(e.summary).slice(0, 120)}\n`);
          if (e.type === 'notice' && e.level && e.level !== 'info') io.err.write(`! ${e.text}\n`);
        };
  let r;
  try {
    r = await run({ ...o, prompt, signal: ac.signal, onEvent });
  } catch (e) {
    io.err.write(`k3: ${e.message}\n`);
    return 1;
  } finally {
    process.removeListener('SIGINT', onSig);
  }
  if (o.outputFormat !== 'text') io.out.write(`${JSON.stringify({ type: 'result', ...r })}\n`);
  else {
    if (r.result) io.out.write(`${r.result.trim()}\n`);
    for (const n of r.filter ? r.filter.notes : []) io.err.write(`! Model filter: ${n}\n`);
    if (r.error) io.err.write(`k3: ${r.error}\n`);
  }
  return r.isError ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
    // MCP and language servers are closed; give stdout a moment to flush, then leave.
    setTimeout(() => process.exit(code), 50);
  });
}

module.exports = { main, parse, HELP };
