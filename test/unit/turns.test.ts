import { describe, expect, it } from 'vitest';
import { messageRows, splitTurn, turnDuration, turnReply, workFailed, workSummary } from '../../src/shared/turns';
import type { ChatMessage, Part } from '../../src/shared/types';

let n = 0;
const text = (t: string): Part => ({ id: `p${++n}`, type: 'text', text: t });
const tool = (name: string, extra: Record<string, unknown> = {}): Part => ({ id: `p${++n}`, type: 'tool', tool: name, callId: `c${n}`, status: 'completed', ...extra }) as Part;
const usage = (input: number, cost = 0) => ({ input, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost });
const msg = (id: string, role: 'user' | 'assistant', parts: Part[], extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, sessionId: 's', role, createdAt: 1000, parts, ...extra });

describe('messageRows', () => {
  it('puts the replies of one turn in one row, and the user and the extension in rows of their own', () => {
    const rows = messageRows([msg('u1', 'user', [text('hi')]), msg('a1', 'assistant', []), msg('a2', 'assistant', []), msg('local_1', 'assistant', []), msg('a3', 'assistant', []), msg('u2', 'user', []), msg('a4', 'assistant', [])]);
    expect(rows.map((r) => r.map((m) => m.id))).toEqual([['u1'], ['a1', 'a2'], ['local_1'], ['a3'], ['u2'], ['a4']]);
  });
});

describe('splitTurn', () => {
  it('takes what follows the last step as the answer, across the replies of a turn', () => {
    const a = [msg('a1', 'assistant', [tool('skill')]), msg('a2', 'assistant', [tool('bash'), text('On it.'), tool('task', { sub: { status: 'completed' } })]), msg('a3', 'assistant', [text('The answer.')])];
    const s = splitTurn(a);
    expect(s.work).toHaveLength(4);
    expect(s.answer.map((p) => (p as { text: string }).text)).toEqual(['The answer.']);
    expect(s.fold).toBe(true);
  });

  it('does not fold a turn with little work, one without an answer, or one that failed', () => {
    expect(splitTurn([msg('a', 'assistant', [tool('read'), text('Done.')])]).fold).toBe(false);
    expect(splitTurn([msg('a', 'assistant', [text('Just words.')])]).fold).toBe(false);
    expect(splitTurn([msg('a', 'assistant', [tool('a'), tool('b'), tool('c')])]).fold).toBe(false);
    expect(splitTurn([msg('a', 'assistant', [tool('a'), tool('b'), tool('c'), text('   ')])]).fold).toBe(false);
    expect(splitTurn([msg('a', 'assistant', [tool('a'), tool('b'), tool('c'), text('ok')], { error: 'The model stopped.' })]).fold).toBe(false);
  });
});

describe('workSummary', () => {
  it('counts what was done by kind and leaves an agent\'s own calls to the agent', () => {
    const work = [tool('task', { sub: { status: 'completed' } }), tool('task', { sub: { status: 'completed' } }), tool('wait'), tool('bash'), tool('Read', { parentCallId: 'c1' }), tool('grep'), tool('websearch'), tool('webfetch'), tool('edit'), tool('read'), tool('skill'), text('note')];
    expect(workSummary(work)).toBe('2 agents, 1 command, 1 edit, 1 read, 2 searches, 1 page fetched, 1 tool call');
  });

  it('says when a step failed', () => {
    const work = [tool('bash', { status: 'error' }), tool('bash')];
    expect(workSummary(work)).toBe('2 commands, 1 failed');
    expect(workFailed(work)).toBe(true);
    expect(workFailed([tool('bash')])).toBe(false);
  });
});

describe('turnReply and turnDuration', () => {
  it('adds up the tokens, cost and model calls of every reply of the turn and keeps the last reply\'s id', () => {
    const a = [msg('a1', 'assistant', [tool('bash')], { usage: usage(100, 0.01) }), msg('a2', 'assistant', [tool('bash')], { usage: { ...usage(200, 0.02), estimated: true } }), msg('a3', 'assistant', [text('Answer')], { usage: usage(300, 0.03), completedAt: 223_000, contextTokens: 900 })];
    const answer = a[2].parts;
    const r = turnReply(a, answer);
    expect(r.id).toBe('a3');
    expect(r.usage).toMatchObject({ input: 600, output: 30, estimated: true });
    expect(r.usage!.cost).toBeCloseTo(0.06);
    expect(r.calls).toBe(3);
    expect(r.contextTokens).toBe(900);
    expect(r.parts).toBe(answer.length ? r.parts : []);
    expect(r.parts).toEqual(answer);
    expect(turnDuration(a)).toBe('3m 42s');
  });

  it('leaves a single reply as it is', () => {
    const m = msg('a1', 'assistant', [text('Hi')], { usage: usage(5), calls: 2 });
    expect(turnReply([m])).toBe(m);
    expect(turnDuration([m])).toBeUndefined();
  });
});
