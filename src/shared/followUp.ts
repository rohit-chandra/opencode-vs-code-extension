/**
 * "Suggested next": after a turn that did real work, one task the agent noticed but left alone.
 * Whether a turn is worth asking about, what the model is asked, how its answer is read, and the
 * first message of a new session that takes the task on. Pure; no `vscode`, no Node.
 */
import type { ChatMessage, EngineId } from './types';

/** The suggestion under a turn's answer. Lives in `ViewState.suggestion`, one at a time. */
export interface NextTask {
  id: string;
  engine: EngineId;
  sessionId: string;
  /** The last reply of the turn it belongs under. */
  afterId: string;
  text: string;
  /** Where it came from: the engine's own suggestion, or OpenHub's follow-up request. */
  source: 'engine' | 'request';
}

const textOf = (m: ChatMessage): string =>
  m.parts
    .map((p) => (p.type === 'text' ? p.text : ''))
    .filter(Boolean)
    .join('\n');

/** The latest turn: the user's message that started it and the replies after it. */
export function lastTurn(messages: ChatMessage[]): { user: ChatMessage; replies: ChatMessage[] } | undefined {
  const own = messages.filter((m) => !m.id.startsWith('local_'));
  let i = own.length - 1;
  while (i >= 0 && own[i].role !== 'user') i--;
  if (i < 0) return undefined;
  const replies = own.slice(i + 1).filter((m) => m.role === 'assistant');
  return replies.length ? { user: own[i], replies } : undefined;
}

/** The turn called a tool (read, ran or changed something), not only talked. */
export function turnDidWork(replies: ChatMessage[]): boolean {
  return replies.some((m) => m.parts.some((p) => p.type === 'tool'));
}

/**
 * The answer says something was left undone, out of scope or for later. A cheap test, so that
 * a turn whose answer says nothing of the kind costs no extra model call.
 */
const LEFT_UNDONE =
  /\b(?:didn['’]t|did not|haven['’]t|have not|hasn['’]t|wasn['’]t|won['’]t|not yet|left (?:alone|as is|untouched|out)|untouched|out of scope|separately|separate (?:issue|change|pr|task)|follow[- ]?up|later|todo|to-do|fixme|remaining|still (?:need|has|have|uses|rounds|fails|broken|missing|open)|also (?:has|have|uses|affected|needs?)|same (?:bug|issue|problem)|next step|you (?:may|might|could|should) (?:also )?want|worth (?:fixing|checking|looking)|consider\b|skipped|not (?:covered|handled|touched|fixed|changed|tested)|unrelated)\b/i;

export function mentionsLeftover(answer: string): boolean {
  return LEFT_UNDONE.test(answer);
}

const USER_CHARS = 1500;
const ANSWER_CHARS = 3000;

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

/** What OpenHub's follow-up request starts with (the mock model server knows it by this). */
export const NEXT_TASK_INSTRUCTION =
  'You suggest the next task. Below is a request a user gave a coding agent and the agent\'s final answer. If the answer mentions one concrete piece of work the agent noticed but deliberately left alone (a related bug, a place with the same problem, a missing test), write that task as one short imperative sentence, at most 15 words, the way the user would ask for it. If there is no such task, or it is already done, write exactly NONE. Do not answer the request, do not use tools, and write only the task or NONE.';

/** The follow-up request: the instruction, the user's message and the answer, both shortened. */
export function nextTaskRequest(user: string, answer: string): string {
  return [NEXT_TASK_INSTRUCTION, '', '<request>', clip(user, USER_CHARS), '</request>', '', '<answer>', clip(answer, ANSWER_CHARS), '</answer>', '', 'Next task:'].join('\n');
}

/** The model's answer as a task: one short line, or undefined for NONE, a refusal or something that is not a task. */
export function parseNextTask(answer: string | undefined): string | undefined {
  let text = String(answer ?? '').replace(/\r\n?/g, '\n');
  text = text.replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '\n');
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !/^(```|~~~)/.test(l));
  if (!line) return undefined;
  let task = line
    .replace(/^(?:next task|task|suggestion|suggested next)\s*:\s*/i, '')
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/^["'“‘`*_]+|["'”’`*_]+$/g, '')
    .trim();
  if (!task || /^none\b/i.test(task) || /^n\/a$/i.test(task)) return undefined;
  if (/^(?:i(?:'m| am)?\s+(?:sorry|unable|cannot|can't)|sorry\b|as an ai\b|there is no\b|no (?:task|further|other)\b|nothing\b)/i.test(task)) return undefined;
  task = task.replace(/\s+/g, ' ');
  if (task.length > 160 || task.split(' ').length > 30) return undefined;
  return task.charAt(0).toUpperCase() + task.slice(1);
}

/** The words of a reply that describe the task, without Markdown, cut at a sentence. */
function firstSentences(text: string, max: number): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`|\*\*|(?<!\w)__|__(?!\w)|^#+\s*|^>\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > max * 0.4 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

/**
 * The first message of a new session that takes on the task: the task, then two or three lines
 * on where it came from, so the new conversation does not start blind.
 */
export function handoffMessage(task: string, source: { title?: string; user: string; answer: string }): string {
  const lines = [task, '', `Context from the earlier session${source.title ? ` "${source.title}"` : ''}:`];
  lines.push(`- I asked: ${firstSentences(source.user, 200)}`);
  lines.push(`- The agent's answer: ${firstSentences(source.answer, 320)}`);
  return lines.join('\n');
}

export const messageText = textOf;
