import { describe, expect, it } from 'vitest';
import { SILENT_AFTER_MS, isWaiting, isWaitingKind, lastOutputLine, recentOutput, shortCommand, statusElapsed, statusText, turnStatus, waitingCount, waitingText } from '../../src/shared/turnStatus';
import type { BackgroundTask, TurnFacts, TurnStatus } from '../../src/shared/turnStatus';
import { ATTENTION_RANK, panelTitle } from '../../src/shared/attention';

const T0 = 1_000_000;
const task = (id: string, over: Partial<BackgroundTask> = {}): BackgroundTask => ({ id, kind: 'command', label: 'Watch the CI run', command: 'gh run watch 21754 --exit-status', startedAt: T0, ...over });
const facts = (over: Partial<TurnFacts> = {}): TurnFacts => ({
  activity: 'busy',
  engineName: 'Claude Code',
  thinking: false,
  writing: false,
  background: { tasks: [] },
  agents: { running: 0, total: 0 },
  lastEventAt: T0,
  ...over,
});
/** Run a sequence of moments through the function the way the view does: each result is the next call's `prev`. */
function play(steps: [number, Partial<TurnFacts>][]): (TurnStatus | undefined)[] {
  let prev: TurnStatus | undefined;
  return steps.map(([at, f]) => (prev = turnStatus(facts({ lastEventAt: at, ...f }), at, prev)));
}

describe('turnStatus: one state at a time', () => {
  it('says nothing when no turn is open', () => {
    expect(turnStatus(facts({ activity: 'idle' }), T0)).toBeUndefined();
    // Not even with something still listed in the background.
    expect(turnStatus(facts({ activity: 'idle', background: { tasks: [task('t')], replyEndedAt: T0 } }), T0)).toBeUndefined();
  });

  it('A: Thinking, with a spinner, only while the thinking streams', () => {
    expect(turnStatus(facts({ thinking: true }), T0)).toMatchObject({ kind: 'thinking', text: 'Thinking', icon: 'spinner', timed: true, since: T0 });
  });

  it('B: Working when the turn is open and nothing else is known', () => {
    expect(turnStatus(facts(), T0)).toMatchObject({ kind: 'working', text: 'Working', icon: 'spinner', timed: true });
  });

  it('C: names the command of a running tool call, and keeps the verbs of the other tools', () => {
    const run = turnStatus(facts({ tool: { callId: 'c1', name: 'Bash', work: 'run', command: 'npm  run build\n&& npm test', startedAt: T0 - 5000 } }), T0)!;
    expect(run).toMatchObject({ kind: 'tool', text: 'Running', code: 'npm run build && npm test', icon: 'spinner', since: T0 - 5000 });
    expect(statusText(run, T0)).toBe('Running · npm run build && npm test · 5s');
    expect(turnStatus(facts({ tool: { callId: 'c2', name: 'Edit', work: 'edit' } }), T0)).toMatchObject({ kind: 'tool', text: 'Editing with Edit' });
    expect(turnStatus(facts({ tool: { callId: 'c2', name: 'Edit', work: 'edit' } }), T0)!.code).toBeUndefined();
    expect(turnStatus(facts({ tool: { callId: 'c3', name: 'grep', work: 'search' } }), T0)).toMatchObject({ text: 'Looking with grep' });
    // A tool that runs something but names no command line.
    expect(turnStatus(facts({ tool: { callId: 'c4', name: 'mockmcp_add', work: 'run' } }), T0)).toMatchObject({ text: 'Running mockmcp_add' });
    // A very long command is cut, on one line.
    expect(turnStatus(facts({ tool: { callId: 'c5', name: 'Bash', work: 'run', command: 'x'.repeat(200) } }), T0)!.code).toHaveLength(60);
  });

  it('D: waits for a background task once the reply has ended, with an hourglass and no spinner', () => {
    const s = turnStatus(facts({ background: { tasks: [task('t1')], replyEndedAt: T0 - 252_000 } }), T0)!;
    expect(s).toMatchObject({ kind: 'background', text: 'Waiting for 1 background task', code: 'gh run watch', icon: 'hourglass', timed: true, since: T0 - 252_000 });
    expect(statusText(s, T0)).toBe('Waiting for 1 background task · gh run watch · 4m 12s');
    expect(isWaitingKind(s.kind)).toBe(true);
    const two = turnStatus(facts({ background: { tasks: [task('t1'), task('t2', { kind: 'monitor', command: 'tail -f build.log' })], replyEndedAt: T0 } }), T0)!;
    expect(two).toMatchObject({ text: 'Waiting for 2 background tasks', code: 'gh run watch +1' });
  });

  it('D counts background agents with the commands', () => {
    const s = turnStatus(facts({ background: { tasks: [task('t1'), task('a1', { kind: 'agent', label: 'Research', command: undefined })], replyEndedAt: T0 }, agents: { running: 1, total: 1 } }), T0)!;
    expect(s).toMatchObject({ kind: 'background', text: 'Waiting for 2 background tasks' });
  });

  it('a background task alone is not a wait: while the model still answers, the line says what the model does', () => {
    const bg = { tasks: [task('t1')] };
    expect(turnStatus(facts({ background: bg }), T0)).toMatchObject({ kind: 'working' });
    expect(turnStatus(facts({ background: bg, thinking: true }), T0)).toMatchObject({ kind: 'thinking' });
    // The reply had ended, and a report woke the model: it produces again.
    const ended = { tasks: [task('t1')], replyEndedAt: T0 };
    expect(turnStatus(facts({ background: ended, writing: true }), T0)).toMatchObject({ kind: 'writing' });
    expect(turnStatus(facts({ background: ended, tool: { callId: 'c', name: 'Read', work: 'search' } }), T0)).toMatchObject({ kind: 'tool' });
  });

  it('E: waits for agents, k of n done, still icon', () => {
    const s = turnStatus(facts({ agents: { running: 2, total: 3, waitingSince: T0 - 61_000 } }), T0)!;
    expect(s).toMatchObject({ kind: 'agents', text: 'Waiting for agents · 1 of 3 done', icon: 'agents', timed: true, since: T0 - 61_000 });
    expect(statusText(s, T0)).toBe('Waiting for agents · 1 of 3 done · 1m 01s');
    // Background agents of an engine that reports them as tasks, after the reply ended: the same state.
    const bg = turnStatus(facts({ background: { tasks: [task('a1', { kind: 'agent', command: undefined })], replyEndedAt: T0 - 2000 }, agents: { running: 1, total: 2 } }), T0)!;
    expect(bg).toMatchObject({ kind: 'agents', text: 'Waiting for agents · 1 of 2 done', since: T0 - 2000 });
    // The last agent has just reported and the turn is about to end.
    expect(turnStatus(facts({ agents: { running: 0, total: 2, waitingSince: T0 } }), T0)).toMatchObject({ kind: 'agents', text: 'Waiting for agents' });
  });

  it('F: a retry says what the engine says, and invents no countdown', () => {
    expect(turnStatus(facts({ activity: 'retry', activityDetail: 'Retrying (attempt 2): overloaded' }), T0)).toMatchObject({ kind: 'retry', text: 'Retrying (attempt 2): overloaded', timed: false });
    expect(turnStatus(facts({ activity: 'retry' }), T0)).toMatchObject({ kind: 'retry', text: 'Retrying…' });
    expect(statusText(turnStatus(facts({ activity: 'retry', activityDetail: 'Retrying in 12s · rate limit' }), T0 + 90_000)!, T0 + 90_000)).toBe('Retrying in 12s · rate limit');
    // A retry is said even while something waits in the background.
    expect(turnStatus(facts({ activity: 'retry', background: { tasks: [task('t')], replyEndedAt: T0 } }), T0)).toMatchObject({ kind: 'retry' });
  });

  it('G: after 30 s without a word, and nothing else to say, it says so with a clock', () => {
    expect(turnStatus(facts({ lastEventAt: T0 }), T0 + SILENT_AFTER_MS - 1)).toMatchObject({ kind: 'working' });
    const s = turnStatus(facts({ lastEventAt: T0 }), T0 + 42_000)!;
    expect(s).toMatchObject({ kind: 'silent', text: 'No word from Claude Code for 42s', icon: 'clock', timed: false, since: T0 });
    expect(turnStatus(facts({ lastEventAt: T0, engineName: 'opencode' }), T0 + 95_000)!.text).toBe('No word from opencode for 1m 35s');
    // Not while something explains the silence.
    expect(turnStatus(facts({ lastEventAt: T0, tool: { callId: 'c', name: 'Bash', work: 'run', command: 'sleep 600' } }), T0 + 42_000)).toMatchObject({ kind: 'tool' });
    expect(turnStatus(facts({ lastEventAt: T0, background: { tasks: [task('t')], replyEndedAt: T0 } }), T0 + 42_000)).toMatchObject({ kind: 'background' });
    expect(turnStatus(facts({ lastEventAt: T0, agents: { running: 1, total: 1, waitingSince: T0 } }), T0 + 42_000)).toMatchObject({ kind: 'agents' });
    expect(turnStatus(facts({ lastEventAt: T0, activity: 'retry' }), T0 + 42_000)).toMatchObject({ kind: 'retry' });
  });
});

describe('turnStatus: transitions and timers', () => {
  it('a state that goes on keeps the moment it began; a new state starts its own timer', () => {
    const [a, b, c, d, e] = play([
      [T0, { thinking: true }],
      [T0 + 4000, { thinking: true }],
      [T0 + 5000, {}],
      [T0 + 9000, {}],
      [T0 + 9500, { thinking: true }],
    ]);
    expect(a).toMatchObject({ kind: 'thinking', since: T0 });
    expect(b).toMatchObject({ kind: 'thinking', since: T0 });
    expect(statusElapsed(b!, T0 + 4000)).toBe('4s');
    // Thinking -> Working: the timer does not carry on from the start of the turn.
    expect(c).toMatchObject({ kind: 'working', since: T0 + 5000 });
    expect(d).toMatchObject({ kind: 'working', since: T0 + 5000 });
    expect(statusElapsed(d!, T0 + 9000)).toBe('4s');
    // Working -> Thinking again: from now, not from the first thought.
    expect(e).toMatchObject({ kind: 'thinking', since: T0 + 9500 });
    expect(statusElapsed(e!, T0 + 9500)).toBe('');
  });

  it('each tool call has its own timer, from when the call started', () => {
    const bash = (callId: string, startedAt?: number) => ({ tool: { callId, name: 'Bash', work: 'run' as const, command: 'npm test', startedAt } });
    const [a, b, c, d] = play([
      [T0, bash('c1', T0 - 300)],
      [T0 + 3000, bash('c1', T0 - 300)],
      [T0 + 3100, bash('c2')],
      [T0 + 8000, bash('c2')],
    ]);
    expect(a!.since).toBe(T0 - 300);
    expect(b!.since).toBe(T0 - 300);
    // The engine gives no start time for the second call: it counts from when it was first seen.
    expect(c).toMatchObject({ key: 'tool:c2', since: T0 + 3100 });
    expect(d!.since).toBe(T0 + 3100);
  });

  it('Working -> tool -> Working -> waiting for a background task -> the model again -> waiting again -> over', () => {
    const bg = (replyEndedAt?: number) => ({ background: { tasks: [task('t1')], ...(replyEndedAt !== undefined ? { replyEndedAt } : {}) } });
    const s = play([
      [T0, {}],
      [T0 + 1000, { tool: { callId: 'c1', name: 'Bash', work: 'run', command: 'gh run watch 1', startedAt: T0 + 1000 } }],
      [T0 + 2000, bg()],
      [T0 + 3000, bg(T0 + 3000)],
      [T0 + 200_000, bg(T0 + 3000)],
      // A monitor event woke the model.
      [T0 + 201_000, { ...bg(), writing: true }],
      [T0 + 203_000, bg(T0 + 203_000)],
      [T0 + 260_000, { ...bg(T0 + 203_000), lastEventAt: T0 + 203_000 }],
      [T0 + 261_000, { activity: 'idle' }],
    ]);
    expect(s.map((x) => x?.kind)).toEqual(['working', 'tool', 'working', 'background', 'background', 'writing', 'background', 'background', undefined]);
    expect(s[2]!.since).toBe(T0 + 2000);
    expect(s[3]!.since).toBe(T0 + 3000);
    expect(statusElapsed(s[4]!, T0 + 200_000)).toBe('3m 17s');
    // The second wait counts from the second end of the reply, not from the first.
    expect(s[6]!.since).toBe(T0 + 203_000);
    expect(statusElapsed(s[7]!, T0 + 260_000)).toBe('57s');
    // Nothing was heard for almost a minute, and it is still a wait, not "No word from".
    expect(s[7]!.kind).toBe('background');
  });

  it('a wait that began before the view opened counts from when the reply ended, not from now', () => {
    const s = turnStatus(facts({ background: { tasks: [task('t')], replyEndedAt: T0 - 600_000 } }), T0)!;
    expect(statusElapsed(s, T0)).toBe('10m 00s');
    const e = turnStatus(facts({ agents: { running: 1, total: 1, waitingSince: T0 - 30_000 } }), T0)!;
    expect(statusElapsed(e, T0)).toBe('30s');
  });

  it('agents -> the model answers their report -> Working: the wait ends when the model produces again', () => {
    const s = play([
      [T0, { agents: { running: 1, total: 2, waitingSince: T0 } }],
      [T0 + 5000, { agents: { running: 0, total: 2, waitingSince: T0 }, writing: true }],
      [T0 + 6000, { agents: { running: 0, total: 2 } }],
    ]);
    expect(s.map((x) => x?.kind)).toEqual(['agents', 'writing', 'working']);
    expect(s[2]!.since).toBe(T0 + 6000);
  });

  it('silence starts at the last word and ends with the next one', () => {
    const s = play([
      [T0, {}],
      [T0 + 31_000, { lastEventAt: T0 }],
      [T0 + 50_000, { lastEventAt: T0 }],
      [T0 + 51_000, { lastEventAt: T0 + 51_000 }],
      [T0 + 52_000, { lastEventAt: T0 + 51_000, activity: 'retry', activityDetail: 'Retrying (attempt 1): timeout' }],
      [T0 + 53_000, { lastEventAt: T0 + 53_000 }],
    ]);
    expect(s.map((x) => x?.kind)).toEqual(['working', 'silent', 'silent', 'working', 'retry', 'working']);
    expect(s[1]!.text).toBe('No word from Claude Code for 31s');
    expect(s[2]!.text).toBe('No word from Claude Code for 50s');
    expect(s[2]!.since).toBe(T0);
    // Back to Working: a new stretch with its own timer.
    expect(s[3]!.since).toBe(T0 + 51_000);
    expect(s[5]!.since).toBe(T0 + 53_000);
  });

  it('writing shows no timer, and no state shows one in its first second', () => {
    const w = turnStatus(facts({ writing: true }), T0)!;
    expect(statusElapsed(w, T0 + 20_000)).toBe('');
    const t = turnStatus(facts({ thinking: true }), T0)!;
    expect(statusElapsed(t, T0 + 900)).toBe('');
    expect(statusElapsed(t, T0 + 1000)).toBe('1s');
    expect(statusText(t, T0 + 75_000)).toBe('Thinking · 1m 15s');
  });
});

describe('waiting, in words', () => {
  it('shortCommand keeps what runs and drops how', () => {
    expect(shortCommand('gh run watch 21754 --exit-status')).toBe('gh run watch');
    expect(shortCommand('npm test')).toBe('npm test');
    expect(shortCommand('CI=1 FORCE_COLOR=0 npm run build -- --watch')).toBe('npm run build');
    expect(shortCommand('node scripts/build.mjs --watch')).toBe('node scripts/build.mjs');
    expect(shortCommand('  sleep 600 && echo done')).toBe('sleep');
    expect(shortCommand('tail -f log.txt | grep ERROR')).toBe('tail');
    expect(shortCommand('first line\nsecond line')).toBe('first line');
    expect(shortCommand('averyveryverylongprogramname_that_goes_on_and_on_and_on --x')).toHaveLength(40);
    expect(shortCommand('')).toBe('');
  });

  it('isWaiting: only when the reply has ended with tasks left, or the engine went idle with agents at work', () => {
    expect(isWaiting({ tasks: [] }, false)).toBe(false);
    expect(isWaiting({ tasks: [task('t')] }, false)).toBe(false);
    expect(isWaiting({ tasks: [task('t')], replyEndedAt: T0 }, false)).toBe(true);
    expect(isWaiting({ tasks: [] }, true)).toBe(true);
    // A reply end without anything left is not a wait.
    expect(isWaiting({ tasks: [], replyEndedAt: T0 }, false)).toBe(false);
  });

  it('waitingText names the task for History and tooltips', () => {
    expect(waitingText({ tasks: [task('t')], replyEndedAt: T0 }, { running: 0, total: 0 })).toBe('Waiting for 1 background task · gh run watch');
    expect(waitingText({ tasks: [task('t', { command: undefined })], replyEndedAt: T0 }, { running: 0, total: 0 })).toBe('Waiting for 1 background task · Watch the CI run');
    expect(waitingText({ tasks: [task('t'), task('u')], replyEndedAt: T0 }, { running: 1, total: 1 })).toBe('Waiting for 3 background tasks · gh run watch');
    expect(waitingText({ tasks: [] }, { running: 2, total: 5 })).toBe('Waiting for agents · 3 of 5 done');
    expect(waitingText({ tasks: [] }, { running: 0, total: 0 })).toBe('Waiting for agents');
    expect(waitingCount({ tasks: [task('t'), task('a', { kind: 'agent' })] }, 1)).toBe(2);
  });

  it('output: the last line that says something, and the last few lines', () => {
    const t = task('t', { output: 'Refreshing run status every 3 seconds.\n\n* build in progress\n  ✓ lint\n\n' });
    expect(lastOutputLine(t)).toBe('  ✓ lint');
    expect(recentOutput(t, 2)).toEqual(['* build in progress', '  ✓ lint']);
    expect(lastOutputLine(task('t'))).toBeUndefined();
    expect(recentOutput(task('t', { output: '\n' }))).toEqual([]);
    expect(lastOutputLine(task('t', { output: 'x'.repeat(400) }))).toHaveLength(160);
  });
});

describe('waiting is never "needs you"', () => {
  it('sorts after working and before finished', () => {
    expect(ATTENTION_RANK.needs).toBeLessThan(ATTENTION_RANK.working);
    expect(ATTENTION_RANK.working).toBeLessThan(ATTENTION_RANK.waiting);
    expect(ATTENTION_RANK.waiting).toBeLessThan(ATTENTION_RANK.done);
  });
  it('the editor tab says "· waiting" only while nothing needs the user', () => {
    expect(panelTitle(0, 0)).toBe('OpenHub');
    expect(panelTitle(0, 1)).toBe('OpenHub · waiting');
    expect(panelTitle(0, 3)).toBe('OpenHub · waiting');
    expect(panelTitle(1, 1)).toBe('OpenHub · 1 needs you');
    expect(panelTitle(2, 0)).toBe('OpenHub · 2 need you');
  });
});
