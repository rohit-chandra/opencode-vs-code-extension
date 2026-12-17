import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { McpManager } from '../../src/mcp/manager';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, makeContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: { messages?: { role: string; content: unknown }[] } }[] };

let hasGit = true;
try {
  execFileSync('git', ['--version']);
} catch {
  hasGit = false;
}

/**
 * Review changes as the chat drives it: the controller takes a snapshot before each message,
 * compares when the turn ends, and the webview's Keep / Undo / Review go through it. The
 * "agent" here is the test writing files while the reply streams (the mock model has no tools).
 */
describe.skipIf(!hasGit)('Review changes (ChatController + Direct BYOK + mock model)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function setup() {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'oh-review-project-'));
    const ctx = makeContext({ cwd, settings: { defaultEngine: 'direct', 'sessions.autoName': false, providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }] } });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    const host = new FakeHost(ctx);
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', engine]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mockoai', modelId: 'mock-small' } });
    cleanups.push(async () => {
      controller.dispose();
      await engine.dispose();
      await mcp.dispose();
      await mock.close();
      ctx.cleanup();
    });
    const file = (f: string) => path.join(cwd, f);
    const write = (f: string, s: string) => (mkdirSync(path.dirname(file(f)), { recursive: true }), writeFileSync(file(f), s));
    /** Send a message and, while the reply streams, change files the way an agent would. */
    const turn = async (text: string, edit: () => void) => {
      const requests = mock.log.length;
      const turns = host.view!.changes.turns.length;
      await controller.handleMessage({ type: 'send', text: `${text} [[slow]]` });
      await host.until(() => mock.log.length > requests, 15_000, 'the request to reach the model');
      edit();
      await host.until((s) => s.activity === 'idle', 30_000, 'the reply to end');
      return host.until((s) => s.changes.turns.length > turns, 15_000, 'the turn changes');
    };
    return { mock, ctx, host, controller, cwd, file, write, turn };
  }

  it('shows what a turn changed, opens a file as a diff, keeps and puts back files', async () => {
    const { host, controller, file, write, turn } = await setup();
    write('src/vat.ts', 'export const rate = 0.2;\nexport const vat = (x) => x * rate;\n');
    write('old.txt', 'old\n');
    const v = await turn('fix the VAT', () => {
      write('src/vat.ts', 'export const rate = 0.2;\nexport const vat = (x) => Math.round(x * rate * 100) / 100;\n');
      write('test/vat.test.ts', 'test 1\ntest 2\n');
    });
    const t = v.changes.turns[0];
    const user = v.messages.find((m) => m.role === 'user')!;
    expect(t.turnId).toBe(user.id);
    expect(t.files).toEqual(
      expect.arrayContaining([
        { path: 'src/vat.ts', status: 'M', added: 1, removed: 1 },
        { path: 'test/vat.test.ts', status: 'A', added: 2, removed: 0 },
      ]),
    );
    expect(t.files).toHaveLength(2);
    expect(v.changes.session.map((f) => f.path).sort()).toEqual(['src/vat.ts', 'test/vat.test.ts']);

    // Review: the first file opens as a diff (the file before the turn on the left, the file on disk on the right).
    await controller.handleMessage({ type: 'reviewChanges', turnId: t.turnId });
    const opened = host.diffs.at(-1)!;
    expect(opened.title).toMatch(/\(before turn 1\) ↔/);
    const first = await host.until((s) => !!s.changes.reviewing, 5000, 'the review to start');
    expect(host.reviewing).toBe('OpenHub · reviewing 1 of 2');
    const firstPath = first.changes.reviewing!.path;
    if (firstPath === 'src/vat.ts') {
      expect(opened.left).toEqual({ content: 'export const rate = 0.2;\nexport const vat = (x) => x * rate;\n', label: 'vat.ts (before turn 1)' });
      expect(opened.right).toEqual({ file: file('src/vat.ts') });
    }

    // Keep from the title bar: marked, and the review moves on to the other file.
    await controller.reviewAction('keep');
    const kept = await host.until((s) => s.changes.turns[0].review[firstPath] === 'kept', 5000, 'kept');
    expect(kept.changes.reviewing?.path).not.toBe(firstPath);
    expect(host.reviewing).toBe('OpenHub · reviewing 2 of 2');

    // Undo the new test file: it is removed (to the bin in VS Code), marked undone, and the review ends.
    await controller.handleMessage({ type: 'undoChanges', turnId: t.turnId, paths: ['test/vat.test.ts'] });
    await host.until((s) => s.changes.turns[0].review['test/vat.test.ts'] === 'undone', 5000, 'undone');
    expect(existsSync(file('test/vat.test.ts'))).toBe(false);
    expect(host.deleted).toEqual([file('test/vat.test.ts')]);
    expect(host.reviewing).toBeUndefined();
    expect(host.view!.changes.session.find((f) => f.path === 'test/vat.test.ts')?.review).toBe('undone');
  });

  it('keeps the user later lines when putting a file back, and tells the agent about the user changes with the next message', async () => {
    const { mock, host, controller, file, write, turn } = await setup();
    const lines = (a: string, z: string) => [a, '2', '3', '4', '5', '6', z].join('\n') + '\n';
    write('app.ts', lines('one', 'seven'));
    const v = await turn('change line one', () => write('app.ts', lines('ONE', 'seven')));
    const t = v.changes.turns[0];
    // The user edits another line after the turn, then undoes the agent's change: their line stays.
    write('app.ts', lines('ONE', 'SEVEN (mine)'));
    await controller.handleMessage({ type: 'undoChanges', turnId: t.turnId, paths: ['app.ts'] });
    await host.until((s) => s.changes.turns[0].review['app.ts'] === 'undone', 5000, 'undone');
    expect(readFileSync(file('app.ts'), 'utf8')).toBe(lines('one', 'SEVEN (mine)'));
    expect(host.view!.notice?.text).toMatch(/your own later edits stay/);

    // The next message carries what the user changed since the turn, as an attachment.
    const requests = mock.log.length;
    await controller.handleMessage({ type: 'send', text: 'what now?' });
    await host.until(() => mock.log.length > requests, 15_000, 'the next request');
    await host.until((s) => s.activity === 'idle', 30_000, 'the reply');
    const body = JSON.stringify(mock.log.at(-1)!.body.messages);
    expect(body).toContain('Since your last reply, the user changed files that you had changed');
    expect(body).toContain('-ONE');
    expect(body).toContain('+one');
    expect(body).toContain('+SEVEN (mine)');
    // The attachment is not left in the message box.
    expect(host.view!.attachments).toEqual([]);
  });

  it('does not put back a file when the user changed the same lines; opens the diff instead', async () => {
    const { host, controller, file, write, turn } = await setup();
    write('a.ts', 'x = 1\n');
    const v = await turn('set x', () => write('a.ts', 'x = 2\n'));
    write('a.ts', 'x = 3 // mine\n');
    const diffs = host.diffs.length;
    await controller.handleMessage({ type: 'undoChanges', turnId: v.changes.turns[0].turnId, paths: ['a.ts'] });
    await host.until((s) => !!s.notice && /was not put back/.test(s.notice.text), 5000, 'the conflict notice');
    expect(readFileSync(file('a.ts'), 'utf8')).toBe('x = 3 // mine\n');
    expect(host.diffs.length).toBe(diffs + 1);
    expect(host.view!.changes.turns[0].review['a.ts']).toBeUndefined();
  });

  it('a turn that changed nothing adds no card, and the changes follow the open session', async () => {
    const { host, controller, write, turn, mock } = await setup();
    write('a.ts', '1\n');
    await turn('edit', () => write('a.ts', '2\n'));
    const sessionId = host.view!.sessionId!;
    // A reply without file changes.
    const requests = mock.log.length;
    await controller.handleMessage({ type: 'send', text: 'just talk' });
    await host.until(() => mock.log.length > requests, 15_000, 'the request');
    await host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'assistant' && m.completedAt).length === 2, 30_000, 'the reply');
    await new Promise((r) => setTimeout(r, 500));
    expect(host.view!.changes.turns).toHaveLength(1);
    // A new session shows no changes; going back shows them again (they are saved per session).
    await controller.handleMessage({ type: 'newSession' });
    await host.until((s) => s.changes.turns.length === 0, 5000, 'no changes in a new session');
    await controller.handleMessage({ type: 'switchSession', sessionId });
    await host.until((s) => s.changes.turns.length === 1, 5000, 'the changes back');
  });
});
