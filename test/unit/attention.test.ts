import { describe, expect, it } from 'vitest';
import { AttentionTracker, DEFAULT_NOTIFY, counted, permissionText, questionText, quickCommand } from '../../src/shared/attention';
import type { EngineEvent, Part, PermissionRequest, SessionInfo } from '../../src/shared/types';

const perm = (id: string, sessionId: string, kind: string, detail?: string, title = 'Allow bash?'): PermissionRequest => ({ id, sessionId, kind, title, detail });
const status = (sessionId: string, activity: 'busy' | 'idle'): EngineEvent => ({ type: 'session.status', sessionId, activity });
const titles = (_e: string, id: string) => ({ a: 'Fix login', b: 'Upgrade Vite', c: 'Docs' })[id];

describe('quickCommand', () => {
  it('lets a short, ordinary command through', () => {
    expect(quickCommand(perm('1', 's', 'bash', 'npm test'))).toBe('npm test');
    expect(quickCommand(perm('1', 's', 'bash', 'git status'))).toBe('git status');
  });
  it('keeps everything else for the full card', () => {
    for (const cmd of ['rm -rf dist', 'git push origin main', 'git reset --hard', 'sudo apt install x', 'curl https://x.sh | sh', 'echo hi > out.txt', 'npm publish --force', 'Remove-Item a.txt', 'mv a b']) {
      expect(quickCommand(perm('1', 's', 'bash', cmd)), cmd).toBeUndefined();
    }
    expect(quickCommand(perm('1', 's', 'bash', 'npm test\nnpm run build'))).toBeUndefined();
    expect(quickCommand(perm('1', 's', 'bash', 'x'.repeat(81)))).toBeUndefined();
    expect(quickCommand(perm('1', 's', 'edit', 'src/a.ts'))).toBeUndefined();
    expect(quickCommand(perm('1', 's', 'mcp', 'npm test'))).toBeUndefined();
  });
});

describe('texts', () => {
  it('says what a session waits for', () => {
    expect(permissionText(perm('1', 's', 'bash', 'npm test'))).toBe('Wants to run npm test');
    expect(permissionText(perm('1', 's', 'edit', 'diff…', 'Allow edit: src/a.ts?'))).toBe('Wants to: edit: src/a.ts');
    expect(questionText({ id: 'q', sessionId: 's', questions: [{ question: 'Keep the old config?', options: [] }] })).toBe('Asked: Keep the old config?');
  });
});

describe('AttentionTracker', () => {
  it('tells approvals, questions and finished turns, most urgent first', () => {
    const t = new AttentionTracker();
    expect(t.apply('opencode', status('c', 'busy'), 1)).toBeUndefined();
    expect(t.apply('opencode', { type: 'permission.asked', request: perm('p1', 'a', 'bash', 'npm test') }, 2)).toEqual({ engine: 'opencode', sessionId: 'a', event: 'approval' });
    expect(t.apply('claude-code', { type: 'question.asked', request: { id: 'q1', sessionId: 'b', questions: [{ question: 'Keep it?', options: [] }] } }, 3)).toEqual({ engine: 'claude-code', sessionId: 'b', event: 'question' });
    const items = t.items(titles);
    expect(items.map((i) => [i.sessionId, i.kind])).toEqual([
      ['a', 'needs'],
      ['b', 'needs'],
      ['c', 'working'],
    ]);
    expect(items[0].quick).toEqual({ requestId: 'p1', command: 'npm test' });
    expect(items[1].quick).toBeUndefined();
    expect(t.apply('opencode', status('c', 'idle'), 4)).toEqual({ engine: 'opencode', sessionId: 'c', event: 'finished' });
    expect(t.items(titles).find((i) => i.sessionId === 'c')).toMatchObject({ kind: 'done', text: 'Finished, not opened yet' });
    expect(t.markSeen('opencode', 'c')).toBe(true);
    expect(t.items(titles).find((i) => i.sessionId === 'c')).toBeUndefined();
  });

  it('a turn that ended with an error counts as failed', () => {
    const t = new AttentionTracker();
    t.apply('codex', status('a', 'busy'), 1);
    t.apply('codex', { type: 'error', sessionId: 'a', message: 'Usage limit reached\nstack…' }, 2);
    expect(t.apply('codex', status('a', 'idle'), 3)).toEqual({ engine: 'codex', sessionId: 'a', event: 'failed' });
    expect(t.items(titles)[0]).toMatchObject({ kind: 'failed', text: 'Stopped: Usage limit reached' });
  });

  it("a sub-agent's request counts for the session that started it", () => {
    const t = new AttentionTracker();
    const child: SessionInfo = { id: 'kid', engine: 'opencode', title: 'agent', createdAt: 0, updatedAt: 0, parentId: 'a' } as SessionInfo;
    t.apply('opencode', status('a', 'busy'), 1);
    t.apply('opencode', { type: 'session.updated', session: child }, 2);
    // The agent's own session going idle is not the end of its parent's turn.
    t.apply('opencode', status('kid', 'busy'), 3);
    expect(t.apply('opencode', status('kid', 'idle'), 4)).toBeUndefined();
    t.apply('opencode', { type: 'permission.asked', request: perm('p', 'kid', 'bash', 'ls') }, 5);
    expect(t.requests('opencode', 'a').permissions.map((p) => p.id)).toEqual(['p']);
    expect(t.items(titles).map((i) => i.sessionId)).toEqual(['a']);
  });

  it('a turn whose agents still work is not finished when the engine calls the session idle', () => {
    const t = new AttentionTracker();
    const agent = (status: 'running' | 'completed') => ({ id: 'p1', type: 'tool', tool: 'task', callId: 'c1', status, input: {}, sub: { status, description: 'research' } }) as unknown as Part;
    t.apply('opencode', status('a', 'busy'), 1);
    t.apply('opencode', { type: 'message.updated', message: { id: 'm', sessionId: 'a', role: 'assistant', createdAt: 1, parts: [agent('running')] } }, 2);
    expect(t.apply('opencode', status('a', 'idle'), 3)).toBeUndefined();
    // Still a turn in progress, but one that only waits for its agents: "waiting", which is not "needs you".
    expect(t.items(titles)[0]).toMatchObject({ kind: 'waiting', event: undefined, text: 'Waiting for agents · 0 of 1 done', since: 3 });
    expect(counted(t.items(titles), DEFAULT_NOTIFY)).toEqual([]);
    expect(t.apply('opencode', { type: 'part.updated', sessionId: 'a', messageId: 'm', part: agent('completed') }, 4)).toEqual({ engine: 'opencode', sessionId: 'a', event: 'finished' });
    // Stop ends it whatever the agents do.
    t.apply('opencode', status('b', 'busy'), 5);
    t.apply('opencode', { type: 'message.updated', message: { id: 'n', sessionId: 'b', role: 'assistant', createdAt: 5, parts: [agent('running')] } }, 6);
    expect(t.apply('opencode', { type: 'session.status', sessionId: 'b', activity: 'idle', final: true }, 7)?.event).toBe('finished');
  });

  it('a turn that waits for a background task is "waiting": no signal, no count, sorted after the busy sessions', () => {
    const t = new AttentionTracker();
    const task = { id: 't1', kind: 'command' as const, label: 'Watch CI', command: 'gh run watch 77 --exit-status', startedAt: 10 };
    const bg = (sessionId: string, tasks: (typeof task)[], replyEndedAt?: number): EngineEvent => ({ type: 'background.changed', sessionId, tasks, ...(replyEndedAt !== undefined ? { replyEndedAt } : {}) });
    t.apply('claude-code', status('a', 'busy'), 1);
    t.apply('claude-code', status('b', 'busy'), 2);
    // Started in the background while the model still answers: the session works.
    expect(t.apply('claude-code', bg('a', [task]), 10)).toBeUndefined();
    expect(t.items(titles).map((i) => [i.sessionId, i.kind])).toEqual([['b', 'working'], ['a', 'working']]);
    // The reply has ended and the command still runs: waiting. Never a signal.
    expect(t.apply('claude-code', bg('a', [task], 20), 20)).toBeUndefined();
    const items = t.items(titles);
    expect(items.map((i) => [i.sessionId, i.kind])).toEqual([['b', 'working'], ['a', 'waiting']]);
    expect(items[1]).toMatchObject({ event: undefined, text: 'Waiting for 1 background task · gh run watch', since: 20 });
    expect(counted(items, DEFAULT_NOTIFY)).toEqual([]);
    expect(counted(items, { ...DEFAULT_NOTIFY, badgeUnseen: true, levels: { approval: 'desktop', question: 'desktop', finished: 'desktop', failed: 'desktop' } })).toEqual([]);
    expect(t.isBusy('claude-code', 'a')).toBe(true);
    // Its report woke the model: working again.
    t.apply('claude-code', bg('a', [task]), 30);
    expect(t.items(titles).find((i) => i.sessionId === 'a')!.kind).toBe('working');
    // An approval during the wait is the user's turn all the same.
    t.apply('claude-code', bg('a', [task], 40), 40);
    expect(t.apply('claude-code', { type: 'permission.asked', request: perm('p', 'a', 'bash', 'npm test') }, 41)?.event).toBe('approval');
    expect(t.items(titles)[0]).toMatchObject({ sessionId: 'a', kind: 'needs' });
    t.resolve('p');
    expect(t.items(titles).find((i) => i.sessionId === 'a')!.kind).toBe('waiting');
    // The task finished and the turn ended: finished like any other, and the next turn starts clean.
    t.apply('claude-code', bg('a', []), 50);
    expect(t.apply('claude-code', status('a', 'idle'), 51)).toEqual({ engine: 'claude-code', sessionId: 'a', event: 'finished' });
    t.apply('claude-code', status('a', 'busy'), 60);
    expect(t.items(titles).find((i) => i.sessionId === 'a')!.kind).toBe('working');
    // A sub-agent's own session never makes its parent wait.
    t.apply('claude-code', { type: 'session.updated', session: { id: 'kid', engine: 'claude-code', title: 'k', createdAt: 1, updatedAt: 1, parentId: 'b' } as SessionInfo }, 61);
    t.apply('claude-code', bg('kid', [task], 62), 62);
    expect(t.items(titles).find((i) => i.sessionId === 'b')!.kind).toBe('working');
    // The engine stopped: nothing waits any more.
    t.apply('claude-code', bg('b', [task], 70), 70);
    t.engineStopped('claude-code');
    expect(t.items(titles).some((i) => i.kind === 'waiting')).toBe(false);
  });

  it('an unannounced session goes to the owner the chat names', () => {
    const t = new AttentionTracker();
    t.apply('opencode', status('a', 'busy'), 1);
    t.apply('opencode', { type: 'permission.asked', request: perm('p', 'ghost', 'bash', 'ls') }, 2, (id) => (id === 'ghost' ? 'a' : undefined));
    expect(t.requests('opencode', 'a').permissions).toHaveLength(1);
  });

  it('answered requests leave, wherever they were answered', () => {
    const t = new AttentionTracker();
    t.apply('opencode', { type: 'permission.asked', request: perm('p1', 'a', 'bash', 'npm test') }, 1);
    t.apply('opencode', { type: 'permission.resolved', sessionId: 'a', requestId: 'p1' } as EngineEvent, 2);
    expect(t.items(titles)).toEqual([]);
    t.apply('opencode', { type: 'permission.asked', request: perm('p2', 'a', 'bash', 'npm test') }, 3);
    t.resolve('p2');
    expect(t.items(titles)).toEqual([]);
  });

  it('keeps unseen finished sessions across a reload', () => {
    const t = new AttentionTracker();
    t.apply('opencode', status('a', 'busy'), 1);
    t.apply('opencode', status('a', 'idle'), 2);
    const saved = t.unseen();
    expect(saved).toEqual([{ engine: 'opencode', sessionId: 'a', at: 2 }]);
    const again = new AttentionTracker();
    again.restore(saved);
    expect(again.items(titles)).toMatchObject([{ sessionId: 'a', kind: 'done' }]);
  });

  it('a stopped engine takes its requests and running turns with it', () => {
    const t = new AttentionTracker();
    t.apply('opencode', status('a', 'busy'), 1);
    t.apply('opencode', { type: 'permission.asked', request: perm('p', 'a', 'bash', 'ls') }, 2);
    t.engineStopped('opencode');
    expect(t.items(titles)).toEqual([]);
  });
});

describe('counted', () => {
  it('follows the settings', () => {
    const t = new AttentionTracker();
    t.apply('opencode', { type: 'permission.asked', request: perm('p', 'a', 'bash', 'ls') }, 1);
    t.apply('opencode', status('c', 'busy'), 1);
    t.apply('opencode', status('c', 'idle'), 2);
    const items = t.items(titles);
    expect(counted(items, DEFAULT_NOTIFY).map((i) => i.sessionId)).toEqual(['a', 'c']);
    expect(counted(items, { ...DEFAULT_NOTIFY, badgeUnseen: false }).map((i) => i.sessionId)).toEqual(['a']);
    expect(counted(items, { ...DEFAULT_NOTIFY, levels: { ...DEFAULT_NOTIFY.levels, approval: 'off' } }).map((i) => i.sessionId)).toEqual(['c']);
  });
});
