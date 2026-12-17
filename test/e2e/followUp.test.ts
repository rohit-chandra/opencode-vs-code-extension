import { mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { McpManager } from '../../src/mcp/manager';
import type { McpServerConfig } from '../../src/mcp/manager';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, makeContext, sleep } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = {
  listen(): Promise<number>;
  close(): Promise<void>;
  log: { path: string; body: { messages?: { role: string; content: unknown }[]; system?: unknown } }[];
  nextTasks: { reply: string | undefined; requests: { text: string; model: string }[] };
};

const FIXTURE_PDF = path.join(__dirname, '../fixtures/vat-rules.pdf');

/**
 * "Suggested next" and the + menu's terminal, GitHub and PDF context, as the chat drives them:
 * every action goes through the controller, the model is the mock server (Direct BYOK, with the
 * mock MCP server for tool calls), and the assertions are on what the webview would show.
 */
describe('Suggested next and more context (ChatController + Direct BYOK)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function setup(settings: Record<string, unknown> = {}, providerType: 'openai-compatible' | 'anthropic' = 'openai-compatible') {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'oh-next-project-'));
    const provider = providerType === 'anthropic' ? { id: 'mockant', name: 'Mock Anthropic', type: 'anthropic', baseUrl: `http://127.0.0.1:${port}`, models: ['mock-small'] } : { id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` };
    const ctx = makeContext({
      cwd,
      settings: {
        defaultEngine: 'direct',
        approvals: 'auto',
        'sessions.autoName': false,
        providers: [provider],
        'mcp.servers': { mockmcp: { command: process.execPath, args: [path.join(__dirname, '../fixtures/mock-mcp.mjs')] } } as Record<string, McpServerConfig>,
        ...settings,
      },
    });
    await ctx.secrets.set(secretKeyFor(provider.id), 'k');
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ctx.settings['mcp.servers'] as Record<string, McpServerConfig>, writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    const host = new FakeHost(ctx);
    const ledger = new UsageLedger(new MemoryStore());
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', engine]]), ledger, host);
    controller.nextTasks.settleMs = 30;
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await controller.handleMessage({ type: 'setModel', model: { providerId: provider.id, modelId: 'mock-small' } });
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
      return host.until((s) => s.activity === 'idle' && replies() > before, 30_000, `the reply to "${text.slice(0, 30)}"`);
    };
    return { mock, ctx, host, controller, ledger, cwd, say };
  }

  // The mock answers a tool call with "TOOL_RESULT: <what the tool returned>": the echo tool makes that the answer.
  const workTurn = (answer: string) => `Fix the refund rounding [[tool:mockmcp__echo ${JSON.stringify({ text: answer })}]]`;

  it('suggests one next task after a turn that did work and left something undone; Here sends it', async () => {
    const { mock, host, controller, ledger, say } = await setup();
    await say(workTurn("Fixed. I didn't touch the invoice export: it still rounds per line."));
    const v = await host.until((s) => !!s.suggestion, 10_000, 'the suggestion');
    const last = v.messages.filter((m) => m.role === 'assistant' && !m.id.startsWith('local_')).at(-1)!;
    expect(v.suggestion).toMatchObject({ text: 'Fix the same rounding in the CSV invoice export', afterId: last.id, sessionId: v.sessionId, engine: 'direct', source: 'request' });
    // One small request, with the user's words and the answer, counted under the session.
    expect(mock.nextTasks.requests).toHaveLength(1);
    expect(mock.nextTasks.requests[0].text).toContain('<request>\nFix the refund rounding');
    expect(mock.nextTasks.requests[0].text).toContain("I didn't touch the invoice export");
    expect(ledger.sessionUsage('direct', v.sessionId!)).toBeDefined();
    // The request is not part of the conversation.
    const own = v.messages.filter((m) => !m.id.startsWith('local_'));
    expect(own.some((m) => m.parts.some((p) => p.type === 'text' && p.text.includes('You suggest the next task')))).toBe(false);

    // "Here": the task is the next message of this session; the card goes.
    const session = v.sessionId;
    await controller.handleMessage({ type: 'suggestion', id: v.suggestion!.id, action: 'here' });
    const after = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text === 'Fix the same rounding in the CSV invoice export')), 20_000, 'the task sent here');
    expect(after.sessionId).toBe(session);
    // That turn did no work: no new suggestion and no new request.
    await sleep(300);
    expect(host.view!.suggestion).toBeUndefined();
    expect(mock.nextTasks.requests).toHaveLength(1);
  });

  it('Start in new session opens a new session whose first message is the task with a short summary', async () => {
    const { host, controller, say } = await setup();
    await say(workTurn('Done. The same bug is still in export.ts; worth fixing separately.'));
    const v = await host.until((s) => !!s.suggestion, 10_000, 'the suggestion');
    const first = v.sessionId;
    await controller.handleMessage({ type: 'suggestion', id: v.suggestion!.id, action: 'new' });
    const after = await host.until((s) => !!s.sessionId && s.sessionId !== first && s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant'), 20_000, 'the new session');
    const user = after.messages.find((m) => m.role === 'user')!;
    const text = user.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(text.split('\n')[0]).toBe('Fix the same rounding in the CSV invoice export');
    expect(text).toContain('Context from the earlier session');
    expect(text).toContain('- I asked: Fix the refund rounding');
    expect(text).toContain("- The agent's answer: TOOL_RESULT: echo:Done. The same bug is still in export.ts");
    expect(after.model).toEqual({ providerId: 'mockoai', modelId: 'mock-small' });
  });

  it('asks nothing for a turn without tool calls, an answer that leaves nothing, a NONE, or with the setting off', async () => {
    const { mock, host, controller, say, ctx } = await setup();
    await say("Just talk. I didn't touch anything.");
    await say(workTurn('Fixed. All 42 tests pass.'));
    await sleep(300);
    expect(mock.nextTasks.requests).toHaveLength(0);
    expect(host.view!.suggestion).toBeUndefined();

    mock.nextTasks.reply = 'NONE';
    await say(workTurn("Fixed, but I didn't touch the export."));
    await host.until(() => mock.nextTasks.requests.length === 1, 10_000, 'the request');
    await sleep(300);
    expect(host.view!.suggestion).toBeUndefined();

    ctx.settings.suggestNext = false;
    mock.nextTasks.reply = undefined;
    await say(workTurn("Fixed, but I didn't touch the export."));
    await sleep(300);
    expect(mock.nextTasks.requests).toHaveLength(1);
    expect(host.view!.suggestion).toBeUndefined();
    void controller;
  });

  it('Dismiss removes the card, and a new turn drops it', async () => {
    const { host, controller, say } = await setup();
    await say(workTurn("Fixed. I didn't touch the invoice export."));
    const v = await host.until((s) => !!s.suggestion, 10_000, 'the suggestion');
    await controller.handleMessage({ type: 'suggestion', id: v.suggestion!.id, action: 'dismiss' });
    expect(host.view!.suggestion).toBeUndefined();
    await say(workTurn("Again. I didn't touch the invoice export."));
    await host.until((s) => !!s.suggestion, 10_000, 'the second suggestion');
    // Typing and sending anything else starts a turn: the card goes at once.
    await controller.handleMessage({ type: 'send', text: 'something else' });
    expect(host.view!.suggestion).toBeUndefined();
    await host.until((s) => s.activity === 'idle', 20_000, 'the reply');
  });

  it('adds terminal output, a terminal selection and a PDF as chips, and sends their text with the next message', async () => {
    const { mock, host, controller, say } = await setup();
    // No terminal command yet: a plain note, no chip.
    host.terminalProblem = 'No terminal is open. Run the command in VS Code\'s terminal, then add its output.';
    await controller.handleMessage({ type: 'addContext', kind: 'terminalOutput' });
    expect(host.view!.notice?.text).toContain('No terminal is open');
    expect(host.view!.attachments).toHaveLength(0);

    host.terminalRun = { terminal: 'zsh', command: 'npm run build', cwd: '/w', exitCode: 2, output: 'compiling\r\n\x1b[31merror TS2304: Cannot find name foo\x1b[0m\r\n', startedAt: 0, endedAt: 1200 };
    await controller.handleMessage({ type: 'addContext', kind: 'terminalOutput' });
    host.terminalSelected = { text: 'selected line', terminal: 'bash' };
    await controller.handleMessage({ type: 'addContext', kind: 'terminalSelection' });
    host.filesToPick = [FIXTURE_PDF];
    await controller.handleMessage({ type: 'addContext', kind: 'pdf' });
    expect(host.pickOptions).toMatchObject({ filters: { PDF: ['pdf'] }, many: false });
    // The same output twice is one chip.
    await controller.handleMessage({ type: 'addContext', kind: 'terminalOutput' });

    const chips = host.view!.attachments;
    expect(chips.map((a) => [a.context, a.label])).toEqual([
      ['terminal', 'npm run build · exit 2 · 2 lines'],
      ['terminal', 'bash selection · 1 line'],
      ['pdf', 'vat-rules.pdf · 2 pages'],
    ]);

    await say('Fix the build');
    const body = JSON.stringify(mock.log.filter((r) => r.path.includes('chat/completions')).at(-1)!.body.messages);
    expect(body).toContain('error TS2304: Cannot find name foo');
    expect(body).not.toContain('\\u001b[31m');
    expect(body).toContain('selected line');
    expect(body).toContain('--- Page 2 ---\\nPage two: invoices round per line.');
    expect(host.view!.attachments).toHaveLength(0);
  });

  it('sends a PDF whole to an Anthropic model', async () => {
    const { mock, host, controller, say } = await setup({}, 'anthropic');
    host.filesToPick = [FIXTURE_PDF];
    await controller.handleMessage({ type: 'addContext', kind: 'pdf' });
    await say('What do the VAT rules say?');
    const req = mock.log.filter((r) => r.path.includes('/messages')).at(-1)!.body.messages!;
    const content = req.find((m) => m.role === 'user')!.content as { type: string; source?: { media_type: string; data: string }; text?: string }[];
    const doc = content.find((c) => c.type === 'document');
    expect(doc?.source?.media_type).toBe('application/pdf');
    expect(Buffer.from(doc!.source!.data, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
    // Its text is not sent a second time.
    expect(JSON.stringify(content)).not.toContain('--- Page 1 ---');
  });

  it('says plainly what is wrong with a GitHub reference that is not one', async () => {
    const { host, controller } = await setup();
    host.inputs.push('hello');
    await controller.handleMessage({ type: 'addContext', kind: 'github' });
    expect(host.view!.notice?.text).toContain('That is not a GitHub issue or pull request');
    expect(host.view!.attachments).toHaveLength(0);
    // Nothing was asked of GitHub.
    expect(host.githubAsked).toEqual([]);
  });
});
