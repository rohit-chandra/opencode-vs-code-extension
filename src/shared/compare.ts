import type { EngineId, ModelRef } from './types';
import type { WorktreeInfo } from './worktree';

/**
 * Compare models: the next message goes to the session's model and to a second one, and the
 * chat shows both answers side by side. Pure types and helpers, shared by host and webview.
 */

/** The second model picked with "Compare with…": it applies to the next message only. */
export interface CompareTarget {
  engine: EngineId;
  model: ModelRef;
  /** "GPT-5.6 Terra" */
  name: string;
}

export type CompareSideKey = 'a' | 'b' | 'c';

/** How a side answered. */
export type CompareMode =
  /** The session's own model, in the session. */
  | 'session'
  /** Read-only, from the session itself without adding to it (Claude Code plan-mode fork, OpenCode 2 generate). */
  | 'branched'
  /** Read-only, from a copy of the conversation sent as one request (other engines). */
  | 'copy'
  /** An agent in a worktree of its own (build mode). */
  | 'agent';

export interface CompareSide {
  key: CompareSideKey;
  engine: EngineId;
  model: ModelRef;
  /** Short model name, "Sonnet 5.5" */
  name: string;
  mode: CompareMode;
  status: 'running' | 'done' | 'failed' | 'stopped';
  startedAt: number;
  endedAt?: number;
  /** The answer (Markdown). For an agent, its last reply. */
  text?: string;
  error?: string;
  cost?: number;
  tokens?: number;
  /** Tool calls that read files, when the side's steps are known. */
  readFiles?: number;
  /** Something worth knowing about how it ran ("sent the conversation again: it costs that much more"). */
  note?: string;
  /** Agents that edit: the session the agent works in and its worktree. */
  sessionId?: string;
  worktree?: WorktreeInfo;
  files?: number;
  added?: number;
  removed?: number;
}

export interface CompareRun {
  id: string;
  /** The conversation the comparison was asked in. */
  engine: EngineId;
  sessionId: string;
  /** The user's message that started it, once the engine has shown it. */
  turnId?: string;
  question: string;
  kind: 'answers' | 'agents';
  sides: CompareSide[];
  createdAt: number;
  /** Which answer (or agent's changes) the user kept. */
  kept?: CompareSideKey;
  /** Agents that edit: both worktrees were removed. */
  discarded?: boolean;
  /** "Highlight differences": one small model call, only when asked for. */
  diff?: { status: 'running' | 'done' | 'failed'; summary?: string; agree?: string; differ?: string; error?: string; cost?: number; model?: string };
}

/** What the chat shows about comparing. */
export interface CompareState {
  /** The model the next message is compared with ("Compare once"); cleared when it is sent. */
  next?: CompareTarget;
  /** The comparisons of the open conversation, oldest first. */
  runs: CompareRun[];
}

/** What the compare card and the side-by-side tab can do. */
export type CompareAction = 'sideBySide' | 'keep' | 'again' | 'diff' | 'copy' | 'review' | 'discard' | 'addModel' | 'stop';

export const NO_COMPARE: CompareState = { runs: [] };

/** "Sonnet vs GPT": the first word of each name, as the message box's chip says it. */
export function compareLabel(a: string, b: string): string {
  const first = (s: string) => s.replace(/^(claude|openai|google|anthropic)\s+/i, '').split(/[\s-]+/)[0] || s;
  const x = first(a);
  const y = first(b);
  return x.toLowerCase() === y.toLowerCase() ? `${a} vs ${b}` : `${x} vs ${y}`;
}

/**
 * Whether the next message runs as two agents that edit, each in a worktree, or as two answers.
 * Agents when the session is in a mode that changes files (opencode's build agent, Claude Code
 * and Codex unless set to read-only) and the folder can have worktrees; answers otherwise.
 * Direct BYOK and Copilot change files only through MCP servers, so they compare answers.
 */
export function compareKind(input: { engine: EngineId; agent?: string; readOnly?: boolean; worktrees: boolean }): 'answers' | 'agents' {
  if (!input.worktrees || input.readOnly) return 'answers';
  if (input.engine === 'direct' || input.engine === 'vscode-lm') return 'answers';
  const a = (input.agent ?? '').toLowerCase();
  if (/^(plan|ask|explore|read-?only|review|general)$/.test(a)) return 'answers';
  return 'agents';
}

/** "1m 52s", "14.2 s" */
export function durationLabel(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

/** "$0.031", "<$0.001" */
export function costLabel(cost: number | undefined): string {
  if (cost === undefined || !Number.isFinite(cost)) return '';
  if (cost === 0) return '$0';
  if (cost < 0.001) return '<$0.001';
  return `$${cost < 1 ? cost.toFixed(3) : cost.toFixed(2)}`;
}

/** The status line of the side-by-side tab: total cost, and which side was faster, cheaper and read more. */
export function compareVerdict(sides: CompareSide[]): { total?: number; faster?: string; cheaper?: string; readMore?: string } {
  const done = sides.filter((s) => s.status === 'done');
  const costs = done.filter((s) => typeof s.cost === 'number');
  const total = costs.length ? costs.reduce((n, s) => n + (s.cost ?? 0), 0) : undefined;
  const best = (score: (s: CompareSide) => number | undefined, lower: boolean): string | undefined => {
    const scored = done.map((s) => ({ s, v: score(s) })).filter((x): x is { s: CompareSide; v: number } => typeof x.v === 'number' && Number.isFinite(x.v));
    if (scored.length < 2) return undefined;
    scored.sort((p, q) => (lower ? p.v - q.v : q.v - p.v));
    return scored[0].v === scored[1].v ? undefined : scored[0].s.name;
  };
  return {
    total,
    faster: best((s) => (s.endedAt !== undefined ? s.endedAt - s.startedAt : undefined), true),
    cheaper: best((s) => s.cost, true),
    readMore: best((s) => s.readFiles || undefined, false),
  };
}

/** The first lines of an answer, for the card: as plain text, without code blocks, cut at a word. */
export function firstLines(text: string | undefined, max = 220): string {
  const t = (text ?? '')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    // Plain text: emphasis, code marks and heading marks go; the words stay.
    .replace(/(\*\*|__|`)/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${cut.slice(0, sp > max * 0.6 ? sp : max)}…`;
}

/** The request for "Highlight differences": one short call that names what both say and where they differ. */
export function differencesRequest(question: string, sides: { name: string; text: string }[]): string {
  const clip = (s: string) => (s.length > 6000 ? `${s.slice(0, 6000)}\n…(cut)` : s);
  return [
    'Two or more AI models answered the same question. Compare their answers.',
    'Reply with exactly two lines and nothing else:',
    'Both: <what the answers agree on, at most 12 words>',
    'Differ: <the most important difference, at most 16 words>',
    '',
    `Question: ${clip(question)}`,
    ...sides.flatMap((s, i) => ['', `Answer ${i + 1} (${s.name}):`, clip(s.text)]),
  ].join('\n');
}

/** Read the two lines of a differences answer; anything else is kept as the summary. */
export function parseDifferences(text: string): { agree?: string; differ?: string; summary: string } {
  const clean = text.replace(/\*\*/g, '').trim();
  const agree = /^\s*both\s*:\s*(.+)$/im.exec(clean)?.[1]?.trim();
  const differ = /^\s*differ\s*:\s*(.+)$/im.exec(clean)?.[1]?.trim();
  const summary = agree || differ ? [agree ? `Both: ${agree}` : '', differ ? `Differ: ${differ}` : ''].filter(Boolean).join(' ') : clean.split(/\r?\n/)[0].slice(0, 300);
  return { agree, differ, summary };
}

/**
 * Sentences of `text` that say something the other answers do not (by their words), for the
 * highlights in the side-by-side tab. Cheap and local: no model call.
 */
export function distinctSentences(text: string, others: string[], limit = 4): string[] {
  const words = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? []).filter((w) => !STOP.has(w)));
  const theirs = new Set(others.flatMap((o) => [...words(o)]));
  const sentences = text
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 20);
  const scored = sentences.map((s) => {
    const w = [...words(s)];
    const fresh = w.filter((x) => !theirs.has(x)).length;
    return { s, score: w.length ? fresh / w.length : 0, fresh };
  });
  return scored
    .filter((x) => x.fresh >= 2 && x.score >= 0.4)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.s);
}

const STOP = new Set(['this', 'that', 'with', 'from', 'have', 'will', 'then', 'than', 'they', 'them', 'there', 'their', 'what', 'when', 'where', 'which', 'would', 'could', 'should', 'into', 'only', 'also', 'just', 'like', 'each', 'some', 'more', 'most', 'once', 'here', 'your', 'about', 'because', 'before', 'after', 'these', 'those', 'while', 'does', 'make', 'made']);

/** The note given to the next message after "Keep B's": the conversation's model learns which answer the user chose. */
export function keptAnswerNote(name: string, text: string): string {
  return `For my last message I compared your answer with one from ${name}, and I chose ${name}'s answer. Treat it as your reply and go on from it:\n\n${text.length > 20_000 ? `${text.slice(0, 20_000)}\n…(cut)` : text}`;
}

/** The two agents' sessions are named after the question, with the model. */
export function agentSessionTitle(question: string, name: string): string {
  const q = question.replace(/\s+/g, ' ').trim();
  return `${q.length > 40 ? `${q.slice(0, 40)}…` : q} (${name})`;
}
