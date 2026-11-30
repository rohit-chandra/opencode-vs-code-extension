import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OpencodeClient } from '../../src/engines/opencode/client';
import { connectionsKey, deviceCode, formAnswer, mapV2Form, mapV2Integration, mapV2Mcp, mapV2Message, mapV2Messages, mapV2Permission, mapV2Session, mapV2Tool } from '../../src/engines/opencode/mappingV2';
import type { V2Form, V2Message } from '../../src/engines/opencode/mappingV2';
import { probe } from '../../src/engines/opencode/server';
import { toV2File } from '../../src/engines/opencode/v2';

describe('OpenCode 2 mapping', () => {
  it('maps sessions, with a placeholder title until opencode names them', () => {
    expect(mapV2Session({ id: 's1', time: { created: 5, updated: 9 } })).toEqual({ id: 's1', engine: 'opencode', title: 'New session', createdAt: 5, updatedAt: 9, parentId: undefined });
    expect(mapV2Session({ id: 's2', title: 'Fix login', parentID: 's1', time: { created: 5 } })).toMatchObject({ title: 'Fix login', parentId: 's1', updatedAt: 5 });
  });

  const assistant: V2Message = {
    id: 'm2',
    type: 'assistant',
    time: { created: 10, completed: 20 },
    agent: 'build',
    model: { id: 'gpt-6.2', providerID: 'openai', variant: 'high' },
    content: [
      { type: 'reasoning', text: 'hmm' },
      { type: 'text', text: 'one' },
      { type: 'tool', id: 'call_1', name: 'shell', state: { status: 'completed', input: { command: 'ls' }, content: [{ type: 'text', text: 'a.txt\n' }, { type: 'file', uri: 'file:///x/y.png', name: 'y.png' }] } },
      { type: 'text', text: 'two' },
    ],
    cost: 0.25,
    tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 40, write: 10 } },
  };

  it('maps a reply: parts in order with stable ids, model, usage and context size', () => {
    const m = mapV2Message('s1', assistant)!;
    expect(m).toMatchObject({ id: 'm2', sessionId: 's1', role: 'assistant', createdAt: 10, completedAt: 20, agent: 'build', model: { providerId: 'openai', modelId: 'gpt-6.2' }, calls: 1, contextTokens: 175 });
    expect(m.usage).toEqual({ input: 100, output: 20, reasoning: 5, cacheRead: 40, cacheWrite: 10, cost: 0.25 });
    expect(m.parts.map((p) => p.id)).toEqual(['m2:reasoning:0', 'm2:text:0', 'm2:tool:call_1', 'm2:text:1']);
    expect(m.parts[2]).toMatchObject({ type: 'tool', tool: 'shell', callId: 'call_1', status: 'completed', input: { command: 'ls' }, output: 'a.txt\n\n[file: y.png]' });
    expect(m.error).toBeUndefined();
  });

  it('a stopped reply or a declined tool call is not an error; a provider failure is', () => {
    expect(mapV2Message('s1', { ...assistant, error: { type: 'aborted', message: 'Step interrupted' } })!.error).toBeUndefined();
    expect(mapV2Message('s1', { ...assistant, error: { type: 'provider.internal', message: 'overloaded', status: 529 } })!.error).toBe('overloaded');
    expect(mapV2Tool('m', { id: 'c', name: 'shell', state: { status: 'error', input: {}, error: { type: 'aborted', message: 'The user declined this tool call' } } })).toMatchObject({ status: 'error', error: 'The user declined this tool call' });
    // Arguments that are still streaming are text, not an object yet.
    expect(mapV2Tool('m', { id: 'c', name: 'shell', state: { status: 'streaming', input: '{"comm' } })).toMatchObject({ status: 'pending', input: undefined });
  });

  it('maps user messages with their attachments', () => {
    const m = mapV2Message('s1', { id: 'm1', type: 'user', time: { created: 1 }, text: 'look', files: [{ mime: 'text/plain', name: 'a.ts', source: { type: 'uri', uri: 'file:///w/a.ts' } }, { mime: 'image/png', source: { type: 'inline' } }, { mime: 'text/plain', source: { type: 'uri', uri: 'file:///w/dir/b%20c.md' } }] })!;
    expect(m.role).toBe('user');
    expect(m.parts).toEqual([
      { id: 'm1:text:0', type: 'text', text: 'look' },
      { id: 'm1:file:0', type: 'file', filename: 'a.ts', mime: 'text/plain', url: 'file:///w/a.ts' },
      { id: 'm1:file:1', type: 'file', filename: 'attachment', mime: 'image/png', url: undefined },
      { id: 'm1:file:2', type: 'file', filename: 'b c.md', mime: 'text/plain', url: 'file:///w/dir/b%20c.md' },
    ]);
  });

  it('keeps only what belongs in a chat, hides what an undo staged, and reports a failed turn once', () => {
    const raw: V2Message[] = [
      { id: 'a', type: 'user', time: { created: 1 }, text: 'one' },
      { id: 'b', type: 'assistant', time: { created: 2 }, content: [{ type: 'text', text: 'ok' }] },
      { id: 'c', type: 'idle', time: { created: 3 }, outcome: 'succeeded' },
      { id: 'd', type: 'model-switched', time: { created: 4 }, model: { id: 'x', providerID: 'y' } },
      { id: 'e', type: 'agent-switched', time: { created: 5 }, agent: 'plan' },
      { id: 'f', type: 'system', time: { created: 6 }, text: 'You are no longer the Plan agent' },
      { id: 'g', type: 'user', time: { created: 7 }, text: 'two' },
      { id: 'h', type: 'assistant', time: { created: 8 }, content: [], error: { type: 'provider.auth', message: 'token expired' } },
      { id: 'i', type: 'idle', time: { created: 9 }, outcome: 'failed', error: { type: 'provider.auth', message: 'token expired' } },
      { id: 'j', type: 'compaction', time: { created: 10 }, status: 'completed', reason: 'manual' },
      { id: 'k', type: 'shell', time: { created: 11 }, command: 'false', status: 'exited', exit: 1, output: { output: 'boom' } },
    ];
    const all = mapV2Messages('s', raw);
    expect(all.map((m) => m.id)).toEqual(['a', 'b', 'g', 'h', 'j', 'k']);
    expect(all[3].error).toBe('token expired');
    expect(all[4].parts).toMatchObject([{ type: 'notice', level: 'info', text: 'Conversation compacted' }]);
    expect(all[5].parts).toMatchObject([{ type: 'tool', tool: 'shell', status: 'error', input: { command: 'false' }, output: 'boom', error: 'Command exited with 1' }]);
    expect(mapV2Messages('s', raw, 'g').map((m) => m.id)).toEqual(['a', 'b']);
    // A turn that failed before the model answered leaves only the idle marker.
    expect(mapV2Messages('s', [raw[0], { id: 'z', type: 'idle', time: { created: 2 }, outcome: 'failed', error: { type: 'model.missing', message: 'No model selected' } }])[1]).toMatchObject({ id: 'z', role: 'assistant', error: 'No model selected' });
    expect(mapV2Messages('s', [{ id: 'z', type: 'idle', outcome: 'interrupted', error: { type: 'aborted' } }])).toEqual([]);
  });

  it('maps permission requests and MCP states', () => {
    expect(mapV2Permission({ id: 'per_1', sessionID: 's', action: 'shell', resources: ['git push origin main'], source: { type: 'tool', id: 'call_9' } })).toEqual({ id: 'per_1', sessionId: 's', kind: 'shell', title: 'Allow shell: git push origin main?', detail: 'git push origin main', callId: 'call_9' });
    expect(mapV2Permission({ id: 'p', sessionID: 's', action: 'edit', resources: ['a.ts', 'b.ts'], metadata: { diff: '-x\n+y' } })).toMatchObject({ title: 'Allow edit?', detail: '-x\n+y' });
    expect(mapV2Permission({ id: 'p', sessionID: 's', message: 'Let the agent use the browser?' }).title).toBe('Let the agent use the browser?');
    expect(mapV2Mcp([{ name: 'b', status: { status: 'pending' } }, { name: 'a', status: { status: 'needs_auth', error: 'sign in' } }, { name: 'c', status: { status: 'disabled' } }, { name: 'd' }])).toMatchObject([
      { name: 'a', status: 'needs_auth', enabled: true, error: 'sign in' },
      { name: 'b', status: 'connecting', enabled: true },
      { name: 'c', status: 'disabled', enabled: false },
      { name: 'd', status: 'failed' },
    ]);
  });

  const form: V2Form = {
    id: 'frm',
    sessionID: 's',
    title: 'Questions',
    fields: [
      { key: 'q0', title: 'Colour', description: 'Which colour?', type: 'string', options: [{ value: 'r', label: 'Red', description: 'warm' }, { value: 'b', label: 'Blue' }], custom: true },
      { key: 'q1', title: 'Top', description: 'Toppings?', type: 'multiselect', options: [{ value: 'A', label: 'A' }, { value: 'B', label: 'B' }], custom: false },
      { key: 'ok', title: 'Continue?', type: 'boolean' },
      { key: 'n', title: 'How many?', type: 'integer' },
      { key: 'secret', type: 'string', hidden: true, default: 'h' },
      { key: 'link', type: 'external', url: 'https://example.com' },
      { key: 'free', title: 'Anything else?', type: 'string' },
    ],
  };

  it('turns a form into questions and the answers back into the form\'s values', () => {
    expect(mapV2Form(form).questions).toEqual([
      { header: 'Colour', question: 'Which colour?', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: undefined }], multiple: undefined, custom: undefined },
      { header: 'Top', question: 'Toppings?', options: [{ label: 'A', description: undefined }, { label: 'B', description: undefined }], multiple: true, custom: false },
      { header: undefined, question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }], custom: false },
      { header: undefined, question: 'How many?', options: [], multiple: undefined, custom: undefined },
      { header: undefined, question: 'Anything else?', options: [], multiple: undefined, custom: undefined },
    ]);
    // Labels go back as the option's value; typed answers go back as typed; skipped ones are left out.
    expect(formAnswer(form, [['Blue'], ['A', 'B'], ['Yes'], ['3'], []])).toEqual({ q0: 'b', q1: ['A', 'B'], ok: true, n: 3, secret: 'h' });
    expect(formAnswer(form, [['teal'], [], ['No'], [], ['nope']])).toEqual({ q0: 'teal', q1: [], ok: false, secret: 'h', free: 'nope' });
  });

  it('maps integrations: sign-in before key, env-only ones are not offered, stored logins are named', () => {
    const copilot = mapV2Integration({
      id: 'github-copilot',
      name: 'GitHub Copilot',
      methods: [{ type: 'env', names: ['COPILOT_GITHUB_TOKEN'] }, { type: 'key' }, { id: 'device', type: 'oauth', label: 'Login with GitHub Copilot', form: [{ key: 'deploymentType', title: 'Select GitHub deployment type', required: true, type: 'string', options: [{ value: 'github.com', label: 'GitHub.com' }] }, { key: 'enterpriseUrl', title: 'URL', type: 'string', when: [{ key: 'deploymentType', op: 'eq', value: 'enterprise' }] }] }],
      connections: [{ type: 'credential', label: 'octocat' }],
    });
    expect(copilot).toMatchObject({ id: 'github-copilot', name: 'GitHub Copilot', connected: true, account: 'octocat', models: [] });
    expect(copilot.authMethods!.map((m) => `${m.type}:${m.id ?? ''}:${m.label}`)).toEqual(['oauth:device:Login with GitHub Copilot', 'api::API key']);
    expect(copilot.authMethods![0].fields).toMatchObject([{ key: 'deploymentType', type: 'string', required: true, options: [{ value: 'github.com', label: 'GitHub.com' }] }, { key: 'enterpriseUrl', when: [{ key: 'deploymentType', op: 'eq', value: 'enterprise' }] }]);
    expect(mapV2Integration({ id: 'x', methods: [{ type: 'env', names: ['X'] }], connections: [{ type: 'env' }] })).toMatchObject({ name: 'x', connected: true, authMethods: [], account: undefined });
    expect(mapV2Integration({ id: 'y', methods: [{ type: 'key' }], connections: [{ type: 'credential', label: 'old', status: { status: 'needs_auth', message: 'Token expired' } }] })).toMatchObject({ connected: false, problem: 'Token expired' });
    expect(mapV2Integration({ id: 'aws', methods: [{ id: 'aws-profile', type: 'external', label: 'AWS profile' }, { type: 'key' }] }).authMethods!.map((m) => m.type)).toEqual(['external', 'api']);
  });

  it('notices a login that changed, and finds the device code in sign-in instructions', () => {
    const a = [{ id: 'openai', connections: [{ type: 'credential', label: 'me' }] }, { id: 'anthropic', connections: [] }];
    expect(connectionsKey(a)).toBe(connectionsKey([a[1], a[0]]));
    expect(connectionsKey(a)).not.toBe(connectionsKey([{ id: 'openai', connections: [] }]));
    expect(connectionsKey(undefined)).toBe('');
    expect(deviceCode('Enter code: WXYZ-1234')).toBe('WXYZ-1234');
    expect(deviceCode('Go to https://github.com/login/device and enter 8F2A-91CD.')).toBe('8F2A-91CD');
    expect(deviceCode('Complete authorization in your browser. This window will close automatically.')).toBeUndefined();
    expect(deviceCode(undefined)).toBeUndefined();
  });

  it('sends attachments as URIs the server reads, and cuts line ranges itself', async () => {
    expect(await toV2File({ id: '1', kind: 'image', name: 'p.png', mime: 'image/png', dataUrl: 'data:image/png;base64,AAAA' })).toEqual({ uri: 'data:image/png;base64,AAAA', name: 'p.png' });
    expect(await toV2File({ id: '2', kind: 'selection', name: 'untitled', mime: 'text/plain', text: 'héllo' })).toEqual({ uri: `data:text/plain;base64,${Buffer.from('héllo').toString('base64')}`, name: 'untitled' });
    const file = await toV2File({ id: '3', kind: 'file', name: 'x.ts', mime: 'text/plain', path: __filename });
    expect(file.uri).toMatch(/^file:\/\/\/.*opencodeV2\.test\.ts$/);
    const range = await toV2File({ id: '4', kind: 'selection', name: 'x.ts:1-2', mime: 'text/plain', path: __filename, range: { startLine: 1, endLine: 2 } });
    expect(Buffer.from(range.uri.split(',')[1], 'base64').toString()).toBe("import http from 'node:http';\nimport type { AddressInfo } from 'node:net';");
  });
});

describe('telling OpenCode 1 from OpenCode 2', () => {
  let server: http.Server | undefined;
  const serve = async (routes: Record<string, { status?: number; json?: unknown }>) => {
    server = http.createServer((req, res) => {
      const route = routes[new URL(req.url!, 'http://x').pathname];
      if (!route) {
        // What OpenCode 2 does for a path it does not know: its web app, with 200.
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<!doctype html><html></html>');
      }
      res.writeHead(route.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(route.json ?? {}));
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  it('OpenCode 2 answers /api/info; every old path is a web page, not data', async () => {
    const baseUrl = await serve({ '/api/info': { json: { version: '2.4.3' } } });
    expect(await probe({ baseUrl })).toEqual({ version: '2.4.3', api: 'v2' });
    // The request that made 0.7.0 look ready and then show nothing.
    await expect(new OpencodeClient({ baseUrl }).get('config/providers')).rejects.toThrow(/different API/);
  });

  it('OpenCode 1 answers /global/health, also when it has some /api routes', async () => {
    expect(await probe({ baseUrl: await serve({ '/global/health': { json: { healthy: true, version: '1.19.6' } }, '/api/info': { status: 404, json: { name: 'NotFound' } } }) })).toEqual({ version: '1.19.6', api: 'v1' });
  });

  it('a 1.x server that reports its version on /api/info is still OpenCode 1; very old ones have only /config', async () => {
    expect(await probe({ baseUrl: await serve({ '/api/info': { json: { version: '1.20.0' } } }) })).toEqual({ version: '1.20.0', api: 'v1' });
    await new Promise<void>((r) => server!.close(() => r()));
    expect(await probe({ baseUrl: await serve({ '/config': { json: { model: 'x/y' } }, '/global/health': { status: 404 }, '/api/info': { status: 404 } }) })).toEqual({ version: undefined, api: 'v1' });
  });

  it('says so when the password is wrong', async () => {
    await expect(probe({ baseUrl: await serve({ '/api/info': { status: 401 } }), password: 'nope' })).rejects.toThrow(/rejected the credentials/);
  });
});
