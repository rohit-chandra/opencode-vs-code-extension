import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { truncate } from '../../src/core/slashCommands';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { McpManager } from '../../src/mcp/manager';
import type { ViewState } from '../../src/shared/protocol';
import { TITLE_INSTRUCTION } from '../../src/shared/sessionTitle';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, findBin, makeContext, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
import { makeOpencodeProject, makeOpencodeV2Project } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type TitleInfo = { text: string; model: string };
type Mock = {
  listen(): Promise<number>;
  close(): Promise<void>;
  log: { path: string; body: { model?: string; messages?: { role: string; content: unknown }[]; tools?: unknown[] } }[];
  titles: { own?: string | ((info: TitleInfo) => string | undefined); engine?: string | ((info: TitleInfo) => string | undefined); delayMs: number; fail: boolean; requests: ({ kind: 'own' | 'engine' } & TitleInfo)[] };
};

const INJECTED = '<browser_instruction># Claude in Chrome\nYou can drive the browser with the tools below.\n</browser_instruction>\n\n';
const titleOf = (v: ViewState, id = v.sessionId) => v.sessions.find((s) => s.id === id)?.title;
const own = (mock: Mock) => mock.titles.requests.filter((r) => r.kind === 'own');

/**
 * Automatic session names as the chat drives them: every action goes through the controller,
 * the model is the mock server, and the assertions are on what the history would show.
 */
describe('Session names (ChatController + Direct BYOK + mock model server)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function setup(settings: Record<string, unknown> = {}) {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const ctx = makeContext({ cwd: process.cwd(), settings: { defaultEngine: 'direct', providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, pricing: { 'mock-small': { input: 1, output: 2 } } }], ...settings } });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    const host = new FakeHost(ctx);
    const ledger = new UsageLedger(new MemoryStore());
    const start = async () => {
      const controller = new ChatController(new Map<EngineId, Engine>([['direct', engine]]), ledger, host);
      controller.namer.settleMs = 40;
      await controller.handleMessage({ type: 'ready' });
      await controller.activate();
      await controller.handleMessage({ type: 'setModel', model: { providerId: 'mockoai', modelId: 'mock-small' } });
      return controller;
    };
    const state = { controller: await start() };
    cleanups.push(async () => {
      state.controller.dispose();
      await engine.dispose();
      await mcp.dispose();
      await mock.close();
      ctx.cleanup();
    });
    /** Send a message and wait for its reply to be complete. */
    const say = async (text: string) => {
      const before = host.view!.messages.filter((m) => m.role === 'assistant' && m.completedAt).length;
      await state.controller.handleMessage({ type: 'send', text });
      return host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'assistant' && m.completedAt).length === before + 1, 30_000, `the reply to "${text.slice(0, 30)}"`);
    };
    /** Long enough for a name to have been asked for and set, had it been going to be. */
    const settle = () => sleep(600);
    return { mock, ctx, host, engine, ledger, state, say, settle, restart: async () => (state.controller.dispose(), (state.controller = await start())) };
  }

  it('names a new session with a title its own model wrote, after the first reply', async () => {
    const { mock, host, engine, say } = await setup();
    mock.titles.own = '"Hydrogen cars research and stats."';
    const first = await say(`${INJECTED}research **hydrogen cars** and give me the stats`);
    // Until the name arrives the session goes by the message, without what was injected ahead of it.
    expect(host.posted.some((m) => m.type === 'patch' && m.patch.sessions?.some((s) => s.title === 'research hydrogen cars and give me the stats'))).toBe(true);
    const v = await host.until((s) => titleOf(s) === 'Hydrogen cars research and stats', 10_000, 'the model-written name');
    expect(v.sessionId).toBe(first.sessionId);

    // One small request to the session's model: the instruction, the cleaned message and the start of the answer. No tools.
    expect(own(mock)).toHaveLength(1);
    expect(own(mock)[0].model).toBe('mock-small');
    expect(own(mock)[0].text.startsWith(TITLE_INSTRUCTION)).toBe(true);
    expect(own(mock)[0].text).toContain('User: research hydrogen cars and give me the stats\nAssistant: MOCK[mock-small]:');
    expect(own(mock)[0].text).not.toContain('browser_instruction');
    const request = mock.log.filter((l) => l.path === '/chat/completions').pop()!;
    expect(request.body.tools).toBeUndefined();
    expect(request.body.messages).toHaveLength(1);

    // Nothing of it is in the conversation or the history.
    expect(v.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect((await engine.getMessages(v.sessionId!)).map((m) => m.role)).toEqual(['user', 'assistant']);
    expect((await engine.listSessions()).map((s) => s.title)).toEqual(['Hydrogen cars research and stats']);
    expect(v.sessions).toHaveLength(1);

    // What the request used is counted under the session, once.
    const used = await host.until((s) => s.sessionUsage?.usage.input === 200, 5_000, 'usage of the title request');
    expect(used.sessionUsage).toMatchObject({ engine: 'direct', usage: { input: 200, output: 60, cacheRead: 40 } });
    expect(used.sessionUsage!.usage.cost).toBeGreaterThan(0);

    // The next message goes to the model without a trace of the title request.
    await say('and battery cars?');
    const next = mock.log.filter((l) => l.path === '/chat/completions').pop()!;
    expect(next.body.messages!.filter((m) => m.role !== 'system').map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(JSON.stringify(next.body.messages)).not.toContain('You name conversations');
  });

  it('names a session once: not after a later reply, and not after a reload', async () => {
    const { mock, host, say, settle, restart, state } = await setup();
    mock.titles.own = 'First name';
    await say('explain how fuel cells make electricity');
    await host.until((s) => titleOf(s) === 'First name', 10_000, 'the name');
    expect(state.controller.namer.watching('direct', host.view!.sessionId!)).toBe(false);

    mock.titles.own = 'Second name';
    await say('and how long does a stack last in years');
    await settle();
    expect(titleOf(host.view!)).toBe('First name');
    expect(own(mock)).toHaveLength(1);

    // A window reload: a new controller over the same storage opens the session again.
    const id = host.view!.sessionId!;
    await restart();
    await host.until((s) => s.sessionId === id && !s.loading, 10_000, 'the session after the reload');
    await say('what does a kilogram of hydrogen cost today');
    await settle();
    expect(titleOf(host.view!)).toBe('First name');
    expect(own(mock)).toHaveLength(1);
  });

  it('waits for the next reply when the first message is only a greeting', async () => {
    const { mock, host, say, settle, state } = await setup();
    mock.titles.own = 'Hydrogen versus battery cars';
    await say('yolo');
    await settle();
    expect(titleOf(host.view!)).toBe('yolo');
    expect(own(mock)).toHaveLength(0);
    expect(state.controller.namer.watching('direct', host.view!.sessionId!)).toBe(true);

    await say('compare hydrogen cars with battery cars');
    await host.until((s) => titleOf(s) === 'Hydrogen versus battery cars', 10_000, 'the name after the second reply');
    expect(own(mock)).toHaveLength(1);
    expect(own(mock)[0].text).toContain('User: yolo\nUser: compare hydrogen cars with battery cars\nAssistant: MOCK[mock-small]: compare hydrogen cars');
  });

  it('keeps waiting across a reload, and gives up after the third reply', async () => {
    const { mock, host, say, settle, restart, state } = await setup();
    await say('hi');
    await settle();
    const id = host.view!.sessionId!;
    await restart();
    await host.until((s) => s.sessionId === id && !s.loading, 10_000, 'the session after the reload');
    expect(state.controller.namer.watching('direct', id)).toBe(true);
    await say('hello there');
    await settle();
    expect(state.controller.namer.watching('direct', id)).toBe(true);
    await say('yo');
    await host.until(() => !state.controller.namer.watching('direct', id), 10_000, 'the naming to be given up');
    // Nothing better than what it had: the name stays, and no model was asked.
    expect(titleOf(host.view!)).toBe('hi');
    await say('now compare hydrogen cars with battery cars');
    await settle();
    expect(titleOf(host.view!)).toBe('hi');
    expect(own(mock)).toHaveLength(0);
  });

  it('never renames a session that already existed, or a fork', async () => {
    const { mock, host, engine, say, settle, state } = await setup();
    // A session from before: made and answered without this chat watching.
    const old = await engine.createSession();
    await engine.sendPrompt(old.id, { text: 'an older conversation about trains', attachments: [], model: { providerId: 'mockoai', modelId: 'mock-small' } });
    await sleep(600);
    await state.controller.handleMessage({ type: 'sessionsRefresh' });
    await state.controller.handleMessage({ type: 'switchSession', sessionId: old.id, engine: 'direct' });
    await host.until((s) => s.sessionId === old.id && s.messages.length === 2, 10_000, 'the older session');
    await say('which of them is the fastest in Europe');
    await settle();
    expect(titleOf(host.view!)).toBe('an older conversation about trains');

    await state.controller.handleMessage({ type: 'send', text: '/fork' });
    const fork = await host.until((s) => !!s.sessionId && s.sessionId !== old.id && s.messages.length === 4, 10_000, 'the fork');
    await say('and in Japan, which one is it there');
    await settle();
    expect(titleOf(host.view!, fork.sessionId)).toBe('an older conversation about trains (fork)');
    expect(titleOf(host.view!, old.id)).toBe('an older conversation about trains');
    expect(own(mock)).toHaveLength(0);
  });

  it('never renames a session the user has named', async () => {
    const { mock, host, say, settle, state } = await setup();
    // With /rename, while the session still waits for something to be named after.
    await say('hi');
    await state.controller.handleMessage({ type: 'send', text: '/rename My own name' });
    await host.until((s) => titleOf(s) === 'My own name', 5_000, 'the rename');
    await say('compare hydrogen cars with battery cars');
    await settle();
    expect(titleOf(host.view!)).toBe('My own name');

    // From the history list.
    await state.controller.handleMessage({ type: 'newSession' });
    await say('hello');
    const id = host.view!.sessionId!;
    await state.controller.handleMessage({ type: 'renameSession', sessionId: id, title: 'hello' });
    await say('compare trains with planes for short trips');
    await settle();
    expect(titleOf(host.view!, id)).toBe('hello');
    expect(own(mock)).toHaveLength(0);
  });

  it('lets the user\'s name win when they rename while the model is being asked', async () => {
    const { mock, host, say, state } = await setup();
    mock.titles.own = 'The model\'s name';
    mock.titles.delayMs = 1200;
    await say('compare hydrogen cars with battery cars');
    await host.until(() => own(mock).length === 1, 10_000, 'the title request');
    await state.controller.handleMessage({ type: 'renameSession', sessionId: host.view!.sessionId!, title: 'Mine' });
    await sleep(2000);
    expect(titleOf(host.view!)).toBe('Mine');
    expect(own(mock)).toHaveLength(1);
  });

  it('changes nothing when the setting is off', async () => {
    const { mock, host, say, settle, state } = await setup({ 'sessions.autoName': false });
    const text = `${INJECTED}research hydrogen cars and give me the stats`;
    await say(text);
    await settle();
    // As before the feature: the first 60 characters of the message as it was sent.
    expect(titleOf(host.view!)).toBe(truncate(text, 60));
    expect(titleOf(host.view!)).toMatch(/^<browser_instruction># Claude in Chrome/);
    expect(own(mock)).toHaveLength(0);
    expect(mock.log.filter((l) => l.path === '/chat/completions')).toHaveLength(1);
    expect(host.state.get('sessionNames')).toBeUndefined();
    expect(state.controller.namer.watching('direct', host.view!.sessionId!)).toBe(false);
  });

  it('uses the cleaned first line when the model call fails', async () => {
    const { mock, ctx, host, say } = await setup();
    mock.titles.fail = true;
    await say(`${INJECTED}please find the cheapest flights to Lisbon in March and compare them with the trains\nthanks`);
    await host.until((s) => titleOf(s) === 'Please find the cheapest flights to Lisbon in…', 10_000, 'the fallback name');
    expect(own(mock)).toHaveLength(1);
    expect(ctx.logs.some((l) => l.startsWith('warn Could not ask the model for a session name'))).toBe(true);
    // A failed title request is nobody's error message.
    expect(host.view!.notice?.level).not.toBe('error');
    expect(host.errors).toEqual([]);
  });

  it('uses the cleaned first line when the model does not answer in time', async () => {
    const { mock, ctx, host, say, settle, state } = await setup();
    mock.titles.own = 'Too late';
    mock.titles.delayMs = 2500;
    state.controller.namer.timeoutMs = 300;
    await say('please find the cheapest flights to Lisbon in March and compare them with the trains');
    await host.until((s) => titleOf(s) === 'Please find the cheapest flights to Lisbon in…', 10_000, 'the fallback name');
    expect(ctx.logs.some((l) => /warn Could not ask the model for a session name \(no answer after/.test(l))).toBe(true);
    await sleep(2500);
    await settle();
    expect(titleOf(host.view!)).toBe('Please find the cheapest flights to Lisbon in…');
  });

  it('uses the cleaned first line when the model\'s answer is not a name', async () => {
    const { mock, host, say } = await setup();
    mock.titles.own = 'I\'m sorry, but I can\'t help with naming this conversation.';
    await say('show me how to **profile** a `node` process\nwith the built-in inspector, step by step please');
    expect(titleOf(host.view!)).toBe('show me how to profile a node process with the built-in ins…');
    await host.until((s) => titleOf(s) === 'Show me how to profile a node process', 10_000, 'the fallback name');
    expect(own(mock)).toHaveLength(1);
  });

  it('does not delay the reply, and drops the request when the next message is sent meanwhile', async () => {
    const { mock, host, say, state } = await setup();
    mock.titles.own = 'Hydrogen cars and their range';
    // Long enough that the second message always starts before this answer arrives, also on a
    // slow Windows runner (1.5 s was not: the name landed first and the test failed there).
    mock.titles.delayMs = 6000;
    await say('how far does a hydrogen car drive on one tank');
    // The reply is complete and the chat is free while the name has not even been asked for yet.
    expect(host.view!.activity).toBe('idle');
    expect(titleOf(host.view!)).toBe('how far does a hydrogen car drive on one tank');
    await host.until(() => own(mock).length === 1, 10_000, 'the title request');
    expect(host.view!.activity).toBe('idle');
    expect(titleOf(host.view!)).toBe('how far does a hydrogen car drive on one tank');

    // The next turn starts while the model is still being asked: the request is dropped, not applied.
    await say('and how long does it take to fill it up');
    expect(titleOf(host.view!)).toBe('how far does a hydrogen car drive on one tank');
    // After that turn it is asked again, now with both messages.
    await host.until((s) => titleOf(s) === 'Hydrogen cars and their range', 20_000, 'the name after the second reply');
    expect(own(mock)).toHaveLength(2);
    expect(own(mock)[1].text).toContain('User: and how long does it take to fill it up');
    expect(state.controller.namer.watching('direct', host.view!.sessionId!)).toBe(false);
  });

  it('names the session it belongs to when another one is on screen by then', async () => {
    const { mock, host, say, state } = await setup();
    mock.titles.own = 'Fuel cell basics';
    mock.titles.delayMs = 700;
    const first = (await say('explain how fuel cells make electricity')).sessionId!;
    await state.controller.handleMessage({ type: 'newSession' });
    expect(host.view!.sessionId).toBeUndefined();
    await host.until((s) => titleOf(s, first) === 'Fuel cell basics', 10_000, 'the name of the session left behind');
    expect(host.view!.sessionId).toBeUndefined();
  });
});

const opencodeBin = await findBin('opencode', 'OPENCODE_BIN');
const opencode2Bin = process.env.OPENCODE2_BIN ? await findBin('opencode2', 'OPENCODE2_BIN') : undefined;

/** The same against the real opencode server, which names its sessions itself. */
for (const [label, bin, makeProject] of [
  ['OpenCode 1', opencodeBin, makeOpencodeProject],
  ['OpenCode 2', opencode2Bin, makeOpencodeV2Project],
] as const) {
  describe.skipIf(!bin)(`Session names with the real opencode server (${label})`, () => {
    let cleanups: (() => Promise<void> | void)[] = [];
    afterEach(async () => {
      for (const c of cleanups.reverse()) await c();
      cleanups = [];
    });

    async function setup() {
      const mock: Mock = createMockLlm();
      const project = makeProject(await mock.listen());
      const ctx: TestContext = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin } });
      const host = new FakeHost(ctx);
      const engine = new OpencodeEngine(ctx);
      const controller = new ChatController(new Map<EngineId, Engine>([['opencode', engine]]), new UsageLedger(new MemoryStore()), host);
      controller.namer.settleMs = 300;
      cleanups.push(async () => {
        controller.dispose();
        await engine.dispose();
        await mock.close();
        await sleep(300);
        project.cleanup();
        ctx.cleanup();
      });
      await controller.handleMessage({ type: 'ready' });
      await controller.activate();
      await host.until((s) => !s.loading && !!s.model, 60_000, 'the catalog');
      const say = async (text: string) => {
        const before = host.view!.messages.filter((m) => m.role === 'assistant' && m.completedAt).length;
        await controller.handleMessage({ type: 'send', text });
        return host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'assistant' && m.completedAt).length === before + 1, 60_000, `the reply to "${text}"`);
      };
      return { mock, host, engine, controller, say };
    }

    it('keeps the name opencode wrote itself', async () => {
      const { mock, host, controller, say } = await setup();
      mock.titles.engine = 'Fuel cell basics';
      await say('explain how fuel cells make electricity');
      const v = await host.until((s) => titleOf(s) === 'Fuel cell basics', 20_000, 'opencode\'s own name');
      await host.until(() => !controller.namer.watching('opencode', v.sessionId!), 10_000, 'the session to count as named');
      await sleep(800);
      expect(titleOf(host.view!)).toBe('Fuel cell basics');
      expect(own(mock)).toHaveLength(0);
    });

    it('asks the model when opencode\'s own name is only the first message, and leaves nothing behind', async () => {
      const { mock, host, engine, controller, say } = await setup();
      // What opencode's naming makes of a message like this one.
      mock.titles.engine = 'YOLO';
      mock.titles.own = 'Hydrogen versus battery cars';
      await say('yolo');
      const v = await host.until((s) => titleOf(s) === 'YOLO', 20_000, 'opencode\'s own name');
      await sleep(1200);
      expect(own(mock)).toHaveLength(0);
      expect(controller.namer.watching('opencode', v.sessionId!)).toBe(true);

      await say('compare hydrogen cars with battery cars');
      await host.until((s) => titleOf(s) === 'Hydrogen versus battery cars', 30_000, 'the model-written name');
      expect(own(mock)).toHaveLength(1);
      expect(own(mock)[0].model).toBe('mock-small');
      expect(own(mock)[0].text).toContain('User: yolo\nUser: compare hydrogen cars with battery cars');
      await sleep(800);

      // The conversation, the history and the server's own list are as they were, apart from the name.
      expect(host.view!.messages.filter((m) => !m.id.startsWith('local_')).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect((await engine.getMessages(v.sessionId!)).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect(host.view!.sessions.map((s) => s.title)).toEqual(['Hydrogen versus battery cars']);
      expect((await engine.listSessions()).map((s) => s.title)).toEqual(['Hydrogen versus battery cars']);
      expect(((await engine.listAllSessions?.()) ?? []).map((s) => s.title)).toEqual(['Hydrogen versus battery cars']);
      expect(host.view!.notice?.level).not.toBe('error');
    });
  });
}
