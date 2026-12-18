import { createHash } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { killTree, spawnCli } from '../../core/process';
import { LineSplitter } from '../../core/sse';

/**
 * One `claude -p --input-format stream-json` process kept open for a session.
 *
 * Started per message, the CLI connects its MCP servers again before every answer. Kept open,
 * it does that once: each further message is one more JSON line on its stdin, and a reply ends
 * when the CLI says it is idle again. What the process was started with (model, effort,
 * permission mode, MCP servers, account, folder) cannot change while it runs, so a change of
 * any of them means a new process that resumes the conversation (`restartReason`).
 */

/** Everything a process is started with that a later message could want different. */
export interface LaunchSpec {
  exe: string;
  /** Arguments without the ones that pick the conversation (`--resume`, `--fork-session`, the MCP file). */
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The MCP servers the CLI is given or reads itself, and whether only the given ones count. */
  mcp: unknown;
}

/** A fingerprint of a launch: equal fingerprints mean a running process can take the next message. */
export function launchKey(spec: LaunchSpec): string {
  const env = Object.keys(spec.env)
    .sort()
    .map((k) => [k, spec.env[k]]);
  // A digest, so the API key in the environment is not kept in a second place.
  return createHash('sha256').update(JSON.stringify([spec.exe, spec.args, spec.cwd, env, spec.mcp])).digest('hex');
}

export interface KeptProcessFacts {
  key: string;
  alive: boolean;
  /** The CLI's id of the conversation the process holds; unknown until its first event. */
  cliSessionId: string | undefined;
}

export interface WantedTurnFacts {
  key: string;
  /** The CLI's id of the conversation the session continues (`session.meta.claudeSessionId`). */
  cliSessionId: string | undefined;
  /** The session is a fork that has not run yet: it needs `--fork-session`. */
  forkPending: boolean;
}

/** Why a kept process cannot take the next message, or undefined when it can. */
export function restartReason(kept: KeptProcessFacts, wanted: WantedTurnFacts): string | undefined {
  if (!kept.alive) return 'the process had ended';
  if (wanted.forkPending) return 'the session is a fork';
  if (kept.key !== wanted.key) return 'the model, effort, permission mode, MCP servers, account or folder changed';
  if (kept.cliSessionId !== wanted.cliSessionId) return 'the session continues another conversation';
  return undefined;
}

/** How long after the last event a reply counts as over when the CLI does not say so itself. */
export const SETTLE_MS = 400;

/**
 * Decides when a reply is over in a process that stays open (there, the process ending no
 * longer says so). A reply ends with a `result`, but not always with the first one: when a
 * background agent or command reports later, the CLI wakes the model again and another
 * `result` follows. With stdin closed the CLI waits for all of that before it exits; here the
 * same is read from its events:
 *
 *  - `system/session_state_changed` (asked for with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`)
 *    says `idle` when nothing is queued any more;
 *  - `system/background_tasks_changed` lists what still runs in the background.
 *
 * A CLI that reports no session state is taken to be done when a `result` is followed by
 * silence (`settling`) while nothing runs in the background.
 */
export class TurnEndTracker {
  private stateEvents = false;
  private idle = false;
  private result = false;
  private tasks = new Set<string>();

  /** Whether anything still runs in the background (agents, shell commands). */
  get backgroundRunning(): boolean {
    return this.tasks.size > 0;
  }

  /** Whether the reply has reached a `result`. */
  get resultSeen(): boolean {
    return this.result;
  }

  /** `ended`: the reply is over. `settling`: it is over unless something follows within `SETTLE_MS`. */
  feed(ev: Record<string, unknown>): 'open' | 'settling' | 'ended' {
    let becameIdle = false;
    if (ev.type === 'result') {
      this.result = true;
    } else if (ev.type === 'assistant' || ev.type === 'stream_event') {
      // The model is answering again (a background report woke it): that round's result is still to come.
      if (!ev.parent_tool_use_id) this.result = false;
    } else if (ev.type === 'system') {
      if (ev.subtype === 'init') {
        this.result = false;
      } else if (ev.subtype === 'session_state_changed') {
        this.stateEvents = true;
        this.idle = ev.state === 'idle';
        becameIdle = this.idle;
      } else if (ev.subtype === 'background_tasks_changed' && Array.isArray(ev.tasks)) {
        this.tasks = new Set((ev.tasks as { task_id?: unknown }[]).map((t) => String(t?.task_id)));
      } else if (ev.subtype === 'task_started' && ev.is_backgrounded && typeof ev.task_id === 'string') {
        this.tasks.add(ev.task_id);
      } else if (ev.subtype === 'task_notification' && typeof ev.task_id === 'string') {
        this.tasks.delete(ev.task_id);
      }
    }
    if (!this.result || this.tasks.size > 0) return 'open';
    if (!this.stateEvents) return 'settling';
    if (!this.idle) return 'open';
    // Idle said after the result: over. Idle from before (the last background task has just
    // ended): the CLI may be about to wake the model with its report.
    return becameIdle ? 'ended' : 'settling';
  }
}

export interface TurnOutcome {
  /** The process ended during the reply (it crashed, was killed, or was stopped). */
  exited: boolean;
  code: number | null;
  stderr: string;
}

export interface ProcessStart {
  /** The CLI's id of the conversation the process resumes as it is (not as a fork), when it resumes one. */
  resumes?: string;
  spec: LaunchSpec;
  /** `spec.args` plus the arguments for this conversation. */
  args: string[];
  onText?(line: string): void;
  /** Called once when the process has ended, however it ended. `asked`: it was stopped from here. */
  onExit?(how: { asked: boolean; code: number | null; stderr: string }): void;
}

/** How long a stopped reply may take to wind down before the process is killed instead. */
const INTERRUPT_MS = 5000;

export class ClaudeProcess {
  readonly key: string;
  readonly startedAt = Date.now();
  /** When the process last started or finished a reply. */
  lastUsed = Date.now();
  /** The CLI's id of the conversation, from its events. */
  cliSessionId: string | undefined;
  /** `total_cost_usd` of the last result this process reported (it counts up over the process's replies). */
  lastCost: number | undefined;
  /** The last `system/init` event, for a CLI that sends it once per process rather than once per reply. */
  lastInit: Record<string, unknown> | undefined;
  /** Milliseconds from the start of the process to its first event. */
  readyMs: number | undefined;
  /** Replies started in this process. */
  turns = 0;

  private readonly child: ChildProcessWithoutNullStreams;
  private stderr = '';
  private exit: { code: number | null } | undefined;
  private closed: Promise<void>;
  private current: { onEvent(ev: Record<string, unknown>): void; onRequest?: (request: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>; tracker: TurnEndTracker; finish(outcome: TurnOutcome): void; settle?: ReturnType<typeof setTimeout>; listening: boolean } | undefined;
  /** A stopped reply that is still winding down; the next reply waits for it. */
  private winding: Promise<void> | undefined;
  private interrupts = 0;

  constructor(start: ProcessStart) {
    this.key = launchKey(start.spec);
    // Known before the CLI says anything: a process started ahead of its first message has said nothing yet.
    this.cliSessionId = start.resumes;
    // The CLI then says when it is idle, which is what ends a reply here (see TurnEndTracker).
    const env = { ...start.spec.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' };
    this.child = spawnCli(start.spec.exe, start.args, { cwd: start.spec.cwd, env });
    const out = new LineSplitter();
    const feed = (lines: string[]) => {
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        if (t.startsWith('{')) {
          try {
            this.onEvent(JSON.parse(t) as Record<string, unknown>);
            continue;
          } catch {
            /* fall through */
          }
        }
        start.onText?.(t);
      }
    };
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (d: string) => feed(out.push(d)));
    this.child.stderr.on('data', (d: string) => (this.stderr = (this.stderr + d).slice(-8000)));
    this.child.stdin.on('error', () => undefined);
    this.closed = new Promise((resolve) => {
      const done = (code: number | null) => {
        if (this.exit) return;
        this.exit = { code };
        feed(out.end());
        for (const done of [...this.asks.values()]) done(undefined);
        const cur = this.current;
        if (cur) {
          if (cur.settle) clearTimeout(cur.settle);
          this.current = undefined;
          cur.finish({ exited: true, code, stderr: this.stderr });
        }
        try {
          start.onExit?.({ asked: this.asked, code, stderr: this.stderr });
        } finally {
          resolve();
        }
      };
      this.child.on('error', (err) => {
        this.stderr = (this.stderr + String(err)).slice(-8000);
        done(null);
      });
      this.child.on('close', (code) => done(code));
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return !this.exit;
  }

  get busy(): boolean {
    return !!this.current;
  }

  /** Resolves when a reply that was stopped has wound down (or the process was killed for not doing so). */
  async settled(): Promise<void> {
    await this.winding;
  }

  private onEvent(ev: Record<string, unknown>): void {
    this.readyMs ??= Date.now() - this.startedAt;
    if (ev.type === 'control_request') return void this.onControlRequest(ev);
    if (ev.type === 'control_response') return this.onControlResponse(ev);
    if (ev.type === 'keep_alive') return;
    if (typeof ev.session_id === 'string' && (ev.type === 'result' || (ev.type === 'system' && ev.subtype === 'init'))) this.cliSessionId = ev.session_id;
    if (ev.type === 'system' && ev.subtype === 'init') this.lastInit = ev;
    if (ev.type === 'result' && typeof ev.total_cost_usd === 'number' && ev.total_cost_usd >= 0) this.lastCost = ev.total_cost_usd;
    const cur = this.current;
    if (!cur) return;
    if (cur.settle) clearTimeout(cur.settle);
    cur.settle = undefined;
    if (cur.listening) cur.onEvent(ev);
    const state = cur.tracker.feed(ev);
    const end = () => {
      if (this.current !== cur) return;
      this.current = undefined;
      this.lastUsed = Date.now();
      cur.finish({ exited: false, code: null, stderr: this.stderr });
    };
    if (state === 'ended') end();
    else if (state === 'settling') cur.settle = setTimeout(end, SETTLE_MS);
  }

  /**
   * Run one reply: write the user's message and hand every event to `onEvent` until the reply
   * is over. Stopping (`signal`) interrupts the reply and keeps the process when the CLI can do
   * that cleanly; otherwise the process is killed, and the next message starts a new one.
   */
  /**
   * A request of the CLI's own (`control_request`). An MCP server asking for input
   * (`elicitation`) goes to the reply that is running; without one it is cancelled. Other
   * requests are left alone, as before.
   */
  private async onControlRequest(ev: Record<string, unknown>): Promise<void> {
    const id = typeof ev.request_id === 'string' ? ev.request_id : undefined;
    const request = ev.request && typeof ev.request === 'object' ? (ev.request as Record<string, unknown>) : undefined;
    if (!id || !request || request.subtype !== 'elicitation') return;
    const answer = this.current?.onRequest;
    let response: Record<string, unknown> | undefined;
    try {
      response = answer ? await answer(request) : undefined;
    } catch {
      response = undefined;
    }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response: response ?? { action: 'cancel' } } });
  }

  async turn(line: string, signal: AbortSignal, onEvent: (ev: Record<string, unknown>) => void, onRequest?: (request: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>): Promise<TurnOutcome> {
    await this.winding;
    if (this.exit) return { exited: true, code: this.exit.code, stderr: this.stderr };
    if (signal.aborted) return { exited: false, code: null, stderr: '' };
    if (this.current) throw new Error('This Claude Code process is still answering.');
    this.turns++;
    this.lastUsed = Date.now();
    this.stderr = '';
    return new Promise<TurnOutcome>((resolve) => {
      const cur = {
        onEvent,
        onRequest,
        tracker: new TurnEndTracker(),
        listening: true,
        settle: undefined as ReturnType<typeof setTimeout> | undefined,
        finish: (outcome: TurnOutcome) => {
          signal.removeEventListener('abort', onAbort);
          cur.finish = () => undefined;
          released();
          resolve(outcome);
        },
      };
      let released: () => void = () => undefined;
      const onAbort = () => {
        if (this.current !== cur) return;
        // The reply is over for the caller now; the CLI gets a moment to stop it properly.
        cur.listening = false;
        resolve({ exited: false, code: null, stderr: '' });
        // Something still runs in the background: only ending the process stops that too.
        if (cur.tracker.backgroundRunning || this.exit) return void this.stop(true);
        this.winding = new Promise<void>((done) => {
          const timer = setTimeout(() => void this.stop(true), INTERRUPT_MS);
          released = () => {
            clearTimeout(timer);
            this.winding = undefined;
            done();
          };
        });
        this.write({ type: 'control_request', request_id: `ochub_int_${++this.interrupts}`, request: { subtype: 'interrupt' } });
      };
      this.current = cur;
      signal.addEventListener('abort', onAbort, { once: true });
      this.write(line);
    });
  }

  private asks = new Map<string, (response: Record<string, unknown> | undefined) => void>();
  private asked_ = 0;

  /**
   * Ask the CLI something of its own (`control_request`): `get_task_output` and `stop_task` for
   * a background task. Resolves with the answer's payload, or undefined when the CLI refused,
   * did not answer in time, or has gone.
   */
  request(request: Record<string, unknown>, timeoutMs = 5000): Promise<Record<string, unknown> | undefined> {
    if (this.exit || this.child.stdin.destroyed) return Promise.resolve(undefined);
    const id = `ochub_req_${++this.asked_}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(undefined), timeoutMs);
      timer.unref?.();
      const done = (response: Record<string, unknown> | undefined) => {
        clearTimeout(timer);
        this.asks.delete(id);
        resolve(response);
      };
      this.asks.set(id, done);
      this.write({ type: 'control_request', request_id: id, request });
    });
  }

  private onControlResponse(ev: Record<string, unknown>): void {
    const r = ev.response && typeof ev.response === 'object' ? (ev.response as { subtype?: unknown; request_id?: unknown; response?: unknown }) : undefined;
    const done = typeof r?.request_id === 'string' ? this.asks.get(r.request_id) : undefined;
    if (!done) return;
    done(r!.subtype === 'success' ? (r!.response && typeof r!.response === 'object' ? (r!.response as Record<string, unknown>) : {}) : undefined);
  }

  /**
   * Hand the CLI another message while it answers: it reads it after the current tool call and
   * answers it in the same reply. False when it is not answering (or has gone).
   */
  inject(line: string): boolean {
    if (!this.current || this.exit || this.child.stdin.destroyed) return false;
    this.write(line);
    return true;
  }

  private write(line: string | object): void {
    if (this.exit || this.child.stdin.destroyed) return;
    this.child.stdin.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n');
  }

  private stopping: Promise<void> | undefined;
  private asked = false;

  /**
   * End the process and wait until it is gone. An idle one is asked to leave by closing its
   * stdin (it then saves and exits by itself); one that is answering, or does not leave, is killed
   * with its children.
   */
  stop(now = false): Promise<void> {
    if (this.exit) return this.closed;
    this.asked = true;
    if (now || this.current) killTree(this.child);
    if (this.stopping) return this.stopping;
    if (!now && !this.current) {
      this.child.stdin.end();
      const patience = setTimeout(() => killTree(this.child), 1500);
      void this.closed.then(() => clearTimeout(patience));
    }
    // A process that ignores even that is left to the system; nothing here waits for it for ever.
    this.stopping = Promise.race([this.closed, new Promise<void>((r) => setTimeout(r, 6000).unref())]);
    return this.stopping;
  }
}

/** Idle processes are stopped after this long without a reply. */
export const IDLE_MS = 10 * 60_000;
/** At most this many processes are kept; the one used longest ago goes first. */
export const MAX_KEPT = 3;

/** Which kept processes to stop so that one more can start: idle ones, least recently used first. */
export function overLimit<T extends { lastUsed: number; busy: boolean }>(kept: T[], max: number): T[] {
  const idle = kept.filter((p) => !p.busy).sort((a, b) => a.lastUsed - b.lastUsed);
  return idle.slice(0, Math.max(0, kept.length - (max - 1)));
}

/** The kept processes of an engine, one per session. */
export class ClaudeProcessPool {
  private procs = new Map<string, ClaudeProcess>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The id each process is kept under now (it changes when a process is adopted). */
  private owner = new WeakMap<ClaudeProcess, string>();
  idleMs = IDLE_MS;
  max = MAX_KEPT;

  constructor(private readonly log: (message: string) => void) {}

  get(sessionId: string): ClaudeProcess | undefined {
    return this.procs.get(sessionId);
  }

  /** Process ids of the kept processes that are running, by session. */
  pids(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [id, p] of this.procs) if (p.alive && p.pid !== undefined) out.set(id, p.pid);
    return out;
  }

  /** Start a process for a session, making room first. */
  async start(sessionId: string, start: ProcessStart): Promise<ClaudeProcess> {
    await this.stop(sessionId);
    for (const [id, p] of [...this.procs]) if (!p.alive) this.forget(id, p);
    const extra = overLimit([...this.procs.values()], this.max);
    for (const [id, p] of [...this.procs]) {
      if (!extra.includes(p)) continue;
      this.log(`Claude Code: stopped the process kept for an older session (at most ${this.max} are kept).`);
      this.forget(id, p);
      void p.stop();
    }
    const onExit = start.onExit;
    const proc: ClaudeProcess = new ClaudeProcess({
      ...start,
      onExit: (how) => {
        this.forget(this.owner.get(proc) ?? sessionId, proc);
        if (!how.asked) this.log(`Claude Code: the process kept for a session ended by itself (code ${how.code ?? '?'}). The next message starts a new one.${how.stderr.trim() ? ' ' + how.stderr.trim().slice(-300) : ''}`);
        onExit?.(how);
      },
    });
    this.procs.set(sessionId, proc);
    this.owner.set(proc, sessionId);
    return proc;
  }

  /**
   * Give the process kept under one id to another (a process started ahead for "the next new
   * conversation" becomes that conversation's). False when there is none, or it has ended.
   */
  adopt(from: string, to: string): boolean {
    const proc = this.procs.get(from);
    if (!proc || !proc.alive || this.procs.has(to)) return false;
    this.procs.delete(from);
    this.clearTimer(from);
    this.procs.set(to, proc);
    this.owner.set(proc, to);
    return true;
  }

  /** A reply ended: the process is stopped when no other follows within `idleMs`. */
  rest(sessionId: string): void {
    this.clearTimer(sessionId);
    const proc = this.procs.get(sessionId);
    if (!proc) return;
    const timer = setTimeout(() => {
      if (this.procs.get(sessionId) !== proc || proc.busy) return;
      this.log(`Claude Code: stopped a process that was idle for ${Math.round(this.idleMs / 60_000)} minutes. The next message starts a new one.`);
      void this.stop(sessionId);
    }, this.idleMs);
    timer.unref();
    this.timers.set(sessionId, timer);
  }

  /** A reply starts: the idle clock stops. */
  wake(sessionId: string): void {
    this.clearTimer(sessionId);
  }

  async stop(sessionId: string, now = false): Promise<void> {
    const proc = this.procs.get(sessionId);
    if (!proc) return;
    this.forget(sessionId, proc);
    await proc.stop(now);
  }

  async stopAll(now = false): Promise<void> {
    const all = [...this.procs.entries()];
    for (const [id, p] of all) this.forget(id, p);
    await Promise.all(all.map(([, p]) => p.stop(now)));
  }

  private forget(sessionId: string, proc: ClaudeProcess): void {
    if (this.procs.get(sessionId) !== proc) return;
    this.procs.delete(sessionId);
    this.clearTimer(sessionId);
  }

  private clearTimer(sessionId: string): void {
    const t = this.timers.get(sessionId);
    if (t) clearTimeout(t);
    this.timers.delete(sessionId);
  }
}
