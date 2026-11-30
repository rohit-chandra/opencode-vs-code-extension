import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, makeContext, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
// @ts-expect-error plain ESM fixture without types
import { createFakeOpencode2 } from '../fixtures/fake-opencode2.mjs';

/**
 * Signing in to a provider on OpenCode 2, from the chat. The real server is covered in
 * opencodeV2.test.ts; it cannot sign in to GitHub or ChatGPT in a test, so a stand-in
 * server answers the sign-in routes the way a real one does.
 */
describe('OpenCode 2: signing in from the chat', () => {
  type Fake = { state: { connections: Record<string, unknown[]>; requests: { method: string; path: string; body?: { methodID?: string; answer?: Record<string, unknown>; key?: string; code?: string } }[] }; approve(label?: string): void; refuse(message?: string): void; expire(): void; listen(): Promise<string>; close(): Promise<void> };
  let fake: Fake;
  let ctx: TestContext;
  let host: FakeHost;
  let controller: ChatController;
  let engine: OpencodeEngine;
  const providerIds = () => host.view!.providers.map((p) => p.id);
  const posted = (re: RegExp) => fake.state.requests.filter((r) => re.test(r.path));
  /** Texts the chat showed, in order. */
  const notices = () => host.posted.flatMap((m) => (m.type === 'state' ? [m.state.notice?.text] : m.type === 'patch' ? [m.patch.notice?.text] : [])).filter((t): t is string => !!t);

  beforeAll(async () => {
    // The user had already signed in to nothing; one server per file keeps the order of tests simple.
    fake = createFakeOpencode2();
    ctx = makeContext({ cwd: '/work/project' });
    ctx.settings['opencode.serverUrl'] = await fake.listen();
    host = new FakeHost(ctx);
    engine = new OpencodeEngine(ctx);
    controller = new ChatController(new Map<EngineId, Engine>([['opencode', engine]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await host.until((v) => v.engine === 'opencode' && v.providers.length > 0, 20_000, 'the opencode catalog');
  });

  beforeEach(() => {
    host.picks = [];
    host.inputs = [];
    host.terminals = [];
    host.opened = [];
    host.copied = [];
  });

  afterAll(async () => {
    controller?.dispose();
    await engine?.dispose();
    await fake?.close();
    ctx?.cleanup();
  });

  it('recognizes OpenCode 2 and lists the models that need no sign-in', () => {
    expect(host.view!.engines.find((e) => e.engine === 'opencode')).toMatchObject({ state: 'ready', version: '2.4.3' });
    expect(providerIds()).toEqual(['opencode']);
    expect(host.view!.capabilities.share).toBe(false);
    expect(host.view!.capabilities.providerAuth).toBe(true);
  });

  it('GitHub Copilot: one question, the code on the clipboard, the browser opened, models when it is done', async () => {
    let menuPlaceholder = '';
    const pick = host.pick.bind(host);
    host.pick = async (items, options?: { placeholder?: string }) => {
      if (!menuPlaceholder) menuPlaceholder = options?.placeholder ?? '';
      return pick(items);
    };
    let plans: string[] = [];
    host.pickByLabel(/Sign in with a subscription/);
    host.picks.push((items) => {
      plans = items.map((i) => `${i.label} | ${i.description ?? ''}`);
      return items.find((i) => /GitHub Copilot/.test(i.label))?.value;
    });
    let deployments: string[] = [];
    host.picks.push((items) => {
      deployments = items.map((i) => i.label);
      return items.find((i) => i.label === 'GitHub.com')?.value;
    });
    await controller.manageProviders();
    host.pick = pick;

    expect(menuPlaceholder).toBe('Ready to use: OpenCode');
    // ChatGPT and Copilot first; plain API-key providers are not in this list.
    expect(plans[0]).toBe('$(sign-in) OpenAI | Sign in with ChatGPT');
    expect(plans[1]).toBe('$(sign-in) GitHub Copilot | Login with GitHub Copilot');
    expect(plans.some((p) => /Anthropic|Azure/.test(p))).toBe(false);
    expect(plans.at(-1)).toMatch(/Another provider/);
    expect(deployments).toEqual(['GitHub.com', 'GitHub Enterprise']);
    // No terminal: the server starts the sign-in, with the answer and without the question that did not apply.
    expect(host.terminals).toEqual([]);
    expect(posted(/github-copilot\/connect\/oauth$/).pop()!.body).toEqual({ methodID: 'device', answer: { deploymentType: 'github.com' } });
    expect(host.opened).toEqual(['https://github.com/login/device']);
    expect(host.copied).toEqual(['WXYZ-1234']);
    expect(host.view!.notice!.text).toBe('Finish signing in to GitHub Copilot in your browser. Enter the code WXYZ-1234 there (it is on the clipboard). The models show up here when it is done.');
    expect(providerIds()).toEqual(['opencode']);

    fake.approve('octocat');
    const v = await host.until((x) => x.providers.some((p) => p.id === 'github-copilot'), 15_000, 'the Copilot models');
    expect(v.providers.find((p) => p.id === 'github-copilot')!.models.map((m) => m.modelId).sort()).toEqual(['claude-sonnet-5.5', 'gpt-6.2-sol']);
    expect(notices().some((t) => /^Signed in to GitHub Copilot\./.test(t))).toBe(true);
  });

  it('shows who is signed in the next time the list is opened', async () => {
    let plans: string[] = [];
    host.pickByLabel(/Sign in with a subscription/);
    host.picks.push((items) => {
      plans = items.map((i) => `${i.label} | ${i.description ?? ''}`);
      return undefined;
    });
    await controller.manageProviders();
    expect(plans[1]).toBe('$(check) GitHub Copilot | Login with GitHub Copilot · signed in as octocat');
    expect(host.opened).toEqual([]);
  });

  it('ChatGPT: a page that hands back a code asks for it, and a wrong code is said plainly', async () => {
    const signIn = async (code: string | undefined) => {
      host.pickByLabel(/Sign in with a subscription/);
      host.pickByLabel(/OpenAI/);
      host.inputs.push(code);
      await controller.manageProviders();
    };
    await signIn('wrong-code');
    await host.until((v) => /OpenAI sign-in did not finish: .*not accepted/.test(v.notice?.text ?? ''), 10_000, 'the failed sign-in notice');
    expect(providerIds()).not.toContain('openai');

    // Closing the box cancels the attempt on the server too.
    await signIn(undefined);
    await sleep(100);
    expect(fake.state.requests.at(-1)).toMatchObject({ method: 'DELETE', path: expect.stringMatching(/openai\/connect\/oauth\/con_/) });

    await signIn('good-code');
    expect(host.opened.at(-1)).toBe('https://auth.openai.example/authorize?state=abc');
    const v = await host.until((x) => x.providers.some((p) => p.id === 'openai'), 15_000, 'the OpenAI models');
    expect(posted(/openai\/connect\/oauth\/[^/]+\/complete$/).pop()!.body).toEqual({ code: 'good-code' });
    expect(v.providers.find((p) => p.id === 'openai')!.models[0]).toMatchObject({ modelId: 'gpt-6.2', efforts: [{ id: 'low' }, { id: 'high' }] });
  });

  it('a sign-in that is refused or runs out in the browser is reported, and a new one replaces a waiting one', async () => {
    const start = async () => {
      host.pickByLabel(/Sign in with a subscription/);
      host.pickByLabel(/OpenCode$/);
      await controller.manageProviders();
    };
    await start();
    // The hidden field went along without a question.
    expect(posted(/opencode\/connect\/oauth$/).pop()!.body).toEqual({ methodID: 'device', answer: { server: 'https://opencode.ai/console' } });
    fake.refuse();
    await host.until((v) => /OpenCode sign-in did not finish: Access was denied/.test(v.notice?.text ?? ''), 10_000, 'the refusal');

    await start();
    const first = posted(/opencode\/connect\/oauth$/).length;
    await start();
    expect(posted(/opencode\/connect\/oauth$/).length).toBe(first + 1);
    await sleep(100);
    // The one that was waiting was cancelled, without an error in the chat.
    expect(fake.state.requests.filter((r) => r.method === 'DELETE' && /opencode\/connect\/oauth\/con_/.test(r.path)).length).toBe(1);
    fake.expire();
    await host.until((v) => /OpenCode sign-in did not finish: The sign-in expired/.test(v.notice?.text ?? ''), 10_000, 'the expiry');
  });

  it('an API key is the last option, and asks what the provider needs with it', async () => {
    let how: string[] = [];
    host.pickByLabel(/Use an API key/);
    host.picks.push((items) => items.find((i) => (i.value as { id: string }).id === 'openai')?.value);
    host.picks.push((items) => {
      how = items.map((i) => i.label);
      return undefined;
    });
    await controller.manageProviders();
    expect(how).toEqual(['$(sign-in) Sign in with ChatGPT', '$(key) Paste an API key']);

    host.pickByLabel(/Use an API key/);
    host.picks.push((items) => items.find((i) => (i.value as { id: string }).id === 'azure')?.value);
    host.inputs.push('azure-secret', 'my-models');
    await controller.manageProviders();
    expect(posted(/azure\/connect\/key$/).pop()!.body).toEqual({ key: 'azure-secret', answer: { resourceName: 'my-models' } });
    expect(host.view!.notice!.text).toBe('Azure connected.');
    expect(ctx.logs.join('\n')).not.toContain('azure-secret');
  });

  it('a login another tool holds (Claude Code) is one click, and the terminal stays available for the rest', async () => {
    host.pickByLabel(/Sign in with a subscription/);
    host.pickByLabel(/Claude Agent/);
    await controller.manageProviders();
    expect(posted(/claude-agent\/connect\/external$/).pop()!.body).toEqual({ methodID: 'claude-login' });
    expect(host.view!.notice!.text).toMatch(/^Signed in to Claude Agent\./);

    host.pickByLabel(/Sign in with a subscription/);
    host.pickByLabel(/Another provider/);
    await controller.manageProviders();
    expect(host.terminals.pop()!.command).toBe('opencode auth login');
  });
});

describe('OpenCode 2: a login made before the extension was installed', () => {
  it('shows the signed-in providers and their models as soon as the chat opens', async () => {
    const fake = createFakeOpencode2({ connections: { 'github-copilot': [{ type: 'credential', id: 'cred_1', label: 'GitHub Copilot', method: 'oauth' }], openai: [{ type: 'credential', id: 'cred_2', label: 'ChatGPT Plus', method: 'oauth' }] } });
    const ctx = makeContext({ cwd: '/work/project' });
    ctx.settings['opencode.serverUrl'] = await fake.listen();
    const host = new FakeHost(ctx);
    const engine = new OpencodeEngine(ctx);
    const controller = new ChatController(new Map<EngineId, Engine>([['opencode', engine]]), new UsageLedger(new MemoryStore()), host);
    try {
      await controller.handleMessage({ type: 'ready' });
      await controller.activate();
      const v = await host.until((x) => x.providers.length >= 3, 20_000, 'the providers of the stored logins');
      expect(v.providers.map((p) => `${p.name}:${p.models.length}`).sort()).toEqual(['GitHub Copilot:2', 'OpenAI:1', 'OpenCode:1']);
      expect(v.providers.every((p) => p.connected)).toBe(true);
      expect(v.model).toBeDefined();
      let placeholder = '';
      host.pick = async (_items, options?: { placeholder?: string }) => ((placeholder = options?.placeholder ?? ''), undefined);
      await controller.manageProviders();
      expect(placeholder).toBe('Ready to use: OpenCode, GitHub Copilot, OpenAI');
    } finally {
      controller.dispose();
      await engine.dispose();
      await fake.close();
      ctx.cleanup();
    }
  });
});
