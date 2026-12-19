import { ATTENTION_RANK } from './attention';
import type { AttentionItem } from './attention';
import type { ChatMessage, EngineId } from './types';

/**
 * OpenHub's own states of a session, kept per `engine|sessionId` on this computer (the CLI's
 * history never sees them): a star (high priority), on hold, done, a reply that ended by asking
 * the user something, and a turn that VS Code's reload cut off. Pure: shared by the controller
 * and the History panel.
 */
export interface SessionMark {
  /** High priority: stays at the top of every tab. */
  star?: boolean;
  /** Out of "Needs you" until the user takes it back. */
  hold?: boolean;
  /** Moved to Done; a new message brings it back. */
  done?: boolean;
  /** The last reply ended by asking the user something (`messageId`: that reply). */
  asked?: { at: number; messageId?: string };
  /** A turn was running when VS Code closed or reloaded. */
  stopped?: StoppedTurn;
}

export interface StoppedTurn {
  /** About when it was cut off: the window closing, or the last sign of life of the turn. */
  at: number;
  startedAt: number;
  /** The user's message that started the turn, when it was known. */
  messageId?: string;
  /** Files the turn changed before it was cut off, when that could be told. */
  files?: number;
}

/** A turn that is running now, saved so that a reload can tell it was cut off. */
export interface TurnInFlight {
  engine: EngineId;
  sessionId: string;
  startedAt: number;
  /** The last time the window was known to be alive with the turn running. */
  alive: number;
  messageId?: string;
  /** The workspace snapshot taken when the turn started (see `ChangeTracker`). */
  before?: string;
}

export type MarkAction = 'star' | 'unstar' | 'hold' | 'unhold' | 'done' | 'undone' | 'dismissStopped';

export const markKey = (engine: EngineId, sessionId: string): string => `${engine}|${sessionId}`;

const empty = (m: SessionMark): boolean => !m.star && !m.hold && !m.done && !m.asked && !m.stopped;

function put(marks: Record<string, SessionMark>, key: string, mark: SessionMark): Record<string, SessionMark> {
  const next = { ...marks };
  if (empty(mark)) delete next[key];
  else next[key] = mark;
  return next;
}

/** One of the user's actions on a History row. Returns the same object when nothing changes. */
export function applyMark(marks: Record<string, SessionMark>, key: string, action: MarkAction): Record<string, SessionMark> {
  const m: SessionMark = { ...(marks[key] ?? {}) };
  switch (action) {
    case 'star':
      if (m.star) return marks;
      m.star = true;
      break;
    case 'unstar':
      if (!m.star) return marks;
      delete m.star;
      break;
    case 'hold':
      if (m.hold) return marks;
      m.hold = true;
      delete m.done;
      break;
    case 'unhold':
      if (!m.hold) return marks;
      delete m.hold;
      break;
    case 'done':
      if (m.done && !m.asked && !m.stopped && !m.hold) return marks;
      // Done answers whatever the session was waiting with: the question it asked, the cut-off turn.
      m.done = true;
      delete m.hold;
      delete m.asked;
      delete m.stopped;
      break;
    case 'undone':
      if (!m.done) return marks;
      delete m.done;
      break;
    case 'dismissStopped':
      if (!m.stopped) return marks;
      delete m.stopped;
      break;
  }
  return put(marks, key, m);
}

/** The user sent a message in the session: it is no longer done, and has been answered. */
export function markSent(marks: Record<string, SessionMark>, key: string): Record<string, SessionMark> {
  const m = marks[key];
  if (!m || (!m.done && !m.asked && !m.stopped)) return marks;
  const { done: _d, asked: _a, stopped: _s, ...rest } = m;
  return put(marks, key, rest);
}

export function setAsked(marks: Record<string, SessionMark>, key: string, asked: SessionMark['asked']): Record<string, SessionMark> {
  const m = marks[key];
  if (!asked && !m?.asked) return marks;
  const next: SessionMark = { ...(m ?? {}) };
  if (asked) {
    next.asked = asked;
    // A question is something to answer: the session is not done any more.
    delete next.done;
  } else delete next.asked;
  return put(marks, key, next);
}

export function setStopped(marks: Record<string, SessionMark>, key: string, stopped: StoppedTurn | undefined): Record<string, SessionMark> {
  const m = marks[key];
  if (!stopped && !m?.stopped) return marks;
  const next: SessionMark = { ...(m ?? {}) };
  if (stopped) {
    next.stopped = stopped;
    delete next.done;
  } else delete next.stopped;
  return put(marks, key, next);
}

/** Saved marks are kept for at most this many sessions (the starred, held and done first). */
export const MAX_MARKS = 500;

export function pruneMarks(marks: Record<string, SessionMark>): Record<string, SessionMark> {
  const entries = Object.entries(marks).filter(([, m]) => m && !empty(m));
  if (entries.length <= MAX_MARKS) return Object.fromEntries(entries);
  const weight = (m: SessionMark) => (m.star ? 4 : 0) + (m.hold ? 2 : 0) + (m.stopped || m.asked ? 1 : 0);
  const at = (m: SessionMark) => Math.max(m.asked?.at ?? 0, m.stopped?.at ?? 0);
  return Object.fromEntries(entries.sort((a, b) => weight(b[1]) - weight(a[1]) || at(b[1]) - at(a[1])).slice(0, MAX_MARKS));
}

/* --------------------------------------------------------------- History */

export type HistoryTab = 'all' | 'needs' | 'working' | 'hold' | 'done';
export const HISTORY_TABS: { id: HistoryTab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'needs', label: 'Needs you' },
  { id: 'working', label: 'Working' },
  { id: 'hold', label: 'On hold' },
  { id: 'done', label: 'Done' },
];

/** What a row says about the session in colour, if anything. */
export interface RowFlag {
  kind: 'approval' | 'question' | 'asked' | 'stopped' | 'working' | 'waiting' | 'failed' | 'finished';
  text: string;
}

/** The flag line of a row: what the attention list knows comes first, then OpenHub's own marks. */
export function rowFlag(mark: SessionMark | undefined, item: AttentionItem | undefined): RowFlag | undefined {
  if (item?.kind === 'needs' && item.event === 'approval') return { kind: 'approval', text: 'Waiting for approval' };
  if (item?.kind === 'needs' && item.event === 'question' && !mark?.asked) return { kind: 'question', text: item.text };
  if (item?.kind === 'working') return { kind: 'working', text: 'Working' };
  if (item?.kind === 'waiting') return { kind: 'waiting', text: item.text };
  if (mark?.stopped) return { kind: 'stopped', text: 'Stopped when VS Code reloaded' };
  if (mark?.asked) return { kind: 'asked', text: 'Asked you a question' };
  if (item?.kind === 'failed') return { kind: 'failed', text: item.text };
  if (item?.kind === 'done') return { kind: 'finished', text: item.text };
  return undefined;
}

/** Whether a session waits for the user: approvals, questions, a question at the end of a reply, a turn cut off by a reload. */
export function needsUser(mark: SessionMark | undefined, item: AttentionItem | undefined): boolean {
  return (item?.kind === 'needs' || !!mark?.asked || !!mark?.stopped) && item?.kind !== 'working' && item?.kind !== 'waiting';
}

/** Whether a row belongs under a tab. On hold keeps a session out of "Needs you" (and Done out of everything but Done and All). */
export function inTab(tab: HistoryTab, mark: SessionMark | undefined, item: AttentionItem | undefined): boolean {
  switch (tab) {
    case 'all':
      return true;
    case 'needs':
      return needsUser(mark, item) && !mark?.hold && !mark?.done;
    case 'working':
      // A turn that only waits for a background task is still a turn in progress: it is listed here, after the busy ones.
      return item?.kind === 'working' || item?.kind === 'waiting';
    case 'hold':
      return !!mark?.hold;
    case 'done':
      return !!mark?.done;
  }
}

export interface HistoryRow {
  engine: EngineId;
  id: string;
  updatedAt: number;
}

/**
 * The rows of a tab, in order: starred first, then (on "All") the sessions that need the user,
 * those at work and those that only wait for background work, then the newest. Under "Working"
 * the waiting ones come after the busy ones. `marks` and `items` are keyed by `markKey`.
 */
export function tabRows<T extends HistoryRow>(rows: readonly T[], tab: HistoryTab, marks: Record<string, SessionMark>, items: ReadonlyMap<string, AttentionItem>): T[] {
  const rank = (r: T) => {
    const k = markKey(r.engine, r.id);
    const m = marks[k];
    const i = items.get(k);
    if (tab === 'working') return i?.kind === 'waiting' ? 1 : 0;
    if (tab !== 'all') return 0;
    return needsUser(m, i) && !m?.hold && !m?.done ? 0 : i?.kind === 'working' ? 1 : i?.kind === 'waiting' ? 2 : 3;
  };
  return rows
    .filter((r) => inTab(tab, marks[markKey(r.engine, r.id)], items.get(markKey(r.engine, r.id))))
    .map((r) => ({ r, star: marks[markKey(r.engine, r.id)]?.star ? 0 : 1, rank: rank(r) }))
    .sort((a, b) => a.star - b.star || a.rank - b.rank || b.r.updatedAt - a.r.updatedAt)
    .map((x) => x.r);
}

export function tabCounts(rows: readonly HistoryRow[], marks: Record<string, SessionMark>, items: ReadonlyMap<string, AttentionItem>): Record<HistoryTab, number> {
  const out: Record<HistoryTab, number> = { all: 0, needs: 0, working: 0, hold: 0, done: 0 };
  for (const r of rows) {
    const k = markKey(r.engine, r.id);
    for (const t of HISTORY_TABS) if (inTab(t.id, marks[k], items.get(k))) out[t.id]++;
  }
  return out;
}

/* ----------------------------------------------------- attention signals */

/**
 * The attention list with OpenHub's own marks folded in, so a session that asked a question at
 * the end of its reply, or whose turn a reload cut off, needs the user like one waiting for an
 * approval (History's dot, the badge, the banner). An approval or a question the engine asks
 * comes first; a running turn is not overridden.
 */
export function withMarks(items: AttentionItem[], marks: Record<string, SessionMark>, titleOf: (engine: EngineId, sessionId: string) => string | undefined): AttentionItem[] {
  const out = [...items];
  for (const [k, m] of Object.entries(marks)) {
    if (!m.asked && !m.stopped) continue;
    const bar = k.indexOf('|');
    const engine = k.slice(0, bar) as EngineId;
    const sessionId = k.slice(bar + 1);
    const at = out.findIndex((i) => i.engine === engine && i.sessionId === sessionId);
    if (at >= 0 && (out[at].kind === 'needs' || out[at].kind === 'working' || out[at].kind === 'waiting')) continue;
    const item: AttentionItem = m.stopped
      ? { engine, sessionId, title: titleOf(engine, sessionId) ?? 'Untitled session', kind: 'needs', event: 'failed', text: 'Stopped when VS Code reloaded', since: m.stopped.at }
      : { engine, sessionId, title: titleOf(engine, sessionId) ?? 'Untitled session', kind: 'needs', event: 'question', text: 'Asked you a question', since: m.asked!.at };
    if (at >= 0) out.splice(at, 1, item);
    else out.push(item);
  }
  const rank = ATTENTION_RANK;
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.kind === 'needs' ? a.since - b.since : b.since - a.since));
}

/** Items of sessions on hold left out: they do not count in the badges or the banner until taken back. */
export function notHeld(items: AttentionItem[], marks: Record<string, SessionMark>): AttentionItem[] {
  return items.filter((i) => !marks[markKey(i.engine, i.sessionId)]?.hold);
}

/* ------------------------------------------------ picking up after a reload */

/** What "Continue" sends after a reload cut a turn off. */
export const CONTINUE_TEXT = 'Continue where you left off. Your last step may have been cut off part-way: check its result before doing it again.';

/** Engines that keep a half-finished turn in their own history, so it can be continued. */
export function keepsPartialTurn(engine: EngineId): boolean {
  return engine === 'opencode' || engine === 'claude-code' || engine === 'codex';
}

const SHORT: Record<EngineId, string> = { opencode: 'opencode', 'claude-code': 'Claude Code', codex: 'Codex', direct: 'Direct BYOK', 'vscode-lm': 'Copilot / VS Code models' };

/** The line of the card under a turn a reload cut off. */
export function stoppedLine(engine: EngineId, files: number | undefined): string {
  if (!keepsPartialTurn(engine)) return `The reply was cut off and can't be continued: ${SHORT[engine]} ${engine === 'vscode-lm' ? "don't" : "doesn't"} keep a half-finished reply.`;
  const count = files ? ` (${files} ${files === 1 ? 'file' : 'files'} changed)` : '';
  return `${SHORT[engine]} kept what it did so far${count}. Continue asks it to pick up from there.`;
}

/** "14:31", or "yesterday 14:31" / "3 Dec 14:31" for an older one. */
export function stoppedTime(at: number, now = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return time;
  const y = new Date(now - 86_400_000);
  if (d.toDateString() === y.toDateString()) return `yesterday ${time}`;
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${time}`;
}

/* ----------------------------------------------------- "Asked you a question" */

const ASKING = [
  /\bwhich (?:one |option |approach |way |of (?:these|them|the \w+) )?(?:do|would) you (?:prefer|like|want|choose)\b/i,
  /\b(?:should|shall) I\b/i,
  /\b(?:do|would) you (?:want|like) me to\b/i,
  /\bwant me to\b/i,
  /\blet me know (?:if|which|whether|what|how|when)\b/i,
  /\btell me (?:if|which|whether|what)\b/i,
  /\bwhat would you like\b/i,
];

/** Drop code blocks and inline code: a question mark there is code, not a question. */
function withoutCode(text: string): string {
  return text
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[^\n]*|$)/gm, '\n')
    .replace(/`+[^`\n]*`+/g, 'code');
}

const isList = (block: string) => block.split('\n').every((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l) || /^\s{2,}\S/.test(l) || !l.trim());

/** The last sentence of a paragraph, with Markdown's emphasis and closing marks taken off. */
function lastSentence(paragraph: string): string {
  const plain = paragraph
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s)"'”’\]]+$/u, '');
  const parts = plain.split(/(?<=[.!?？])\s+(?=\S)/u);
  return parts[parts.length - 1] ?? '';
}

function asks(paragraph: string): boolean {
  const sentence = lastSentence(paragraph);
  if (!sentence) return false;
  if (/[?？]$/u.test(sentence)) return true;
  return ASKING.some((re) => re.test(sentence));
}

/**
 * Whether a reply ends by asking the user something: its last paragraph (code left out) ends
 * with a question mark, or its last sentence asks in so many words ("which do you prefer",
 * "should I", "want me to", "let me know if"). A question earlier in the text is rhetorical
 * as far as this is concerned. A list of options after the question still counts. No model call.
 */
export function endsWithQuestion(text: string): boolean {
  const blocks = withoutCode(text)
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  const last = blocks[blocks.length - 1];
  if (!last) return false;
  if (asks(last)) return true;
  // "Which do you prefer?" followed by the options as a list.
  return isList(last) && blocks.length > 1 && asks(blocks[blocks.length - 2]);
}

/** The answer of the last turn: what the last reply wrote after its last step. Undefined when the turn failed or the last message is not a reply. */
export function finalAnswer(messages: readonly ChatMessage[]): { text: string; messageId: string } | undefined {
  let last: ChatMessage | undefined;
  for (let i = messages.length - 1; i >= 0 && !last; i--) if (!messages[i].id.startsWith('local_') && !messages[i].shell) last = messages[i];
  if (!last || last.role !== 'assistant' || last.error) return undefined;
  let from = 0;
  last.parts.forEach((p, i) => {
    if (p.type === 'tool') from = i + 1;
  });
  const text = last.parts
    .slice(from)
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('\n\n')
    .trim();
  return text ? { text, messageId: last.id } : undefined;
}

/* ------------------------------------------------------------ file links */

/** A file link's path and the line it points at: `src/a.ts:57`, `src/a.ts:57:3`, `src/a.ts#L57`, `src/a.ts#L57-L60`. */
export function fileTarget(link: string): { path: string; line?: number; column?: number } {
  const hash = /#L(\d+)(?:C(\d+))?(?:-L?\d+)?$/i.exec(link);
  if (hash) return { path: link.slice(0, hash.index), line: Number(hash[1]), ...(hash[2] ? { column: Number(hash[2]) } : {}) };
  const colon = /:(\d+)(?::(\d+))?$/.exec(link);
  if (colon && colon.index > 0 && !/^[a-z]$/i.test(link.slice(0, colon.index))) return { path: link.slice(0, colon.index), line: Number(colon[1]), ...(colon[2] ? { column: Number(colon[2]) } : {}) };
  return { path: link.replace(/#.*$/, '') };
}

/* ------------------------------------------------ paste a link over words */

/**
 * What a paste should put in place of the selection when it links the selected words:
 * `[words](https://…)`. Undefined (an ordinary paste) without a selection, when the clipboard
 * is not one web address, or when the selection is itself an address or spans lines.
 */
export function linkPaste(text: string, start: number | null, end: number | null, pasted: string): string | undefined {
  if (start === null || end === null || end <= start) return undefined;
  const url = pasted.trim();
  if (!/^https?:\/\/[^\s<>()]+$/i.test(url)) return undefined;
  const words = text.slice(start, end);
  if (!words.trim() || /\n/.test(words) || /^\s*https?:\/\//i.test(words)) return undefined;
  // Already the text of a link: leave it to the user.
  if (/\]\(\s*$/.test(text.slice(0, start)) || /^\]\(/.test(text.slice(end))) return undefined;
  const lead = words.match(/^\s*/)![0];
  const trail = words.match(/\s*$/)![0];
  const inner = words.trim().replace(/([[\]])/g, '\\$1');
  return `${lead}[${inner}](${url})${trail}`;
}
