import type { Engine, Logger } from '../core/engine';
import { errorMessage } from '../core/engine';
import { newId } from '../core/ids';
import type { NextTask } from '../shared/followUp';
import { lastTurn, mentionsLeftover, messageText, nextTaskRequest, parseNextTask, turnDidWork } from '../shared/followUp';
import { cleanMessageText } from '../shared/sessionTitle';
import type { ChatMessage, EngineId, ModelRef, SessionActivity, TokenUsage } from '../shared/types';

/** What the suggestions need from the chat. */
export interface NextTaskHost {
  log: Logger;
  /** The `suggestNext` setting. */
  enabled(): boolean;
  engine(id: EngineId): Engine | undefined;
  /** The chat as it stands: the open session, whether a turn runs, its messages. */
  view(): { engine: EngineId; sessionId: string | undefined; activity: SessionActivity; messages: ChatMessage[]; model: ModelRef | undefined };
  show(task: NextTask | undefined): void;
  /** Tokens the follow-up request used, counted under the session. */
  recordUsage(engine: EngineId, sessionId: string, model: ModelRef, usage: TokenUsage): void;
}

/**
 * "Suggested next": after a turn of the open session ends, one task the agent noticed but left
 * alone. Only for a turn that did real work (tool calls) whose answer says something was left
 * undone, so most turns cost nothing; then the engine's own suggestion when it made one
 * (`Engine.takeSuggestion`), else one small request through `suggestTitle` without tools.
 * Never during a turn: a new turn drops the request and the card. No `vscode`.
 */
export class NextTasks {
  /** How long after a turn ends it is looked at (an engine's own suggestion may come just behind the reply; the tests shorten it). */
  settleMs = 1200;
  timeoutMs = 20_000;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private run: AbortController | undefined;
  private disposed = false;

  constructor(private readonly host: NextTaskHost) {}

  /** A turn of the open session ended. `stopped`: the user stopped it, which is no time to suggest more. */
  turnEnded(engine: EngineId, sessionId: string, stopped: boolean): void {
    this.cancel();
    if (stopped || this.disposed || !this.host.enabled()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.evaluate(engine, sessionId).catch((err) => this.host.log.warn(`Suggested next: ${errorMessage(err)}`));
    }, this.settleMs);
  }

  /** A new turn, another session, a new message: what was being worked out is dropped. */
  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.run?.abort();
    this.run = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  private async evaluate(engineId: EngineId, sessionId: string): Promise<void> {
    const v = this.host.view();
    const engine = this.host.engine(engineId);
    if (!engine || v.engine !== engineId || v.sessionId !== sessionId || v.activity !== 'idle') return;
    const turn = lastTurn(v.messages);
    if (!turn) return;
    const last = turn.replies[turn.replies.length - 1];
    if (last.error || !turnDidWork(turn.replies)) return;
    const answer = [...turn.replies].reverse().map(messageText).find((t) => t.trim()) ?? '';
    const user = cleanMessageText(messageText(turn.user));
    if (!answer.trim() || !user) return;
    const still = () => {
      const now = this.host.view();
      return !this.disposed && now.engine === engineId && now.sessionId === sessionId && now.activity === 'idle' && now.messages.filter((m) => !m.id.startsWith('local_')).at(-1)?.id === last.id;
    };
    // The engine's own suggestion, when its backend made one at the end of this turn.
    const own = parseNextTask(engine.takeSuggestion?.(sessionId));
    if (own) return this.show({ id: newId('next'), engine: engineId, sessionId, afterId: last.id, text: own, source: 'engine' }, still);
    if (!mentionsLeftover(answer) || !engine.suggestTitle) return;
    const model = turn.user.model ?? last.model ?? v.model;
    const abort = new AbortController();
    this.run = abort;
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      const reply = await engine.suggestTitle(sessionId, { model, text: nextTaskRequest(user, answer), maxTokens: 120 }, abort.signal);
      const used = reply?.model ?? model;
      if (reply?.usage && used) this.host.recordUsage(engineId, sessionId, used, reply.usage);
      if (abort.signal.aborted) return;
      const text = parseNextTask(reply?.text);
      if (text) this.show({ id: newId('next'), engine: engineId, sessionId, afterId: last.id, text, source: 'request' }, still);
    } catch (err) {
      if (!abort.signal.aborted) this.host.log.info(`Suggested next: no suggestion (${errorMessage(err)}).`);
    } finally {
      clearTimeout(timer);
      if (this.run === abort) this.run = undefined;
    }
  }

  private show(task: NextTask, still: () => boolean): void {
    if (still()) this.host.show(task);
  }
}
