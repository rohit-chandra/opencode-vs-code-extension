import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { CodexEngine } from '../../src/engines/cli/codex';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { McpManager } from '../../src/mcp/manager';
import { ATTRIBUTION_INSTRUCTION } from '../../src/shared/gitAttribution';
import type { EngineId, ModelRef } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, findBin, makeContext, record, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
import { makeOpencodeProject, makeOpencodeV2Project } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

/**
 * No AI co-author with the real CLIs: each agent runs `git commit` with a Co-Authored-By trailer in
 * a repository of its own, and the commit it makes has none (the hook OpenHub points git at); each
 * engine was also told not to add one. With the setting on, nothing is removed and nothing is said.
 */
type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: Record<string, unknown> }[] };

const opencodeBin = await findBin('opencode', 'OPENCODE_BIN');
const opencode2Bin = process.env.OPENCODE2_BIN ? await findBin('opencode2', 'OPENCODE2_BIN') : undefined;
const claudeBin = await findBin('claude', 'CLAUDE_BIN');
const codexBin = await findBin('codex', 'CODEX_BIN');

const TRAILER = 'Co-Authored-By: Claude <noreply@anthropic.com>';
const COMMIT = `git -c user.name=T -c user.email=t@example.com commit -q --allow-empty -m Agent-commit -m "Co-authored-by: Priya Raman <priya@example.com>" -m "${TRAILER}"`;

function cliEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_)|^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(k)) delete env[k];
  return { ...env, ...extra };
}

function lastCommit(dir: string): string {
  return spawnSync('git', ['log', '-1', '--format=%B'], { cwd: dir, encoding: 'utf8' }).stdout;
}

function gitInit(dir: string): void {
  mkdirSync(dir, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: dir });
}

/** Whether a model request carried the instruction line (system prompt, developer message, instructions file). */
const told = (mock: Mock, from: number) => mock.log.slice(from).some((l) => JSON.stringify(l.body).includes(ATTRIBUTION_INSTRUCTION));

/** One turn of `engine` that runs `marker`, answering permission requests with "once". */
async function runTurn(engine: Engine, marker: string, model: ModelRef, timeoutMs = 120_000): Promise<void> {
  const rec = record(engine);
  const session = await engine.createSession();
  const stop = { done: false };
  void (async () => {
    while (!stop.done) {
      const e = await rec.waitFor('permission.asked', (x) => x.request.sessionId === session.id, timeoutMs).catch(() => undefined);
      if (!e || stop.done) return;
      await engine.replyPermission?.(session.id, e.request.id, 'once').catch(() => undefined);
    }
  })();
  await engine.sendPrompt(session.id, { text: `commit ${marker}`, attachments: [], model });
  await rec.waitIdle(session.id, timeoutMs);
  stop.done = true;
}

describe.skipIf(!opencodeBin)('no AI co-author with opencode 1 (real server)', () => {
  let mock: Mock;
  let project: ReturnType<typeof makeOpencodeProject>;
  let ctx: TestContext;
  let engine: OpencodeEngine;
  const model = { providerId: 'mock', modelId: 'mock-small' };
  const marker = `[[tool:bash ${JSON.stringify({ command: COMMIT, description: 'commit' })}]]`;

  beforeAll(async () => {
    mock = createMockLlm();
    project = makeOpencodeProject(await mock.listen());
    ctx = makeContext({ cwd: project.dir, env: cliEnv(project.env), settings: { 'opencode.path': opencodeBin }, safety: true });
    engine = new OpencodeEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
  }, 120_000);
  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    project?.cleanup();
    ctx?.cleanup();
  });

  it('removes the trailer from the commit and tells the model, and does neither when on', async () => {
    const from = mock.log.length;
    await runTurn(engine, marker, model);
    const msg = lastCommit(project.dir);
    expect(msg).toContain('Agent-commit');
    expect(msg).toContain('Co-authored-by: Priya Raman');
    expect(msg).not.toContain(TRAILER);
    expect(told(mock, from)).toBe(true);

    ctx.settings['git.aiAttribution'] = 'on';
    await engine.restart();
    const again = mock.log.length;
    await runTurn(engine, marker, model);
    expect(lastCommit(project.dir)).toContain(TRAILER);
    expect(told(mock, again)).toBe(false);
    ctx.settings['git.aiAttribution'] = 'off';
  }, 300_000);
});

describe.skipIf(!opencode2Bin)('no AI co-author with OpenCode 2 (real server)', () => {
  let mock: Mock;
  let project: ReturnType<typeof makeOpencodeV2Project>;
  let ctx: TestContext;
  let engine: OpencodeEngine;
  const model = { providerId: 'mock', modelId: 'mock-small' };
  const marker = `[[tool:shell ${JSON.stringify({ command: COMMIT })}]]`;

  beforeAll(async () => {
    mock = createMockLlm();
    project = makeOpencodeV2Project(await mock.listen());
    ctx = makeContext({ cwd: project.dir, env: cliEnv(project.env), settings: { 'opencode.path': opencode2Bin }, safety: true });
    engine = new OpencodeEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
  }, 120_000);
  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    project?.cleanup();
    ctx?.cleanup();
  });

  it('removes the trailer from the commit and tells the model, and does neither when on', async () => {
    const from = mock.log.length;
    await runTurn(engine, marker, model);
    const msg = lastCommit(project.dir);
    expect(msg).toContain('Agent-commit');
    expect(msg).not.toContain(TRAILER);
    expect(told(mock, from)).toBe(true);

    ctx.settings['git.aiAttribution'] = 'on';
    await engine.restart();
    const again = mock.log.length;
    await runTurn(engine, marker, model);
    expect(lastCommit(project.dir)).toContain(TRAILER);
    expect(told(mock, again)).toBe(false);
    ctx.settings['git.aiAttribution'] = 'off';
  }, 300_000);
});

describe.skipIf(!claudeBin)('no AI co-author with Claude Code (real CLI)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine;
  let project: string;
  const model = { providerId: 'claude-code', modelId: 'sonnet' };
  const marker = `[[tool:Bash ${JSON.stringify({ command: COMMIT, description: 'commit' })}]]`;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext({ safety: true });
    project = path.join(base.dir, 'project');
    const home = path.join(base.dir, 'home');
    gitInit(project);
    mkdirSync(home, { recursive: true });
    ctx = Object.assign(base, {
      cwd: () => project,
      env: cliEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' }),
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

  it("removes the trailer, turns Claude Code's own attribution off, and does neither when on", async () => {
    const from = mock.log.length;
    await runTurn(engine, marker, model);
    const msg = lastCommit(project);
    expect(msg).toContain('Agent-commit');
    expect(msg).not.toContain(TRAILER);
    const sent = JSON.stringify(mock.log.slice(from).map((l) => l.body));
    expect(sent).toContain(ATTRIBUTION_INSTRUCTION);
    // Its own reminder to add the trailer is gone: the `attribution` setting was taken.
    expect(sent).not.toContain('End git commit messages with');

    ctx.settings['git.aiAttribution'] = 'on';
    const again = mock.log.length;
    await runTurn(engine, marker, model);
    expect(lastCommit(project)).toContain(TRAILER);
    const sentOn = JSON.stringify(mock.log.slice(again).map((l) => l.body));
    expect(sentOn).not.toContain(ATTRIBUTION_INSTRUCTION);
    expect(sentOn).toContain('End git commit messages with');
    ctx.settings['git.aiAttribution'] = 'off';
  }, 300_000);
});

describe.skipIf(!codexBin)('no AI co-author with Codex (real CLI)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: CodexEngine;
  let project: string;
  const model = { providerId: 'codex', modelId: 'default' };
  const marker = `[[tool:exec_command ${JSON.stringify({ cmd: COMMIT })}]]`;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext({ safety: true });
    project = path.join(base.dir, 'project');
    // Codex refuses a CODEX_HOME under the system's temporary folder for some things; keep it next to the project.
    const codexHome = path.join(base.dir, 'codex-home');
    gitInit(project);
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(path.join(codexHome, 'config.toml'), ['model = "mock-small"', 'model_provider = "mock"', '', '[model_providers.mock]', 'name = "Mock"', `base_url = "http://127.0.0.1:${port}/v1"`, 'env_key = "MOCK_API_KEY"', 'wire_api = "responses"', ''].join('\n'));
    ctx = Object.assign(base, { cwd: () => project, env: cliEnv({ CODEX_HOME: codexHome, MOCK_API_KEY: 'sk-mock', OPENAI_API_KEY: 'sk-openai-mock' }) });
    ctx.settings['codex.path'] = codexBin;
    ctx.settings['codex.auth'] = 'apiKey';
    // Codex's workspace-write sandbox keeps `.git` read-only, so an agent's commit needs full access.
    ctx.settings['codex.sandbox'] = 'danger-full-access';
    engine = new CodexEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
  });
  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('removes the trailer and tells the model, and does neither when on', async () => {
    const from = mock.log.length;
    await runTurn(engine, marker, model);
    const msg = lastCommit(project);
    expect(msg).toContain('Agent-commit');
    expect(msg).not.toContain(TRAILER);
    expect(told(mock, from)).toBe(true);

    ctx.settings['git.aiAttribution'] = 'on';
    const again = mock.log.length;
    await runTurn(engine, marker, model);
    expect(lastCommit(project)).toContain(TRAILER);
    expect(told(mock, again)).toBe(false);
    ctx.settings['git.aiAttribution'] = 'off';
  }, 300_000);
});

/**
 * Through the chat with Claude Code: the line under the turn names the commit and what was
 * removed, and a pull request whose text has an AI line gets the card; "Remove it" runs
 * `gh pr edit` with the text without that line. `gh` is a stand-in script here.
 */
describe.skipIf(!claudeBin || process.platform === 'win32')('the chat: commit line and pull request card (Claude Code)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let host: FakeHost;
  let controller: ChatController;
  let engine: ClaudeCodeEngine;
  let project: string;
  let ghLog: string;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext({ safety: true });
    project = path.join(base.dir, 'project');
    const home = path.join(base.dir, 'home');
    const bin = path.join(base.dir, 'bin');
    ghLog = path.join(base.dir, 'gh');
    gitInit(project);
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      path.join(bin, 'gh'),
      `#!/bin/sh\nif [ "$1 $2" = "pr create" ]; then echo "Creating pull request"; echo "https://github.com/acme/app/pull/42"; exit 0; fi\nif [ "$1 $2" = "pr edit" ]; then echo "$@" > '${ghLog}.args'; cat > '${ghLog}.body'; exit 0; fi\nexit 1\n`,
    );
    chmodSync(path.join(bin, 'gh'), 0o755);
    ctx = Object.assign(base, {
      cwd: () => project,
      env: cliEnv({ PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' }),
    });
    ctx.settings['claudeCode.path'] = claudeBin;
    ctx.settings['claudeCode.auth'] = 'apiKey';
    engine = new ClaudeCodeEngine(ctx);
    host = new FakeHost(ctx);
    host.gh = path.join(bin, 'gh');
    host.state.update('engine', 'claude-code');
    controller = new ChatController(new Map<EngineId, Engine>([['claude-code', engine]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await host.until((s) => s.engines.find((e) => e.engine === 'claude-code')?.state === 'ready', 60_000);
  }, 90_000);
  afterAll(async () => {
    controller?.dispose();
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('shows the commit line and the card, and "Remove it" edits the pull request', async () => {
    const body = 'Fixes the race.\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)';
    const command = `${COMMIT} && gh pr create --title "Fix the race" --body "${body}"`;
    await controller.handleMessage({ type: 'setApprovals', mode: 'auto' });
    await controller.handleMessage({ type: 'send', text: `go [[tool:Bash ${JSON.stringify({ command, description: 'commit and open a pull request' })}]]` });
    const end = Date.now() + 120_000;
    while (Date.now() < end && !(host.view!.activity === 'idle' && host.view!.git.notes.length >= 2)) {
      const asked = host.view!.permissions[0];
      if (asked) await controller.handleMessage({ type: 'permissionReply', requestId: asked.id, reply: 'once' });
      await sleep(100);
    }
    expect(lastCommit(project)).not.toContain(TRAILER);
    const sha = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: project, encoding: 'utf8' }).stdout.trim();
    const notes = host.view!.git.notes;
    expect(notes.find((n) => n.kind === 'commit')).toMatchObject({ commit: sha, lines: [TRAILER] });
    const card = notes.find((n) => n.kind === 'pr')!;
    expect(card).toMatchObject({ lines: ['🤖 Generated with [Claude Code](https://claude.com/claude-code)'], pr: { number: 42, url: 'https://github.com/acme/app/pull/42', state: 'open' } });
    expect(host.view!.git.removed).toBe(1);
    // The turn's last reply carries the notes, so the chat draws them under that turn.
    expect(host.view!.messages.some((m) => m.id === card.replyId)).toBe(true);

    await controller.handleMessage({ type: 'git', action: { kind: 'prRemove', id: card.id } });
    expect(host.view!.git.notes.find((n) => n.id === card.id)!.pr!.state).toBe('removed');
    expect(readFileSync(`${ghLog}.args`, 'utf8').trim()).toBe('pr edit https://github.com/acme/app/pull/42 --body-file -');
    expect(readFileSync(`${ghLog}.body`, 'utf8')).toBe('Fixes the race.');
  }, 180_000);

  it('"Don\'t check pull requests" turns the check off', async () => {
    await controller.handleMessage({ type: 'git', action: { kind: 'checkPullRequests', on: false } });
    expect(ctx.settings['git.checkPullRequests']).toBe(false);
    expect(host.view!.git.checkPullRequests).toBe(false);
    expect(existsSync(ghLog + '.args')).toBe(true);
  });
});

describe('no AI co-author with Direct BYOK (mock endpoint)', () => {
  it('tells the model in the system prompt, and not when on', async () => {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const ctx = makeContext({ settings: { providers: [{ id: 'mockoai', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }] } });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    await engine.start();
    const model = { providerId: 'mockoai', modelId: 'mock-small' };
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'hi', attachments: [], model });
    await rec.waitIdle(session.id);
    expect(told(mock, 0)).toBe(true);
    ctx.settings['git.aiAttribution'] = 'on';
    const from = mock.log.length;
    await engine.sendPrompt(session.id, { text: 'again', attachments: [], model });
    await rec.waitIdle(session.id);
    expect(told(mock, from)).toBe(false);
    await engine.dispose();
    await mcp.dispose();
    await mock.close();
    ctx.cleanup();
  });
});
