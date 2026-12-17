import { describe, expect, it } from 'vitest';
import { NEXT_TASK_INSTRUCTION, handoffMessage, lastTurn, mentionsLeftover, nextTaskRequest, parseNextTask, turnDidWork } from '../../src/shared/followUp';
import type { ChatMessage } from '../../src/shared/types';

const msg = (id: string, role: 'user' | 'assistant', text: string, tool = false): ChatMessage => ({
  id,
  sessionId: 's',
  role,
  createdAt: 0,
  parts: [...(tool ? [{ id: `${id}t`, type: 'tool' as const, tool: 'edit', callId: 'c', status: 'completed' as const, input: {}, output: '' }] : []), { id: `${id}p`, type: 'text' as const, text }],
});

describe('suggested next task', () => {
  it('reads one short task from the answer, and nothing from NONE, refusals or prose', () => {
    expect(parseNextTask('Fix the same rounding in the CSV invoice export')).toBe('Fix the same rounding in the CSV invoice export');
    expect(parseNextTask('Next task: "fix the CSV export rounding."')).toBe('Fix the CSV export rounding.');
    expect(parseNextTask('<think>hmm</think>\n- Add a test for toCents()')).toBe('Add a test for toCents()');
    expect(parseNextTask('NONE')).toBeUndefined();
    expect(parseNextTask('None.')).toBeUndefined();
    expect(parseNextTask("I'm sorry, I can't do that")).toBeUndefined();
    expect(parseNextTask('There is no task left.')).toBeUndefined();
    expect(parseNextTask('')).toBeUndefined();
    expect(parseNextTask(undefined)).toBeUndefined();
    expect(parseNextTask('word '.repeat(40))).toBeUndefined();
  });

  it('only looks at turns that did work and say something was left undone', () => {
    expect(mentionsLeftover("I didn't touch the invoice export: it still rounds per line.")).toBe(true);
    expect(mentionsLeftover('The same bug is in export.ts; worth fixing separately.')).toBe(true);
    expect(mentionsLeftover('Fixed. All 42 tests pass.')).toBe(false);
    const messages = [msg('u1', 'user', 'hi'), msg('a1', 'assistant', 'hello'), msg('u2', 'user', 'Fix refunds'), msg('a2', 'assistant', 'reading', true), msg('a3', 'assistant', 'Fixed.'), msg('local_x', 'assistant', 'note')];
    const turn = lastTurn(messages)!;
    expect(turn.user.id).toBe('u2');
    expect(turn.replies.map((m) => m.id)).toEqual(['a2', 'a3']);
    expect(turnDidWork(turn.replies)).toBe(true);
    expect(turnDidWork([msg('a', 'assistant', 'just talk')])).toBe(false);
    expect(lastTurn([msg('u', 'user', 'x')])).toBeUndefined();
  });

  it('asks with the instruction, the request and the answer, shortened', () => {
    const req = nextTaskRequest('Fix refunds', 'x'.repeat(5000));
    expect(req.startsWith(NEXT_TASK_INSTRUCTION)).toBe(true);
    expect(req).toContain('<request>\nFix refunds\n</request>');
    expect(req.length).toBeLessThan(NEXT_TASK_INSTRUCTION.length + 3200);
  });

  it('starts a new session with the task and a short note on where it came from', () => {
    const text = handoffMessage('Fix the CSV export rounding', { title: 'Refund rounding', user: 'Fix the refund rounding and add a test.', answer: "Fixed. Amounts are kept in cents. I didn't touch the invoice export: it still rounds per line, so CSV totals can be off by a cent. " + 'More. '.repeat(100) });
    const lines = text.split('\n');
    expect(lines[0]).toBe('Fix the CSV export rounding');
    expect(lines[2]).toBe('Context from the earlier session "Refund rounding":');
    expect(lines[3]).toBe('- I asked: Fix the refund rounding and add a test.');
    expect(lines[4].startsWith("- The agent's answer: Fixed. Amounts are kept in cents.")).toBe(true);
    expect(lines).toHaveLength(5);
    expect(lines[4].length).toBeLessThan(360);
  });
});
