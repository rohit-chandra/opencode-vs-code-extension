import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { McpManager } from '../../src/mcp/manager';
import type { HostToWebview } from '../../src/shared/protocol';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, makeContext, sleep } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: { messages?: { role: string; content: unknown }[] } }[] };

/**
 * `!` commands, side questions and keeping the computer awake, as the chat drives them: every
 * action goes through the controller, the model is the mock server (Direct BYOK), and the
 * assertions are on what the webview would show.
 */
describe('! commands, side questions, keep awake (ChatController + Direct BYOK)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function setup(settings: Record<string, unknown> = {}) {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'oh-shell-project-'));
    const ctx = makeContext({ cwd, settings: { defaultEngine: 'direct', 'sessions.autoName': false, providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }], ...settings } });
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
    const say = async (text: string) => {
      const before = host.view!.messages.filter((m) => m.role === 'assistant' && m.completedAt && !m.id.startsWith('local_')).length;
      await controller.handleMessage({ type: 'send', text });
      return host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'assistant' && m.completedAt && !m.id.startsWith('local_')).length === before + 1, 30_000, `the reply to "${text.slice(0, 30)}"`);
    };
    return { mock, ctx, host, controller, cwd, say };
  }

  it('runs a ! command in the project folder, shows a card, and never sends it to the model', async () => {
    const { mock, host, controller, cwd } = await setup();
    const requests = mock.log.length;
    const cmd = process.platform === 'win32' ? 'echo hello from the shell' : 'echo hello from the shell; for i in 1 2 3; do echo same; done; echo "Error: boom" >&2; exit 2';
    await controller.handleMessage({ type: 'send', text: `!${cmd}` });
    const v = await host.until((s) => s.messages.some((m) => m.shell && m.shell.status !== 'running'), 15_000, 'the command to end');
    const run = v.messages.find((m) => m.shell)!.shell!;
    expect(run.command).toBe(cmd);
    expect(run.cwd).toBe(cwd);
    expect(run.preview.map((l) => l.text)).toContain('hello from the shell');
    if (process.platform !== 'win32') {
      expect(run.status).toBe('failed');
      expect(run.exitCode).toBe(2);
      expect(run.preview.some((l) => l.text === '… same line ×3')).toBe(true);
      expect(run.preview.some((l) => l.kind === 'error' && l.text === 'Error: boom')).toBe(true);
    }
    expect(run.logPath && readFileSync(run.logPath, 'utf8')).toContain('hello from the shell');
    expect(run.tokens).toBeGreaterThan(0);
    // Nothing reached the model, and no session was started for it.
    expect(mock.log.length).toBe(requests);
    expect(v.activity).toBe('idle');

    // Send to agent: the output becomes an attachment of the next message.
    await controller.handleMessage({ type: 'shellSend', id: run.id });
    const withOutput = await host.until((s) => s.attachments.length === 1, 5000, 'the output attachment');
    expect(withOutput.attachments[0].name).toBe(`! ${cmd.length > 40 ? `${cmd.slice(0, 39)}…` : cmd} (output)`);
    expect(withOutput.attachments[0].text).toContain('hello from the shell');
    expect(withOutput.messages.find((m) => m.id === run.id)?.shell?.sent).toBe(true);
  });

  it('sends \\! as a message with a plain !', async () => {
    const { host, say } = await setup();
    const v = await say('\\!important: keep this');
    expect(v.messages.some((m) => m.shell)).toBe(false);
    const user = v.messages.find((m) => m.role === 'user');
    expect(user?.parts.find((p) => p.type === 'text')).toMatchObject({ text: '!important: keep this' });
    expect(host.view!.messages.some((m) => m.shell)).toBe(false);
  });

  it('stops a running command', async () => {
    if (process.platform === 'win32') return;
    const { host, controller } = await setup();
    await controller.handleMessage({ type: 'send', text: '!echo started; sleep 30' });
    const running = await host.until((s) => s.messages.some((m) => m.shell?.status === 'running' && m.shell.preview.length > 0), 10_000, 'the command to start');
    await controller.handleMessage({ type: 'shellStop', id: running.messages.find((m) => m.shell)!.id });
    const v = await host.until((s) => s.messages.some((m) => m.shell?.status === 'stopped'), 10_000, 'the command to stop');
    expect(v.messages.find((m) => m.shell)!.shell!.preview.map((l) => l.text)).toContain('started');
  });

  it('answers a side question from a copy of the conversation without adding to it', async () => {
    const { mock, host, controller, say } = await setup();
    await say('Split the invoice tests by tax rule');
    const before = host.view!.messages.map((m) => m.id);
    const answers: HostToWebview[] = [];
    const seen = host.posted.length;
    await controller.handleMessage({ type: 'aside', requestId: 7, text: 'What does sharding do?', quote: "vitest's shard option" });
    for (let i = 0; i < 100 && !answers.length; i++) {
      answers.push(...host.posted.slice(seen).filter((m) => m.type === 'asideAnswer'));
      if (!answers.length) await sleep(50);
    }
    const answer = answers[0] as Extract<HostToWebview, { type: 'asideAnswer' }>;
    expect(answer.error).toBeUndefined();
    expect(answer.requestId).toBe(7);
    expect(answer.branched).toBe(false);
    expect(answer.text).toContain('Side question:');
    // The request carried the conversation, the quote and the question.
    const last = mock.log[mock.log.length - 1].body;
    const sent = JSON.stringify(last.messages);
    expect(sent).toContain('Split the invoice tests by tax rule');
    expect(sent).toContain("> vitest's shard option");
    // The conversation is as it was.
    await sleep(200);
    expect(host.view!.messages.map((m) => m.id)).toEqual(before);
  });

  it('refuses a side question before there is a conversation', async () => {
    const { host, controller } = await setup();
    const seen = host.posted.length;
    await controller.handleMessage({ type: 'aside', requestId: 1, text: 'anything?' });
    const answer = host.posted.slice(seen).find((m) => m.type === 'asideAnswer') as Extract<HostToWebview, { type: 'asideAnswer' }> | undefined;
    expect(answer?.error).toMatch(/no conversation/i);
  });

  it('keeps the setting for keeping the computer awake, and says when it cannot', async () => {
    const { host, controller, ctx } = await setup({ 'keepAwake.mode': 'always' });
    expect(host.view!.keepAwake).toMatchObject({ mode: 'always', hours: 3, screen: false, holding: false });
    await controller.handleMessage({ type: 'setKeepAwake', hours: 8, screen: true });
    expect(ctx.settings['keepAwake.hours']).toBe(8);
    expect(ctx.settings['keepAwake.screen']).toBe(true);
    // The test host has no system tool: a running command asks to hold, and the chat says it could not.
    if (process.platform !== 'win32') {
      await controller.handleMessage({ type: 'send', text: '!sleep 1' });
      const v = await host.until((s) => !!s.keepAwake.note, 5000, 'the keep-awake note');
      expect(v.keepAwake.holding).toBe(false);
      expect(v.keepAwake.note).toMatch(/not possible/);
      await host.until((s) => s.keepAwake.note === undefined, 10_000, 'the note to go once the command ended');
    }
    expect(host.awakeText).toBeUndefined();
  });
});
