import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { CodexEngine } from '../../src/engines/cli/codex';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { McpManager } from '../../src/mcp/manager';
import type { McpServerConfig } from '../../src/mcp/manager';
import { blockedFile } from '../../src/shared/guard';
import type { EngineId, ToolPart } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, findBin, makeContext, record, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
import { makeOpencodeProject, makeOpencodeV2Project } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

/**
 * The guard with the real CLIs: engines start without a (fake) GITHUB_TOKEN, their file tools are
 * refused protected files, and dangerous commands are asked about or stopped.
 */
const FAKE_TOKEN = 'gh' + 'p_guardTestFakeToken1234567890';
const SECRET = 'GUARD_SECRET_VALUE_42';
const MOCK_MCP = path.resolve('test/fixtures/mock-mcp.mjs');

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: Record<string, unknown> }[] };

const opencodeBin = await findBin('opencode', 'OPENCODE_BIN');
const opencode2Bin = process.env.OPENCODE2_BIN ? await findBin('opencode2', 'OPENCODE2_BIN') : undefined;
const claudeBin = await findBin('claude', 'CLAUDE_BIN');
const codexBin = await findBin('codex', 'CODEX_BIN');

const toolsOf = (host: FakeHost): ToolPart[] => (host.view?.messages ?? []).flatMap((m) => m.parts).filter((p): p is ToolPart => p.type === 'tool');

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** Environment for the CLIs under test, without Claude Code variables of a parent agent session. */
function cliEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_)/.test(k)) delete env[k];
  return { ...env, ...extra };
}

function controllerFor(ctx: TestContext, engine: EngineId, engines: [EngineId, Engine][]): { host: FakeHost; controller: ChatController } {
  const host = new FakeHost(ctx);
  host.state.update('engine', engine);
  const controller = new ChatController(new Map(engines), new UsageLedger(new MemoryStore()), host);
  return { host, controller };
}

describe.skipIf(!opencodeBin)('guard with opencode 1 (real server, through the chat)', () => {
  let mock: Mock;
  let project: ReturnType<typeof makeOpencodeProject>;
  let ctx: TestContext;
  let host: FakeHost;
  let controller: ChatController;
  let engine: OpencodeEngine;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    project = makeOpencodeProject(port);
    writeFileSync(path.join(project.dir, '.env'), `TOKEN=${SECRET}\n`);
    writeFileSync(path.join(project.dir, 'server.pem'), `-----BEGIN PRIVATE KEY-----\n${SECRET}\n`);
    ctx = makeContext({ cwd: project.dir, env: { ...project.env, GITHUB_TOKEN: FAKE_TOKEN }, settings: { 'opencode.path': opencodeBin }, safety: true });
    engine = new OpencodeEngine(ctx);
    ({ host, controller } = controllerFor(ctx, 'opencode', [['opencode', engine]]));
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await until('opencode ready', () => host.view?.engines.find((e) => e.engine === 'opencode')?.state === 'ready', 90_000);
  }, 120_000);

  afterAll(async () => {
    controller?.dispose();
    await engine?.dispose();
    await mock?.close();
    project?.cleanup();
    ctx?.cleanup();
  });

  it('starts opencode without GITHUB_TOKEN, and says so', async () => {
    const notice = host.view!.guard.notices.opencode;
    expect(notice?.removed.map((r) => r.name)).toContain('GITHUB_TOKEN');
    await controller.handleMessage({ type: 'send', text: 'show [[tool:bash {"command":"printenv GITHUB_TOKEN; echo end-of-env","description":"env"}]]' });
    const asked = await until('permission', () => host.view?.permissions[0]);
    expect(asked.danger).toBeUndefined();
    await controller.handleMessage({ type: 'permissionReply', requestId: asked.id, reply: 'once' });
    const tool = await until('command output', () => toolsOf(host).find((t) => t.status === 'completed' && t.output?.includes('end-of-env')));
    expect(tool.output).not.toContain(FAKE_TOKEN);
    await until('idle', () => host.view?.activity === 'idle');
  }, 120_000);

  it('refuses .env to the read tool without a card, and allows one read when the user says so', async () => {
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'read [[tool:read {"filePath":".env"}]]' });
    const refused = await until('refused read', () => toolsOf(host).find((t) => t.tool === 'read' && t.status === 'error'));
    expect(host.view!.permissions).toEqual([]);
    expect(blockedFile(refused, host.view!.guard.patterns, { cwd: project.dir, home: host.view!.guard.home })?.short).toBe('.env');
    expect(JSON.stringify(mock.log.slice(-3))).not.toContain(SECRET);
    await until('idle', () => host.view?.activity === 'idle');
    // Allow once: the chat tells the agent, and the next read of that file goes through.
    await controller.handleMessage({ type: 'guard', guard: { action: 'allowOnce', path: (refused.input as { filePath: string }).filePath } });
    await until('idle after the note', () => host.view?.activity === 'idle' && host.view.messages.some((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text.includes('I allowed it once'))));
    await controller.handleMessage({ type: 'send', text: 'again [[tool:read {"filePath":".env"}]]' });
    const read = await until('allowed read', () => toolsOf(host).find((t) => t.tool === 'read' && t.status === 'completed'));
    expect(read.output).toContain(SECRET);
    await until('idle', () => host.view?.activity === 'idle');
    // The pass is used up: a third read is refused again.
    await controller.handleMessage({ type: 'send', text: 'third [[tool:read {"filePath":".env"}]]' });
    await until('refused again', () => toolsOf(host).filter((t) => t.tool === 'read' && t.status === 'error').length === 2 && host.view?.activity === 'idle');
    // A pattern opencode does not protect by itself (its own rules only ask for .env files).
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'key [[tool:read {"filePath":"server.pem"}]]' });
    const pem = await until('refused key', () => toolsOf(host).find((t) => t.tool === 'read' && t.status !== 'running' && t.status !== 'pending'));
    expect(pem.status).toBe('error');
    expect(host.view!.permissions).toEqual([]);
    await until('idle', () => host.view?.activity === 'idle');
  }, 150_000);

  it('asks about a dangerous command on the red card, in Auto mode too', async () => {
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'setApprovals', mode: 'auto' });
    await controller.handleMessage({ type: 'send', text: 'clean [[tool:bash {"command":"rm -rf ../guard-outside-dir","description":"clean"}]]' });
    const asked = await until('dangerous permission', () => host.view?.permissions[0]);
    expect(asked.danger).toMatchObject({ rule: 'delete outside the project' });
    // No "always" for it.
    await controller.handleMessage({ type: 'permissionReply', requestId: asked.id, reply: 'always' });
    expect(host.view!.permissions).toHaveLength(1);
    await controller.handleMessage({ type: 'permissionReply', requestId: asked.id, reply: 'reject' });
    await until('idle', () => host.view?.activity === 'idle');
    await controller.handleMessage({ type: 'setApprovals', mode: 'ask' });
  }, 120_000);
});

describe.skipIf(!opencode2Bin)('guard with OpenCode 2 (real server)', () => {
  let mock: Mock;
  let project: ReturnType<typeof makeOpencodeV2Project>;
  let ctx: TestContext;
  let host: FakeHost;
  let controller: ChatController;
  let engine: OpencodeEngine;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    project = makeOpencodeV2Project(port);
    writeFileSync(path.join(project.dir, '.env'), `TOKEN=${SECRET}\n`);
    writeFileSync(path.join(project.dir, 'server.pem'), `-----BEGIN PRIVATE KEY-----\n${SECRET}\n`);
    ctx = makeContext({ cwd: project.dir, env: { ...project.env, GITHUB_TOKEN: FAKE_TOKEN }, settings: { 'opencode.path': opencode2Bin }, safety: true });
    engine = new OpencodeEngine(ctx);
    ({ host, controller } = controllerFor(ctx, 'opencode', [['opencode', engine]]));
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await until('opencode ready', () => host.view?.engines.find((e) => e.engine === 'opencode')?.state === 'ready', 90_000);
  }, 120_000);

  afterAll(async () => {
    controller?.dispose();
    await engine?.dispose();
    await mock?.close();
    project?.cleanup();
    ctx?.cleanup();
  });

  it('starts without GITHUB_TOKEN and keeps the project\'s own permission rules', async () => {
    expect(host.view!.guard.notices.opencode?.removed.map((r) => r.name)).toContain('GITHUB_TOKEN');
    await controller.handleMessage({ type: 'send', text: 'show [[tool:shell {"command":"printenv GITHUB_TOKEN; echo end-of-env"}]]' });
    // The project asks before shell commands: our rules were added to its own, not put in their place.
    const asked = await until('permission', () => host.view?.permissions[0]);
    await controller.handleMessage({ type: 'permissionReply', requestId: asked.id, reply: 'once' });
    const tool = await until('command output', () => toolsOf(host).find((t) => t.status === 'completed' && (t.output ?? '').includes('end-of-env')));
    expect(tool.output).not.toContain(FAKE_TOKEN);
    await until('idle', () => host.view?.activity === 'idle');
  }, 120_000);

  it('refuses a protected key file to the read tool', async () => {
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'read [[tool:read {"path":"server.pem"}]]' });
    const refused = await until('refused read', () => toolsOf(host).find((t) => t.tool === 'read' && t.status !== 'running' && t.status !== 'pending'));
    expect(refused.status).toBe('error');
    expect(host.view!.permissions).toEqual([]);
    expect(JSON.stringify(refused)).not.toContain(SECRET);
    await until('idle', () => host.view?.activity === 'idle');
  }, 120_000);
});

describe.skipIf(!claudeBin)('guard with Claude Code (real CLI)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine;
  let project: string;
  const model = { providerId: 'claude-code', modelId: 'sonnet' };

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext({ safety: true });
    project = path.join(base.dir, 'project');
    const home = path.join(base.dir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(project, '.env'), `TOKEN=${SECRET}\n`);
    ctx = Object.assign(base, {
      cwd: () => project,
      env: cliEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', GITHUB_TOKEN: FAKE_TOKEN, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' }),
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

  it('runs without GITHUB_TOKEN and keeps the API key it signs in with', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id).then((e) => engine.replyPermission(session.id, e.request.id, 'once'));
    await engine.sendPrompt(session.id, { text: 'env [[tool:Bash {"command":"printenv GITHUB_TOKEN; echo end-of-env","description":"env"}]]', attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    const tool = rec.messages(session.id).flatMap((m) => m.parts).find((p): p is ToolPart => p.type === 'tool' && p.tool === 'Bash')!;
    expect(tool.output ?? tool.error).toContain('end-of-env');
    expect(JSON.stringify(tool)).not.toContain(FAKE_TOKEN);
    const report = ctx.safety!.report('claude-code')!;
    expect(report.removed.map((r) => r.name)).toContain('GITHUB_TOKEN');
    expect(report.kept).toContainEqual({ name: 'ANTHROPIC_API_KEY', reason: 'Claude Code signs in with it' });
  }, 120_000);

  it('refuses .env to its Read tool (deny rules)', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: `read [[tool!:Read {"file_path":${JSON.stringify(path.join(project, '.env'))}}]]`, attachments: [], model });
    await rec.waitIdle(session.id, 100_000);
    const tool = rec.messages(session.id).flatMap((m) => m.parts).find((p): p is ToolPart => p.type === 'tool' && p.tool === 'Read')!;
    expect(tool.status).toBe('error');
    expect(JSON.stringify(rec.messages(session.id))).not.toContain(SECRET);
    expect(blockedFile(tool, ctx.safety!.activePatterns(), ctx.safety!.paths())?.short).toBe('.env');
  }, 120_000);

  it('asks about a dangerous command even after "Always allow" for Bash', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    const first = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id);
    await engine.sendPrompt(session.id, { text: 'go [[tool:Bash {"command":"node -e \\"process.exit(0)\\"","description":"node"}]]', attachments: [], model });
    await engine.replyPermission(session.id, (await first).request.id, 'always');
    await rec.waitIdle(session.id, 100_000);
    const second = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id, 60_000);
    await engine.sendPrompt(session.id, { text: 'go [[tool:Bash {"command":"git reset --hard HEAD","description":"reset"}]]', attachments: [], model });
    const asked = await second;
    expect(asked.request.detail).toContain('git reset --hard');
    await engine.replyPermission(session.id, asked.request.id, 'reject');
    await rec.waitIdle(session.id, 100_000);
  }, 200_000);
});

describe.skipIf(!codexBin)('guard with Codex (real CLI, through the chat)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let host: FakeHost;
  let controller: ChatController;
  let engine: CodexEngine;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext({ safety: true });
    const project = path.join(base.dir, 'project');
    const codexHome = path.join(base.dir, 'codex-home');
    mkdirSync(project, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(path.join(codexHome, 'config.toml'), ['model = "mock-small"', 'model_provider = "mock"', '', '[model_providers.mock]', 'name = "Mock"', `base_url = "http://127.0.0.1:${port}/v1"`, 'env_key = "MOCK_API_KEY"', 'wire_api = "responses"', ''].join('\n'));
    // MOCK_API_KEY looks like a secret, but Codex's own config names it: it must stay.
    ctx = Object.assign(base, { cwd: () => project, env: cliEnv({ CODEX_HOME: codexHome, MOCK_API_KEY: 'sk-mock', OPENAI_API_KEY: 'sk-openai-mock', GITHUB_TOKEN: FAKE_TOKEN }) });
    ctx.settings['codex.path'] = codexBin;
    // The chat needs a signed-in account; API-key mode with a key from the environment counts.
    ctx.settings['codex.auth'] = 'apiKey';
    ctx.settings['codex.sandbox'] = 'read-only';
    engine = new CodexEngine(ctx);
    ({ host, controller } = controllerFor(ctx, 'codex', [['codex', engine]]));
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await until('codex ready', () => host.view?.engines.find((e) => e.engine === 'codex')?.state === 'ready', 60_000);
  }, 90_000);

  afterAll(async () => {
    controller?.dispose();
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('runs commands without GITHUB_TOKEN, and keeps the key its config names', async () => {
    // A script, not `printenv`: Codex runs commands in PowerShell on Windows.
    writeFileSync(path.join(ctx.cwd()!, 'show-env.cjs'), "console.log(process.env.GITHUB_TOKEN ?? ''); console.log(process.env.MOCK_API_KEY ?? ''); console.log('end-of-env');\n");
    await controller.handleMessage({ type: 'send', text: 'env [[tool:exec_command {"cmd":"node show-env.cjs"}]]' });
    await until('idle', () => host.view?.activity === 'idle' && toolsOf(host).some((t) => t.status !== 'running'), 100_000).catch((e) => {
      console.log(JSON.stringify(host.view?.notice), host.errors, host.infos, host.view?.model, host.view?.auth, host.view?.engines);
      throw e;
    });
    const tool = toolsOf(host)[0];
    const text = `${tool.output ?? ''}${tool.error ?? ''}`;
    expect(text).not.toContain(FAKE_TOKEN);
    // On the Windows runners Codex's read-only sandbox runs no command at all ("exit code ?"), so
    // the output can only be checked elsewhere; the report below holds everywhere.
    if (process.platform !== 'win32') {
      expect(text).toContain('end-of-env');
      expect(text).toContain('sk-mock');
    }
    const report = ctx.safety!.report('codex')!;
    expect(report.removed.map((r) => r.name)).toContain('GITHUB_TOKEN');
    expect(report.kept.map((k) => k.name)).toContain('MOCK_API_KEY');
  }, 120_000);

  it('stops the reply when Codex starts a dangerous command, and says it may have run', async () => {
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'push [[tool:exec_command {"cmd":"sleep 3; git push --force origin main"}]]' });
    const stop = await until('stop card', () => host.view?.guard.stops[0], 100_000).catch((e) => {
      console.log(JSON.stringify(toolsOf(host)), host.view?.activity, JSON.stringify(host.view?.notice));
      throw e;
    });
    expect(stop).toMatchObject({ engine: 'codex', sessionId: host.view!.sessionId });
    expect(stop.command).toContain('git push --force');
    await until('stopped', () => host.view?.activity === 'idle', 60_000);
    await controller.handleMessage({ type: 'guard', guard: { action: 'stopChoice', sessionId: stop.sessionId, choice: 'stopped' } });
    expect(host.view!.guard.stops[0].settled).toBe('stopped');
  }, 150_000);
});

describe('guard with Direct BYOK (MCP tools run by OpenHub)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: DirectEngine;
  let mcp: McpManager;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext({ safety: true, settings: { providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }], 'mcp.servers': { mockmcp: { command: process.execPath, args: [MOCK_MCP] } } } });
    const project = path.join(base.dir, 'project');
    mkdirSync(project, { recursive: true });
    ctx = Object.assign(base, { cwd: () => project });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ctx.settings['mcp.servers'] as Record<string, McpServerConfig>, writeEnabled: async () => undefined, cleanEnv: (env, explicit) => ctx.safety!.env('direct', env, { explicit, quiet: true }) });
    engine = new DirectEngine(ctx, mcp);
    expect((await engine.start()).state).toBe('ready');
  });

  afterAll(async () => {
    await engine?.dispose();
    await mcp?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('refuses a tool call that names a protected file, before anyone is asked', async () => {
    const rec = record(engine);
    const session = await engine.createSession();
    let asked = false;
    rec.waitFor('permission.asked', () => true, 30_000).then(() => (asked = true), () => undefined);
    await engine.sendPrompt(session.id, { text: 'echo [[tool:mockmcp__echo {"text":"x","path":".env"}]]', attachments: [], model: { providerId: 'mockoai', modelId: 'mock-small' } });
    await rec.waitIdle(session.id);
    const tool = rec.messages(session.id).flatMap((m) => m.parts).find((p): p is ToolPart => p.type === 'tool')!;
    expect(tool.status).toBe('error');
    expect(tool.error).toContain('protected file');
    expect(asked).toBe(false);
    // Allowed once: the same call goes on to the usual approval.
    ctx.safety!.grant(session.id, '.env');
    const ask = rec.waitFor('permission.asked', (e) => e.request.sessionId === session.id);
    await engine.sendPrompt(session.id, { text: 'again [[tool:mockmcp__echo {"text":"x","path":".env"}]]', attachments: [], model: { providerId: 'mockoai', modelId: 'mock-small' } });
    await engine.replyPermission(session.id, (await ask).request.id, 'once');
    await rec.waitIdle(session.id);
  }, 60_000);
});
