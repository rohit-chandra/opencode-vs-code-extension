import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Engine } from '../../src/core/engine';
import { spawnCli } from '../../src/core/process';
import { UsageLedger } from '../../src/core/usageLedger';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { titleRequest } from '../../src/shared/sessionTitle';
import { asideRequest } from '../../src/shared/aside';
import { agentTurn, agentTranscript } from '../../src/shared/subagents';
import type { EngineId, Part, ToolPart } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { FakeHost } from '../helpers/fakeHost';
import { MemoryStore, findBin, makeContext, record, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { makeOpencodeV2Project } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

/**
 * OpenCode 2 (`@opencode/cli`) installs the same `opencode` command as OpenCode 1, plus
 * `opencode2`. CI installs it into a folder of its own and points OPENCODE2_BIN at it, so
 * both major versions are tested.
 */
const bin = await findBin('opencode2', 'OPENCODE2_BIN');
const MODEL = { providerId: 'mock', modelId: 'mock-small' };

describe('OpenCode 2 for the tests', () => {
  it.skipIf(!process.env.OCHUB_REQUIRE_OPENCODE2)('is installed where OPENCODE2_BIN says (CI)', () => {
    expect(bin, `OPENCODE2_BIN=${process.env.OPENCODE2_BIN ?? ''} does not exist`).toBeTruthy();
  });
});

describe.skipIf(!bin)('opencode engine on OpenCode 2 (real `opencode serve` + mock LLM)', () => {
  let mock: { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: { model?: string; messages?: { role: string; content: unknown }[]; reasoning_effort?: string } }[] };
  let project: ReturnType<typeof makeOpencodeV2Project>;
  let ctx: TestContext;
  let engine: OpencodeEngine;
  const requests = (needle: string) => mock.log.filter((l) => l.path === '/chat/completions' && JSON.stringify(l.body.messages).includes(needle));

  beforeAll(async () => {
    mock = createMockLlm();
    project = makeOpencodeV2Project(await mock.listen());
    ctx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin } });
    engine = new OpencodeEngine(ctx);
    const status = await engine.start();
    expect(status.detail ?? '').toBe('');
    expect(status.state).toBe('ready');
    expect(status.version).toMatch(/^2\.\d+/);
  });

  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    await sleep(300);
    project?.cleanup();
    ctx?.cleanup();
  });

  it('starts the server password-protected and knows it is OpenCode 2', async () => {
    const res = await fetch(new URL('/api/provider', (engine as unknown as { client: { conn: { baseUrl: string } } }).client.conn.baseUrl));
    expect(res.status).toBe(401);
    expect(engine.directSignIn).toBe(true);
    expect(engine.capabilities.share).toBe(false);
    expect(engine.terminalLoginArgs({ provider: 'github-copilot', methodId: 'device', methodLabel: 'Login with GitHub Copilot', answers: { deploymentType: 'github.com' } })).toEqual(['auth', 'login', 'github-copilot', '--method', 'device', '--answer', 'deploymentType=github.com']);
  });

  it('lists what can be connected, with a subscription sign-in before the API key', async () => {
    const all = await engine.listConnectableProviders();
    const copilot = all.find((p) => p.id === 'github-copilot')!;
    expect(copilot).toMatchObject({ name: 'GitHub Copilot', connected: false });
    expect(copilot.authMethods![0]).toMatchObject({ type: 'oauth', id: 'device' });
    expect(copilot.authMethods![0].fields!.map((f) => f.key)).toEqual(['deploymentType', 'enterpriseUrl']);
    expect(copilot.authMethods![0].fields![1].when).toEqual([{ key: 'deploymentType', op: 'eq', value: 'enterprise' }]);
    const openai = all.find((p) => p.id === 'openai')!;
    expect(openai.authMethods!.map((m) => m.type)).toEqual(expect.arrayContaining(['oauth', 'api']));
    expect(openai.authMethods![0].type).toBe('oauth');
    expect(all.find((p) => p.id === 'mock')).toMatchObject({ connected: false, authMethods: [{ type: 'api' }] });
  });

  it('lists the models of every usable provider and stores an API key', async () => {
    const mockProvider = (await engine.listProviders()).find((p) => p.id === 'mock')!;
    expect(mockProvider.name).toBe('Mock Provider');
    expect(mockProvider.connected).toBe(true);
    expect(mockProvider.models.map((m) => m.modelId)).toEqual(['mock-large', 'mock-small']);
    const rec = record(engine);
    await engine.setProviderApiKey('mock', 'sk-mock');
    expect(rec.events.some((e) => e.type === 'catalog.changed')).toBe(true);
    expect((await engine.listConnectableProviders()).find((p) => p.id === 'mock')).toMatchObject({ connected: true, account: 'Mock Provider' });
    expect((await engine.listProviders()).find((p) => p.id === 'mock')!.models.length).toBe(2);
    await expect(engine.setProviderApiKey('no-such-provider', 'x')).rejects.toThrow(/not found/i);
  });

  it('picks up a login that is already stored when a new server starts', async () => {
    // What a user who ran `opencode auth login` before installing the extension gets.
    const other = new OpencodeEngine(makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin } }));
    try {
      expect((await other.start()).state).toBe('ready');
      expect((await other.listProviders()).find((p) => p.id === 'mock')?.models.length).toBe(2);
      expect((await other.listConnectableProviders()).find((p) => p.id === 'mock')).toMatchObject({ connected: true, account: 'Mock Provider' });
    } finally {
      await other.dispose();
    }
  });

  it('notices a login made in a terminal while the chat is open', async () => {
    // `opencode auth login` in a terminal is another opencode process writing to the same store.
    const file = path.join(ctx.dir, 'login.json');
    writeFileSync(file, JSON.stringify([{ id: 'cred_22d7d67d80010VARuSUVZXfHnQ', integrationID: 'anthropic', label: 'Work account', active: true, value: { type: 'key', key: 'sk-ant-test' } }]));
    expect((await engine.listConnectableProviders()).find((p) => p.id === 'anthropic')).toMatchObject({ connected: false });
    const rec = record(engine);
    const changed = rec.waitFor('catalog.changed', () => true, 60_000);
    const cli = spawnCli(bin!, ['auth', 'import', '--standalone', file], { cwd: project.dir, env: project.env });
    let out = '';
    cli.stdout.on('data', (c: Buffer) => (out += c.toString()));
    cli.stderr.on('data', (c: Buffer) => (out += c.toString()));
    const code = await new Promise<number | null>((resolve) => cli.on('exit', resolve));
    expect(`${code} ${out}`).toMatch(/^0 [^]*Imported 1 credential/);
    await changed;
    expect((await engine.listConnectableProviders()).find((p) => p.id === 'anthropic')).toMatchObject({ connected: true, account: 'Work account' });
  });

  it('lists the default model, agents and commands', async () => {
    expect(await engine.defaultModel()).toEqual(MODEL);
    const agents = (await engine.listAgents()).map((a) => a.name);
    expect(agents).toContain('build');
    expect(agents).toContain('plan');
    expect(agents).not.toContain('title');
    expect(agents).not.toContain('explore');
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
    expect(assistant.agent).toBe('build');
    expect(assistant.completedAt).toBeGreaterThan(0);
    expect(assistant.usage).toMatchObject({ input: 100, output: 25, reasoning: 5, cacheRead: 20 });
    expect(rec.events.some((e) => e.type === 'part.delta')).toBe(true);
    expect(rec.events.filter((e) => e.type === 'usage').pop()).toMatchObject({ sessionId: session.id, messageId: assistant.id, model: MODEL, usage: { input: 100, output: 25 } });
    expect(rec.events.some((e) => e.type === 'session.status' && e.sessionId === session.id && e.activity === 'busy')).toBe(true);

    // The same data comes back from history, under the same ids.
    const history = await engine.getMessages(session.id);
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(history.map((m) => m.id)).toEqual(messages.map((m) => m.id));
    expect(history[1].parts.map((p) => p.id)).toEqual(assistant.parts.map((p) => p.id));
    expect(history[1].usage).toMatchObject({ input: 100, output: 25, reasoning: 5, cacheRead: 20 });
    expect(history[1].completedAt).toBeGreaterThan(0);

    await rec.waitFor('session.updated', (e) => e.session.id === session.id && e.session.title === 'Mock session title', 20_000).catch(() => undefined);
    const listed = (await engine.listSessions()).find((s) => s.id === session.id)!;
    expect(listed.title).toBe('Mock session title');
    expect(await engine.sessionActivity(session.id)).toBe('idle');
  });

  it('switches model and thinking level per turn', async () => {
    const large = (await engine.listProviders()).find((p) => p.id === 'mock')!.models.find((m) => m.modelId === 'mock-large')!;
    expect(large.efforts!.map((e) => e.id)).toEqual(['low', 'high']);
    const rec = record(engine);
    const session = await engine.createSession();
    const sent = (needle: string) => requests(needle).map((l) => `${l.body.model}:${l.body.reasoning_effort ?? '-'}`);
    await engine.sendPrompt(session.id, { text: 'effort check one', attachments: [], model: { providerId: 'mock', modelId: 'mock-large' }, effort: 'high' });
    await rec.waitIdle(session.id);
    expect(sent('"effort check one"')).toContain('mock-large:high');
    await engine.sendPrompt(session.id, { text: 'effort check two', attachments: [], model: { providerId: 'mock', modelId: 'mock-large' }, effort: 'low' });
    await rec.waitIdle(session.id);
    expect(sent('"effort check two"').at(-1)).toBe('mock-large:low');
    await engine.sendPrompt(session.id, { text: 'effort check three', attachments: [], model: MODEL, agent: 'plan' });
    await rec.waitIdle(session.id);
    expect(sent('"effort check three"').at(-1)).toBe('mock-small:-');
    const replies = rec.messages(session.id).filter((m) => m.role === 'assistant');
    expect(replies.map((m) => m.model?.modelId)).toEqual(['mock-large', 'mock-large', 'mock-small']);
    expect(replies[2].agent).toBe('plan');
    // Model and agent switches are entries of the session's history, not chat messages.
    expect((await engine.getMessages(session.id)).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  });

  it('sends attached files, line ranges and pasted content to the model', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, {
      text: 'what is the secret word?',
      model: MODEL,
      attachments: [
        { id: 'a', kind: 'file', name: 'hello.txt', mime: 'text/plain', path: path.join(project.dir, 'hello.txt') },
        { id: 'b', kind: 'selection', name: 'hello.txt:2-2', mime: 'text/plain', path: path.join(project.dir, 'hello.txt'), range: { startLine: 2, endLine: 2 } },
        { id: 'c', kind: 'selection', name: 'untitled', mime: 'text/plain', text: 'unsaved banana' },
      ],
    });
    await rec.waitIdle(session.id);
    const body = JSON.stringify(requests('what is the secret word?').pop()!.body.messages);
    expect(body).toContain('the secret word is pineapple');
    expect(body).toContain('unsaved banana');
    expect(body).toMatch(/hello\.txt:2-2[^]*second line/);
    const user = rec.messages(session.id)[0];
    expect(user.parts.filter((p) => p.type === 'file').map((p) => (p as { filename: string }).filename)).toEqual(['hello.txt', 'hello.txt:2-2', 'untitled']);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
  });

  it('runs a custom slash command through opencode', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.runCommand(session.id, 'greet', 'Rohit', { text: '/greet Rohit', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    const assistant = rec.messages(session.id).find((m) => m.role === 'assistant')!;
    expect(assistant.parts.find((p) => p.type === 'text')).toMatchObject({ text: 'MOCK[mock-small]: Say hello to Rohit' });
    expect(rec.messages(session.id)[0]).toMatchObject({ role: 'user', parts: [{ type: 'text', text: 'Say hello to Rohit' }] });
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

  it('surfaces permission requests and continues after approval', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id);
    await engine.sendPrompt(session.id, { text: 'run it [[tool:shell {"command":"echo permission-ok"}]]', attachments: [], model: MODEL });
    const { request } = await asked;
    expect(request.kind).toBe('shell');
    expect(request.title).toBe('Allow shell: echo permission-ok?');
    expect(request.detail).toContain('echo permission-ok');
    expect(await engine.sessionActivity(session.id)).toBe('busy');
    // Opening the session again shows the request that is still waiting.
    const replay = rec.waitFor('permission.asked', (e) => e.request.id === request.id);
    await engine.getMessages(session.id);
    await replay;
    await engine.replyPermission(session.id, request.id, 'once');
    await rec.waitIdle(session.id);
    const parts = rec.messages(session.id).filter((m) => m.role === 'assistant').flatMap((m) => m.parts);
    const tool = parts.find((p) => p.type === 'tool')!;
    expect(tool).toMatchObject({ tool: 'shell', status: 'completed', input: { command: 'echo permission-ok' }, callId: request.callId });
    expect((tool as { output: string }).output).toContain('permission-ok');
    expect(parts.filter((p) => p.type === 'text').pop()).toMatchObject({ text: expect.stringContaining('TOOL_RESULT: permission-ok') });
    expect(rec.events.some((e) => e.type === 'permission.resolved' && e.requestId === request.id)).toBe(true);
    const history = (await engine.getMessages(session.id)).flatMap((m) => m.parts).find((p) => p.type === 'tool')!;
    expect(history).toMatchObject({ id: tool.id, status: 'completed' });
  });

  it('Steer now: a message sent while it works goes to the inbox and is read after the current step', async () => {
    expect(engine.capabilities.steer).toBe(true);
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id);
    await engine.sendPrompt(session.id, { text: 'run it [[tool:shell {"command":"sleep 2; echo slept-before-steer"}]]', attachments: [], model: MODEL });
    const { request } = await asked;
    await engine.replyPermission(session.id, request.id, 'once');
    await sleep(500);
    expect(await engine.steer(session.id, { id: 'steer-1', text: 'STEER_V2_MARKER', attachments: [], model: MODEL })).toBe(true);
    await rec.waitIdle(session.id, 60_000);
    await sleep(500);
    // The next model call after the tool carried the tool's result and the new message together.
    const after = requests('STEER_V2_MARKER')[0];
    expect(JSON.stringify(after.body.messages)).toContain('slept-before-steer');
    expect(after.body.messages!.at(-1)).toMatchObject({ role: 'user' });
    const users = (await engine.getMessages(session.id)).filter((m) => m.role === 'user');
    expect(users.map((m) => m.parts.find((p) => p.type === 'text')?.type === 'text' && (m.parts.find((p) => p.type === 'text') as { text: string }).text)).toEqual([expect.stringContaining('run it'), 'STEER_V2_MARKER']);
    // Idle: nothing to steer, the chat sends it as usual.
    expect(await engine.steer(session.id, { id: 'steer-2', text: 'too late', attachments: [], model: MODEL })).toBe(false);
  });

  it('follows the sub-agents a reply starts in the background until each has reported', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const find = '[[tool:subagent {"agent":"general","description":"Find the word","prompt":"read it [[tool:read {\\"path\\":\\"hello.txt\\"}]]"}]]';
    const hi = '[[tool:subagent {"agent":"explore","description":"Say hi","prompt":"just say hi"}]]';
    await engine.sendPrompt(session.id, { text: `two agents ${find} ${hi}`, attachments: [], model: MODEL });
    // The calls return at once; the agents work on in sessions of their own.
    const done = () => agentTurn(rec.messages(session.id), true).agents.filter((a) => a.state === 'completed').length;
    for (let i = 0; i < 300 && done() < 2; i++) await sleep(100);
    for (let i = 0; i < 100 && (await engine.sessionActivity(session.id)) !== 'idle'; i++) await sleep(100);

    const live = agentTurn(rec.messages(session.id), false);
    expect(live.agents.map((a) => [a.label, a.type, a.state])).toEqual([
      ['Find the word', 'general', 'completed'],
      ['Say hi', 'explore', 'completed'],
    ]);
    const [word, greeting] = live.agents;
    expect(word.tools).toMatchObject([{ tool: 'read', title: 'hello.txt', status: 'completed' }]);
    expect(word.tokens).toBe(150);
    expect(word.result).toContain('the secret word is pineapple');
    expect(word.endedAt! - word.startedAt!).toBeGreaterThan(0);
    expect(greeting.tools).toEqual([]);
    expect(greeting.result).toContain('just say hi');
    const updates = rec.events.filter((e) => e.type === 'part.updated' && e.sessionId === session.id && e.part.type === 'tool' && e.part.callId === word.callId).map((e) => (e as { part: ToolPart }).part);
    // The call showed as running for as long as its agent did, never the note meant for the model.
    expect(updates.some((p) => p.status === 'running' && p.sub?.status === 'running' && !!p.sub.sessionId)).toBe(true);
    expect(updates.some((p) => /working in the background/.test(p.output ?? ''))).toBe(false);
    expect(updates.at(-1)).toMatchObject({ status: 'completed', sub: { status: 'completed' } });
    expect((await engine.listSessions()).filter((s) => /Find the word|Say hi/.test(s.title))).toEqual([]);

    // Opened again later, the agents are read back from their sessions.
    const history = agentTurn(await engine.getMessages(session.id), false);
    expect(history.agents.map((a) => [a.label, a.state, a.toolCount, a.tokens])).toEqual([
      ['Find the word', 'completed', 1, 150],
      ['Say hi', 'completed', 0, 150],
    ]);
    expect(history.agents[0].result).toContain('the secret word is pineapple');

    // The transcript: every step of the agent with its output, read from the agent's own session.
    expect(word.sessionId).toBeTruthy();
    const transcript = agentTranscript(rec.messages(session.id), word, await engine.agentTranscript(word.sessionId!));
    expect(transcript.source).toBe('session');
    const steps = transcript.parts.filter((p): p is ToolPart => p.type === 'tool');
    expect(steps).toMatchObject([{ tool: 'read', status: 'completed' }]);
    expect(steps[0].output).toContain('the secret word is pineapple');
    expect(transcript.parts.some((p) => p.type === 'text' && p.text.includes('the secret word is pineapple'))).toBe(true);
  });

  it('rejecting a permission request fails the tool call without reporting an error', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id);
    await engine.sendPrompt(session.id, { text: 'run it [[tool:shell {"command":"echo should-not-run"}]]', attachments: [], model: MODEL });
    await engine.replyPermission(session.id, (await asked).request.id, 'reject');
    await rec.waitIdle(session.id);
    const assistant = rec.messages(session.id).find((m) => m.role === 'assistant')!;
    expect(assistant.parts.find((p) => p.type === 'tool')).toMatchObject({ tool: 'shell', status: 'error' });
    expect(assistant.error).toBeUndefined();
    expect(rec.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('shows the agent\'s questions and sends the answers back', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('question.asked', (e) => e.request.sessionId === session.id);
    const questions = [
      { question: 'Which colour?', header: 'Colour', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }] },
      { question: 'Toppings?', header: 'Top', multiple: true, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
    ];
    await engine.sendPrompt(session.id, { text: `ask me [[tool:question ${JSON.stringify({ questions })}]]`, attachments: [], model: MODEL });
    const { request } = await asked;
    expect(request.questions).toMatchObject([
      { header: 'Colour', question: 'Which colour?', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }] },
      { header: 'Top', question: 'Toppings?', multiple: true },
    ]);
    await engine.replyQuestion(session.id, request.id, [['Blue'], ['A', 'B']]);
    await rec.waitIdle(session.id);
    expect(rec.events.some((e) => e.type === 'question.resolved' && e.requestId === request.id)).toBe(true);
    const text = rec.messages(session.id).filter((m) => m.role === 'assistant').flatMap((m) => m.parts).filter((p) => p.type === 'text').pop() as { text: string };
    expect(text.text).toContain('"Which colour?"="Blue"');
    expect(text.text).toContain('"Toppings?"="A, B"');
  });

  it('answers a side question from the session itself (session.generate), and adds nothing', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'split the invoice tests', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    await rec.waitFor('session.updated', (e) => e.session.id === session.id && e.session.title === 'Mock session title', 20_000).catch(() => undefined);
    await sleep(500);
    const before = (await engine.getMessages(session.id)).map((m) => `${m.role} ${m.id}`);
    const events = rec.events.length;
    const sentBefore = mock.log.length;
    const answer = await engine.askAside(session.id, { model: MODEL, text: asideRequest('what does sharding do?', 'the shard option') });
    expect(answer?.branched).toBe(true);
    expect(answer?.text).toContain('what does sharding do?');
    const sent = mock.log.slice(sentBefore).filter((l) => l.path === '/chat/completions');
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0].body.messages)).toContain('split the invoice tests');
    expect(String(sent[0].body.messages!.at(-1)!.content)).toContain('> the shard option');
    await sleep(800);
    expect(rec.events.slice(events).filter((e) => e.type !== 'catalog.changed' && e.type !== 'mcp.changed')).toEqual([]);
    expect((await engine.getMessages(session.id)).map((m) => `${m.role} ${m.id}`)).toEqual(before);
  });

  it('asks the model for a session name without touching the session', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'research hydrogen cars', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    await rec.waitFor('session.updated', (e) => e.session.id === session.id && e.session.title === 'Mock session title', 20_000).catch(() => undefined);
    await sleep(500);
    const api = (engine as unknown as { v2: { client: { get<T>(p: string, q?: Record<string, unknown>): Promise<T> } } }).v2.client;
    const snapshot = async () => ({
      listed: (await engine.listSessions()).map((s) => `${s.id} ${s.title}`).sort(),
      all: ((await engine.listAllSessions()) ?? []).map((s) => s.id).sort(),
      // Every session the server has, children included.
      server: ((await api.get<{ data: { id: string }[] }>('api/session', { limit: 200 })).data ?? []).map((s) => s.id).sort(),
      messages: (await engine.getMessages(session.id)).map((m) => `${m.role} ${m.id}`),
    });
    const before = await snapshot();
    const events = rec.events.length;
    const sentBefore = mock.log.length;

    const text = titleRequest(['research hydrogen cars'], 'MOCK[mock-small]: research hydrogen cars');
    const suggestion = await engine.suggestTitle(session.id, { model: MODEL, text });
    expect(suggestion).toMatchObject({ text: 'Mock session title', model: MODEL, usage: { input: 100, output: 30, cacheRead: 20 } });

    // One model call with the session's model, in the session's context, ending with our request.
    const sent = mock.log.slice(sentBefore).filter((l) => l.path === '/chat/completions');
    expect(sent).toHaveLength(1);
    expect(sent[0].body.model).toBe('mock-small');
    expect(String(sent[0].body.messages!.at(-1)!.content)).toContain('You name conversations');

    // Nothing was added, announced or left behind.
    await sleep(800);
    expect(rec.events.slice(events).filter((e) => e.type !== 'catalog.changed' && e.type !== 'mcp.changed')).toEqual([]);
    expect(await snapshot()).toEqual(before);

    // Stopped half-way: the same.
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
    // The session answers the next message as if nothing had happened.
    await engine.sendPrompt(session.id, { text: 'and trucks?', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    expect((await engine.getMessages(session.id)).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(JSON.stringify(requests('and trucks?').pop()!.body.messages)).not.toContain('You name conversations');
  });

  it('renames, forks, undoes, redoes and deletes sessions', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'first message', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    await engine.sendPrompt(session.id, { text: 'second message', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);

    await engine.renameSession(session.id, 'Renamed by test');
    await rec.waitFor('session.updated', (e) => e.session.id === session.id && e.session.title === 'Renamed by test', 10_000);
    expect((await engine.listSessions()).find((s) => s.id === session.id)!.title).toBe('Renamed by test');

    const fork = await engine.forkSession(session.id);
    expect(fork.id).not.toBe(session.id);
    expect((await engine.getMessages(fork.id)).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);

    await engine.undo(session.id);
    expect((await engine.getMessages(session.id)).map((m) => m.parts[0])).toMatchObject([{ text: 'first message' }, { text: 'MOCK[mock-small]: first message' }]);
    await engine.undo(session.id);
    expect(await engine.getMessages(session.id)).toEqual([]);
    await expect(engine.undo(session.id)).rejects.toThrow(/Nothing to undo/);
    await engine.redo(session.id);
    expect((await engine.getMessages(session.id)).length).toBe(4);

    await engine.deleteSession(fork.id);
    await engine.deleteSession(session.id);
    await rec.waitFor('session.deleted', (e) => e.sessionId === session.id, 10_000);
    const ids = (await engine.listSessions()).map((s) => s.id);
    expect(ids).not.toContain(session.id);
    expect(ids).not.toContain(fork.id);
  });

  it('rewinds files to before a message with the conversation kept, and forks from a message', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const file = path.join(project.dir, 'rewind.txt');
    const added = path.join(project.dir, 'added.txt');
    writeFileSync(file, 'v0\n');
    const write = (label: string, target: string, content: string) => `${label} [[tool:write ${JSON.stringify({ path: target, content })}]]`;
    for (const [label, target, content] of [['rewind one', file, 'v1\n'], ['rewind two', file, 'v2\n'], ['rewind three', added, 'new\n']] as const) {
      await engine.sendPrompt(session.id, { text: write(label, target, content), attachments: [], model: MODEL, agent: 'build' });
      await rec.waitIdle(session.id);
    }
    expect(readFileSync(file, 'utf8')).toBe('v2\n');
    expect(existsSync(added)).toBe(true);
    const before = await engine.getMessages(session.id);
    const users = before.filter((m) => m.role === 'user');
    expect(users.length).toBe(3);

    await engine.rewindFiles(session.id, users[1].id);
    expect(readFileSync(file, 'utf8')).toBe('v1\n');
    expect(existsSync(added)).toBe(false);
    expect((await engine.getMessages(session.id)).map((m) => m.id)).toEqual(before.map((m) => m.id));
    await engine.rewindFiles(session.id, users[0].id);
    expect(readFileSync(file, 'utf8')).toBe('v0\n');

    const fork = await engine.forkSession(session.id, users[1].id);
    const forked = await engine.getMessages(fork.id);
    expect(forked.filter((m) => m.role === 'user').length).toBe(1);
    expect(JSON.stringify(forked)).not.toContain('rewind two');
    expect(readFileSync(file, 'utf8')).toBe('v0\n');
    await engine.deleteSession(fork.id);
    await engine.deleteSession(session.id);
  });

  it('stops a reply', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: `long answer please [[slow]] ${'word '.repeat(60)}`, attachments: [], model: MODEL });
    await rec.waitFor('part.delta', (e) => e.sessionId === session.id);
    await engine.abort(session.id);
    await rec.waitIdle(session.id, 30_000);
    const assistant = rec.messages(session.id).find((m) => m.role === 'assistant')!;
    expect(assistant.error).toBeUndefined();
    expect(assistant.completedAt).toBeGreaterThan(0);
    expect(rec.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('compacts a conversation', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'something to summarize', attachments: [], model: MODEL });
    await rec.waitIdle(session.id);
    const idle = rec.waitFor('session.status', (e) => e.sessionId === session.id && e.activity === 'idle');
    await engine.compactSession(session.id);
    await idle;
    const notice = (m: { parts: { type: string; text?: string }[] }) => m.parts.some((p) => p.type === 'notice' && p.text === 'Conversation compacted');
    expect(rec.messages(session.id).some(notice)).toBe(true);
    expect((await engine.getMessages(session.id)).some(notice)).toBe(true);
  });

  it('reports provider errors', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const errored = rec.waitFor('error', (e) => e.sessionId === session.id, 90_000).catch(() => undefined);
    await engine.sendPrompt(session.id, { text: 'fail please [[error]]', attachments: [], model: MODEL });
    // opencode retries 5xx responses with backoff; stop once the retry state shows up or the error arrives.
    await Promise.race([errored, rec.waitFor('session.status', (e) => e.sessionId === session.id && e.activity === 'retry', 90_000)]);
    await engine.abort(session.id);
    await rec.waitIdle(session.id, 30_000).catch(() => undefined);
    const saw = rec.events.some((e) => (e.type === 'session.status' && e.activity === 'retry' && /mock failure/i.test(e.detail ?? '')) || (e.type === 'error' && /mock failure/i.test(e.message)));
    expect(saw).toBe(true);
  });

  it('restart brings up a fresh server', async () => {
    const status = await engine.restart();
    expect(status.state).toBe('ready');
    expect((await engine.listSessions()).length).toBeGreaterThan(0);
    expect((await engine.listProviders()).some((p) => p.id === 'mock')).toBe(true);
  });
});

describe.skipIf(!bin)('the chat on OpenCode 2 (controller + real `opencode serve` + mock LLM)', () => {
  let mock: { listen(): Promise<number>; close(): Promise<void> };
  let project: ReturnType<typeof makeOpencodeV2Project>;
  let ctx: TestContext;
  let host: FakeHost;
  let engine: OpencodeEngine;
  let controller: ChatController;
  const texts = (parts: Part[]) => parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text);

  beforeAll(async () => {
    mock = createMockLlm();
    project = makeOpencodeV2Project(await mock.listen());
    ctx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin } });
    host = new FakeHost(ctx);
    engine = new OpencodeEngine(ctx);
    controller = new ChatController(new Map<EngineId, Engine>([['opencode', engine]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
  });

  afterAll(async () => {
    controller?.dispose();
    await engine?.dispose();
    await mock?.close();
    await sleep(300);
    project?.cleanup();
    ctx?.cleanup();
  });

  it('opens with the models, agents and commands of the installed opencode, and no share button', async () => {
    const v = await host.until((s) => !s.loading && s.providers.some((p) => p.id === 'mock'), 30_000, 'the catalog');
    expect(v.engines.find((e) => e.engine === 'opencode')).toMatchObject({ state: 'ready', version: expect.stringMatching(/^2\./) });
    expect(v.model).toEqual(MODEL);
    expect(v.agents.map((a) => a.name)).toEqual(expect.arrayContaining(['build', 'plan']));
    expect(v.commands.find((c) => c.name === 'greet')).toMatchObject({ source: 'engine' });
    expect(v.mcp).toMatchObject([{ name: 'mockmcp' }]);
    expect(v.capabilities).toMatchObject({ share: false, undo: true, fork: true, permissions: true, providerAuth: true });
    expect(v.notice?.level).not.toBe('error');
  });

  it('sends a message, streams the reply, records usage and gets a title', async () => {
    await controller.handleMessage({ type: 'send', text: 'hello from the controller' });
    const v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt), 60_000, 'assistant reply');
    expect(v.sessionId).toMatch(/^ses/);
    expect(v.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(texts(v.messages[0].parts)).toEqual(['hello from the controller']);
    expect(texts(v.messages[1].parts)).toEqual(['MOCK[mock-small]: hello from the controller']);
    expect(host.posted.some((m) => (m.type === 'event' && m.event.type === 'part.delta') || (m.type === 'events' && m.events.some((e) => e.type === 'part.delta')))).toBe(true);
    const withUsage = await host.until((s) => !!s.sessionUsage && s.sessionUsage.usage.input > 0, 10_000, 'session usage');
    expect(withUsage.sessionUsage).toMatchObject({ engine: 'opencode', messages: 1, usage: { input: 100, output: 30, cacheRead: 20 } });
    await host.until((s) => s.sessions.some((x) => x.id === s.sessionId && x.title === 'Mock session title'), 20_000, 'session title');
  });

  it('asks before a shell command, continues after Allow, and undoes the exchange', async () => {
    await controller.handleMessage({ type: 'send', text: 'go [[tool:shell {"command":"echo from-controller"}]]' });
    const asked = await host.until((s) => s.permissions.length === 1, 60_000, 'permission request');
    expect(asked.permissions[0]).toMatchObject({ kind: 'shell', title: 'Allow shell: echo from-controller?' });
    await controller.handleMessage({ type: 'permissionReply', requestId: asked.permissions[0].id, reply: 'once' });
    let v = await host.until((s) => s.activity === 'idle' && s.permissions.length === 0 && s.messages.some((m) => m.parts.some((p) => p.type === 'tool' && p.status === 'completed')), 60_000, 'tool completion');
    expect(v.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool').pop()).toMatchObject({ tool: 'shell', status: 'completed' });
    expect(v.messages.filter((m) => m.role === 'user').length).toBe(2);

    await controller.handleMessage({ type: 'send', text: '/undo' });
    v = await host.until((s) => s.messages.filter((m) => m.role === 'user').length === 1, 20_000, 'the undone exchange to disappear');
    expect(texts(v.messages.at(-1)!.parts)).toEqual(['MOCK[mock-small]: hello from the controller']);
    await controller.handleMessage({ type: 'send', text: '/redo' });
    await host.until((s) => s.messages.filter((m) => m.role === 'user').length === 2, 20_000, 'the exchange to come back');
    await controller.handleMessage({ type: 'send', text: '/share' });
    expect(host.view!.notice!.text).toMatch(/not supported/);
  });

  it('opens the session again with the same messages', async () => {
    const before = host.view!.messages.map((m) => m.id);
    const id = host.view!.sessionId!;
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.messages).toEqual([]);
    await controller.handleMessage({ type: 'switchSession', sessionId: id });
    const v = await host.until((s) => s.sessionId === id && s.messages.length > 0, 20_000, 'the session to load');
    expect(v.messages.map((m) => m.id)).toEqual(before);
    expect(v.activity).toBe('idle');
  });
});
