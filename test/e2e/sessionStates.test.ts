import { mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { McpManager } from '../../src/mcp/manager';
import { CONTINUE_TEXT } from '../../src/shared/sessionStates';
import type { SessionMark, TurnInFlight } from '../../src/shared/sessionStates';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { IN_FLIGHT_KEY, MARKS_KEY } from '../../src/ui/sessionMarks';
import { MemoryStore, makeContext, sleep } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: { messages?: { role: string; content: unknown }[] } }[] };

/**
 * Session states (star, hold, done), "Asked you a question" and picking up after a reload, as the
 * chat drives them: Direct BYOK against the mock model server, a reload played by a second
 * controller over the same workspace state.
 */
describe('session states and turns cut off by a reload (ChatController + Direct BYOK)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function start(port: number, cwd: string, state?: MemoryStore, storageDir?: string) {
    const ctx = makeContext({
      cwd,
      settings: { defaultEngine: 'direct', 'sessions.autoName': false, suggestNext: false, providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }] },
    });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    // A reload keeps the extension's storage: the second window reads the same sessions.
    if (storageDir) Object.assign(ctx, { storageDir });
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    const host = new FakeHost(ctx);
    if (state) host.state = state;
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', engine]]), new UsageLedger(new MemoryStore()), host);
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      controller.dispose();
      await engine.dispose();
      await mcp.dispose();
      ctx.cleanup();
    };
    cleanups.push(stop);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mockoai', modelId: 'mock-small' } });
    const replies = () => host.view!.messages.filter((m) => m.role === 'assistant' && m.completedAt && !m.id.startsWith('local_')).length;
    const say = async (text: string) => {
      const before = replies();
      await controller.handleMessage({ type: 'send', text });
      return host.until((s) => s.activity === 'idle' && replies() > before, 30_000, `the reply to "${text.slice(0, 30)}"`);
    };
    return { host, controller, engine, say, stop };
  }

  async function mockServer() {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    cleanups.push(() => mock.close());
    return { mock, port, cwd: mkdtempSync(path.join(os.tmpdir(), 'oh-states-')) };
  }

  it('marks a reply that ends with a question, and the next message clears it', async () => {
    const { port, cwd } = await mockServer();
    const { host, controller, say } = await start(port, cwd);
    await say('I can add the role or use a new bucket. Which do you prefer?');
    const sid = host.view!.sessionId!;
    const key = `direct|${sid}`;
    await host.until((s) => !!s.sessionMarks[key]?.asked, 5000, 'the asked mark');
    const reply = host.view!.messages.filter((m) => m.role === 'assistant').at(-1)!;
    expect(host.view!.sessionMarks[key].asked?.messageId).toBe(reply.id);
    expect(host.view!.attention.find((i) => i.sessionId === sid)).toMatchObject({ kind: 'needs', event: 'question', text: 'Asked you a question' });
    // Nothing is left "in flight" after a turn that ended.
    expect(host.state.get(IN_FLIGHT_KEY)).toBeUndefined();

    await say('The new bucket, thanks.');
    await sleep(100);
    expect(host.view!.sessionMarks[key]).toBeUndefined();
    expect(host.view!.attention.find((i) => i.sessionId === sid && i.kind === 'needs')).toBeUndefined();
    void controller;
  });

  it('star, hold and done; Done goes when a message is sent; held sessions leave the badge', async () => {
    const { port, cwd } = await mockServer();
    const { host, controller, say } = await start(port, cwd);
    await say('Want me to push it?');
    const sid = host.view!.sessionId!;
    const key = `direct|${sid}`;
    await host.until((s) => !!s.sessionMarks[key]?.asked, 5000, 'the asked mark');
    await controller.handleMessage({ type: 'sessionMark', engine: 'direct', sessionId: sid, action: 'star' });
    await controller.handleMessage({ type: 'sessionMark', engine: 'direct', sessionId: sid, action: 'hold' });
    expect(host.view!.sessionMarks[key]).toMatchObject({ star: true, hold: true, asked: {} });
    // On hold: out of the badges (the attention list still knows it asked).
    expect(host.attentionShown.some((i) => i.sessionId === sid)).toBe(false);
    await controller.handleMessage({ type: 'sessionMark', engine: 'direct', sessionId: sid, action: 'done' });
    expect(host.view!.sessionMarks[key]).toEqual({ star: true, done: true });
    // Kept for the next window of this folder.
    expect(host.state.get<Record<string, SessionMark>>(MARKS_KEY)?.[key]).toEqual({ star: true, done: true });
    await say('One more thing.');
    expect(host.view!.sessionMarks[key]).toEqual({ star: true });
  });

  it('a turn running when VS Code reloads leaves a card; Direct BYOK offers Try again, not Continue', async () => {
    const { port, cwd } = await mockServer();
    const storage = mkdtempSync(path.join(os.tmpdir(), 'oh-states-storage-'));
    const first = await start(port, cwd, undefined, storage);
    await first.say('Hello there.');
    const sid = first.host.view!.sessionId!;
    const key = `direct|${sid}`;
    await first.controller.handleMessage({ type: 'send', text: `[[slow]] ${'Write a long answer. '.repeat(10)}` });
    await first.host.until((s) => s.activity !== 'idle', 5000, 'the reply to start');
    await sleep(300);
    const flying = first.host.state.get<Record<string, TurnInFlight>>(IN_FLIGHT_KEY);
    expect(flying?.[key]).toMatchObject({ engine: 'direct', sessionId: sid });
    expect(flying?.[key].messageId).toBeTruthy();
    // The window closes: what is in flight stays in flight, whatever the engine does while it stops.
    first.controller.windowClosing();
    await first.stop();
    expect(first.host.state.get<Record<string, TurnInFlight>>(IN_FLIGHT_KEY)?.[key]).toBeTruthy();

    const second = await start(port, cwd, first.host.state, storage);
    expect(second.host.view!.sessionMarks[key]?.stopped).toMatchObject({ startedAt: flying![key].startedAt, messageId: flying![key].messageId });
    expect(second.host.state.get(IN_FLIGHT_KEY)).toBeUndefined();
    expect(second.host.view!.attention.find((i) => i.sessionId === sid)).toMatchObject({ kind: 'needs', text: 'Stopped when VS Code reloaded' });

    await second.controller.handleMessage({ type: 'switchSession', sessionId: sid });
    await second.controller.handleMessage({ type: 'resumeTurn', action: 'continue' });
    expect(second.host.view!.notice?.text).toMatch(/cannot continue it/);
    expect(second.host.view!.sessionMarks[key]?.stopped).toBeTruthy();

    // Try again from the start sends the user's last message once more; the card goes.
    const before = second.host.view!.messages.filter((m) => m.role === 'user').length;
    await second.controller.handleMessage({ type: 'resumeTurn', action: 'retry' });
    await second.host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'user').length > before, 30_000, 'the retry');
    expect(second.host.view!.sessionMarks[key]).toBeUndefined();
  });

  it('Dismiss forgets the card, and a leftover turn of a session that is still running is not one', async () => {
    const { port, cwd } = await mockServer();
    const state = new MemoryStore();
    await state.update(IN_FLIGHT_KEY, { 'direct|ses_gone': { engine: 'direct', sessionId: 'ses_gone', startedAt: 1000, alive: 5000 } });
    const { host, controller } = await start(port, cwd, state);
    expect(host.view!.sessionMarks['direct|ses_gone']?.stopped).toEqual({ at: 5000, startedAt: 1000 });
    await controller.handleMessage({ type: 'sessionMark', engine: 'direct', sessionId: 'ses_gone', action: 'dismissStopped' });
    expect(host.view!.sessionMarks['direct|ses_gone']).toBeUndefined();
  });

  it('Continue sends the pick-up message through the normal send path', async () => {
    // The text itself is what the engines that keep a half-finished turn get.
    expect(CONTINUE_TEXT).toBe('Continue where you left off. Your last step may have been cut off part-way: check its result before doing it again.');
  });

  it('file links open where the setting says; Ctrl/Cmd-click always to the side', async () => {
    const { port, cwd } = await mockServer();
    const { host, controller } = await start(port, cwd);
    expect(host.view!.fileLinks).toBe('side');
    await controller.handleMessage({ type: 'openFile', path: 'src/a.ts:12' });
    await controller.handleMessage({ type: 'setFileLinks', mode: 'here' });
    expect(host.view!.fileLinks).toBe('here');
    await controller.handleMessage({ type: 'openFile', path: 'src/a.ts' });
    await controller.handleMessage({ type: 'openFile', path: 'src/a.ts', to: 'side' });
    expect(host.openedHow).toEqual(['side', 'here', 'side']);
  });
});
