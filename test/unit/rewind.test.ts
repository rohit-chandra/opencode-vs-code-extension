import { describe, expect, it } from 'vitest';
import { filesChangedFrom, messageActions, promptText } from '../../src/shared/rewind';
import type { ChatMessage, EngineCapabilities, Part } from '../../src/shared/types';

const caps = (over: Partial<EngineCapabilities>): EngineCapabilities => ({ agents: false, fork: true, forkAt: false, rewind: false, checkpointed: false, share: false, undo: false, compact: false, images: false, mcpToggle: false, permissions: false, providerAuth: false, remoteSessions: false, steer: false, ...over });
const msg = (id: string, role: 'user' | 'assistant', parts: Part[] = [], extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, sessionId: 's', role, createdAt: 0, parts, ...extra });
const tool = (name: string, input: unknown, status: 'completed' | 'error' = 'completed'): Part => ({ id: `p${Math.random()}`, type: 'tool', tool: name, callId: 'c', status, input });

describe('filesChangedFrom', () => {
  const messages = [
    msg('u1', 'user'),
    msg('a1', 'assistant', [tool('Write', { file_path: '/p/a.ts' }), tool('Bash', { command: 'rm b' })]),
    msg('u2', 'user'),
    msg('a2', 'assistant', [tool('edit', { filePath: '/p/b.ts' }), tool('Edit', { file_path: '/p/a.ts' }), tool('Read', { file_path: '/p/c.ts' }), tool('Write', { file_path: '/p/failed.ts' }, 'error')]),
  ];
  it('lists the files written by editing tools from the message on, once each', () => {
    expect(filesChangedFrom(messages, 'u1')).toEqual(['/p/a.ts', '/p/b.ts']);
    expect(filesChangedFrom(messages, 'u2')).toEqual(['/p/b.ts', '/p/a.ts']);
  });
  it('is empty for a message that is not there', () => {
    expect(filesChangedFrom(messages, 'nope')).toEqual([]);
  });
});

describe('messageActions', () => {
  const user = msg('u1', 'user');
  it('offers nothing on replies, the extension\'s own messages, or engines that can do neither', () => {
    expect(messageActions(caps({ forkAt: true, rewind: true }), msg('a', 'assistant'), false)).toEqual({ fork: false, rewind: false });
    expect(messageActions(caps({ forkAt: true, rewind: true }), msg('local_1', 'user'), false)).toEqual({ fork: false, rewind: false });
    expect(messageActions(caps({}), user, false)).toEqual({ fork: false, rewind: false });
  });
  it('offers what the engine can do', () => {
    expect(messageActions(caps({ forkAt: true, rewind: true }), user, false)).toEqual({ fork: true, rewind: true });
    expect(messageActions(caps({ forkAt: true }), user, false)).toEqual({ fork: true, rewind: false });
  });
  it('waits for the reply, and says so', () => {
    expect(messageActions(caps({ forkAt: true, rewind: true }), user, true)).toMatchObject({ fork: false, rewind: false, why: expect.stringContaining('reply') });
  });
  it('needs a restore point where the engine works from restore points', () => {
    const c = caps({ forkAt: true, rewind: true, checkpointed: true });
    expect(messageActions(c, user, false)).toMatchObject({ fork: false, rewind: false, why: expect.stringContaining('restore point') });
    expect(messageActions(c, msg('u2', 'user', [], { checkpoint: true }), false)).toEqual({ fork: true, rewind: true });
  });
});

describe('promptText', () => {
  it('joins the text of a message and leaves attachments out', () => {
    expect(promptText(msg('u', 'user', [{ id: '1', type: 'text', text: 'one' }, { id: '2', type: 'file', filename: 'a', mime: 'text/plain', url: '/a' }, { id: '3', type: 'text', text: 'two' }]))).toBe('one\n\ntwo');
  });
});
