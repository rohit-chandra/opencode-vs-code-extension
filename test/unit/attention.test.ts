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
    expect(t.items(titles)[0]).toMatchObject({ kind: 'working' });
    expect(t.apply('opencode', { type: 'part.updated', sessionId: 'a', messageId: 'm', part: agent('completed') }, 4)).toEqual({ engine: 'opencode', sessionId: 'a', event: 'finished' });
    // Stop ends it whatever the agents do.
    t.apply('opencode', status('b', 'busy'), 5);
    t.apply('opencode', { type: 'message.updated', message: { id: 'n', sessionId: 'b', role: 'assistant', createdAt: 5, parts: [agent('running')] } }, 6);
    expect(t.apply('opencode', { type: 'session.status', sessionId: 'b', activity: 'idle', final: true }, 7)?.event).toBe('finished');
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
