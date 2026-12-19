import { describe, expect, it } from 'vitest';
import { LONG_TURN_MS, MOVE_GAP_MS, MOVE_NAMES, MOVE_SECONDS, Manners, QUEUE_KEEP_MS, SING_HOLD_MS, Singing, agentShow, moveAllowed, moveFor, movesSetting, nextMovesSetting, toolMove, turnKey } from '../../src/shared/avatarMoves';
import type { MoveContext, MoveState } from '../../src/shared/avatarMoves';
import { GUARD_DEFAULT } from '../../src/shared/guard';
import { NO_SECRETS } from '../../src/shared/vault';
import { NO_WORKFLOW } from '../../src/shared/workflow';
import type { ChatMessage, ToolPart } from '../../src/shared/types';
import { MOVE_SECONDS as AVATAR_SECONDS, freshExtra, movePose, singPose } from '../../webview/src/avatar/moves';
import type { Pose } from '../../webview/src/avatar/moves';

const NOW = 1_000_000_000;
const user = (id: string, createdAt = NOW - 1000): ChatMessage => ({ id, sessionId: 's1', role: 'user', createdAt, parts: [{ id: `${id}p`, type: 'text', text: 'go' }] });
const tool = (callId: string, command: string, status: ToolPart['status'], output = ''): ToolPart => ({ id: `${callId}p`, type: 'tool', tool: 'bash', callId, status, input: { command }, output });
const reply = (id: string, parts: ChatMessage['parts'], extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, sessionId: 's1', role: 'assistant', createdAt: NOW - 500, parts, ...extra });

function state(over: Partial<MoveState> = {}): MoveState {
  return {
    engine: 'opencode',
    sessionId: 's1',
    messages: [user('u1')],
    activity: 'busy',
    model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
    effort: undefined,
    providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, models: [{ providerId: 'anthropic', modelId: 'claude-sonnet-5-5', name: 'Sonnet', efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] }] }],
    plan: undefined,
    workflow: NO_WORKFLOW,
    guard: GUARD_DEFAULT,
    secrets: NO_SECRETS,
    companionCue: undefined,
    ...over,
  };
}
/** The same turn with one tool call in a new status. */
const withTool = (p: ToolPart, base = state()) => ({ ...base, messages: [...base.messages, reply('a1', [p])] });

describe('moveFor: which move a change calls for', () => {
  it('needs a previous state and fires only on a change', () => {
    const s = state();
    expect(moveFor(undefined, s)).toBeUndefined();
    expect(moveFor(s, s)).toBeUndefined();
  });

  it('cheers a passing test run and falls over a failing one', () => {
    const running = withTool(tool('c1', 'npx vitest run', 'running'));
    expect(moveFor(running, withTool(tool('c1', 'npx vitest run', 'completed', 'Tests  12 passed (12)')))).toBe('victory');
    expect(moveFor(running, withTool(tool('c1', 'npx vitest run', 'completed', ' Tests  2 failed | 10 passed (12)')))).toBe('pratfall');
    expect(moveFor(running, withTool(tool('c1', 'npm test', 'error')))).toBe('pratfall');
    // The same finished call in the next state is not news.
    const done = withTool(tool('c1', 'npx vitest run', 'completed'));
    expect(moveFor(done, { ...done, messages: [...done.messages] })).toBeUndefined();
  });

  it('falls over a failed build, but a build that works is not news', () => {
    const running = withTool(tool('c1', 'npm run build', 'running'));
    expect(moveFor(running, withTool(tool('c1', 'npm run build', 'error')))).toBe('pratfall');
    expect(moveFor(running, withTool(tool('c1', 'npm run build', 'completed')))).toBeUndefined();
  });

  it('knows commits, pushes and pull requests', () => {
    expect(toolMove(tool('c', 'git commit -m "fix"', 'completed', '[main 1a2b3c] fix'))).toBe('commit');
    expect(toolMove(tool('c', 'git -C repo commit -am x', 'completed'))).toBe('commit');
    expect(toolMove(tool('c', 'git commit -m x', 'completed', 'nothing to commit, working tree clean'))).toBeUndefined();
    expect(toolMove(tool('c', 'git commit -m x', 'error'))).toBeUndefined();
    expect(toolMove(tool('c', 'git push origin main', 'completed'))).toBe('launch');
    expect(toolMove(tool('c', 'git push', 'completed', ' ! [rejected]  main -> main (fetch first)'))).toBeUndefined();
    expect(toolMove(tool('c', 'gh pr create --fill', 'completed'))).toBe('launch');
    expect(toolMove({ id: 'p', type: 'tool', tool: 'mcp__github__create_pull_request', callId: 'c', status: 'completed', input: { title: 'x' } })).toBe('launch');
    expect(toolMove(tool('c', 'git status', 'completed'))).toBeUndefined();
    expect(toolMove(tool('c', 'echo "git commit"', 'completed'))).toBeUndefined();
    // Several at once: the push wins over the commit.
    const running = withTool(tool('c1', 'git add . && git commit -m x && git push', 'running'));
    expect(moveFor(running, withTool(tool('c1', 'git add . && git commit -m x && git push', 'completed')))).toBe('launch');
  });

  it('powers up for a turn at the highest effort, an approved plan and a goal', () => {
    const idle = state({ activity: 'idle' });
    expect(moveFor(idle, state({ effort: 'max' }))).toBe('powerUp');
    expect(moveFor(idle, state({ effort: 'high' }))).toBeUndefined();
    const plan = { engine: 'opencode' as const, sessionId: 's1', sessionTitle: 'x', source: 'x', text: 'x', status: 'waiting' as const, comments: [], revision: 1 };
    expect(moveFor(state({ plan }), state({ plan: { ...plan, status: 'approved' } }))).toBe('powerUp');
    const goal = { id: 'g1', engine: 'opencode' as const, text: 'x', check: 'npm test', maxRounds: 5, maxCost: 0, startedAt: NOW, cost: 0, costKnown: true, rounds: [], status: 'running' as const };
    expect(moveFor(state(), state({ workflow: { ...NO_WORKFLOW, goal } }))).toBe('powerUp');
    expect(moveFor(state({ workflow: { ...NO_WORKFLOW, goal } }), state({ workflow: { ...NO_WORKFLOW, goal: { ...goal, status: 'reached' } } }))).toBe('bigDance');
  });

  it('dances after a long turn that ended well, not after a short or a failed one', () => {
    const long = [user('u1', NOW - LONG_TURN_MS - 1000)];
    const busy = state({ messages: long });
    expect(moveFor(busy, state({ activity: 'idle', messages: [...long, reply('a1', [{ id: 't', type: 'text', text: 'done' }])] }), NOW)).toBe('bigDance');
    expect(moveFor(busy, state({ activity: 'idle', messages: [...long, reply('a1', [], { error: 'boom' })] }), NOW)).toBeUndefined();
    const short = [user('u1', NOW - 60_000)];
    expect(moveFor(state({ messages: short }), state({ activity: 'idle', messages: [...short, reply('a1', [])] }), NOW)).toBeUndefined();
  });

  it('halts when the guard stops something in this session, and pockets a saved secret', () => {
    const stop = { engine: 'opencode' as const, sessionId: 's1', command: 'rm -rf /', reason: 'x' };
    expect(moveFor(state(), state({ guard: { ...GUARD_DEFAULT, stops: [stop] } }))).toBe('halt');
    expect(moveFor(state(), state({ guard: { ...GUARD_DEFAULT, stops: [{ ...stop, sessionId: 'other' }] } }))).toBeUndefined();
    expect(moveFor(state(), state({ secrets: { ...NO_SECRETS, saved: [{ name: 'gh' } as never] } }))).toBe('pocketKey');
  });

  it('breathes for a compaction, spins back for a rewind or fork, sweeps for a model switch', () => {
    const compacted = state({ messages: [user('u1'), reply('c', [{ id: 'cn', type: 'notice', level: 'info', text: 'Conversation compacted' }])] });
    expect(moveFor(state(), compacted)).toBe('deepBreath');
    expect(moveFor(state(), state({ companionCue: { kind: 'compact', nonce: 1 } }))).toBe('deepBreath');
    // A fork opens another session: the cue still counts.
    expect(moveFor(state(), state({ sessionId: 's2', companionCue: { kind: 'rewind', nonce: 1 } }))).toBe('rewind');
    expect(moveFor(state({ companionCue: { kind: 'rewind', nonce: 1 } }), state({ companionCue: { kind: 'rewind', nonce: 1 } }))).toBeUndefined();
    expect(moveFor(state(), state({ model: { providerId: 'openai', modelId: 'gpt-6' } }))).toBe('colourSweep');
    expect(moveFor(state({ model: undefined }), state())).toBeUndefined();
  });

  it('sweats at a budget warning and falls over a failing test run in the terminal', () => {
    const card = { month: '2026-12', level: '85', text: 'x', over: false };
    expect(moveFor(state(), state({ workflow: { ...NO_WORKFLOW, budgetCard: card } }))).toBe('sweat');
    expect(moveFor(state({ workflow: { ...NO_WORKFLOW, budgetCard: card } }), state({ workflow: { ...NO_WORKFLOW, budgetCard: card } }))).toBeUndefined();
    expect(moveFor(state(), state({ workflow: { ...NO_WORKFLOW, testCard: { id: 't1', headline: 'x', runner: 'vitest' } } }))).toBe('pratfall');
  });

  it('takes another session as history, not news', () => {
    const other = { ...withTool(tool('c1', 'npm test', 'completed')), sessionId: 's2' };
    expect(moveFor(state(), other)).toBeUndefined();
  });
});

describe('the setting', () => {
  it('reads and cycles all, subtle, off', () => {
    expect(movesSetting(undefined)).toBe('all');
    expect(movesSetting('nonsense')).toBe('all');
    expect(movesSetting('subtle')).toBe('subtle');
    expect([nextMovesSetting('all'), nextMovesSetting('subtle'), nextMovesSetting('off'), nextMovesSetting(undefined)]).toEqual(['subtle', 'off', 'all', 'subtle']);
  });
  it('subtle has no dances, aura or copies; off has nothing', () => {
    expect(moveAllowed('commit', 'subtle')).toBe(true);
    expect(moveAllowed('victory', 'subtle')).toBe(false);
    expect(moveAllowed('danceFloss', 'subtle')).toBe(false);
    expect(moveAllowed('commit', 'off')).toBe(false);
    expect(agentShow(7, 'all')).toEqual({ clones: 4, aura: 2 });
    expect(agentShow(3, 'all')).toEqual({ clones: 3, aura: 1 });
    expect(agentShow(2, undefined)).toEqual({ clones: 2, aura: 0 });
    expect(agentShow(7, 'subtle')).toEqual({ clones: 0, aura: 0 });
    expect(agentShow(7, 'off')).toEqual({ clones: 0, aura: 0 });
  });
});

describe('manners', () => {
  const ctx = (over: Partial<MoveContext> = {}): MoveContext => ({ setting: 'all', turn: 's1|u1', reduced: false, busy: false, ...over });

  it('plays one at a time, at least the gap apart, with a queue of one where the newest wins', () => {
    const m = new Manners();
    expect(m.offer('commit', 0, ctx())).toEqual({ move: 'commit' });
    expect(m.offer('launch', 500, ctx())).toBeUndefined();
    expect(m.offer('halt', 600, ctx())).toBeUndefined();
    expect(m.pending).toBe('halt');
    expect(m.poll(MOVE_GAP_MS - 1, ctx())).toBeUndefined();
    expect(m.nextPoll(1000)).toBe(MOVE_GAP_MS - 1000);
    expect(m.poll(MOVE_GAP_MS, ctx())).toEqual({ move: 'halt' });
    expect(m.pending).toBeUndefined();
  });

  it('drops a queued move that waited too long', () => {
    const m = new Manners();
    m.offer('commit', 0, ctx({ busy: true }));
    expect(m.pending).toBe('commit');
    expect(m.poll(QUEUE_KEEP_MS + 1, ctx())).toBeUndefined();
    expect(m.pending).toBeUndefined();
  });

  it('waits while the user is busy (typing, hidden, asleep, carried) and plays after', () => {
    const m = new Manners();
    expect(m.offer('sweat', 0, ctx({ busy: true }))).toBeUndefined();
    expect(m.poll(1000, ctx({ busy: true }))).toBeUndefined();
    expect(m.poll(2000, ctx())).toEqual({ move: 'sweat' });
  });

  it('plays nothing with reduced motion or the setting off, and no dances when subtle', () => {
    const m = new Manners();
    expect(m.offer('commit', 0, ctx({ reduced: true }))).toBeUndefined();
    expect(m.offer('commit', 0, ctx({ setting: 'off' }))).toBeUndefined();
    expect(m.offer('victory', 0, ctx({ setting: 'subtle' }))).toBeUndefined();
    expect(m.pending).toBeUndefined();
    expect(m.offer('commit', 0, ctx({ setting: 'subtle' }))).toEqual({ move: 'commit' });
  });

  it('dances at most once per turn', () => {
    const m = new Manners();
    expect(m.offer('victory', 0, ctx())).toEqual({ move: 'victory' });
    expect(m.offer('bigDance', MOVE_GAP_MS * 2, ctx())).toBeUndefined();
    expect(m.offer('bigDance', MOVE_GAP_MS * 3, ctx({ turn: 's1|u2' }))).toEqual({ move: 'bigDance' });
  });

  it('lets a double-click dance skip the gap, but not a move that is playing or a busy user', () => {
    const m = new Manners();
    m.offer('commit', 0, ctx());
    expect(m.offer('danceRobot', 500, ctx(), { user: true })).toBeUndefined();
    expect(m.offer('danceRobot', MOVE_SECONDS.commit * 1000 + 1, ctx(), { user: true })).toEqual({ move: 'danceRobot' });
    expect(m.offer('danceTwist', 9000, ctx({ busy: true }), { user: true })).toBeUndefined();
    expect(m.offer('danceTwist', 9000, ctx({ setting: 'subtle' }), { user: true })).toBeUndefined();
  });

  it('carries the colour a sweep goes to', () => {
    expect(new Manners().offer('colourSweep', 0, ctx(), { to: '#D97757' })).toEqual({ move: 'colourSweep', to: '#D97757' });
  });

  it('names the turn by its session and the user message that started it', () => {
    expect(turnKey({ sessionId: 's1', messages: [user('u1'), reply('a1', []), user('u2'), reply('a2', [])] })).toBe('s1|u2');
  });
});

describe('singing', () => {
  it('sings only while recording and speaking, and holds through short pauses', () => {
    const s = new Singing();
    expect(s.update(true, 0.1, 0)).toBe(false);
    expect(s.update(true, 0.6, 100)).toBe(true);
    expect(s.update(true, 0.1, 100 + SING_HOLD_MS - 1)).toBe(true);
    expect(s.update(true, 0.1, 100 + SING_HOLD_MS + 1)).toBe(false);
    expect(s.update(true, 0.6, 2000)).toBe(true);
    expect(s.update(false, 0.9, 2010)).toBe(false);
    expect(s.update(true, Number.NaN, 2020)).toBe(false);
  });
});

describe('the pose maths', () => {
  const pose = (): Pose => ({ yaw: 0, pitch: 0, roll: 0, squash: 0, lift: 0, earDroop: 0, ant: 0, lx: -1, ly: -0.28, lz: 0.22, rx: 1, ry: -0.28, rz: 0.22, rRotZ: 0 });

  it('uses the same move list and lengths as the decisions', () => {
    expect(AVATAR_SECONDS).toBe(MOVE_SECONDS);
  });

  it('gives every move finite numbers from start to end, and returns him to his pose at the end', () => {
    for (const name of MOVE_NAMES) {
      const dur = MOVE_SECONDS[name];
      for (let u = 0; u <= dur; u += 0.05) {
        const p = pose();
        const e = freshExtra();
        movePose(name, u, p, e);
        for (const v of [...Object.values(p), e.x, e.y, e.spin, e.tiltX, e.tiltZ, e.bench, ...e.feet.flatMap((f) => [f.x, f.y, f.z, f.rx])]) expect(Number.isFinite(v), `${name} at ${u}`).toBe(true);
      }
      const p = pose();
      const e = freshExtra();
      movePose(name, dur, p, e);
      expect(Math.abs(e.x) + Math.abs(e.y) + Math.abs(e.tiltX) + Math.abs(e.tiltZ), name).toBeLessThan(0.02);
      // A whole number of turns: he faces the viewer again.
      expect(Math.abs(Math.sin(e.spin)), name).toBeLessThan(0.02);
    }
  });

  it('leaves the pose alone at zero singing', () => {
    const p = pose();
    const e = freshExtra();
    singPose(1.3, 0, p, e);
    expect(p).toEqual(pose());
    expect(e.bench).toBe(1);
  });
});
