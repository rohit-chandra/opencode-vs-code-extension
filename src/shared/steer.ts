import type { ChatMessage } from './types';

/**
 * For each steering message of a conversation (a user message handed to the agent while it
 * worked, see `EngineCapabilities.steer`): how many steps the turn had taken when the agent read
 * it, counted from the user's message that started the turn. Shown as "Steered in after 3 steps".
 */
export function steeredSteps(messages: ChatMessage[], steered: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>();
  if (steered.size === 0) return out;
  let steps = 0;
  for (const m of messages) {
    if (m.role === 'user') {
      if (m.shell) continue;
      if (steered.has(m.id) || m.steered) out.set(m.id, steps);
      else steps = 0;
      continue;
    }
    for (const p of m.parts) if (p.type === 'tool') steps++;
  }
  return out;
}

/** "after 3 steps", "after 1 step", or "while it was thinking" before any step. */
export function steeredLabel(steps: number | undefined): string {
  if (!steps) return 'Steered in while it worked';
  return `Steered in after ${steps} ${steps === 1 ? 'step' : 'steps'}`;
}
