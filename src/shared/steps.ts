import { vaultStep } from './vault';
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
  // OpenHub's saved-secrets tool, under each engine's naming: a web request, with its site and secret as the target.
  if (/openhub_request$/.test(tool)) return 'web';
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

/** `0.4s`, `4.1s`, `38s`, `3m 31s`: a step's time, or undefined when it is too short to say. */
export function formatStepMs(ms: number): string | undefined {
  if (!(ms >= 100)) return undefined;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** How long a step took, or undefined when its times are not known. */
export function stepDuration(part: Pick<ToolPart, 'startedAt' | 'endedAt'>): string | undefined {
  if (!part.startedAt || !part.endedAt || part.endedAt < part.startedAt) return undefined;
  return formatStepMs(part.endedAt - part.startedAt);
}

export type StepState = 'running' | 'done' | 'failed';

/**
 * A file's path as the chat shows it: relative to the project folder when it is inside it,
 * otherwise the file with the folder it is in. Never the whole absolute path (that goes
 * into the tooltip). Works for `/` and `\` alike.
 */
export function shortPath(path: string, folder?: string): string {
  const p = path.replace(/\\/g, '/');
  const f = (folder ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  // Windows paths differ in the case of the drive letter from one tool to the next.
  const same = /^[A-Za-z]:\//.test(f) ? p.toLowerCase().startsWith(`${f.toLowerCase()}/`) : p.startsWith(`${f}/`);
  if (f && same) return p.slice(f.length + 1) || p;
  if (!/^(\/|~|[A-Za-z]:\/)/.test(p)) return p.replace(/^\.\//, '');
  return p.split('/').filter(Boolean).slice(-2).join('/');
}

const PATH_KEYS = ['filePath', 'file_path', 'path', 'file', 'filename', 'notebook_path', 'target_file'];

/** The file a read or an edit is about, when its input says. */
function stepFile(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  for (const key of PATH_KEYS) {
    const v = (input as Record<string, unknown>)[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

export interface StepTarget {
  /** What the line shows after the verb: a short path, a command, a pattern, an address. */
  text: string;
  /** The same thing in full, for the tooltip. */
  full: string;
  /** The few letters that stand for it in a folded group: the file's name, the command. */
  name: string;
  mono: boolean;
}

/** What a step acted on, in the form the chat shows it. */
export function stepTarget(part: Pick<ToolPart, 'title' | 'input'>, kind: StepKind, folder?: string): StepTarget {
  const title = (part.title ?? '').trim();
  if (kind === 'read' || kind === 'edit') {
    const file = stepFile(part.input) ?? (/^(\/|~|[A-Za-z]:[\\/])|^[^\s]+[\\/][^\s]+$/.test(title) ? title : undefined);
    if (file) {
      const text = shortPath(file, folder);
      return { text, full: file, name: text.split('/').pop() || text, mono: true };
    }
    return { text: title, full: title, name: title, mono: true };
  }
  if (kind === 'run') {
    const command = stepCommand(part.input) ?? title;
    const line = command.split('\n')[0].trim();
    return { text: line, full: command, name: line, mono: true };
  }
  if (kind === 'web' && typeof (part.input as { secret?: unknown } | undefined)?.secret === 'string') {
    const v = vaultStep(part.input);
    if (v) return { text: v.target, full: v.target, name: v.target, mono: true };
  }
  if (kind === 'web') {
    const url = typeof (part.input as { url?: unknown } | undefined)?.url === 'string' ? ((part.input as { url: string }).url) : title;
    const text = url.replace(/^https?:\/\//, '');
    return { text, full: url, name: text, mono: true };
  }
  return { text: title, full: title, name: title, mono: kind === 'search' };
}

const WRITES = /^(write|create)/i;
const WEB_SEARCH = /search/i;

/**
 * What a step says it did, in plain words: "Read", "Ran a command", "Wrote". A running
 * step says what it is doing, a failed one that it failed. Tools the chat has no verb for
 * (MCP tools, agents, anything else) keep their name.
 */
export function stepPhrase(kind: StepKind, tool: string, state: StepState): string {
  const words = (done: string, running: string, failed: string) => (state === 'done' ? done : state === 'running' ? running : failed);
  switch (kind) {
    case 'read':
      return words('Read', 'Reading', 'Read failed');
    case 'search':
      return words('Searched', 'Searching', 'Search failed');
    case 'run':
      return words('Ran a command', 'Running a command', 'Command failed');
    case 'edit':
      return WRITES.test(tool) ? words('Wrote', 'Writing', 'Write failed') : words('Edited', 'Editing', 'Edit failed');
    case 'web':
      if (/openhub_request$/.test(tool)) return words('Used a saved secret', 'Using a saved secret', 'Saved-secret request failed');
      return WEB_SEARCH.test(tool) ? words('Searched the web', 'Searching the web', 'Web search failed') : words('Fetched', 'Fetching', 'Fetch failed');
    case 'todo':
      return words('Updated the to-do list', 'Updating the to-do list', 'To-do list update failed');
    default:
      return state === 'failed' ? `${stepLabel(tool)} failed` : stepLabel(tool);
  }
}

/** Whether finished steps of this kind fold into one line. Thinking and sub-agents never do. */
export function foldsTogether(kind: StepKind): boolean {
  return kind !== 'think' && kind !== 'agent';
}

/** The one line that stands for several finished steps of one kind: "Wrote 3 files", "Ran 2 commands". */
export function groupPhrase(kind: StepKind, tools: readonly string[], names: readonly string[]): string {
  const n = tools.length;
  const distinct = new Set(names).size;
  switch (kind) {
    case 'read':
      return distinct === n ? `Read ${n} files` : `Read ${n} times`;
    case 'search':
      return `Searched ${n} times`;
    case 'run':
      return `Ran ${n} commands`;
    case 'edit':
      if (distinct !== n) return `Made ${n} edits`;
      return tools.every((t) => WRITES.test(t)) ? `Wrote ${n} files` : `Edited ${n} files`;
    case 'web':
      return tools.every((t) => WEB_SEARCH.test(t)) ? `Searched the web ${n} times` : `Fetched ${n} pages`;
    case 'todo':
      return `Updated the to-do list ${n} times`;
    case 'mcp':
      return `Made ${n} MCP calls`;
    default:
      return `Made ${n} tool calls`;
  }
}

/** Lines of an output drawn before "N more lines": enough to see what came back without burying the reply. */
export const OUTPUT_PREVIEW_LINES = 10;

/**
 * The first lines of a long text. Opening a step with a 5,000-line log should neither stall the
 * chat nor push the reply off the screen; the rest is one click away.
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
