/**
 * More context for the next message: a terminal's last command and its output, what is
 * selected in a terminal, a GitHub issue or pull request, a PDF. How each one is named on its
 * chip, how a GitHub link is read, and the text the agent gets. Pure; no `vscode`, no Node.
 */

import { cleanOutput, roughTokens, shellSummary } from './shell';

/** Where an attachment of this kind came from; the chip's icon follows it. */
export type ContextKind = 'terminal' | 'github' | 'pdf' | 'debug' | 'tests';

/** Cut a label at a word, with an ellipsis, so a chip stays one short line. */
export function clipLabel(text: string, max = 40): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(' ');
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/* -------------------------------------------------------------- terminal */

/** A command that ran in one of VS Code's terminals, as shell integration reported it. */
export interface TerminalRun {
  /** The terminal's name ("zsh", "npm: build"). */
  terminal: string;
  command: string;
  cwd?: string;
  exitCode?: number;
  /** Everything it printed, as the terminal got it (colour codes and all). */
  output: string;
  startedAt: number;
  endedAt: number;
  /** The output was longer than what was kept; the beginning is missing. */
  truncated?: boolean;
}

/** "npm run build · exit 2 · 38 lines" */
export function terminalLabel(command: string, exitCode: number | undefined, lines: number): string {
  return [clipLabel(command, 32), exitCode === undefined ? undefined : `exit ${exitCode}`, plural(lines, 'line')].filter(Boolean).join(' · ');
}

/** The text the agent gets for a terminal command: cleaned and shortened like a `!` command's output. */
export function terminalContext(run: TerminalRun): { label: string; text: string; lines: number; tokens: number } {
  const lines = cleanOutput(run.output);
  const summary = shellSummary({
    command: run.command,
    cwd: run.cwd ?? 'the terminal\'s folder',
    exitCode: run.exitCode,
    status: run.exitCode === undefined || run.exitCode === 0 ? 'done' : 'failed',
    ms: Math.max(0, run.endedAt - run.startedAt),
    lines,
    place: `in VS Code's terminal "${run.terminal}"`,
  });
  const text = run.truncated ? `${summary}\n\n(The terminal printed more than was kept: the beginning of the output is missing.)` : summary;
  return { label: terminalLabel(run.command, run.exitCode, lines.length), text, lines: lines.length, tokens: roughTokens(text) };
}

/** Text selected in a terminal: its chip label and what the agent gets. */
export function terminalSelectionContext(selection: string, terminal: string): { label: string; text: string } {
  const lines = cleanOutput(selection);
  const text = `Selected in VS Code's terminal "${terminal}":\n\n\`\`\`\n${lines.join('\n')}\n\`\`\``;
  return { label: `${clipLabel(terminal, 20)} selection · ${plural(lines.length, 'line')}`, text };
}

/* ---------------------------------------------------------------- GitHub */

export interface GithubRef {
  owner: string;
  repo: string;
  number: number;
  /** From the link: `pull` for /pull/N, `issue` for /issues/N. GitHub answers both alike. */
  kind?: 'issue' | 'pull';
}

const GITHUB_URL = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/(issues|pull)\/(\d{1,9})(?:[/?#][^\s]*)?$/;

/** A link to a GitHub issue or pull request; undefined for anything else (a file, a commit, another site). */
export function parseGithubUrl(text: string): GithubRef | undefined {
  const m = GITHUB_URL.exec(text.trim());
  if (!m || m[2] === '.' || m[2] === '..') return undefined;
  return { owner: m[1], repo: m[2].replace(/\.git$/, ''), number: Number(m[4]), kind: m[3] === 'pull' ? 'pull' : 'issue' };
}

/** `owner/repo` of a git remote on GitHub (https, ssh or scp-like), or undefined. */
export function parseGithubRemote(url: string): { owner: string; repo: string } | undefined {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1], repo: m[2] } : undefined;
}

/**
 * What the user typed in the GitHub box: a link, `owner/repo#12`, or `#12` / `12` in the
 * project's own repository (`origin`).
 */
export function parseGithubInput(text: string, origin?: { owner: string; repo: string }): GithubRef | undefined {
  const t = text.trim();
  const url = parseGithubUrl(t);
  if (url) return url;
  const full = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)#(\d{1,9})$/.exec(t);
  if (full) return { owner: full[1], repo: full[2], number: Number(full[3]) };
  const short = /^#?(\d{1,9})$/.exec(t);
  if (short && origin) return { ...origin, number: Number(short[1]) };
  return undefined;
}

/** A pasted text that is nothing but one issue or pull request link: it becomes a chip. */
export function pastedGithubLink(text: string): string | undefined {
  const t = text.trim();
  return !/\s/.test(t) && parseGithubUrl(t) ? t : undefined;
}

/** What GitHub says about an issue or pull request, as far as the agent needs it. */
export interface GithubItem {
  ref: GithubRef;
  kind: 'issue' | 'pull';
  title: string;
  state: string;
  url: string;
  author?: string;
  labels: string[];
  body: string;
  comments: { author?: string; at?: string; body: string }[];
  /** How many comments there are in all (only the last few are kept). */
  commentCount: number;
  /** Pull requests only. */
  pull?: { head?: string; base?: string; merged?: boolean; draft?: boolean; additions?: number; deletions?: number; changedFiles?: number };
}

/** Comments kept, newest last. */
export const GITHUB_COMMENTS = 10;
const BODY_CHARS = 12_000;
const COMMENT_CHARS = 2_000;
const TOTAL_CHARS = 40_000;

/** "#212 Refunds off by 1¢" */
export function githubLabel(item: Pick<GithubItem, 'ref' | 'title'>): string {
  return `#${item.ref.number} ${clipLabel(item.title, 34)}`;
}

function clipText(text: string, max: number): string {
  const t = text.replace(/\r\n?/g, '\n').trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}\n… (${(t.length - max).toLocaleString('en-US')} more characters left out)` : t;
}

/** The issue or pull request as text for the agent, capped in size. */
export function githubContext(item: GithubItem): string {
  const what = item.kind === 'pull' ? 'Pull request' : 'Issue';
  const head = [`${what} ${item.ref.owner}/${item.ref.repo}#${item.ref.number}: ${item.title}`, `${item.url}`, `State: ${item.pull?.merged ? 'merged' : item.state}${item.pull?.draft ? ' (draft)' : ''}${item.author ? ` · opened by ${item.author}` : ''}${item.labels.length ? ` · labels: ${item.labels.join(', ')}` : ''}`];
  if (item.pull) {
    const p = item.pull;
    const branch = p.head && p.base ? `${p.head} → ${p.base}` : undefined;
    const size = p.changedFiles !== undefined ? `${plural(p.changedFiles, 'file')} changed, +${p.additions ?? 0} −${p.deletions ?? 0}` : undefined;
    if (branch || size) head.push([branch, size].filter(Boolean).join(' · '));
  }
  const parts = [head.join('\n'), item.body.trim() ? clipText(item.body, BODY_CHARS) : '(no description)'];
  if (item.commentCount > 0) {
    const shown = item.comments.slice(-GITHUB_COMMENTS);
    parts.push(item.commentCount > shown.length ? `Comments (the last ${shown.length} of ${item.commentCount}):` : `Comments (${item.commentCount}):`);
    for (const c of shown) parts.push(`${c.author ?? 'someone'}${c.at ? ` on ${c.at.slice(0, 10)}` : ''}:\n${clipText(c.body, COMMENT_CHARS)}`);
  }
  let text = parts.join('\n\n');
  if (text.length > TOTAL_CHARS) text = `${text.slice(0, TOTAL_CHARS).trimEnd()}\n… (shortened)`;
  return text;
}

/* ------------------------------------------------------------------- PDF */

/** "VAT-rules-2026.pdf · 14 pages" */
export function pdfLabel(name: string, pages: number): string {
  return `${clipLabel(name, 32)} · ${plural(pages, 'page')}`;
}

/** At most this many pages are read. */
export const PDF_MAX_PAGES = 100;
const PDF_CHARS = 400_000;

/** The PDF's text for the agent, page by page. */
export function pdfContext(name: string, pages: string[], totalPages: number): string {
  const head = `Text of the PDF "${name}" (${plural(totalPages, 'page')}${totalPages > pages.length ? `, the first ${pages.length} read` : ''}).`;
  const empty = pages.every((p) => !p.trim());
  if (empty) return `${head}\nNo text could be read from it: its pages are probably scanned images.`;
  let text = [head, ...pages.map((p, i) => `--- Page ${i + 1} ---\n${p.trim() || '(no text on this page)'}`)].join('\n\n');
  if (text.length > PDF_CHARS) text = `${text.slice(0, PDF_CHARS).trimEnd()}\n… (the rest of the text was left out)`;
  return text;
}
