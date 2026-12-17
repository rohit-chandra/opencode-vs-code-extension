import { describe, expect, it } from 'vitest';
import { asideBranches, asideRequest, asideWithTranscript, transcriptText } from '../../src/shared/aside';
import type { ChatMessage } from '../../src/shared/types';

const msg = (id: string, role: 'user' | 'assistant', text: string): ChatMessage => ({ id, sessionId: 's', role, createdAt: 0, parts: [{ id: `${id}p`, type: 'text', text }] });

describe('side questions', () => {
  it('know which engines answer from the session itself', () => {
    expect(asideBranches('opencode')).toBe(true);
    expect(asideBranches('claude-code')).toBe(true);
    expect(asideBranches('codex')).toBe(false);
    expect(asideBranches('vscode-lm')).toBe(false);
    expect(asideBranches('direct')).toBe(false);
  });

  it('quote the selected text and tell the model not to act', () => {
    const text = asideRequest('What does sharding do?', "vitest's shard option");
    expect(text).toContain("> vitest's shard option");
    expect(text).toContain('What does sharding do?');
    expect(text).toMatch(/Do not run tools/);
  });

  it('copy the conversation without the extension\'s own messages, newest kept', () => {
    const messages = [msg('a', 'user', 'first question'), msg('local_shell1', 'assistant', 'command card'), msg('b', 'assistant', 'first answer')];
    const text = transcriptText(messages);
    expect(text).toContain('User:\nfirst question');
    expect(text).toContain('Assistant:\nfirst answer');
    expect(text).not.toContain('command card');
    const cut = transcriptText([msg('a', 'user', 'x'.repeat(500)), msg('b', 'assistant', 'the end')], 100);
    expect(cut).toContain('earlier messages left out');
    expect(cut.endsWith('the end')).toBe(true);
    expect(asideWithTranscript(messages, 'why?')).toContain('<conversation>');
  });
});
