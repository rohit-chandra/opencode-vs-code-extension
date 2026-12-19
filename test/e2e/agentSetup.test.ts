import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCapture } from '../../src/core/process';
import { folderChecksum, readTarGz, skillFiles } from '../../src/core/skillArchive';
import { NO_AGENT_SETUP } from '../../src/shared/agentSetup';
import type { AgentSetupView, CatalogEntry } from '../../src/shared/agentSetup';
import type { ViewState } from '../../src/shared/protocol';
import { AgentSetup } from '../../src/ui/agentSetup';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { FakeHost } from '../helpers/fakeHost';
import { findBin, makeContext } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { makeOpencodeV2Project } from '../helpers/opencodeProject';
import { makeTarGz } from '../helpers/tarball';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

/**
 * Agent setup end to end: a skill from a local archive (the tests make no requests) is installed
 * into a temporary home, and the real CLIs are asked what they see. MCP servers are added to
 * every engine on PATH and removed again. Each check skips when its CLI is missing.
 */
const opencode = await findBin('opencode', 'OPENCODE_BIN');
const opencode2 = await findBin('opencode2', 'OPENCODE2_BIN');
const claude = await findBin('claude', 'CLAUDE_BIN');
const codex = await findBin('codex', 'CODEX_BIN');

const SHA = 'c'.repeat(40);
const NAME = 'oh-demo-skill';
const archive = makeTarGz([
  { name: `fixture-${SHA}/LICENSE`, data: 'MIT License\n' },
  { name: `fixture-${SHA}/skills/${NAME}/SKILL.md`, data: `---\nname: ${NAME}\ndescription: Says hello the OpenHub way, for the agent setup test\n---\n\nSay hello.\n` },
  { name: `fixture-${SHA}/skills/${NAME}/references/more.md`, data: 'More.\n' },
]);
const checksum = folderChecksum(skillFiles(readTarGz(archive), { path: `skills/${NAME}`, licenceFiles: ['LICENSE'] }));
const CATALOG: CatalogEntry[] = [
  { id: NAME, kind: 'skill', name: NAME, publisher: 'Test', publisherType: 'community', category: 'workflow', description: 'A test skill', licence: 'MIT', source: { repo: 'openhub/fixture', path: `skills/${NAME}`, commit: SHA, date: '2026-12-19', checksum, files: 3, bytes: 60, licenceFiles: ['LICENSE'] }, tokens: 20 },
  { id: 'oh-docs', kind: 'mcp', name: 'Test docs', publisher: 'Test', publisherType: 'community', category: 'docs', description: 'A test server', licence: 'MIT', source: {}, mcp: { server: 'oh-test-docs', transport: 'http', url: 'https://example.invalid/mcp/readonly', headers: { 'X-Toolsets': 'repos' }, signIn: 'oauth' } },
  { id: 'oh-db', kind: 'mcp', name: 'Test db', publisher: 'Test', publisherType: 'community', category: 'data', description: 'A test server', licence: 'MIT', source: {}, mcp: { server: 'oh-test-db', transport: 'stdio', command: 'node', args: ['server.js', '--access-mode=restricted'], envVars: ['OH_TEST_DB_URI'], signIn: 'env' } },
];

describe.skipIf(!opencode && !claude && !codex)('agent setup with the real CLIs', () => {
  let root: string;
  let home: string;
  let project: string;
  let ctx: TestContext;
  let host: FakeHost;
  let setup: AgentSetup;
  let view: { agentSetup: AgentSetupView };
  let env: NodeJS.ProcessEnv;

  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'oh-agent-setup-'));
    home = path.join(root, 'home');
    project = path.join(root, 'project');
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    // Codex refuses a CODEX_HOME that does not exist.
    mkdirSync(path.join(home, '.codex'), { recursive: true });
    const dirs = [opencode, claude, codex].filter(Boolean).map((b) => path.dirname(b!));
    env = { PATH: [...dirs, process.env.PATH ?? ''].join(path.delimiter), HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'), CODEX_HOME: path.join(home, '.codex'), OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    ctx = makeContext({ cwd: project, settings: { providers: [{ id: 'test', name: 'Test', baseUrl: 'http://127.0.0.1:9/v1' }], 'opencode.path': opencode ?? '' } });
    host = new FakeHost(ctx);
    host.archives.set(`openhub/fixture@${SHA}`, archive);
    host.agentSystem = { ...host.agentSystem, home, env, catalog: CATALOG };
    view = { agentSetup: { ...NO_AGENT_SETUP } };
    setup = new AgentSetup({ host, state: () => view as unknown as ViewState, set: (p) => (view.agentSetup = { ...view.agentSetup, ...p }), openSheet: () => undefined, notify: (_l, t) => host.infos.push(t) });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const run = (bin: string, args: string[], cwd = project) => runCapture(bin, args, { cwd, env, timeoutMs: 90_000 });
  const opencodeSkills = async (cwd = project) => {
    const r = await run(opencode!, ['debug', 'skill'], cwd);
    return (JSON.parse(r.stdout) as { name: string; location: string }[]).filter((s) => s.name === NAME);
  };

  it('installs for all projects: one copy in ~/.agents/skills, linked into ~/.claude/skills when Claude Code is there', async () => {
    await setup.install([NAME], 'user', {}, []);
    const run1 = view.agentSetup.run!;
    expect(run1.rows).toEqual([{ id: NAME, name: NAME, state: 'done', note: 'checked · installed' }]);
    expect(run1.result?.skills).toBe(1);
    const folder = path.join(home, '.agents', 'skills', NAME);
    expect(readFileSync(path.join(folder, 'LICENSE'), 'utf8')).toBe('MIT License\n');
    const link = path.join(home, '.claude', 'skills', NAME);
    if (claude) expect(lstatSync(link).isSymbolicLink() || lstatSync(link).isDirectory()).toBe(true);
    else expect(existsSync(link)).toBe(false);
    expect(view.agentSetup.installed.map((i) => i.id)).toEqual([NAME]);
  }, 120_000);

  it.skipIf(!opencode)('OpenCode 1 lists the skill once, though it reads both ~/.agents/skills and ~/.claude/skills', async () => {
    const found = await opencodeSkills();
    expect(found).toHaveLength(1);
    expect(found[0].location).toBe(path.join(home, '.agents', 'skills', NAME, 'SKILL.md'));
  }, 120_000);

  it.skipIf(!opencode2)('OpenCode 2 lists the skill once (api/skill)', async () => {
    const mock = createMockLlm();
    const p = makeOpencodeV2Project(await mock.listen());
    const c2 = makeContext({ cwd: p.dir, env: { ...p.env, HOME: home, USERPROFILE: home }, settings: { 'opencode.path': opencode2 } });
    const engine = new OpencodeEngine(c2);
    try {
      const status = await engine.start();
      expect(status.version).toMatch(/^2\./);
      // OpenCode 2 has no skill listing among its commands; its `api/skill` lists what the agent can load.
      const client = (engine as unknown as { client: { get<T>(p: string, q?: Record<string, string>): Promise<T> } }).client;
      let ids: string[] = [];
      for (let i = 0; i < 20; i++) {
        const res = await client.get<{ data?: { id: string; path?: string }[] }>('api/skill', { directory: p.dir });
        ids = (res.data ?? []).map((x) => `${x.id} ${x.path ?? ''}`);
        if (ids.some((x) => x.startsWith(`${NAME} `))) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(ids.filter((x) => x.startsWith(`${NAME} `))).toHaveLength(1);
    } finally {
      await engine.dispose();
      await mock.close();
      p.cleanup();
      c2.cleanup();
    }
  }, 180_000);

  it.skipIf(!claude)('Claude Code sees it through the link', async () => {
    const mock = createMockLlm();
    const port = await mock.listen();
    try {
      const r = await runCapture(claude!, ['-p', 'hello', '--output-format', 'stream-json', '--verbose'], { cwd: project, env: { ...env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock' }, timeoutMs: 90_000 });
      const init = r.stdout
        .split('\n')
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l))
        .find((e) => e.type === 'system' && e.subtype === 'init');
      expect(init?.skills).toContain(NAME);
    } finally {
      await mock.close();
    }
  }, 120_000);

  it.skipIf(!codex)('Codex sees it in ~/.agents/skills', async () => {
    const r = await run(codex!, ['debug', 'prompt-input', 'hello']);
    expect(r.stdout).toContain(`${NAME}/SKILL.md`);
  }, 120_000);

  it('lists the skill as installed and nothing as found; remove takes the copy and the link away', async () => {
    await setup.refresh();
    expect(view.agentSetup.found).toEqual([]);
    const item = view.agentSetup.installed[0];
    if (claude) expect(item.engines).toContain('claude-code');
    await setup.remove(NAME, 'user');
    expect(existsSync(path.join(home, '.agents', 'skills', NAME))).toBe(false);
    expect(existsSync(path.join(home, '.claude', 'skills', NAME))).toBe(false);
    expect(view.agentSetup.installed).toEqual([]);
    if (opencode) expect(await opencodeSkills()).toHaveLength(0);
  }, 120_000);

  it('installs for this project into .agents/skills, where the agents of this project find it', async () => {
    await setup.install([NAME], 'project', {}, []);
    expect(existsSync(path.join(project, '.agents', 'skills', NAME, 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(home, '.agents', 'skills', NAME))).toBe(false);
    if (opencode) expect(await opencodeSkills()).toHaveLength(1);
    if (codex) expect((await run(codex, ['debug', 'prompt-input', 'hello'])).stdout).toContain(`${NAME}/SKILL.md`);
    await setup.remove(NAME, 'project');
    expect(existsSync(path.join(project, '.agents', 'skills', NAME))).toBe(false);
  }, 180_000);

  it('adds MCP servers to every engine on PATH and to the setting for Direct BYOK and Copilot, then removes them', async () => {
    await setup.install(['oh-docs', 'oh-db'], 'user', {}, []);
    const r = view.agentSetup.run!.result!;
    expect(view.agentSetup.run!.rows.map((x) => x.state)).toEqual(['done', 'done']);
    expect(r.servers).toBe(2);
    expect(r.needs.map((n) => n.id)).toEqual(['signin-oh-docs', 'env-oh-db']);
    if (opencode) {
      const cfg = await run(opencode, ['debug', 'config']);
      expect(cfg.code).toBe(0);
      expect(cfg.stdout).toContain('oh-test-docs');
      // opencode resolves `{env:…}` when it shows the config; the file holds the reference, never a value.
      // (opencode made its own opencode.jsonc when it first started; OpenHub writes into that one.)
      expect(readFileSync(path.join(home, '.config', 'opencode', 'opencode.jsonc'), 'utf8')).toContain('{env:OH_TEST_DB_URI}');
    }
    if (claude) {
      expect((await run(claude, ['mcp', 'get', 'oh-test-docs'])).code).toBe(0);
      expect((await run(claude, ['mcp', 'get', 'oh-test-db'])).stdout).toContain('OH_TEST_DB_URI');
    }
    if (codex) {
      const list = JSON.parse((await run(codex, ['mcp', 'list', '--json'])).stdout) as { name: string; transport: { env_vars?: string[]; http_headers?: Record<string, string> } }[];
      expect(list.map((s) => s.name).sort()).toEqual(['oh-test-db', 'oh-test-docs']);
      expect(list.find((s) => s.name === 'oh-test-db')?.transport.env_vars).toEqual(['OH_TEST_DB_URI']);
    }
    expect(Object.keys(ctx.settings['mcp.servers'] as object).sort()).toEqual(['oh-test-db', 'oh-test-docs']);

    await setup.remove('oh-docs', 'user');
    await setup.remove('oh-db', 'user');
    if (opencode) expect((await run(opencode, ['debug', 'config'])).stdout).not.toContain('oh-test-docs');
    if (claude) expect((await run(claude, ['mcp', 'get', 'oh-test-docs'])).code).not.toBe(0);
    if (codex) expect(JSON.parse((await run(codex, ['mcp', 'list', '--json'])).stdout)).toEqual([]);
    expect(ctx.settings['mcp.servers']).toEqual({});
  }, 240_000);
});
