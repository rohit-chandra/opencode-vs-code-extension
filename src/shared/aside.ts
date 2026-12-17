/**
 * Side questions: a question about the conversation that is answered without becoming part of
 * it. Engines that can answer from the session itself without adding to it (`Engine.askAside`)
 * get the question alone; the others get a copy of the conversation with the question, as one
 * request of its own. Pure text handling; no `vscode`, no Node.
 */
import type { ChatMessage, EngineId } from './types';

/** Engines that answer a side question from the session itself, without sending the conversation again. */
export function asideBranches(engine: EngineId): boolean {
  return engine === 'opencode' || engine === 'claude-code';
}

/** At most this much of the conversation goes into a side question on the other engines. */
export const ASIDE_TRANSCRIPT_CHARS = 80_000;
/** A tool's output in that copy is cut to this many characters. */
const TOOL_OUTPUT_CHARS = 1_500;

const RULES = 'This is a side question about the conversation so far. Answer it briefly and directly. Do not run tools, change files or continue the task: only answer the question.';

function question(text: string, quote?: string): string {
  const q = quote?.trim() ? `${quote.trim().split('\n').map((l) => `> ${l}`).join('\n')}\n\n` : '';
  return `${q}${text.trim()}`;
}

/** What an engine that answers from the session itself is asked. */
export function asideRequest(text: string, quote?: string): string {
  return `${RULES}\n\nSide question:\n${question(text, quote)}`;
}

/** The conversation as plain text, newest last, cut from the start to `budget` characters. */
export function transcriptText(messages: readonly ChatMessage[], budget = ASIDE_TRANSCRIPT_CHARS): string {
  const blocks: string[] = [];
  for (const m of messages) {
    if (m.id.startsWith('local_')) continue;
    const lines: string[] = [];
    for (const p of m.parts) {
      if (p.type === 'text' && p.text.trim()) lines.push(p.text.trim());
      else if (p.type === 'tool') {
        const out = (p.output ?? p.error ?? '').trim();
        lines.push(`[tool ${p.tool}${p.title ? `: ${p.title}` : ''}]${out ? `\n${out.length > TOOL_OUTPUT_CHARS ? `${out.slice(0, TOOL_OUTPUT_CHARS)}\n… (cut)` : out}` : ''}`);
      }
    }
    if (lines.length) blocks.push(`${m.role === 'user' ? 'User' : 'Assistant'}:\n${lines.join('\n')}`);
  }
  let text = blocks.join('\n\n');
  if (text.length > budget) text = `… (earlier messages left out)\n${text.slice(text.length - budget)}`;
  return text;
}

/** What an engine that cannot answer from the session is asked: a copy of the conversation and the question. */
export function asideWithTranscript(messages: readonly ChatMessage[], text: string, quote?: string): string {
  return `${RULES}\n\n<conversation>\n${transcriptText(messages)}\n</conversation>\n\nSide question:\n${question(text, quote)}`;
}
