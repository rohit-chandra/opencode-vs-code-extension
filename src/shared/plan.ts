import type { EngineId } from './types';

/**
 * A plan the agent proposed and waits on, shown as a document ("plan.md · <session>") with
 * comments on its lines. Claude Code asks for approval itself (`ExitPlanMode`), so its plan
 * has a pending request (`requestId`); opencode's plan agent just answers, so its plan is the
 * answer of a turn that agent ran, and approving it means switching to the build agent.
 */
export interface PlanComment {
  id: string;
  /** First line the comment is about, counted from 1. */
  line: number;
  /** Last line, when it is about more than one. */
  endLine?: number;
  /** The text of those lines when the comment was made, for the message to the agent. */
  quote: string;
  text: string;
}

export interface PlanDoc {
  engine: EngineId;
  sessionId: string;
  sessionTitle: string;
  /** Who wrote it, e.g. "Claude Code · Sonnet 5.5". */
  source: string;
  /** The plan as the agent wrote it (the latest revision). */
  text: string;
  /** The user's own version, after "Edit as text"; sent with the approval or the comments. */
  edited?: string;
  /** `waiting`: for the user. `revising`: comments were sent, the agent works on a new version. `approved`: building. */
  status: 'waiting' | 'revising' | 'approved';
  /** The engine's request that waits for the decision (Claude Code); absent for opencode. */
  requestId?: string;
  comments: PlanComment[];
  /** 1 for the first version, counting up with every revision. */
  revision: number;
}

/** What the user decided, as handed to an engine that asked (`Engine.replyPlan`). */
export type PlanReply = { action: 'approve'; plan?: string } | { action: 'revise'; message: string };

/** The plan as the user sees it now: their own edit, or the agent's text. */
export function planText(doc: Pick<PlanDoc, 'text' | 'edited'>): string {
  return doc.edited ?? doc.text;
}

export function planLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
}

/** The lines a comment is about, as text. */
export function quoteLines(text: string, line: number, endLine?: number): string {
  const lines = planLines(text);
  return lines.slice(Math.max(0, line - 1), Math.max(line, endLine ?? line)).join('\n');
}

const lineRef = (c: Pick<PlanComment, 'line' | 'endLine'>) => (c.endLine && c.endLine > c.line ? `Lines ${c.line}-${c.endLine}` : `Line ${c.line}`);

/** "line 5" or "lines 5-7", for the comment column. */
export function lineLabel(c: Pick<PlanComment, 'line' | 'endLine'>): string {
  return lineRef(c).toLowerCase();
}

/**
 * The message that asks the agent to revise the plan: each commented line quoted with its
 * comment, and the user's own version of the plan when they edited it.
 */
export function revisionMessage(doc: Pick<PlanDoc, 'comments' | 'text' | 'edited'>): string {
  const parts = ['Please revise the plan. My comments on it:'];
  const sorted = [...doc.comments].sort((a, b) => a.line - b.line);
  for (const c of sorted) {
    const quote = c.quote
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');
    parts.push(`${lineRef(c)}:\n${quote}\n${c.text.trim()}`);
  }
  if (doc.edited !== undefined && doc.edited !== doc.text) parts.push(`I also edited the plan. Start from my version:\n\n${doc.edited}`);
  parts.push('Show me the revised plan when it is ready. Do not start building yet.');
  return parts.join('\n\n');
}

/** What an engine without an approval step (opencode) is told when the plan is approved. */
export function approvalMessage(doc: Pick<PlanDoc, 'text' | 'edited'>): string {
  if (doc.edited !== undefined && doc.edited !== doc.text) return `The plan is approved, with my edits. Build it as written here:\n\n${doc.edited}`;
  return 'The plan is approved. Build it now.';
}

/**
 * Whether an answer of a plan agent reads as a plan: a list of at least two steps. A plan
 * agent also answers plain questions, and those stay in the chat.
 */
export function looksLikePlan(text: string): boolean {
  return planLines(text).filter((l) => /^\s*(\d+[.)]|[-*+]|- \[[ x]\])\s+\S/.test(l)).length >= 2;
}
