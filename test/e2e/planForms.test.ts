import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { CodexEngine } from '../../src/engines/cli/codex';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { McpManager } from '../../src/mcp/manager';
import type { McpServerConfig } from '../../src/mcp/manager';
import type { EngineId, ToolPart } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, findBin, makeContext, record, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
import { makeOpencodeProject } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

/**
 * Plans as documents and forms for MCP servers that ask for input (MCP elicitation), with the
 * real engines against the mock model and the mock MCP server, whose `book` tool asks for the
 * details of a booking when the client can answer, and says so when it cannot.
 */
const MOCK_MCP = path.resolve('test/fixtures/mock-mcp.mjs');
const claudeBin = await findBin('claude', 'CLAUDE_BIN');
const opencodeBin = await findBin('opencode', 'OPENCODE_BIN');
const opencode2Bin = await findBin('opencode2', 'OPENCODE2_BIN');
const codexBin = await findBin('codex', 'CODEX_BIN');

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: Record<string, unknown> }[] };
const toolOf = (parts: { type: string }[], name: RegExp) => parts.find((p): p is ToolPart => p.type === 'tool' && name.test((p as ToolPart).tool));

/** Environment for the CLIs under test, without Claude Code variables inherited from a parent agent session. */
function cleanEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_)/.test(k)) delete env[k];
  return { ...env, ...extra };
}


/** Where plan mode told the model to write its plan. Read out of JSON text, a Windows path's backslashes come doubled: give back the path itself. */
function planFileIn(log: { body: unknown }[]): string | undefined {
  const found = JSON.stringify(log.map((l) => l.body)).match(/create your plan at (\S+?\.md)/)?.[1];
  return found ? (JSON.parse(`"${found}"`) as string) : undefined;
}

describe('MCP forms on Direct BYOK (the extension runs MCP itself)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let mcp: McpManager;
  let engine: DirectEngine;
  const model = { providerId: 'mockoai', modelId: 'mock-small' };

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    ctx = makeContext({
      settings: {
        providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }],
        'mcp.servers': { mockmcp: { command: process.execPath, args: [MOCK_MCP] } } as Record<string, McpServerConfig>,
        approvals: 'auto',
      },
    });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ctx.settings['mcp.servers'] as Record<string, McpServerConfig>, writeEnabled: async () => undefined });
    engine = new DirectEngine(ctx, mcp);
    await engine.start();
  });

  afterAll(async () => {
    await engine?.dispose();
    await mcp?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('shows the server’s form and sends back what the user typed', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('question.asked', (e) => !!e.request.form);
    await engine.sendPrompt(session.id, { text: 'book it [[tool:mockmcp__book {}]]', attachments: [], model });
    const { request } = await asked;
    expect(request.questions).toEqual([]);
    expect(request.form).toMatchObject({ server: 'mockmcp', message: 'Who is the table for?' });
    expect(request.form!.callId).toBeTruthy();
    expect(request.form!.fields.map((f) => [f.name, f.kind, f.required])).toEqual([
      ['name', 'text', true],
      ['email', 'text', true],
      ['guests', 'integer', true],
      ['when', 'text', false],
      ['seating', 'enum', false],
      ['highChair', 'boolean', false],
    ]);
    // The form waits as long as it takes: the call's own two-minute limit does not run meanwhile.
    expect(rec.messages(session.id)[1].parts.find((p) => p.type === 'tool')).toMatchObject({ status: 'running' });
    await engine.replyForm(session.id, request.id, { action: 'accept', content: { name: 'Ann', email: 'ann@example.com', guests: 3 } });
    await rec.waitIdle(session.id);
    expect(rec.events.some((e) => e.type === 'question.resolved' && e.requestId === request.id)).toBe(true);
    const tool = toolOf(rec.messages(session.id)[1].parts, /book/)!;
    expect(tool).toMatchObject({ status: 'completed', output: 'booking accept {"name":"Ann","email":"ann@example.com","guests":3}' });
  });

  it('Decline lets the call go on without the details', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('question.asked', (e) => !!e.request.form);
    await engine.sendPrompt(session.id, { text: 'book again [[tool:mockmcp__book {}]]', attachments: [], model });
    const { request } = await asked;
    await engine.replyForm(session.id, request.id, { action: 'decline' });
    await rec.waitIdle(session.id);
    expect(toolOf(rec.messages(session.id)[1].parts, /book/)).toMatchObject({ status: 'completed', output: 'booking decline' });
  });

  it('Stop while the form is open cancels it, and the turn ends', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('question.asked', (e) => !!e.request.form);
    await engine.sendPrompt(session.id, { text: 'book and stop [[tool:mockmcp__book {}]]', attachments: [], model });
    const { request } = await asked;
    const resolved = rec.waitFor('question.resolved', (e) => e.requestId === request.id);
    await engine.abort(session.id);
    await resolved;
    await rec.waitIdle(session.id);
    // The server is still there for the next call.
    const again = rec.waitFor('question.asked', (e) => !!e.request.form && e.request.sessionId === session.id && e.request.id !== request.id);
    await engine.sendPrompt(session.id, { text: 'once more [[tool:mockmcp__book {}]]', attachments: [], model });
    const next = await again;
    await engine.replyForm(session.id, next.request.id, { action: 'cancel' });
    await rec.waitIdle(session.id);
    expect(toolOf(rec.messages(session.id).at(-1)!.parts, /book/)).toMatchObject({ output: 'booking cancel' });
  });
});

describe.skipIf(!claudeBin)('Claude Code: MCP forms and plans (real `claude` CLI + mock Anthropic API)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine;
  let project: string;
  let home: string;
  const model = { providerId: 'claude-code', modelId: 'sonnet' };

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext();
    project = path.join(base.dir, 'project');
    home = path.join(base.dir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { mockmcp: { command: process.execPath, args: [MOCK_MCP] } } }));
    ctx = Object.assign(base, {
      cwd: () => project,
      env: cleanEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' }),
    });
    ctx.settings['claudeCode.path'] = claudeBin;
    ctx.settings['claudeCode.auth'] = 'apiKey';
    ctx.settings['claudeCode.permissionMode'] = 'bypassPermissions';
    engine = new ClaudeCodeEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
  });

  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('passes an MCP server’s request for input through to the chat as a form', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('question.asked', (e) => !!e.request.form, 100_000);
    await engine.sendPrompt(session.id, { text: 'book [[tool!:mcp__mockmcp__book {}]]', attachments: [], model });
    const { request } = await asked;
    expect(request.form).toMatchObject({ server: 'mockmcp', message: 'Who is the table for?' });
    expect(request.form!.fields).toHaveLength(6);
    await engine.replyForm(session.id, request.id, { action: 'accept', content: { name: 'Bo', email: 'bo@example.com', guests: 2 } });
    await rec.waitIdle(session.id, 100_000);
    const tool = toolOf(rec.messages(session.id)[1].parts, /book/)!;
    expect(tool.status).toBe('completed');
    expect(tool.output).toContain('booking accept {"name":"Bo","email":"bo@example.com","guests":2}');
  });

  // On Windows CI a permission request in this flow never resolved (17 Dec 2026, Claude Code 2.1.35x); the controller
  // test of the plan below passes there. Skipped on Windows until that is understood: see docs/MAINTAINING.md.
  it.skipIf(process.platform === 'win32')('shows a plan from plan mode, sends comments back, and approves the edited version', async () => {
    ctx.settings['claudeCode.permissionMode'] = 'plan';
    try {
      const rec = record(engine);
      const session = await engine.createSession();
      // Plan mode tells the model where to write the plan; the mock writes it there with Write.
      // Plan mode's own housekeeping (making the plans folder, writing the plan file) may ask first on some
      // platforms (Windows): allow those, up to the plan itself. What is tested is the plan, not that policy.
      const allowPlanWrite = engine.onEvent((e) => {
        if (e.type === 'permission.asked' && e.request.sessionId === session.id) void engine.replyPermission?.(session.id, e.request.id, 'once');
      });
      const before = mock.log.length;
      await engine.sendPrompt(session.id, { text: 'plan the refund change', attachments: [], model });
      await rec.waitIdle(session.id, 100_000);
      const planFile = planFileIn(mock.log.slice(before));
      expect(planFile, 'plan mode names the plan file').toBeTruthy();
      const write = { file_path: planFile, content: '# Plan\n\n1. Add toCents()\n2. Migrate the table\n' };
      try {
        await engine.sendPrompt(session.id, { text: `write it [[tool!:Write ${JSON.stringify(write)}]]`, attachments: [], model });
        await rec.waitIdle(session.id, 100_000);
      } finally {
        allowPlanWrite.dispose();
      }
      const askedBefore = rec.events.filter((e) => e.type === 'permission.asked').length;

      // ExitPlanMode: the plan comes to the chat for a decision, not as an approval card.
      const asked = rec.waitFor('question.asked', (e) => !!e.request.plan, 100_000);
      await engine.sendPrompt(session.id, { text: 'done [[tool!:ExitPlanMode {}]]', attachments: [], model });
      const first = (await asked).request;
      expect(first.plan!.text).toBe('# Plan\n\n1. Add toCents()\n2. Migrate the table\n');
      expect(rec.events.filter((e) => e.type === 'permission.asked').length).toBe(askedBefore);
      await engine.replyPlan(session.id, first.id, { action: 'revise', message: 'Line 4:\n> 2. Migrate the table\nNo migration in this change.' });
      await rec.waitIdle(session.id, 100_000);
      const revised = toolOf(rec.messages(session.id).at(-1)!.parts, /ExitPlanMode/)!;
      expect(revised.status).toBe('error');
      expect(JSON.stringify(rec.messages(session.id).at(-1)!.parts)).toContain('No migration in this change.');

      // The new version: approved with the user's own edit, which Claude Code reads as such.
      const again = rec.waitFor('question.asked', (e) => !!e.request.plan && e.request.id !== first.id, 100_000);
      await engine.sendPrompt(session.id, { text: 'revised [[tool!:ExitPlanMode {}]]', attachments: [], model });
      const second = (await again).request;
      await engine.replyPlan(session.id, second.id, { action: 'approve', plan: '# Plan\n\n1. Add toCents()\n2. Convert at read time\n' });
      await rec.waitIdle(session.id, 100_000);
      const reply = JSON.stringify(rec.messages(session.id).at(-1)!.parts);
      expect(reply).toContain('Approved Plan (edited by user)');
      expect(reply).toContain('Convert at read time');

      // Approved: the session left plan mode, so a file edit now goes ahead (acceptEdits).
      const target = path.join(project, 'built.txt');
      await engine.sendPrompt(session.id, { text: `build [[tool!:Write ${JSON.stringify({ file_path: target, content: 'built\n' })}]]`, attachments: [], model });
      await rec.waitIdle(session.id, 100_000);
      expect(existsSync(target) && readFileSync(target, 'utf8')).toBe('built\n');
      expect(rec.events.filter((e) => e.type === 'permission.asked').length).toBe(askedBefore);
    } finally {
      ctx.settings['claudeCode.permissionMode'] = 'bypassPermissions';
    }
  });

  it('the controller opens the plan as a document, collects comments and sends them back', async () => {
    ctx.settings['claudeCode.permissionMode'] = 'plan';
    const host = new FakeHost(ctx);
    const engines = new Map<EngineId, Engine>([['claude-code', engine]]);
    host.state.update('engine', 'claude-code');
    const controller = new ChatController(engines, new UsageLedger(new MemoryStore()), host);
    try {
      await controller.handleMessage({ type: 'ready' });
      await controller.activate();
      await controller.handleMessage({ type: 'setModel', model });
      const before = mock.log.length;
      await controller.handleMessage({ type: 'send', text: 'plan the rounding fix' });
      await host.until((v) => v.activity === 'idle' && v.messages.length === 2, 100_000, 'first reply');
      const planFile = planFileIn(mock.log.slice(before));
      await controller.handleMessage({ type: 'send', text: `write [[tool!:Write ${JSON.stringify({ file_path: planFile, content: '# Plan: cents\n\n1. Add toCents()\n2. Change vatFor()\n3. Migrate the table\n' })}]]` });
      await host.until((v) => v.activity === 'idle' && v.messages.length === 4, 100_000, 'plan written');

      await controller.handleMessage({ type: 'send', text: 'ready [[tool!:ExitPlanMode {}]]' });
      let v = await host.until((s) => s.plan?.status === 'waiting', 100_000, 'plan document');
      expect(v.plan).toMatchObject({ engine: 'claude-code', text: '# Plan: cents\n\n1. Add toCents()\n2. Change vatFor()\n3. Migrate the table\n', revision: 1, comments: [] });
      expect(v.plan!.source).toMatch(/^Claude Code/);
      expect(host.plansOpened).toHaveLength(1);
      expect(host.plansOpened[0]).toMatch(/^plan\.md · /);
      // The request is one the plan document answers; the question list carries it for the attention banner.
      expect(v.questions.some((q) => q.plan)).toBe(true);
      expect(v.attention.some((a) => a.event === 'question')).toBe(true);

      await controller.handleMessage({ type: 'planComment', line: 5, text: 'No migration in this change.' });
      await controller.handleMessage({ type: 'planComment', line: 3, endLine: 4, text: 'Keep the old names.' });
      v = host.view!;
      expect(v.plan!.comments.map((c) => [c.line, c.endLine, c.quote])).toEqual([
        [5, undefined, '3. Migrate the table'],
        [3, 4, '1. Add toCents()\n2. Change vatFor()'],
      ]);
      await controller.handleMessage({ type: 'planCommentRemove', id: v.plan!.comments[1].id });
      await controller.handleMessage({ type: 'planSendComments' });
      expect(host.view!.plan!.status).toBe('revising');
      expect(host.view!.questions.some((q) => q.plan)).toBe(false);
      await host.until((s) => s.activity === 'idle', 100_000, 'comments sent');
      const sent = JSON.stringify(host.view!.messages.at(-1)!.parts);
      expect(sent).toContain('Line 5:');
      expect(sent).toContain('No migration in this change.');
      expect(sent).not.toContain('Keep the old names.');

      // The agent's new version replaces the document, comments cleared, version 2; the tab is not opened again.
      await controller.handleMessage({ type: 'send', text: 'revised [[tool!:ExitPlanMode {}]]' });
      v = await host.until((s) => s.plan?.status === 'waiting' && s.plan.revision === 2, 100_000, 'revised plan');
      expect(v.plan!.comments).toEqual([]);
      expect(host.plansOpened).toHaveLength(1);
      await controller.handleMessage({ type: 'planEdit', text: '# Plan: cents\n\n1. Add toCents()\n' });
      await controller.handleMessage({ type: 'planApprove' });
      expect(host.view!.plan!.status).toBe('approved');
      await host.until((s) => s.activity === 'idle', 100_000, 'approved');
      expect(JSON.stringify(host.view!.messages.at(-1)!.parts)).toContain('Approved Plan (edited by user)');
      await controller.handleMessage({ type: 'planDismiss' });
      expect(host.view!.plan).toBeUndefined();
    } finally {
      controller.dispose();
      ctx.settings['claudeCode.permissionMode'] = 'bypassPermissions';
    }
  });

  it('a plan the user stops before deciding goes away', async () => {
    ctx.settings['claudeCode.permissionMode'] = 'plan';
    try {
      const rec = record(engine);
      const session = await engine.createSession();
      const before = mock.log.length;
      await engine.sendPrompt(session.id, { text: 'plan something', attachments: [], model });
      await rec.waitIdle(session.id, 100_000);
      const planFile = planFileIn(mock.log.slice(before));
      await engine.sendPrompt(session.id, { text: `w [[tool!:Write ${JSON.stringify({ file_path: planFile, content: '1. a\n2. b\n' })}]]`, attachments: [], model });
      await rec.waitIdle(session.id, 100_000);
      const asked = rec.waitFor('question.asked', (e) => !!e.request.plan, 100_000);
      await engine.sendPrompt(session.id, { text: 'go [[tool!:ExitPlanMode {}]]', attachments: [], model });
      const { request } = await asked;
      const resolved = rec.waitFor('question.resolved', (e) => e.requestId === request.id);
      await engine.abort(session.id);
      await resolved;
    } finally {
      ctx.settings['claudeCode.permissionMode'] = 'bypassPermissions';
    }
  });
});

describe.skipIf(!opencodeBin)('opencode plan agent: its plan as a document, approved by switching to build', () => {
  let mock: Mock;
  let project: ReturnType<typeof makeOpencodeProject>;
  let ctx: TestContext;
  let engine: OpencodeEngine;
  let host: FakeHost;
  let controller: ChatController;

  beforeAll(async () => {
    mock = createMockLlm();
    project = makeOpencodeProject(await mock.listen());
    ctx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': opencodeBin } });
    engine = new OpencodeEngine(ctx);
    host = new FakeHost(ctx);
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

  it('a plain answer of the plan agent stays in the chat; one that lists steps becomes the plan', async () => {
    await controller.handleMessage({ type: 'setAgent', agent: 'plan' });
    await controller.handleMessage({ type: 'send', text: 'what does hello.txt say?' });
    await host.until((v) => v.activity === 'idle' && v.messages.length === 2, 100_000, 'plain answer');
    expect(host.view!.plan).toBeUndefined();

    await controller.handleMessage({ type: 'send', text: 'Plan:\n1. Read hello.txt\n2. Change the word' });
    const v = await host.until((s) => s.plan?.status === 'waiting', 100_000, 'plan');
    expect(v.plan).toMatchObject({ engine: 'opencode', revision: 1, requestId: undefined });
    expect(v.plan!.text).toContain('1. Read hello.txt');
    expect(host.plansOpened).toHaveLength(1);

    // Comments go as a message of the user's to the plan agent; its next answer is version 2.
    const line = v.plan!.text.split('\n').findIndex((l) => l.includes('2. Change the word')) + 1;
    await controller.handleMessage({ type: 'planComment', line, text: 'Keep the word.' });
    await controller.handleMessage({ type: 'planSendComments' });
    const revised = await host.until((s) => s.plan?.status === 'waiting' && s.plan.revision === 2, 100_000, 'revised plan');
    const asked = revised.messages.filter((m) => m.role === 'user').at(-1)!;
    expect(JSON.stringify(asked.parts)).toContain('Keep the word.');
    expect(revised.messages.at(-1)!.agent).toBe('plan');

    // Approve: the build agent takes over and is told to go ahead.
    await controller.handleMessage({ type: 'planApprove' });
    const built = await host.until((s) => s.activity === 'idle' && s.messages.at(-1)?.role === 'assistant' && s.messages.at(-1)!.agent === 'build', 100_000, 'build');
    expect(built.agent).toBe('build');
    expect(JSON.stringify(built.messages.filter((m) => m.role === 'user').at(-1)!.parts)).toContain('The plan is approved. Build it now.');
    expect(built.plan!.status).toBe('approved');
  });
});

/** What each client said it can do when it started the mock MCP server (see MOCK_MCP_LOG in mock-mcp.mjs). */
function clientCapabilities(file: string): { client?: string; capabilities: Record<string, unknown> }[] {
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
}

/**
 * opencode runs MCP itself. OpenCode 1 (1.19) does not declare that it can answer a server's
 * request for input: the server is told so, and nothing reaches the chat. OpenCode 2 declares
 * it and turns such a request into one of its own forms (`form.created`), which the chat
 * already shows as a question card. When one of these fails, opencode has changed how it
 * handles elicitation and the chat should follow.
 */
for (const [label, bin] of [
  ['OpenCode 1', opencodeBin],
  ['OpenCode 2', opencode2Bin],
] as const) {
  describe.skipIf(!bin)(`${label}: MCP forms are not passed on`, () => {
    let mock: Mock;
    let project: ReturnType<typeof makeOpencodeProject>;
    let engine: OpencodeEngine;
    let capsFile: string;

    beforeAll(async () => {
      mock = createMockLlm();
      project = makeOpencodeProject(await mock.listen());
      capsFile = path.join(project.dir, '..', 'mcp-clients.jsonl');
      engine = new OpencodeEngine(makeContext({ cwd: project.dir, env: { ...project.env, MOCK_MCP_LOG: capsFile }, settings: { 'opencode.path': bin, approvals: 'auto' } }));
      expect((await engine.start()).state).toBe('ready');
    });

    afterAll(async () => {
      await engine?.dispose();
      await mock?.close();
      await sleep(300);
      project?.cleanup();
    });

    it(label === 'OpenCode 1' ? 'OpenCode 1 does not tell MCP servers it can ask the user' : 'OpenCode 2 tells MCP servers it can ask the user (through its own forms)', async () => {
      // The servers start with the first session.
      const session = await engine.createSession();
      expect(session.id).toBeTruthy();
      for (let i = 0; i < 100 && clientCapabilities(capsFile).length === 0; i++) await engine.listMcp().then(() => sleep(100));
      const clients = clientCapabilities(capsFile);
      expect(clients.length).toBeGreaterThan(0);
      for (const c of clients) {
        if (label === 'OpenCode 1') expect(c.capabilities.elicitation).toBeUndefined();
        else expect(c.capabilities.elicitation).toBeDefined();
      }
    });

    it.skipIf(label === 'OpenCode 2')('the server hears that opencode cannot ask the user, and nothing reaches the chat', async () => {
      // OpenCode 2 does not offer MCP tools to the model by name (they go through its own tools), so the mock cannot call one there.
      const rec = record(engine);
      const session = await engine.createSession();
      await engine.sendPrompt(session.id, { text: 'book [[tool:mockmcp_book {}]]', attachments: [], model: { providerId: 'mock', modelId: 'mock-small' } });
      await rec.waitIdle(session.id, 100_000);
      expect(rec.events.some((e) => e.type === 'question.asked' && !!e.request.form)).toBe(false);
      expect(JSON.stringify(rec.messages(session.id))).toContain('booking: the client cannot ask the user');
    });
  });
}

describe.skipIf(!codexBin)('Codex: MCP forms are not passed on', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: CodexEngine;
  let capsFile: string;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext();
    const project = path.join(base.dir, 'project');
    const codexHome = path.join(base.dir, 'codex-home');
    capsFile = path.join(base.dir, 'mcp-clients.jsonl');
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
        `env = { MOCK_MCP_LOG = ${JSON.stringify(capsFile)} }`,
        '',
      ].join('\n'),
    );
    ctx = Object.assign(base, { cwd: () => project, env: cleanEnv({ CODEX_HOME: codexHome, MOCK_KEY: 'sk-mock' }) });
    ctx.settings['codex.path'] = codexBin;
    ctx.settings['codex.sandbox'] = 'read-only';
    engine = new CodexEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
  });

  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('Codex says it can take requests for input, but in `codex exec` answers them itself: nothing reaches the chat', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'book [[tool:mcp__mockmcp.book {}]]', attachments: [], model: { providerId: 'codex', modelId: 'default' } });
    await rec.waitIdle(session.id, 100_000);
    const clients = clientCapabilities(capsFile);
    expect(clients.length).toBeGreaterThan(0);
    expect(clients[0].capabilities.elicitation).toBeDefined();
    expect(rec.events.some((e) => e.type === 'question.asked' && !!e.request.form)).toBe(false);
    // `codex exec` cannot ask anyone: it cancels the call (as of 0.178, before the server could ask).
    const tool = toolOf(rec.messages(session.id)[1].parts, /book/)!;
    expect(`${tool.error ?? ''}${tool.output ?? ''}`).toMatch(/cancel|decline/i);
  });
});
