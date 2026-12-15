import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import { toFilePart } from '../../src/engines/opencode/engine';
import { mergeProviderLists } from '../../src/engines/opencode/mapping';
import { mapCommand, mapMcp, mapMessage, mapPart, mapPermission, mapProvider, mapSession, mapUsage } from '../../src/engines/opencode/mapping';

// Shapes below are copied from a real opencode 1.19 server.
describe('opencode mapping', () => {
  it('maps sessions and hides placeholder titles', () => {
    expect(mapSession({ id: 'ses_1', title: 'New session - 2026-11-19T02:11:06.184Z', time: { created: 5, updated: 9 } })).toEqual({ id: 'ses_1', engine: 'opencode', title: 'New session', createdAt: 5, updatedAt: 9, parentId: undefined, shareUrl: undefined });
    expect(mapSession({ id: 'ses_2', title: 'Fix auth', parentID: 'ses_1', share: { url: 'https://opncd.ai/s/x' }, time: { created: 1 } })).toMatchObject({ title: 'Fix auth', parentId: 'ses_1', shareUrl: 'https://opncd.ai/s/x', updatedAt: 1 });
  });

  it('maps an assistant message with usage, model and parts', () => {
    const m = mapMessage(
      { id: 'msg_a', sessionID: 'ses_1', role: 'assistant', modelID: 'mock-small', providerID: 'mock', agent: 'build', cost: 0.01, tokens: { input: 100, output: 25, reasoning: 5, cache: { read: 20, write: 0 } }, time: { created: 1, completed: 2 } },
      [
        { id: 'p0', sessionID: 'ses_1', messageID: 'msg_a', type: 'step-start' },
        { id: 'p1', sessionID: 'ses_1', messageID: 'msg_a', type: 'reasoning', text: 'hmm' },
        { id: 'p2', sessionID: 'ses_1', messageID: 'msg_a', type: 'text', text: 'hi' },
        { id: 'p3', sessionID: 'ses_1', messageID: 'msg_a', type: 'step-finish' },
      ],
    );
    expect(m).toMatchObject({ id: 'msg_a', role: 'assistant', model: { providerId: 'mock', modelId: 'mock-small' }, agent: 'build', completedAt: 2, usage: { input: 100, output: 25, reasoning: 5, cacheRead: 20, cacheWrite: 0, cost: 0.01 } });
    expect(m.parts.map((p) => p.type)).toEqual(['reasoning', 'text']);
  });

  it('reads the model of user messages and gives them no usage', () => {
    const m = mapMessage({ id: 'msg_u', sessionID: 's', role: 'user', model: { providerID: 'p', modelID: 'm' }, tokens: { input: 5 } });
    expect(m.model).toEqual({ providerId: 'p', modelId: 'm' });
    expect(m.usage).toBeUndefined();
  });

  it('surfaces errors but not user aborts', () => {
    expect(mapMessage({ id: 'm', sessionID: 's', role: 'assistant', error: { name: 'APIError', data: { message: 'rate limited' } } }).error).toBe('rate limited');
    expect(mapMessage({ id: 'm', sessionID: 's', role: 'assistant', error: { name: 'MessageAbortedError', data: { message: 'aborted' } } }).error).toBeUndefined();
  });

  it('maps tool states, files, retries and hides synthetic text', () => {
    expect(mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', title: 'echo hi', input: { command: 'echo hi' }, output: 'hi\n' } })).toEqual({ id: 'p', type: 'tool', tool: 'bash', callId: 'c1', status: 'completed', title: 'echo hi', input: { command: 'echo hi' }, output: 'hi\n', error: undefined });
    expect(mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'tool', tool: 'x', state: { status: 'error', error: 'denied' } })).toMatchObject({ status: 'error', error: 'denied', callId: 'p' });
    expect(mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'tool', tool: 'x', state: {} })).toMatchObject({ status: 'pending' });
    expect(mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'text', text: 'file contents', synthetic: true })).toBeUndefined();
    expect(mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'file', mime: 'text/plain', url: 'file:///w/My%20File.ts' })).toMatchObject({ type: 'file', filename: 'My File.ts', url: 'file:///w/My%20File.ts' });
    // data: URLs are not kept in the view model (they can be megabytes).
    expect(mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'file', mime: 'image/png', filename: 'a.png', url: 'data:image/png;base64,AAAA' })).toMatchObject({ filename: 'a.png', url: undefined });
    expect(mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'retry', attempt: 2, error: { data: { message: 'overloaded' } } })).toMatchObject({ type: 'notice', level: 'warn', text: 'Retrying (attempt 2): overloaded' });
    expect(mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'patch' })).toBeUndefined();
  });

  it('keeps a long tool output whole, and says what was left out of an endless one', () => {
    const long = mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'tool', tool: 'read', state: { status: 'completed', output: 'x'.repeat(50_000) } });
    expect((long as { output: string }).output).toHaveLength(50_000);
    const endless = mapPart({ id: 'p', sessionID: 's', messageID: 'm', type: 'tool', tool: 'bash', state: { status: 'completed', output: 'x'.repeat(530_000) } });
    expect((endless as { output: string }).output.length).toBeLessThan(500_100);
    expect((endless as { output: string }).output).toMatch(/… \(30,000 more characters were not kept\)$/);
  });

  it('treats all-zero token counters as "no usage yet"', () => {
    expect(mapUsage({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, 0)).toBeUndefined();
    expect(mapUsage(undefined, 1)).toBeUndefined();
  });

  it('maps providers in both the current and the pre-1.x model shape', () => {
    const p = mapProvider(
      {
        id: 'acme',
        name: 'Acme',
        models: {
          b: { id: 'b', name: 'Beta', limit: { context: 200000 }, cost: { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } }, capabilities: { reasoning: true, toolcall: true, input: { image: true } } },
          a: { id: 'a', attachment: true, tool_call: true, reasoning: false, limit: { context: 0 }, cost: { input: 0, output: 0 } },
          old: { id: 'old', status: 'deprecated' },
        },
      },
      true,
    );
    expect(p.models.map((m) => m.modelId)).toEqual(['a', 'b']);
    expect(p.models[1]).toMatchObject({ name: 'Beta', contextWindow: 200000, supportsImages: true, supportsTools: true, supportsReasoning: true, pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, pricingSource: 'Reported by opencode' });
    expect(p.models[0]).toMatchObject({ name: 'a', supportsImages: true, supportsTools: true, contextWindow: undefined });
    expect(p.models[0].pricing).toBeUndefined();
  });

  it('maps MCP status, commands and permission requests', () => {
    expect(mapMcp({ b: { status: 'failed', error: 'spawn ENOENT' }, a: { status: 'connected' }, c: { status: 'disabled' }, d: { status: 'needs_client_registration' }, e: { status: 'something-new' } }).map((m) => [m.name, m.status, m.enabled])).toEqual([
      ['a', 'connected', true],
      ['b', 'failed', true],
      ['c', 'disabled', false],
      ['d', 'needs_auth', true],
      ['e', 'failed', true],
    ]);
    expect(mapCommand({ name: 'greet', description: 'Greet someone', source: 'command', hints: ['$ARGUMENTS'] })).toEqual({ name: 'greet', description: 'Greet someone', source: 'engine', argumentHint: '[arguments]' });
    expect(mapCommand({ name: 'pdf', source: 'skill', hints: [] })).toMatchObject({ source: 'skill', argumentHint: undefined });
    expect(mapPermission({ id: 'per_1', sessionID: 's', permission: 'bash', patterns: ['echo hi'], metadata: { command: 'echo hi' }, tool: { callID: 'c1' } })).toEqual({ id: 'per_1', sessionId: 's', kind: 'bash', title: 'Allow bash: echo hi?', detail: 'echo hi', callId: 'c1' });
    expect(mapPermission({ id: 'per_2', sessionID: 's', permission: 'edit', patterns: ['a.ts', 'b.ts'], metadata: {} })).toMatchObject({ title: 'Allow edit?', detail: 'a.ts\nb.ts' });
  });
});

describe('toFilePart', () => {
  const file = process.platform === 'win32' ? 'C:\\work\\src\\a b.ts' : '/work/src/a b.ts';
  it('references workspace files by file:// URL with an optional line range', () => {
    expect(toFilePart({ id: '1', kind: 'file', name: 'src/a b.ts', mime: 'text/x-typescript', path: file })).toEqual({ type: 'file', mime: 'text/plain', filename: 'src/a b.ts', url: pathToFileURL(file).toString() });
    const ranged = toFilePart({ id: '2', kind: 'selection', name: 'src/a b.ts:3-9', mime: 'text/plain', path: file, text: 'x', range: { startLine: 3, endLine: 9 } });
    expect(ranged.url).toBe(`${pathToFileURL(file).toString()}?start=3&end=9`);
  });

  it('sends images and unsaved text inline', () => {
    expect(toFilePart({ id: '3', kind: 'image', name: 'p.png', mime: 'image/png', path: file, dataUrl: 'data:image/png;base64,AAAA' }).url).toBe('data:image/png;base64,AAAA');
    // Text with no file on disk (dropped from outside the editor, or a session digest) is sent as content, never as a path to read.
    const loose = toFilePart({ id: '9', kind: 'file', name: 'Session: Fix the login bug', mime: 'text/markdown', text: 'notes ✓' });
    expect(loose.url).toBe(`data:text/plain;base64,${Buffer.from('notes ✓', 'utf8').toString('base64')}`);
    expect(loose).toMatchObject({ mime: 'text/plain', filename: 'Session: Fix the login bug' });
    const inline = toFilePart({ id: '4', kind: 'selection', name: 'Untitled-1:1-2', mime: 'text/plain', text: 'héllo' });
    expect(inline.url).toBe(`data:text/plain;base64,${Buffer.from('héllo').toString('base64')}`);
    expect(toFilePart({ id: '5', kind: 'file', name: 'src/', mime: 'application/x-directory', path: file }).mime).toBe('application/x-directory');
  });
});

describe('mergeProviderLists', () => {
  it('lists providers from both of opencode\'s systems: auth.json and config, and integrations', () => {
    const legacy = [{ id: 'mock', name: 'Mock', connected: true, models: [{ providerId: 'mock', modelId: 'small', name: 'Small' }] }, { id: 'opencode', name: 'OpenCode', connected: true, models: [{ providerId: 'opencode', modelId: 'big-pickle', name: 'Big Pickle' }] }];
    const merged = mergeProviderLists(
      legacy,
      [
        { id: 'deepseek-flash', providerID: 'deepseek', name: 'DeepSeek Flash', capabilities: { tools: true, input: ['text', 'image'] }, cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003 } }], limit: { context: 1048576 } },
        { id: 'big-pickle', providerID: 'opencode', name: 'Big Pickle' },
        { id: 'zen-pro', providerID: 'opencode', name: 'Zen Pro' },
        { id: 'old', providerID: 'deepseek', status: 'deprecated' },
        { id: 'off', providerID: 'deepseek', enabled: false },
      ],
      { deepseek: 'DeepSeek' },
    );
    expect(merged.map((p) => [p.id, p.name, p.models.map((m) => m.modelId)])).toEqual([
      ['mock', 'Mock', ['small']],
      ['opencode', 'OpenCode', ['big-pickle', 'zen-pro']],
      ['deepseek', 'DeepSeek', ['deepseek-flash']],
    ]);
    expect(merged[2].models[0]).toMatchObject({ contextWindow: 1048576, supportsImages: true, supportsTools: true, pricing: { input: 0.15, output: 0.6, cacheRead: 0.003 } });
    // An older opencode without the newer API: the old list as it was.
    expect(mergeProviderLists(legacy, undefined)).toEqual(legacy);
    expect(legacy[1].models).toHaveLength(1);
  });
});

import { savedLoginKinds, signInLabel } from '../../src/engines/opencode/mapping';
import { v2SignIn } from '../../src/engines/opencode/mappingV2';

describe('how a provider is signed in', () => {
  it('reads only the kind of each saved login', () => {
    const kinds = savedLoginKinds(JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'secret', access: 'secret' }, anthropic: { type: 'api', key: 'sk-secret' }, bad: 'x' }));
    expect(kinds).toEqual({ 'github-copilot': 'oauth', anthropic: 'api' });
    expect(JSON.stringify(kinds)).not.toContain('secret');
    expect(savedLoginKinds('not json')).toEqual({});
  });

  it('names a saved login first, then where the credentials came from', () => {
    expect(signInLabel('oauth')).toBe('Subscription sign-in');
    expect(signInLabel('api', 'api')).toBe('API key');
    expect(signInLabel(undefined, 'env')).toBe('API key from an environment variable');
    expect(signInLabel(undefined, 'config')).toBe('Key in the opencode config');
    expect(signInLabel(undefined)).toBeUndefined();
  });

  it('names the method an OpenCode 2 connection was made with', () => {
    const openai = { id: 'openai', name: 'OpenAI', methods: [{ type: 'key' }, { id: 'chatgpt-token-sharing', type: 'oauth', label: 'Sign in with ChatGPT' }] };
    expect(v2SignIn({ ...openai, connections: [{ type: 'credential', method: 'chatgpt-token-sharing' }] } as never)).toBe('Subscription sign-in (Sign in with ChatGPT)');
    expect(v2SignIn({ ...openai, connections: [{ type: 'credential', method: 'key' }] } as never)).toBe('API key');
    expect(v2SignIn({ ...openai, connections: [] } as never)).toBeUndefined();
    const claude = { id: 'claude-agent', name: 'Claude Agent', methods: [{ id: 'claude-login', type: 'external', label: 'Claude Code login (claude auth login)' }], connections: [{ type: 'credential', method: 'claude-login' }] };
    expect(v2SignIn(claude as never)).toBe('Claude Code login (claude auth login)');
  });
});
