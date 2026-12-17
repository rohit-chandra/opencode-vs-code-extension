import type { Logger } from '../core/engine';
import type { KeyValueStore } from '../core/usageLedger';
import { applyMark, markKey, markSent, pruneMarks, setAsked, setStopped } from '../shared/sessionStates';
import type { MarkAction, SessionMark, TurnInFlight } from '../shared/sessionStates';
import type { EngineId } from '../shared/types';

/** Where the marks of this folder's sessions are kept (VS Code's storage for the workspace). */
export const MARKS_KEY = 'sessions.marks';
/** Turns running now. Left over at start-up means the window closed or reloaded in the middle of them. */
export const IN_FLIGHT_KEY = 'sessions.inFlight';
/** How often a running turn's "still alive" time is saved, so a reload can say about when it was cut off. */
const ALIVE_EVERY_MS = 30_000;

export interface SessionMarksHost {
  log: Logger;
  state: KeyValueStore;
  /** The marks changed: send them to the view and recount what needs the user. */
  changed(marks: Record<string, SessionMark>): void;
}

/**
 * OpenHub's own states of sessions (see `src/shared/sessionStates.ts`) and the turns in flight,
 * saved in the workspace's state. Owned by the controller as `controller.marks`.
 */
export class SessionMarks {
  private current: Record<string, SessionMark>;
  private inFlight: Record<string, TurnInFlight>;
  /** Turns the last window left running: each now has a `stopped` mark. */
  readonly leftovers: TurnInFlight[];
  private closing = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly host: SessionMarksHost, now = Date.now()) {
    const saved = host.state.get<Record<string, SessionMark>>(MARKS_KEY);
    this.current = saved && typeof saved === 'object' ? { ...saved } : {};
    const flying = host.state.get<Record<string, TurnInFlight>>(IN_FLIGHT_KEY);
    this.leftovers = flying && typeof flying === 'object' ? Object.values(flying).filter((t) => t && typeof t.sessionId === 'string' && typeof t.engine === 'string') : [];
    this.inFlight = {};
    for (const t of this.leftovers) {
      this.current = setStopped(this.current, markKey(t.engine, t.sessionId), { at: t.alive || t.startedAt || now, startedAt: t.startedAt || now, ...(t.messageId ? { messageId: t.messageId } : {}) });
    }
    if (this.leftovers.length) {
      host.log.info(`${this.leftovers.length === 1 ? 'A reply was' : `${this.leftovers.length} replies were`} running when VS Code closed: ${this.leftovers.map((t) => `${t.engine} ${t.sessionId}`).join(', ')}.`);
      this.saveMarks();
      this.saveInFlight();
    }
  }

  get marks(): Record<string, SessionMark> {
    return this.current;
  }

  of(engine: EngineId, sessionId: string): SessionMark | undefined {
    return this.current[markKey(engine, sessionId)];
  }

  private update(next: Record<string, SessionMark>): void {
    if (next === this.current) return;
    this.current = next;
    this.saveMarks();
    this.host.changed(next);
  }

  private saveMarks(): void {
    void Promise.resolve(this.host.state.update(MARKS_KEY, pruneMarks(this.current))).catch((e) => this.host.log.warn(`Could not save the session states: ${String(e)}`));
  }

  private saveInFlight(): void {
    void Promise.resolve(this.host.state.update(IN_FLIGHT_KEY, Object.keys(this.inFlight).length ? this.inFlight : undefined)).catch(() => undefined);
  }

  /** Star, hold, done (and back), or Dismiss on the card after a reload. */
  act(engine: EngineId, sessionId: string, action: MarkAction): void {
    this.update(applyMark(this.current, markKey(engine, sessionId), action));
  }

  setAsked(engine: EngineId, sessionId: string, asked: SessionMark['asked']): void {
    this.update(setAsked(this.current, markKey(engine, sessionId), asked));
  }

  /** The cut-off turn goes on after all (opencode's own server is still running it), or the user moved on. */
  clearStopped(engine: EngineId, sessionId: string): void {
    this.update(setStopped(this.current, markKey(engine, sessionId), undefined));
  }

  setStoppedFiles(engine: EngineId, sessionId: string, files: number): void {
    const stopped = this.of(engine, sessionId)?.stopped;
    if (stopped && stopped.files !== files) this.update(setStopped(this.current, markKey(engine, sessionId), { ...stopped, files }));
  }

  /* ------------------------------------------------------------ turns */

  /** The user sent a message in the session: a turn starts. It is not done any more, and what it was waiting with is answered. */
  turnStarted(engine: EngineId, sessionId: string, now = Date.now()): void {
    this.update(markSent(this.current, markKey(engine, sessionId)));
    if (this.closing) return;
    this.inFlight = { ...this.inFlight, [markKey(engine, sessionId)]: { engine, sessionId, startedAt: now, alive: now } };
    this.saveInFlight();
    this.timer ??= setInterval(() => this.alive(), ALIVE_EVERY_MS);
    this.timer.unref?.();
  }

  /** What the turn started from, once known: the user's message and the workspace snapshot. */
  noteTurn(engine: EngineId, sessionId: string, info: { messageId?: string; before?: string }): void {
    const t = this.inFlight[markKey(engine, sessionId)];
    if (!t || this.closing) return;
    const next = { ...t, ...(info.messageId && !t.messageId ? { messageId: info.messageId } : {}), ...(info.before ? { before: info.before } : {}) };
    if (next.messageId === t.messageId && next.before === t.before) return;
    this.inFlight = { ...this.inFlight, [markKey(engine, sessionId)]: next };
    this.saveInFlight();
  }

  hasTurn(engine: EngineId, sessionId: string): boolean {
    return !!this.inFlight[markKey(engine, sessionId)];
  }

  /** The turn ended, however it ended (done, failed, stopped). Not while the window is closing: then it was cut off. */
  turnEnded(engine: EngineId, sessionId: string): void {
    if (this.closing || !this.inFlight[markKey(engine, sessionId)]) return;
    const { [markKey(engine, sessionId)]: _gone, ...rest } = this.inFlight;
    this.inFlight = rest;
    this.saveInFlight();
    this.idleTimer();
  }

  /** The engine stopped or was restarted: its turns are over. */
  engineStopped(engine: EngineId): void {
    if (this.closing) return;
    const rest = Object.fromEntries(Object.entries(this.inFlight).filter(([, t]) => t.engine !== engine));
    if (Object.keys(rest).length === Object.keys(this.inFlight).length) return;
    this.inFlight = rest;
    this.saveInFlight();
    this.idleTimer();
  }

  private alive(now = Date.now()): void {
    if (!Object.keys(this.inFlight).length) return this.idleTimer();
    this.inFlight = Object.fromEntries(Object.entries(this.inFlight).map(([k, t]) => [k, { ...t, alive: now }]));
    this.saveInFlight();
  }

  private idleTimer(): void {
    if (this.timer && !Object.keys(this.inFlight).length) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** VS Code is closing or reloading: the turns in flight are kept as they are, with the time. */
  windowClosing(now = Date.now()): void {
    if (this.closing) return;
    this.alive(now);
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
