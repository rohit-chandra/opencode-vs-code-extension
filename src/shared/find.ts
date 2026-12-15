import type { ChatMessage } from './types';

/** How many times `query` occurs in `text`, ignoring case. Occurrences do not overlap. */
export function countMatches(text: string, query: string): number {
  if (!query || !text) return 0;
  const hay = text.toLowerCase();
  const needle = query.toLowerCase();
  let n = 0;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) n++;
  return n;
}

function pretty(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/**
 * What a step shows once it is opened: thinking, or a tool call's input, output and error.
 * The search counts matches in it while the step is closed, since a closed step draws none of it.
 */
export function foldedText(part: ChatMessage['parts'][number]): string {
  if (part.type === 'reasoning') return part.text;
  if (part.type !== 'tool') return '';
  const input = pretty(part.input);
  return [input === '{}' ? '' : input, part.output ?? '', part.error ?? ''].filter(Boolean).join('\n');
}

/** Matches inside steps, by part id: only parts with at least one. */
export function foldedMatches(messages: ChatMessage[], query: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!query) return out;
  for (const m of messages) {
    for (const p of m.parts) {
      const n = countMatches(foldedText(p), query);
      if (n > 0) out.set(p.id, n);
    }
  }
  return out;
}

/**
 * Matches in what the model wrote between its steps, by part id. A finished turn folds that
 * text into its work line together with the steps, so the closed line counts it too.
 */
export function noteMatches(messages: ChatMessage[], query: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!query) return out;
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const p of m.parts) {
      const n = p.type === 'text' ? countMatches(p.text, query) : 0;
      if (n > 0) out.set(p.id, n);
    }
  }
  return out;
}
