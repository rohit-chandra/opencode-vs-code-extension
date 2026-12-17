import { describe, expect, it } from 'vitest';
import { collectDebugSnapshot, debugContext, debugLabel } from '../../src/core/debugContext';
import { afterCheck, defaultCheck, goalChip, goalDuration, goalOutcome, goalUnsupportedReason, roundMessage, roundNote } from '../../src/shared/goal';
import type { GoalRun } from '../../src/shared/goal';

/** A debug adapter that answers like js-debug does for a script paused on an exception. */
function fakeAdapter() {
  const asked: string[] = [];
  const request = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    asked.push(command);
    switch (command) {
      case 'stackTrace':
        return {
          totalFrames: 12,
          stackFrames: Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, name: i === 0 ? 'applyCoupon' : `caller${i}`, line: i === 0 ? 42 : 10 + i, column: 5, source: { path: i === 0 ? '/p/src/refund.ts' : `/p/src/f${i}.ts` } })),
        };
      case 'scopes':
        expect(args).toEqual({ frameId: 100 });
        return { scopes: [{ name: 'Local', variablesReference: 1 }, { name: 'Global', variablesReference: 9, expensive: true }] };
      case 'variables':
        if (args!.variablesReference === 1)
          return {
            variables: [
              { name: 'order', value: 'Order {id: 7, total: 120}', type: 'Order', variablesReference: 2 },
              { name: 'coupon', value: 'undefined', type: 'undefined' },
              { name: 'note', value: 'x'.repeat(500), type: 'string' },
              { name: '__proto__', value: 'Object', variablesReference: 3 },
            ],
          };
        if (args!.variablesReference === 2) return { variables: [{ name: 'id', value: '7' }, { name: 'total', value: '120' }] };
        return { variables: [] };
      case 'exceptionInfo':
        return { exceptionId: 'TypeError', description: "TypeError: Cannot read properties of undefined (reading 'rate')", details: { stackTrace: 'at applyCoupon (refund.ts:42)' } };
      default:
        throw new Error(`unexpected ${command}`);
    }
  };
  return { request, asked };
}

describe('debugger as context', () => {
  it('reads the stack, the variables, the exception and the source around the line', async () => {
    const { request, asked } = fakeAdapter();
    const source = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n');
    const snap = await collectDebugSnapshot(request, { session: 'Launch refund', type: 'node', threadId: 1, reason: 'exception', thread: 'main' }, async () => source);
    expect(asked).not.toContain('evaluate');
    expect(snap.frames).toHaveLength(8);
    expect(snap.moreFrames).toBe(4);
    expect(snap.scopes).toHaveLength(1);
    expect(snap.scopes[0].variables.map((v) => v.name)).toEqual(['order', 'coupon', 'note']);
    expect(snap.scopes[0].variables[0].children).toEqual([{ name: 'id', value: '7', type: undefined }, { name: 'total', value: '120', type: undefined }]);
    expect(snap.scopes[0].variables[2].value.length).toBeLessThanOrEqual(200);
    expect(snap.source).toMatchObject({ first: 32, at: 42 });
    expect(snap.source!.lines).toHaveLength(21);

    expect(debugLabel(snap)).toBe('Paused · refund.ts:42 · TypeError · 3 variables');
    const ctx = debugContext(snap, (f) => f.replace('/p/', ''));
    expect(ctx.text).toContain('The debugger (Launch refund, node) is paused at src/refund.ts:42 (reason: exception) in thread "main".');
    expect(ctx.text).toContain("Exception: TypeError: TypeError: Cannot read properties of undefined (reading 'rate')");
    expect(ctx.text).toContain('→ applyCoupon  src/refund.ts:42');
    expect(ctx.text).toContain('… 4 more frames');
    expect(ctx.text).toContain('coupon (undefined) = undefined');
    expect(ctx.text).toContain('  total = 120');
    expect(ctx.text).toContain('> 42 | line 42');
  });

  it('works without an exception or the source', async () => {
    const { request, asked } = fakeAdapter();
    const snap = await collectDebugSnapshot(request, { session: 'Attach', threadId: 1, reason: 'breakpoint' });
    expect(asked).not.toContain('exceptionInfo');
    expect(snap.source).toBeUndefined();
    expect(debugLabel(snap)).toBe('Paused · refund.ts:42 · 3 variables');
  });
});

describe('goal mode', () => {
  const goal = (over: Partial<GoalRun> = {}): GoalRun => ({ id: 'g', engine: 'opencode', text: 'x', check: 'npm test', maxRounds: 3, maxCost: 2, startedAt: 0, cost: 0, costKnown: true, rounds: [{ n: 1, status: 'failed' }], status: 'running', ...over });

  it('goes on, stops at the limits, or is reached', () => {
    expect(afterCheck(goal(), true)).toEqual({ kind: 'reached' });
    expect(afterCheck(goal(), false)).toEqual({ kind: 'next' });
    expect(afterCheck(goal({ rounds: [{ n: 1, status: 'failed' }, { n: 2, status: 'failed' }, { n: 3, status: 'failed' }] }), false)).toEqual({ kind: 'limit', reason: 'Stopped after 3 rounds: `npm test` still fails.' });
    expect(afterCheck(goal({ cost: 2.1 }), false)).toMatchObject({ kind: 'limit', reason: expect.stringMatching(/^Stopped at \$2\.10: the \$2 limit/) });
    // Without cost data only the rounds count.
    expect(afterCheck(goal({ cost: 0, costKnown: false }), false)).toEqual({ kind: 'next' });
    expect(afterCheck(goal({ cost: 5, maxCost: 0 }), false)).toEqual({ kind: 'next' });
  });

  it('writes the next round with the end of the output', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `l${i}`);
    const m = roundMessage(2, 'npm test', lines, 1);
    expect(m.startsWith('Round 2: `npm test` still fails (exit code 1). Output:')).toBe(true);
    expect(m).toContain('(last 80 of 100 lines)');
    expect(m).not.toContain('l19\n');
    expect(m).toContain('l99');
    expect(m.endsWith('Fix it, then stop.')).toBe(true);
  });

  it('says what the card and chip say', () => {
    expect(goalChip({ check: 'npm test', maxRounds: 5, maxCost: 2 })).toBe('Goal: until npm test passes · max 5 rounds · $2');
    expect(goalDuration(252_000)).toBe('4m 12s');
    expect(roundNote({ n: 1, status: 'failed', failing: 7 }, 'npm test')).toBe('7 failing');
    expect(roundNote({ n: 3, status: 'working' }, 'npm test')).toBe('fixing…');
    expect(goalOutcome(goal({ status: 'reached', rounds: [{ n: 1, status: 'failed' }, { n: 2, status: 'failed' }, { n: 3, status: 'passed' }] }))).toBe('Goal reached in 3 rounds');
    expect(goalUnsupportedReason('vscode-lm')).toMatch(/^Not with Copilot \/ VS Code models: they can't edit files or run commands/);
    expect(goalUnsupportedReason('claude-code')).toBeUndefined();
  });

  it('suggests npm test only for a real test script', () => {
    expect(defaultCheck('{"scripts":{"test":"vitest run"}}')).toBe('npm test');
    expect(defaultCheck('{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}')).toBe('');
    expect(defaultCheck(undefined)).toBe('');
    expect(defaultCheck('nope')).toBe('');
  });
});
