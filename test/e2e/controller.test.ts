import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { CatalogCache } from '../../src/core/catalogCache';
import type { Engine } from '../../src/core/engine';
import { killTree, spawnCli } from '../../src/core/process';
import { UsageLedger } from '../../src/core/usageLedger';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { CodexEngine } from '../../src/engines/cli/codex';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import { McpManager } from '../../src/mcp/manager';
import type { McpServerConfig } from '../../src/mcp/manager';
import type { ViewState } from '../../src/shared/protocol';
import type { ChatMessage, EngineEvent, EngineId, Part, ToolPart } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { multiAttachments } from '../helpers/attachments';
import { MemoryStore, findBin, makeContext, record, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
import { makeOpencodeProject } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

const bin = await findBin('opencode', 'OPENCODE_BIN');
const texts = (parts: Part[]) => parts.filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text').map((p) => p.text);

/** One folder, however it is spelled (links, Windows short names, slashes, letter case). */
const sameDir = (a: string | undefined, b: string): boolean => {
  const norm = (p: string) => {
    let real = p;
    try {
      real = realpathSync.native(p);
    } catch {
      /* compare as written */
    }
    return process.platform === 'win32' ? real.replace(/\\/g, '/').toLowerCase() : real;
  };
  return !!a && norm(a) === norm(b);
};

/**
 * The full chat flow as the webview drives it: every user action goes through
 * `controller.handleMessage`, and assertions are made on the view state the webview receives.
 */
describe.skipIf(!bin)('ChatController with the real opencode engine', () => {
  let mock: { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: Record<string, unknown> }[]; models: string[] };
  let project: ReturnType<typeof makeOpencodeProject>;
  let ctx: TestContext;
  let host: FakeHost;
  let engines: Map<EngineId, Engine>;
  let ledger: UsageLedger;
  let ledgerStore: MemoryStore;
  let controller: ChatController;
  let mcp: McpManager;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    project = makeOpencodeProject(port);
    ctx = makeContext({
      cwd: project.dir,
      env: project.env,
      settings: {
        'opencode.path': bin,
        'claudeCode.path': '/nonexistent/claude',
        'codex.path': '/nonexistent/codex',
        providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }],
        'mcp.servers': { localmcp: { command: process.execPath, args: [path.resolve('test/fixtures/mock-mcp.mjs')] } } as Record<string, McpServerConfig>,
      },
    });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    host = new FakeHost(ctx);
    mcp = new McpManager({
      log: ctx.log,
      cwd: ctx.cwd,
      readConfig: () => ctx.settings['mcp.servers'] as Record<string, McpServerConfig>,
      writeEnabled: async (name, enabled) => {
        const servers = ctx.settings['mcp.servers'] as Record<string, McpServerConfig>;
        ctx.settings['mcp.servers'] = { ...servers, [name]: { ...servers[name], enabled } };
      },
    });
    engines = new Map<EngineId, Engine>([
      ['opencode', new OpencodeEngine(ctx)],
      ['direct', new DirectEngine(ctx, mcp)],
      ['claude-code', new ClaudeCodeEngine(ctx)],
      ['codex', new CodexEngine(ctx)],
    ]);
    ledgerStore = new MemoryStore();
    ledger = new UsageLedger(ledgerStore);
    controller = new ChatController(engines, ledger, host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
  });

  afterAll(async () => {
    controller?.dispose();
    for (const e of engines?.values() ?? []) await e.dispose();
    await mcp?.dispose();
    await mock?.close();
    await sleep(300);
    project?.cleanup();
    ctx?.cleanup();
  });

  it('boots with opencode ready, a default model, agents, MCP servers and merged commands', () => {
    const v = host.view!;
    expect(v.engine).toBe('opencode');
    expect(v.loading).toBe(false);
    expect(v.engines.find((e) => e.engine === 'opencode')).toMatchObject({ state: 'ready' });
    expect(v.model).toEqual({ providerId: 'mock', modelId: 'mock-small' });
    expect(v.agent).toBe('build');
    expect(v.mcp).toMatchObject([{ name: 'mockmcp', status: 'connected' }]);
    expect(v.commands[0]).toMatchObject({ name: 'new', source: 'builtin' });
    expect(v.commands.find((c) => c.name === 'greet')).toMatchObject({ source: 'engine' });
    expect(v.capabilities).toMatchObject({ mcpToggle: true, permissions: true, undo: true });
    expect(v.sessionId).toBeUndefined();
  });

  it('sends a message: session is created lazily, text streams in, usage is recorded', async () => {
    await controller.handleMessage({ type: 'send', text: 'hello from the controller' });
    const v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt), 60_000, 'assistant reply');
    expect(v.sessionId).toMatch(/^ses/);
    expect(v.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(texts(v.messages[1].parts)).toEqual(['MOCK[mock-small]: hello from the controller']);
    expect(host.posted.some((m) => (m.type === 'event' && m.event.type === 'part.delta') || (m.type === 'events' && m.events.some((e) => e.type === 'part.delta')))).toBe(true);

    const withUsage = await host.until((s) => !!s.sessionUsage && s.sessionUsage.usage.input > 0, 10_000, 'session usage');
    expect(withUsage.sessionUsage).toMatchObject({ engine: 'opencode', messages: 1, usage: { input: 100, output: 30, cacheRead: 20 } });
    expect(withUsage.sessionUsage!.byModel).toMatchObject([{ providerId: 'mock', modelId: 'mock-small', messages: 1 }]);
    expect(withUsage.usage!.total.input).toBe(100);
    expect(withUsage.usage!.byModel[0]).toMatchObject({ engine: 'opencode', providerId: 'mock', modelId: 'mock-small' });
    await host.until((s) => s.sessions.some((x) => x.id === s.sessionId && x.title === 'Mock session title'), 20_000, 'session title');
  });

  it('a second message adds to the same session and the totals', async () => {
    await controller.handleMessage({ type: 'send', text: 'second message' });
    await host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'assistant' && m.completedAt).length === 2);
    const v = await host.until((s) => s.sessionUsage?.messages === 2, 10_000, 'usage of two messages');
    expect(v.sessionUsage!.usage).toMatchObject({ input: 200, output: 60, cacheRead: 40 });
    expect(ledger.summary().total.input).toBe(200);
  });

  it('reads an agent\'s session for its transcript, and says so when it cannot', async () => {
    const before = host.view!;
    const answer = (requestId: number) => host.posted.find((m) => m.type === 'agentTranscript' && m.requestId === requestId) as Extract<(typeof host.posted)[number], { type: 'agentTranscript' }> | undefined;
    // Any session of the engine can be read this way; an agent's is one of them.
    await controller.handleMessage({ type: 'agentTranscript', requestId: 71, childSessionId: before.sessionId! });
    expect(answer(71)!.error).toBeUndefined();
    expect(answer(71)!.messages!.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    await controller.handleMessage({ type: 'agentTranscript', requestId: 72, childSessionId: 'ses_does_not_exist' });
    expect(answer(72)!.messages).toBeUndefined();
    expect(answer(72)!.error).toBeTruthy();
    // It is the view's to show: the chat got no notice and its state is untouched.
    expect(host.view!.messages).toEqual(before.messages);
    expect(host.view!.notice).toEqual(before.notice);
  });

  it('/help lists built-in and engine commands without calling the model', async () => {
    const before = mock.log.length;
    await controller.handleMessage({ type: 'send', text: '/help' });
    const last = host.view!.messages.at(-1)!;
    expect(last.id.startsWith('local_')).toBe(true);
    expect(texts(last.parts)[0]).toContain('`/mcp`');
    expect(texts(last.parts)[0]).toContain('`/greet');
    expect(mock.log.length).toBe(before);
  });

  it('messages the extension wrote itself can be closed; replies from a model cannot', async () => {
    const local = host.view!.messages.at(-1)!;
    expect(local.id.startsWith('local_')).toBe(true);
    const count = host.view!.messages.length;
    const reply = host.view!.messages.find((m) => m.role === 'assistant' && !m.id.startsWith('local_'))!;
    await controller.handleMessage({ type: 'dismissMessage', id: reply.id });
    expect(host.view!.messages).toHaveLength(count);
    await controller.handleMessage({ type: 'dismissMessage', id: local.id });
    expect(host.view!.messages).toHaveLength(count - 1);
    expect(host.view!.messages.some((m) => m.id === local.id)).toBe(false);
  });

  it('runs an opencode custom command typed as /greet', async () => {
    const count = host.view!.messages.filter((m) => m.role === 'assistant' && !m.id.startsWith('local_')).length;
    await controller.handleMessage({ type: 'send', text: '/greet Ada' });
    const v = await host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'assistant' && !m.id.startsWith('local_') && m.completedAt).length === count + 1, 60_000, 'greet reply');
    expect(texts(v.messages.filter((m) => m.role === 'assistant').at(-1)!.parts)).toEqual(['MOCK[mock-small]: Say hello to Ada']);
  });

  it('attaches files (picker, drop URI, selection) and sends them', async () => {
    const file = path.join(project.dir, 'hello.txt');
    host.filesToPick = [file];
    await controller.handleMessage({ type: 'send', text: '/attach' });
    expect(host.view!.attachments).toMatchObject([{ kind: 'file', name: 'hello.txt', path: file }]);
    // Dropping the same file again (as a file:// URI) does not duplicate it.
    await controller.handleMessage({ type: 'addPaths', paths: [new URL(`file://${file}`).toString()] });
    expect(host.view!.attachments).toHaveLength(1);
    controller.addAttachment({ id: '', kind: 'selection', name: 'hello.txt:1-1', mime: 'text/plain', path: file, text: 'the secret word is pineapple', range: { startLine: 1, endLine: 1 } });
    expect(host.view!.attachments).toHaveLength(2);
    await controller.handleMessage({ type: 'removeAttachment', id: host.view!.attachments[1].id });
    expect(host.view!.attachments).toHaveLength(1);

    const count = host.view!.messages.filter((m) => m.role === 'assistant' && m.completedAt && !m.id.startsWith('local_')).length;
    await controller.handleMessage({ type: 'send', text: 'read the attachment' });
    expect(host.view!.attachments).toEqual([]);
    await host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'assistant' && m.completedAt && !m.id.startsWith('local_')).length === count + 1);
    const req = mock.log.filter((l) => l.path === '/chat/completions').pop()!;
    expect(JSON.stringify(req.body.messages)).toContain('the secret word is pineapple');
  });

  it('a drop names files the way the window\'s machine does: remote URIs attach once, unreadable paths fall back to the dropped content', async () => {
    const file = path.join(project.dir, 'hello.txt');
    const nonce = host.view!.notice?.nonce;
    // VS Code's Explorer in a window connected to WSL or SSH: the file as a vscode-remote URI and as a path.
    // The URI's path is the file's with forward slashes, and `/c:/…` for a Windows drive.
    const uriPath = process.platform === 'win32' ? `/${file.replace(/\\/g, '/')}` : file;
    const remote = `vscode-remote://wsl%2Bubuntu${uriPath.split('/').map(encodeURIComponent).join('/')}`;
    try {
      await controller.handleMessage({ type: 'addPaths', paths: [remote, file] });
      expect(host.view!.attachments).toMatchObject([{ kind: 'file', name: 'hello.txt' }]);
      expect(path.resolve(host.view!.attachments[0].path!)).toBe(path.resolve(file));
      expect(host.view!.notice?.nonce).toBe(nonce);
      // A file the extension's machine cannot read (a drive that is not there): the content dropped with it is attached.
      // `Q:` and not a POSIX path, so it is unreadable on every runner: on Linux and macOS a Windows path is not a path at all.
      await controller.handleMessage({ type: 'addPaths', paths: ['file:///Q:/nowhere/notes.md'], files: [{ id: '', kind: 'file', name: 'notes.md', mime: 'text/plain', text: 'DROPPED_CONTENT', size: 15 }] });
      expect(host.view!.attachments).toHaveLength(2);
      expect(host.view!.attachments[1]).toMatchObject({ kind: 'file', name: 'notes.md', text: 'DROPPED_CONTENT' });
      expect(host.view!.attachments[1].path).toBeUndefined();
      expect(host.view!.notice?.nonce).toBe(nonce);
      // Neither readable nor carried: say so, and how to attach it instead.
      await controller.handleMessage({ type: 'addPaths', paths: ['file:///Q:/nowhere/gone.md'] });
      expect(host.view!.attachments).toHaveLength(2);
      expect(host.view!.notice).toMatchObject({ level: 'warn', text: expect.stringMatching(/^Could not attach gone\.md.*Use \+ and "Attach file" instead\.$/) });
    } finally {
      // The next tests start from an empty message box, whatever happened here.
      for (const a of [...host.view!.attachments]) await controller.handleMessage({ type: 'removeAttachment', id: a.id });
    }
  });

  it('a turn whose agents still work in the background stays in progress when the engine calls the session idle', async () => {
    const sessionId = host.view!.sessionId!;
    expect(sessionId).toBeTruthy();
    const inject = (event: EngineEvent) => (controller as unknown as { onEngineEvent(id: string, e: EngineEvent): void }).onEngineEvent('opencode', event);
    const agent = (callId: string, status: 'running' | 'completed'): ToolPart => ({ id: `bgp_${callId}`, type: 'tool', tool: 'task', callId, status, input: { description: callId }, sub: { status, description: callId, sessionId: `ses_child_${callId}` } });
    const reply = (id: string, parts: ChatMessage['parts'], done: boolean): ChatMessage => ({ id, sessionId, role: 'assistant', createdAt: Date.now(), completedAt: done ? Date.now() : undefined, parts });
    controller.agentReportMs = 80;
    try {
      inject({ type: 'message.updated', message: { id: 'bg_user', sessionId, role: 'user', createdAt: Date.now(), parts: [{ id: 'bg_user_p', type: 'text', text: 'research it' }] } });
      inject({ type: 'session.status', sessionId, activity: 'busy' });
      inject({ type: 'message.updated', message: reply('bg_reply', [agent('a1', 'running'), agent('a2', 'running'), { id: 'bg_note', type: 'text', text: 'I have started the research.' }], true) });
      // The reply that launched the agents is over and the engine says idle: the turn is not.
      inject({ type: 'session.status', sessionId, activity: 'idle' });
      expect(host.view!.activity).toBe('busy');
      // One agent reports; the other still works.
      inject({ type: 'part.updated', sessionId, messageId: 'bg_reply', part: agent('a1', 'completed') });
      await sleep(200);
      expect(host.view!.activity).toBe('busy');
      // The engine wakes the model, which writes on and goes idle again while the last agent works.
      inject({ type: 'session.status', sessionId, activity: 'busy' });
      inject({ type: 'message.updated', message: reply('bg_reply2', [{ id: 'bg_note2', type: 'text', text: 'One analysis is complete.' }], true) });
      inject({ type: 'session.status', sessionId, activity: 'idle' });
      expect(host.view!.activity).toBe('busy');
      // The last agent reports and nothing follows: now the turn is over.
      inject({ type: 'part.updated', sessionId, messageId: 'bg_reply', part: agent('a2', 'completed') });
      expect(host.view!.activity).toBe('busy');
      await host.until((v) => v.activity === 'idle', 5000, 'the turn to end after its last agent');

      // Stop ends a turn that only waits for agents at once.
      inject({ type: 'message.updated', message: { id: 'bg_user2', sessionId, role: 'user', createdAt: Date.now(), parts: [{ id: 'bg_user2_p', type: 'text', text: 'again' }] } });
      inject({ type: 'session.status', sessionId, activity: 'busy' });
      inject({ type: 'message.updated', message: reply('bg_reply3', [agent('a3', 'running'), { id: 'bg_note3', type: 'text', text: 'Started.' }], true) });
      inject({ type: 'session.status', sessionId, activity: 'idle' });
      expect(host.view!.activity).toBe('busy');
      await controller.handleMessage({ type: 'abort' });
      expect(host.view!.activity).toBe('idle');

      // A turn that ended in an error is over, whatever its agents say.
      inject({ type: 'message.updated', message: { id: 'bg_user3', sessionId, role: 'user', createdAt: Date.now(), parts: [{ id: 'bg_user3_p', type: 'text', text: 'once more' }] } });
      inject({ type: 'session.status', sessionId, activity: 'busy' });
      inject({ type: 'message.updated', message: { ...reply('bg_reply4', [agent('a4', 'running')], true), error: 'The provider refused the request.' } });
      inject({ type: 'session.status', sessionId, activity: 'idle' });
      expect(host.view!.activity).toBe('idle');
    } finally {
      controller.agentReportMs = 1500;
      for (const id of ['bg_user', 'bg_reply', 'bg_reply2', 'bg_user2', 'bg_reply3', 'bg_user3', 'bg_reply4']) inject({ type: 'message.removed', sessionId, messageId: id });
    }
  });

  it('several attachments added one by one all go out with the next message (opencode)', async () => {
    const { attachments, markers } = multiAttachments(path.join(project.dir, 'multi'));
    await controller.handleMessage({ type: 'addPaths', paths: [attachments[0].path!, attachments[1].path!] });
    await controller.handleMessage({ type: 'addAttachment', attachment: attachments[2] });
    expect(host.view!.attachments.map((a) => a.name)).toEqual(['multi/alpha.ts', 'multi/beta.md', 'gamma.py:2-2']);
    const before = mock.log.length;
    const replies = host.view!.messages.filter((m) => m.role === 'assistant' && m.completedAt).length;
    await controller.handleMessage({ type: 'send', text: 'compare these three' });
    await host.until((v) => v.activity === 'idle' && v.messages.filter((m) => m.role === 'assistant' && m.completedAt).length > replies, 60_000, 'reply');
    expect(host.view!.attachments).toEqual([]);
    const sent = JSON.stringify(mock.log.slice(before).filter((l) => l.path === '/chat/completions').map((l) => l.body.messages));
    expect(sent).toContain('compare these three');
    for (const m of markers) expect(sent, `opencode missing ${m}`).toContain(m);
  });

  it('offers the file open in the editor as context, and its selected lines when there are some', async () => {
    const file = path.join(project.dir, 'hello.txt');
    controller.setActiveFile({ path: file, name: 'hello.txt' });
    expect(host.view!.activeFile).toEqual({ path: file, name: 'hello.txt' });
    host.editorFile = { id: '', kind: 'file', name: 'hello.txt', mime: 'text/plain', path: file };
    await controller.handleMessage({ type: 'addActiveFile' });
    expect(host.view!.attachments).toMatchObject([{ kind: 'file', name: 'hello.txt', path: file }]);
    // Adding it twice does not attach it twice.
    await controller.handleMessage({ type: 'addActiveFile' });
    expect(host.view!.attachments).toHaveLength(1);
    // With a selection, the selected lines go in.
    host.editorFile = { id: '', kind: 'selection', name: 'hello.txt:1-1', mime: 'text/plain', path: file, text: 'the secret word is pineapple', range: { startLine: 1, endLine: 1 } };
    await controller.handleMessage({ type: 'addActiveFile' });
    expect(host.view!.attachments.map((a) => a.name)).toEqual(['hello.txt', 'hello.txt:1-1']);
    for (const a of host.view!.attachments) await controller.handleMessage({ type: 'removeAttachment', id: a.id });
    // No file open: nothing to add, and the user is told.
    host.editorFile = undefined;
    await controller.handleMessage({ type: 'addActiveFile' });
    expect(host.view!.attachments).toHaveLength(0);
    expect(host.view!.notice?.text).toMatch(/Open a file/);
    controller.setActiveFile(undefined);
  });

  it('answers @-mention file searches', async () => {
    host.files = [{ path: path.join(project.dir, 'hello.txt'), relative: 'hello.txt' }];
    await controller.handleMessage({ type: 'searchFiles', requestId: 7, query: 'hel' });
    expect(host.posted.filter((m) => m.type === 'fileResults').pop()).toEqual({ type: 'fileResults', requestId: 7, files: host.files });
  });

  it('toggles an MCP server from the panel', async () => {
    await controller.handleMessage({ type: 'send', text: '/mcp' });
    expect(host.view!.panel.name).toBe('mcp');
    await controller.handleMessage({ type: 'mcpToggle', name: 'mockmcp', enabled: false });
    expect(host.view!.mcp).toMatchObject([{ name: 'mockmcp', status: 'disabled', enabled: false }]);
    await controller.handleMessage({ type: 'mcpToggle', name: 'mockmcp', enabled: true });
    expect(host.view!.mcp).toMatchObject([{ name: 'mockmcp', status: 'connected', enabled: true }]);
  });

  it('shows a permission request and continues after the user allows it', async () => {
    await controller.handleMessage({ type: 'send', text: 'go [[tool:bash {"command":"echo from-controller","description":"echo"}]]' });
    const asked = await host.until((s) => s.permissions.length === 1, 60_000, 'permission request');
    expect(asked.permissions[0]).toMatchObject({ kind: 'bash' });
    await controller.handleMessage({ type: 'permissionReply', requestId: asked.permissions[0].id, reply: 'once' });
    const v = await host.until((s) => s.activity === 'idle' && s.permissions.length === 0 && s.messages.some((m) => m.parts.some((p) => p.type === 'tool' && p.status === 'completed')), 60_000, 'tool completion');
    const tool = v.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool').pop()!;
    expect(tool).toMatchObject({ tool: 'bash', status: 'completed' });
  });

  it('auto mode approves opencode permission requests without showing them', async () => {
    await controller.handleMessage({ type: 'setApprovals', mode: 'auto' });
    expect(host.view!.approvals).toBe('auto');
    expect(ctx.settings.approvals).toBe('auto');
    try {
      const tools = () => host.view!.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool').length;
      const before = tools();
      const posted = host.posted.length;
      await controller.handleMessage({ type: 'send', text: 'auto [[tool:bash {"command":"echo auto-ok","description":"echo"}]]' });
      const v = await host.until((s) => s.activity === 'idle' && s.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool').length > before && s.messages.at(-1)?.role === 'assistant' && !!s.messages.at(-1)?.completedAt, 60_000, 'auto tool');
      const tool = v.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool').pop()!;
      expect(tool).toMatchObject({ tool: 'bash', status: 'completed' });
      expect(host.posted.slice(posted).some((m) => m.type === 'patch' && (m.patch.permissions?.length ?? 0) > 0)).toBe(false);
    } finally {
      await controller.handleMessage({ type: 'send', text: '/ask' });
    }
    expect(host.view!.approvals).toBe('ask');
  });

  it('one history for every engine: other engines\' saved sessions are listed and open in their engine', async () => {
    // A Direct BYOK session saved earlier, while opencode is the active engine.
    const direct = engines.get('direct')!;
    const saved = await direct.createSession('Saved with BYOK');
    await controller.handleMessage({ type: 'sessionsRefresh' });
    const v = await host.until((s) => s.otherSessions.some((x) => x.id === saved.id), 10_000, 'other sessions');
    expect(v.otherSessions.find((x) => x.id === saved.id)).toMatchObject({ engine: 'direct', title: 'Saved with BYOK' });
    expect(v.sessions.every((x) => x.engine === 'opencode')).toBe(true);

    await controller.handleMessage({ type: 'switchSession', sessionId: saved.id, engine: 'direct' });
    const opened = await host.until((s) => s.engine === 'direct' && s.sessionId === saved.id && !s.loading, 30_000, 'switch to the BYOK session');
    expect(opened.otherSessions.some((x) => x.engine === 'opencode')).toBe(true);
    await controller.handleMessage({ type: 'setEngine', engine: 'opencode' });
    await host.until((s) => s.engine === 'opencode' && !s.loading, 30_000);
    // Leave no BYOK session behind for the tests that follow.
    await direct.deleteSession(saved.id);
    await host.state.update('session.direct', undefined);
  });

  it('carries another session into a new chat as condensed context, only when asked', async () => {
    // A clean source session: earlier tests left mock directives such as [[tool:…]] in the
    // main one, and the mock model would act on them again when they come back as context.
    const original = host.view!.sessionId!;
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'the codename is pineapple' });
    await host.until((x) => x.activity === 'idle' && x.messages.some((m) => m.role === 'assistant' && m.completedAt), 60_000, 'source reply');
    const source = host.view!.sessionId!;
    const sourceTitle = host.view!.sessions.find((x) => x.id === source)!.title;
    // The session you are in is not attached to itself.
    await controller.handleMessage({ type: 'attachSession', sessionId: source });
    expect(host.view!.attachments).toHaveLength(0);

    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.attachments).toHaveLength(0); // a new chat starts clean
    await controller.handleMessage({ type: 'attachSession', sessionId: source, engine: 'opencode' });
    const v = await host.until((x) => x.attachments.length === 1, 10_000, 'session attachment');
    expect(v.attachments[0].name).toBe(`Session: ${sourceTitle}`);
    expect(v.attachments[0].text).toContain('Context from an earlier chat session');
    expect(v.attachments[0].text).toContain('### User');
    expect(v.attachments[0].text).toContain('### Assistant');
    expect(v.notice?.text).toMatch(/as context for your next message/);

    const calls = mock.log.length;
    await controller.handleMessage({ type: 'send', text: 'continue from there' });
    await host.until((x) => x.activity === 'idle' && x.messages.some((m) => m.role === 'assistant' && m.completedAt), 60_000, 'reply with context');
    // The model received the condensed session together with the new message.
    const sent = JSON.stringify(mock.log.slice(calls).map((l) => l.body));
    expect(sent).toContain('Context from an earlier chat session');
    expect(sent).toContain('the codename is pineapple');
    expect(host.view!.attachments).toHaveLength(0);

    await controller.handleMessage({ type: 'newSession' });
    // /context offers every other saved session in a picker.
    host.picks = [(items) => items.find((i) => (i.value as { id: string }).id === source)?.value];
    await controller.handleMessage({ type: 'send', text: '/context' });
    const w = await host.until((x) => x.attachments.length >= 1, 10_000, '/context attachment');
    expect(w.attachments[0].name).toContain('Session: ');
    await controller.handleMessage({ type: 'removeAttachment', id: w.attachments[0].id });
    await controller.handleMessage({ type: 'switchSession', sessionId: original });
  });

  it('switches sessions, restores history and keeps usage per session', async () => {
    const first = host.view!.sessionId!;
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!).toMatchObject({ sessionId: undefined, messages: [], sessionUsage: undefined });
    await controller.handleMessage({ type: 'send', text: 'another session' });
    const v2 = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt));
    const second = v2.sessionId!;
    expect(second).not.toBe(first);
    await host.until((s) => s.sessionUsage?.messages === 1, 10_000);
    expect(host.view!.sessions.map((s) => s.id)).toEqual(expect.arrayContaining([first, second]));

    await controller.handleMessage({ type: 'switchSession', sessionId: first });
    const back = host.view!;
    expect(back.sessionId).toBe(first);
    expect(back.messages.filter((m) => m.role === 'user').length).toBeGreaterThanOrEqual(4);
    expect(back.sessionUsage!.messages).toBeGreaterThanOrEqual(4);
    expect(host.state.get('session.opencode')).toBe(first);

    // Re-opening history must not double count.
    const total = ledger.summary().total.input;
    await controller.handleMessage({ type: 'switchSession', sessionId: second });
    await controller.handleMessage({ type: 'switchSession', sessionId: first });
    expect(ledger.summary().total.input).toBe(total);
  });

  it('renames with /rename, exports with /export and deletes after confirmation', async () => {
    const id = host.view!.sessionId!;
    await controller.handleMessage({ type: 'send', text: '/rename Controller test' });
    await host.until((s) => s.sessions.find((x) => x.id === id)?.title === 'Controller test', 10_000, 'rename');
    await controller.handleMessage({ type: 'send', text: '/export' });
    expect(host.saved[0].name).toBe('Controller-test.md');
    expect(host.saved[0].content).toContain('# Controller test');
    expect(host.saved[0].content).toContain('MOCK[mock-small]: hello from the controller');
    expect(host.saved[0].content).toContain('**bash**');

    host.confirms.push(false);
    await controller.handleMessage({ type: 'deleteSession', sessionId: id });
    expect(host.view!.sessions.some((s) => s.id === id)).toBe(true);
    host.confirms.push(true);
    await controller.handleMessage({ type: 'deleteSession', sessionId: id });
    expect(host.view!.sessions.some((s) => s.id === id)).toBe(false);
    expect(host.view!.sessionId).toBeUndefined();
    // Usage history survives deleting the session.
    expect(ledger.summary().total.input).toBeGreaterThan(0);
  });

  it('/model and /agent change the selection and persist it per engine', async () => {
    await controller.handleMessage({ type: 'send', text: '/model large' });
    expect(host.view!.model).toEqual({ providerId: 'mock', modelId: 'mock-large' });
    expect(host.state.get('model.opencode')).toEqual({ providerId: 'mock', modelId: 'mock-large' });
    await controller.handleMessage({ type: 'send', text: '/agent plan' });
    expect(host.view!.agent).toBe('plan');
    await controller.handleMessage({ type: 'send', text: '/model nothing-like-this' });
    expect(host.view!.notice).toMatchObject({ level: 'warn' });
    await controller.handleMessage({ type: 'send', text: 'which model?' });
    const v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt));
    // The plan agent appends its read-only reminder to the prompt, which the mock echoes: proof that /agent took effect.
    expect(texts(v.messages[1].parts)[0]).toMatch(/^MOCK\[mock-large\]: which model\?/);
    expect(texts(v.messages[1].parts)[0]).toMatch(/plan mode/i);
    expect(v.messages[1].agent).toBe('plan');
    const row = (await host.until((s) => !!s.usage?.byModel.some((r) => r.modelId === 'mock-large'), 10_000)).usage!.byModel.find((r) => r.modelId === 'mock-large')!;
    expect(row).toMatchObject({ engine: 'opencode', providerId: 'mock', messages: 1 });
    await controller.handleMessage({ type: 'send', text: '/agent build' });
    await controller.handleMessage({ type: 'send', text: '/model mock-small' });
  });

  it('effort: chosen in the picker or with /effort, sent with the message, kept per engine', async () => {
    const sent = () => mock.log.filter((l) => l.path === '/chat/completions' && JSON.stringify(l.body.messages).includes('effort probe')).map((l) => l.body.reasoning_effort);
    // mock-large has two levels (opencode calls them variants); mock-small has none.
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mock', modelId: 'mock-large' } });
    expect(host.view!.providers.find((p) => p.id === 'mock')!.models.find((m) => m.modelId === 'mock-large')!.efforts!.map((e) => e.id)).toEqual(expect.arrayContaining(['low', 'high']));
    expect(host.view!.effort).toBeUndefined();
    await controller.handleMessage({ type: 'setEffort', effort: 'high' });
    expect(host.view!.effort).toBe('high');
    expect(host.state.get('effort.opencode')).toBe('high');
    await controller.handleMessage({ type: 'send', text: 'effort probe one' });
    await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt && texts(m.parts).join('').includes('effort probe one')));
    expect(sent().at(-1)).toBe('high');

    await controller.handleMessage({ type: 'send', text: '/effort low' });
    expect(host.view!.effort).toBe('low');
    expect(host.view!.notice).toMatchObject({ level: 'info', text: 'Effort: Low' });
    await controller.handleMessage({ type: 'send', text: '/effort' });
    expect(host.view!.notice!.text).toMatch(/^Effort for Mock Large: Low\. Levels: .*low.*high/);
    // A level the model does not have is refused, in the picker's message and in the command.
    await controller.handleMessage({ type: 'send', text: '/effort ultra' });
    expect(host.view!.notice).toMatchObject({ level: 'warn' });
    await controller.handleMessage({ type: 'setEffort', effort: 'ultra' });
    expect(host.view!.effort).toBe('low');

    // A model without the setting: nothing is sent, and the choice comes back with the model that has it.
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mock', modelId: 'mock-small' } });
    expect(host.view!.effort).toBeUndefined();
    await controller.handleMessage({ type: 'send', text: '/effort high' });
    expect(host.view!.notice!.text).toMatch(/has no effort setting/);
    await controller.handleMessage({ type: 'send', text: 'effort probe two' });
    await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt && texts(m.parts).join('').includes('effort probe two')));
    expect(sent().at(-1)).toBeUndefined();
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mock', modelId: 'mock-large' } });
    expect(host.view!.effort).toBe('low');

    await controller.handleMessage({ type: 'send', text: '/effort default' });
    expect(host.view!.effort).toBeUndefined();
    expect(host.state.get('effort.opencode')).toBeUndefined();
    await controller.handleMessage({ type: 'send', text: 'effort probe three' });
    await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt && texts(m.parts).join('').includes('effort probe three')));
    expect(sent().at(-1)).toBeUndefined();
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mock', modelId: 'mock-small' } });
  });

  it('/avatar toggles the companion and writes the setting', async () => {
    expect(host.view!.avatar).toEqual({ enabled: true, style: 'buddy', moves: 'all' });
    await controller.handleMessage({ type: 'send', text: '/avatar off' });
    expect(host.view!.avatar.enabled).toBe(false);
    expect(ctx.settings['avatar.enabled']).toBe(false);
    await controller.handleMessage({ type: 'send', text: '/avatar dots' });
    expect(host.view!.avatar).toEqual({ enabled: true, style: 'dots', moves: 'all' });
    await controller.handleMessage({ type: 'setAvatar', style: 'buddy' });
    expect(ctx.settings['avatar.style']).toBe('buddy');
    // Agent Smith's moves: the / menu row cycles all, subtle, off; anything else reads as all.
    await controller.handleMessage({ type: 'setAvatar', moves: 'subtle' });
    expect(host.view!.avatar.moves).toBe('subtle');
    expect(ctx.settings['avatar.moves']).toBe('subtle');
    await controller.handleMessage({ type: 'setAvatar', moves: 'bogus' as never });
    expect(ctx.settings['avatar.moves']).toBe('all');
  });

  it('offers Retry after a stopped reply and sends the same message again', async () => {
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.canRetry).toBe(false);
    await controller.handleMessage({ type: 'send', text: 'count slowly and carefully from one to twenty please [[slow]]' });
    await host.until((s) => s.activity !== 'idle' && s.messages.some((m) => m.role === 'assistant'), 30_000, 'reply started');
    await controller.handleMessage({ type: 'abort' });
    const stopped = await host.until((s) => s.activity === 'idle', 30_000, 'stopped');
    expect(stopped.canRetry).toBe(true);
    const users = stopped.messages.filter((m) => m.role === 'user').length;
    await controller.handleMessage({ type: 'retry' });
    expect(host.view!.canRetry).toBe(false);
    const again = await host.until((s) => s.messages.filter((m) => m.role === 'user').length === users + 1, 30_000, 'message sent again');
    expect(texts(again.messages.filter((m) => m.role === 'user').pop()!.parts).join('')).toContain('count slowly');
    await controller.handleMessage({ type: 'abort' });
    await host.until((s) => s.activity === 'idle', 30_000, 'stopped again');
    // The offer belongs to this conversation only.
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.canRetry).toBe(false);
  });

  it('send later: a message waits for its time, then is sent in its own conversation', async () => {
    controller.scheduleRetryMs = 300;
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'first, right away' });
    let v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt), 60_000, 'first reply');
    const home = v.sessionId!;
    const file = path.join(project.dir, 'later.txt');
    writeFileSync(file, 'LATER_MARKER');
    await controller.handleMessage({ type: 'addPaths', paths: [file] });
    const before = Date.now();
    await controller.handleMessage({ type: 'schedule', text: 'later, please', at: before + 2500 });
    v = host.view!;
    expect(v.scheduled).toMatchObject([{ engine: 'opencode', sessionId: home, text: 'later, please', model: v.model, agent: v.agent }]);
    expect(v.scheduled[0].attachments.map((a) => a.name)).toEqual(['later.txt']);
    expect(v.scheduled[0].sendAt).toBe(before + 2500);
    // The attachment went with it; the message box is free for the next message.
    expect(v.attachments).toEqual([]);
    expect(v.notice!.text).toMatch(/^Scheduled for today at \d\d:\d\d \(in less than a minute\)\. VS Code has to be open then\.$/);
    // Kept in VS Code's storage on this machine, so it survives a restart.
    expect(host.state.get<unknown[]>('sendLater')).toHaveLength(1);
    // Nothing is sent before its time, and the user can go on in another conversation.
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'addPaths', paths: [path.join(project.dir, 'opencode.json')] });
    expect(host.view!.sessionId).toBeUndefined();
    expect(host.view!.scheduled).toHaveLength(1);
    // When the time comes the chat opens that conversation and sends the message, attachment included.
    const sentAt = mock.log.length;
    await host.until((s) => s.scheduled.length === 0 && s.sessionId === home && s.messages.some((m) => m.role === 'user' && texts(m.parts).join('') === 'later, please'), 30_000, 'the scheduled message to be sent');
    expect(Date.now()).toBeGreaterThanOrEqual(before + 2400);
    v = await host.until((s) => s.activity === 'idle' && texts(s.messages.at(-1)!.parts).join('').includes('later, please'), 60_000, 'the reply to it');
    expect(JSON.stringify(mock.log.slice(sentAt).map((l) => l.body))).toContain('LATER_MARKER');
    expect(host.state.get<unknown[]>('sendLater')).toEqual([]);
    // What the user was attaching in the meantime is still in the message box.
    expect(v.attachments.map((a) => a.name)).toEqual(['opencode.json']);
    await controller.handleMessage({ type: 'removeAttachment', id: v.attachments[0].id });
  });

  it('send later: /later, queueing behind a reply, changing the time, editing and cancelling', async () => {
    controller.scheduleRetryMs = 300;
    await controller.handleMessage({ type: 'newSession' });
    // A time the chat cannot read, and a time with no message.
    await controller.handleMessage({ type: 'send', text: '/later sometime do it' });
    expect(host.view!.notice).toMatchObject({ level: 'warn' });
    expect(host.view!.notice!.text).toMatch(/^Start with when to send it/);
    await controller.handleMessage({ type: 'send', text: '/later 30m' });
    expect(host.view!.notice!.text).toMatch(/^Add the message after the time/);
    expect(host.view!.scheduled).toEqual([]);

    // Queue a message behind a reply that is still being written.
    await controller.handleMessage({ type: 'send', text: 'count slowly and carefully from one to twenty please [[slow]]' });
    let v = await host.until((s) => s.activity !== 'idle' && s.messages.some((m) => m.role === 'assistant'), 30_000, 'reply started');
    const session = v.sessionId!;
    await controller.handleMessage({ type: 'send', text: '/later next and now the follow-up' });
    // It shows under Queued, over the message box: no notice needed.
    expect(host.view!.scheduled).toMatchObject([{ text: 'and now the follow-up', sessionId: session, queued: true }]);
    // Still the first reply: nothing was interrupted.
    expect(host.view!.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    v = await host.until((s) => s.messages.filter((m) => m.role === 'user').length === 2 && s.scheduled.length === 0, 60_000, 'the queued message to follow');
    expect(texts(v.messages.filter((m) => m.role === 'user')[1].parts).join('')).toBe('and now the follow-up');
    // It was sent after the first reply had finished, not into it.
    expect(v.messages.filter((m) => m.role === 'assistant')[0].completedAt).toBeDefined();
    await host.until((s) => s.activity === 'idle', 60_000, 'the follow-up to finish');

    // Stop means stop: a message queued behind a reply the user stops waits for the user.
    await controller.handleMessage({ type: 'send', text: 'count slowly and carefully from one to twenty please [[slow]]' });
    await host.until((s) => s.activity !== 'idle', 30_000, 'second slow reply');
    await controller.handleMessage({ type: 'schedule', text: 'do not send this by yourself', at: Date.now() });
    await controller.handleMessage({ type: 'abort' });
    v = await host.until((s) => s.activity === 'idle' && !!s.scheduled[0]?.problem, 30_000, 'the queued message to be held');
    expect(v.scheduled[0].problem).toBe('You stopped the reply it was waiting for.');
    await sleep(900);
    expect(host.view!.scheduled).toHaveLength(1);
    const users = host.view!.messages.filter((m) => m.role === 'user').length;
    // Send now sends it.
    await controller.handleMessage({ type: 'scheduledSendNow', id: v.scheduled[0].id });
    await host.until((s) => s.scheduled.length === 0 && s.messages.filter((m) => m.role === 'user').length === users + 1, 30_000, 'send now');
    await host.until((s) => s.activity === 'idle', 60_000, 'its reply');

    // Later today: change the time, take it back into the message box, cancel another.
    await controller.handleMessage({ type: 'send', text: '/later 2h run the nightly checks' });
    await controller.handleMessage({ type: 'send', text: '/later tomorrow 9am write the summary' });
    v = host.view!;
    expect(v.scheduled.map((m) => m.text)).toEqual(['run the nightly checks', 'write the summary']);
    const [nightly, summary] = v.scheduled;
    expect(Math.abs(nightly.sendAt - (Date.now() + 2 * 3600_000))).toBeLessThan(5000);
    expect(new Date(summary.sendAt).getHours()).toBe(9);
    await controller.handleMessage({ type: 'scheduledReschedule', id: nightly.id, at: summary.sendAt + 3600_000 });
    // Soonest first.
    expect(host.view!.scheduled.map((m) => m.text)).toEqual(['write the summary', 'run the nightly checks']);
    const posted = host.posted.length;
    await controller.handleMessage({ type: 'scheduledEdit', id: summary.id });
    expect(host.posted.slice(posted)).toContainEqual({ type: 'insertText', text: 'write the summary' });
    await controller.handleMessage({ type: 'scheduledCancel', id: nightly.id });
    expect(host.view!.scheduled).toEqual([]);
    expect(host.state.get<unknown[]>('sendLater')).toEqual([]);
    // Too far away, and not in an untrusted workspace.
    await controller.handleMessage({ type: 'schedule', text: 'far', at: Date.now() + 90 * 86_400_000 });
    expect(host.view!.notice!.text).toMatch(/more than 60 days away/);
    expect(host.view!.scheduled).toEqual([]);
    await controller.handleMessage({ type: 'send', text: '/later' });
    expect(host.view!.notice!.text).toMatch(/^Send a message later with \/later <when> <message>/);
  });

  it('a message sent while a reply is being written waits its turn instead of being dropped', async () => {
    controller.scheduleRetryMs = 300;
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'count slowly and carefully from one to twenty please [[slow]]' });
    await host.until((s) => s.activity !== 'idle' && s.messages.some((m) => m.role === 'assistant'), 30_000, 'reply started');
    // Enter, or a click on Send, while the reply is still running.
    await controller.handleMessage({ type: 'send', text: 'and one more thing' });
    expect(host.view!.scheduled).toMatchObject([{ text: 'and one more thing', queued: true }]);
    expect(host.view!.messages.filter((m) => m.role === 'user')).toHaveLength(1);
    const v = await host.until((s) => s.messages.filter((m) => m.role === 'user').length === 2 && s.scheduled.length === 0, 60_000, 'the second message to follow');
    expect(texts(v.messages.filter((m) => m.role === 'user')[1].parts).join('')).toBe('and one more thing');
    expect(v.messages.filter((m) => m.role === 'assistant')[0].completedAt).toBeDefined();
    await host.until((s) => s.activity === 'idle', 60_000, 'its reply');
  });

  it('the queue: change a message where it is, reorder, remove and undo, send later', async () => {
    controller.scheduleRetryMs = 300;
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'count slowly and carefully from one to twenty please [[slow]]' });
    await host.until((s) => s.activity !== 'idle' && s.messages.some((m) => m.role === 'assistant'), 30_000, 'reply started');
    for (const t of ['first queued', 'second queued', 'third queued']) await controller.handleMessage({ type: 'send', text: t });
    const order = () => host.view!.scheduled.filter((m) => m.queued).sort((a, b) => a.sendAt - b.sendAt).map((m) => m.text);
    expect(order()).toEqual(['first queued', 'second queued', 'third queued']);
    const [first, second, third] = [...host.view!.scheduled].sort((a, b) => a.sendAt - b.sendAt);
    // Edit in place: the message box is left alone.
    const posted = host.posted.length;
    await controller.handleMessage({ type: 'scheduledUpdate', id: second.id, text: '  second, changed  ' });
    expect(order()).toEqual(['first queued', 'second, changed', 'third queued']);
    expect(host.posted.slice(posted).some((m) => m.type === 'insertText')).toBe(false);
    // Reorder: the third goes first, then the first goes last.
    await controller.handleMessage({ type: 'scheduledMove', id: third.id, index: 0 });
    expect(order()).toEqual(['third queued', 'first queued', 'second, changed']);
    await controller.handleMessage({ type: 'scheduledMove', id: first.id, index: 5 });
    expect(order()).toEqual(['third queued', 'second, changed', 'first queued']);
    // Remove, then Undo puts it back where it was.
    const removed = host.view!.scheduled.find((m) => m.id === second.id)!;
    await controller.handleMessage({ type: 'scheduledCancel', id: second.id });
    expect(order()).toEqual(['third queued', 'first queued']);
    await controller.handleMessage({ type: 'scheduledRestore', item: removed });
    expect(order()).toEqual(['third queued', 'second, changed', 'first queued']);
    // Send later takes it off the queue and onto the Scheduled list.
    await controller.handleMessage({ type: 'scheduledReschedule', id: first.id, at: Date.now() + 3600_000 });
    expect(order()).toEqual(['third queued', 'second, changed']);
    expect(host.view!.scheduled.find((m) => m.id === first.id)).toMatchObject({ queued: undefined });
    await controller.handleMessage({ type: 'scheduledCancel', id: first.id });
    // An emptied text with nothing attached removes it.
    await controller.handleMessage({ type: 'scheduledUpdate', id: second.id, text: '   ' });
    expect(order()).toEqual(['third queued']);
    // What is left goes out, in order, once the reply is done.
    const v = await host.until((s) => s.scheduled.length === 0 && s.messages.filter((m) => m.role === 'user').length === 2, 60_000, 'the queue to be sent');
    expect(texts(v.messages.filter((m) => m.role === 'user')[1].parts).join('')).toBe('third queued');
    await host.until((s) => s.activity === 'idle', 60_000, 'its reply');
  });

  it('Stop and send, on an engine that cannot take a message during a reply (OpenCode 1)', async () => {
    controller.scheduleRetryMs = 300;
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.capabilities.steer).toBe(false);
    await controller.handleMessage({ type: 'send', text: 'count slowly and carefully from one to twenty please [[slow]]' });
    await host.until((s) => s.activity !== 'idle' && s.messages.some((m) => m.role === 'assistant'), 30_000, 'reply started');
    await controller.handleMessage({ type: 'send', text: 'waits behind' });
    // From the message box (Ctrl+Enter, after the card): the reply stops, and this goes first.
    await controller.handleMessage({ type: 'steer', text: 'STOP_AND_SEND_MARKER', stop: true });
    let v = await host.until((s) => s.messages.filter((m) => m.role === 'user').length === 2, 60_000, 'stop and send');
    expect(texts(v.messages.filter((m) => m.role === 'user')[1].parts).join('')).toBe('STOP_AND_SEND_MARKER');
    // The other one was not held by the stop: it follows.
    v = await host.until((s) => s.messages.filter((m) => m.role === 'user').length === 3 && s.scheduled.length === 0, 60_000, 'the one behind it');
    expect(texts(v.messages.filter((m) => m.role === 'user')[2].parts).join('')).toBe('waits behind');
    await host.until((s) => s.activity === 'idle', 60_000, 'its reply');
    // "Don't ask again" is remembered per engine.
    await controller.handleMessage({ type: 'steerNoAsk', engine: 'opencode', on: true });
    expect(host.view!.steerNoAsk).toEqual(['opencode']);
    expect(host.state.get('steer.stopWithoutAsking')).toEqual(['opencode']);
    await controller.handleMessage({ type: 'steerNoAsk', engine: 'opencode', on: false });
    expect(host.view!.steerNoAsk).toEqual([]);
  });

  it('a message the server refuses does not leave the chat stuck on "working": Enter and Send work again', async () => {
    const engine = engines.get('opencode') as OpencodeEngine;
    const realSend = engine.sendPrompt.bind(engine);
    controller.errorCheckMs = 200;
    await controller.handleMessage({ type: 'newSession' });
    // What an attachment the server cannot open did before 0.16.1: the request is accepted, the message is then
    // refused with an error, and no "idle" follows.
    const badUrl = process.platform === 'win32' ? 'file:///no-drive/notes.txt' : 'file://some-host/notes.txt';
    engine.sendPrompt = async (sessionId, input) => {
      const api = (engine as unknown as { api(): { post(path: string, body: unknown): Promise<unknown> } }).api();
      await api.post(`session/${sessionId}/prompt_async`, { parts: [{ type: 'text', text: input.text }, { type: 'file', mime: 'text/plain', filename: 'notes.txt', url: badUrl }], model: { providerID: input.model!.providerId, modelID: input.model!.modelId } });
    };
    try {
      await controller.handleMessage({ type: 'send', text: 'read the attachment' });
      const refused = await host.until((s) => s.notice?.level === 'error', 30_000, 'the server\'s error');
      expect(refused.notice!.text).toMatch(/File URL/);
      // What went wrong, not a stack trace.
      expect(refused.notice!.text).not.toMatch(/\.js:\d+/);
      expect(refused.notice!.text.length).toBeLessThan(200);
      await host.until((s) => s.activity === 'idle', 10_000, 'the chat to be free again');
    } finally {
      engine.sendPrompt = realSend;
      controller.errorCheckMs = 1_500;
    }
    // The next message goes straight out.
    await controller.handleMessage({ type: 'send', text: 'hello again' });
    const v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt), 60_000, 'the next reply');
    expect(texts(v.messages.filter((m) => m.role === 'assistant').pop()!.parts).join('')).toContain('hello again');
    expect(v.scheduled).toEqual([]);
  });

  it('a reply whose end the engine never announced is noticed, and a message typed meanwhile is sent', async () => {
    controller.scheduleRetryMs = 300;
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'short one' });
    await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt), 60_000, 'first reply');
    // The view says "working" although the engine is done: the lost "idle" event.
    (controller as unknown as { set(p: Partial<ViewState>): void }).set({ activity: 'busy' });
    expect(host.view!.activity).toBe('busy');
    await controller.handleMessage({ type: 'send', text: 'are you still there' });
    const v = await host.until((s) => s.activity === 'idle' && s.messages.filter((m) => m.role === 'user').length === 2 && s.messages.filter((m) => m.role === 'assistant' && !!m.completedAt).length === 2, 60_000, 'the message to go out');
    expect(v.scheduled).toEqual([]);

    // Nobody types: the quiet engine is asked by itself.
    controller.activityCheckMs = 300;
    (controller as unknown as { set(p: Partial<ViewState>): void }).set({ activity: 'busy' });
    (controller as unknown as { watchActivity(): void }).watchActivity();
    await host.until((s) => s.activity === 'idle', 10_000, 'the stale "working" to clear');
    controller.activityCheckMs = 15_000;
  });

  it('send later: scheduled messages come back after a restart, and missed ones wait when that is the setting', async () => {
    const now = Date.now();
    const saved = [
      { id: 'later_missed', engine: 'opencode', text: 'was due an hour ago', attachments: [], sendAt: now - 3600_000, createdAt: now - 7200_000 },
      { id: 'later_future', engine: 'opencode', text: 'due tomorrow', attachments: [], sendAt: now + 86_400_000, createdAt: now },
      { id: 'later_gone', engine: 'not-an-engine', text: 'engine removed', attachments: [], sendAt: now + 1000, createdAt: now },
      { nonsense: true },
    ];
    const restart = (sendMissed: boolean) => {
      const store = new MemoryStore();
      void store.update('sendLater', saved);
      const h = new FakeHost(ctx);
      h.state = store;
      ctx.settings['chat.sendLater.sendMissed'] = sendMissed;
      const c = new ChatController(engines, new UsageLedger(new MemoryStore()), h);
      const scheduled = c.viewState.scheduled;
      c.dispose();
      delete ctx.settings['chat.sendLater.sendMissed'];
      return scheduled;
    };
    // By default a missed message is sent when the chat is running again: it is simply due.
    expect(restart(true).map((m) => [m.id, m.held])).toEqual([['later_missed', undefined], ['later_future', undefined]]);
    // Turned off: it waits under Scheduled until the user sends it.
    expect(restart(false).map((m) => [m.id, m.held])).toEqual([['later_missed', true], ['later_future', undefined]]);
  });

  it('/preview asks for a visual answer: the instructions go to the model, the chat shows the request', async () => {
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: '/preview' });
    expect(host.view!.notice!.text).toMatch(/^Ask for a visual answer with \/preview <request>/);
    const before = mock.log.length;
    await controller.handleMessage({ type: 'send', text: '/preview a chart of the build times' });
    const v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt), 60_000, 'reply');
    const sent = texts(v.messages[0].parts).join('');
    expect(sent.startsWith('a chart of the build times\n\n<!-- opencode-hub: html-preview -->')).toBe(true);
    expect(JSON.stringify(mock.log.slice(before).map((l) => l.body))).toContain('fenced code block whose language is `html-preview`');
    expect(v.htmlPreview).toBe(true);
    // Saving a preview goes through the host's save dialog.
    await controller.handleMessage({ type: 'saveHtml', html: '<!DOCTYPE html><p>x</p>' });
    expect(host.saved.at(-1)).toEqual({ name: 'preview.html', content: '<!DOCTYPE html><p>x</p>' });
    // "Open in editor" on a long step output shows the whole text in an editor tab.
    await controller.handleMessage({ type: 'openText', text: 'line 1\nline 2' });
    expect(host.texts).toEqual(['line 1\nline 2']);
  });

  it('remembers recently used models, newest first', async () => {
    const all = host.view!.providers.flatMap((p) => p.models);
    const [a, b] = [all.find((m) => m.modelId === 'mock-large')!, all.find((m) => m.modelId === 'mock-small')!];
    await controller.handleMessage({ type: 'setModel', model: { providerId: a.providerId, modelId: a.modelId } });
    await controller.handleMessage({ type: 'setModel', model: { providerId: b.providerId, modelId: b.modelId } });
    expect(host.view!.recentModels.slice(0, 2).map((m) => m.modelId)).toEqual(['mock-small', 'mock-large']);
    await controller.handleMessage({ type: 'setModel', model: { providerId: b.providerId, modelId: b.modelId } });
    expect(host.view!.recentModels.filter((m) => m.modelId === 'mock-small')).toHaveLength(1);
  });

  it('/zoom scales the chat text within limits and /move docks the chat', async () => {
    expect(host.view!.zoom).toBe(1);
    await controller.handleMessage({ type: 'send', text: '/zoom in' });
    await controller.handleMessage({ type: 'zoom', delta: 0.1 });
    expect(host.view!.zoom).toBe(1.2);
    expect(ctx.settings['chat.zoom']).toBe(1.2);
    await controller.handleMessage({ type: 'send', text: '/zoom 150%' });
    expect(host.view!.zoom).toBe(1.5);
    await controller.handleMessage({ type: 'send', text: '/zoom 9' });
    expect(host.view!.zoom).toBe(1.6);
    await controller.handleMessage({ type: 'send', text: '/zoom out' });
    expect(host.view!.zoom).toBe(1.5);
    await controller.handleMessage({ type: 'send', text: '/zoom reset' });
    expect(host.view!.zoom).toBe(1);

    await controller.handleMessage({ type: 'send', text: '/move right' });
    await controller.handleMessage({ type: 'moveView', to: 'editor' });
    host.pickByLabel(/Left side bar/);
    await controller.handleMessage({ type: 'send', text: '/move' });
    expect(host.moved).toEqual(['right', 'editor', 'left']);
  });

  it('batches streamed tokens instead of posting one message per token', async () => {
    await controller.handleMessage({ type: 'newSession' });
    const before = host.posted.length;
    await controller.handleMessage({ type: 'send', text: 'a reasonably long message so that the reply streams back in many small chunks of text' });
    const v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt));
    const sent = host.posted.slice(before);
    const batches = sent.filter((m) => m.type === 'events');
    const streamed = sent.reduce((n, m) => n + (m.type === 'events' ? m.events.length : m.type === 'event' ? 1 : 0), 0);
    expect(batches.length).toBeGreaterThan(0);
    expect(streamed).toBeGreaterThan(sent.filter((m) => m.type === 'events' || m.type === 'event').length);
    // Nothing is lost or reordered by batching.
    expect(texts(v.messages[1].parts)).toEqual(['MOCK[mock-small]: a reasonably long message so that the reply streams back in many small chunks of text']);
  });

  it('switches to the Direct BYOK engine and back, keeping separate sessions and combined usage', async () => {
    await controller.handleMessage({ type: 'send', text: '/engine byok' });
    let v = await host.until((s) => s.engine === 'direct' && !s.loading, 20_000, 'direct engine');
    expect(v.providers.map((p) => p.id)).toEqual(['mockoai']);
    expect(v.model).toEqual({ providerId: 'mockoai', modelId: 'mock-large' });
    expect(v.sessions).toEqual([]);
    expect(v.capabilities).toMatchObject({ undo: false, share: false, mcpToggle: true });
    expect(v.commands.some((c) => c.name === 'greet')).toBe(false);
    await host.until((s) => s.mcp.some((m) => m.name === 'localmcp' && m.status === 'connected'), 20_000, 'local MCP').catch(async () => {
      await controller.handleMessage({ type: 'mcpRefresh' });
      await host.until((s) => s.mcp.some((m) => m.name === 'localmcp' && m.status === 'connected'), 20_000, 'local MCP after refresh');
    });

    await controller.handleMessage({ type: 'send', text: 'direct hello' });
    v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt));
    expect(texts(v.messages[1].parts)).toEqual(['MOCK[mock-large]: direct hello']);
    v = await host.until((s) => !!s.usage?.byModel.some((r) => r.engine === 'direct'), 10_000, 'direct usage row');
    expect(v.usage!.byModel.map((r) => r.engine)).toEqual(expect.arrayContaining(['opencode', 'direct']));
    expect(v.sessionUsage).toMatchObject({ engine: 'direct', messages: 1 });

    // The model asks before it goes on: the questions show up in the chat, and the answers
    // (a typed one here) go back to it. Nothing is asked for approval on the way.
    const ask = { questions: [{ question: 'Which port?', header: 'Port', options: [{ label: '3000' }, { label: '8080' }] }, { question: 'TLS?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
    await controller.handleMessage({ type: 'send', text: `set it up [[tool:ask_user ${JSON.stringify(ask)}]]` });
    v = await host.until((s) => s.questions.length === 1, 20_000, 'question from the model');
    expect(v.questions[0].questions.map((q) => q.question)).toEqual(['Which port?', 'TLS?']);
    expect(v.permissions).toEqual([]);
    expect(v.activity).not.toBe('idle');
    await controller.handleMessage({ type: 'questionReply', requestId: v.questions[0].id, answers: [['4321, it is the only free one'], ['Yes']] });
    v = await host.until((s) => s.activity === 'idle' && s.questions.length === 0 && s.messages.some((m) => texts(m.parts).join('').includes('TOOL_RESULT')), 20_000, 'answer read back');
    expect(texts(v.messages.at(-1)!.parts).join('')).toBe('TOOL_RESULT: Q: Which port?\nA: 4321, it is the only free one\n\nQ: TLS?\nA: Yes');

    await controller.handleMessage({ type: 'send', text: '/undo' });
    expect(host.view!.notice!.text).toMatch(/not supported by the Direct BYOK engine/);

    await controller.handleMessage({ type: 'setEngine', engine: 'opencode' });
    v = await host.until((s) => s.engine === 'opencode' && !s.loading, 20_000, 'back to opencode');
    expect(v.sessions.length).toBeGreaterThan(0);
    expect(host.state.get('engine')).toBe('opencode');
  });

  it('Steer now on Direct BYOK: the agent reads the message in the same turn, and it is labelled', async () => {
    await controller.handleMessage({ type: 'setEngine', engine: 'direct' });
    await host.until((s) => s.engine === 'direct' && !s.loading && !!s.model, 20_000, 'direct engine');
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.capabilities.steer).toBe(true);
    const sentAt = mock.log.length;
    await controller.handleMessage({ type: 'send', text: 'count slowly and carefully from one to twenty please [[slow]]' });
    await host.until((s) => s.activity !== 'idle' && s.messages.some((m) => m.role === 'assistant' && m.parts.length > 0), 30_000, 'reply started');
    let statuses = 0;
    const seen = host.posted.length;
    await controller.handleMessage({ type: 'steer', text: 'STEER_MARKER and keep it short' });
    // Handed over, not queued; shown as waiting until the agent reads it.
    expect(host.view!.scheduled).toEqual([]);
    expect(host.view!.steering).toMatchObject([{ text: 'STEER_MARKER and keep it short' }]);
    const v = await host.until((s) => s.activity === 'idle' && s.steering.length === 0 && s.messages.filter((m) => m.role === 'user').length === 2, 60_000, 'the steered turn to end');
    const users = v.messages.filter((m) => m.role === 'user');
    expect(users[1].steered).toBe(true);
    expect(v.steered).toContain(users[1].id);
    // Answered in the same turn: the reply goes on after it.
    expect(v.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(texts(v.messages[3].parts).join('')).toContain('STEER_MARKER');
    const bodies = JSON.stringify(mock.log.slice(sentAt).map((l) => l.body));
    expect(bodies).toContain('The user sent a new message while you were working:\\nSTEER_MARKER');
    for (const m of host.posted.slice(seen)) if (m.type === 'patch' && m.patch.activity === 'idle') statuses++;
    expect(statuses).toBe(1);
    // The label stays when the conversation is opened again.
    const sid = v.sessionId!;
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.steered).toEqual([]);
    await controller.handleMessage({ type: 'switchSession', sessionId: sid });
    await host.until((s) => s.sessionId === sid && s.messages.length === 4, 10_000, 'session reopened');
    expect(host.view!.steered).toContain(users[1].id);
    await controller.handleMessage({ type: 'setEngine', engine: 'opencode' });
    await host.until((s) => s.engine === 'opencode' && !s.loading, 20_000, 'back to opencode');
  });

  it('shows the models an engine listed last time at once, and replaces them when the fresh list arrives', async () => {
    // Hold back an engine's answer, to see what the chat shows while it is still asking.
    const hold = (engine: Engine) => {
      const real = engine.listProviders.bind(engine);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let asked = 0;
      engine.listProviders = async () => {
        asked++;
        await gate;
        return real();
      };
      return { release, asked: () => asked, restore: () => void (engine.listProviders = real) };
    };

    // Switching to an engine used before: its models and the selected one are there while it is still being asked.
    const direct = engines.get('direct')!;
    let held = hold(direct);
    let switching = controller.handleMessage({ type: 'setEngine', engine: 'direct' });
    let v = await host.until((s) => s.engine === 'direct' && s.providers.some((p) => p.id === 'mockoai' && p.models.length > 0) && !!s.model, 10_000, 'saved Direct BYOK models');
    expect(v.loading).toBe(true);
    expect(v.model).toEqual({ providerId: 'mockoai', modelId: 'mock-large' });
    held.release();
    await switching;
    held.restore();
    expect(held.asked()).toBeGreaterThan(0);
    expect(host.view!.loading).toBe(false);
    expect(host.view!.providers.map((p) => p.id)).toEqual(['mockoai']);

    const opencode = engines.get('opencode')!;
    held = hold(opencode);
    switching = controller.handleMessage({ type: 'setEngine', engine: 'opencode' });
    v = await host.until((s) => s.engine === 'opencode' && s.providers.some((p) => p.id === 'mock') && !!s.model && s.agents.length > 0, 10_000, 'saved opencode models');
    expect(v.loading).toBe(true);
    expect(v.commands.some((c) => c.name === 'greet')).toBe(true);
    held.release();
    await switching;
    held.restore();

    // A new window (new controller, new engine object, nothing in memory) reads the saved list from disk.
    await controller.flush();
    const host2 = new FakeHost(ctx);
    await host2.state.update('engine', 'direct');
    const direct2 = new DirectEngine(ctx, mcp);
    held = hold(direct2);
    const controller2 = new ChatController(new Map<EngineId, Engine>([['direct', direct2]]), new UsageLedger(new MemoryStore()), host2);
    try {
      await controller2.handleMessage({ type: 'ready' });
      const activating = controller2.activate();
      const v2 = await host2.until((s) => s.providers.some((p) => p.id === 'mockoai' && p.models.some((m) => m.modelId === 'mock-small')) && !!s.model, 10_000, 'models from the saved list');
      expect(v2.loading).toBe(true);
      // No model was chosen in this window, so the one that was selected when the list was saved is.
      expect(v2.model).toEqual({ providerId: 'mockoai', modelId: 'mock-large' });
      held.release();
      await activating;
      expect(host2.view!.loading).toBe(false);
      expect(host2.view!.providers.map((p) => p.id)).toEqual(['mockoai']);
    } finally {
      held.release();
      controller2.dispose();
      await direct2.dispose();
    }
  });

  it('a model list that fails to arrive, or arrives empty, is asked for again and never replaces or saves over a good one', async () => {
    await controller.flush();
    const ctx2 = makeContext({ cwd: project.dir, env: project.env, settings: ctx.settings });
    await ctx2.secrets.set(secretKeyFor('mockoai'), 'k');
    const host2 = new FakeHost(ctx2);
    await host2.state.update('engine', 'direct');
    const direct2 = new DirectEngine(ctx2, mcp);
    const real = direct2.listProviders.bind(direct2);
    // First the engine cannot be asked, then it answers with nothing, then with its models.
    const answers: ('fail' | 'empty')[] = ['fail', 'fail', 'empty'];
    let asked = 0;
    direct2.listProviders = async () => {
      asked++;
      const next = answers.shift();
      if (next === 'fail') throw new Error('the provider did not answer');
      return next === 'empty' ? [] : real();
    };
    const controller2 = new ChatController(new Map<EngineId, Engine>([['direct', direct2]]), new UsageLedger(new MemoryStore()), host2);
    controller2.catalogRetryScale = 0.05;
    const states: string[] = [];
    try {
      await controller2.handleMessage({ type: 'ready' });
      await controller2.activate();
      // Activation is over without a list: the picker says it is still loading, and the model picker command says the same.
      expect(host2.view!.loading).toBe(false);
      expect(host2.view!.providers).toEqual([]);
      expect(host2.view!.modelList).toEqual({ state: 'loading' });
      await controller2.pickModel();
      expect(host2.view!.notice).toMatchObject({ level: 'warn', text: 'The models of Direct BYOK are still loading. Try again in a moment.' });
      const seen = host2.posted.length;
      const v = await host2.until((s) => s.providers.some((p) => p.id === 'mockoai' && p.models.length > 0), 10_000, 'the models after two failures and an empty answer');
      for (const m of host2.posted.slice(seen)) if (m.type === 'patch' && m.patch.modelList) states.push(m.patch.modelList.state);
      expect(asked).toBeGreaterThanOrEqual(4);
      expect(v.model?.providerId).toBe('mockoai');
      await host2.until((s) => s.modelList.state === 'ready', 5000, 'the list to be marked as there');
      // The first list of a start is not announced as a provider that was just connected.
      expect(host2.posted.some((m) => m.type === 'patch' && /^Connected:/.test(m.patch.notice?.text ?? ''))).toBe(false);
      expect(states.filter((s) => s !== 'ready')).toEqual(['checking']);

      // Later the provider stops answering: the list on screen stays, and so does the saved copy.
      await controller2.flush();
      answers.push('fail', 'fail', 'fail', 'fail', 'fail', 'fail', 'fail');
      controller2.catalogRetryScale = 0.001;
      controller2.onModelsConfigChanged();
      await host2.until(() => answers.length === 0, 10_000, 'every retry to have been made');
      await sleep(100);
      expect(host2.view!.providers.some((p) => p.id === 'mockoai' && p.models.length > 0)).toBe(true);
      expect(host2.view!.modelList).toEqual({ state: 'ready' });
      await controller2.flush();
      const saved = readdirSync(path.join(ctx2.storageDir, 'catalog')).filter((n) => n.startsWith('direct-'));
      expect(saved).toHaveLength(1);
      expect(JSON.parse(readFileSync(path.join(ctx2.storageDir, 'catalog', saved[0]), 'utf8')).snapshot.providers[0].models.length).toBeGreaterThan(0);
    } finally {
      controller2.dispose();
      await direct2.dispose();
      ctx2.cleanup();
    }
  });

  it('picks up a model its provider has just released, and lets go of one it retired, without a restart', async () => {
    const direct = engines.get('direct') as DirectEngine;
    const ids = (v = host.view!) => v.providers.flatMap((p) => p.models.map((m) => m.modelId));
    await controller.handleMessage({ type: 'setEngine', engine: 'direct' });
    expect(ids()).toEqual(['mock-large', 'mock-small']);
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mockoai', modelId: 'mock-large' } });
    const asked = () => mock.log.filter((l) => l.path === '/models').length;
    try {
      // The provider releases a model. Nothing happens by itself within the same few seconds…
      mock.models.push('mock-next');
      let before = asked();
      await controller.handleMessage({ type: 'modelsShown' });
      await new Promise((r) => setTimeout(r, 400));
      expect(asked()).toBe(before);
      expect(ids()).not.toContain('mock-next');

      // …but opening the model picker a little later asks the provider again.
      direct.modelRecheckMs = 0;
      controller.modelCheckIntervalMs = 0;
      await controller.handleMessage({ type: 'modelsShown' });
      let v = await host.until((s) => ids(s).includes('mock-next'), 10_000, 'the new model in the picker');
      expect(ids(v)).toEqual(['mock-large', 'mock-next', 'mock-small']);
      expect(v.model).toEqual({ providerId: 'mockoai', modelId: 'mock-large' });
      expect(asked()).toBe(before + 1);
      // It can be used straight away.
      await controller.handleMessage({ type: 'setModel', model: { providerId: 'mockoai', modelId: 'mock-next' } });
      await controller.handleMessage({ type: 'send', text: 'hello new model' });
      v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => texts(m.parts).join('') === 'MOCK[mock-next]: hello new model'), 20_000, 'a reply from the new model');

      // So does a window that was simply left open: the next time it comes into view after a while…
      mock.models.push('mock-later');
      controller.catalogMaxAgeMs = 0;
      controller.onShown();
      await host.until((s) => ids(s).includes('mock-later'), 10_000, 'the model released while the window was open');
      // …or when a reply finishes.
      mock.models.push('mock-latest');
      await controller.handleMessage({ type: 'send', text: 'and one more' });
      await host.until((s) => ids(s).includes('mock-latest'), 20_000, 'the model released during a conversation');

      // The provider retires the selected model: it leaves the list and another one is selected.
      mock.models.splice(mock.models.indexOf('mock-next'), 1);
      await host.until((s) => s.activity === 'idle');
      await controller.handleMessage({ type: 'modelsShown' });
      v = await host.until((s) => !ids(s).includes('mock-next'), 10_000, 'the retired model gone');
      expect(ids(v)).toEqual(['mock-large', 'mock-later', 'mock-latest', 'mock-small']);
      expect(v.model).toEqual({ providerId: 'mockoai', modelId: 'mock-large' });

      // A provider that cannot be reached keeps the list it had.
      before = asked();
      const real = ctx.settings['providers'];
      ctx.settings['providers'] = (real as { id: string; baseUrl: string }[]).map((p) => (p.id === 'mockoai' ? { ...p, baseUrl: 'http://127.0.0.1:9/v1' } : p));
      await controller.handleMessage({ type: 'modelsShown' });
      await new Promise((r) => setTimeout(r, 600));
      ctx.settings['providers'] = real;
      expect(ids()).toEqual(['mock-large', 'mock-later', 'mock-latest', 'mock-small']);

      // The saved copy that the next window starts from has the new list too.
      await controller.handleMessage({ type: 'modelsShown' });
      await host.until(() => asked() > before, 10_000, 'the provider asked again');
      await controller.flush();
      const saved = await new CatalogCache(path.join(ctx.storageDir, 'catalog')).get('direct', host.cwd());
      expect(saved!.providers.flatMap((p) => p.models.map((m) => m.modelId))).toEqual(['mock-large', 'mock-later', 'mock-latest', 'mock-small']);
    } finally {
      mock.models.splice(0, mock.models.length, 'mock-small', 'mock-large');
      direct.modelRecheckMs = 10_000;
      controller.modelCheckIntervalMs = 15_000;
      controller.catalogMaxAgeMs = 10 * 60_000;
      direct.invalidateModels();
      await controller.handleMessage({ type: 'setEngine', engine: 'opencode' });
    }
  });

  it('opencode: opening the model picker asks the server again, so its catalogue is never a stale copy', async () => {
    const opencode = engines.get('opencode')!;
    const real = opencode.listProviders.bind(opencode);
    let asked = 0;
    // The server now reports one more model than a moment ago, as it does after its catalogue updates.
    opencode.listProviders = async () => {
      asked++;
      const providers = await real();
      return providers.map((p) => (p.id === 'mock' ? { ...p, models: [...p.models, { providerId: 'mock', modelId: 'mock-brand-new', name: 'Mock Brand New' }] } : p));
    };
    controller.modelCheckIntervalMs = 0;
    try {
      await controller.handleMessage({ type: 'modelsShown' });
      const v = await host.until((s) => s.providers.some((p) => p.models.some((m) => m.modelId === 'mock-brand-new')), 10_000, 'the model the server now lists');
      expect(asked).toBeGreaterThan(0);
      expect(v.model).toEqual(host.state.get('model.opencode'));
    } finally {
      opencode.listProviders = real;
      await controller.handleMessage({ type: 'modelsShown' });
      await host.until((s) => !s.providers.some((p) => p.models.some((m) => m.modelId === 'mock-brand-new')), 10_000, 'back to the real list');
      controller.modelCheckIntervalMs = 15_000;
    }
  });

  it('lists every provider\'s models newest first, whatever order the engine gave them in', async () => {
    const opencode = engines.get('opencode')!;
    const real = opencode.listProviders.bind(opencode);
    // A provider with models of several makers, in no order, as an account's own list can be.
    const listed = ['gpt-4.1', 'claude-sonnet-4-5', 'gpt-5.5-mini', 'claude-3-5-haiku-20241022', 'gpt-5', 'claude-opus-5-5', 'gpt-5.5', 'claude-sonnet-5-5'];
    opencode.listProviders = async () => [...(await real()), { id: 'zoo', name: 'Zoo', connected: true, models: listed.map((modelId) => ({ providerId: 'zoo', modelId, name: modelId })) }];
    controller.modelCheckIntervalMs = 0;
    const selected = host.view!.model;
    try {
      await controller.handleMessage({ type: 'modelsShown' });
      const v = await host.until((s) => s.providers.some((p) => p.id === 'zoo'), 10_000, 'the new provider');
      expect(v.providers.find((p) => p.id === 'zoo')!.models.map((m) => m.modelId)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-5.5', 'gpt-5.5-mini', 'claude-sonnet-4-5', 'gpt-5', 'claude-3-5-haiku-20241022', 'gpt-4.1']);
      // Sorting the list does not change which model is selected.
      expect(v.model).toEqual(selected);
    } finally {
      opencode.listProviders = real;
      await controller.handleMessage({ type: 'modelsShown' });
      await host.until((s) => !s.providers.some((p) => p.id === 'zoo'), 10_000, 'back to the real list');
      controller.modelCheckIntervalMs = 15_000;
    }
  });

  it('all projects: lists the other folders\' sessions, opens one to read without touching the chat, and hands it to its folder', async () => {
    // A session in another folder of the same user, made by the same opencode.
    const elsewhere = path.join(path.dirname(project.dir), 'docs-site');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(path.join(elsewhere, 'opencode.json'), readFileSync(path.join(project.dir, 'opencode.json')));
    const otherCtx = makeContext({ cwd: elsewhere, env: project.env, settings: { 'opencode.path': bin } });
    const other = new OpencodeEngine(otherCtx);
    expect((await other.start()).state).toBe('ready');
    const theirs = await other.createSession('Check the docs build');
    const rec = record(other);
    await other.sendPrompt(theirs.id, { text: 'is the docs build green', attachments: [], model: { providerId: 'mock', modelId: 'mock-small' } });
    await rec.waitIdle(theirs.id, 60_000);
    await other.dispose();
    otherCtx.cleanup();

    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'a chat in this project' });
    const before = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt), 60_000, 'a reply here');
    expect(before.folder).toBe(project.dir);
    expect(before.allSessions).toBeUndefined();
    expect(before.sessions.map((s) => s.id)).not.toContain(theirs.id);

    await controller.handleMessage({ type: 'sessionsAll' });
    const listed = host.view!.allSessions!;
    // Only other folders' sessions: this project's own are in the history already.
    const found = listed.find((s) => s.id === theirs.id)!;
    expect(found).toMatchObject({ engine: 'opencode', title: 'Check the docs build' });
    expect(sameDir(found.directory, elsewhere), `${found.directory} is ${elsewhere}`).toBe(true);
    for (const s of listed) expect(sameDir(s.directory, project.dir), `${s.title} is of another folder`).toBe(false);
    for (const s of host.view!.sessions) expect(listed.map((x) => x.id)).not.toContain(s.id);

    // Read it: the open session, its messages and the engine are as they were.
    await controller.handleMessage({ type: 'peekSession', sessionId: theirs.id, engine: 'opencode' });
    const peeked = host.view!;
    expect(peeked.peek!.session).toMatchObject({ id: theirs.id, directory: found.directory });
    expect(texts(peeked.peek!.messages.find((m) => m.role === 'user')!.parts).join('')).toBe('is the docs build green');
    expect(texts(peeked.peek!.messages.find((m) => m.role === 'assistant')!.parts).join('')).toContain('is the docs build green');
    expect(peeked.sessionId).toBe(before.sessionId);
    expect(peeked.messages).toEqual(before.messages);
    expect(peeked.sessions.map((s) => s.id)).not.toContain(theirs.id);

    // Use it as context in this chat.
    await controller.handleMessage({ type: 'attachSession', sessionId: theirs.id, engine: 'opencode' });
    expect(host.view!.attachments).toHaveLength(1);
    expect(host.view!.attachments[0]).toMatchObject({ name: 'Session: Check the docs build', mime: 'text/markdown' });
    expect(host.view!.attachments[0].text).toContain('is the docs build green');
    await controller.handleMessage({ type: 'removeAttachment', id: host.view!.attachments[0].id });

    // Open its folder: the window is asked for that folder, and for that session in it.
    await controller.handleMessage({ type: 'openSessionFolder', sessionId: theirs.id, engine: 'opencode' });
    expect(host.folders).toEqual([{ directory: found.directory, then: { engine: 'opencode', sessionId: theirs.id } }]);
    await controller.handleMessage({ type: 'peekClose' });
    expect(host.view!.peek).toBeUndefined();
    expect(host.view!.sessionId).toBe(before.sessionId);

    // A session that is not in the list (any more) is refused, not guessed at.
    await controller.handleMessage({ type: 'peekSession', sessionId: 'ses_unknown', engine: 'opencode' });
    expect(host.view!.peek).toBeUndefined();
    expect(host.view!.notice).toMatchObject({ level: 'warn', text: 'That session is no longer in the list.' });
    await controller.handleMessage({ type: 'openSessionFolder', sessionId: 'ses_unknown', engine: 'opencode' });
    expect(host.folders).toHaveLength(1);

    // A window that was opened for a session opens it when the chat starts.
    const mine = (await engines.get('opencode')!.listSessions())[1] ?? (await engines.get('opencode')!.listSessions())[0];
    host.pendingSession = { engine: 'opencode', sessionId: mine.id };
    await controller.activate();
    await host.until((s) => !s.loading && s.sessionId === mine.id, 30_000, 'the session the folder was opened for');
    expect(host.pendingSession).toBeUndefined();
  });

  it('/feedback opens the form with diagnostics, and sending it opens a pre-filled GitHub issue', async () => {
    host.opened = [];
    await controller.handleMessage({ type: 'send', text: '/feedback idea a cape for Agent Smith' });
    let v = await host.until((x) => x.panel.name === 'feedback', 5000, 'feedback panel');
    expect(v.feedbackDraft).toEqual({ kind: 'idea', text: 'a cape for Agent Smith' });
    expect(v.diagnostics).toContain('- OpenHub: 9.9.9');
    expect(v.diagnostics).toContain('- OS: Linux x64 (6.0.0-test)');
    expect(v.diagnostics).not.toContain(project.dir);

    await controller.handleMessage({ type: 'feedback', kind: 'idea', title: '', description: 'a cape for Agent Smith', includeDiagnostics: true });
    const url = new URL(host.opened[0]);
    expect(url.origin + url.pathname).toBe('https://github.com/example/opencode-hub/issues/new');
    expect(url.searchParams.get('template')).toBe('feature_request.yml');
    expect(url.searchParams.get('title')).toBe('Idea: a cape for Agent Smith');
    expect(url.searchParams.get('diagnostics')).toContain('- OpenHub: 9.9.9');
    // A card stays in the chat: what to do next, and what GitHub's bare "Unable to create issue" means.
    v = await host.until((x) => texts(x.messages.at(-1)?.parts ?? []).join('').includes('Your feedback is open on GitHub'), 5000, 'confirmation card');
    expect(v.feedbackDraft).toBeUndefined();
    const card = v.messages.at(-1)!;
    expect(card.id.startsWith('local_')).toBe(true);
    const cardText = texts(card.parts).join('');
    expect(cardText).toContain('company-managed GitHub account');
    expect(cardText).toContain(`(${host.opened[0]})`);
    // "/feedback link" copies the same pre-filled link, for a browser with another account.
    host.copied = [];
    await controller.handleMessage({ type: 'send', text: '/feedback link' });
    expect(host.copied).toEqual([host.opened[0]]);
    expect(host.view!.notice?.text).toMatch(/Link copied/);
    await controller.handleMessage({ type: 'dismissMessage', id: card.id });

    // "Copy link" in the form: nothing opens, the link goes to the clipboard.
    host.opened = [];
    host.copied = [];
    await controller.handleMessage({ type: 'feedback', kind: 'bug', title: 'Managed account', description: 'cannot post', includeDiagnostics: false, copyLink: true });
    expect(host.opened).toEqual([]);
    expect(new URL(host.copied[0]).searchParams.get('title')).toBe('Bug: Managed account');

    // Without diagnostics nothing about the setup is attached, and empty feedback goes nowhere.
    host.opened = [];
    await controller.handleMessage({ type: 'feedback', kind: 'bug', title: 'Broken', description: '', includeDiagnostics: false });
    expect(new URL(host.opened[0]).searchParams.has('diagnostics')).toBe(false);
    host.opened = [];
    await controller.handleMessage({ type: 'feedback', kind: 'bug', title: ' ', description: ' ', includeDiagnostics: true });
    expect(host.opened).toEqual([]);

    // "Report a problem" under a failed reply opens the bug form.
    await controller.handleMessage({ type: 'openFeedback', kind: 'bug' });
    v = await host.until((x) => x.panel.name === 'feedback' && x.feedbackDraft?.kind === 'bug', 5000, 'bug form');
    expect(v.feedbackDraft?.text).toBe('');
  });

  it('/doctor reports versions and every engine without calling the model', async () => {
    const calls = mock.log.length;
    const before = host.view!.messages.length;
    await controller.handleMessage({ type: 'send', text: '/doctor' });
    const v = await host.until((x) => x.messages.length > before, 5000, 'doctor output');
    const text = texts(v.messages[v.messages.length - 1].parts).join('');
    expect(text).toContain('OpenHub doctor');
    expect(text).toContain('Version: 9.9.9');
    expect(text).toMatch(/\| opencode.*\| ready \|/);
    expect(text).toMatch(/\| Claude Code \|/);
    expect(mock.log.length).toBe(calls);
  });

  it('shows the models of a subscription signed in from a terminal, without a restart', async () => {
    // What `opencode auth login` writes after a ChatGPT sign-in, from its own process, while
    // the server the extension started keeps running.
    const engine = engines.get('opencode') as OpencodeEngine;
    const file = engine.credentialsFile();
    expect(file).toBe(path.join(project.env.XDG_DATA_HOME!, 'opencode', 'auth.json'));
    expect(host.view!.providers.some((p) => p.id === 'openai' && p.models.length > 0)).toBe(false);
    const model = host.view!.model;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ openai: { type: 'oauth', refresh: 'r', access: 'a', expires: Date.now() + 3_600_000 } }));
    try {
      const v = await host.until((x) => x.providers.some((p) => p.id === 'openai' && p.models.length > 0), 20_000, 'OpenAI models after the terminal sign-in');
      expect(v.providers.find((p) => p.id === 'openai')!.models.some((m) => /gpt/i.test(m.modelId))).toBe(true);
      expect(v.notice?.text).toMatch(/^Connected: OpenAI \(\d+ models\)/);
      // The model the user had picked stays picked.
      expect(v.model).toEqual(model);
    } finally {
      // Signing out in the terminal takes the models away again.
      rmSync(file, { force: true });
      await host.until((x) => !x.providers.some((p) => p.id === 'openai' && p.models.length > 0), 20_000, 'OpenAI gone after sign-out');
    }
  });

  it('shows the models of an integration sign-in (OpenCode Console, newer CLIs) made in another opencode process', async () => {
    // Newer opencode CLIs keep sign-ins as "integrations" in opencode's database, not in
    // auth.json. A second opencode process in the same data folder stands in for the
    // terminal where the user ran `opencode auth login`.
    const already = host.view!.providers.some((p) => p.id === 'deepseek');
    // spawnCli: on Windows npm installs opencode as a .cmd shim, which needs a shell.
    const other = spawnCli(bin!, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: project.dir, env: project.env });
    try {
      const url = await new Promise<string>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error(`second opencode did not start: ${out}`)), 45_000);
        other.stdout.on('data', (d) => {
          out += String(d);
          const m = /listening on\s+(https?:\/\/\S+)/i.exec(out);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
      });
      // Two opencode processes share one SQLite database, which can be busy for a moment: retry.
      let res: Response | undefined;
      let why = '';
      for (let i = 0; i < 10; i++) {
        res = await fetch(`${url}/api/integration/deepseek/connect/key?directory=${encodeURIComponent(project.dir)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'sk-console-login' }) }).catch((e: unknown) => ((why = String(e)), undefined));
        if (res && (res.ok || res.status === 404)) break;
        if (res) why = `${res.status} ${await res.text().catch(() => '')}`;
        await sleep(500);
      }
      if (res?.status === 404) return; // this opencode has no integrations yet: nothing to check
      expect(res?.ok, `connecting the integration failed: ${why}`).toBe(true);
      const v = await host.until((x) => x.providers.some((p) => p.id === 'deepseek' && p.models.length > 0), 20_000, 'models of the integration sign-in');
      if (already) return;
      // Another notice may already have replaced it on screen; it was shown.
      const notices = host.posted.flatMap((m) => (m.type === 'patch' && m.patch.notice ? [m.patch.notice.text] : []));
      expect(notices.some((t) => /Connected: .*DeepSeek/.test(t))).toBe(true);
      // Providers from opencode.json are still listed next to the integration ones.
      expect(v.providers.some((p) => p.id === 'mock')).toBe(true);
    } finally {
      killTree(other);
    }
  });

  it('explains what to do when an engine is not installed', async () => {
    await controller.handleMessage({ type: 'setEngine', engine: 'claude-code' });
    const v = await host.until((s) => s.engine === 'claude-code' && !s.loading, 20_000);
    expect(v.engines.find((e) => e.engine === 'claude-code')).toMatchObject({ state: 'unavailable' });
    // Writing a message asks the engine to get ready; one that cannot (no CLI here) just does nothing.
    await controller.handleMessage({ type: 'composing' });
    await controller.handleMessage({ type: 'send', text: 'hi' });
    expect(host.view!.notice).toMatchObject({ level: 'error' });
    expect(host.view!.notice!.text).toMatch(/Claude Code CLI not found/);
    expect(host.view!.messages).toEqual([]);
    await controller.handleMessage({ type: 'setEngine', engine: 'opencode' });
    await host.until((s) => s.engine === 'opencode' && !s.loading, 20_000);
  });

  it('refuses to send in an untrusted workspace', async () => {
    host.trusted = false;
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'should not go out' });
    expect(host.view!.notice!.text).toMatch(/untrusted workspaces/);
    expect(host.view!.messages).toEqual([]);
    // The message box was emptied when it was sent: the text comes back instead of being lost.
    expect(host.posted[host.posted.length - 1]).toEqual({ type: 'insertText', text: 'should not go out' });
    host.trusted = true;
  });

  it('adds a BYOK provider through the quick-pick flow and stores the key as a secret', async () => {
    host.pickByLabel(/Manage Direct BYOK/);
    host.pickByLabel(/OpenRouter/);
    host.inputs.push('sk-or-secret');
    await controller.manageProviders();
    const providers = ctx.settings.providers as { id: string; baseUrl: string }[];
    expect(providers.find((p) => p.id === 'openrouter')).toMatchObject({ baseUrl: 'https://openrouter.ai/api/v1' });
    expect(await ctx.secrets.get(secretKeyFor('openrouter'))).toBe('sk-or-secret');
    expect(JSON.stringify(ctx.settings)).not.toContain('sk-or-secret');
    (ctx.settings.providers as object[]).pop();
  });

  it('offers a subscription sign-in first, straight to the chosen plan, and the API key last', async () => {
    let menu: string[] = [];
    host.picks.push((items) => {
      menu = items.map((i) => i.label);
      return items[0].value;
    });
    let plans: string[] = [];
    host.picks.push((items) => {
      plans = items.map((i) => `${i.label} | ${i.description ?? ''}`);
      return items.find((i) => /ChatGPT Pro\/Plus \(browser\)/.test(i.description ?? ''))?.value;
    });
    await controller.manageProviders();
    expect(menu[0]).toMatch(/Sign in with a subscription/);
    expect(menu[1]).toMatch(/API key/);
    // opencode's own list of subscription logins, ChatGPT and Copilot at the top.
    expect(plans[0]).toMatch(/OpenAI \| ChatGPT Pro\/Plus/);
    expect(plans.some((p) => /GitHub Copilot/.test(p))).toBe(true);
    expect(plans.at(-1)).toMatch(/Another provider/);
    expect(host.terminals.pop()!.command).toMatch(/opencode(\.cmd|\.exe)?"? auth login -p openai -m "ChatGPT Pro\/Plus \(browser\)"$/i);

    // Connecting a provider that has a plan offers the plan before the key.
    let how: string[] = [];
    host.picks.push((items) => items.find((i) => /API key/.test(i.label))?.value);
    host.picks.push((items) => items.find((i) => (i.value as { id: string }).id === 'openai')?.value);
    host.picks.push((items) => {
      how = items.map((i) => i.label);
      return items[0].value;
    });
    await controller.manageProviders();
    expect(how[0]).toMatch(/ChatGPT Pro\/Plus/);
    expect(how[1]).toMatch(/Paste an API key/);
    expect(host.terminals.pop()!.command).toMatch(/auth login -p openai -m "ChatGPT Pro\/Plus \(browser\)"$/);
  });


  it('persists the usage ledger and resets it on request', async () => {
    await ledger.flush();
    const restored = new UsageLedger(ledgerStore);
    expect(restored.summary().total.input).toBe(ledger.summary().total.input);
    expect(restored.summary().byModel.length).toBeGreaterThanOrEqual(3);
    host.confirms.push(true);
    await controller.handleMessage({ type: 'usageReset' });
    expect(host.view!.usage!.total.input).toBe(0);
    expect(host.view!.usage!.byModel).toEqual([]);
  });

  it('from a message: rewinds the files after asking, forks into a new session and puts the prompt back', async () => {
    if (host.view!.engine !== 'opencode') {
      await controller.handleMessage({ type: 'setEngine', engine: 'opencode' });
      await host.until((s) => s.engine === 'opencode' && !s.loading, 20_000, 'opencode');
    }
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.capabilities).toMatchObject({ forkAt: true, rewind: true, checkpointed: false });
    // The real path: a temp folder reached through a link or a short name (macOS /var, Windows RUNNER~1) reads as outside the project, and opencode asks first.
    const file = path.join(realpathSync.native(project.dir), 'from-message.txt');
    writeFileSync(file, 'v0\n');
    const write = (label: string, content: string) => `${label} [[tool:write ${JSON.stringify({ filePath: file, content })}]]`;
    for (const [label, content] of [['fm one', 'v1\n'], ['fm two', 'v2\n']]) {
      await controller.handleMessage({ type: 'send', text: write(label, content) });
      await host.until((s) => s.activity === 'idle' && texts(s.messages.at(-1)?.parts ?? []).join('').includes('TOOL_RESULT') && JSON.stringify(s.messages.at(-2)?.parts ?? s.messages).length > 0 && s.messages.some((m) => m.role === 'user' && texts(m.parts).join('').startsWith(label)), 30_000, `${label} written`);
    }
    expect(readFileSync(file, 'utf8')).toBe('v2\n');
    const original = host.view!.sessionId!;
    const count = host.view!.messages.length;
    const second = host.view!.messages.find((m) => m.role === 'user' && texts(m.parts).join('').startsWith('fm two'))!;

    // Declining the question changes nothing.
    host.confirms.push(false);
    await controller.handleMessage({ type: 'rewindCode', messageId: second.id });
    expect(readFileSync(file, 'utf8')).toBe('v2\n');
    // Accepting puts the file back; the conversation is as it was.
    host.confirms.push(true);
    await controller.handleMessage({ type: 'rewindCode', messageId: second.id });
    expect(readFileSync(file, 'utf8')).toBe('v1\n');
    expect(host.view!.notice!.text).toMatch(/Files are back/);
    expect(host.view!.sessionId).toBe(original);
    expect(host.view!.messages.length).toBe(count);

    // Fork and rewind from the first message: a new, empty session, the file as it was at the start, the prompt back in the box.
    const first = host.view!.messages.find((m) => m.role === 'user' && texts(m.parts).join('').startsWith('fm one'))!;
    host.confirms.push(true);
    host.posted.length = 0;
    await controller.handleMessage({ type: 'forkFrom', messageId: first.id, rewind: true });
    expect(readFileSync(file, 'utf8')).toBe('v0\n');
    expect(host.view!.sessionId).not.toBe(original);
    expect(host.view!.messages.filter((m) => !m.id.startsWith('local_'))).toEqual([]);
    expect(host.posted.find((m) => m.type === 'insertText')).toMatchObject({ text: write('fm one', 'v1\n') });
    expect(host.view!.sessions.some((x) => x.id === original)).toBe(true);

    // Rewind session to here: back in the original, the session carries on from before the second message
    // under its own title; the full conversation stays in the history, and the files are left alone.
    await controller.handleMessage({ type: 'switchSession', sessionId: original });
    await host.until((s) => s.sessionId === original && s.messages.length === count, 20_000, 'the original session');
    const title = host.view!.sessions.find((x) => x.id === original)!.title;
    writeFileSync(file, 'by hand\n');
    host.posted.length = 0;
    await controller.handleMessage({ type: 'rewindSession', messageId: host.view!.messages.find((m) => m.role === 'user' && texts(m.parts).join('').startsWith('fm two'))!.id });
    const rewound = host.view!.sessionId!;
    expect(rewound).not.toBe(original);
    expect(host.view!.messages.filter((m) => m.role === 'user').map((m) => texts(m.parts).join('').slice(0, 6))).toEqual(['fm one']);
    expect(readFileSync(file, 'utf8')).toBe('by hand\n');
    expect(host.view!.sessions.find((x) => x.id === rewound)!.title).toBe(title);
    expect(host.view!.sessions.find((x) => x.id === original)!.title).toBe(`${title} (before rewind)`);
    expect(host.posted.find((m) => m.type === 'insertText')).toMatchObject({ text: write('fm two', 'v2\n') });
    expect(host.view!.notice!.text).toMatch(/Session rewound/);
  });

  it('bookmarks a reply, keeps the bookmark with the session, and lists it with /bookmarks', async () => {
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.bookmarks).toEqual([]);
    await controller.handleMessage({ type: 'send', text: 'bookmark me' });
    let v = await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && texts(m.parts).join('').includes('bookmark me')), 20_000, 'a reply');
    const session = v.sessionId!;
    const [user, reply] = v.messages.filter((m) => !m.id.startsWith('local_'));
    // Only replies can be bookmarked.
    await controller.handleMessage({ type: 'bookmark', messageId: user.id, on: true });
    expect(host.view!.bookmarks).toEqual([]);
    await controller.handleMessage({ type: 'bookmark', messageId: reply.id, on: true });
    await controller.handleMessage({ type: 'bookmark', messageId: reply.id, on: true });
    expect(host.view!.bookmarks).toEqual([reply.id]);
    expect(host.state.get<Record<string, string[]>>('bookmarks')).toMatchObject({ [`opencode:${session}`]: [reply.id] });
    // Another session has none; coming back shows them again.
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.bookmarks).toEqual([]);
    await controller.handleMessage({ type: 'switchSession', sessionId: session });
    v = await host.until((s) => s.sessionId === session && s.messages.length >= 2, 20_000, 'the session again');
    expect(v.bookmarks).toEqual([reply.id]);
    await controller.handleMessage({ type: 'send', text: '/bookmarks' });
    expect(host.view!.panel.name).toBe('bookmarks');
    await controller.handleMessage({ type: 'bookmark', messageId: reply.id, on: false });
    expect(host.view!.bookmarks).toEqual([]);
    expect(host.state.get<Record<string, string[]>>('bookmarks')).toEqual({});
  });

  it('a session waiting in the background: notified, listed for attention, answered from the banner, then finished unseen until opened', async () => {
    controller.alertGroupMs = 50;
    controller.seenAfterMs = 50;
    host.alerts = [];
    await controller.handleMessage({ type: 'newSession' });
    // The user is in another app when the request comes: a desktop notification goes out.
    host.shown = { visible: true, focused: false };
    try {
      await controller.handleMessage({ type: 'send', text: 'bg [[tool:bash {"command":"echo from-background","description":"echo"}]]' });
      const asked = await host.until((s) => s.permissions.length === 1, 60_000, 'permission request');
      const a = asked.sessionId!;
      await host.until(() => host.alerts.length > 0, 10_000, 'notification');
      expect(host.alerts[0]).toMatchObject({ level: 'desktop', event: 'approval', sessionId: a, text: 'Wants to run echo from-background' });

      // Back in VS Code, the user starts another session: the request leaves the chat, not the list.
      host.shown = { visible: true, focused: true };
      await controller.handleMessage({ type: 'newSession' });
      const v = await host.until((s) => s.permissions.length === 0 && s.attention.some((i) => i.sessionId === a && i.kind === 'needs'), 10_000, 'attention item');
      const item = v.attention.find((i) => i.sessionId === a)!;
      expect(item.quick).toMatchObject({ command: 'echo from-background' });
      expect(host.attentionShown.map((i) => i.sessionId)).toContain(a);

      // Allow once from the banner; the turn ends while the user is elsewhere.
      host.alerts = [];
      await controller.handleMessage({ type: 'attentionReply', requestId: item.quick!.requestId, reply: 'once' });
      await host.until((s) => s.attention.some((i) => i.sessionId === a && i.kind === 'done'), 60_000, 'finished unseen').catch((e) => {
        throw new Error(`${(e as Error).message} attention=${JSON.stringify(host.view!.attention)}`);
      });
      await host.until(() => host.alerts.some((x) => x.event === 'finished' && x.sessionId === a), 10_000, 'finished notification');
      expect(host.alerts.find((x) => x.event === 'finished')).toMatchObject({ level: 'vscode' });

      // Opening it counts as seen after a moment on screen.
      await controller.handleMessage({ type: 'switchSession', sessionId: a });
      await host.until((s) => !s.attention.some((i) => i.sessionId === a), 10_000, 'seen');
      expect(host.view!.messages.flatMap((m) => m.parts).some((p) => p.type === 'tool' && p.status === 'completed')).toBe(true);
    } finally {
      host.shown = { visible: true, focused: true };
    }
  });

  it('the banner never approves a command that needs the full card', async () => {
    host.shown = { visible: true, focused: true };
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: 'risky [[tool:bash {"command":"rm -rf build-output-that-does-not-exist","description":"clean"}]]' });
    const asked = await host.until((s) => s.permissions.length === 1, 60_000, 'permission request');
    const a = asked.sessionId!;
    await controller.handleMessage({ type: 'newSession' });
    const v = await host.until((s) => s.attention.some((i) => i.sessionId === a && i.kind === 'needs'), 10_000, 'attention item');
    expect(v.attention.find((i) => i.sessionId === a)!.quick).toBeUndefined();
    await controller.handleMessage({ type: 'attentionReply', requestId: asked.permissions[0].id, reply: 'once' });
    expect(host.view!.attention.find((i) => i.sessionId === a)?.kind).toBe('needs');
    // Deny is always allowed from the banner.
    await controller.handleMessage({ type: 'attentionReply', requestId: asked.permissions[0].id, reply: 'reject' });
    await host.until((s) => !s.attention.some((i) => i.sessionId === a && i.kind === 'needs'), 60_000, 'denied');
    await controller.handleMessage({ type: 'switchSession', sessionId: a });
    await host.until((s) => s.activity === 'idle', 60_000, 'idle');
  });

});

describe('ChatController in an untrusted workspace', () => {
  it('starts no engine until the workspace is trusted', async () => {
    const mock = createMockLlm();
    const port = await mock.listen();
    const ctx = makeContext({ cwd: process.cwd(), settings: { defaultEngine: 'direct', providers: [{ id: 'mockoai', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }] } });
    const host = new FakeHost(ctx);
    host.trusted = false;
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const direct = new DirectEngine(ctx, mcp);
    let starts = 0;
    const start = direct.start.bind(direct);
    direct.start = () => (starts++, start());
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', direct]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    expect(starts).toBe(0);
    expect(host.view).toMatchObject({ trusted: false, loading: false, providers: [], sessions: [] });
    await controller.restartEngine();
    await controller.handleMessage({ type: 'send', text: 'hi' });
    expect(starts).toBe(0);
    expect(mock.log.length).toBe(0);

    host.trusted = true;
    await controller.onTrustChanged();
    expect(starts).toBe(1);
    expect(host.view).toMatchObject({ trusted: true, loading: false });
    expect(host.view!.providers.map((p) => p.id)).toEqual(['mockoai']);
    await controller.handleMessage({ type: 'send', text: 'now it works' });
    await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt));
    controller.dispose();
    await direct.dispose();
    await mcp.dispose();
    await mock.close();
    ctx.cleanup();
  });
});

describe('ChatController: NEW tags and the AI co-author settings', () => {
  function make(settings: Record<string, unknown> = {}) {
    const ctx = makeContext({ cwd: process.cwd(), settings: { defaultEngine: 'direct', ...settings } });
    const host = new FakeHost(ctx);
    const globalState = new MemoryStore();
    Object.assign(host, { globalState });
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', new DirectEngine(ctx, mcp)]]), new UsageLedger(new MemoryStore()), host);
    return { ctx, host, globalState, controller, mcp };
  }

  it('remembers a seen feature in globalState, drops its tag, and a new controller keeps it dropped', async () => {
    const { ctx, host, globalState, controller, mcp } = make();
    await controller.handleMessage({ type: 'ready' });
    expect(host.view!.newFeatures).toContain('gitAttribution');
    await controller.handleMessage({ type: 'seenFeature', id: 'gitAttribution' });
    expect(host.view!.newFeatures).not.toContain('gitAttribution');
    expect(globalState.get<string[]>('newFeatures.seen')).toEqual(['gitAttribution']);
    // Unknown ids change nothing, and a second click stores nothing twice.
    await controller.handleMessage({ type: 'seenFeature', id: 'nope' as never });
    await controller.handleMessage({ type: 'seenFeature', id: 'gitAttribution' });
    expect(globalState.get<string[]>('newFeatures.seen')).toEqual(['gitAttribution']);
    controller.dispose();

    // Another window (a new controller on the same global storage).
    const host2 = new FakeHost(ctx);
    Object.assign(host2, { globalState });
    const again = new ChatController(new Map<EngineId, Engine>([['direct', new DirectEngine(ctx, mcp)]]), new UsageLedger(new MemoryStore()), host2);
    await again.handleMessage({ type: 'ready' });
    expect(host2.view!.newFeatures).not.toContain('gitAttribution');
    again.dispose();
    await mcp.dispose();
    ctx.cleanup();
  });

  it('switches the setting, reads VS Code\'s own, and opens settings at workspace scope', async () => {
    const { ctx, host, controller, mcp } = make();
    host.editorSettings['git.addAICoAuthor'] = 'off';
    await controller.handleMessage({ type: 'ready' });
    // The sheet asks for a fresh read when it opens.
    await controller.handleMessage({ type: 'git', action: { kind: 'refresh' } });
    expect(host.view!.git).toMatchObject({ mode: 'off', checkPullRequests: true, outside: false, removed: 0, vscodeCoAuthor: 'off', workspaceScoped: false });
    await controller.handleMessage({ type: 'git', action: { kind: 'setMode', mode: 'on' } });
    expect(ctx.settings['git.aiAttribution']).toBe('on');
    expect(host.view!.git.mode).toBe('on');
    host.workspaceSettings.add('git.aiAttribution');
    host.editorSettings['git.addAICoAuthor'] = 'all';
    controller.onGitConfigChanged();
    expect(host.view!.git).toMatchObject({ workspaceScoped: true, vscodeCoAuthor: 'all' });
    await controller.handleMessage({ type: 'git', action: { kind: 'workspaceSettings' } });
    await controller.handleMessage({ type: 'git', action: { kind: 'openSetting', key: 'git.addAICoAuthor' } });
    expect(host.settingsOpened).toEqual([
      { query: 'opencodeHub.git.aiAttribution', scope: 'workspace' },
      { query: 'git.addAICoAuthor', scope: undefined },
    ]);
    controller.dispose();
    await mcp.dispose();
    ctx.cleanup();
  });

  it("outside OpenHub: adds to Claude Code's and Codex's files, keeps the rest, and unticking takes out only that", async () => {
    const { ctx, host, globalState, controller, mcp } = make();
    const claude = path.join(ctx.dir, 'claude', 'settings.json');
    const codex = path.join(ctx.dir, 'codex', 'config.toml');
    mkdirSync(path.dirname(claude), { recursive: true });
    mkdirSync(path.dirname(codex), { recursive: true });
    writeFileSync(claude, JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] } }));
    const toml = 'model = "gpt-5"\n\n[mcp_servers.docs]\ncommand = "docs"\n';
    writeFileSync(codex, toml);
    controller.git.files = { claude, codex };
    await controller.handleMessage({ type: 'ready' });
    await controller.handleMessage({ type: 'git', action: { kind: 'outside', on: true } });
    expect(JSON.parse(readFileSync(claude, 'utf8'))).toEqual({ model: 'opus', permissions: { allow: ['Bash(ls)'] }, attribution: { commit: '', pr: '' } });
    const withLine = readFileSync(codex, 'utf8');
    expect(withLine).toContain('developer_instructions = "Do not add Co-Authored-By');
    expect(withLine.endsWith(toml)).toBe(true);
    expect(host.view!.git.outside).toBe(true);
    expect(globalState.get('git.outside')).toEqual({ claude: 'added', codex: 'added' });

    await controller.handleMessage({ type: 'git', action: { kind: 'outside', on: false } });
    expect(JSON.parse(readFileSync(claude, 'utf8'))).toEqual({ model: 'opus', permissions: { allow: ['Bash(ls)'] } });
    expect(readFileSync(codex, 'utf8')).toBe(toml);
    expect(host.view!.git.outside).toBe(false);

    // A value the user set is theirs: left alone, and left alone again when unticked.
    writeFileSync(claude, JSON.stringify({ attribution: { commit: 'Made by me' } }));
    writeFileSync(codex, 'developer_instructions = "mine"\n');
    await controller.handleMessage({ type: 'git', action: { kind: 'outside', on: true } });
    await controller.handleMessage({ type: 'git', action: { kind: 'outside', on: false } });
    expect(JSON.parse(readFileSync(claude, 'utf8'))).toEqual({ attribution: { commit: 'Made by me' } });
    expect(readFileSync(codex, 'utf8')).toBe('developer_instructions = "mine"\n');
    controller.dispose();
    await mcp.dispose();
    ctx.cleanup();
  });
});
