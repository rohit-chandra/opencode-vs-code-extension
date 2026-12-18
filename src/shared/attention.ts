import { NO_BACKGROUND, isWaiting, waitingText } from './turnStatus';
import type { BackgroundState } from './turnStatus';
import type { EngineEvent, EngineId, Part, PermissionRequest, QuestionRequest } from './types';

/**
 * Which sessions need the user, are working, or finished while nobody was looking.
 *
 * Every engine event goes through `AttentionTracker`, for every session of every engine, not only
 * the open one. The controller turns what it knows into `AttentionItem`s (History's dots, the
 * banner over the message box, the badges) and into notifications. Pure: no VS Code, no Node.
 */

/**
 * `needs`: waits for an answer. `working`: a reply is running. `waiting`: the turn is open only
 * for a background command or agents (nothing for the user to do: it never counts as `needs`,
 * and gets no badge, banner, notification or chime). `done` / `failed`: finished while not on screen.
 */
export type AttentionKind = 'needs' | 'working' | 'waiting' | 'done' | 'failed';

/** The order of the list: what needs the user, what works, what only waits, what has finished. */
export const ATTENTION_RANK: Record<AttentionKind, number> = { needs: 0, working: 1, waiting: 2, failed: 3, done: 3 };

/** The events a notification can be set up for. */
export type AttentionEvent = 'approval' | 'question' | 'finished' | 'failed';
export const ATTENTION_EVENTS: AttentionEvent[] = ['approval', 'question', 'finished', 'failed'];

/** How far an event is told: each level includes the ones before it. */
export type NotifyLevel = 'off' | 'openhub' | 'vscode' | 'desktop';
export const NOTIFY_LEVELS: NotifyLevel[] = ['off', 'openhub', 'vscode', 'desktop'];

export const DEFAULT_NOTIFY_LEVELS: Record<AttentionEvent, NotifyLevel> = { approval: 'desktop', question: 'desktop', finished: 'vscode', failed: 'vscode' };

export interface NotifySettings {
  levels: Record<AttentionEvent, NotifyLevel>;
  /** A short chime with each notification. */
  sound: boolean;
  /** Finished and failed sessions nobody has looked at count in the badges too. */
  badgeUnseen: boolean;
}

export const DEFAULT_NOTIFY: NotifySettings = { levels: { ...DEFAULT_NOTIFY_LEVELS }, sound: false, badgeUnseen: true };

export function notifyLevel(value: unknown, fallback: NotifyLevel): NotifyLevel {
  return NOTIFY_LEVELS.includes(value as NotifyLevel) ? (value as NotifyLevel) : fallback;
}

export function atLeast(level: NotifyLevel, wanted: NotifyLevel): boolean {
  return NOTIFY_LEVELS.indexOf(level) >= NOTIFY_LEVELS.indexOf(wanted);
}

export interface AttentionItem {
  engine: EngineId;
  sessionId: string;
  /** The session's title, when the chat knows it. */
  title: string;
  kind: AttentionKind;
  /** The event behind it, which decides whether it counts (see `NotifySettings.levels`). */
  event: AttentionEvent | undefined;
  /** What it waits for, or why it stopped: "Wants to run npm test". */
  text: string;
  since: number;
  /** One short, ordinary command that may be answered from the banner. Anything else opens the session. */
  quick?: { requestId: string; command: string };
}

/** A change worth telling the user about. */
export interface AttentionSignal {
  engine: EngineId;
  sessionId: string;
  event: AttentionEvent;
}

/** A notification outside the chat. `level` is the furthest it may go: `desktop` falls back to VS Code while VS Code is in front. */
export interface AttentionAlert {
  level: 'vscode' | 'desktop';
  event: AttentionEvent;
  engine: EngineId;
  sessionId: string;
  title: string;
  text: string;
  /** From "Send a test notification": shown however the session stands. */
  test?: boolean;
}

interface Entry {
  engine: EngineId;
  sessionId: string;
  busy: boolean;
  busySince: number;
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
  /** Set when a turn ended; cleared once the user has seen the session. */
  ended?: { at: number; error?: string; seen: boolean };
  /** An error during the running turn. */
  error?: string;
  /** When the first of the waiting requests came. */
  waitingSince: number;
  /** Sub-agents of the running turn still at work (their tool calls' ids). */
  agents: Set<string>;
  /** The engine called the session idle while agents still worked: the turn ends when the last one reports. */
  idleWithAgents: boolean;
  /** Since when (`idleWithAgents`). */
  idleSince: number;
  /** How many agents the running turn has started. */
  agentsStarted: Set<string>;
  /** What the turn left running in the background, where the engine reports it. */
  background: BackgroundState;
}

/** Saved between reloads: finished sessions the user has not looked at yet. */
export interface UnseenRecord {
  engine: EngineId;
  sessionId: string;
  at: number;
  error?: string;
}

const key = (engine: EngineId, sessionId: string) => `${engine}|${sessionId}`;

/** Commands with these words are never approved from outside the session. */
const RISKY = /(^|[\s;&|(])(rm|rmdir|del|erase|rd|remove-item|mv|move|dd|mkfs|format|shutdown|reboot|kill|pkill|killall|sudo|su|chmod|chown|truncate|drop|curl|wget|iwr|invoke-webrequest|ssh|scp)(\s|$)|git\s+(push|reset|clean|checkout|rebase|branch\s+-D)|--force|-rf\b|>|\|\s*(sh|bash|zsh|pwsh|powershell)\b/i;
const COMMAND_KINDS = /^(bash|shell|command|exec|run_shell_command|terminal)$/i;
export const QUICK_MAX = 80;

/**
 * The command of a permission request when it is short and ordinary enough to answer from the
 * banner: one command, one line, at most `QUICK_MAX` characters, nothing that deletes, moves,
 * downloads, force-pushes or redirects. Edits, tools and everything else need the full card.
 */
export function quickCommand(p: PermissionRequest): string | undefined {
  // A command the guard flagged is answered on its own card, never from the banner.
  if (p.danger || !COMMAND_KINDS.test(p.kind)) return undefined;
  const command = (p.detail ?? '').trim();
  if (!command || command.includes('\n') || command.length > QUICK_MAX) return undefined;
  if (RISKY.test(command)) return undefined;
  return command;
}

function firstLine(text: string, max = 120): string {
  const line = text.trim().split('\n')[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function permissionText(p: PermissionRequest): string {
  const command = COMMAND_KINDS.test(p.kind) ? (p.detail ?? '').trim() : '';
  if (command && !command.includes('\n')) return `Wants to run ${firstLine(command, 100)}`;
  return firstLine(p.title.replace(/^Allow\s+/i, 'Wants to: ').replace(/\?$/, ''));
}

export function questionText(q: QuestionRequest): string {
  if (q.plan) return 'Plan waiting for you';
  if (q.form) return `${q.form.server} needs a few details`;
  const first = q.questions[0]?.question?.trim();
  return first ? `Asked: ${firstLine(first)}` : 'Asked a question';
}

export class AttentionTracker {
  private entries = new Map<string, Entry>();
  /** Sub-agent sessions point at the session that started them. */
  private parents = new Map<string, string>();

  private entry(engine: EngineId, sessionId: string): Entry {
    const k = key(engine, sessionId);
    let e = this.entries.get(k);
    if (!e) {
      e = { engine, sessionId, busy: false, busySince: 0, permissions: [], questions: [], waitingSince: 0, agents: new Set(), idleWithAgents: false, idleSince: 0, agentsStarted: new Set(), background: NO_BACKGROUND };
      this.entries.set(k, e);
    }
    return e;
  }

  /** The session a request or event belongs to: a sub-agent's counts as its parent's. */
  rootOf(engine: EngineId, sessionId: string): string {
    let id = sessionId;
    for (let i = 0; i < 8; i++) {
      const parent = this.parents.get(key(engine, id));
      if (!parent) break;
      id = parent;
    }
    return id;
  }

  isChild(engine: EngineId, sessionId: string): boolean {
    return this.parents.has(key(engine, sessionId));
  }

  /**
   * Follow one engine event. `owner` names the session a request belongs to when the tracker
   * cannot tell by itself (a sub-agent's session that was never announced). Returns what is
   * worth a notification, if anything.
   */
  apply(engine: EngineId, event: EngineEvent, now: number, owner?: (sessionId: string) => string | undefined): AttentionSignal | undefined {
    const root = (sessionId: string) => {
      const r = this.rootOf(engine, sessionId);
      return r === sessionId && !this.entries.has(key(engine, sessionId)) ? (owner?.(sessionId) ?? sessionId) : r;
    };
    switch (event.type) {
      case 'session.updated':
        if (event.session.parentId) {
          this.parents.set(key(engine, event.session.id), event.session.parentId);
          this.entries.delete(key(engine, event.session.id));
        }
        return undefined;
      case 'session.deleted':
        this.entries.delete(key(engine, event.sessionId));
        this.parents.delete(key(engine, event.sessionId));
        return undefined;
      case 'session.status': {
        // A sub-agent's own session going busy or idle says nothing about the turn of its parent.
        if (this.isChild(engine, event.sessionId)) return undefined;
        const e = this.entry(engine, event.sessionId);
        if (event.activity !== 'idle') {
          e.idleWithAgents = false;
          if (!e.busy) {
            e.busy = true;
            e.busySince = now;
            e.error = undefined;
            e.ended = undefined;
            e.agentsStarted.clear();
            e.background = NO_BACKGROUND;
          }
          return undefined;
        }
        if (!e.busy) return undefined;
        // Agents of the turn still at work: the turn goes on until they have reported.
        if (e.agents.size && !event.final) {
          if (!e.idleWithAgents) e.idleSince = now;
          e.idleWithAgents = true;
          return undefined;
        }
        return this.end(e, now);
      }
      case 'message.updated': {
        const m = event.message;
        if (m.role !== 'assistant') return undefined;
        const e = this.entries.get(key(engine, root(m.sessionId)));
        if (!e) return undefined;
        if (m.error && e.busy) e.error = firstLine(m.error);
        for (const p of m.parts) this.agent(e, p);
        return this.agentsDone(e, now);
      }
      case 'part.updated': {
        const e = this.entries.get(key(engine, root(event.sessionId)));
        if (!e || !this.agent(e, event.part)) return undefined;
        return this.agentsDone(e, now);
      }
      case 'background.changed': {
        // What a turn waits for is never a reason to call the user: this returns no signal, whatever changed.
        if (this.isChild(engine, event.sessionId)) return undefined;
        const e = this.entries.get(key(engine, event.sessionId));
        if (e) e.background = { tasks: event.tasks, ...(event.replyEndedAt !== undefined ? { replyEndedAt: event.replyEndedAt } : {}) };
        return undefined;
      }
      case 'error': {
        if (!event.sessionId) return undefined;
        const e = this.entries.get(key(engine, root(event.sessionId)));
        if (e?.busy) e.error = firstLine(event.message);
        return undefined;
      }
      case 'permission.asked': {
        const e = this.entry(engine, root(event.request.sessionId));
        if (e.permissions.some((p) => p.id === event.request.id)) return undefined;
        if (!e.permissions.length && !e.questions.length) e.waitingSince = now;
        e.permissions.push(event.request);
        return { engine, sessionId: e.sessionId, event: 'approval' };
      }
      case 'permission.resolved':
        for (const e of this.entries.values()) if (e.engine === engine) e.permissions = e.permissions.filter((p) => p.id !== event.requestId);
        return undefined;
      case 'question.asked': {
        const e = this.entry(engine, root(event.request.sessionId));
        if (e.questions.some((q) => q.id === event.request.id)) return undefined;
        if (!e.permissions.length && !e.questions.length) e.waitingSince = now;
        e.questions.push(event.request);
        return { engine, sessionId: e.sessionId, event: 'question' };
      }
      case 'question.resolved':
        for (const e of this.entries.values()) if (e.engine === engine) e.questions = e.questions.filter((q) => q.id !== event.requestId);
        return undefined;
      default:
        return undefined;
    }
  }

  private end(e: Entry, now: number): AttentionSignal {
    e.busy = false;
    e.idleWithAgents = false;
    e.agents.clear();
    e.agentsStarted.clear();
    e.background = NO_BACKGROUND;
    const error = e.error;
    e.error = undefined;
    e.ended = { at: now, error, seen: false };
    return { engine: e.engine, sessionId: e.sessionId, event: error ? 'failed' : 'finished' };
  }

  /** Follow a sub-agent's tool call. Returns whether the part was one. */
  private agent(e: Entry, part: Part): boolean {
    if (part.type !== 'tool' || !part.sub) return false;
    e.agentsStarted.add(part.callId ?? part.id);
    if (part.sub.status === 'running') e.agents.add(part.callId ?? part.id);
    else e.agents.delete(part.callId ?? part.id);
    return true;
  }

  /** The engine already called the session idle and the last agent has reported: the turn is over. */
  private agentsDone(e: Entry, now: number): AttentionSignal | undefined {
    return e.busy && e.idleWithAgents && e.agents.size === 0 ? this.end(e, now) : undefined;
  }

  /** A request was answered from the chat: forget it without waiting for the engine to say so. */
  resolve(requestId: string): void {
    for (const e of this.entries.values()) {
      e.permissions = e.permissions.filter((p) => p.id !== requestId);
      e.questions = e.questions.filter((q) => q.id !== requestId);
    }
  }

  /** The user has looked at the session: it no longer counts as finished-and-unseen. Returns whether that changed anything. */
  markSeen(engine: EngineId, sessionId: string): boolean {
    const e = this.entries.get(key(engine, sessionId));
    if (!e?.ended || e.ended.seen) return false;
    e.ended.seen = true;
    return true;
  }

  /** Whether a turn of the session is running, as far as the tracker knows. */
  isBusy(engine: EngineId, sessionId: string): boolean {
    return !!this.entries.get(key(engine, sessionId))?.busy;
  }

  /** A turn that ended while the user was looking needs no reminder. */
  endedUnseen(engine: EngineId, sessionId: string): boolean {
    const e = this.entries.get(key(engine, sessionId));
    return !!e?.ended && !e.ended.seen;
  }

  /** Requests waiting in a session (its sub-agents' included), for the open session's cards. */
  requests(engine: EngineId, sessionId: string | undefined): { permissions: PermissionRequest[]; questions: QuestionRequest[] } {
    const e = sessionId ? this.entries.get(key(engine, sessionId)) : undefined;
    return { permissions: e ? [...e.permissions] : [], questions: e ? [...e.questions] : [] };
  }

  permission(requestId: string): { engine: EngineId; request: PermissionRequest } | undefined {
    for (const e of this.entries.values()) {
      const request = e.permissions.find((p) => p.id === requestId);
      if (request) return { engine: e.engine, request };
    }
    return undefined;
  }

  /** The engine stopped or was restarted: what it was running is gone, and so are its questions. */
  engineStopped(engine: EngineId): void {
    for (const e of this.entries.values()) {
      if (e.engine !== engine) continue;
      e.permissions = [];
      e.questions = [];
      e.busy = false;
      e.idleWithAgents = false;
      e.background = NO_BACKGROUND;
    }
  }

  /** Everything that needs a mark, most urgent first: needs the user (oldest first), working, only waiting for background work, then finished (newest first). */
  items(titleOf: (engine: EngineId, sessionId: string) => string | undefined): AttentionItem[] {
    const out: AttentionItem[] = [];
    for (const e of this.entries.values()) {
      const title = titleOf(e.engine, e.sessionId) ?? 'Untitled session';
      const base = { engine: e.engine, sessionId: e.sessionId, title };
      const p = e.permissions[0];
      const q = e.questions[0];
      if (p || q) {
        const waiting = e.permissions.length + e.questions.length;
        const command = waiting === 1 && p ? quickCommand(p) : undefined;
        out.push({
          ...base,
          kind: 'needs',
          event: p ? 'approval' : 'question',
          text: p ? permissionText(p) : questionText(q),
          since: e.waitingSince,
          ...(command ? { quick: { requestId: p.id, command } } : {}),
        });
      } else if (e.busy && isWaiting(e.background, e.idleWithAgents)) {
        // Still a turn in progress, but one that only waits: its own mark, and never the user's turn.
        out.push({ ...base, kind: 'waiting', event: undefined, text: waitingText(e.background, { running: e.agents.size, total: e.agentsStarted.size }), since: e.background.replyEndedAt ?? (e.idleWithAgents ? e.idleSince : e.busySince) });
      } else if (e.busy) {
        out.push({ ...base, kind: 'working', event: undefined, text: 'Working', since: e.busySince });
      } else if (e.ended && !e.ended.seen) {
        out.push({ ...base, kind: e.ended.error ? 'failed' : 'done', event: e.ended.error ? 'failed' : 'finished', text: e.ended.error ? `Stopped: ${e.ended.error}` : 'Finished, not opened yet', since: e.ended.at });
      }
    }
    const rank = ATTENTION_RANK;
    return out.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.kind === 'needs' ? a.since - b.since : b.since - a.since));
  }

  /** Finished sessions not seen yet, to keep across a reload. */
  unseen(): UnseenRecord[] {
    const out: UnseenRecord[] = [];
    for (const e of this.entries.values()) if (e.ended && !e.ended.seen && !e.busy) out.push({ engine: e.engine, sessionId: e.sessionId, at: e.ended.at, ...(e.ended.error ? { error: e.ended.error } : {}) });
    return out;
  }

  restore(records: UnseenRecord[]): void {
    for (const r of records) {
      if (!r || typeof r.sessionId !== 'string' || typeof r.engine !== 'string') continue;
      const e = this.entry(r.engine, r.sessionId);
      if (!e.busy && !e.ended) e.ended = { at: r.at, error: r.error, seen: false };
    }
  }
}

/** The items a setting lets through to badges, the banner and notifications. */
export function counted(items: AttentionItem[], settings: NotifySettings): AttentionItem[] {
  return items.filter((i) => {
    if (i.kind === 'working' || i.kind === 'waiting' || !i.event) return false;
    if (!atLeast(settings.levels[i.event], 'openhub')) return false;
    return i.kind === 'needs' || settings.badgeUnseen;
  });
}

/**
 * The editor tab's title. A session that needs the user comes first; while none does, a turn
 * that is open only for background work says "· waiting" (VS Code gives an editor tab no
 * tooltip of its own, so what it waits for is said in the chat and in History).
 */
export function panelTitle(needs: number, waiting: number): string {
  if (needs > 0) return `OpenHub · ${needs === 1 ? '1 needs you' : `${needs} need you`}`;
  return waiting > 0 ? 'OpenHub · waiting' : 'OpenHub';
}
