import { mkdirSync, mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { DirectEngine } from '../../src/engines/direct/engine';
import { secretKeyFor } from '../../src/engines/direct/presets';
import { McpManager } from '../../src/mcp/manager';
import { panelTitle } from '../../src/shared/attention';
import type { ViewState } from '../../src/shared/protocol';
import { agentsRunning } from '../../src/shared/subagents';
import { turnStatus } from '../../src/shared/turnStatus';
import type { BackgroundTask, TurnStatus } from '../../src/shared/turnStatus';
import { ENGINE_LABELS } from '../../src/shared/types';
import type { ChatMessage, EngineEvent, EngineId, ToolPart } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, findBin, makeContext, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: Record<string, unknown> }[] };

/**
 * What the status line shows for a view state, decided by the same function the webview calls
 * (`turnStatus`), with the facts the webview reads off the state: nothing streams in these
 * tests at the moments they look, so the model is neither thinking nor writing.
 */
function shown(v: ViewState, now = Date.now()): TurnStatus | undefined {
  const last = v.messages[v.messages.length - 1];
  const part = last?.role === 'assistant' ? last.parts[last.parts.length - 1] : undefined;
  const waitsOnly = v.agentsWaitingSince !== undefined || v.background.replyEndedAt !== undefined;
  const running = part?.type === 'tool' && (part.status === 'running' || part.status === 'pending') && !(part.sub && (waitsOnly || part.sub.background)) ? part : undefined;
  const total = v.messages.reduce((n, m) => n + m.parts.filter((p) => p.type === 'tool' && !!p.sub).length, 0);
  return turnStatus(
    { activity: v.activity, activityDetail: v.activityDetail, engineName: ENGINE_LABELS[v.engine], thinking: false, writing: false, tool: running ? { callId: running.callId, name: running.tool, work: 'run' } : undefined, background: v.background, agents: { running: agentsRunning(v.messages), total, waitingSince: v.agentsWaitingSince }, lastEventAt: now },
    now,
  );
}

/** Everything that would call for the user: badges, the banner's items, notifications, the chime. */
function calls(host: FakeHost): { badge: number; alerts: number; chimes: number; needs: number } {
  return { badge: host.attentionShown.length, alerts: host.alerts.length, chimes: host.posted.filter((m) => m.type === 'chime').length, needs: (host.view?.attention ?? []).filter((i) => i.kind === 'needs').length };
}
const QUIET = { badge: 0, alerts: 0, chimes: 0, needs: 0 };

/**
 * A turn that is open only for background work, as the chat drives it. The first suite needs no
 * CLI: the events an engine would send are handed to the controller. The second runs the real
 * `claude` CLI against the mock model, with a real command in the background.
 */
describe('a turn that waits for background work (ChatController, engine events)', () => {
  let cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const c of cleanups.reverse()) await c();
    cleanups = [];
  });

  async function start() {
    const mock: Mock = createMockLlm();
    const port = await mock.listen();
    cleanups.push(() => mock.close());
    const ctx = makeContext({
      cwd: mkdtempSync(path.join(os.tmpdir(), 'oh-wait-')),
      // Everything that could be told is told as far as it goes, with the chime: a wait must still tell nothing.
      settings: { defaultEngine: 'direct', 'sessions.autoName': false, suggestNext: false, 'notifications.sound': true, providers: [{ id: 'mockoai', name: 'Mock OpenAI', type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` }] },
    });
    await ctx.secrets.set(secretKeyFor('mockoai'), 'k');
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const engine = new DirectEngine(ctx, mcp);
    const host = new FakeHost(ctx);
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', engine]]), new UsageLedger(new MemoryStore()), host);
    cleanups.push(async () => {
      controller.dispose();
      await engine.dispose();
      await mcp.dispose();
      ctx.cleanup();
    });
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await controller.handleMessage({ type: 'setModel', model: { providerId: 'mockoai', modelId: 'mock-small' } });
    await controller.handleMessage({ type: 'setNotify', levels: { approval: 'desktop', question: 'desktop', finished: 'desktop', failed: 'desktop' }, sound: true, badgeUnseen: true });
    // A real session to hang the events on.
    await controller.handleMessage({ type: 'send', text: 'hello' });
    await host.until((s) => s.activity === 'idle' && s.messages.some((m) => m.role === 'assistant' && !!m.completedAt), 30_000, 'the first reply');
    await sleep(700);
    const sessionId = host.view!.sessionId!;
    const inject = (event: EngineEvent) => (controller as unknown as { onEngineEvent(id: string, e: EngineEvent): void }).onEngineEvent('direct', event);
    return { host, controller, engine, sessionId, inject };
  }

  const task = (over: Partial<BackgroundTask> = {}): BackgroundTask => ({ id: 'bk1', kind: 'command', label: 'Watch the CI run', command: 'gh run watch 21754 --exit-status', callId: 'c_watch', startedAt: Date.now(), ...over });
  const bg = (sessionId: string, tasks: BackgroundTask[], replyEndedAt?: number): EngineEvent => ({ type: 'background.changed', sessionId, tasks, ...(replyEndedAt !== undefined ? { replyEndedAt } : {}) });

  it('shows "Waiting for 1 background task" instead of Thinking, and never calls for the user', async () => {
    const { host, controller, sessionId, inject } = await start();
    // Nobody is looking: this is when a session that needs the user would be told about.
    host.shown = { visible: false, focused: false };
    controller.presenceChanged();
    host.alerts = [];
    host.posted = [];
    const reply = (parts: ChatMessage['parts'], done: boolean): ChatMessage => ({ id: 'wait_reply', sessionId, role: 'assistant', createdAt: Date.now(), completedAt: done ? Date.now() : undefined, parts });
    const call: ToolPart = { id: 'wait_p', type: 'tool', tool: 'Bash', callId: 'c_watch', status: 'completed', input: { command: 'gh run watch 21754 --exit-status', run_in_background: true }, output: 'Command running in background with ID: bk1.' };

    inject({ type: 'message.updated', message: { id: 'wait_user', sessionId, role: 'user', createdAt: Date.now(), parts: [{ id: 'wait_user_p', type: 'text', text: 'push and watch CI' }] } });
    inject({ type: 'session.status', sessionId, activity: 'busy' });
    inject({ type: 'message.updated', message: reply([call], false) });
    // The command runs in the background and the model is still answering: the turn works.
    inject(bg(sessionId, [task()]));
    expect(host.view!.background).toEqual({ tasks: [task({ startedAt: host.view!.background.tasks[0].startedAt })] });
    expect(shown(host.view!)).toMatchObject({ kind: 'working', text: 'Working' });
    await sleep(120);
    expect(host.view!.attention.find((i) => i.sessionId === sessionId)).toMatchObject({ kind: 'working' });

    // The reply ends; the command still runs. The turn stays open, and says what it waits for.
    const endedAt = Date.now();
    inject({ type: 'message.updated', message: reply([call, { id: 'wait_t', type: 'text', text: 'Pushed. Watching CI in the background.' }], true) });
    inject(bg(sessionId, [task()], endedAt));
    expect(host.view!.activity).toBe('busy');
    expect(host.view!.background.replyEndedAt).toBe(endedAt);
    const status = shown(host.view!, endedAt + 252_000)!;
    expect(status).toMatchObject({ kind: 'background', text: 'Waiting for 1 background task', code: 'gh run watch', icon: 'hourglass', since: endedAt });
    expect(status.text).not.toMatch(/Thinking/);
    await sleep(150);
    // History: "Waiting", with what it waits for. The tab's title says so. Nothing else does.
    expect(host.view!.attention.find((i) => i.sessionId === sessionId)).toMatchObject({ kind: 'waiting', event: undefined, text: 'Waiting for 1 background task · gh run watch', since: endedAt });
    expect(host.waitingShown.map((i) => i.sessionId)).toEqual([sessionId]);
    expect(panelTitle(host.attentionShown.filter((i) => i.kind === 'needs').length, host.waitingShown.length)).toBe('OpenHub · waiting');
    expect(calls(host)).toEqual(QUIET);

    // Output arrives while it waits: shown, and still nobody is called.
    inject(bg(sessionId, [task({ output: '* e2e (ID 5512)\n', outputAt: Date.now() })], endedAt));
    expect(host.view!.background.tasks[0].output).toBe('* e2e (ID 5512)\n');
    // Longer than notifications are grouped for: none was queued.
    await sleep(900);
    expect(calls(host)).toEqual(QUIET);
    expect(host.view!.activity).toBe('busy');

    // The command's report wakes the model: working again, and "waiting" is gone from History and the tab.
    inject(bg(sessionId, [task()]));
    expect(shown(host.view!)).toMatchObject({ kind: 'working' });
    await sleep(150);
    expect(host.view!.attention.find((i) => i.sessionId === sessionId)).toMatchObject({ kind: 'working' });
    expect(host.waitingShown).toEqual([]);

    // It finished and the turn ended: the wait leaves nothing behind.
    inject(bg(sessionId, []));
    inject({ type: 'session.status', sessionId, activity: 'idle' });
    expect(host.view!.activity).toBe('idle');
    expect(host.view!.background).toEqual({ tasks: [] });
    expect(shown(host.view!)).toBeUndefined();
    await sleep(150);
    expect(host.view!.attention.some((i) => i.kind === 'waiting')).toBe(false);
    for (const id of ['wait_user', 'wait_reply']) inject({ type: 'message.removed', sessionId, messageId: id });
  });

  it('an approval during the wait is the user\'s turn; the wait itself belongs to its session only', async () => {
    const { host, controller, sessionId, inject } = await start();
    host.shown = { visible: false, focused: false };
    controller.presenceChanged();
    const endedAt = Date.now();
    inject({ type: 'session.status', sessionId, activity: 'busy' });
    inject(bg(sessionId, [task()], endedAt));
    await sleep(150);
    host.alerts = [];
    expect(calls(host)).toEqual(QUIET);
    // Stop and Open full output for a task this engine cannot stop or read: said plainly, nothing breaks.
    await controller.handleMessage({ type: 'backgroundStop', taskId: 'bk1' });
    expect(host.view!.notice).toMatchObject({ level: 'warn' });
    expect(host.view!.notice!.text).toMatch(/cannot stop one background task/);
    await controller.handleMessage({ type: 'backgroundOutput', taskId: 'bk1' });
    expect(host.view!.notice!.text).toBe('The task has not printed anything yet.');
    await controller.handleMessage({ type: 'backgroundStop', taskId: 'gone' });
    expect(host.view!.notice!.text).toBe('That task has already finished.');

    // The agent asks for an approval while the command still runs: that does need the user.
    inject({ type: 'permission.asked', request: { id: 'wait_perm', sessionId, kind: 'bash', title: 'Allow bash?', detail: 'npm publish' } });
    await sleep(150);
    expect(host.view!.attention.find((i) => i.sessionId === sessionId)).toMatchObject({ kind: 'needs', event: 'approval' });
    expect(host.waitingShown).toEqual([]);
    inject({ type: 'permission.resolved', sessionId, requestId: 'wait_perm' });
    await sleep(150);
    expect(host.view!.attention.find((i) => i.sessionId === sessionId)).toMatchObject({ kind: 'waiting' });

    // A new session shows no wait of its own; History still lists the waiting one.
    await controller.handleMessage({ type: 'newSession' });
    expect(host.view!.background).toEqual({ tasks: [] });
    expect(host.view!.sessionId).toBeUndefined();
    await sleep(150);
    expect(host.view!.attention.find((i) => i.sessionId === sessionId)).toMatchObject({ kind: 'waiting' });
    // Stop ends the turn and with it the wait.
    inject(bg(sessionId, []));
    inject({ type: 'session.status', sessionId, activity: 'idle' });
    await sleep(150);
    expect(host.view!.attention.some((i) => i.kind === 'waiting')).toBe(false);
  });

  it('waiting for agents: the turn the engine called idle says "Waiting for agents", with its own start', async () => {
    const { host, controller, sessionId, inject } = await start();
    host.shown = { visible: false, focused: false };
    controller.presenceChanged();
    host.alerts = [];
    host.posted = [];
    controller.agentReportMs = 80;
    const agent = (callId: string, status: 'running' | 'completed'): ToolPart => ({ id: `wa_${callId}`, type: 'tool', tool: 'task', callId, status, input: { description: callId }, sub: { status, description: callId } });
    // Messages are kept in createdAt order: the question has to come first, even when the clock
    // ticks between these lines (Windows' clock moves in 15 ms steps).
    const asked = Date.now();
    const reply: ChatMessage = { id: 'wa_reply', sessionId, role: 'assistant', createdAt: asked + 1, completedAt: asked + 1, parts: [agent('a1', 'running'), agent('a2', 'running'), { id: 'wa_note', type: 'text', text: 'Started the research.' }] };
    inject({ type: 'message.updated', message: { id: 'wa_user', sessionId, role: 'user', createdAt: asked, parts: [{ id: 'wa_user_p', type: 'text', text: 'research it' }] } });
    inject({ type: 'session.status', sessionId, activity: 'busy' });
    inject({ type: 'message.updated', message: reply });
    expect(host.view!.agentsWaitingSince).toBeUndefined();
    const before = Date.now();
    inject({ type: 'session.status', sessionId, activity: 'idle' });
    expect(host.view!.activity).toBe('busy');
    const since = host.view!.agentsWaitingSince!;
    expect(since).toBeGreaterThanOrEqual(before);
    expect(shown(host.view!)).toMatchObject({ kind: 'agents', text: 'Waiting for agents · 0 of 2 done', icon: 'agents', since });
    await sleep(150);
    expect(host.view!.attention.find((i) => i.sessionId === sessionId)).toMatchObject({ kind: 'waiting', text: 'Waiting for agents · 0 of 2 done' });
    expect(calls(host)).toEqual(QUIET);
    // One reports.
    inject({ type: 'part.updated', sessionId, messageId: 'wa_reply', part: agent('a1', 'completed') });
    await sleep(200);
    expect(shown(host.view!)).toMatchObject({ kind: 'agents', text: 'Waiting for agents · 1 of 2 done', since });
    // The engine wakes the model to answer the report: no longer only waiting.
    inject({ type: 'session.status', sessionId, activity: 'busy' });
    expect(host.view!.agentsWaitingSince).toBeUndefined();
    expect(shown(host.view!)!.kind).not.toBe('agents');
    inject({ type: 'session.status', sessionId, activity: 'idle' });
    expect(host.view!.agentsWaitingSince).toBeGreaterThanOrEqual(since);
    // The last one reports: the turn ends, and nothing says "waiting" any more.
    inject({ type: 'part.updated', sessionId, messageId: 'wa_reply', part: agent('a2', 'completed') });
    await host.until((v) => v.activity === 'idle', 5000, 'the turn to end after its last agent');
    expect(host.view!.agentsWaitingSince).toBeUndefined();
    expect(shown(host.view!)).toBeUndefined();
    for (const id of ['wa_user', 'wa_reply']) inject({ type: 'message.removed', sessionId, messageId: id });
  });
});

const claudeBin = await findBin('claude', 'CLAUDE_BIN');

function cleanEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_)/.test(k)) delete env[k];
  return { ...env, ...extra };
}

describe.skipIf(!claudeBin)('a turn that waits for a background command (real `claude` CLI + mock Anthropic API)', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine;
  let host: FakeHost;
  let controller: ChatController;

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    ctx = makeContext({ settings: { defaultEngine: 'claude-code', 'sessions.autoName': false, suggestNext: false } });
    const project = path.join(ctx.dir, 'project');
    const home = path.join(ctx.dir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    Object.assign(ctx, { cwd: () => project, env: cleanEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' }) });
    ctx.settings['claudeCode.path'] = claudeBin;
    ctx.settings['claudeCode.auth'] = 'apiKey';
    ctx.settings.approvals = 'auto';
    engine = new ClaudeCodeEngine(ctx);
    engine.outputPollMs = 400;
    host = new FakeHost(ctx);
    controller = new ChatController(new Map<EngineId, Engine>([['claude-code', engine]]), new UsageLedger(new MemoryStore()), host);
    await controller.handleMessage({ type: 'ready' });
    await controller.activate();
    await host.until((v) => !v.loading && !!v.model, 60_000, 'a model');
    await controller.handleMessage({ type: 'setNotify', levels: { approval: 'desktop', question: 'desktop', finished: 'desktop', failed: 'desktop' }, sound: true, badgeUnseen: true });
  });

  afterAll(async () => {
    controller?.dispose();
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  /** A loop that prints a line a second: long enough to be watched, short enough to end by itself. */
  const loop = (n: number) => `for i in ${Array.from({ length: n }, (_, i) => i + 1).join(' ')}; do echo line $i; sleep 1; done`;
  const start = (command: string) => `watch it [[tool:Bash ${JSON.stringify({ command, description: 'count slowly', run_in_background: true })}]]`;

  it('the reply ends, the command runs on: the turn waits, shows the command and its output, and calls nobody', async () => {
    host.shown = { visible: false, focused: false };
    controller.presenceChanged();
    host.alerts = [];
    host.posted = [];
    const command = loop(40);
    await controller.handleMessage({ type: 'send', text: start(command) });
    const v = await host.until((s) => s.background.tasks.length === 1 && s.background.replyEndedAt !== undefined, 100_000, 'the reply to end with the command still running');
    const sessionId = v.sessionId!;
    expect(v.activity).toBe('busy');
    const task = v.background.tasks[0];
    // What Claude Code reports of the task: its kind, the model's description, the command line, the call, the output file.
    expect(task).toMatchObject({ kind: 'command', label: 'count slowly', command, canStop: true });
    expect(task.callId).toBeTruthy();
    expect(task.outputPath).toMatch(/\.output$/);
    expect(engine.background(sessionId).tasks.map((t) => t.id)).toEqual([task.id]);
    // The status line: waiting, counted from the end of the reply. Not Thinking, not Working.
    expect(shown(v)).toMatchObject({ kind: 'background', text: 'Waiting for 1 background task', code: 'for i in', icon: 'hourglass', since: v.background.replyEndedAt });
    // The reply itself is there to read while it waits.
    expect(JSON.stringify(v.messages.at(-1)!.parts)).toContain('Command running in background');

    // Its output is asked for now and then: the last lines, and when they came.
    const withOutput = await host.until((s) => /line 2/.test(s.background.tasks[0]?.output ?? ''), 20_000, 'the command\'s output');
    expect(withOutput.background.tasks[0].output).toMatch(/^line 1\nline 2/);
    expect(withOutput.background.tasks[0].outputAt).toBeGreaterThan(0);
    expect(await engine.backgroundOutput(sessionId, task.id)).toMatch(/^line 1\n/);

    // History says Waiting; the tab says "· waiting"; no badge, no notification, no chime, nothing that needs the user.
    await sleep(900);
    expect(host.view!.activity).toBe('busy');
    expect(host.view!.attention.find((i) => i.sessionId === sessionId)).toMatchObject({ kind: 'waiting', event: undefined, text: 'Waiting for 1 background task · for i in' });
    expect(host.waitingShown.map((i) => i.sessionId)).toEqual([sessionId]);
    expect(calls(host)).toEqual(QUIET);

    // A message typed now is queued behind the turn ("Queue a message for when it's done"), not sent into it.
    await controller.handleMessage({ type: 'send', text: 'Then tag the release' });
    expect(host.view!.scheduled.filter((m) => m.queued).map((m) => m.text)).toEqual(['Then tag the release']);
    expect(host.view!.activity).toBe('busy');
    await controller.handleMessage({ type: 'scheduledCancel', id: host.view!.scheduled[0].id });
    expect(host.view!.scheduled).toEqual([]);

    // "Open full output" opens the file the CLI writes.
    await controller.handleMessage({ type: 'backgroundOutput', taskId: task.id });
    expect(host.opened.at(-1)).toBe(task.outputPath);

    // "Stop this task": only that task ends (the CLI's own stop_task), and with nothing left the turn is over.
    const turns = mock.log.filter((l) => l.path === '/messages').length;
    await controller.handleMessage({ type: 'backgroundStop', taskId: task.id });
    const done = await host.until((s) => s.activity === 'idle', 30_000, 'the turn to end once the task was stopped');
    expect(done.background).toEqual({ tasks: [] });
    expect(shown(done)).toBeUndefined();
    expect(done.messages.at(-1)!.error).toBeUndefined();
    // The process was not killed for it: the conversation's process is still the kept one.
    expect(engine.keptProcesses().get(sessionId)).toBeGreaterThan(0);
    expect(mock.log.filter((l) => l.path === '/messages').length).toBeGreaterThanOrEqual(turns);
    await sleep(300);
    expect(host.view!.attention.some((i) => i.kind === 'waiting')).toBe(false);
    expect(host.waitingShown).toEqual([]);
  });

  it('a command that finishes by itself wakes the model, and the turn ends with its answer', async () => {
    host.shown = { visible: true, focused: true };
    controller.presenceChanged();
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: start(loop(4)) });
    const waiting = await host.until((s) => s.background.tasks.length === 1 && s.background.replyEndedAt !== undefined, 100_000, 'the wait');
    const sessionId = waiting.sessionId!;
    expect(shown(waiting)!.kind).toBe('background');
    const done = await host.until((s) => s.sessionId === sessionId && s.activity === 'idle', 60_000, 'the turn to end after the command');
    expect(done.background).toEqual({ tasks: [] });
    // The model was told the command had finished, and answered in the same turn.
    const text = done.messages.filter((m) => m.role === 'assistant').map((m) => JSON.stringify(m.parts)).join('\n');
    expect(text).toMatch(/task-notification|count slowly/);
    expect(done.messages.at(-1)!.error).toBeUndefined();
  });

  it('Stop during the wait ends the turn and its background command', async () => {
    await controller.handleMessage({ type: 'newSession' });
    await controller.handleMessage({ type: 'send', text: start(loop(60)) });
    const waiting = await host.until((s) => s.background.tasks.length === 1 && s.background.replyEndedAt !== undefined, 100_000, 'the wait');
    const file = waiting.background.tasks[0].outputPath!;
    await controller.handleMessage({ type: 'abort' });
    const done = await host.until((s) => s.activity === 'idle', 30_000, 'the turn to stop');
    expect(done.background).toEqual({ tasks: [] });
    expect(engine.background(done.sessionId!)).toEqual({ tasks: [] });
    // The command itself is gone too: its output stops growing.
    const { statSync } = await import('node:fs');
    await sleep(1500);
    const size = statSync(file).size;
    await sleep(2500);
    expect(statSync(file).size).toBe(size);
  });
});
