import { stepKind, formatStepMs } from './steps';
import { addUsage, emptyUsage } from './types';
import type { ChatMessage, Part, TokenUsage, ToolPart } from './types';

/**
 * A turn as the chat draws it: everything the assistant did between two messages of the user.
 *
 * Engines differ in how they report a turn. Claude Code sends one reply that holds every step;
 * opencode sends a reply per model call, so a turn with tool use is many replies. The chat
 * shows both the same way: the work of the turn, then its answer, then one footer.
 *
 * This file must stay free of `vscode` and Node imports.
 */

/** Written by the extension itself (/help, /doctor), not by a model. Each stands alone. */
const isLocal = (m: ChatMessage): boolean => m.id.startsWith('local_');

/**
 * The conversation in rows: a message of the user, a message of the extension, or the replies
 * of one turn together.
 */
export function messageRows(messages: readonly ChatMessage[]): ChatMessage[][] {
  const rows: ChatMessage[][] = [];
  let run: ChatMessage[] | undefined;
  for (const m of messages) {
    if (m.role === 'assistant' && !isLocal(m)) {
      if (!run) rows.push((run = []));
      run.push(m);
    } else {
      run = undefined;
      rows.push([m]);
    }
  }
  return rows;
}

const hasText = (p: Part): boolean => p.type === 'text' && p.text.trim() !== '';
/** Thinking and tool calls: the lines of the timeline. */
export const isStepPart = (p: Part): boolean => p.type === 'tool' || (p.type === 'reasoning' && p.text.trim() !== '');

/** A finished turn folds its work into one line once it has this many steps and notes. */
export const FOLD_MIN_LINES = 3;

export interface TurnSplit {
  /** Steps, and what the model wrote between them on the way. */
  work: Part[];
  /** What it wrote after its last step: the answer. */
  answer: Part[];
  /** Whether the work is worth folding into one line. */
  fold: boolean;
}

/**
 * The work of a turn and its answer. The answer is what the last reply wrote after its last
 * step; a turn that ends on a step (stopped, failed) has none, and then nothing is folded away.
 */
export function splitTurn(replies: readonly ChatMessage[]): TurnSplit {
  // The answer is the end of the turn's last reply; a reply an engine left empty after it does not count.
  let at = replies.length - 1;
  while (at > 0 && replies[at].parts.length === 0) at--;
  const before = replies.slice(0, Math.max(at, 0)).flatMap((m) => m.parts);
  const parts = replies[at]?.parts ?? [];
  let last = -1;
  for (let i = parts.length - 1; i >= 0 && last < 0; i--) if (isStepPart(parts[i])) last = i;
  const work = [...before, ...parts.slice(0, last + 1)];
  const answer = parts.slice(last + 1);
  const lines = work.filter((p) => isStepPart(p) || hasText(p)).length;
  const fold = lines >= FOLD_MIN_LINES && answer.some(hasText) && !replies.some((m) => m.error);
  return { work, answer, fold };
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * What a turn's work was, in a few words: "4 agents, 3 commands, 1 search". Calls a sub-agent
 * made are the agent's, not counted again.
 */
export function workSummary(work: readonly Part[]): string {
  const n = { agent: 0, run: 0, edit: 0, read: 0, search: 0, web: 0, tool: 0, failed: 0 };
  for (const p of work) {
    if (p.type !== 'tool' || p.parentCallId) continue;
    const t = p as ToolPart;
    if (t.status === 'error' || t.sub?.status === 'error') n.failed++;
    const kind = stepKind(t.tool, !!t.sub);
    if (kind === 'agent') {
      // Waiting for an agent or closing one is a call about an agent, not another agent.
      if (t.sub) n.agent++;
    } else if (kind === 'run') n.run++;
    else if (kind === 'edit') n.edit++;
    else if (kind === 'read') n.read++;
    else if (kind === 'search') n.search++;
    else if (kind === 'web') /search/i.test(t.tool) ? n.search++ : n.web++;
    else n.tool++;
  }
  return [
    n.agent && plural(n.agent, 'agent'),
    n.run && plural(n.run, 'command'),
    n.edit && plural(n.edit, 'edit'),
    n.read && plural(n.read, 'read'),
    n.search && plural(n.search, 'search', 'searches'),
    n.web && plural(n.web, 'page fetched', 'pages fetched'),
    n.tool && plural(n.tool, 'tool call'),
    n.failed && `${n.failed} failed`,
  ]
    .filter(Boolean)
    .join(', ');
}

/** Whether any step of the work failed. */
export function workFailed(work: readonly Part[]): boolean {
  return work.some((p) => p.type === 'tool' && (p.status === 'error' || p.sub?.status === 'error'));
}

/** From the turn's first reply to the end of its last one: "3m 42s", or undefined when the engine gave no times. */
export function turnDuration(replies: readonly ChatMessage[]): string | undefined {
  const first = replies[0];
  const last = replies[replies.length - 1];
  if (!first || !last?.completedAt) return undefined;
  return formatStepMs(last.completedAt - first.createdAt);
}

/**
 * The replies of a turn as one, for the footer: the answer's text to copy, and the tokens,
 * cost and model calls of the whole turn. It carries the last reply's id, so a bookmark set
 * here points at the answer.
 */
export function turnReply(replies: readonly ChatMessage[], answer?: readonly Part[]): ChatMessage {
  const last = replies[replies.length - 1];
  if (replies.length === 1 && !answer) return last;
  let usage: TokenUsage | undefined;
  let calls = 0;
  let counted = false;
  for (const m of replies) {
    if (m.usage) usage = addUsage(usage ?? emptyUsage(), m.usage);
    if (m.calls) counted = true;
    // A reply is at least one model call, whether or not the engine counts them.
    calls += m.calls ?? (m.usage ? 1 : 0);
  }
  return { ...last, parts: answer ? [...answer] : replies.flatMap((m) => m.parts), usage, calls: counted || calls > 1 ? calls : last.calls };
}
