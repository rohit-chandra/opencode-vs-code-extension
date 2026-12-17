/**
 * `!` commands in the message box: telling one from a message, cleaning what the command printed,
 * the few lines its card shows, and the summary an agent gets when the user hands it the output.
 * Pure text handling; no `vscode`, no Node.
 */

/** A command run from the message box, as its card shows it. Lives on a message of the extension's own (`ChatMessage.shell`). */
export interface ShellRun {
  id: string;
  command: string;
  /** The folder it ran in. */
  cwd: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  exitCode?: number;
  startedAt: number;
  endedAt?: number;
  /** Lines it printed, after cleaning. */
  lines: number;
  /** What the card shows: a few lines, with repeats and the middle folded away. */
  preview: PreviewLine[];
  /** The full output on disk, when it could be saved. */
  logPath?: string;
  /** About how many tokens "Send to agent" would add. */
  tokens: number;
  /** Set once the output was handed to the agent. */
  sent?: boolean;
}

export interface PreviewLine {
  text: string;
  kind: 'line' | 'error' | 'fold';
}

/** A message whose first character is `!` runs as a command; `\!` sends the message with a plain `!`. */
export function shellCommand(text: string): string | undefined {
  const t = text.trimStart();
  if (!t.startsWith('!')) return undefined;
  const command = t.slice(1).trim();
  return command || undefined;
}

/** `\!text` → `!text`: the escape that sends a message starting with `!`. */
export function unescapeBang(text: string): string {
  return /^\s*\\!/.test(text) ? text.replace(/\\!/, '!') : text;
}

// Colour and cursor codes (CSI and OSC sequences), and other control characters except tab and newline.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * Output as lines a person would have seen: colour codes gone, a line redrawn with `\r`
 * (progress bars, spinners) kept as its last drawing, and runs of the same line folded into one
 * with a count.
 */
export function cleanOutput(raw: string): string[] {
  const text = raw.replace(ANSI, '').replace(/\r\n/g, '\n');
  const out: string[] = [];
  let last: string | undefined;
  let repeats = 0;
  const flush = () => {
    if (repeats > 0) out.push(`… same line ×${repeats + 1}`);
    repeats = 0;
  };
  for (const piece of text.split('\n')) {
    const drawn = piece.split('\r').filter((s) => s !== '');
    const line = (drawn[drawn.length - 1] ?? '').replace(CONTROL, '').replace(/\s+$/, '');
    if (line === last && line !== '') {
      repeats++;
      continue;
    }
    flush();
    out.push(line);
    last = line;
  }
  flush();
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

const ERROR_LINE = /\b(error|errors|failed|failure|fail|fatal|exception|traceback|panic|cannot|could not|not found|denied|refused|undefined reference|segmentation fault|warning|warn|deprecated)\b|\bERR!|^\s*(✗|×|✖|FAIL|ERR|E\d{3,})\b|^\s*✗|^\s*×/i;

export function isErrorLine(line: string): boolean {
  return ERROR_LINE.test(line);
}

/** Output up to this many lines goes to the agent whole. */
export const SEND_WHOLE_LINES = 150;
export const SUMMARY_HEAD = 20;
export const SUMMARY_TAIL = 60;
/** Lines kept on each side of an error line. */
export const SUMMARY_CONTEXT = 3;
/** Error lines past this many are counted, not quoted. */
export const SUMMARY_MAX_ERRORS = 40;
/** The card shows at most this many lines. */
export const PREVIEW_LINES = 12;

/** Indexes of the lines worth keeping: the head, each error line with its neighbours, the tail. */
function keptLines(lines: string[], head: number, tail: number, context: number, maxErrors: number): { keep: Set<number>; errors: number } {
  const keep = new Set<number>();
  for (let i = 0; i < Math.min(head, lines.length); i++) keep.add(i);
  for (let i = Math.max(0, lines.length - tail); i < lines.length; i++) keep.add(i);
  let errors = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!isErrorLine(lines[i])) continue;
    errors++;
    if (errors > maxErrors) continue;
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) keep.add(j);
  }
  return { keep, errors };
}

/** The kept lines in order, with a "… N lines left out" line wherever a stretch was dropped. */
function withGaps(lines: string[], keep: Set<number>, gap: (n: number) => string): { text: string; kind: 'line' | 'fold' }[] {
  const out: { text: string; kind: 'line' | 'fold' }[] = [];
  let skipped = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep.has(i)) {
      if (skipped) out.push({ text: gap(skipped), kind: 'fold' });
      skipped = 0;
      out.push({ text: lines[i], kind: 'line' });
    } else skipped++;
  }
  if (skipped) out.push({ text: gap(skipped), kind: 'fold' });
  return out;
}

/** The few lines the card shows: the first two, the error lines, the last three, folded in between. */
export function previewLines(lines: string[]): PreviewLine[] {
  if (lines.length <= PREVIEW_LINES) return lines.map((text) => ({ text, kind: kindOf(text) }));
  const { keep } = keptLines(lines, 2, 3, 0, 4);
  let shown = withGaps(lines, keep, (n) => `… ${n.toLocaleString('en-US')} ${n === 1 ? 'line' : 'lines'}`).map((l): PreviewLine => (l.kind === 'fold' ? { text: l.text, kind: 'fold' } : { text: l.text, kind: kindOf(l.text) }));
  if (shown.length > PREVIEW_LINES) shown = [...shown.slice(0, PREVIEW_LINES - 3), { text: '…', kind: 'fold' }, ...shown.slice(-2)];
  return shown;
}

function kindOf(text: string): PreviewLine['kind'] {
  return text.startsWith('… same line ×') ? 'fold' : isErrorLine(text) ? 'error' : 'line';
}

export interface SummaryInput {
  command: string;
  cwd: string;
  exitCode?: number;
  status: ShellRun['status'];
  ms: number;
  lines: string[];
  logPath?: string;
  /** Where it ran, when not the message box: "in VS Code's terminal \"zsh\"". */
  place?: string;
}

/**
 * What the agent gets when the user hands it a command's output: all of it when it is short;
 * otherwise the first lines, each error or warning with the lines around it, the last lines, and
 * where the whole output is, so an agent that can read files reads more when it needs to.
 */
export function shellSummary(input: SummaryInput): string {
  const { lines } = input;
  const how = input.status === 'stopped' ? 'stopped by the user' : input.exitCode === undefined ? 'no exit code' : `exit code ${input.exitCode}`;
  const head = [`The user ran \`${input.command}\` ${input.place ? `${input.place}, ` : ''}in ${input.cwd} (${how}, ${seconds(input.ms)}, ${lines.length.toLocaleString('en-US')} ${lines.length === 1 ? 'line' : 'lines'} of output).`];
  if (lines.length === 0) return `${head[0]}\nIt printed nothing.`;
  if (lines.length <= SEND_WHOLE_LINES) return `${head[0]}\n\n\`\`\`\n${lines.join('\n')}\n\`\`\``;
  const { keep, errors } = keptLines(lines, SUMMARY_HEAD, SUMMARY_TAIL, SUMMARY_CONTEXT, SUMMARY_MAX_ERRORS);
  const body = withGaps(lines, keep, (n) => `[… ${n.toLocaleString('en-US')} lines left out …]`)
    .map((l) => l.text)
    .join('\n');
  const notes = [
    `This is a shortened copy: the first ${SUMMARY_HEAD} lines, each error or warning line with ${SUMMARY_CONTEXT} lines around it${errors > SUMMARY_MAX_ERRORS ? ` (the first ${SUMMARY_MAX_ERRORS} of ${errors})` : ''}, and the last ${SUMMARY_TAIL} lines.`,
    input.logPath ? `The full output is in ${input.logPath}. Read it if you need the lines that were left out.` : 'The full output was not saved.',
  ];
  return `${head[0]}\n${notes.join(' ')}\n\n\`\`\`\n${body}\n\`\`\``;
}

function seconds(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** A rough token count for text a model will read: about four characters a token. */
export function roughTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** A file name for a command's log: its first words and the time it started, e.g. `npm-test-2109.log`. */
export function logFileName(command: string, at: Date): string {
  const words = command
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .split('-')
    .filter(Boolean)
    .slice(0, 3)
    .join('-')
    .slice(0, 40);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  return `${words || 'command'}-${stamp}.log`;
}
