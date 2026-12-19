/**
 * AI attribution on commits and pull requests ("Co-Authored-By: Claude …", "🤖 Generated with …").
 * With `opencodeHub.git.aiAttribution` off (the default) OpenHub keeps these lines out of what an
 * agent commits or opens from the chat. The patterns here are the one list: the matcher below uses
 * them, and the git hook OpenHub writes (`src/core/gitHooks.ts`) hands the same strings to
 * `grep -E -i`, so the two cannot drift. Every pattern is therefore written in the part of regex
 * syntax that POSIX extended regular expressions and JavaScript share: no `\b`, `\s`, `\d`,
 * lookarounds or lazy quantifiers; case is ignored by the caller (`i`, `grep -i`).
 */
import type { ChatMessage, ToolPart } from './types';

/** The instruction line every engine gets while attribution is off. */
export const ATTRIBUTION_INSTRUCTION = 'Do not add Co-Authored-By, Generated-with or any other AI attribution to commit messages or pull request text.';

export type AttributionMode = 'off' | 'on';

export function attributionMode(value: unknown): AttributionMode {
  return value === 'on' ? 'on' : 'off';
}

/** AI tools whose lines are removed. Lower case; one alternative of a regex group each. */
export const AI_TOOLS = ['claude', 'anthropic', 'codex', 'openai', 'chatgpt', 'opencode', 'copilot', 'cursor', 'gemini', 'google ai', 'sisyphus', 'aider', 'devin', 'windsurf', 'amp'] as const;

const TOOLS = `(${AI_TOOLS.join('|')})`;
/** Words that may follow a tool's name in a co-author's name: models, versions, "Code", "Agent", "[bot]". */
const NAME_WORD = '(ai|agent|assistant|bot|cli|code|chat|github|sonnet|opus|haiku|pro|flash|mini|max|nano|thinking|preview|turbo|gpt|[a-z]*-?[0-9][-0-9a-z.]*|\\([^)]*\\)|\\[bot\\])';
/** Mail domains of AI tools (any address there is not a person's commit identity). */
const AI_DOMAINS = '(anthropic\\.com|openai\\.com|opencode\\.ai|cursor\\.(com|sh)|anysphere\\.co|aider\\.chat|devin\\.ai|cognition\\.ai|windsurf\\.com|codeium\\.com|ampcode\\.com|sisyphuslabs\\.ai)';

/**
 * The lines that are removed. Order does not matter; each is tested on its own against one line.
 * - a Co-authored-by trailer whose name is an AI tool (with model words after it, never a person
 *   who happens to be called Claude or Devin: "Claude Monet" stays),
 * - a Co-authored-by trailer whose address is at an AI tool's domain, or GitHub's noreply address
 *   of an AI bot (Copilot, Gemini Code Assist, Codex, …),
 * - a "Generated with/by/using <tool>" line, with an emoji or other mark before it,
 * - Claude Code's `Claude-Session:` trailer.
 */
export const AI_LINE_PATTERNS: readonly string[] = [
  `^[ \t]*co-authored-by:[ \t]*(github[ \t]+)?${TOOLS}(-[a-z0-9-]+)?([ \t]+${NAME_WORD})*[ \t]*(<[^>]*>)?[ \t]*$`,
  `^[ \t]*co-authored-by:.*<[^>]*@([a-z0-9-]+\\.)*${AI_DOMAINS}>[ \t]*$`,
  `^[ \t]*co-authored-by:.*<[^>]*([0-9]+\\+)?${TOOLS}[-a-z0-9]*(\\[bot\\])?@users\\.noreply\\.github\\.com>[ \t]*$`,
  `^[^a-z0-9]*generated[ \t]+(with|by|using)[ \t]+(.*[^a-z0-9])?${TOOLS}([^a-z0-9].*)?$`,
  `^[ \t]*claude-session:`,
];

/** Examples for the "What counts as an AI line" sheet and the tests. */
export const AI_LINE_EXAMPLES = {
  removed: [
    'Co-Authored-By: Claude …  <noreply@anthropic.com>',
    'Co-authored-by: Codex <noreply@openai.com>',
    'Co-Authored-By: opencode <noreply@opencode.ai>',
    'Co-authored-by: Copilot … <…@users.noreply.github.com>',
    'Co-authored-by: Cursor · Gemini · Sisyphus …',
    '🤖 Generated with [Claude Code](…)',
    'Generated with opencode · Generated with Codex',
    'Claude-Session: …',
  ],
  kept: ['Co-authored-by: Priya Raman <priya@example.com>', 'Signed-off-by: …', 'Refs: #123'],
};

/**
 * The user's own patterns (`opencodeHub.git.attributionPatterns`) that can be used: valid in
 * JavaScript, not empty, and not matching an empty line (which would remove everything).
 */
export function usablePatterns(extra: readonly unknown[] | undefined): string[] {
  const out: string[] = [];
  for (const p of Array.isArray(extra) ? extra : []) {
    if (typeof p !== 'string' || !p.trim() || /[\r\n]/.test(p)) continue;
    try {
      const re = new RegExp(p, 'i');
      if (re.test('') || re.test(' ')) continue;
      out.push(p);
    } catch {
      /* not a regex: left out */
    }
  }
  return out;
}

/**
 * A user pattern as `grep -E` reads it: the JavaScript shorthands that POSIX lacks are spelled
 * out (`\d`, `\s`, `\w` and their capitals). Anything else is passed as written.
 */
export function posixPattern(p: string): string {
  return p
    .replace(/\\d/g, '[0-9]')
    .replace(/\\D/g, '[^0-9]')
    .replace(/\\s/g, '[ \t]')
    .replace(/\\S/g, '[^ \t]')
    .replace(/\\w/g, '[A-Za-z0-9_]')
    .replace(/\\W/g, '[^A-Za-z0-9_]');
}

function compiled(extra: readonly unknown[] | undefined): RegExp[] {
  return [...AI_LINE_PATTERNS, ...usablePatterns(extra)].map((p) => new RegExp(p, 'i'));
}

/** Whether one line (without its line break) is an AI attribution line. */
export function isAiLine(line: string, extra?: readonly unknown[]): boolean {
  const l = line.replace(/\r$/, '');
  return compiled(extra).some((re) => re.test(l));
}

/**
 * A commit message or pull request text without its AI lines, and the lines that were taken out.
 * Blank lines left at the end are removed too. A text that would be left with nothing is returned
 * as it was (nothing removed), as the hook does.
 */
export function stripAiLines(text: string, extra?: readonly unknown[]): { text: string; removed: string[] } {
  const res = compiled(extra);
  const removed: string[] = [];
  const kept: string[] = [];
  const lines = text.split('\n');
  for (const line of lines) {
    if (res.some((re) => re.test(line.replace(/\r$/, '')))) removed.push(line.replace(/\r$/, ''));
    else kept.push(line);
  }
  if (!removed.length) return { text, removed };
  const endedWithNewline = text.endsWith('\n');
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  if (!kept.length) return { text, removed: [] };
  return { text: kept.join('\n') + (endedWithNewline ? '\n' : ''), removed };
}

/* ------------------------------------------------------------------ the hook's log */

/**
 * One line the hook removed, as it writes it to `removed.log` in OpenHub's storage: tab-separated
 * time (epoch seconds), the repository's top-level folder, the commit (short hash, once the commit
 * exists; empty when it was not made) and the line.
 */
export interface RemovedLine {
  at: number;
  repo: string;
  commit: string;
  line: string;
}

export function parseRemovedLog(text: string): RemovedLine[] {
  const out: RemovedLine[] = [];
  for (const row of text.split('\n')) {
    const [at, repo, commit, ...rest] = row.replace(/\r$/, '').split('\t');
    if (!rest.length || !/^[0-9]+$/.test(at)) continue;
    out.push({ at: Number(at), repo, commit, line: rest.join('\t') });
  }
  return out;
}

/** Same folder, the way paths come from git (forward slashes, a drive letter of either case) and from the editor. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\/([a-z])\//i, '$1:/').replace(/^([a-z]):/i, (_m, d: string) => `${d.toLowerCase()}:`);
  return norm(a) === norm(b);
}

/** Whether `repo` (a git top-level) is the workspace folder or inside it. */
export function inWorkspace(repo: string, workspace: string | undefined): boolean {
  if (!workspace) return false;
  const r = repo.replace(/\\/g, '/').replace(/\/+$/, '');
  const w = workspace.replace(/\\/g, '/').replace(/\/+$/, '');
  return samePath(r, w) || (r.length > w.length && samePath(r.slice(0, w.length), w) && r[w.length] === '/');
}

/* ------------------------------------------------------------------ pull requests */

/** A pull request an agent opened in a turn, as its tool call shows it. */
export interface OpenedPr {
  callId: string;
  /** From the call's output (gh prints the address of the new pull request). */
  number?: number;
  url?: string;
  title?: string;
  /** The body as the agent wrote it; undefined when it is in a file (`bodyFile`). */
  body?: string;
  /** `--body-file`: the file (as written in the command) the body was read from. */
  bodyFile?: string;
  via: 'gh' | 'mcp';
}

/** The text of a shell word that starts at `i` (quoted or not), and where it ends. */
function shellWord(s: string, i: number): { value: string; end: number } {
  let out = '';
  while (i < s.length && !/[ \t\n;&|]/.test(s[i])) {
    const c = s[i];
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      if (close < 0) return { value: out + s.slice(i + 1), end: s.length };
      out += s.slice(i + 1, close);
      i = close + 1;
    } else if (c === '"') {
      i++;
      let depth = 0;
      while (i < s.length && (s[i] !== '"' || depth > 0)) {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) {
          out += s[i + 1];
          i += 2;
          continue;
        }
        // `$(…)` inside the quotes may hold quotes of its own (a heredoc in a subshell).
        if (s[i] === '$' && s[i + 1] === '(') depth++;
        else if (s[i] === ')' && depth > 0) depth--;
        out += s[i++];
      }
      i++;
    } else if (c === '\\' && i + 1 < s.length) {
      out += s[i + 1];
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return { value: out, end: i };
}

/** `$(cat <<'EOF' … EOF)` and plain heredocs: the text between the markers. */
function heredoc(value: string): string | undefined {
  const m = /<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(\n|\)|$)/.exec(value);
  return m ? m[3] : undefined;
}

/** The value of an option (`--body x`, `--body=x`, `-b x`) in a command, as the shell would pass it. */
function optionValue(command: string, names: string[]): string | undefined {
  const re = new RegExp(`(?:^|[ \\t\\n])(${names.map((n) => n.replace(/-/g, '\\-')).join('|')})(=|[ \\t]+)`, 'g');
  let m: RegExpExecArray | null;
  let found: string | undefined;
  while ((m = re.exec(command))) {
    const start = m.index + m[0].length;
    const { value } = shellWord(command, start);
    found = value;
  }
  if (found === undefined) return undefined;
  // A heredoc in a subshell: "$(cat <<'EOF' … EOF)".
  if (/^\$\(/.test(found.trim())) return heredoc(found) ?? found;
  return found;
}

/** The address and number of a pull request in a tool's output. */
export function prAddress(output: string | undefined): { url?: string; number?: number } {
  const m = /https:\/\/[^\s"'<>]+\/pull\/([0-9]+)/.exec(output ?? '');
  return m ? { url: m[0], number: Number(m[1]) } : {};
}

/**
 * The pull request a tool call created, when it did: `gh pr create` in a shell command, or an MCP
 * tool named like GitHub's `create_pull_request`. Read from the call's input and output alone.
 */
export function prFromTool(part: ToolPart): OpenedPr | undefined {
  if (part.status !== 'completed') return undefined;
  const input = part.input && typeof part.input === 'object' ? (part.input as Record<string, unknown>) : {};
  if (/create[_-]?pull[_-]?request/i.test(part.tool)) {
    const body = typeof input.body === 'string' ? input.body : undefined;
    const addr = prAddress(part.output);
    const num = /"number"\s*:\s*([0-9]+)/.exec(part.output ?? '');
    const number = addr.number ?? (num ? Number(num[1]) : undefined);
    return { callId: part.callId, via: 'mcp', body, title: typeof input.title === 'string' ? input.title : undefined, url: addr.url, number };
  }
  let command: string | undefined;
  for (const k of ['command', 'cmd', 'script', 'commandLine', 'shell_command']) if (typeof input[k] === 'string') command = input[k] as string;
  if (!command && Array.isArray(input.command) && input.command.every((x) => typeof x === 'string')) command = (input.command as string[]).join(' ');
  if (!command) return undefined;
  const at = command.search(/(^|[^a-z0-9_-])gh[ \t]+pr[ \t]+create([ \t\n]|$)/i);
  if (at < 0) return undefined;
  const rest = command.slice(at);
  const body = optionValue(rest, ['--body', '-b']);
  const bodyFile = body === undefined ? optionValue(rest, ['--body-file', '-F']) : undefined;
  const title = optionValue(rest, ['--title', '-t']);
  return { callId: part.callId, via: 'gh', body, bodyFile, title, ...prAddress(part.output) };
}

/** The pull requests the tool calls of these replies created. */
export function prsOfTurn(replies: readonly ChatMessage[]): OpenedPr[] {
  const out: OpenedPr[] = [];
  for (const m of replies) for (const p of m.parts) if (p.type === 'tool') {
    const pr = prFromTool(p);
    if (pr) out.push(pr);
  }
  return out;
}

/* ------------------------------------------------------------------ the view */

/** A line under a turn in the chat, or the card about a pull request. */
export interface GitNote {
  id: string;
  sessionId: string;
  /** The turn's last reply: the note is drawn under that turn. */
  replyId: string;
  kind: 'commit' | 'pr';
  /** `commit`: the commit's short hash (empty when the hook could not tell). */
  commit?: string;
  /** The AI lines: removed from the commit, or found in the pull request text. */
  lines: string[];
  /** `pr`: what the card is about. */
  pr?: { number?: number; url?: string; title?: string; state: 'open' | 'working' | 'removed' | 'kept' | 'failed'; error?: string };
}

/** How the engines keep the line out, as the sheet says it. */
export interface GitEngineNote {
  how: string;
  note: string;
}

export interface GitAttributionView {
  mode: AttributionMode;
  /** The setting is set for this workspace (not the user's one for every workspace). */
  workspaceScoped: boolean;
  checkPullRequests: boolean;
  /** "Also keep it off when I run Claude Code or Codex in a terminal". */
  outside: boolean;
  /** Lines the hook removed from commits in this workspace's repositories. */
  removed: number;
  /** VS Code's own `git.addAICoAuthor` (its Source Control commit button), as VS Code reports it. */
  vscodeCoAuthor?: string;
  /** The patterns the user added (as set). */
  userPatterns: string[];
  notes: GitNote[];
}

export const GIT_ATTRIBUTION_DEFAULT: GitAttributionView = { mode: 'off', workspaceScoped: false, checkPullRequests: true, outside: false, removed: 0, userPatterns: [], notes: [] };

/** Actions of the sheet and the chat's card. */
export type GitAction =
  | { kind: 'setMode'; mode: AttributionMode }
  | { kind: 'checkPullRequests'; on: boolean }
  | { kind: 'outside'; on: boolean }
  | { kind: 'workspaceSettings' }
  | { kind: 'openSetting'; key: 'git.addAICoAuthor' | 'opencodeHub.git.attributionPatterns' }
  | { kind: 'refresh' }
  | { kind: 'prRemove'; id: string }
  | { kind: 'prKeep'; id: string }
  | { kind: 'dismiss'; id: string };
