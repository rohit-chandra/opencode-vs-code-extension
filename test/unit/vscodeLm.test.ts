import { ATTRIBUTION_INSTRUCTION } from '../../src/shared/gitAttribution';
import { describe, expect, it } from 'vitest';
import { copilotListPrice, copilotPriceRows } from '../../src/core/copilotPrices';
import { VscodeLmEngine } from '../../src/engines/vscodeLm/engine';
import type { LmApi } from '../../src/engines/vscodeLm/engine';
import type { McpManager, McpTool } from '../../src/mcp/manager';
import * as path from 'node:path';
import { multiAttachments } from '../helpers/attachments';
import { makeContext, record } from '../helpers/context';

/* A stand-in for the `vscode.lm` API surface the engine uses (GitHub Copilot models in real life). */
class TextPart {
  constructor(public value: string) {}
}
class ToolCallPart {
  constructor(public callId: string, public name: string, public input: object) {}
}
class ToolResultPart {
  constructor(public callId: string, public content: unknown[]) {}
}
const Message = {
  User: (content: unknown) => ({ role: 'user', content }),
  Assistant: (content: unknown) => ({ role: 'assistant', content }),
};
class TokenSource {
  cancelled = false;
  token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  cancel() {
    this.cancelled = true;
  }
  dispose() {}
}

interface FakeModel {
  vendor: string;
  id: string;
  name: string;
  family: string;
  maxInputTokens: number;
  requests: { messages: { role: string; content: unknown }[]; options: { tools?: { name: string }[]; justification?: string } }[];
  sendRequest(messages: { role: string; content: unknown }[], options: { tools?: { name: string }[] }): Promise<{ stream: AsyncIterable<unknown> }>;
  countTokens(text: string): Promise<number>;
}

function fakeModel(script: (call: number) => unknown[]): FakeModel {
  const model: FakeModel = {
    vendor: 'copilot',
    id: 'gpt-x',
    name: 'GPT X',
    family: 'gpt',
    maxInputTokens: 128000,
    requests: [],
    async sendRequest(messages, options) {
      model.requests.push({ messages, options });
      const parts = script(model.requests.length);
      return {
        stream: (async function* () {
          for (const p of parts) yield p;
        })(),
      };
    },
    countTokens: async (text) => Math.ceil(text.length / 4),
  };
  return model;
}

function makeEngine(models: FakeModel[], tools: McpTool[] = [], calls: unknown[] = []) {
  const ctx = makeContext({ cwd: '/work/app', settings: { systemPrompt: 'Prefer TypeScript.' } });
  const lm = {
    lm: { selectChatModels: async (sel: { vendor?: string; id?: string }) => models.filter((m) => (!sel.vendor || m.vendor === sel.vendor) && (!sel.id || m.id === sel.id)), onDidChangeChatModels: () => ({ dispose() {} }) },
    LanguageModelChatMessage: Message,
    LanguageModelTextPart: TextPart,
    LanguageModelToolCallPart: ToolCallPart,
    LanguageModelToolResultPart: ToolResultPart,
    CancellationTokenSource: TokenSource,
  } as unknown as LmApi;
  const mcp = {
    onDidChange: () => ({ dispose() {} }),
    sync: async () => undefined,
    list: () => [{ name: 'srv', status: 'connected', enabled: true, canToggle: true }],
    tools: async () => tools,
    call: async (tool: McpTool, args: unknown) => {
      calls.push({ tool: tool.name, args });
      return { text: 'tool says 42', isError: false };
    },
    setEnabled: async () => undefined,
  } as unknown as McpManager;
  return { ctx, engine: new VscodeLmEngine(ctx, lm, mcp) };
}

describe('VS Code LM engine (Copilot path) with a fake vscode.lm', () => {
  it('is unavailable without models and says how to get them', async () => {
    const { engine, ctx } = makeEngine([]);
    const status = await engine.start();
    expect(status.state).toBe('unavailable');
    expect(status.detail).toMatch(/GitHub Copilot Chat/);
    ctx.cleanup();
  });

  it('asks the model for a session name in a request of its own, without tools, and keeps nothing of it', async () => {
    const model = fakeModel(() => [new TextPart('Hydrogen cars '), new TextPart('research')]);
    const { engine, ctx } = makeEngine([model], [{ name: 'srv__lookup', server: 'srv', tool: 'lookup', description: 'Look up', inputSchema: { type: 'object' } }]);
    await engine.start();
    const session = await engine.createSession();
    const rec = record(engine);
    const suggestion = await engine.suggestTitle(session.id, { model: { providerId: 'copilot', modelId: 'gpt-x' }, text: 'You name conversations. Title for: hydrogen cars' });
    // No usage in the response: nothing is counted for a request this small.
    expect(suggestion).toEqual({ text: 'Hydrogen cars research', usage: undefined });
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0].messages).toEqual([{ role: 'user', content: 'You name conversations. Title for: hydrogen cars' }]);
    expect(model.requests[0].options.tools).toBeUndefined();
    expect(model.requests[0].options.justification).toMatch(/name for this chat session/);
    expect(rec.events).toEqual([]);
    expect(await engine.getMessages(session.id)).toEqual([]);
    expect((await engine.listSessions()).map((s) => s.title)).toEqual(['New session']);
    // A model that is gone, or none at all, cannot be asked.
    expect(await engine.suggestTitle(session.id, { model: { providerId: 'copilot', modelId: 'gone' }, text: 'x' })).toBeUndefined();
    expect(await engine.suggestTitle(session.id, { text: 'x' })).toBeUndefined();
    ctx.cleanup();
  });

  it('counts what Copilot reports for a title request', async () => {
    const usage = { mimeType: 'usage', data: new TextEncoder().encode(JSON.stringify({ prompt_tokens: 90, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 10 }, copilot_usage: { total_nano_aiu: 2_000_000 } })) };
    const { engine, ctx } = makeEngine([fakeModel(() => [new TextPart('Hydrogen cars'), usage])]);
    await engine.start();
    const suggestion = await engine.suggestTitle('any', { model: { providerId: 'copilot', modelId: 'gpt-x' }, text: 'x' });
    expect(suggestion!.text).toBe('Hydrogen cars');
    expect(suggestion!.usage).toMatchObject({ input: 80, output: 8, cacheRead: 10 });
    expect(suggestion!.usage!.cost).toBeGreaterThan(0);
    ctx.cleanup();
  });

  it('lists models grouped by vendor', async () => {
    const { engine, ctx } = makeEngine([fakeModel(() => []), { ...fakeModel(() => []), vendor: 'opencodego', id: 'kimi', name: 'Kimi' }]);
    expect((await engine.start()).state).toBe('ready');
    expect((await engine.listProviders()).map((p) => [p.id, p.name, p.models.map((m) => m.modelId)])).toEqual([
      ['copilot', 'GitHub Copilot', ['gpt-x']],
      ['opencodego', 'opencodego', ['kimi']],
    ]);
    expect(await engine.defaultModel()).toEqual({ providerId: 'copilot', modelId: 'gpt-x' });
    ctx.cleanup();
  });

  it('streams a reply, keeps history and estimates usage with the model tokenizer', async () => {
    const model = fakeModel((n) => [new TextPart(n === 1 ? 'Hello ' : 'Again'), new TextPart(n === 1 ? 'there' : '')]);
    const { engine, ctx } = makeEngine([model]);
    await engine.start();
    const rec = record(engine);
    const session = await engine.createSession();
    const ref = { providerId: 'copilot', modelId: 'gpt-x' };
    await engine.sendPrompt(session.id, { text: 'first question', attachments: [], model: ref });
    await rec.waitIdle(session.id);
    await engine.sendPrompt(session.id, { text: 'second question', attachments: [], model: ref });
    await rec.waitIdle(session.id);

    const messages = rec.messages(session.id);
    expect(messages[1].parts).toMatchObject([{ type: 'text', text: 'Hello there' }]);
    expect(messages[1].usage!.input).toBeGreaterThan(0);
    expect(messages[1].usage!.output).toBe(Math.ceil('Hello there'.length / 4));
    // System instructions go first as a user message (the LM API has no system role), then the history.
    const second = model.requests[1].messages;
    expect(second.map((m) => m.role)).toEqual(['user', 'user', 'assistant', 'user']);
    expect(String(second[0].content)).toContain('Prefer TypeScript.');
    expect(String(second[0].content)).toContain('Workspace folder: /work/app');
    // No AI co-author by default (`opencodeHub.git.aiAttribution`).
    expect(String(second[0].content)).toContain(ATTRIBUTION_INSTRUCTION);
    expect(model.requests[0].options.justification).toMatch(/OpenHub/);
    // No MCP servers: the only tool offered is the one for asking you questions.
    expect(model.requests[0].options.tools!.map((t) => t.name)).toEqual(['ask_user']);
    ctx.cleanup();
  });

  it('takes the tokens and the bill Copilot reports with a response, call by call', async () => {
    const usage = (u: object) => ({ mimeType: 'usage', data: new TextEncoder().encode(JSON.stringify(u)) });
    const model = {
      ...fakeModel(() => []),
      id: 'claude-sonnet-5.5',
      name: 'Claude Sonnet 5.5',
      inputCost: 200,
      outputCost: 1000,
      cacheCost: 10,
      cacheWriteCost: 250,
    };
    const script = (n: number) =>
      n === 1
        ? [new TextPart('First.'), { mimeType: 'stateful_marker', data: new Uint8Array([1]) }, usage({ prompt_tokens: 60_000, completion_tokens: 2_000, total_tokens: 62_000, prompt_tokens_details: { cached_tokens: 0, cache_creation_input_tokens: 10_000 }, copilot_usage: { total_nano_aiu: 14_500_000_000 } })]
        : [new TextPart('Second.'), usage({ prompt_tokens: 61_000, completion_tokens: 1_000, total_tokens: 62_000, prompt_tokens_details: { cached_tokens: 60_000 } })];
    model.sendRequest = async (messages, options) => {
      model.requests.push({ messages, options });
      const parts = script(model.requests.length);
      return { stream: (async function* () { for (const p of parts) yield p; })() };
    };
    const { engine, ctx } = makeEngine([model]);
    await engine.start();
    const [info] = (await engine.listProviders())[0].models;
    expect(info).toMatchObject({ pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, pricingSource: 'Reported by VS Code', credits: true });
    const rec = record(engine);
    const session = await engine.createSession();
    const ref = { providerId: 'copilot', modelId: 'claude-sonnet-5.5' };
    await engine.sendPrompt(session.id, { text: 'one', attachments: [], model: ref });
    await rec.waitIdle(session.id);
    await engine.sendPrompt(session.id, { text: 'two', attachments: [], model: ref });
    await rec.waitIdle(session.id);
    const [, first, , second] = rec.messages(session.id);
    // Billed by Copilot's server: 14.5 credits = $0.145 (which is also 50,000 in + 10,000 cache write + 2,000 out at Sonnet's prices).
    expect(first.usage).toEqual({ input: 50_000, output: 2_000, reasoning: 0, cacheRead: 0, cacheWrite: 10_000, cost: expect.closeTo(0.145, 10) });
    // No bill in the response: 1,000 in × $2/M + 60,000 cached × $0.10/M + 1,000 out × $10/M = $0.018 = 1.8 credits.
    expect(second.usage).toEqual({ input: 1_000, output: 1_000, reasoning: 0, cacheRead: 60_000, cacheWrite: 0, cost: expect.closeTo(0.018, 10) });
    expect(first.usage!.estimated).toBeUndefined();
    expect(first.parts).toMatchObject([{ type: 'text', text: 'First.' }]);
    ctx.cleanup();
  });

  it('marks tokens it had to count itself as an estimate, priced from GitHub\'s list', async () => {
    // Any model GitHub lists, whatever the table holds this week.
    const listed = copilotPriceRows().find((r) => !r.promo)!;
    const price = copilotListPrice(listed.name)!.pricing;
    const model = { ...fakeModel(() => [new TextPart('Hello there')]), id: 'listed-model', name: listed.name };
    const { engine, ctx } = makeEngine([model]);
    await engine.start();
    expect((await engine.listProviders())[0].models[0].pricingSource).toMatch(/^GitHub's price list of /);
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'hi', attachments: [], model: { providerId: 'copilot', modelId: 'listed-model' } });
    await rec.waitIdle(session.id);
    const u = rec.messages(session.id)[1].usage!;
    expect(u.estimated).toBe(true);
    expect(u.output).toBe(Math.ceil('Hello there'.length / 4));
    expect(u.cost).toBeGreaterThan(0);
    expect(u.cost).toBeCloseTo((u.input * price.input + u.output * price.output) / 1e6, 12);
    // A model nobody lists a price for shows tokens only.
    const other = fakeModel(() => [new TextPart('ok')]);
    const b = makeEngine([other]);
    await b.engine.start();
    const recB = record(b.engine);
    const s2 = await b.engine.createSession();
    await b.engine.sendPrompt(s2.id, { text: 'hi', attachments: [], model: { providerId: 'copilot', modelId: 'gpt-x' } });
    await recB.waitIdle(s2.id);
    expect(recB.messages(s2.id)[1].usage).toMatchObject({ cost: 0, estimated: true });
    ctx.cleanup();
    b.ctx.cleanup();
  });

  it('sends several attachments with the prompt', async () => {
    const model = fakeModel(() => [new TextPart('ok')]);
    const { engine, ctx } = makeEngine([model]);
    await engine.start();
    const { attachments, markers } = multiAttachments(path.join(ctx.dir, 'multi'));
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'compare these three', attachments, model: { providerId: 'copilot', modelId: 'gpt-x' } });
    await rec.waitIdle(session.id);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
    const lastUser = JSON.stringify(model.requests[0].messages.at(-1));
    expect(lastUser).toContain('compare these three');
    for (const m of markers) expect(lastUser).toContain(m);
    ctx.cleanup();
  });

  it('runs MCP tool calls with permission and returns the result to the model', async () => {
    const tool: McpTool = { name: 'srv__lookup', server: 'srv', tool: 'lookup', description: 'Look something up', inputSchema: { type: 'object' } };
    const calls: unknown[] = [];
    const model = fakeModel((n) => (n === 1 ? [new TextPart('Checking. '), new ToolCallPart('call_1', 'srv__lookup', { q: 'answer' })] : [new TextPart('It is 42.')]));
    const { engine, ctx } = makeEngine([model], [tool], calls);
    await engine.start();
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('permission.asked');
    await engine.sendPrompt(session.id, { text: 'what is the answer?', attachments: [], model: { providerId: 'copilot', modelId: 'gpt-x' } });
    const { request } = await asked;
    expect(request.title).toBe('Allow srv › lookup?');
    await engine.replyPermission(session.id, request.id, 'once');
    await rec.waitIdle(session.id);

    expect(calls).toEqual([{ tool: 'srv__lookup', args: { q: 'answer' } }]);
    expect(rec.messages(session.id)[1].parts).toMatchObject([
      { type: 'text', text: 'Checking. ' },
      { type: 'tool', tool: 'srv › lookup', status: 'completed', output: 'tool says 42' },
      { type: 'text', text: 'It is 42.' },
    ]);
    expect(model.requests[0].options.tools![0]).toEqual({ name: 'srv__lookup', description: 'Look something up', inputSchema: { type: 'object' } });
    expect(model.requests[0].options.tools!.map((t) => t.name)).toEqual(['srv__lookup', 'ask_user']);
    // Second request carries the tool call and its result.
    const followUp = model.requests[1].messages;
    expect(followUp.at(-2)!.content).toEqual([new TextPart('Checking. '), new ToolCallPart('call_1', 'srv__lookup', { q: 'answer' })]);
    expect(followUp.at(-1)!.content).toEqual([new ToolResultPart('call_1', [new TextPart('tool says 42')])]);
    ctx.cleanup();
  });

  it('shows the model\'s questions in the chat and gives it the answers', async () => {
    const ask = { questions: [{ question: 'Which test runner?', header: 'Runner', options: [{ label: 'vitest' }, { label: 'jest' }] }] };
    const model = fakeModel((n) => (n === 1 ? [new ToolCallPart('call_q', 'ask_user', ask)] : [new TextPart('Using mocha.')]));
    const { engine, ctx } = makeEngine([model]);
    await engine.start();
    const rec = record(engine);
    const session = await engine.createSession();
    const asked = rec.waitFor('question.asked');
    await engine.sendPrompt(session.id, { text: 'set up tests', attachments: [], model: { providerId: 'copilot', modelId: 'gpt-x' } });
    const { request } = await asked;
    expect(request.questions).toEqual([{ question: 'Which test runner?', header: 'Runner', options: [{ label: 'vitest' }, { label: 'jest' }] }]);
    await engine.replyQuestion(session.id, request.id, [['mocha']]);
    await rec.waitIdle(session.id);
    expect(rec.messages(session.id)[1].parts).toMatchObject([
      { type: 'tool', tool: 'Question', status: 'completed', output: 'Q: Which test runner?\nA: mocha' },
      { type: 'text', text: 'Using mocha.' },
    ]);
    expect(model.requests[1].messages.at(-1)!.content).toEqual([new ToolResultPart('call_q', [new TextPart('Q: Which test runner?\nA: mocha')])]);
    ctx.cleanup();
  });

  it('sends the message again without the question tool when a model fails with it, and remembers', async () => {
    const model = fakeModel(() => [new TextPart('Hi.')]);
    const plain = model.sendRequest;
    model.sendRequest = async (messages, options) => {
      if (options.tools?.length) {
        model.requests.push({ messages, options });
        throw new Error('This model does not support tool calling');
      }
      return plain(messages, options);
    };
    const { engine, ctx } = makeEngine([model]);
    await engine.start();
    const rec = record(engine);
    const session = await engine.createSession();
    const ref = { providerId: 'copilot', modelId: 'gpt-x' };
    await engine.sendPrompt(session.id, { text: 'hi', attachments: [], model: ref });
    await rec.waitIdle(session.id);
    expect(rec.messages(session.id)[1].error).toBeUndefined();
    expect(rec.messages(session.id)[1].parts).toMatchObject([{ type: 'text', text: 'Hi.' }]);
    await engine.sendPrompt(session.id, { text: 'hi again', attachments: [], model: ref });
    await rec.waitIdle(session.id);
    expect(model.requests.map((r) => !!r.options.tools)).toEqual([true, false, false]);
    ctx.cleanup();
  });

  it('does not offer the question tool when the setting is off', async () => {
    const model = fakeModel(() => [new TextPart('Hi.')]);
    const { engine, ctx } = makeEngine([model]);
    ctx.settings['chat.askQuestions'] = false;
    await engine.start();
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'hi', attachments: [], model: { providerId: 'copilot', modelId: 'gpt-x' } });
    await rec.waitIdle(session.id);
    expect(model.requests[0].options.tools).toBeUndefined();
    ctx.cleanup();
  });

  it('turns consent and quota errors into clear messages', async () => {
    const model = fakeModel(() => []);
    model.sendRequest = async () => {
      throw Object.assign(new Error('no'), { code: 'NoPermissions' });
    };
    const { engine, ctx } = makeEngine([model]);
    await engine.start();
    const rec = record(engine);
    const session = await engine.createSession();
    await engine.sendPrompt(session.id, { text: 'hi', attachments: [], model: { providerId: 'copilot', modelId: 'gpt-x' } });
    await rec.waitIdle(session.id);
    expect(rec.messages(session.id)[1].error).toMatch(/accept the consent prompt/);
    await engine.sendPrompt(session.id, { text: 'hi', attachments: [], model: { providerId: 'copilot', modelId: 'gone' } });
    await rec.waitIdle(session.id);
    expect(rec.messages(session.id)[3].error).toMatch(/no longer available/);
    ctx.cleanup();
  });
});
