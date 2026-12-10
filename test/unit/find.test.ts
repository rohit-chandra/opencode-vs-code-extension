import { describe, expect, it } from 'vitest';
import { countMatches, foldedMatches, foldedText } from '../../src/shared/find';
import type { ChatMessage } from '../../src/shared/types';

describe('countMatches', () => {
  it('counts without regard to case, and never overlapping', () => {
    expect(countMatches('Verify verify VERIFY()', 'verify')).toBe(3);
    expect(countMatches('aaaa', 'aa')).toBe(2);
    expect(countMatches('anything', '')).toBe(0);
    expect(countMatches('', 'x')).toBe(0);
    expect(countMatches('a.b', '.')).toBe(1);
  });
});

describe('foldedMatches', () => {
  const messages: ChatMessage[] = [
    {
      id: 'a', sessionId: 's', role: 'assistant', createdAt: 0,
      parts: [
        { id: 'r', type: 'reasoning', text: 'check where verify() is called' },
        { id: 't1', type: 'tool', tool: 'grep', callId: 'c1', status: 'completed', title: 'verify', input: { pattern: 'verify\\(' }, output: 'auth.ts: verify(\nusers.ts: verify(' },
        { id: 't2', type: 'tool', tool: 'bash', callId: 'c2', status: 'error', input: {}, error: 'cannot verify' },
        { id: 't3', type: 'tool', tool: 'read', callId: 'c3', status: 'completed', output: 'nothing here' },
        { id: 'x', type: 'text', text: 'verify verify' },
      ],
    },
  ];
  it('counts what each step holds once opened: thinking, input, output and error', () => {
    expect([...foldedMatches(messages, 'verify')]).toEqual([['r', 1], ['t1', 3], ['t2', 1]]);
  });
  it('leaves the reply text to the page, and an empty input out', () => {
    expect(foldedText(messages[0].parts[4])).toBe('');
    expect(foldedText(messages[0].parts[2])).toBe('cannot verify');
    expect(foldedMatches(messages, '').size).toBe(0);
  });
});
