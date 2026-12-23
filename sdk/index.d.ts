// Types for the Kuro Code SDK (sdk/index.js).
export type PermissionMode = 'plan' | 'ask' | 'acceptEdits' | 'auto';

export interface RunOptions {
  /** Project folder. Default: process.cwd(). */
  cwd?: string;
  /** Provider id: anthropic, openai, openrouter, gemini, groq, deepseek, mistral, xai, together, ollama, lmstudio, custom. */
  provider?: string;
  model?: string;
  effort?: 'light' | 'medium' | 'high' | 'max';
  /** Default 'ask': steps that would need approval are refused (or decided by canUseTool). */
  permissionMode?: PermissionMode;
  /** Permission rules in Claude Code syntax, e.g. ["Edit", "Bash(npm test:*)"] or "Edit,Bash(npm test:*)". */
  allowedTools?: string[] | string;
  disallowedTools?: string[] | string;
  maxTurns?: number;
  appendSystemPrompt?: string;
  /** Continue a saved session by id. */
  resume?: string;
  /** Continue the latest session in cwd. */
  continue?: boolean;
  /** Save the session so the app lists it. Default true. */
  save?: boolean;
  /** Start the MCP servers configured in the app. Default true. */
  mcp?: boolean;
  apiKey?: string;
  baseURL?: string;
  /** Where Kuro Code keeps its settings and sessions. Default: the app's folder. */
  userDataDir?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  canUseTool?: (req: { toolName: string; input: unknown; reason?: string; risk?: unknown }) => Promise<{ decision: 'allow' | 'deny'; message?: string }> | { decision: 'allow' | 'deny'; message?: string };
}

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

export interface RunResult {
  result: string;
  sessionId: string | null;
  stopReason: string;
  turns: number;
  durationMs: number;
  usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  costUsd: number | null;
  isError: boolean;
  error?: string;
}

export function run(options: RunOptions & { prompt: string }): Promise<RunResult>;
export function query(args: { prompt: string; options?: RunOptions }): AsyncIterable<AgentEvent | (RunResult & { type: 'result' })>;
