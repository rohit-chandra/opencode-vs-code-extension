import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { McpManager } from '../../src/mcp/manager';
import type { CompareRun } from '../../src/shared/compare';
import type { ViewState } from '../../src/shared/protocol';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import type { PickItem } from '../../src/ui/controller';
import { MemoryStore, makeContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: { model?: string; messages?: { role: string; content: unknown }[]; system?: unknown } }[] };

let hasGit = true;
try {
  execFileSync('git', ['--version']);
} catch {
  hasGit = false;
}

/**
 * Worktree sessions and Compare models as the chat drives them, with real git in a throw-away
 * repository and Direct BYOK against the mock model. The "agent" is the test writing files in
 * the worktree while the reply streams (the mock model has no file tools).
 */
describe.skipIf(!hasGit)('Worktree sessions and Compare models (ChatController + Direct BYOK + real git)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function setup(options: { state?: MemoryStore; root?: string } = {}) {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const root = options.root ?? mkdtempSync(path.join(os.tmpdir(), 'oh-wt-'));
    const cwd = path.join(root, 'app');
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } as NodeJS.ProcessEnv }).trim();
    if (!existsSync(cwd)) {
      mkdirSync(path.join(cwd, 'src'), { recursive: true });
      git('init', '-q', '-b', 'main');
      // Files come back exactly as written, on Windows too (no CRLF on checkout).
      git('config', 'core.autocrlf', 'false');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      writeFileSync(path.join(cwd, 'src', 'vat.ts'), 'export const rate = 0.2;\nexport const vat = (x) => x * rate;\n');
      git('add', '.');
      git('commit', '-qm', 'first');
    }
    const ctx = makeContext({ cwd, settings: { defaultEngine: 'direct', 'sessions.autoName': false, providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }] } });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    const host = new FakeHost(ctx);
    if (options.state) host.state = options.state;
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', engine]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mockoai', modelId: 'mock-small' } });
    await host.until((s) => s.worktrees.available, 15_000, 'worktrees to be available');
    cleanups.push(async () => {
      controller.dispose();
      await engine.dispose();
      await mcp.dispose();
      await mock.close();
      ctx.cleanup();
    });
    /** Send a message and, while the reply streams, change files the way an agent would. */
    const turn = async (text: string, edit: () => void = () => undefined) => {
      const requests = mock.log.length;
      await controller.handleMessage({ type: 'send', text: `${text} [[slow]]` });
      await host.until(() => mock.log.length > requests, 15_000, 'the request to reach the model');
      edit();
      return host.until((s) => s.activity === 'idle', 30_000, 'the reply to end');
    };
    const runOf = (v: ViewState): CompareRun | undefined => v.compare.runs[v.compare.runs.length - 1];
    return { mock, ctx, host, controller, cwd, root, git, turn, runOf, engine };
  }

  it('starts a session in a worktree, works there, shows its changes and merges them into the folder', async () => {
    const { host, controller, cwd, git, turn, mock } = await setup();
    await controller.handleMessage({ type: 'worktreeNext', on: true });
    expect(host.view!.worktrees.next).toBe(true);
    let wtPath = '';
    await turn('Fix the refund rounding', () => {
      const wt = host.view!.worktrees.list[0];
      wtPath = wt.path;
      writeFileSync(path.join(wt.path, 'src', 'vat.ts'), 'export const rate = 0.2;\nexport const vat = (x) => Math.round(x * rate * 100) / 100;\n');
      writeFileSync(path.join(wt.path, 'src', 'vat.test.ts'), 'test\n');
    });
    const v = await host.until((s) => !!s.worktrees.list[0]?.changes?.files && s.changes.turns.length > 0, 15_000, 'the worktree changes');
    const wt = v.worktrees.list[0];
    expect(v.worktrees.next).toBeFalsy();
    expect(wt.branch).toBe('openhub/fix-the-refund-rounding-slow');
    expect(wt.base).toBe('main');
    // One folder, however the platform spells it (macOS /private/var, Windows short names).
    expect(realpathSync.native(wt.path)).toBe(realpathSync.native(path.join(`${cwd}.worktrees`, 'fix-the-refund-rounding-slow')));
    expect(wt.sessionId).toBe(v.sessionId);
    expect(wt.changes).toEqual({ files: 2, added: 2, removed: 1 });
    // The engine was told to work in the worktree.
    const body = JSON.stringify(mock.log[mock.log.length - 1].body);
    expect(body).toContain(`Workspace folder: ${wtPath}`.replace(/\\/g, '\\\\'));
    // Review changes looked at the worktree, not the project folder.
    expect(v.changes.turns[0]?.files.map((f) => f.path).sort()).toEqual(['src/vat.test.ts', 'src/vat.ts']);
    expect(readFileSync(path.join(cwd, 'src', 'vat.ts'), 'utf8')).toContain('x * rate;');
    expect(git('worktree', 'list')).toContain('openhub/fix-the-refund-rounding-slow');

    await controller.handleMessage({ type: 'worktreeAction', engine: 'direct', sessionId: wt.sessionId, action: 'review' });
    expect(host.changeSets[0].files.map((f) => f.label).sort()).toEqual(['src/vat.test.ts', 'src/vat.ts']);
    await controller.handleMessage({ type: 'worktreeAction', engine: 'direct', sessionId: wt.sessionId, action: 'open' });
    expect(host.windows).toEqual([wtPath]);
    // No gh in the tests: Open PR says plainly what is needed.
    await controller.handleMessage({ type: 'worktreeAction', engine: 'direct', sessionId: wt.sessionId, action: 'pr' });
    expect(host.view!.notice?.text).toMatch(/GitHub CLI \(gh\)/);

    await controller.handleMessage({ type: 'worktreeAction', engine: 'direct', sessionId: wt.sessionId, action: 'merge' });
    const merged = await host.until((s) => s.worktrees.list.length === 0, 15_000, 'the worktree to be merged');
    expect(merged.notice?.text).toMatch(/^Merged openhub\/fix-the-refund-rounding-slow into main \(2 files\)/);
    expect(readFileSync(path.join(cwd, 'src', 'vat.ts'), 'utf8')).toContain('Math.round');
    expect(existsSync(path.join(cwd, 'src', 'vat.test.ts'))).toBe(true);
    expect(existsSync(wtPath)).toBe(false);
    expect(git('branch', '--list', 'openhub/*')).toBe('');
    expect(git('log', '--format=%s', '-2')).toMatch(/^Merge openhub\/fix-the-refund-rounding-slow \(OpenHub\)\nOpenHub: /);
  }, 90_000);

  it('stops a merge that conflicts, leaves the folder as it was, and keeps the worktree until it is discarded', async () => {
    const { host, controller, cwd, git, turn } = await setup();
    await controller.handleMessage({ type: 'worktreeNext', on: true });
    await turn('Change the rate', () => writeFileSync(path.join(host.view!.worktrees.list[0].path, 'src', 'vat.ts'), 'export const rate = 0.25;\n'));
    const wt = (await host.until((s) => !!s.worktrees.list[0]?.changes?.files, 15_000, 'the worktree changes')).worktrees.list[0];
    // Meanwhile the project's branch changed the same line.
    writeFileSync(path.join(cwd, 'src', 'vat.ts'), 'export const rate = 0.19;\n');
    git('commit', '-qam', 'theirs');
    await controller.handleMessage({ type: 'worktreeAction', engine: 'direct', sessionId: wt.sessionId, action: 'merge' });
    expect(host.view!.notice?.text).toMatch(/Not merged: openhub\/change-the-rate-slow and main both changed src\/vat\.ts\. The merge was taken back/);
    expect(git('status', '--porcelain')).toBe('');
    expect(existsSync(path.join(cwd, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(readFileSync(path.join(cwd, 'src', 'vat.ts'), 'utf8')).toBe('export const rate = 0.19;\n');
    expect(host.view!.worktrees.list).toHaveLength(1);

    // Uncommitted changes of the user's in a file the merge would write: nothing is done.
    writeFileSync(path.join(cwd, 'src', 'vat.ts'), 'mine\n');
    await controller.handleMessage({ type: 'worktreeAction', engine: 'direct', sessionId: wt.sessionId, action: 'merge' });
    expect(host.view!.notice?.text).toMatch(/uncommitted changes in src\/vat\.ts/);
    git('checkout', '--', '.');

    host.confirms.push(false);
    await controller.handleMessage({ type: 'worktreeAction', engine: 'direct', sessionId: wt.sessionId, action: 'discard' });
    expect(existsSync(wt.path)).toBe(true);
    host.confirms.push(true);
    await controller.handleMessage({ type: 'worktreeAction', engine: 'direct', sessionId: wt.sessionId, action: 'discard' });
    expect(existsSync(wt.path)).toBe(false);
    expect(git('branch', '--list', 'openhub/*')).toBe('');
    expect(host.view!.worktrees.list).toHaveLength(0);
  }, 90_000);

  it('keeps worktree sessions across a reload, and hides the option outside a git repository', async () => {
    const state = new MemoryStore();
    const first = await setup({ state });
    await first.controller.handleMessage({ type: 'worktreeNext', on: true });
    await first.turn('Keep me');
    const wt = (await first.host.until((s) => s.worktrees.list.length === 1, 15_000, 'the worktree')).worktrees.list[0];
    first.controller.dispose();
    const again = await setup({ state, root: first.root });
    const v = await again.host.until((s) => s.worktrees.list.length === 1, 15_000, 'the saved worktree');
    expect(v.worktrees.list[0]).toMatchObject({ path: wt.path, branch: wt.branch, sessionId: wt.sessionId });

    const plain = mkdtempSync(path.join(os.tmpdir(), 'oh-nogit-'));
    const ctx = makeContext({ cwd: plain, settings: { defaultEngine: 'direct' } });
    const host = new FakeHost(ctx);
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', new DirectEngine(ctx, new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined }))]]), new UsageLedger(new MemoryStore()), host);
    cleanups.push(() => (controller.dispose(), ctx.cleanup()));
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await host.until((s) => !!s.worktrees.reason, 10_000, 'the check');
    expect(host.view!.worktrees).toMatchObject({ available: false, reason: 'This folder is not a git repository.' });
    await controller.handleMessage({ type: 'worktreeNext', on: true });
    expect(host.view!.worktrees.next).toBeFalsy();
  }, 90_000);

  const pickModel = (modelId: string) => (items: PickItem<unknown>[]) => items.find((i) => (i.value as { target?: { model: { modelId: string } } }).target?.model.modelId === modelId)?.value;

  it('compares two answers for the next message only, keeps the second one and tells the model', async () => {
    const { host, controller, turn, runOf, mock } = await setup();
    await turn('Earlier question');
    host.picks.push(pickModel('mock-large'));
    await controller.handleMessage({ type: 'compareWith' });
    expect(host.view!.compare.next).toMatchObject({ engine: 'direct', model: { modelId: 'mock-large' } });
    await turn('Why does the refund total drift by a cent?');
    // Compare once: it turned itself off when the message left.
    expect(host.view!.compare.next).toBeUndefined();
    const run = runOf(await host.until((s) => !!runOf(s) && runOf(s)!.sides.every((x) => x.status !== 'running'), 30_000, 'both answers'));
    expect(run!.kind).toBe('answers');
    expect(run!.turnId).toBe(host.view!.messages.filter((m) => m.role === 'user').at(-1)!.id);
    const [a, b] = run!.sides;
    expect(a).toMatchObject({ key: 'a', mode: 'session', status: 'done' });
    expect(a.text).toContain('MOCK[mock-small]');
    expect(b).toMatchObject({ key: 'b', mode: 'copy', status: 'done' });
    expect(b.text).toContain('MOCK[mock-large]');
    expect(b.note).toMatch(/copy of the conversation/);
    // The second model read the conversation as a copy, with the earlier question in it.
    const second = mock.log.find((r) => r.body.model === 'mock-large');
    expect(JSON.stringify(second?.body)).toContain('Earlier question');

    await controller.handleMessage({ type: 'compareAction', runId: run!.id, action: 'sideBySide' });
    expect(host.compareTabs.at(-1)).toMatchObject({ reveal: true, run: { id: run!.id } });

    await controller.handleMessage({ type: 'compareAction', runId: run!.id, action: 'diff' });
    const diffed = runOf(await host.until((s) => runOf(s)?.diff?.status === 'done', 15_000, 'the differences'));
    expect(diffed!.diff!.summary).toBeTruthy();
    expect(host.compareTabs.at(-1)!.run.diff?.status).toBe('done');

    host.confirms.push(true);
    await controller.handleMessage({ type: 'compareAction', runId: run!.id, action: 'keep', side: 'b' });
    expect(runOf(host.view!)!.kept).toBe('b');
    expect(host.view!.model).toEqual({ providerId: 'mockoai', modelId: 'mock-large' });
    await turn('Go on');
    expect(JSON.stringify(mock.log.at(-1)!.body)).toContain("I chose mock-large's answer");
    // Only one comparison: the next message was not compared.
    expect(host.view!.compare.runs).toHaveLength(1);
  }, 90_000);

  it('runs two agents in worktrees of their own, keeps one and removes the other', async () => {
    const { host, controller, cwd, git } = await setup();
    // Direct BYOK compares answers; the agents' flow is driven as a build-mode engine would.
    await controller.handleMessage({ type: 'send', text: 'hello' });
    await host.until((s) => s.activity === 'idle' && s.messages.length >= 2, 30_000, 'the first reply');
    const sid = host.view!.sessionId!;
    const runP = controller.comparer.startAgents('direct', sid, 'Fix the rounding [[slow]]', { text: 'Fix the rounding [[slow]]', attachments: [], model: { providerId: 'mockoai', modelId: 'mock-small' } }, { engine: 'direct', model: { providerId: 'mockoai', modelId: 'mock-large' }, name: 'Mock Large' }, host.view!.messages);
    const started = await host.until((s) => s.compare.runs.some((r) => r.kind === 'agents' && r.sides.every((x) => !!x.worktree)), 20_000, 'both worktrees');
    const run = started.compare.runs.find((r) => r.kind === 'agents')!;
    const [a, b] = run.sides;
    expect(a.worktree!.path).not.toBe(b.worktree!.path);
    writeFileSync(path.join(a.worktree!.path, 'src', 'vat.ts'), 'export const rate = 0.2;\nexport const vat = (x) => Math.round(x * rate * 100) / 100;\n');
    writeFileSync(path.join(b.worktree!.path, 'src', 'other.ts'), 'b\n');
    await runP;
    // Counting each worktree's changes runs git several times: slow on the Windows runners.
    const done = (await host.until((s) => s.compare.runs.find((r) => r.id === run.id)!.sides.every((x) => x.status === 'done' && !!x.files), 60_000, 'both agents and their changes')).compare.runs.find((r) => r.id === run.id)!;
    expect(done.sides.map((x) => [x.files, x.added, x.removed])).toEqual([
      [1, 1, 1],
      [1, 1, 0],
    ]);
    expect(done.sides[1].text).toContain('MOCK[mock-large]');
    // Each agent got the conversation as context and the task, without the side-question rules.
    expect(done.sides[1].text).toMatch(/Earlier in this conversation[\s\S]*hello[\s\S]*Task:\nFix the rounding/);
    expect(done.sides[1].text).not.toContain('Do not run tools');
    // The project folder is untouched while they work.
    expect(readFileSync(path.join(cwd, 'src', 'vat.ts'), 'utf8')).toContain('x * rate;');
    expect(host.view!.worktrees.list).toHaveLength(2);

    await controller.handleMessage({ type: 'compareAction', runId: run.id, action: 'review', side: 'b' });
    expect(host.changeSets.at(-1)!.files.map((f) => f.label)).toEqual(['src/other.ts']);

    await controller.handleMessage({ type: 'compareAction', runId: run.id, action: 'keep', side: 'a' });
    const kept = await host.until((s) => s.compare.runs.find((r) => r.id === run.id)?.kept === 'a', 15_000, 'A kept');
    expect(kept.worktrees.list).toHaveLength(0);
    expect(readFileSync(path.join(cwd, 'src', 'vat.ts'), 'utf8')).toContain('Math.round');
    expect(existsSync(path.join(cwd, 'src', 'other.ts'))).toBe(false);
    expect(existsSync(a.worktree!.path) || existsSync(b.worktree!.path)).toBe(false);
    expect(git('branch', '--list', 'openhub/*')).toBe('');
  }, 120_000);
});
