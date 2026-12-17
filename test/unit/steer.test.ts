import { describe, expect, it } from 'vitest';
import { steeredLabel, steeredSteps } from '../../src/shared/steer';
import type { ChatMessage, Part } from '../../src/shared/types';

const tool = (id: string): Part => ({ id, type: 'tool', tool: 'bash', callId: id, status: 'completed' });
const text = (id: string, t: string): Part => ({ id, type: 'text', text: t });
const msg = (id: string, role: 'user' | 'assistant', parts: Part[], extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, sessionId: 's', role, createdAt: 0, parts, ...extra });

describe('steeredSteps', () => {
  it('counts the steps of the turn before each steering message', () => {
    const messages = [
      msg('u1', 'user', [text('a', 'old')]),
      msg('a1', 'assistant', [tool('t1'), tool('t2'), text('b', 'done')]),
      msg('u2', 'user', [text('c', 'fix it')]),
      msg('a2', 'assistant', [tool('t3'), tool('t4'), tool('t5')]),
      msg('u3', 'user', [text('d', 'no API change')]),
      msg('a3', 'assistant', [tool('t6')]),
      msg('u4', 'user', [text('e', 'use Decimal')], { steered: true }),
    ];
    const map = steeredSteps(messages, new Set(['u3']));
    expect(map.get('u3')).toBe(3);
    // Marked by the engine: counted on from the earlier steering message, which did not start a turn.
    expect(map.get('u4')).toBe(4);
    expect(map.has('u2')).toBe(false);
  });

  it('labels in plain words', () => {
    expect(steeredLabel(3)).toBe('Steered in after 3 steps');
    expect(steeredLabel(1)).toBe('Steered in after 1 step');
    expect(steeredLabel(0)).toBe('Steered in while it worked');
  });
});
