import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { UsageLedger } from '../../src/core/usageLedger';
import type { Engine } from '../../src/core/engine';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { CodexEngine } from '../../src/engines/cli/codex';
import { filesChangedFrom } from '../../src/shared/rewind';
import { asideRequest } from '../../src/shared/aside';
import { titleRequest } from '../../src/shared/sessionTitle';
import { agentTurn, agentTranscript } from '../../src/shared/subagents';
import type { EngineId, ToolPart } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { multiAttachments } from '../helpers/attachments';
import { MemoryStore, findBin, makeContext, record } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
import type { TestContext } from '../helpers/context';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

/**
 * These tests drive the REAL Claude Code and Codex CLIs. Instead of a subscription login
 * they are pointed at the local mock API with a dummy key, which exercises exactly the
 * same CLI flags and output parsing the extension uses with a signed-in CLI.
 */
const claudeBin = await findBin('claude', 'CLAUDE_BIN');
const codexBin = await findBin('codex', 'CODEX_BIN');
const MOCK_MCP = path.resolve('test/fixtures/mock-mcp.mjs');

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: Record<string, unknown> }[] };

/** Environment for the CLIs under test, without Claude Code variables inherited from a parent agent session. */
function cleanEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_)/.test(k)) delete env[k];
  return { ...env, ...extra };
}

/** Every file under a folder, as paths relative to it (empty when the folder is not there). */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true, withFileTypes: true }) as unknown as { name: string; parentPath?: string; path?: string; isFile(): boolean }[])
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path ?? dir, e.name)).replace(/\\/g, '/'))
    .sort();
}

describe.skipIf(!claudeBin)('Claude Code engine (real `claude` CLI + mock Anthropic API)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine;
  let project: string;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext();
    project = path.join(base.dir, 'project');
    const home = path.join(base.dir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { mockmcp: { command: process.execPath, args: [MOCK_MCP] }, other: { command: process.execPath, args: [MOCK_MCP] } } }));
    ctx = Object.assign(base, {
      cwd: () => project,
      env: cleanEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' }),
    });
    ctx.settings['claudeCode.path'] = claudeBin;
    // The mock is reached with a dummy API key, so these tests run in API-key mode (key from the environment).
    ctx.settings['claudeCode.auth'] = 'apiKey';
    engine = new ClaudeCodeEngine(ctx);
    const status = await engine.start();
    expect(status.state).toBe('ready');
    expect(status.version).toMatch(/^\d+\./);
  });

  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('streams a reply with thinking, usage and cost, and learns the real model name', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'hello claude [[think]]', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session.id, 100_000);
    const assistant = rec.messages(session.id)[1];
    expect(assistant.error).toBeUndefined();
    expect(assistant.parts.map((p) => p.type)).toEqual(['reasoning', 'text']);
    // The CLI may prepend its own <system-reminder> blocks to the user turn, which the mock echoes back.
    expect((assistant.parts[1] as { text: string }).text).toMatch(/^MOCK\[claude-[\w.-]+\]: [\s\S]*hello claude$/);
    expect(assistant.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20, cacheWrite: 0 });
    expect(assistant.usage!.cost).toBeGreaterThan(0);
    // One model call: the context after it is what that call read and wrote.
    expect(assistant).toMatchObject({ contextTokens: 150, calls: 1 });
    // The reply names the model that answered, not the alias that was asked for.
    expect(assistant.model!.modelId).toMatch(/^claude-sonnet-\d/);
    expect(rec.events.filter((e) => e.type === 'part.delta').length).toBeGreaterThan(3);
    // Slash commands are learned from the CLI's init message.
    const commands = await engine.listCommands();
    expect(commands.length).toBeGreaterThan(3);
    expect(commands.every((c) => c.source === 'engine')).toBe(true);
  });

  it('passes several attachments to Claude Code with the prompt', async () => {
    const { attachments, paths } = multiAttachments(path.join(project, 'multi'));
    const rec = record(engine);
    const session = await engine.createSession();
    const before = mock.log.length;
    await engine.sendPrompt(session.id, { text: 'compare these three', attachments, model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session.id, 100_000);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
    // Claude Code reads files with its own tools: it gets their paths, and the selected lines inline.
    const sent = JSON.stringify(mock.log.slice(before).filter((l) => l.path === '/messages').map((l) => l.body.messages));
    expect(sent).toContain('compare these three');
    for (const p of paths) expect(sent).toContain(JSON.stringify(p).slice(1, -1));
    expect(sent).toContain('GAMMA_MARKER');
  });

  it('rewinds files to before a message and forks the session from a message', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const model = { providerId: 'claude-code', modelId: 'sonnet' };
    // The real path: on Windows the temp folder's short name (RUNNER~1) reads as outside the project, and the edit is not made.
    // Each turn creates a file of its own. Claude Code's Write refuses to overwrite a file it has not read
    // ("File has not been read yet"), which a real model does first and this scripted one does not.
    const file = path.join(realpathSync.native(project), 'rewind-one.txt');
    const fileTwo = path.join(realpathSync.native(project), 'rewind-two.txt');
    const approve = engine.onEvent((e) => {
      if (e.type === 'permission.asked') void engine.replyPermission(e.request.sessionId, e.request.id, 'once');
    });
    // Released even when the test fails: left in place it would answer the permission tests that follow.
    try {
      const write = (label: string, target: string) => `${label} [[tool!:Write ${JSON.stringify({ file_path: target, content: `${label}\n` })}]]`;
      await engine.sendPrompt(session.id, { text: write('rewind one', file), attachments: [], model });
      await rec.waitIdle(session.id, 100_000);
      await engine.sendPrompt(session.id, { text: write('rewind two', fileTwo), attachments: [], model });
      await rec.waitIdle(session.id, 100_000);
      // What the Write calls came back with, so a run where the file was not written says why.
      const writes = (await engine.getMessages(session.id)).flatMap((m) => m.parts).filter((p): p is ToolPart => p.type === 'tool').map((p) => ({ tool: p.tool, status: p.status, error: p.error, output: p.output?.slice(0, 300) }));
      expect(writes.filter((w) => w.status !== 'completed')).toEqual([]);
      expect(writes.length).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe('rewind one\n');
      expect(readFileSync(fileTwo, 'utf8')).toBe('rewind two\n');
      const [first, , second] = await engine.getMessages(session.id);
      // Each prompt that started a turn has a restore point.
      expect(first.checkpoint).toBe(true);
      expect(second.checkpoint).toBe(true);
      expect(filesChangedFrom(await engine.getMessages(session.id), second.id)).toEqual([fileTwo]);

      // Rewind code to the second message: its edit is undone, the conversation is untouched.
      await engine.rewindFiles(session.id, second.id);
      expect(existsSync(fileTwo)).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe('rewind one\n');
      expect((await engine.getMessages(session.id)).length).toBe(4);
      await engine.rewindFiles(session.id, first.id);
      expect(existsSync(file)).toBe(false);

      // Fork from the second message: the fork holds the first exchange only, and the model is not shown the second.
      const fork = await engine.forkSession(session.id, second.id);
      const forked = await engine.getMessages(fork.id);
      expect(forked.map((m) => m.role)).toEqual(['user', 'assistant']);
      expect(forked[0].checkpoint).toBe(true);
      await engine.sendPrompt(fork.id, { text: 'after the fork', attachments: [], model });
      await rec.waitIdle(fork.id, 100_000);
      expect((await engine.getMessages(fork.id))[3].error).toBeUndefined();
      const sent = JSON.stringify(mock.log.filter((l) => l.path === '/messages' && JSON.stringify(l.body.messages).includes('after the fork')).pop()!.body.messages);
      expect(sent).toContain('rewind one');
      expect(sent).not.toContain('rewind two');
      // The original still has both exchanges, and the fork can still rewind to a point it inherited.
      expect((await engine.getMessages(session.id)).length).toBe(4);
      writeFileSync(file, 'put back by hand\n');
      await engine.rewindFiles(fork.id, (await engine.getMessages(fork.id))[0].id);
      expect(existsSync(file)).toBe(false);

      // A fork from the very first message is a new conversation.
      const fresh = await engine.forkSession(session.id, first.id);
      expect(await engine.getMessages(fresh.id)).toEqual([]);
      await engine.sendPrompt(fresh.id, { text: 'fresh start', attachments: [], model });
      await rec.waitIdle(fresh.id, 100_000);
      const freshSent = JSON.stringify(mock.log.filter((l) => l.path === '/messages' && JSON.stringify(l.body.messages).includes('fresh start')).pop()!.body.messages);
      expect(freshSent).not.toContain('rewind one');
    } finally {
      approve.dispose();
    }
  });

  it('resumes the same Claude Code conversation on the next turn', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const model = { providerId: 'claude-code', modelId: 'default' };
    await engine.sendPrompt(session.id, { text: 'turn one', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    await engine.sendPrompt(session.id, { text: 'turn two', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    const messages = rec.messages(session.id);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(messages[3].error).toBeUndefined();
    // The second API request carries the first exchange, proving --resume worked.
    const last = mock.log.filter((l) => l.path === '/messages' && JSON.stringify(l.body.messages).includes('turn two')).pop()!;
    expect(JSON.stringify(last.body.messages)).toContain('turn one');
    // "default" is replaced by the model the CLI actually used.
    expect(messages[3].model!.modelId).toMatch(/^claude-/);
  });

  it('runs an MCP tool through Claude Code and shows it as a tool card', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    ctx.settings['claudeCode.permissionMode'] = 'bypassPermissions';
    await engine.sendPrompt(session.id, { text: 'add numbers [[tool!:mcp__mockmcp__add {"a":20,"b":22}]]', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session.id, 100_000);
    ctx.settings['claudeCode.permissionMode'] = 'acceptEdits';
    const assistant = rec.messages(session.id)[1];
    expect(assistant.error).toBeUndefined();
    const tool = assistant.parts.find((p) => p.type === 'tool')!;
    expect(tool).toMatchObject({ tool: 'mcp__mockmcp__add', status: 'completed', input: { a: 20, b: 22 } });
    expect((tool as { output: string }).output).toContain('42');
    expect((assistant.parts.at(-1) as { text: string }).text).toContain('TOOL_RESULT:');
    // Two API round trips are summed by the CLI.
    expect(assistant.usage!.output).toBe(60);
    // The context is one round trip's worth, not the sum: that is what the context meter shows.
    expect(assistant).toMatchObject({ contextTokens: 150, calls: 2 });
  });

  it('follows the sub-agents a reply starts, in the background too, until each has reported', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    writeFileSync(path.join(project, 'hello.txt'), 'the secret word is pineapple\n');
    // Forward slashes: the path travels inside JSON inside JSON, where a Windows separator would need escaping twice.
    const file = JSON.stringify(path.join(project, 'hello.txt').replace(/\\/g, '/')).replace(/"/g, '\\"');
    const find = `[[tool!:Agent {"description":"Find the word","prompt":"read it [[tool!:Read {\\"file_path\\":${file}}]]","subagent_type":"general-purpose"}]]`;
    const hi = '[[tool!:Agent {"description":"Say hi","prompt":"just say hi","subagent_type":"Explore"}]]';
    // A sub-agent asks before it acts like the main conversation does, and the question arrives in
    // the chat. Whether reading this file needs one depends on how the system spells the temp folder.
    const asked: string[] = [];
    const approve = engine.onEvent((e) => {
      if (e.type !== 'permission.asked') return;
      asked.push(e.request.title);
      void engine.replyPermission(e.request.sessionId, e.request.id, 'once');
    });
    const add = '[[tool!:Agent {"description":"Add numbers","prompt":"add them [[tool!:mcp__mockmcp__add {\\"a\\":1,\\"b\\":2}]]","subagent_type":"general-purpose"}]]';
    await engine.sendPrompt(session.id, { text: `three agents ${find} ${hi} ${add}`, attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session.id, 100_000).catch((err: Error) => {
      // Say where the reply was when it got stuck: which agents and tool calls were still open.
      const parts = (rec.messages(session.id)[1]?.parts ?? []).filter((p): p is ToolPart => p.type === 'tool');
      throw new Error(`${err.message.slice(0, 80)}\nTool calls: ${parts.map((p) => `${p.tool}[${p.status}${p.sub ? `, agent ${p.sub.status}, ${p.sub.toolCount ?? 0} calls` : ''}${p.error ? `, ${p.error.slice(0, 120)}` : ''}]`).join(' ')}\n${ctx.logs.slice(-15).join('\n')}`);
    });

    approve.dispose();

    const assistant = rec.messages(session.id)[1];
    expect(assistant.error).toBeUndefined();
    const turn = agentTurn(rec.messages(session.id), false);
    expect(turn.agents.map((a) => [a.label, a.type, a.state])).toEqual([
      ['Find the word', 'general-purpose', 'completed'],
      ['Say hi', 'Explore', 'completed'],
      ['Add numbers', 'general-purpose', 'completed'],
    ]);
    const [word, greeting, sum] = turn.agents;
    // An agent's tool call that needs approval asks in the chat, and goes on once it is allowed.
    expect(asked).toContain('Allow add (mockmcp MCP server)?');
    expect(sum.tools).toMatchObject([{ tool: 'mcp__mockmcp__add', status: 'completed' }]);
    expect(sum.result).toContain('3');
    // The agent's own tool call is shown under it, with its tokens and what it reported.
    expect(word.tools).toMatchObject([{ tool: 'Read', status: 'completed', title: expect.stringMatching(/hello\.txt$/) }]);
    expect(word.toolCount).toBe(1);
    expect(word.tokens).toBeGreaterThan(0);
    expect(word.prompt).toContain('read it');
    expect(word.result).toContain('the secret word is pineapple');
    expect(word.endedAt! - word.startedAt!).toBeGreaterThan(0);
    expect(greeting.tools).toEqual([]);
    expect(greeting.result).toContain('just say hi');
    // The transcript: what the agent wrote and each of its calls with the output, in order.
    const transcript = agentTranscript(rec.messages(session.id), word);
    expect(transcript.source).toBe('reply');
    const read = transcript.parts.find((p): p is ToolPart => p.type === 'tool' && p.tool === 'Read')!;
    expect(read.output).toContain('the secret word is pineapple');
    expect(transcript.parts.at(-1)).toMatchObject({ type: 'text', text: expect.stringContaining('the secret word is pineapple') });
    expect(transcript.parts.filter((p) => p.type === 'text' && p.text.includes('the secret word is pineapple'))).toHaveLength(1);
    // The call kept running while its agent worked, and never showed the note meant for the model.
    const updates = rec.events.filter((e) => e.type === 'part.updated' && e.part.type === 'tool' && e.part.callId === word.callId).map((e) => (e as { part: ToolPart }).part);
    expect(updates.some((p) => p.status === 'running' && p.sub?.status === 'running')).toBe(true);
    expect(updates.some((p) => /Async agent launched/.test(p.output ?? ''))).toBe(false);
    expect(updates.at(-1)).toMatchObject({ status: 'completed', sub: { status: 'completed' } });
    // Every model call of the main conversation is counted, also those after an agent reported back.
    expect(assistant.usage!.output).toBeGreaterThanOrEqual(60);
    // It is saved with the conversation.
    const saved = agentTurn(await engine.getMessages(session.id), false);
    expect(saved.agents.map((a) => [a.label, a.state])).toEqual([
      ['Find the word', 'completed'],
      ['Say hi', 'completed'],
      ['Add numbers', 'completed'],
    ]);
  });

  it('charges each reply of a resumed conversation its own cost', async () => {
    // Claude Code reports `total_cost_usd` for the whole conversation, so the second and third
    // turns of a resumed session would each be charged everything before them as well.
    const rec = record(engine);
    const session = await engine.createSession();
    const model = { providerId: 'claude-code', modelId: 'sonnet' };
    for (const text of ['cost one', 'cost two', 'cost three']) {
      await engine.sendPrompt(session.id, { text, attachments: [], model });
      await rec.waitIdle(session.id, 100_000);
    }
    const replies = rec.messages(session.id).filter((m) => m.role === 'assistant');
    expect(replies.map((m) => m.error)).toEqual([undefined, undefined, undefined]);
    // The mock bills every call the same, so every reply costs the same.
    for (const m of replies) expect(m.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20 });
    const [first, second, third] = replies.map((m) => m.usage!.cost);
    expect(first).toBeGreaterThan(0);
    expect(second).toBeCloseTo(first, 6);
    expect(third).toBeCloseTo(first, 6);
    // And a session saved by an earlier version, with the running cost in every reply, is put right when opened.
    const stored = await engine.getMessages(session.id);
    const saved = stored.filter((m) => m.role === 'assistant');
    saved[1].usage = { ...saved[1].usage!, cost: first * 2 };
    saved[2].usage = { ...saved[2].usage!, cost: first * 3 };
    const internals = engine as unknown as { store: { get(id: string): Promise<{ meta: Record<string, unknown> }> } };
    const meta = (await internals.store.get(session.id)).meta;
    delete meta.costPerTurn;
    delete meta.claudeCostTotal;
    const repaired = (await engine.getMessages(session.id)).filter((m) => m.role === 'assistant').map((m) => m.usage!.cost);
    for (const cost of repaired) expect(cost).toBeCloseTo(first, 6);
    expect(meta.claudeCostTotal).toBeCloseTo(first * 3, 6);
  });

  it('lists the models the account can use, with their real names', async () => {
    const [provider] = await engine.listProviders();
    const models = provider.models;
    expect(models[0]).toMatchObject({ modelId: 'default' });
    expect(models[0].name).toMatch(/^Default \(\w+ \d/);
    // Aliases stay the ids the CLI takes, but are shown by model and version (e.g. "Opus 5.5").
    const opus = models.find((m) => m.modelId === 'opus')!;
    expect(opus.name).toMatch(/^Opus \d/);
    expect(opus.resolvedId).toMatch(/^claude-opus-/);
    expect(models.every((m) => !/\$/.test(m.description ?? ''))).toBe(true);
    expect(models.length).toBeGreaterThanOrEqual(3);
    // Nothing twice, and Opus Plan Mode (an alias the CLI takes but does not list) is offered too.
    expect(new Set(models.map((m) => m.modelId)).size).toBe(models.length);
    expect(models.find((m) => m.modelId === 'opusplan')).toMatchObject({ name: 'Opus Plan Mode' });
    for (const family of ['fable', 'opus', 'sonnet', 'haiku']) expect(models.some((m) => m.modelId === family), family).toBe(true);
  });

  it('runs a model the CLI does not list: Opus Plan Mode and a model added by name', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const sent = () => mock.log.filter((l) => l.path.endsWith('/messages')).map((l) => String(l.body.model));
    let before = sent().length;
    await engine.sendPrompt(session.id, { text: 'plan mode alias', attachments: [], model: { providerId: 'claude-code', modelId: 'opusplan' } });
    await rec.waitIdle(session.id, 90_000);
    expect(rec.messages(session.id).at(-1)!.error).toBeUndefined();
    // Outside plan mode the alias runs on Sonnet.
    expect(sent().slice(before).some((m) => /^claude-sonnet-/.test(m))).toBe(true);

    ctx.settings['claudeCode.models'] = ['claude-opus-5'];
    try {
      const [provider] = await engine.listProviders();
      expect(provider.models.find((m) => m.modelId === 'claude-opus-5')).toMatchObject({ name: 'Opus 5', description: 'Added by you' });
      expect(provider.models.filter((m) => m.modelId === 'claude-opus-5')).toHaveLength(1);
      before = sent().length;
      await engine.sendPrompt(session.id, { text: 'an earlier version', attachments: [], model: { providerId: 'claude-code', modelId: 'claude-opus-5' } });
      await rec.waitIdle(session.id, 90_000);
      expect(rec.messages(session.id).at(-1)!.error).toBeUndefined();
      expect(sent().slice(before)).toContain('claude-opus-5');
    } finally {
      delete ctx.settings['claudeCode.models'];
    }
  });

  it('asks before a tool runs, in the chat: allow, always allow, deny', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const model = { providerId: 'claude-code', modelId: 'sonnet' };
    // acceptEdits (the default) lets Claude Code edit files, but an MCP tool needs approval.
    const asked = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id, 60_000);
    await engine.sendPrompt(session.id, { text: 'add please [[tool!:mcp__mockmcp__add {"a":1,"b":2}]]', attachments: [], model });
    const { request } = await asked;
    expect(request).toMatchObject({ kind: 'mcp', title: 'Allow add (mockmcp MCP server)?' });
    expect(JSON.parse(request.detail!)).toEqual({ a: 1, b: 2 });
    await engine.replyPermission(session.id, request.id, 'always');
    await rec.waitIdle(session.id, 100_000);
    let tool = rec.messages(session.id)[1].parts.find((p) => p.type === 'tool')!;
    expect(tool).toMatchObject({ tool: 'mcp__mockmcp__add', status: 'completed' });
    expect((tool as { output: string }).output).toContain('3');

    // "Always allow" holds for the rest of the session: no second prompt.
    const asks = () => rec.events.filter((e) => e.type === 'permission.asked').length;
    const before = asks();
    await engine.sendPrompt(session.id, { text: 'again [[tool!:mcp__mockmcp__add {"a":5,"b":5}]]', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    expect(asks()).toBe(before);
    tool = rec.messages(session.id)[3].parts.find((p) => p.type === 'tool')!;
    expect((tool as { output: string }).output).toContain('10');

    // Deny: the tool does not run, and Claude Code is told why.
    const other = await engine.createSession();
    const asked2 = rec.waitFor('permission.asked', (e) => e.request.sessionId === other.id, 60_000);
    await engine.sendPrompt(other.id, { text: 'echo [[tool!:mcp__mockmcp__echo {"text":"secret"}]]', attachments: [], model });
    await engine.replyPermission(other.id, (await asked2).request.id, 'reject');
    await rec.waitIdle(other.id, 100_000);
    tool = rec.messages(other.id)[1].parts.find((p) => p.type === 'tool')!;
    expect(tool).toMatchObject({ status: 'error' });
    expect(JSON.stringify(tool)).toMatch(/denied/i);
    expect(JSON.stringify(tool)).not.toContain('ECHO: secret');
  });

  it('auto mode runs tools without asking', async () => {
    ctx.settings.approvals = 'auto';
    try {
      const rec = record(engine);
      const session = await engine.createSession();
      await engine.sendPrompt(session.id, { text: 'auto [[tool!:mcp__mockmcp__add {"a":40,"b":2}]]', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
      await rec.waitIdle(session.id, 100_000);
      expect(rec.events.some((e) => e.type === 'permission.asked')).toBe(false);
      const tool = rec.messages(session.id)[1].parts.find((p) => p.type === 'tool')!;
      expect(tool).toMatchObject({ status: 'completed' });
      expect((tool as { output: string }).output).toContain('42');
    } finally {
      delete ctx.settings.approvals;
    }
  });

  it('sends the chosen effort level to the model', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const model = { providerId: 'claude-code', modelId: 'sonnet' };
    const efforts = () => mock.log.filter((l) => l.path.includes('messages') && JSON.stringify(l.body.messages ?? '').includes('effort check')).map((l) => (l.body.output_config as { effort?: string } | undefined)?.effort);
    await engine.sendPrompt(session.id, { text: 'effort check one', attachments: [], model, effort: 'low' });
    await rec.waitIdle(session.id, 100_000);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
    expect(efforts().at(-1)).toBe('low');
    await engine.sendPrompt(session.id, { text: 'effort check two', attachments: [], model, effort: 'max' });
    await rec.waitIdle(session.id, 100_000);
    expect(efforts().at(-1)).toBe('max');
    // Without a choice the flag is left out and the CLI's own default applies again.
    await engine.sendPrompt(session.id, { text: 'effort check three', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    expect(efforts()).toHaveLength(3);
    expect(efforts().at(-1)).not.toBe('max');
    // The levels offered in the picker are the ones the CLI lists for the model.
    const listed = (await engine.listProviders())[0].models;
    for (const m of listed.filter((x) => x.efforts)) expect(m.efforts!.map((e) => e.id)).toEqual(expect.arrayContaining(['low', 'high']));
  });

  it("shows Claude's questions in the chat and returns the answers, typed ones included", async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const model = { providerId: 'claude-code', modelId: 'sonnet' };
    const ask = { questions: [{ question: 'Which library?', header: 'Library', options: [{ label: 'React', description: 'r' }, { label: 'Vue', description: 'v' }], multiSelect: false }, { question: 'Which features?', header: 'Features', options: [{ label: 'Auth', description: 'a' }, { label: 'Billing', description: 'b' }], multiSelect: true }] };
    const asked = rec.waitFor('question.asked', (e) => e.request.sessionId === session.id, 60_000);
    await engine.sendPrompt(session.id, { text: `ask me [[tool!:AskUserQuestion ${JSON.stringify(ask)}]]`, attachments: [], model });
    const { request } = await asked;
    expect(request.questions).toEqual([
      { question: 'Which library?', header: 'Library', options: [{ label: 'React', description: 'r' }, { label: 'Vue', description: 'v' }] },
      { question: 'Which features?', header: 'Features', options: [{ label: 'Auth', description: 'a' }, { label: 'Billing', description: 'b' }], multiple: true },
    ]);
    // A question is not a permission: no approval card for it.
    expect(rec.events.some((e) => e.type === 'permission.asked' && e.request.sessionId === session.id)).toBe(false);
    await engine.replyQuestion(session.id, request.id, [['Svelte, the one I already use'], ['Auth', 'Billing']]);
    await rec.waitIdle(session.id, 100_000);
    const tool = rec.messages(session.id)[1].parts.find((p) => p.type === 'tool') as { tool: string; status: string; output: string };
    expect(tool).toMatchObject({ tool: 'AskUserQuestion', status: 'completed' });
    expect(tool.output).toContain('Svelte, the one I already use');
    expect(tool.output).toContain('Auth, Billing');
    expect(rec.events.some((e) => e.type === 'question.resolved' && e.requestId === request.id)).toBe(true);

    // Skipping tells Claude to carry on without the answers.
    const other = await engine.createSession();
    const asked2 = rec.waitFor('question.asked', (e) => e.request.sessionId === other.id, 60_000);
    await engine.sendPrompt(other.id, { text: `ask again [[tool!:AskUserQuestion ${JSON.stringify(ask)}]]`, attachments: [], model });
    await engine.replyQuestion(other.id, (await asked2).request.id, null);
    await rec.waitIdle(other.id, 100_000);
    expect(JSON.stringify(rec.messages(other.id)[1].parts)).toContain('skipped the questions');
  });

  it('still shows questions when Claude Code permissions are bypassed', async () => {
    ctx.settings['claudeCode.permissionMode'] = 'bypassPermissions';
    try {
      const rec = record(engine);
      const session = await engine.createSession();
      const ask = { questions: [{ question: 'Which library?', header: 'Library', options: [{ label: 'React', description: 'r' }, { label: 'Vue', description: 'v' }] }] };
      const asked = rec.waitFor('question.asked', (e) => e.request.sessionId === session.id, 60_000);
      await engine.sendPrompt(session.id, { text: `ask me [[tool!:AskUserQuestion ${JSON.stringify(ask)}]]`, attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
      await engine.replyQuestion(session.id, (await asked).request.id, [['Vue']]);
      await rec.waitIdle(session.id, 100_000);
      expect(JSON.stringify(rec.messages(session.id)[1].parts)).toContain('Vue');
      expect(rec.events.some((e) => e.type === 'permission.asked')).toBe(false);
    } finally {
      ctx.settings['claudeCode.permissionMode'] = 'acceptEdits';
    }
  });

  it('lists MCP servers from .mcp.json and honours the toggle', async () => {
    expect((await engine.listMcp()).map((s) => [s.name, s.enabled, s.source])).toEqual([
      ['mockmcp', true, '.mcp.json'],
      ['other', true, '.mcp.json'],
    ]);
    await engine.setMcpEnabled('mockmcp', false);
    expect((await engine.listMcp()).find((s) => s.name === 'mockmcp')).toMatchObject({ enabled: false, status: 'disabled' });

    // With the server switched off, Claude Code no longer has the tool: the call fails instead of running.
    ctx.settings['claudeCode.permissionMode'] = 'bypassPermissions';
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'try [[tool!:mcp__mockmcp__add {"a":1,"b":1}]]', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session.id, 100_000);
    const off = rec.messages(session.id)[1].parts.find((p) => p.type === 'tool')!;
    expect(off).toMatchObject({ tool: 'mcp__mockmcp__add', status: 'error' });

    // The server that stayed enabled still works in the same configuration.
    const session2 = await engine.createSession();
    await engine.sendPrompt(session2.id, { text: 'try [[tool!:mcp__other__add {"a":1,"b":1}]]', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session2.id, 100_000);
    expect(rec.messages(session2.id)[1].parts.find((p) => p.type === 'tool')).toMatchObject({ tool: 'mcp__other__add', status: 'completed', output: '2' });
    ctx.settings['claudeCode.permissionMode'] = 'acceptEdits';
    await engine.setMcpEnabled('mockmcp', true);
  });

  it('uses the Claude account by default: an API key in the environment never reaches the API', async () => {
    ctx.settings['claudeCode.auth'] = 'subscription';
    try {
      // The test HOME has no Claude login, and ANTHROPIC_API_KEY is removed for the CLI.
      expect(await engine.account.status()).toMatchObject({ engine: 'claude-code', mode: 'subscription', signedIn: false });
      const before = mock.log.length;
      const rec = record(engine);
      const session = await engine.createSession();
      await engine.sendPrompt(session.id, { text: 'should not be billed', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
      await rec.waitIdle(session.id, 60_000);
      const assistant = rec.messages(session.id)[1];
      expect(`${assistant.error ?? ''} ${(assistant.parts.at(-1) as { text?: string } | undefined)?.text ?? ''}`).toMatch(/log ?in|auth/i);
      expect(mock.log.slice(before).filter((r) => (r as { headers?: Record<string, unknown> }).headers?.['x-api-key'] === 'sk-mock')).toEqual([]);
    } finally {
      ctx.settings['claudeCode.auth'] = 'apiKey';
    }
  });

  it('uses the API key from Secret Storage in API-key mode', async () => {
    await ctx.secrets.set(engine.account.secretKey, 'sk-stored');
    try {
      expect(await engine.account.status()).toMatchObject({ mode: 'apiKey', signedIn: true, billing: 'apiKey', label: 'API key' });
      const before = mock.log.length;
      const rec = record(engine);
      const session = await engine.createSession();
      await engine.sendPrompt(session.id, { text: 'stored key please', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
      await rec.waitIdle(session.id, 100_000);
      const keys = mock.log.slice(before).map((r) => (r as { headers?: Record<string, unknown> }).headers?.['x-api-key']).filter(Boolean);
      expect(keys.length).toBeGreaterThan(0);
      expect(new Set(keys)).toEqual(new Set(['sk-stored']));
    } finally {
      await ctx.secrets.delete(engine.account.secretKey);
    }
  });

  it('answers a side question from a fork of the conversation that Claude Code does not save', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'split the invoice tests', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session.id, 100_000);
    await (engine as unknown as { procs: { stopAll(now: boolean): Promise<void> } }).procs.stopAll(true);
    const projects = path.join(ctx.env!.HOME!, '.claude', 'projects');
    const saved = filesUnder(projects).map((f) => `${f}:${readFileSync(path.join(projects, f), 'utf8').length}`);
    const events = rec.events.length;
    const before = mock.log.length;

    const answer = await engine.askAside(session.id, { model: { providerId: 'claude-code', modelId: 'sonnet' }, text: asideRequest('what does sharding do?', 'the shard option') });
    expect(answer?.branched).toBe(true);
    expect(answer?.text).toContain('what does sharding do?');
    expect(answer?.usage?.cost).toBeGreaterThan(0);
    // The model read the conversation itself (the earlier message) with the question after it.
    const sent = mock.log.slice(before).filter((l) => l.path === '/messages');
    expect(sent.length).toBeGreaterThanOrEqual(1);
    const body = JSON.stringify(sent[sent.length - 1].body.messages);
    expect(body).toContain('split the invoice tests');
    expect(body).toContain('> the shard option');
    // Nothing is left behind: the conversation, the history and Claude Code's own files are as they were.
    expect(filesUnder(projects).map((f) => `${f}:${readFileSync(path.join(projects, f), 'utf8').length}`)).toEqual(saved);
    expect(rec.events.length).toBe(events);
    expect((await engine.getMessages(session.id)).map((m) => m.role)).toEqual(['user', 'assistant']);
    // A session with no Claude conversation yet: the chat sends a copy instead.
    const fresh = await engine.createSession();
    expect(await engine.askAside(fresh.id, { text: 'anything?' })).toBeUndefined();
  });

  it('asks the model for a session name in a run of its own that Claude Code does not save', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'research hydrogen cars', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session.id, 100_000);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
    // The process kept for the conversation is stopped first, so that nothing else writes while the folders are compared.
    await (engine as unknown as { procs: { stopAll(now: boolean): Promise<void> } }).procs.stopAll(true);
    const home = ctx.env!.HOME!;
    const projects = path.join(home, '.claude', 'projects');
    const saved = filesUnder(projects);
    expect(saved.length).toBeGreaterThan(0);
    const listed = (await engine.listSessions()).map((s) => `${s.id} ${s.title}`).sort();
    const events = rec.events.length;
    const before = mock.log.length;

    const suggestion = await engine.suggestTitle(session.id, { model: { providerId: 'claude-code', modelId: 'sonnet' }, text: titleRequest(['research hydrogen cars'], 'MOCK: research hydrogen cars') });
    expect(suggestion!.text).toBe('Mock session title');
    expect(suggestion!.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20 });
    expect(suggestion!.usage!.cost).toBeGreaterThan(0);
    expect(suggestion!.model).toMatchObject({ providerId: 'claude-code', modelId: expect.stringMatching(/^claude-sonnet-\d/) });

    // One model call with the session's model: no tools, a system prompt of one line, only our request.
    const sent = mock.log.slice(before).filter((l) => l.path === '/messages');
    expect(sent).toHaveLength(1);
    expect(String(sent[0].body.model)).toMatch(/^claude-sonnet-\d/);
    expect(sent[0].body.tools ?? []).toEqual([]);
    expect(JSON.stringify(sent[0].body.system)).toContain('You name conversations');
    expect(JSON.stringify(sent[0].body.system)).not.toContain('mockmcp');
    expect(JSON.stringify(sent[0].body.messages)).toContain('User: research hydrogen cars');
    expect(JSON.stringify(sent[0].body).length).toBeLessThan(8000);

    // Nothing is left behind: not in Claude Code's own files, not in the history, not in the conversation.
    expect(filesUnder(projects)).toEqual(saved);
    expect(rec.events.length).toBe(events);
    (engine as unknown as { cliListed: unknown }).cliListed = undefined;
    expect((await engine.listSessions()).map((s) => `${s.id} ${s.title}`).sort()).toEqual(listed);
    expect((await engine.getMessages(session.id)).map((m) => m.role)).toEqual(['user', 'assistant']);

    // Stopped half-way, the same holds, and no process stays.
    const titles = (mock as unknown as { titles: { delayMs: number } }).titles;
    titles.delayMs = 4000;
    try {
      const stop = new AbortController();
      const asked = engine.suggestTitle(session.id, { model: { providerId: 'claude-code', modelId: 'sonnet' }, text: titleRequest(['research hydrogen cars'], '') }, stop.signal);
      await new Promise((r) => setTimeout(r, 1500));
      stop.abort();
      expect(await asked).toBeUndefined();
    } finally {
      titles.delayMs = 0;
    }
    expect(filesUnder(projects)).toEqual(saved);
  });

  it('reports a failing API as an error on the message', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const env = ctx.env!;
    const saved = env.ANTHROPIC_BASE_URL;
    env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
    env.CLAUDE_CODE_MAX_RETRIES = '0';
    await engine.sendPrompt(session.id, { text: 'unreachable', attachments: [], model: { providerId: 'claude-code', modelId: 'sonnet' } });
    await rec.waitIdle(session.id, 110_000);
    env.ANTHROPIC_BASE_URL = saved;
    delete env.CLAUDE_CODE_MAX_RETRIES;
    const assistant = rec.messages(session.id)[1];
    expect(assistant.error ?? (assistant.parts.at(-1) as { text?: string } | undefined)?.text ?? '').toMatch(/error|connect|unable|fail/i);
  });
});

describe.skipIf(!claudeBin)('Claude Code engine: one process kept open per session', () => {
  const SLOW_MCP = path.resolve('test/fixtures/slow-mcp.mjs');
  /** How long each of the two MCP servers takes to start. */
  const SLOW_MS = 1500;
  const model = { providerId: 'claude-code', modelId: 'sonnet' };
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine;
  let project: string;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext();
    project = path.join(base.dir, 'project');
    const home = path.join(base.dir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    const slow = { command: process.execPath, args: [SLOW_MCP], env: { SLOW_MCP_MS: String(SLOW_MS) } };
    writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { mockmcp: slow, other: slow } }));
    ctx = Object.assign(base, {
      cwd: () => project,
      env: cleanEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' }),
    });
    ctx.settings['claudeCode.path'] = claudeBin;
    ctx.settings['claudeCode.auth'] = 'apiKey';
    engine = new ClaudeCodeEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
  });

  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Ends the CLI as a crash would. On Windows the pid is the `cmd` that started it, so the whole tree goes. */
  const crash = (pid: number) => {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    else process.kill(pid, 'SIGKILL');
  };
  // Returns as soon as the process is gone, so a generous limit costs nothing when it works.
  // Windows ends a tree through taskkill, which can take many seconds on a busy CI runner.
  const gone = async (pid: number, withinMs = process.platform === 'win32' ? 20_000 : 8000) => {
    for (const end = Date.now() + withinMs; Date.now() < end && alive(pid); ) await new Promise((r) => setTimeout(r, 50));
    return !alive(pid);
  };

  /** Send a message and wait for the reply; resolves to the milliseconds until its first text. */
  async function say(e: ClaudeCodeEngine, rec: ReturnType<typeof record>, sessionId: string, text: string, input: Partial<Parameters<Engine['sendPrompt']>[1]> = {}): Promise<number> {
    const sent = Date.now();
    let first: number | undefined;
    const sub = e.onEvent((ev) => {
      if (first !== undefined || !('sessionId' in ev) || ev.sessionId !== sessionId) return;
      if ((ev.type === 'part.updated' && ev.part.type === 'text' && ev.part.text) || ev.type === 'part.delta') first = Date.now() - sent;
    });
    try {
      await e.sendPrompt(sessionId, { text, attachments: [], model, ...input });
      await rec.waitIdle(sessionId, 100_000);
    } finally {
      sub.dispose();
    }
    // A reply that failed says why, with what the engine logged around it.
    const reply = rec.messages(sessionId).at(-1)!;
    if (reply.error || first === undefined) throw new Error(`"${text}" got ${reply.error ? `the error: ${reply.error}` : `no text: ${JSON.stringify(reply.parts).slice(0, 400)}`}\n${ctx.logs.filter((l) => !l.startsWith('debug')).slice(-12).join('\n')}`);
    return first;
  }
  /** What the model was sent with the latest request that holds `text`. */
  const sentWith = (text: string) => JSON.stringify(mock.log.filter((l) => l.path === '/messages' && JSON.stringify(l.body.messages).includes(text)).pop()?.body.messages ?? null);
  const bodyWith = (text: string) => mock.log.filter((l) => l.path === '/messages' && JSON.stringify(l.body.messages).includes(text)).pop()!.body;
  const replies = (rec: ReturnType<typeof record>, sessionId: string) => rec.messages(sessionId).filter((m) => m.role === 'assistant');

  it('Steer now: a message written while Claude works is read after the current tool call, in the same reply', async () => {
    ctx.settings.approvals = 'auto';
    onTestFinished(() => void delete ctx.settings.approvals);
    expect(engine.capabilities.steer).toBe(true);
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'run it [[tool:Bash {"command":"sleep 2; echo slept-before-steer","description":"wait a moment"}]]', attachments: [], model });
    await rec.waitFor('part.updated', (e) => e.sessionId === session.id && e.part.type === 'tool', 60_000);
    expect(await engine.steer(session.id, { id: 'steer-1', text: 'STEER_CLAUDE_MARKER', attachments: [], model })).toBe(true);
    await rec.waitIdle(session.id, 100_000);
    const messages = rec.messages(session.id);
    // Read where it was read: after the tool's result, with the reply going on in a message of its own.
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(messages[1].parts.some((p) => p.type === 'tool')).toBe(true);
    expect(messages[2]).toMatchObject({ steered: true, checkpoint: true });
    expect(messages[2].parts).toMatchObject([{ type: 'text', text: 'STEER_CLAUDE_MARKER' }]);
    expect(messages[3].error).toBeUndefined();
    // One request carried both the tool's result and the new message.
    const sent = sentWith('STEER_CLAUDE_MARKER');
    expect(sent).toContain('slept-before-steer');
    // One reply: idle was said once.
    expect(rec.events.filter((e) => e.type === 'session.status' && e.sessionId === session.id && e.activity === 'idle')).toHaveLength(1);
    expect(rec.events.some((e) => e.type === 'steer.returned')).toBe(false);
    // Nothing to steer once the reply is over.
    expect(await engine.steer(session.id, { id: 'steer-2', text: 'too late', attachments: [], model })).toBe(false);
  });

  it('answers later messages from the same process, without waiting for the MCP servers again', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const first = await say(engine, rec, session.id, 'kept one');
    const pid = engine.keptProcesses().get(session.id)!;
    expect(pid).toBeGreaterThan(0);
    expect(engine.turnNote(session.id)).toMatch(/^new process; CLI ready after \d+ ms$/);
    const later: number[] = [];
    for (const text of ['kept two', 'kept three', 'kept four']) {
      later.push(await say(engine, rec, session.id, text));
      expect(engine.keptProcesses().get(session.id)).toBe(pid);
      expect(engine.turnNote(session.id)).toMatch(/^process reused; CLI ready after \d+ ms$/);
    }
    console.log(`[timing] kept process, MCP servers that take ${SLOW_MS} ms to start: first text after ${first} ms, then ${later.join(', ')} ms`);
    // The first message waits for the servers; the others do not.
    expect(first).toBeGreaterThanOrEqual(SLOW_MS);
    for (const ms of later) expect(ms).toBeLessThan(first / 3);
    const all = replies(rec, session.id);
    expect(all.map((m) => m.error)).toEqual([undefined, undefined, undefined, undefined]);
    expect((all[3].parts.at(-1) as { text: string }).text).toMatch(/kept four$/);
    // It is one conversation: the last request carries the first message.
    expect(sentWith('kept four')).toContain('kept one');
    // Each prompt has its restore point, and the MCP servers' state was learned from the process.
    expect(rec.messages(session.id).filter((m) => m.role === 'user').map((m) => m.checkpoint)).toEqual([true, true, true, true]);
    expect((await engine.listMcp()).map((s) => [s.name, s.status])).toEqual([['mockmcp', 'connected'], ['other', 'connected']]);
    // The process counts its cost up from reply to reply; each reply is charged its own part.
    for (const m of all) expect(m.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20 });
    const costs = all.map((m) => m.usage!.cost);
    expect(costs[0]).toBeGreaterThan(0);
    for (const c of costs) expect(c).toBeCloseTo(costs[0], 6);
    // And a new process that resumes the conversation goes on from the same total.
    const again = await engine.createSession();
    await say(engine, rec, again.id, 'other session');
    expect(engine.keptProcesses().get(session.id)).toBe(pid);
    await say(engine, rec, session.id, 'kept five', { model: { providerId: 'claude-code', modelId: 'haiku' } });
    await say(engine, rec, session.id, 'kept six', { model: { providerId: 'claude-code', modelId: 'haiku' } });
    const haiku = replies(rec, session.id).slice(4).map((m) => m.usage!.cost);
    expect(haiku[0]).toBeGreaterThan(0);
    expect(haiku[1]).toBeCloseTo(haiku[0], 6);
    expect(haiku[0]).toBeLessThan(costs[0]);
  });

  it('starts a new process when the model, the effort or the permission mode changes, and the conversation goes on', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await say(engine, rec, session.id, 'restart one');
    const pids = [engine.keptProcesses().get(session.id)!];
    const next = async (text: string, input: Partial<Parameters<Engine['sendPrompt']>[1]> = {}) => {
      await say(engine, rec, session.id, text, input);
      pids.push(engine.keptProcesses().get(session.id)!);
      return pids.at(-1) !== pids.at(-2);
    };
    expect(await next('restart same')).toBe(false);
    expect(await next('restart model', { model: { providerId: 'claude-code', modelId: 'opus' } })).toBe(true);
    expect(bodyWith('restart model').model).toMatch(/^claude-opus-/);
    expect(replies(rec, session.id).at(-1)!.model!.modelId).toMatch(/^claude-opus-/);
    expect(await next('restart back')).toBe(true);
    expect(await next('restart effort', { effort: 'low' })).toBe(true);
    expect((bodyWith('restart effort').output_config as { effort?: string }).effort).toBe('low');
    expect(await next('restart effort kept', { effort: 'low' })).toBe(false);
    ctx.settings['claudeCode.permissionMode'] = 'bypassPermissions';
    try {
      expect(await next('restart mode [[tool!:mcp__mockmcp__add {"a":2,"b":3}]]', { effort: 'low' })).toBe(true);
      // Bypassed: the tool ran without a question.
      expect(rec.events.some((e) => e.type === 'permission.asked')).toBe(false);
      expect(replies(rec, session.id).at(-1)!.parts.find((p) => p.type === 'tool')).toMatchObject({ status: 'completed', output: '5' });
    } finally {
      ctx.settings['claudeCode.permissionMode'] = 'acceptEdits';
    }
    // Switching an MCP server off is a restart too, and the server is gone for the new process.
    await engine.setMcpEnabled('other', false);
    try {
      expect(await next('restart mcp', { effort: 'low' })).toBe(true);
    } finally {
      await engine.setMcpEnabled('other', true);
    }
    expect(replies(rec, session.id).map((m) => m.error).filter(Boolean)).toEqual([]);
    // Every earlier process is gone, and the conversation is whole.
    for (const pid of new Set(pids.slice(0, -1).filter((p) => p !== pids.at(-1)))) expect(await gone(pid), `process ${pid}`).toBe(true);
    const sent = sentWith('restart mcp');
    for (const text of ['restart one', 'restart same', 'restart model', 'restart back', 'restart effort kept']) expect(sent).toContain(text);
    expect(ctx.logs.some((l) => /starting a new process for this session because the model, effort, permission mode, MCP servers, account or folder changed/.test(l))).toBe(true);
  });

  it('stops a reply without ending the process, and the next message knows the whole conversation', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await say(engine, rec, session.id, 'stop one');
    const pid = engine.keptProcesses().get(session.id)!;
    const streaming = rec.waitFor('part.delta', (e) => e.sessionId === session.id, 60_000);
    await engine.sendPrompt(session.id, { text: `stop two [[slow]] ${'word '.repeat(80)}`, attachments: [], model });
    await streaming;
    const stopped = Date.now();
    await engine.abort(session.id);
    await rec.waitIdle(session.id, 20_000);
    // Stop is immediate on screen; the CLI winds the reply down behind it.
    expect(Date.now() - stopped).toBeLessThan(3000);
    const cut = replies(rec, session.id)[1];
    expect(cut.error).toBeUndefined();
    expect(cut.parts.at(-1)).toMatchObject({ type: 'notice', text: 'Stopped' });
    expect((cut.parts[0] as { text: string }).text.length).toBeLessThan(200);

    const ms = await say(engine, rec, session.id, 'stop three');
    expect(engine.keptProcesses().get(session.id)).toBe(pid);
    expect(ms).toBeLessThan(SLOW_MS);
    const after = replies(rec, session.id)[2];
    expect(after.error).toBeUndefined();
    expect((after.parts.at(-1) as { text: string }).text).toMatch(/stop three$/);
    const sent = sentWith('stop three');
    expect(sent).toContain('stop one');
    expect(sent).toContain('stop two');
    // The stopped reply is not charged to the next one.
    expect(after.usage!.cost).toBeCloseTo(replies(rec, session.id)[0].usage!.cost, 6);
    expect((await engine.getMessages(session.id)).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);

    // Stopping while an approval is open: the request is withdrawn and the tool does not run.
    const asked = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id, 60_000);
    await engine.sendPrompt(session.id, { text: 'stop four [[tool!:mcp__mockmcp__echo {"text":"never"}]]', attachments: [], model });
    await asked;
    await engine.abort(session.id);
    await rec.waitIdle(session.id, 20_000);
    expect(rec.events.some((e) => e.type === 'permission.resolved' && e.sessionId === session.id)).toBe(true);
    await say(engine, rec, session.id, 'stop five');
    expect(engine.keptProcesses().get(session.id)).toBe(pid);
    // The model is shown the call that was refused and the new message after it.
    expect(sentWith('stop five')).toContain('stop four');
    // What the CLI wrote while the stopped replies wound down is not taken for turns made in a terminal.
    expect(ctx.logs.some((l) => /continued outside the chat/.test(l))).toBe(false);
    expect((await engine.getMessages(session.id)).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
    expect(JSON.stringify(await engine.getMessages(session.id))).not.toContain('echo:never');
  });

  it('asks before a tool runs on the first and on a later reply of one process, and follows Ask and Auto', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const tool = (i: number) => replies(rec, session.id)[i].parts.find((p) => p.type === 'tool') as ToolPart;
    const ask = async (text: string, reply: 'once' | 'reject') => {
      const asked = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id, 60_000);
      await engine.sendPrompt(session.id, { text, attachments: [], model });
      const { request } = await asked;
      await engine.replyPermission(session.id, request.id, reply);
      await rec.waitIdle(session.id, 100_000);
      return request;
    };
    expect(await ask('approve first [[tool!:mcp__mockmcp__add {"a":1,"b":2}]]', 'once')).toMatchObject({ kind: 'mcp', title: 'Allow add (mockmcp MCP server)?' });
    const pid = engine.keptProcesses().get(session.id)!;
    expect(tool(0)).toMatchObject({ status: 'completed', output: '3' });
    await ask('approve later [[tool!:mcp__mockmcp__add {"a":4,"b":5}]]', 'once');
    expect(tool(1)).toMatchObject({ status: 'completed', output: '9' });
    await ask('deny later [[tool!:mcp__mockmcp__add {"a":6,"b":7}]]', 'reject');
    expect(tool(2)).toMatchObject({ status: 'error' });
    // Auto mode from the next message on, in the same process: no question.
    ctx.settings.approvals = 'auto';
    try {
      const before = rec.events.filter((e) => e.type === 'permission.asked').length;
      await say(engine, rec, session.id, 'auto later [[tool!:mcp__mockmcp__add {"a":8,"b":9}]]');
      expect(rec.events.filter((e) => e.type === 'permission.asked').length).toBe(before);
      expect(tool(3)).toMatchObject({ status: 'completed', output: '17' });
    } finally {
      delete ctx.settings.approvals;
    }
    // And back to asking. Claude's own questions come through the same bridge on a later reply.
    await ask('ask again [[tool!:mcp__mockmcp__add {"a":1,"b":1}]]', 'once');
    const questions = { questions: [{ question: 'Which one?', header: 'Pick', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] };
    const asked = rec.waitFor('question.asked', (e) => e.request.sessionId === session.id, 60_000);
    await engine.sendPrompt(session.id, { text: `question later [[tool!:AskUserQuestion ${JSON.stringify(questions)}]]`, attachments: [], model });
    await engine.replyQuestion(session.id, (await asked).request.id, [['B']]);
    await rec.waitIdle(session.id, 100_000);
    expect(tool(5)).toMatchObject({ tool: 'AskUserQuestion', status: 'completed' });
    expect(tool(5).output).toContain('B');
    expect(engine.keptProcesses().get(session.id)).toBe(pid);
  });

  it('starts the process while the message is written: a new chat and a reopened one both answer at once', async () => {
    const rec = record(engine);
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const SPARE = '(next new conversation)';
    const calls = () => mock.log.filter((l) => l.path === '/messages').length;

    // A new chat: there is no conversation yet, so the process waits as a spare.
    const before = calls();
    await engine.prepare(undefined, { model });
    await engine.prepare(undefined, { model }); // a second keystroke-worth of asking starts nothing more
    const spare = engine.keptProcesses().get(SPARE)!;
    expect(spare).toBeGreaterThan(0);
    expect([...engine.keptProcesses().values()].filter((pid) => pid === spare).length).toBe(1);
    await wait(SLOW_MS + 1500); // the user is still typing; the MCP servers come up meanwhile
    // Nothing was sent to the model for it.
    expect(calls()).toBe(before);
    const session = await engine.createSession();
    const first = await say(engine, rec, session.id, 'ahead one');
    console.log(`[timing] process started ahead, MCP servers that take ${SLOW_MS} ms to start: first text of the first message after ${first} ms`);
    expect(first).toBeLessThan(SLOW_MS / 2);
    expect(engine.keptProcesses().get(session.id)).toBe(spare);
    expect(engine.keptProcesses().has(SPARE)).toBe(false);
    expect(engine.turnNote(session.id)).toMatch(/^process started while you wrote; CLI ready after \d+ ms$/);
    // It is that conversation's process from then on, restore points and approvals included.
    await say(engine, rec, session.id, 'ahead two');
    expect(engine.keptProcesses().get(session.id)).toBe(spare);
    expect(engine.turnNote(session.id)).toMatch(/^process reused/);
    expect(sentWith('ahead two')).toContain('ahead one');
    expect(rec.messages(session.id).filter((m) => m.role === 'user').map((m) => m.checkpoint)).toEqual([true, true]);

    // A conversation whose process has gone (VS Code was restarted, or it was idle): writing starts it again, resuming.
    await engine.restart();
    expect(await gone(spare)).toBe(true);
    await engine.prepare(session.id, { model });
    const again = engine.keptProcesses().get(session.id)!;
    expect(again).not.toBe(spare);
    await wait(SLOW_MS + 1500);
    const resumed = await say(engine, rec, session.id, 'ahead three');
    expect(resumed).toBeLessThan(SLOW_MS / 2);
    expect(engine.keptProcesses().get(session.id)).toBe(again);
    expect(sentWith('ahead three')).toContain('ahead one');
    // Asking while it is already there, or while a reply runs, changes nothing.
    await engine.prepare(session.id, { model });
    expect(engine.keptProcesses().get(session.id)).toBe(again);

    // Sent before the process is up: the message waits for that one process instead of starting a second.
    const quick = await engine.createSession();
    void engine.prepare(undefined, { model });
    await say(engine, rec, quick.id, 'ahead quick');
    expect(engine.keptProcesses().has(SPARE)).toBe(false);
    expect(replies(rec, quick.id)[0].error).toBeUndefined();

    // A spare started for another model is not used for this message, and does not linger.
    await engine.prepare(undefined, { model: { providerId: 'claude-code', modelId: 'haiku' } });
    const wrong = engine.keptProcesses().get(SPARE)!;
    const other = await engine.createSession();
    await say(engine, rec, other.id, 'ahead other model');
    expect(engine.keptProcesses().get(other.id)).not.toBe(wrong);
    expect(await gone(wrong)).toBe(true);
    expect(bodyWith('ahead other model').model).toMatch(/sonnet/);

    // With the setting off nothing is started ahead.
    ctx.settings['claudeCode.keepProcess'] = false;
    try {
      await engine.prepare(undefined, { model });
      expect(engine.keptProcesses().has(SPARE)).toBe(false);
    } finally {
      delete ctx.settings['claudeCode.keepProcess'];
    }
  });

  it('forks and rewinds after replies in a kept process, and follows sub-agents in it', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const file = path.join(realpathSync.native(project), 'kept-one.txt');
    const fileTwo = path.join(realpathSync.native(project), 'kept-two.txt');
    const write = (label: string, target: string) => `${label} [[tool!:Write ${JSON.stringify({ file_path: target, content: `${label}\n` })}]]`;
    // On Windows the CLI asks before these writes (as in the rewind test above); say yes, and stop saying it when the test ends.
    const approve = engine.onEvent((e) => {
      if (e.type === 'permission.asked') void engine.replyPermission(e.request.sessionId, e.request.id, 'once');
    });
    onTestFinished(() => approve.dispose());
    await say(engine, rec, session.id, write('keep rewind one', file));
    const pid = engine.keptProcesses().get(session.id)!;
    await say(engine, rec, session.id, write('keep rewind two', fileTwo));
    expect(engine.keptProcesses().get(session.id)).toBe(pid);
    expect(readFileSync(file, 'utf8')).toBe('keep rewind one\n');
    expect(readFileSync(fileTwo, 'utf8')).toBe('keep rewind two\n');
    const [first, , second] = await engine.getMessages(session.id);
    expect([first.checkpoint, second.checkpoint]).toEqual([true, true]);

    // The rewind runs in its own process: the kept one has left before it starts.
    await engine.rewindFiles(session.id, second.id);
    expect(await gone(pid, 100)).toBe(true);
    expect(engine.keptProcesses().has(session.id)).toBe(false);
    expect(existsSync(fileTwo)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('keep rewind one\n');

    // The conversation goes on in a new process after the rewind.
    await say(engine, rec, session.id, 'keep after rewind');
    expect(replies(rec, session.id).at(-1)!.error).toBeUndefined();
    expect(sentWith('keep after rewind')).toContain('keep rewind two');
    const original = engine.keptProcesses().get(session.id)!;

    // A fork from the second message, made while the original has a process: it gets its own.
    const fork = await engine.forkSession(session.id, second.id);
    await say(engine, rec, fork.id, 'keep in the fork');
    await say(engine, rec, fork.id, 'keep in the fork again');
    expect(replies(rec, fork.id).map((m) => m.error)).toEqual([undefined, undefined]);
    const sent = sentWith('keep in the fork again');
    expect(sent).toContain('keep rewind one');
    expect(sent).toContain('keep in the fork');
    expect(sent).not.toContain('keep rewind two');
    expect(engine.keptProcesses().get(fork.id)).toBeGreaterThan(0);
    expect(engine.keptProcesses().get(fork.id)).not.toBe(original);
    // The original is untouched by the fork and goes on by itself.
    await say(engine, rec, session.id, 'keep original goes on');
    expect(sentWith('keep original goes on')).toContain('keep after rewind');
    expect(sentWith('keep original goes on')).not.toContain('keep in the fork');
    expect((await engine.getMessages(session.id)).length).toBe(8);
    // The fork can rewind to a point it inherited.
    await engine.rewindFiles(fork.id, (await engine.getMessages(fork.id))[0].id);
    expect(existsSync(file)).toBe(false);

    // Sub-agents on a later reply of a kept process: the reply ends when both have reported.
    const agent = (label: string) => `[[tool!:Agent {"description":"${label}","prompt":"just say ${label}","subagent_type":"Explore"}]]`;
    await say(engine, rec, session.id, `two agents ${agent('alpha')} ${agent('beta')}`);
    const turn = agentTurn(rec.messages(session.id), false);
    expect(turn.agents.map((a) => [a.label, a.state])).toEqual([['alpha', 'completed'], ['beta', 'completed']]);
    expect(turn.agents[0].result).toContain('just say alpha');
    await say(engine, rec, session.id, 'keep after agents');
    expect((replies(rec, session.id).at(-1)!.parts.at(-1) as { text: string }).text).toMatch(/keep after agents$/);
  });

  it('starts again after the process died, was idle too long, or made room for newer sessions', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await say(engine, rec, session.id, 'died one');
    const pid = engine.keptProcesses().get(session.id)!;
    // Killed in the middle of a reply: that reply fails as it always did.
    const streaming = rec.waitFor('part.delta', (e) => e.sessionId === session.id, 60_000);
    await engine.sendPrompt(session.id, { text: `died two [[slow]] ${'word '.repeat(80)}`, attachments: [], model });
    await streaming;
    crash(pid);
    await rec.waitIdle(session.id, 20_000);
    expect(replies(rec, session.id)[1].error).toMatch(/^Claude Code exited \(code .+\) before finishing\./);
    await say(engine, rec, session.id, 'died three');
    expect(replies(rec, session.id)[2].error).toBeUndefined();
    expect(sentWith('died three')).toContain('died one');
    const second = engine.keptProcesses().get(session.id)!;
    expect(second).not.toBe(pid);
    // Killed between replies: the next message notices and starts a new one.
    crash(second);
    expect(await gone(second)).toBe(true);
    await say(engine, rec, session.id, 'died four');
    expect(replies(rec, session.id)[3].error).toBeUndefined();
    expect(sentWith('died four')).toContain('died three');

    // Idle too long (10 minutes; shortened here): the process is stopped, the next message starts one.
    engine.setKeptLimits({ idleMs: 300 });
    try {
      await say(engine, rec, session.id, 'idle one');
      const idle = engine.keptProcesses().get(session.id)!;
      expect(await gone(idle)).toBe(true);
      expect(engine.keptProcesses().has(session.id)).toBe(false);
      await say(engine, rec, session.id, 'idle two');
      expect(replies(rec, session.id).at(-1)!.error).toBeUndefined();
      expect(sentWith('idle two')).toContain('idle one');
    } finally {
      engine.setKeptLimits({ idleMs: 10 * 60_000 });
    }

    // At most three are kept: a fourth session takes the place of the one used longest ago.
    const sessions = [session];
    for (let i = 0; i < 3; i++) sessions.push(await engine.createSession());
    const before = [...engine.keptProcesses().values()];
    for (const [i, s] of sessions.entries()) await say(engine, rec, s.id, `room ${i}`);
    const kept = engine.keptProcesses();
    expect(kept.size).toBe(3);
    expect(kept.has(sessions[0].id)).toBe(false);
    expect(sessions.slice(1).every((s) => kept.has(s.id))).toBe(true);
    for (const old of before) if (![...kept.values()].includes(old)) expect(await gone(old), `process ${old}`).toBe(true);
    // Deleting a session ends its process.
    const doomed = kept.get(sessions[3].id)!;
    await engine.deleteSession(sessions[3].id);
    expect(await gone(doomed)).toBe(true);
  });

  it('starts a process per message when keeping it is switched off', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await say(engine, rec, session.id, 'switch kept');
    const pid = engine.keptProcesses().get(session.id)!;
    ctx.settings['claudeCode.keepProcess'] = false;
    try {
      const times: number[] = [];
      for (const text of ['each one', 'each two', 'each three', 'each four']) times.push(await say(engine, rec, session.id, text));
      console.log(`[timing] a process per message, MCP servers that take ${SLOW_MS} ms to start: first text after ${times.join(', ')} ms`);
      // The process that was kept is gone, none is kept, and every message waits for the MCP servers again.
      expect(await gone(pid)).toBe(true);
      expect(engine.keptProcesses().has(session.id)).toBe(false);
      for (const ms of times) expect(ms).toBeGreaterThanOrEqual(SLOW_MS);
      expect(engine.turnNote(session.id)).toMatch(/^new process; CLI ready after \d+ ms$/);
      expect(replies(rec, session.id).map((m) => m.error).filter(Boolean)).toEqual([]);
      expect(sentWith('each four')).toContain('switch kept');
      const costs = replies(rec, session.id).map((m) => m.usage!.cost);
      for (const c of costs) expect(c).toBeCloseTo(costs[0], 6);
    } finally {
      delete ctx.settings['claudeCode.keepProcess'];
    }
    // Switched on again: the next message starts one and it stays.
    await say(engine, rec, session.id, 'kept again');
    expect(engine.keptProcesses().get(session.id)).toBeGreaterThan(0);
    expect(sentWith('kept again')).toContain('each four');
  });

  it('logs how soon each reply started, and /doctor shows the last reply and the average', async () => {
    ctx.settings.defaultEngine = 'claude-code';
    const mine = new ClaudeCodeEngine(ctx);
    const host = new FakeHost(ctx);
    const controller = new ChatController(new Map<EngineId, Engine>([['claude-code', mine]]), new UsageLedger(new MemoryStore()), host);
    try {
      await controller.handleMessage({ type: 'ready' });
      await controller.activate();
      await host.until((v) => !v.loading && !!v.model, 60_000, 'a model');
      const lines = () => ctx.logs.filter((l) => /^info Claude Code: (first text|no text|no output)/.test(l));
      const before = lines().length;
      for (const text of ['timed one', 'timed two', 'timed three']) {
        await controller.handleMessage({ type: 'send', text });
        await host.until((v) => v.activity === 'idle' && v.messages.at(-1)?.role === 'assistant' && !!v.messages.at(-1)!.completedAt && JSON.stringify(v.messages.at(-1)!.parts).includes(text), 100_000, `the reply to "${text}"`);
      }
      const timed = lines().slice(before);
      expect(timed).toHaveLength(3);
      const shape = (how: string) => new RegExp(`^info Claude Code: first text after (\\d+) ms \\(${how}; CLI ready after (\\d+) ms; engine answered after \\d+ ms\\)$`);
      expect(timed[0]).toMatch(shape('new process'));
      expect(timed[1]).toMatch(shape('process reused'));
      expect(timed[2]).toMatch(shape('process reused'));
      const ms = timed.map((l) => Number(/first text after (\d+) ms/.exec(l)![1]));
      const ready = timed.map((l) => Number(/CLI ready after (\d+) ms/.exec(l)![1]));
      // The first reply waited for the CLI and its MCP servers, and the line says so.
      expect(ready[0]).toBeGreaterThanOrEqual(SLOW_MS);
      expect(ms[0]).toBeGreaterThanOrEqual(ready[0]);
      expect(ms[1]).toBeLessThan(ms[0] / 3);
      // Nothing of the conversation is in these lines.
      expect(timed.join('\n')).not.toContain('timed');

      const count = host.view!.messages.length;
      await controller.handleMessage({ type: 'send', text: '/doctor' });
      const v = await host.until((x) => x.messages.length > count, 5000, 'doctor output');
      const doctor = v.messages.at(-1)!.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
      expect(doctor).toMatch(/- Reply start, Claude Code: first text after \d+ ms \(process reused; CLI ready after \d+ ms; engine answered after \d+ ms\)\. Average of the last 3: first text after \d+ ms/);
      const average = Number(/Average of the last 3: first text after (\d+) ms/.exec(doctor)![1]);
      expect(average).toBe(Math.round((ms[0] + ms[1] + ms[2]) / 3));
    } finally {
      controller.dispose();
      await mine.dispose();
    }
  });

  it('leaves no process behind when the engine is disposed, also in the middle of a reply', async () => {
    const other = new ClaudeCodeEngine(ctx);
    await other.start();
    const rec = record(other);
    const idle = await other.createSession();
    const busy = await other.createSession();
    await say(other, rec, idle.id, 'dispose idle');
    await say(other, rec, busy.id, 'dispose busy');
    const pids = [...other.keptProcesses().values()];
    expect(pids).toHaveLength(2);
    const streaming = rec.waitFor('part.delta', (e) => e.sessionId === busy.id, 60_000);
    await other.sendPrompt(busy.id, { text: `dispose now [[slow]] ${'word '.repeat(80)}`, attachments: [], model });
    await streaming;
    await other.dispose();
    for (const pid of pids) expect(await gone(pid, 3000), `process ${pid}`).toBe(true);
    expect(other.keptProcesses().size).toBe(0);
  });
});

describe.skipIf(!codexBin)('Codex engine (real `codex` CLI + mock Responses API)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: CodexEngine;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext();
    const project = path.join(base.dir, 'project');
    const codexHome = path.join(base.dir, 'codex-home');
    mkdirSync(project, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      path.join(codexHome, 'config.toml'),
      [
        'model = "mock-small"',
        'model_provider = "mock"',
        '',
        '[model_providers.mock]',
        'name = "Mock"',
        `base_url = "http://127.0.0.1:${port}/v1"`,
        'env_key = "MOCK_KEY"',
        'wire_api = "responses"',
        '',
        '[mcp_servers.mockmcp]',
        `command = ${JSON.stringify(process.execPath)}`,
        `args = [${JSON.stringify(MOCK_MCP)}]`,
        '',
      ].join('\n'),
    );
    ctx = Object.assign(base, { cwd: () => project, env: cleanEnv({ CODEX_HOME: codexHome, MOCK_KEY: 'sk-mock' }) });
    ctx.settings['codex.path'] = codexBin;
    ctx.settings['codex.sandbox'] = 'read-only';
    engine = new CodexEngine(ctx);
    const status = await engine.start();
    expect(status.state).toBe('ready');
    expect(status.version).toMatch(/^\d+\./);
  });

  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('returns the reply and token usage', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'hello codex', attachments: [], model: { providerId: 'codex', modelId: 'default' } });
    await rec.waitIdle(session.id, 100_000);
    const assistant = rec.messages(session.id)[1];
    expect(assistant.error).toBeUndefined();
    expect(assistant.parts.find((p) => p.type === 'text')).toMatchObject({ text: 'MOCK[mock-small]: hello codex' });
    expect(assistant.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20, reasoning: 0 });
  });

  it('shows a sub-agent Codex starts, with what it was asked to do', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'delegate [[tool:multi_agent_v1.spawn_agent {"message":"just say hi"}]]', attachments: [], model: { providerId: 'codex', modelId: 'mock-small' } });
    await rec.waitIdle(session.id, 100_000);
    const assistant = rec.messages(session.id)[1];
    expect(assistant.error).toBeUndefined();
    const part = assistant.parts.find((p): p is ToolPart => p.type === 'tool' && p.tool === 'spawn_agent')!;
    expect(part).toMatchObject({ status: 'completed', title: 'just say hi', sub: { prompt: 'just say hi' } });
    expect(part.sub!.sessionId).toMatch(/^[0-9a-f-]{20,}$/);
    // The model never waited for it, so the agent counts as running during the reply and as stopped after it.
    expect(agentTurn(rec.messages(session.id), true).agents).toMatchObject([{ label: 'just say hi', state: 'running' }]);
    expect(agentTurn(rec.messages(session.id), false).agents).toMatchObject([{ label: 'just say hi', state: 'stopped' }]);
  });

  it('passes several attachments to Codex with the prompt', async () => {
    const { attachments, paths } = multiAttachments(path.join(ctx.cwd()!, 'multi'));
    const rec = record(engine);
    const session = await engine.createSession();
    const before = mock.log.length;
    await engine.sendPrompt(session.id, { text: 'compare these three', attachments, model: { providerId: 'codex', modelId: 'default' } });
    await rec.waitIdle(session.id, 100_000);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
    const sent = JSON.stringify(mock.log.slice(before).map((l) => l.body));
    expect(sent).toContain('compare these three');
    for (const p of paths) expect(sent).toContain(JSON.stringify(p).slice(1, -1));
    expect(sent).toContain('GAMMA_MARKER');
  });

  it('sends the chosen reasoning effort to the model, and lists the levels of each model', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const efforts = () => mock.log.filter((l) => l.path.includes('responses') && JSON.stringify(l.body.input ?? '').includes('effort check')).map((l) => (l.body.reasoning as { effort?: string } | undefined)?.effort);
    await engine.sendPrompt(session.id, { text: 'effort check one', attachments: [], model: { providerId: 'codex', modelId: 'default' }, effort: 'high' });
    await rec.waitIdle(session.id, 100_000);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
    expect(efforts().at(-1)).toBe('high');
    await engine.sendPrompt(session.id, { text: 'effort check two', attachments: [], model: { providerId: 'codex', modelId: 'default' }, effort: 'low' });
    await rec.waitIdle(session.id, 100_000);
    expect(efforts().at(-1)).toBe('low');
    // Codex lists the levels per model; whatever it lists is what the picker offers.
    for (const m of (await engine.listProviders())[0].models.filter((x) => x.efforts)) {
      expect(m.efforts!.length).toBeGreaterThan(0);
      if (m.defaultEffort) expect(m.efforts!.map((e) => e.id)).toContain(m.defaultEffort);
    }
  });

  it('resumes the same Codex thread on the next turn', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const model = { providerId: 'codex', modelId: 'default' };
    await engine.sendPrompt(session.id, { text: 'codex turn one', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    await engine.sendPrompt(session.id, { text: 'codex turn two', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    const messages = rec.messages(session.id);
    expect(messages[3].error).toBeUndefined();
    expect(messages[3].parts.find((p) => p.type === 'text')).toMatchObject({ text: 'MOCK[mock-small]: codex turn two' });
    const last = mock.log.filter((l) => l.path === '/responses').pop()!;
    expect(JSON.stringify(last.body.input)).toContain('codex turn one');
    // Codex reports a resumed thread's running total. Each reply still gets only its own turn:
    // the mock bills every call the same, so the second reply must not show twice the first.
    await engine.sendPrompt(session.id, { text: 'codex turn three', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    const replies = rec.messages(session.id).filter((m) => m.role === 'assistant');
    for (const m of replies) expect(m.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20, reasoning: 0 });
    // A session saved by an earlier version, with the running total in every reply, is put right when opened.
    const saved = (await engine.getMessages(session.id)).filter((m) => m.role === 'assistant');
    saved[1].usage = { ...saved[1].usage!, input: 200, output: 60, cacheRead: 40 };
    saved[2].usage = { ...saved[2].usage!, input: 300, output: 90, cacheRead: 60 };
    const internals = engine as unknown as { store: { get(id: string): Promise<{ meta: Record<string, unknown> }> } };
    const meta = (await internals.store.get(session.id)).meta;
    delete meta.usagePerTurn;
    delete meta.codexUsageTotal;
    for (const m of (await engine.getMessages(session.id)).filter((x) => x.role === 'assistant')) expect(m.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20 });
    expect(meta.codexUsageTotal).toEqual({ input: 360, cached: 60, cacheWrite: 0, output: 90, reasoning: 0 });
    // The turn after that continues from the repaired total.
    await engine.sendPrompt(session.id, { text: 'codex turn four', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    expect(rec.messages(session.id).at(-1)!.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20 });
  });

  it('lists MCP servers from the Codex config and passes the toggle to the CLI', async () => {
    expect(await engine.listMcp()).toMatchObject([{ name: 'mockmcp', enabled: true, status: 'connected', transport: 'stdio' }]);
    await engine.setMcpEnabled('mockmcp', false);
    expect(await engine.listMcp()).toMatchObject([{ name: 'mockmcp', enabled: false, status: 'disabled' }]);
    await engine.setMcpEnabled('mockmcp', true);
    expect(await engine.listMcp()).toMatchObject([{ name: 'mockmcp', enabled: true }]);
  });

  it('asks the model for a session name in an ephemeral run that Codex does not save', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'research hydrogen cars', attachments: [], model: { providerId: 'codex', modelId: 'default' } });
    await rec.waitIdle(session.id, 100_000);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
    const sessions = path.join(ctx.env!.CODEX_HOME!, 'sessions');
    const saved = filesUnder(sessions);
    expect(saved.length).toBeGreaterThan(0);
    const listed = (await engine.listSessions()).map((s) => `${s.id} ${s.title}`).sort();
    const events = rec.events.length;
    const before = mock.log.length;

    const suggestion = await engine.suggestTitle(session.id, { model: { providerId: 'codex', modelId: 'mock-large' }, text: titleRequest(['research hydrogen cars'], 'MOCK: research hydrogen cars') });
    expect(suggestion!.text).toBe('Mock session title');
    expect(suggestion!.usage).toMatchObject({ input: 100, output: 30, cacheRead: 20 });

    // One model call, with the model that was asked for and no MCP tools.
    const sent = mock.log.slice(before).filter((l) => l.path === '/responses');
    expect(sent).toHaveLength(1);
    expect(sent[0].body.model).toBe('mock-large');
    expect(JSON.stringify(sent[0].body.tools ?? [])).not.toContain('mockmcp');
    expect(JSON.stringify(sent[0].body.input)).toContain('User: research hydrogen cars');

    // Nothing is left behind: no session file of Codex's, nothing in the history or the conversation.
    expect(filesUnder(sessions)).toEqual(saved);
    expect(rec.events.length).toBe(events);
    (engine as unknown as { cliListed: unknown }).cliListed = undefined;
    expect((await engine.listSessions()).map((s) => `${s.id} ${s.title}`).sort()).toEqual(listed);
    expect((await engine.getMessages(session.id)).map((m) => m.role)).toEqual(['user', 'assistant']);
    // The conversation goes on in its own thread, which the title request was no part of.
    await engine.sendPrompt(session.id, { text: 'and trucks?', attachments: [], model: { providerId: 'codex', modelId: 'default' } });
    await rec.waitIdle(session.id, 100_000);
    expect(JSON.stringify(mock.log.filter((l) => l.path === '/responses').pop()!.body.input)).not.toContain('You name conversations');
  });

  it('reports a failed turn', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'x', attachments: [], model: { providerId: 'codex', modelId: 'definitely-not-a-model' } });
    await rec.waitIdle(session.id, 100_000);
    // The mock accepts any model name, so this still succeeds; the point is that -m is passed through.
    const last = mock.log.filter((l) => l.path === '/responses').pop()!;
    expect(last.body.model).toBe('definitely-not-a-model');
  });

  it('lists the account\'s models, and the configured default first', async () => {
    const [provider] = await engine.listProviders();
    expect(provider.models[0]).toMatchObject({ modelId: 'default', name: 'Default (mock-small)' });
    expect(provider.models.filter((m) => m.modelId !== 'default').every((m) => m.name && m.modelId)).toBe(true);
  });

  it('reports the ChatGPT sign-in state, and the stored key in API-key mode', async () => {
    // CODEX_HOME holds no login: subscription mode is "not signed in".
    expect(await engine.account.status()).toMatchObject({ engine: 'codex', mode: 'subscription', signedIn: false });
    expect(engine.account.loginCommand()).toMatch(/codex(\.cmd|\.exe)?"? login$/i);
    expect(engine.account.loginCommand({ deviceCode: true })).toMatch(/ login --device-auth$/);
    ctx.settings['codex.auth'] = 'apiKey';
    try {
      expect(await engine.account.status()).toMatchObject({ mode: 'apiKey', signedIn: false });
      await ctx.secrets.set(engine.account.secretKey, 'sk-stored');
      expect(await engine.account.status()).toMatchObject({ mode: 'apiKey', signedIn: true, billing: 'apiKey' });
    } finally {
      delete ctx.settings['codex.auth'];
      await ctx.secrets.delete(engine.account.secretKey);
    }
  });
});

/** The chat as the webview drives it, with a Claude Code CLI that is not signed in. */
describe.skipIf(!claudeBin)('Signing in to Claude Code from the chat', () => {
  let ctx: TestContext;
  let host: FakeHost;
  let controller: ChatController;
  let engine: ClaudeCodeEngine;

  beforeAll(async () => {
    ctx = makeContext({ settings: { defaultEngine: 'claude-code' } });
    const home = path.join(ctx.dir, 'home');
    mkdirSync(home, { recursive: true });
    // An API key in the environment must not count as being signed in.
    ctx.env = cleanEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_API_KEY: 'sk-env', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' });
    ctx.settings['claudeCode.path'] = claudeBin;
    ctx.cwd = () => ctx.dir;
    host = new FakeHost(ctx);
    engine = new ClaudeCodeEngine(ctx);
    controller = new ChatController(new Map<EngineId, Engine>([['claude-code', engine]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
  });

  afterAll(async () => {
    controller?.dispose();
    await engine?.dispose();
    ctx?.cleanup();
  });

  it('shows the Claude account sign-in first and does not send while signed out', async () => {
    const v = await host.until((s) => !s.loading && !!s.auth, 30_000, 'auth status');
    expect(v.auth).toMatchObject({ engine: 'claude-code', mode: 'subscription', signedIn: false });
    await controller.handleMessage({ type: 'send', text: 'hello' });
    expect(host.view!.notice?.text).toMatch(/Sign in with your Claude account/);
    expect(host.view!.messages).toEqual([]);
  });

  it('signs in with the Claude account in a terminal and waits for it', async () => {
    await controller.handleMessage({ type: 'signIn' });
    expect(host.terminals.at(-1)?.command).toMatch(/ auth login --claudeai$/);
    expect(host.view!.auth?.pending).toBe(true);
    expect(ctx.settings['claudeCode.auth'] ?? 'subscription').toBe('subscription');
  });

  it('switches to an API key on request, and back to the account', async () => {
    host.inputs.push('sk-ant-from-user');
    await controller.handleMessage({ type: 'useApiKey' });
    expect(ctx.settings['claudeCode.auth']).toBe('apiKey');
    expect(await ctx.secrets.get(engine.account.secretKey)).toBe('sk-ant-from-user');
    expect(host.view!.auth).toMatchObject({ mode: 'apiKey', signedIn: true, billing: 'apiKey' });
    expect(host.view!.auth?.pending).toBeUndefined();

    host.pickByLabel(/Use my Claude account again/);
    await controller.handleMessage({ type: 'send', text: '/login' });
    expect(ctx.settings['claudeCode.auth']).toBe('subscription');
    // Still not signed in, so it goes straight to the sign-in.
    expect(host.terminals.at(-1)?.command).toMatch(/ auth login --claudeai$/);
  });
});

describe('CLI engines without the CLIs', () => {
  it('explain how to install them', async () => {
    const ctx = makeContext({ settings: { 'claudeCode.path': '/nonexistent/claude', 'codex.path': '/nonexistent/codex' } });
    const claude = new ClaudeCodeEngine(ctx);
    const codex = new CodexEngine(ctx);
    expect((await claude.start()).detail).toMatch(/npm i -g @anthropic-ai\/claude-code/);
    expect((await codex.start()).detail).toMatch(/npm i -g @openai\/codex/);
    expect(await codex.listMcp()).toEqual([]);
    await claude.dispose();
    await codex.dispose();
    ctx.cleanup();
  });
});
