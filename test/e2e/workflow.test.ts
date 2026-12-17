import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { McpManager } from '../../src/mcp/manager';
import type { TerminalRun } from '../../src/shared/context';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, findBin, makeContext, sleep } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
import { makeOpencodeProject } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: { messages?: { role: string; content: unknown }[] } }[] };

const lastUser = (mock: Mock): string => {
  const req = [...mock.log].reverse().find((r) => r.body.messages?.some((m) => m.role === 'user'));
  const msg = [...(req?.body.messages ?? [])].reverse().find((m) => m.role === 'user');
  return typeof msg?.content === 'string' ? msg.content : JSON.stringify(msg?.content ?? '');
};

/**
 * Spend and budget, debugger and test context, as the chat drives them with Direct BYOK and the
 * mock model: every action goes through the controller, the assertions are on what the webview
 * would show and on what reached the model.
 */
describe('workflow: budget, debugger and test context (ChatController + Direct BYOK)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function setup(settings: Record<string, unknown> = {}) {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'oh-workflow-'));
    // $1,000 per million tokens: one mock reply (120 in, 30 out) costs $0.15.
    const ctx = makeContext({ cwd, settings: { defaultEngine: 'direct', 'sessions.autoName': false, suggestNext: false, providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, pricing: { 'mock-small': { input: 1000, output: 1000 } } }], ...settings } });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    const host = new FakeHost(ctx);
    const ledger = new UsageLedger(new MemoryStore());
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', engine]]), ledger, host);
    controller.workflow.spendDebounceMs = 20;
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
    const replies = () => host.view!.messages.filter((m) => m.role === 'assistant' && m.completedAt && !m.id.startsWith('local_')).length;
    const say = async (text: string) => {
      const before = replies();
      await controller.handleMessage({ type: 'send', text });
      return host.until((s) => s.activity === 'idle' && replies() === before + 1, 30_000, `the reply to "${text.slice(0, 30)}"`);
    };
    return { mock, ctx, host, controller, ledger, cwd, say, replies };
  }

  it('counts the month as billed, warns once at a threshold, asks over the budget, and exports CSV', async () => {
    const { mock, host, controller, say, replies } = await setup({ 'budget.monthly': 0.2 });
    await say('first');
    // $0.15 of $0.20: past 70%, under 85%.
    const warned = await host.until((s) => !!s.workflow.budgetCard, 5000, 'the budget card');
    expect(warned.workflow.budgetCard).toMatchObject({ level: '70', over: false });
    expect(warned.workflow.budgetCard!.text).toMatch(/^75% of this month's \$0\.20 budget used \(\$0\.15\)\./);
    expect(warned.workflow.spend).toMatchObject({ billed: expect.closeTo(0.15, 5), budget: 0.2 });
    expect(warned.workflow.spend!.billedLines).toMatchObject([{ name: 'Mock OpenAI', via: 'Direct BYOK', billing: 'billed' }]);
    await controller.handleMessage({ type: 'workflow', action: { kind: 'budgetDismiss' } });
    expect(host.view!.workflow.budgetCard).toBeUndefined();

    // The second reply passes 100%: one card, not one per threshold.
    await say('second');
    const over = await host.until((s) => s.workflow.budgetCard?.level === '100', 5000, 'the over-budget card');
    expect(over.workflow.budgetCard!.over).toBe(true);
    // The chat out of sight: a VS Code notification as well.
    expect(host.budgetAlerts).toEqual([]);

    // Over the budget, each send asks first. No: nothing goes out and the text comes back.
    const requests = mock.log.length;
    host.confirms.push(false);
    await controller.handleMessage({ type: 'send', text: 'third' });
    expect(mock.log.length).toBe(requests);
    expect(host.view!.notice?.text).toMatch(/^Not sent: this month's budget is used up/);
    expect(host.posted.some((m) => m.type === 'insertText' && m.text === 'third')).toBe(true);
    // Yes: it is sent.
    host.confirms.push(true);
    const before = replies();
    await controller.handleMessage({ type: 'send', text: 'third' });
    await host.until((s) => s.activity === 'idle' && replies() === before + 1, 30_000, 'the third reply');

    await controller.handleMessage({ type: 'workflow', action: { kind: 'spendExport' } });
    expect(host.saved.at(-1)!.name).toMatch(/^openhub-usage-\d{4}-\d{2}\.csv$/);
    expect(host.saved.at(-1)!.content.split('\n')[1]).toMatch(/^\d{4}-\d{2},Direct BYOK,mockoai,mock-small,billed,3,/);
  });

  it('tells the user outside the chat when it is hidden, and nothing without a budget', async () => {
    const { host, say } = await setup({ 'budget.monthly': 0.1 });
    host.shown = { visible: false, focused: true };
    await say('first');
    await host.until((s) => s.workflow.budgetCard?.level === '100', 5000, 'the card');
    expect(host.budgetAlerts).toHaveLength(1);
    expect(host.budgetAlerts[0]).toMatch(/^You've used 150% of this month's \$0\.10 budget/);

    const none = await setup();
    await none.say('first');
    await sleep(100);
    expect(none.host.view!.workflow.budgetCard).toBeUndefined();
    expect(none.host.view!.workflow.spend?.billed).toBeCloseTo(0.15);
  });

  it('adds the paused debugger as one chip, sent with the message like any text', async () => {
    const { mock, host, controller, say } = await setup();
    await controller.handleMessage({ type: 'workflow', action: { kind: 'addDebug' } });
    expect(host.view!.notice?.text).toMatch(/No debug session is running/);
    controller.workflow.setDebug({ file: 'refund.ts', line: 42 });
    expect(host.view!.workflow.debug).toEqual({ file: 'refund.ts', line: 42 });
    host.debug = {
      snapshot: {
        session: 'Launch refund',
        type: 'node',
        reason: 'exception',
        frames: [{ name: 'applyCoupon', file: path.join(host.cwd()!, 'src', 'refund.ts'), line: 42 }],
        moreFrames: 0,
        scopes: [{ name: 'Local', variables: [{ name: 'coupon', value: 'undefined' }], more: 0 }],
        exception: { id: 'TypeError', description: "Cannot read properties of undefined (reading 'rate')" },
      },
    };
    await controller.handleMessage({ type: 'workflow', action: { kind: 'addDebug' } });
    expect(host.view!.attachments).toMatchObject([{ context: 'debug', label: 'Paused · refund.ts:42 · TypeError · 1 variable' }]);
    await say('Why is coupon undefined?');
    expect(lastUser(mock)).toContain(`is paused at ${path.join('src', 'refund.ts')}:42 (reason: exception)`);
    expect(lastUser(mock)).toContain('coupon = undefined');
    expect(host.view!.attachments).toEqual([]);
  });

  it('never sends a token found in debugger variables or test output to the model', async () => {
    const { mock, host, controller, say } = await setup();
    // The mock model server is on 127.0.0.1, which counts as a local model (no check): here it plays a remote one.
    (controller as unknown as { isLocalModel: () => boolean }).isLocalModel = () => false;
    const token = 'ghp_' + 'Zq8Lm2Rt5Vx9Kc3Nb7Hd1Pf4Wy6Ja0Se2Ug8';
    controller.workflow.setDebug({ file: 'refund.ts', line: 42 });
    host.debug = {
      snapshot: {
        session: 'Launch refund',
        type: 'node',
        reason: 'breakpoint',
        frames: [{ name: 'applyCoupon', file: path.join(host.cwd()!, 'src', 'refund.ts'), line: 42 }],
        moreFrames: 0,
        scopes: [{ name: 'Local', variables: [{ name: 'githubToken', value: `"${token}"` }], more: 0 }],
      },
    };
    await controller.handleMessage({ type: 'workflow', action: { kind: 'addDebug' } });
    await say('Why does the request fail?');
    controller.workflow.terminalRunEnded({ terminal: 'zsh', command: 'npx vitest run', output: ` FAIL  src/gh.test.ts > lists PRs\nError: Bad credentials for token ${token}\n      Tests  1 failed (1)\n`, exitCode: 1, startedAt: Date.now() - 2000, endedAt: Date.now(), cwd: host.cwd() });
    await controller.handleMessage({ type: 'workflow', action: { kind: 'testCardFix' } });
    await say('Fix it');
    const seen = JSON.stringify(mock.log);
    expect(seen).toContain('githubToken');
    expect(seen).not.toContain(token);
  });

  it('offers a failing terminal test run, and says Direct BYOK cannot rerun it', async () => {
    const { host, controller, mock, say } = await setup();
    const run = (command: string, exitCode: number, output: string): TerminalRun => ({ terminal: 'zsh', command, output, exitCode, startedAt: Date.now() - 2000, endedAt: Date.now(), cwd: host.cwd() });
    controller.workflow.terminalRunEnded(run('npm run build', 1, 'error TS2304'));
    controller.workflow.terminalRunEnded(run('npx vitest run', 0, 'Tests  3 passed (3)'));
    expect(host.view!.workflow.testCard).toBeUndefined();
    controller.workflow.terminalRunEnded(run('npx vitest run', 1, ' FAIL  src/refund.test.ts > applies VAT\nAssertionError: expected 12 to be 10\n      Tests  2 failed | 1 passed (3)\n'));
    expect(host.view!.workflow.testCard).toMatchObject({ headline: '2 tests failed in the terminal run', runner: 'vitest' });
    expect(host.view!.workflow.lastTests?.label).toBe('2 failed · refund.test.ts · vitest');
    await controller.handleMessage({ type: 'workflow', action: { kind: 'testCardFix' } });
    expect(host.view!.workflow.testCard).toBeUndefined();
    expect(host.view!.attachments).toMatchObject([{ context: 'tests', label: '2 failed · refund.test.ts · vitest' }]);
    expect(host.posted.some((m) => m.type === 'insertText' && m.text === 'Fix these failing tests, then tell me what to rerun.')).toBe(true);
    await say('Fix these failing tests, then tell me what to rerun.');
    expect(lastUser(mock)).toContain('AssertionError: expected 12 to be 10');

    // The Testing view's "Fix with OpenHub": name, file and line, and the recent run.
    controller.workflow.fixTests([{ label: 'applies VAT', file: 'src/refund.test.ts', line: 31, parents: ['refund.test.ts'] }]);
    expect(host.view!.attachments).toMatchObject([{ context: 'tests', label: 'Test: applies VAT · refund.test.ts:31' }]);
    expect(host.view!.attachments[0].text).toContain('The last test run');

    // Turned off: no card, but the + menu still has the run.
    host.view!.attachments.length = 0;
    const off = await setup({ 'tests.offerFix': false });
    off.controller.workflow.terminalRunEnded(run('pytest', 1, '=== 1 failed in 0.1s ==='));
    expect(off.host.view!.workflow.testCard).toBeUndefined();
    expect(off.host.view!.workflow.lastTests?.label).toBe('1 failed · pytest');
  });

  it('refuses a goal on Direct BYOK, with the reason', async () => {
    const { host, controller, mock } = await setup();
    const requests = mock.log.length;
    await controller.handleMessage({ type: 'workflow', action: { kind: 'goalStart', text: 'Make the tests pass', check: 'node -e "process.exit(1)"', maxRounds: 3, maxCost: 1 } });
    expect(host.view!.notice?.text).toBe("Not with Direct BYOK: it can't edit files or run commands. Use opencode, Claude Code or Codex.");
    expect(host.view!.workflow.goal).toBeUndefined();
    expect(mock.log.length).toBe(requests);
  });
});

const bin = await findBin('opencode', 'OPENCODE_BIN');

/**
 * Goal mode with the real opencode and the mock model. The check script fails until a file
 * exists, and its failure output asks the mock model to write that file, so round 2 fixes it.
 */
describe.skipIf(!bin)('workflow: goal mode with opencode', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function setup() {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const project = makeOpencodeProject(port);
    const ctx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin, 'sessions.autoName': false, suggestNext: false } });
    const host = new FakeHost(ctx);
    const engine = new OpencodeEngine(ctx);
    const controller = new ChatController(new Map<EngineId, Engine>([['opencode', engine]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await host.until((s) => !s.loading && !!s.model, 60_000, 'opencode ready');
    await controller.handleMessage({ type: 'setApprovals', mode: 'auto' });
    cleanups.push(async () => {
      controller.dispose();
      await engine.dispose();
      await mock.close();
      await sleep(300);
      project.cleanup();
      ctx.cleanup();
    });
    const dir = realpathSync.native(project.dir);
    return { mock, host, controller, dir };
  }

  it('runs the check after each reply, sends the failure back, and ends when it passes', async () => {
    const { mock, host, controller, dir } = await setup();
    const fixed = path.join(dir, 'fixed.txt');
    const marker = `[[tool:write ${JSON.stringify({ filePath: fixed, content: 'ok\n' })}]]`;
    writeFileSync(path.join(dir, 'check.mjs'), `import { existsSync } from 'node:fs';\nif (existsSync(${JSON.stringify(fixed)})) { console.log('Tests  1 passed (1)'); process.exit(0); }\nconsole.log(' FAIL  refund.test.ts > applies VAT');\nconsole.log(${JSON.stringify(marker)});\nconsole.log('      Tests  1 failed | 0 passed (1)');\nprocess.exit(1);\n`);
    host.confirms.push(true);
    await controller.handleMessage({ type: 'workflow', action: { kind: 'goalStart', text: 'Make the refund tests pass', check: 'node check.mjs', maxRounds: 4, maxCost: 2 } });
    const done = await host.until((s) => !!s.workflow.goal && s.workflow.goal.status !== 'running', 120_000, 'the goal to end');
    const goal = done.workflow.goal!;
    expect(goal.status).toBe('reached');
    expect(goal.rounds.map((r) => [r.n, r.status, r.failing])).toEqual([
      [1, 'failed', 1],
      [2, 'passed', undefined],
    ]);
    expect(existsSync(fixed)).toBe(true);
    // Round 2 went through the normal send path: it is a user message of the session, with the output.
    const users = done.messages.filter((m) => m.role === 'user');
    expect(users).toHaveLength(2);
    expect(JSON.stringify(users[1].parts)).toContain('Round 2: `node check.mjs` still fails (exit code 1)');
    expect(mock.log.some((r) => JSON.stringify(r.body).includes('Round 2:'))).toBe(true);
    expect(goal.reason).toBe('`node check.mjs` passes.');
  });

  it('stops at the round limit, and asks before the first check only once per session', async () => {
    const { host, controller } = await setup();
    host.confirms.push(false);
    await controller.handleMessage({ type: 'workflow', action: { kind: 'goalStart', text: 'never passes', check: 'node -e "process.exit(3)"', maxRounds: 2, maxCost: 0 } });
    // Declined: nothing was sent and the goal goes back into the box.
    expect(host.view!.workflow.goal).toBeUndefined();
    expect(host.view!.messages).toEqual([]);
    expect(host.posted.some((m) => m.type === 'insertText' && m.text === '/goal never passes')).toBe(true);

    host.confirms.push(true);
    await controller.handleMessage({ type: 'workflow', action: { kind: 'goalStart', text: 'never passes', check: 'node -e "process.exit(3)"', maxRounds: 2, maxCost: 0 } });
    const ended = await host.until((s) => !!s.workflow.goal && s.workflow.goal.status !== 'running', 120_000, 'the round limit');
    expect(ended.workflow.goal).toMatchObject({ status: 'limit', reason: 'Stopped after 2 rounds: `node -e "process.exit(3)"` still fails.' });
    expect(ended.workflow.goal!.rounds.map((r) => [r.status, r.exitCode])).toEqual([
      ['failed', 3],
      ['failed', 3],
    ]);
    await host.until((s) => s.activity === 'idle', 30_000, 'idle');

    // The same session again: no second question. Stop ends it.
    const asked = host.confirms.length;
    host.confirms.push(false);
    await controller.handleMessage({ type: 'workflow', action: { kind: 'goalStart', text: 'again [[slow]]', check: 'node -e "process.exit(3)"', maxRounds: 5, maxCost: 0 } });
    expect(host.confirms.length).toBe(asked + 1);
    host.confirms.length = asked;
    expect(host.view!.workflow.goal?.status).toBe('running');
    expect(host.view!.workflow.goal?.rounds).toHaveLength(1);
    await controller.handleMessage({ type: 'workflow', action: { kind: 'goalStop' } });
    expect(host.view!.workflow.goal).toMatchObject({ status: 'stopped', reason: 'You stopped the goal.' });
    await host.until((s) => s.activity === 'idle', 30_000, 'the stopped reply');
    await sleep(500);
    expect(host.view!.workflow.goal!.rounds).toHaveLength(1);
  });
});
