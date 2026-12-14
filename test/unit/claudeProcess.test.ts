import { describe, expect, it } from 'vitest';
import { TurnEndTracker, launchKey, overLimit, restartReason } from '../../src/engines/cli/claudeProcess';
import type { LaunchSpec } from '../../src/engines/cli/claudeProcess';
import { TurnTimer, averageFirstText, doctorTimingLine, timingLine } from '../../src/core/turnTiming';

const spec = (patch: Partial<LaunchSpec> = {}): LaunchSpec => ({ exe: '/bin/claude', args: ['-p', '--model', 'sonnet'], cwd: '/work', env: { HOME: '/h', ANTHROPIC_API_KEY: 'sk-one' }, mcp: { strict: false, servers: { a: { command: 'x' } } }, ...patch });

describe('must the kept Claude Code process restart?', () => {
  const kept = { key: launchKey(spec()), alive: true, cliSessionId: 'c1' };
  const wanted = { key: launchKey(spec()), cliSessionId: 'c1', forkPending: false };

  it('takes the next message when nothing it was started with changed', () => {
    expect(restartReason(kept, wanted)).toBeUndefined();
    // The order of the environment's variables is not a change.
    expect(launchKey(spec({ env: { ANTHROPIC_API_KEY: 'sk-one', HOME: '/h' } }))).toBe(kept.key);
  });

  it('restarts when the model, effort, mode, MCP servers, account, key or folder changed', () => {
    const changed: Partial<LaunchSpec>[] = [
      { args: ['-p', '--model', 'opus'] },
      { args: ['-p', '--model', 'sonnet', '--effort', 'high'] },
      { args: ['-p', '--model', 'sonnet', '--permission-mode', 'plan'] },
      { mcp: { strict: true, servers: {} } },
      { mcp: { strict: false, servers: { a: { command: 'y' } } } },
      { env: { HOME: '/h', ANTHROPIC_API_KEY: 'sk-two' } },
      { env: { HOME: '/h' } },
      { cwd: '/elsewhere' },
      { exe: '/other/claude' },
    ];
    for (const patch of changed) expect(restartReason(kept, { ...wanted, key: launchKey(spec(patch)) }), JSON.stringify(patch)).toMatch(/changed/);
  });

  it('restarts for a fork, a process that ended, and another conversation', () => {
    expect(restartReason(kept, { ...wanted, forkPending: true })).toMatch(/fork/);
    expect(restartReason({ ...kept, alive: false }, wanted)).toMatch(/ended/);
    expect(restartReason(kept, { ...wanted, cliSessionId: 'c2' })).toMatch(/another conversation/);
    // A first message that was stopped before the CLI named the conversation: neither side has an id.
    expect(restartReason({ ...kept, cliSessionId: undefined }, { ...wanted, cliSessionId: undefined })).toBeUndefined();
  });

  it('keeps the key free of the API key itself', () => {
    expect(kept.key).toMatch(/^[0-9a-f]{64}$/);
    expect(kept.key).not.toContain('sk-one');
  });

  it('makes room by stopping idle processes, least recently used first', () => {
    const p = (lastUsed: number, busy = false) => ({ lastUsed, busy });
    const [a, b, c] = [p(1), p(2), p(3)];
    expect(overLimit([a, b], 3)).toEqual([]);
    expect(overLimit([c, a, b], 3)).toEqual([a]);
    // A process that is answering is never the one to go.
    const busy = p(0, true);
    expect(overLimit([busy, b, c], 3)).toEqual([b]);
    expect(overLimit([a, b, c], 1)).toEqual([a, b, c]);
  });
});

// Event orders captured from Claude Code 2.1.346 with CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1.
describe('TurnEndTracker', () => {
  const state = (s: string) => ({ type: 'system', subtype: 'session_state_changed', state: s });
  const init = { type: 'system', subtype: 'init' };
  const result = { type: 'result', subtype: 'success' };
  const tasks = (...ids: string[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map((task_id) => ({ task_id })) });
  const run = (events: Record<string, unknown>[]) => {
    const t = new TurnEndTracker();
    return events.map((e) => t.feed(e));
  };

  it('ends a plain reply when the CLI says it is idle after the result', () => {
    expect(run([state('running'), init, { type: 'stream_event' }, { type: 'assistant' }, result, state('idle')])).toEqual(['open', 'open', 'open', 'open', 'open', 'ended']);
  });

  it('keeps a reply open while background reports wake the model again', () => {
    // Two agents reported during the reply: after the first result the CLI works through their reports.
    const states = run([state('running'), init, tasks('a'), tasks('a', 'b'), tasks('b'), tasks(), { type: 'assistant' }, result, init, result, init, { type: 'assistant' }, result, state('idle')]);
    expect(states.slice(0, -1).every((s) => s === 'open')).toBe(true);
    expect(states.at(-1)).toBe('ended');
  });

  it('waits for a background command that outlives the first result', () => {
    const t = new TurnEndTracker();
    for (const e of [state('running'), init, tasks('sh'), { type: 'assistant' }, result]) expect(t.feed(e)).toBe('open');
    // Idle, but the command still runs: with stdin closed the CLI would wait for it too.
    expect(t.feed(state('idle'))).toBe('open');
    expect(t.backgroundRunning).toBe(true);
    // It ended: the CLI is about to wake the model, so the end is not called yet.
    expect(t.feed(tasks())).toBe('settling');
    expect(t.feed(state('running'))).toBe('open');
    expect(t.feed(init)).toBe('open');
    expect(t.feed(result)).toBe('open');
    expect(t.feed(state('idle'))).toBe('ended');
  });

  it('without session states, a result followed by silence ends the reply', () => {
    expect(run([init, { type: 'assistant' }, result])).toEqual(['open', 'open', 'settling']);
    // A wake-up that follows the result opens the reply again.
    expect(run([init, result, init, { type: 'assistant' }, result])).toEqual(['open', 'settling', 'open', 'open', 'settling']);
    // Background work is followed by its start and its report when the list of tasks is not sent.
    expect(run([init, { type: 'system', subtype: 'task_started', task_id: 't', is_backgrounded: true }, result, { type: 'system', subtype: 'task_notification', task_id: 't' }])).toEqual(['open', 'open', 'open', 'settling']);
  });

  it("does not take a sub-agent's own model calls for the reply starting again", () => {
    expect(run([state('running'), init, result, { type: 'assistant', parent_tool_use_id: 'x' }, state('idle')]).at(-1)).toBe('ended');
  });
});

describe('reply timing', () => {
  it('writes one plain line per reply', () => {
    expect(timingLine('Claude Code', { firstEventMs: 2, firstOutputMs: 412, firstTextMs: 412, note: 'process reused; CLI ready after 3 ms' })).toBe('Claude Code: first text after 412 ms (process reused; CLI ready after 3 ms; engine answered after 2 ms)');
    expect(timingLine('Codex', { firstEventMs: 1, firstOutputMs: 300, firstTextMs: 900 })).toBe('Codex: first text after 900 ms (engine answered after 1 ms; first output after 300 ms)');
    expect(timingLine('opencode', { firstEventMs: 5, firstOutputMs: 80, totalMs: 300 })).toBe('opencode: no text; first output after 80 ms (engine answered after 5 ms)');
    expect(timingLine('opencode', { totalMs: 300 })).toBe('opencode: no output; ended after 300 ms');
  });

  it('measures from the hand-over to the first event, output and text, and keeps the last few', () => {
    let now = 1000;
    const timer = new TurnTimer<'a' | 'b'>(() => now);
    for (const first of [100, 200, 300, 400, 500, 600]) {
      timer.begin('a', 's1');
      expect(timer.watching('a', 's1')).toBe(true);
      expect(timer.watching('a', 's2')).toBe(false);
      expect(timer.watching('b', 's1')).toBe(false);
      now += 10;
      timer.event();
      now += 20;
      expect(timer.output('other', () => 'never asked')).toBeUndefined();
      now += first - 30;
      expect(timer.output('text', () => 'note')).toEqual({ firstEventMs: 10, firstOutputMs: 30, firstTextMs: first, note: 'note' });
      // Later text of the same reply is not a second first.
      expect(timer.output('text', () => 'again')).toBeUndefined();
      now += 50;
      expect(timer.end(() => 'unused')).toBeUndefined();
      expect(timer.watching('a', 's1')).toBe(false);
    }
    const kept = timer.recent().get('a')!;
    expect(kept.map((t) => t.firstTextMs)).toEqual([200, 300, 400, 500, 600]);
    expect(averageFirstText(kept)).toEqual({ ms: 400, count: 5 });
    expect(doctorTimingLine('A', kept)).toBe('A: first text after 600 ms (note; engine answered after 10 ms; first output after 30 ms). Average of the last 5: first text after 400 ms');
    expect(doctorTimingLine('B', [])).toBeUndefined();
  });

  it('reports a reply that never showed text when it ends, and forgets a message that was not handed over', () => {
    let now = 0;
    const timer = new TurnTimer(() => now);
    timer.begin('a', 's');
    now = 70;
    expect(timer.end(() => 'n')).toEqual({ totalMs: 70, note: 'n' });
    timer.begin('a', 's');
    timer.cancel();
    expect(timer.end(() => 'n')).toBeUndefined();
    expect(averageFirstText(timer.recent().get('a')!)).toBeUndefined();
  });
});
