import type { Engine, Logger } from './engine';
import { errorMessage } from './engine';
import type { KeyValueStore } from './usageLedger';
import { fallbackTitle, isSubstantive, isWeakTitle, sameTitle, tidyTitle, titleRequest } from '../shared/sessionTitle';
import type { ChatMessage, EngineId, ModelRef, SessionActivity, SessionInfo, TokenUsage } from '../shared/types';

/** What the namer needs from the controller. */
export interface NamerHost {
  log: Logger;
  /** The `sessions.autoName` setting. */
  enabled(): boolean;
  /** Where the sessions under watch are remembered across reloads (the workspace's own storage, on this machine). */
  store: KeyValueStore;
  engine(id: EngineId): Engine | undefined;
  /** The session's messages as they stand, without the chat's own local notes. */
  messages(engine: EngineId, sessionId: string): Promise<ChatMessage[]>;
  /** The session's name as the history shows it, when the controller knows it. */
  title(engine: EngineId, sessionId: string): string | undefined;
  /** Tokens a title request used, to be counted under the session. */
  recordUsage(engine: EngineId, sessionId: string, model: ModelRef, usage: TokenUsage): void;
}

/** Saved per session: replies seen so far, and whether the naming is over for good. */
interface Saved {
  /** Finished replies looked at. */
  r: number;
  /** Named (or found to have a name, or renamed by the user): never looked at again. */
  d?: 1;
  /** When it was put under watch, to drop the oldest. */
  t: number;
}

interface Live {
  busy: boolean;
  title?: string;
  timer?: ReturnType<typeof setTimeout>;
  /** The evaluation under way, with the way to stop its model call. */
  run?: { abort: AbortController; interrupted?: boolean };
}

const STORE_KEY = 'sessionNames';
const MAX_REMEMBERED = 400;
/** After this many replies a session whose user has said nothing to name it by gets the best that can be had. */
const MAX_REPLIES = 3;

/**
 * Names a new session once: after a reply has finished, a session whose name is still a
 * placeholder (a default, or the first message itself) gets a short title written by its own
 * model, or a cleaned line of the user's own words when the model cannot be asked.
 *
 * Only sessions handed to `watch` are ever touched: the ones whose first message was sent from
 * this chat. A session that existed before, a fork, a copy, or one the user has named is not
 * under watch, and a session leaves the watch for good the moment it is named, found to have
 * a name already, or renamed by the user. That fact is saved, so a reload does not start over.
 * Engine-agnostic; no `vscode`.
 */
export class SessionNamer {
  private saved: Record<string, Saved>;
  private live = new Map<string, Live>();
  private disposed = false;
  /** How long after a reply the session is looked at: an engine's own name may arrive just behind the reply (the tests shorten it). */
  settleMs = 1500;
  /** How long the model gets to answer a title request (the tests shorten it). */
  timeoutMs = 15_000;

  constructor(private readonly host: NamerHost) {
    const stored = host.store.get<Record<string, Saved>>(STORE_KEY);
    this.saved = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
  }

  private key(engine: EngineId, sessionId: string): string {
    return `${engine}:${sessionId}`;
  }

  private persist(): void {
    const keys = Object.keys(this.saved);
    if (keys.length > MAX_REMEMBERED) {
      // A session that drops off the end is simply no longer under watch: it is never renamed.
      keys.sort((a, b) => (this.saved[a].t ?? 0) - (this.saved[b].t ?? 0));
      for (const k of keys.slice(0, keys.length - MAX_REMEMBERED)) delete this.saved[k];
    }
    void Promise.resolve(this.host.store.update(STORE_KEY, structuredClone(this.saved))).catch((e) => this.host.log.warn(`Could not save which sessions were named: ${errorMessage(e)}`));
  }

  private liveOf(key: string): Live {
    let l = this.live.get(key);
    if (!l) this.live.set(key, (l = { busy: false }));
    return l;
  }

  /** Whether a session is still waiting for its name. */
  watching(engine: EngineId, sessionId: string): boolean {
    const s = this.saved[this.key(engine, sessionId)];
    return !!s && !s.d;
  }

  /** A session was created for a first message sent from this chat: it may be named once. */
  watch(engine: EngineId, session: SessionInfo): void {
    if (this.disposed || !this.host.enabled()) return;
    const key = this.key(engine, session.id);
    if (this.saved[key]) return;
    this.saved[key] = { r: 0, t: Date.now() };
    this.liveOf(key).title = session.title;
    this.persist();
  }

  /** The user gave the session a name (or it became something else, such as the kept half of a rewind): theirs stays. */
  userRenamed(engine: EngineId, sessionId: string): void {
    const key = this.key(engine, sessionId);
    const s = this.saved[key];
    if (!s) return;
    this.finish(key);
  }

  sessionUpdated(engine: EngineId, session: SessionInfo): void {
    const key = this.key(engine, session.id);
    if (!this.saved[key] || this.saved[key].d) return;
    this.liveOf(key).title = session.title;
  }

  sessionDeleted(engine: EngineId, sessionId: string): void {
    const key = this.key(engine, sessionId);
    if (!this.saved[key]) return;
    this.stop(key);
    this.live.delete(key);
    delete this.saved[key];
    this.persist();
  }

  /** A session went busy or idle. The end of a reply is when a session under watch is looked at. */
  sessionStatus(engine: EngineId, sessionId: string, activity: SessionActivity): void {
    const key = this.key(engine, sessionId);
    const s = this.saved[key];
    if (!s || s.d || this.disposed) return;
    const live = this.liveOf(key);
    if (activity !== 'idle') {
      live.busy = true;
      if (live.timer) clearTimeout(live.timer);
      live.timer = undefined;
      // A title request never runs alongside a turn of its session: it is dropped and asked again after the turn.
      if (live.run) {
        live.run.interrupted = true;
        live.run.abort.abort();
      }
      return;
    }
    live.busy = false;
    if (live.timer) clearTimeout(live.timer);
    live.timer = setTimeout(() => {
      live.timer = undefined;
      void this.evaluate(engine, sessionId).catch((e) => this.host.log.warn(`Could not name the session: ${errorMessage(e)}`));
    }, this.settleMs);
  }

  dispose(): void {
    this.disposed = true;
    for (const key of this.live.keys()) this.stop(key);
    this.live.clear();
  }

  private stop(key: string): void {
    const live = this.live.get(key);
    if (!live) return;
    if (live.timer) clearTimeout(live.timer);
    live.timer = undefined;
    live.run?.abort.abort();
  }

  /** The session is done with: it is not looked at again, in this window or after a reload. */
  private finish(key: string): void {
    const s = this.saved[key];
    if (s) s.d = 1;
    this.stop(key);
    this.live.delete(key);
    this.persist();
  }

  private async currentTitle(engine: Engine, key: string, sessionId: string): Promise<string | undefined> {
    const known = this.host.title(engine.id, sessionId) ?? this.live.get(key)?.title;
    if (known !== undefined) return known;
    return (await engine.listSessions().catch(() => [] as SessionInfo[])).find((s) => s.id === sessionId)?.title;
  }

  private async evaluate(engineId: EngineId, sessionId: string): Promise<void> {
    const key = this.key(engineId, sessionId);
    const saved = this.saved[key];
    const live = this.live.get(key);
    const engine = this.host.engine(engineId);
    // Switched off after the session was put under watch: nothing happens, now or later in this state.
    if (!saved || saved.d || !live || live.busy || live.run || this.disposed || !engine || !this.host.enabled()) return;
    const run = { abort: new AbortController(), interrupted: false };
    live.run = run;
    const over = () => this.disposed || this.saved[key] !== saved || !!saved.d || run.interrupted;
    try {
      const messages = await this.host.messages(engineId, sessionId);
      if (over()) return;
      const users = messages.filter((m) => m.role === 'user').map(textOf).filter((t) => t.trim());
      const replies = messages.filter((m) => m.role === 'assistant');
      const answer = [...replies].reverse().map(textOf).find((t) => t.trim()) ?? '';
      // A reply that failed or was stopped before it said anything is not a reply to name a session after.
      if (users.length === 0 || !answer) return;
      saved.r += 1;
      this.persist();

      const title = await this.currentTitle(engine, key, sessionId);
      if (over() || title === undefined) return;
      // A name the engine wrote itself (opencode names its sessions) is kept as it is.
      if (!isWeakTitle(title, users[0])) return this.finish(key);

      const substantive = isSubstantive(users.join('\n'));
      // "hi" says nothing yet: wait for the next reply, a few times.
      if (!substantive && saved.r < MAX_REPLIES) return;

      let name: string | undefined;
      // Asked again only while it was a new turn that cut the request short; not for ever.
      if (substantive && engine.suggestTitle && saved.r <= MAX_REPLIES) {
        const asked = [...messages].reverse().find((m) => m.role === 'user' && m.model)?.model ?? [...replies].reverse().find((m) => m.model)?.model;
        try {
          const suggestion = await this.ask(engine, sessionId, { model: asked, text: titleRequest(users, answer) }, run.abort);
          if (suggestion?.usage && (suggestion.model ?? asked)) this.host.recordUsage(engineId, sessionId, (suggestion.model ?? asked)!, suggestion.usage);
          name = tidyTitle(suggestion?.text);
          if (!name && !over()) this.host.log.info(`The model's answer to the title request was not usable as a session name; using the first message instead.`);
        } catch (err) {
          // A turn that started meanwhile: the request was dropped on purpose, and the next reply asks again.
          if (run.interrupted) return;
          if (!over()) this.host.log.warn(`Could not ask the model for a session name (${errorMessage(err)}); using the first message instead.`);
        }
      }
      if (over()) return;
      // The name may have changed while the model was asked: one written meanwhile wins.
      const now = await this.currentTitle(engine, key, sessionId);
      if (over()) return;
      if (now !== undefined && now !== title && !isWeakTitle(now, users[0])) return this.finish(key);

      name ??= fallbackTitle(users);
      // Done before the rename is sent: whatever happens to it, this session is not named a second time.
      this.finish(key);
      if (!name || sameTitle(name, now ?? title)) return;
      await engine.renameSession(sessionId, name).catch((err) => this.host.log.warn(`Could not name the session: ${errorMessage(err)}`));
    } finally {
      if (live.run === run) live.run = undefined;
    }
  }

  /** One title request, given up after `timeoutMs`. */
  private async ask(engine: Engine, sessionId: string, request: { model?: ModelRef; text: string }, abort: AbortController): Promise<Awaited<ReturnType<NonNullable<Engine['suggestTitle']>>>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`no answer after ${Math.round(this.timeoutMs / 1000)} s`));
        abort.abort();
      }, this.timeoutMs);
    });
    const stopped = new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
    // The losers of the race must not surface as unhandled rejections.
    timeout.catch(() => undefined);
    stopped.catch(() => undefined);
    const call = engine.suggestTitle!(sessionId, request, abort.signal);
    call.catch(() => undefined);
    try {
      return await Promise.race([call, timeout, stopped]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function textOf(message: ChatMessage): string {
  return message.parts.map((p) => (p.type === 'text' ? p.text : '')).filter(Boolean).join('\n');
}
