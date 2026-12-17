import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { findBin, makeContext, record, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { makeOpencodeProject } from '../helpers/opencodeProject';
import { titleRequest } from '../../src/shared/sessionTitle';
import { asideRequest, asideWithTranscript } from '../../src/shared/aside';
import { agentTurn, agentTranscript } from '../../src/shared/subagents';
import type { ToolPart } from '../../src/shared/types';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

const bin = await findBin('opencode', 'OPENCODE_BIN');
const MODEL = { providerId: 'mock', modelId: 'mock-small' };

describe.skipIf(!bin)('opencode engine (real `opencode serve` + mock LLM)', () => {
  let mock: { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: { messages?: { role: string; content: unknown }[]; tools?: unknown[] } }[] };
  let project: ReturnType<typeof makeOpencodeProject>;
  let ctx: TestContext;
  let engine: OpencodeEngine;
  const lastRequest = () => mock.log.filter((l) => l.path === '/chat/completions').pop()!;

  beforeAll(async () => {
    mock = createMockLlm();
    project = makeOpencodeProject(await mock.listen());
    ctx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin } });
    engine = new OpencodeEngine(ctx);
    const status = await engine.start();
    expect(status.detail ?? '').toBe('');
    expect(status.state).toBe('ready');
    expect(status.version).toMatch(/^\d+\.\d+/);
  });

  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    await sleep(300);
    project?.cleanup();
    ctx?.cleanup();
  });

  it('starts the server password-protected', async () => {
    const res = await fetch(new URL('/config', (engine as unknown as { client: { conn: { baseUrl: string } } }).client.conn.baseUrl));
    expect(res.status).toBe(401);
  });

  it('lists providers, the default model, agents and commands', async () => {
    const providers = await engine.listProviders();
    const mockProvider = providers.find((p) => p.id === 'mock')!;
    expect(mockProvider.name).toBe('Mock Provider');
    expect(mockProvider.models.map((m) => m.modelId)).toEqual(['mock-large', 'mock-small']);
    expect(await engine.defaultModel()).toEqual(MODEL);
    const agents = (await engine.listAgents()).map((a) => a.name);
    expect(agents).toContain('build');
    expect(agents).toContain('plan');
    expect(agents).not.toContain('title');
    const commands = await engine.listCommands();
    expect(commands.find((c) => c.name === 'greet')).toMatchObject({ description: 'Greet someone', source: 'engine' });
    expect(commands.some((c) => c.name === 'init')).toBe(true);
  });

  it('streams a reply, reports usage and titles the session', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    expect(session.title).toBe('New session');
    await engine.sendPrompt(session.id, { text: 'hello opencode [[think]]', attachments: [], model: MODEL, agent: 'build' });
    await rec.waitIdle(session.id);

    const messages = rec.messages(session.id);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[0].parts).toMatchObject([{ type: 'text', text: 'hello opencode [[think]]' }]);
    const assistant = messages[1];
    expect(assistant.parts.map((p) => p.type)).toEqual(['reasoning', 'text']);
    expect(assistant.parts[1]).toMatchObject({ text: 'MOCK[mock-small]: hello opencode' });
    expect(assistant.model).toEqual(MODEL);
    expect(assistant.usage).toMatchObject({ input: 100, output: 25, reasoning: 5, cacheRead: 20 });
    expect(rec.events.some((e) => e.type === 'part.delta')).toBe(true);
    expect(rec.events.filter((e) => e.type === 'usage').pop()).toMatchObject({ sessionId: session.id, messageId: assistant.id, model: MODEL, usage: { input: 100, output: 25 } });

    // The same data comes back from history.
    const history = await engine.getMessages(session.id);
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(history[1].usage).toMatchObject({ input: 100, output: 25, reasoning: 5, cacheRead: 20 });
    expect(history[1].completedAt).toBeGreaterThan(0);

    await rec.waitFor('session.updated', (e) => e.session.id === session.id && e.session.title === 'Mock session title', 20_000).catch(() => undefined);
    const listed = (await engine.listSessions()).find((s) => s.id === session.id)!;
    expect(listed.title).toBe('Mock session title');
  });

  it('offers a model\'s variants as effort levels and sends the chosen one', async () => {
    const models = (await engine.listProviders()).find((p) => p.id === 'mock')!.models;
    const large = models.find((m) => m.modelId === 'mock-large')!;
    expect(large.efforts!.map((e) => e.id)).toEqual(expect.arrayContaining(['low', 'high']));
    const rec = record(engine);
    const session = await engine.createSession();
    const sent = () => mock.log.filter((l) => l.path === '/chat/completions' && JSON.stringify(l.body.messages).includes('effort check')).map((l) => (l.body as { reasoning_effort?: string }).reasoning_effort);
    await engine.sendPrompt(session.id, { text: 'effort check one', attachments: [], model: { providerId: 'mock', modelId: 'mock-large' }, effort: 'high' });
    await rec.waitIdle(session.id);
    expect(sent().at(-1)).toBe('high');
    await engine.sendPrompt(session.id, { text: 'effort check two', attachments: [], model: { providerId: 'mock', modelId: 'mock-large' }, effort: 'low' });
    await rec.waitIdle(session.id);
    expect(sent().at(-1)).toBe('low');
  });

  it('sends attached files and line ranges to the model', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, {
      text: 'what is the secret word?',
      model: MODEL,
      attachments: [{ id: 'a', kind: 'file', name: 'hello.txt', mime: 'text/plain', path: path.join(project.dir, 'hello.txt') }],
    });
    await rec.waitIdle(session.id);
    expect(JSON.stringify(lastRequest().body.messages)).toContain('the secret word is pineapple');
    const user = rec.messages(session.id)[0];
    expect(user.parts.find((p) => p.type === 'file')).toMatchObject({ filename: 'hello.txt' });
    expect(rec.messages(session.id)[1].error).toBeUndefined();
  });

  it('runs a custom slash command through opencode', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.runCommand(session.id, 'greet', 'Rohit', { text: '/greet Rohit', attachments: [], model: MODEL });
    await rec.waitFor('session.status', (e) => e.sessionId === session.id && e.activity === 'idle' && rec.messages(session.id).some((m) => m.role === 'assistant' && !!m.completedAt));
    expect(JSON.stringify(lastRequest().body.messages)).toContain('Say hello to Rohit');
    const assistant = rec.messages(session.id).find((m) => m.role === 'assistant')!;
    expect(assistant.parts.find((p) => p.type === 'text')).toMatchObject({ text: 'MOCK[mock-small]: Say hello to Rohit' });
  });

  it('lists MCP servers and toggles them', async () => {
    let servers = await engine.listMcp();
    expect(servers).toMatchObject([{ name: 'mockmcp', status: 'connected', enabled: true, canToggle: true }]);
    const rec = record(engine);
    await engine.setMcpEnabled('mockmcp', false);
    servers = await engine.listMcp();
    expect(servers).toMatchObject([{ name: 'mockmcp', status: 'disabled', enabled: false }]);
    expect(rec.events.some((e) => e.type === 'mcp.changed')).toBe(true);
    await engine.setMcpEnabled('mockmcp', true);
    expect(await engine.listMcp()).toMatchObject([{ name: 'mockmcp', status: 'connected', enabled: true }]);
  });

  it('runs an MCP tool call end to end', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'use the tool [[tool:mockmcp_add {"a":40,"b":2}]]', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    const assistants = rec.messages(session.id).filter((m) => m.role === 'assistant');
    const tool = assistants.flatMap((m) => m.parts).find((p) => p.type === 'tool')!;
    expect(tool).toMatchObject({ tool: 'mockmcp_add', status: 'completed', input: { a: 40, b: 2 } });
    expect((tool as { output: string }).output).toContain('42');
    expect(assistants.flatMap((m) => m.parts).filter((p) => p.type === 'text').pop()).toMatchObject({ text: expect.stringContaining('TOOL_RESULT:') });
  });

  it('follows the sub-agents a reply starts: what each is for, its tool calls, tokens and report', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const find = '[[tool:task {"description":"Find the word","prompt":"read it [[tool:read {\\"filePath\\":\\"hello.txt\\"}]]","subagent_type":"general"}]]';
    const hi = '[[tool:task {"description":"Say hi","prompt":"just say hi","subagent_type":"explore"}]]';
    await engine.sendPrompt(session.id, { text: `two agents ${find} ${hi}`, attachments: [], model: MODEL, agent: 'build' });
    await rec.waitIdle(session.id);

    const live = agentTurn(rec.messages(session.id), false);
    expect(live.agents.map((a) => [a.label, a.type, a.state])).toEqual([
      ['Find the word', 'general', 'completed'],
      ['Say hi', 'explore', 'completed'],
    ]);
    const [word, greeting] = live.agents;
    // The agent's own tool call and model calls happened in a child session.
    expect(word.tools).toMatchObject([{ tool: 'read', status: 'completed' }]);
    expect(word.toolCount).toBe(1);
    expect(word.tokens).toBe(150);
    expect(word.result).toContain('the secret word is pineapple');
    expect(word.endedAt! - word.startedAt!).toBeGreaterThan(0);
    expect(greeting.tools).toEqual([]);
    expect(greeting.result).toContain('MOCK[mock-small]: just say hi');
    // While it ran, the call that started it said so, and showed the agent's tool call.
    const updates = rec.events.filter((e) => e.type === 'part.updated' && e.sessionId === session.id && e.part.type === 'tool' && e.part.callId === word.callId).map((e) => (e as { part: ToolPart }).part);
    expect(updates.some((p) => p.sub?.status === 'running')).toBe(true);
    expect(updates.some((p) => p.sub?.status === 'running' && p.sub.tools?.some((t) => t.tool === 'read'))).toBe(true);
    // Nothing of the child sessions leaks into the conversation or the session list.
    expect(rec.messages(session.id).filter((m) => m.role === 'user')).toHaveLength(1);
    expect((await engine.listSessions()).filter((s) => /subagent|Find the word|Say hi/.test(s.title))).toEqual([]);

    // Opened again later, the agents are read back from their sessions.
    const history = agentTurn(await engine.getMessages(session.id), false);
    expect(history.agents.map((a) => [a.label, a.state, a.toolCount, a.tokens])).toEqual([
      ['Find the word', 'completed', 1, 150],
      ['Say hi', 'completed', 0, 150],
    ]);
    expect(history.agents[0].tools).toMatchObject([{ tool: 'read', status: 'completed' }]);

    // The transcript: every step of the agent with its output, read from the agent's own session.
    expect(word.sessionId).toBeTruthy();
    const transcript = agentTranscript(rec.messages(session.id), word, await engine.agentTranscript(word.sessionId!));
    expect(transcript.source).toBe('session');
    const steps = transcript.parts.filter((p): p is ToolPart => p.type === 'tool');
    expect(steps).toMatchObject([{ tool: 'read', status: 'completed' }]);
    expect(steps[0].output).toContain('the secret word is pineapple');
    expect(transcript.parts.some((p) => p.type === 'text' && p.text.includes('the secret word is pineapple'))).toBe(true);
    // The prompt is not repeated as a step, and reading it changed nothing in the conversation.
    expect(transcript.parts.some((p) => p.type === 'text' && p.text.trim() === 'read it')).toBe(false);
    expect(rec.messages(session.id).filter((m) => m.role === 'user')).toHaveLength(1);
    await expect(engine.agentTranscript('ses_does_not_exist')).rejects.toThrow();
  });

  it('surfaces permission requests and continues after approval', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id);
    await engine.sendPrompt(session.id, { text: 'run it [[tool:bash {"command":"echo permission-ok","description":"print a word"}]]', attachments: [], model: MODEL });
    const { request } = await asked;
    expect(request.kind).toBe('bash');
    expect(request.detail).toContain('echo permission-ok');
    await engine.replyPermission(session.id, request.id, 'once');
    await rec.waitIdle(session.id);
    const parts = rec.messages(session.id).filter((m) => m.role === 'assistant').flatMap((m) => m.parts);
    const tool = parts.find((p) => p.type === 'tool')!;
    expect(tool).toMatchObject({ tool: 'bash', status: 'completed' });
    expect((tool as { output: string }).output).toContain('permission-ok');
    expect(rec.events.some((e) => e.type === 'permission.resolved' && e.requestId === request.id)).toBe(true);
  });

  it('rejecting a permission request fails the tool call', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id);
    await engine.sendPrompt(session.id, { text: 'run it [[tool:bash {"command":"echo should-not-run","description":"nope"}]]', attachments: [], model: MODEL });
    await engine.replyPermission(session.id, (await asked).request.id, 'reject');
    await rec.waitIdle(session.id);
    const tool = rec.messages(session.id).filter((m) => m.role === 'assistant').flatMap((m) => m.parts).find((p) => p.type === 'tool')!;
    expect(tool).toMatchObject({ tool: 'bash', status: 'error' });
  });

  it('answers a side question in a throw-away session with a copy of the conversation, and leaves nothing behind', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'split the invoice tests', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    await rec.waitFor('session.updated', (e) => e.session.id === session.id && e.session.title === 'Mock session title', 20_000).catch(() => undefined);
    await sleep(500);
    const api = (engine as unknown as { client: { get<T>(p: string, q?: Record<string, unknown>): Promise<T> } }).client;
    const snapshot = async () => ({
      listed: (await engine.listSessions()).map((s) => `${s.id} ${s.title}`).sort(),
      server: (await api.get<{ id: string }[]>('session', { limit: 1000 })).map((s) => s.id).sort(),
      messages: (await engine.getMessages(session.id)).map((m) => `${m.role} ${m.id}`),
    });
    const before = await snapshot();
    const events = rec.events.length;
    const requests = mock.log.length;
    const messages = await engine.getMessages(session.id);
    // Without a copy of the conversation, OpenCode 1 cannot answer apart from the session.
    expect(await engine.askAside(session.id, { model: MODEL, text: asideRequest('why?') })).toBeUndefined();
    const answer = await engine.askAside(session.id, { model: MODEL, text: asideRequest('what does sharding do?'), transcript: asideWithTranscript(messages, 'what does sharding do?') });
    expect(answer?.branched).toBe(false);
    expect(answer?.text).toContain('what does sharding do?');
    const sent = mock.log.slice(requests).filter((l) => l.path === '/chat/completions') as unknown as { body: { messages: unknown[] } }[];
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0].body.messages)).toContain('split the invoice tests');
    await sleep(800);
    expect(rec.events.slice(events).filter((e) => e.type !== 'catalog.changed' && e.type !== 'mcp.changed')).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('asks the model for a session name in a throw-away session, and leaves nothing of it behind', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'research hydrogen cars', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    // opencode's own naming has finished before anything is compared.
    await rec.waitFor('session.updated', (e) => e.session.id === session.id && e.session.title === 'Mock session title', 20_000).catch(() => undefined);
    await sleep(500);
    const api = (engine as unknown as { client: { get<T>(p: string, q?: Record<string, unknown>): Promise<T> } }).client;
    const snapshot = async () => ({
      listed: (await engine.listSessions()).map((s) => `${s.id} ${s.title}`).sort(),
      all: ((await engine.listAllSessions()) ?? []).map((s) => s.id).sort(),
      // Every session the server has for the project, children included.
      server: (await api.get<{ id: string }[]>('session', { limit: 1000 })).map((s) => s.id).sort(),
      children: (await api.get<{ id: string }[]>(`session/${session.id}/children`)).map((s) => s.id),
      messages: (await engine.getMessages(session.id)).map((m) => `${m.role} ${m.id}`),
    });
    const before = await snapshot();
    expect(before.children).toEqual([]);
    const events = rec.events.length;
    const requests = mock.log.length;

    const text = titleRequest(['research hydrogen cars'], 'MOCK[mock-small]: research hydrogen cars');
    const suggestion = await engine.suggestTitle(session.id, { model: { providerId: 'mock', modelId: 'mock-large' }, text });
    expect(suggestion).toMatchObject({ text: 'Mock session title', model: { providerId: 'mock', modelId: 'mock-large' }, usage: { input: 100, output: 30, cacheRead: 20 } });

    // One model call, to the model that was asked for, with opencode's naming prompt and our request.
    const sent = mock.log.slice(requests).filter((l) => l.path === '/chat/completions') as unknown as { body: { model: string; messages: { role: string; content: unknown }[] } }[];
    expect(sent).toHaveLength(1);
    expect(sent[0].body.model).toBe('mock-large');
    expect(JSON.stringify(sent[0].body.messages[0])).toContain('title generator');
    expect(JSON.stringify(sent[0].body.messages)).toContain('User: research hydrogen cars');
    expect(JSON.stringify(sent[0].body.messages)).not.toContain('You are opencode');

    // The throw-away session never shows: no event of it reached the chat, and it is gone from the server.
    await sleep(800);
    const seen = rec.events.slice(events);
    expect(seen.filter((e) => e.type !== 'catalog.changed' && e.type !== 'mcp.changed')).toEqual([]);
    expect(await snapshot()).toEqual(before);

    // Stopped half-way (a new turn started, or the wait ran out): still nothing left behind.
    const titles = (mock as unknown as { titles: { delayMs: number } }).titles;
    titles.delayMs = 3000;
    try {
      const stop = new AbortController();
      const asked = engine.suggestTitle(session.id, { model: MODEL, text }, stop.signal);
      await sleep(700);
      stop.abort();
      await expect(asked).rejects.toThrow();
    } finally {
      titles.delayMs = 0;
    }
    await sleep(800);
    expect(rec.events.slice(events).filter((e) => e.type !== 'catalog.changed' && e.type !== 'mcp.changed')).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('renames, forks, undoes and deletes sessions', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'first message', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);

    await engine.renameSession(session.id, 'Renamed by test');
    expect((await engine.listSessions()).find((s) => s.id === session.id)!.title).toBe('Renamed by test');

    const fork = await engine.forkSession(session.id);
    expect(fork.id).not.toBe(session.id);
    expect((await engine.getMessages(fork.id)).map((m) => m.role)).toEqual(['user', 'assistant']);

    await engine.undo(session.id);
    await sleep(500);
    expect((await engine.getMessages(session.id)).length).toBeLessThanOrEqual(2);

    await engine.deleteSession(fork.id);
    await engine.deleteSession(session.id);
    const ids = (await engine.listSessions()).map((s) => s.id);
    expect(ids).not.toContain(session.id);
    expect(ids).not.toContain(fork.id);
    expect(rec.events.some((e) => e.type === 'session.deleted' && e.sessionId === session.id)).toBe(true);
  });

  it('rewinds files to before a message with the conversation kept, and forks from a message', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    // The real path: on Windows the temp folder's short name (RUNNER~1) reads as a folder outside the project, and opencode asks first.
    const dir = realpathSync.native(project.dir);
    const file = path.join(dir, 'rewind.txt');
    const added = path.join(dir, 'added.txt');
    writeFileSync(file, 'v0\n');
    const approve = engine.onEvent((e) => {
      if (e.type === 'permission.asked') void engine.replyPermission(e.request.sessionId, e.request.id, 'once');
    });
    try {
      const write = (label: string, filePath: string, content: string) => `${label} [[tool:write ${JSON.stringify({ filePath, content })}]]`;
      for (const [label, target, content] of [['rewind one', file, 'v1\n'], ['rewind two', file, 'v2\n'], ['rewind three', added, 'new\n']] as const) {
        await engine.sendPrompt(session.id, { text: write(label, target, content), attachments: [], model: MODEL, agent: 'build' });
        await rec.waitIdle(session.id);
      }
      expect(readFileSync(file, 'utf8')).toBe('v2\n');
      expect(existsSync(added)).toBe(true);
      const before = await engine.getMessages(session.id);
      const users = before.filter((m) => m.role === 'user');
      const sessionsBefore = (await engine.listSessions()).length;

      // Rewind code to the second message: both later edits are undone, every message is still there.
      await engine.rewindFiles(session.id, users[1].id);
      expect(readFileSync(file, 'utf8')).toBe('v1\n');
      expect(existsSync(added)).toBe(false);
      expect((await engine.getMessages(session.id)).map((m) => m.id)).toEqual(before.map((m) => m.id));
      // The copy the revert ran in is gone.
      expect((await engine.listSessions()).length).toBe(sessionsBefore);
      // And further back.
      await engine.rewindFiles(session.id, users[0].id);
      expect(readFileSync(file, 'utf8')).toBe('v0\n');

      // Fork from the second message: the first exchange only; the files are left alone.
      const fork = await engine.forkSession(session.id, users[1].id);
      const forked = await engine.getMessages(fork.id);
      expect(forked.filter((m) => m.role === 'user').length).toBe(1);
      expect(JSON.stringify(forked)).toContain('rewind one');
      expect(JSON.stringify(forked)).not.toContain('rewind two');
      expect(readFileSync(file, 'utf8')).toBe('v0\n');
      await engine.deleteSession(fork.id);
      await engine.deleteSession(session.id);
    } finally {
      approve.dispose();
    }
  });

  it('reports provider errors', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const errored = rec.waitFor('error', (e) => e.sessionId === session.id, 90_000).catch(() => undefined);
    await engine.sendPrompt(session.id, { text: 'fail please [[error]]', attachments: [], model: MODEL });
    // opencode retries 5xx responses with backoff; abort once the retry state shows up or the error arrives.
    await Promise.race([errored, rec.waitFor('session.status', (e) => e.sessionId === session.id && e.activity === 'retry', 90_000)]);
    await engine.abort(session.id);
    await rec.waitIdle(session.id, 30_000).catch(() => undefined);
    const saw = rec.events.some((e) => (e.type === 'session.status' && e.activity === 'retry' && /mock failure|attempt/i.test(e.detail ?? '')) || e.type === 'error') || rec.messages(session.id).some((m) => m.parts.some((p) => p.type === 'notice'));
    expect(saw).toBe(true);
  });

  it('restart brings up a fresh server', async () => {
    const status = await engine.restart();
    expect(status.state).toBe('ready');
    expect((await engine.listSessions()).length).toBeGreaterThan(0);
  });
});

describe('opencode engine without the CLI', () => {
  it('explains how to install opencode', async () => {
    const ctx = makeContext({ settings: { 'opencode.path': '/nonexistent/opencode' } });
    const engine = new OpencodeEngine(ctx);
    const status = await engine.start();
    expect(status.state).toBe('unavailable');
    expect(status.detail).toMatch(/opencode is not installed/);
    expect(status.detail).toMatch(/npm i -g opencode-ai/);
    await engine.dispose();
    ctx.cleanup();
  });
});
