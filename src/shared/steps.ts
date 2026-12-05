import type { ToolPart } from './types';

/**
 * How the chat shows the steps of a reply: what kind of action a tool call is (which picks
 * its icon), what to call it, and how much of a long output to draw at first.
 *
 * Engines name their tools differently (`bash`, `Bash`, `shell`; `read`, `Read`, `view`), so
 * this goes by the name alone and falls back to a generic tool. It decides only how a step
 * looks, never what it does.
 *
 * This file must stay free of `vscode` and Node imports.
 */

export type StepKind = 'think' | 'read' | 'search' | 'run' | 'edit' | 'web' | 'agent' | 'todo' | 'mcp' | 'tool';

/** `mcp__server__tool` (Claude Code) or `server › tool` (Codex): a tool that comes from an MCP server. */
const MCP = /^mcp__(.+?)__(.+)$/;

export function stepKind(tool: string, startsAgent = false): StepKind {
  if (startsAgent) return 'agent';
  if (MCP.test(tool) || tool.includes(' › ')) return 'mcp';
  const n = tool.toLowerCase().replace(/[\s-]+/g, '_');
  if (/^(task|agent|subagent|spawn_agent|wait|wait_agent|close_agent|send_input|resume_agent)$/.test(n)) return 'agent';
  if (/^(web|fetch|browse|http)/.test(n)) return 'web';
  if (/^(bash|shell|exec|execute|command|run|terminal|powershell|cmd$|kill)/.test(n) || n.includes('shell')) return 'run';
  if (/^(edit|write|multi_?edit|patch|apply_patch|str_replace|create|notebook_?edit|file_change)/.test(n)) return 'edit';
  if (/^(read|view|cat$|ls$|list|notebook_?read|open)/.test(n)) return 'read';
  if (/^(grep|glob|search|find|code_?search|tool_?search|rg$)/.test(n)) return 'search';
  if (/todo|plan/.test(n)) return 'todo';
  return 'tool';
}

/** The name shown for a tool: `bash` → `Bash`, `web_search` → `Web search`, `mcp__docs__find` → `docs › find`. */
export function stepLabel(tool: string): string {
  const mcp = MCP.exec(tool);
  if (mcp) return `${mcp[1]} › ${mcp[2]}`;
  if (!tool) return 'Tool';
  // A name with capitals of its own (`TodoWrite`, `WebFetch`) is left as the engine wrote it.
  if (/[A-Z]/.test(tool) || tool.includes(' ')) return tool;
  const words = tool.replace(/_+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The command a `run` step executed, when its input says. */
export function stepCommand(input: unknown): string | undefined {
  if (typeof input === 'string') return input.trim() || undefined;
  if (!input || typeof input !== 'object') return undefined;
  const i = input as Record<string, unknown>;
  const c = i.command ?? i.cmd ?? i.script;
  if (typeof c === 'string') return c.trim() || undefined;
  if (Array.isArray(c) && c.every((x) => typeof x === 'string')) return c.join(' ');
  return undefined;
}

/** `0.4s`, `4.1s`, `38s`, `3m 31s`: how long a step took, or undefined when its times are not known. */
export function stepDuration(part: Pick<ToolPart, 'startedAt' | 'endedAt'>): string | undefined {
  if (!part.startedAt || !part.endedAt || part.endedAt < part.startedAt) return undefined;
  const ms = part.endedAt - part.startedAt;
  if (ms < 100) return undefined;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Lines of an output drawn before "Show all": enough to read, cheap to draw. */
export const OUTPUT_PREVIEW_LINES = 200;

/**
 * The first lines of a long text. Opening a step with a 5,000-line log should not make the
 * chat stall; the rest is one click away.
 */
export function previewLines(text: string, max = OUTPUT_PREVIEW_LINES): { head: string; total: number; hidden: number } {
  let total = 1;
  let cut = -1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (total === max) cut = i;
    total++;
  }
  if (cut === -1 || total <= max) return { head: text, total, hidden: 0 };
  return { head: text.slice(0, cut), total, hidden: total - max };
}

/**
 * The most of one tool output that is kept (about 7,000 lines). An output is saved with its
 * conversation and sent to the chat view, so a command that prints without end must not be
 * kept whole. What was left out is said in the text.
 */
export const MAX_TOOL_OUTPUT = 500_000;

export function clipOutput(text: string, max = MAX_TOOL_OUTPUT): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${(text.length - max).toLocaleString('en-US')} more characters were not kept)` : text;
}
