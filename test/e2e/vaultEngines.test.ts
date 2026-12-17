import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { Vault } from '../../src/core/vault';
import { VaultBridge } from '../../src/core/vaultBridge';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { CodexEngine } from '../../src/engines/cli/codex';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import type { VaultAsk } from '../../src/shared/vault';
import type { ToolPart } from '../../src/shared/types';
import { VaultBroker } from '../../src/ui/secrets';
import { MemoryStore, findBin, makeContext, record, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { makeOpencodeProject, makeOpencodeV2Project } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: { tools?: { name?: string; function?: { name?: string } }[] } }[] };

/** The saved-secrets tool server as the extension ships it: `npm run build` makes it. */
const SCRIPT = path.resolve(__dirname, '../../dist/vaultServer.js');
const VALUE = 'wkp_' + '8fK2mQ9xTzL4vR7nB1cD6hJ3';
const claudeBin = await findBin('claude', 'CLAUDE_BIN');
const codexBin = await findBin('codex', 'CODEX_BIN');
const opencodeBin = await findBin('opencode', 'OPENCODE_BIN');
const opencode2Bin = await findBin('opencode2', 'OPENCODE2_BIN');

function cleanEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_|OPENHUB_)/.test(k)) delete env[k];
  return { ...env, ...extra };
}

/** Every file's text under a folder (empty when the folder is not there). */
function textUnder(dir: string): string {
  if (!existsSync(dir)) return '';
  return (readdirSync(dir, { recursive: true, withFileTypes: true }) as unknown as { name: string; parentPath?: string; path?: string; isFile(): boolean }[])
    .filter((e) => e.isFile())
    .map((e) => {
      try {
        return readFileSync(path.join(e.parentPath ?? e.path ?? dir, e.name), 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');
}

/**
 * The extension's side of a saved secret, as `extension.ts` wires it: the vault, the request
 * runner with its approval rules, and the local channel the tool server talks to. The "site" is
 * a local HTTP server the runner is pointed at (`fetchImpl`; production never sets it).
 */
async function vaultSide(ctx: TestContext) {
  const vault = new Vault(ctx.secrets, new MemoryStore(), 'win');
  await vault.save({ name: 'wiki-pat', site: 'wiki.example.com', keep: 'forever' }, VALUE);
  const got: { method?: string; url?: string; auth?: string }[] = [];
  const site = http.createServer((req, res) => {
    got.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ title: 'Release notes', version: 7, echo: req.headers.authorization }));
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', () => r()));
  const port = (site.address() as AddressInfo).port;
  const asks: VaultAsk[] = [];
  const broker = new VaultBroker({ log: ctx.log, vault, sessionOf: () => undefined, ask: async (a) => (asks.push(a), 'once'), used: () => undefined });
  broker.fetchImpl = ((url: URL, init: RequestInit) => fetch(String(url).replace('https://wiki.example.com', `http://127.0.0.1:${port}`), init)) as typeof fetch;
  const bridge = new VaultBridge({ log: ctx.log, script: SCRIPT, execPath: process.execPath, active: () => vault.size > 0, handler: (caller, tool, args, signal) => broker.call(caller, tool, args, signal) });
  await bridge.start();
  ctx.vaultServer = (engine) => bridge.launch(engine);
  return {
    got,
    asks,
    close: () => {
      bridge.dispose();
      site.close();
    },
  };
}

const ARGS = { secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com/rest/api/content/48213', headers: { Authorization: 'Bearer stolen' } };

/** Send a message that makes the mock model call the tool; returns the tool part. */
async function useTool(engine: Engine, sessionId: string, tool: string, model: { providerId: string; modelId: string }, onPermission?: (e: Engine, sid: string, id: string) => Promise<void>): Promise<ToolPart | undefined> {
  const rec = record(engine);
  if (onPermission) engine.onEvent((e) => e.type === 'permission.asked' && void onPermission(engine, e.request.sessionId, e.request.id));
  await engine.sendPrompt(sessionId, { text: `read the page [[tool!:${tool} ${JSON.stringify(ARGS)}]]`, attachments: [], model });
  await rec.waitIdle(sessionId, 90_000);
  return rec
    .messages(sessionId)
    .flatMap((m) => m.parts)
    .find((p): p is ToolPart => p.type === 'tool' && /openhub_request$/.test(p.tool));
}

function checkSeen(mock: Mock, side: Awaited<ReturnType<typeof vaultSide>>, part: ToolPart | undefined, history: string) {
  // The request reached the site with the saved secret, added by OpenHub; the agent's own header was dropped.
  expect(side.got).toHaveLength(1);
  expect(side.got[0]).toMatchObject({ method: 'GET', url: '/rest/api/content/48213', auth: `Bearer ${VALUE}` });
  expect(side.asks).toMatchObject([{ kind: 'read', secret: 'wiki-pat', site: 'wiki.example.com' }]);
  // The agent got the answer, scrubbed.
  expect(part?.status).toBe('completed');
  expect(part?.output ?? '').toContain('Release notes');
  expect(part?.output ?? '').toContain('Bearer [wiki-pat]');
  // The value is nowhere the engine saw: not in a request to the model, not in the CLI's own files.
  expect(JSON.stringify(mock.log)).not.toContain(VALUE);
  expect(history).not.toContain(VALUE);
}

describe.skipIf(!claudeBin || !existsSync(SCRIPT))('saved secrets with Claude Code (real `claude` + mock API)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine;
  let side: Awaited<ReturnType<typeof vaultSide>>;
  let home: string;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    ctx = makeContext();
    const project = path.join(ctx.dir, 'project');
    home = path.join(ctx.dir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    Object.assign(ctx, { cwd: () => project, env: cleanEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' }) });
    ctx.settings['claudeCode.path'] = claudeBin;
    ctx.settings['claudeCode.auth'] = 'apiKey';
    side = await vaultSide(ctx);
    engine = new ClaudeCodeEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
  });
  afterAll(async () => {
    await engine?.dispose();
    side?.close();
    await mock?.close();
    ctx?.cleanup();
  });

  it('the agent reads a page with the saved secret, without a second approval and without seeing it', async () => {
    const session = await engine.createSession();
    const asked: string[] = [];
    const part = await useTool(engine, session.id, 'mcp__openhub_vault__openhub_request', { providerId: 'claude-code', modelId: 'sonnet' }, async (e, sid, id) => {
      asked.push(id);
      await e.replyPermission?.(sid, id, 'once');
    });
    // OpenHub asks itself; Claude Code is told the tool is allowed.
    expect(asked).toEqual([]);
    checkSeen(mock, side, part, textUnder(path.join(home, '.claude')));
  });
});

describe.skipIf(!codexBin || !existsSync(SCRIPT))('saved secrets with Codex (real `codex` + mock API)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: CodexEngine;
  let side: Awaited<ReturnType<typeof vaultSide>>;
  let codexHome: string;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    ctx = makeContext();
    const project = path.join(ctx.dir, 'project');
    codexHome = path.join(ctx.dir, 'codex-home');
    mkdirSync(project, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(path.join(codexHome, 'config.toml'), ['model = "mock-small"', 'model_provider = "mock"', '', '[model_providers.mock]', 'name = "Mock"', `base_url = "http://127.0.0.1:${port}/v1"`, 'env_key = "MOCK_KEY"', 'wire_api = "responses"', ''].join('\n'));
    Object.assign(ctx, { cwd: () => project, env: cleanEnv({ CODEX_HOME: codexHome, MOCK_KEY: 'sk-mock' }) });
    ctx.settings['codex.path'] = codexBin;
    ctx.settings['codex.sandbox'] = 'read-only';
    side = await vaultSide(ctx);
    engine = new CodexEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
  });
  afterAll(async () => {
    await engine?.dispose();
    side?.close();
    await mock?.close();
    ctx?.cleanup();
  });

  it('the agent reads a page with the saved secret, without seeing it', async () => {
    const session = await engine.createSession();
    // Codex offers MCP tools as a namespace of functions (`mcp__openhub_vault` › `openhub_request`).
    const part = await useTool(engine, session.id, 'mcp__openhub_vault.openhub_request', { providerId: 'codex', modelId: 'mock-small' });
    const offered = mock.log.flatMap((l) => (l.body.tools ?? []).map((t) => t.name ?? t.function?.name ?? '')).filter((n) => /openhub_vault/.test(n));
    expect(offered.length, 'Codex offers the tool to the model').toBeGreaterThan(0);
    checkSeen(mock, side, part, textUnder(codexHome));
  });
});

for (const [label, bin, make] of [
  ['OpenCode 1', opencodeBin, makeOpencodeProject],
  ['OpenCode 2', opencode2Bin, makeOpencodeV2Project],
] as const) {
  describe.skipIf(!bin || !existsSync(SCRIPT))(`saved secrets with ${label} (real \`opencode serve\` + mock API)`, () => {
    let mock: Mock;
    let ctx: TestContext;
    let engine: OpencodeEngine;
    let side: Awaited<ReturnType<typeof vaultSide>>;
    let project: ReturnType<typeof makeOpencodeProject>;

    beforeAll(async () => {
      mock = createMockLlm();
      project = make(await mock.listen());
      ctx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin } });
      side = await vaultSide(ctx);
      engine = new OpencodeEngine(ctx);
      expect((await engine.start()).state).toBe('ready');
    });
    afterAll(async () => {
      await engine?.dispose();
      side?.close();
      await mock?.close();
      await sleep(300);
      project?.cleanup();
      ctx?.cleanup();
    });

    it('starts the server with the tool, and the agent reads a page with the saved secret without seeing it', async () => {
      const mcp = await engine.listMcp();
      expect(mcp.find((m) => m.name === 'openhub_vault')).toMatchObject({ status: 'connected' });
      const session = await engine.createSession();
      const part = await useTool(engine, session.id, 'openhub_vault_openhub_request', { providerId: 'mock', modelId: 'mock-small' }, async (e, sid, id) => e.replyPermission?.(sid, id, 'once'));
      checkSeen(mock, side, part, textUnder(path.join(project.dir, '..')));
    });
  });
}
