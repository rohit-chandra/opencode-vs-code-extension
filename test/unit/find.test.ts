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

describe('noteMatches', () => {
  it('counts matches in what the assistant wrote, by part, and leaves the user\'s messages out', async () => {
    const { noteMatches } = await import('../../src/shared/find');
    const messages: ChatMessage[] = [
      { id: 'u', sessionId: 's', role: 'user', createdAt: 0, parts: [{ id: 'ux', type: 'text', text: 'verify' }] },
      { id: 'a', sessionId: 's', role: 'assistant', createdAt: 0, parts: [{ id: 'n', type: 'text', text: 'I will verify, then Verify again.' }, { id: 'r', type: 'reasoning', text: 'verify' }, { id: 'o', type: 'text', text: 'nothing' }] },
    ];
    expect([...noteMatches(messages, 'verify')]).toEqual([['n', 2]]);
    expect(noteMatches(messages, '').size).toBe(0);
  });
});
