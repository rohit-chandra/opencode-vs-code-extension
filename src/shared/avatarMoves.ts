/**
 * Agent Smith's moves: which one a change of the view state calls for (`moveFor`), and the manners
 * that keep them rare and out of the way (`Manners`). Pure; the webview feeds it states and the
 * avatar bundle (`webview/src/avatar/moves.ts`) draws the moves.
 *
 * A move is a short one-shot overlay on the current mood; afterwards he is back in that mood. Two
 * things are states instead and are not moves: the afterimages and aura levels while sub-agents
 * run (`agentShow`), and singing while the user dictates (`Singing`).
 */
import { toolCommand } from './guard';
import type { ViewState } from './protocol';
import { MOVE_SECONDS } from './moveNames';
import type { MoveName } from './moveNames';
import { failedCount, testRunner } from './testRuns';
import type { ChatMessage, ModelInfo, ProviderInfo, ToolPart } from './types';

export { MOVE_NAMES, MOVE_SECONDS } from './moveNames';
export type { MoveName } from './moveNames';

/** The three dances a double-click picks from. */
export const RANDOM_DANCES = ['danceRobot', 'danceTwist', 'danceFloss'] as const;
const DANCES = new Set<MoveName>(['victory', 'bigDance', ...RANDOM_DANCES]);
export const isDance = (m: MoveName): boolean => DANCES.has(m);

/** `opencodeHub.avatar.moves`: all of them; no dances, aura levels or afterimages; none. */
export type MovesSetting = 'all' | 'subtle' | 'off';
export const MOVES_SETTINGS: readonly MovesSetting[] = ['all', 'subtle', 'off'];
export function movesSetting(v: unknown): MovesSetting {
  return v === 'subtle' || v === 'off' ? v : 'all';
}
/** The value after this one, as the `/` menu row cycles. */
export const nextMovesSetting = (v: MovesSetting | undefined): MovesSetting => MOVES_SETTINGS[(MOVES_SETTINGS.indexOf(movesSetting(v)) + 1) % MOVES_SETTINGS.length];
export const MOVES_LABELS: Record<MovesSetting, string> = { all: 'All', subtle: 'Subtle', off: 'Off' };

/** Whether the setting lets this move play. */
export function moveAllowed(move: MoveName, setting: MovesSetting | undefined): boolean {
  const s = movesSetting(setting);
  return s === 'all' || (s === 'subtle' && !isDance(move));
}

/** Copies beside him (one per running sub-agent, at most 4) and the aura level (1 at 3+ agents, 2 at 6+). */
export function agentShow(running: number, setting: MovesSetting | undefined): { clones: number; aura: 0 | 1 | 2 } {
  if (movesSetting(setting) !== 'all') return { clones: 0, aura: 0 };
  const n = Math.max(0, Math.floor(running) || 0);
  return { clones: Math.min(4, n), aura: n >= 6 ? 2 : n >= 3 ? 1 : 0 };
}

/** A turn that ran longer than this and ended well gets the big dance. */
export const LONG_TURN_MS = 5 * 60_000;

/** When two signals arrive together, the first in this list wins. */
const PRIORITY: MoveName[] = ['pratfall', 'halt', 'launch', 'commit', 'victory', 'bigDance', 'powerUp', 'rewind', 'deepBreath', 'pocketKey', 'sweat', 'colourSweep'];

/** What `moveFor` reads of the view state. */
export type MoveState = Pick<ViewState, 'engine' | 'sessionId' | 'messages' | 'activity' | 'model' | 'effort' | 'providers' | 'plan' | 'workflow' | 'guard' | 'secrets' | 'companionCue'>;

const isLocal = (m: ChatMessage): boolean => m.id.startsWith('local_');

/** Index of the first message of the latest turn: everything after the user's last own message. */
function turnStart(messages: readonly ChatMessage[]): number {
  let i = messages.length;
  while (i > 0 && (messages[i - 1].role !== 'user' || isLocal(messages[i - 1]))) i--;
  return i;
}

function turnTools(messages: readonly ChatMessage[]): ToolPart[] {
  const out: ToolPart[] = [];
  for (let i = turnStart(messages); i < messages.length; i++) for (const p of messages[i].parts) if (p.type === 'tool') out.push(p);
  return out;
}

const GIT_COMMIT = /(^|[\s;&|(])git(\s+-[^\s]+(\s+[^-\s][^\s]*)?)*\s+commit(\s|$)/;
const GIT_PUSH = /(^|[\s;&|(])git(\s+-[^\s]+(\s+[^-\s][^\s]*)?)*\s+push(\s|$)/;
const PR_CREATE = /(^|[\s;&|(])gh\s+pr\s+create(\s|$)/;
/** An MCP tool that opens a pull request (GitHub's `create_pull_request`, and the like). */
const PR_TOOL = /(^|[_.:-])(create_pull_request|create_pr|pull_request_create|open_pull_request)$/i;
const BUILD = /(^|[\s;&|(])((npm|pnpm|yarn|bun)\s+(run\s+)?build(:\S+)?|tsc|make|cargo\s+build|go\s+build|dotnet\s+build|(\.\/)?(gradlew|gradle)\s+(\S+\s+)*(build|assemble)|mvnw?\s+(\S+\s+)*(package|compile|install)|vite\s+build|webpack|esbuild)(\s|$)/;
const NOTHING_COMMITTED = /nothing to commit|no changes added to commit|nothing added to commit/i;
const PUSH_FAILED = /\[rejected\]|error: failed to push|fatal:/i;

/** The move a tool call that has just finished calls for, if any. */
export function toolMove(p: ToolPart): MoveName | undefined {
  const ok = p.status === 'completed' && !p.error;
  const failed = p.status === 'error';
  if (!ok && !failed) return undefined;
  const cmd = toolCommand(p);
  if (!cmd) return ok && PR_TOOL.test(p.tool) ? 'launch' : undefined;
  const c = ` ${cmd.trim()} `;
  const output = p.output ?? '';
  if (testRunner(cmd)) {
    const n = failedCount(output);
    return failed || (n !== undefined && n > 0) ? 'pratfall' : 'victory';
  }
  if (failed && BUILD.test(c)) return 'pratfall';
  if (!ok) return undefined;
  if ((GIT_PUSH.test(c) || PR_CREATE.test(c)) && !PUSH_FAILED.test(output)) return 'launch';
  if (GIT_COMMIT.test(c) && !NOTHING_COMMITTED.test(output)) return 'commit';
  return undefined;
}

function modelInfo(providers: readonly ProviderInfo[], ref: MoveState['model']): ModelInfo | undefined {
  if (!ref) return undefined;
  return providers.find((p) => p.id === ref.providerId)?.models.find((m) => m.modelId === ref.modelId);
}

/** The effort a turn runs with is the model's highest. */
function topEffort(s: MoveState): boolean {
  const efforts = modelInfo(s.providers, s.model)?.efforts;
  if (!efforts?.length) return false;
  const chosen = s.effort ?? modelInfo(s.providers, s.model)?.defaultEffort;
  return !!chosen && chosen === efforts[efforts.length - 1].id;
}

/** The turn that has just ended had no error, and its last tool call did not fail. */
function endedWell(messages: readonly ChatMessage[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant' || last.error) return false;
  const tools = turnTools(messages);
  return tools.length === 0 || tools[tools.length - 1].status !== 'error';
}

const COMPACTED = /^Conversation compacted/;
function compactions(messages: readonly ChatMessage[]): Set<string> {
  const ids = new Set<string>();
  for (let i = Math.max(0, messages.length - 6); i < messages.length; i++) for (const p of messages[i].parts) if (p.type === 'notice' && COMPACTED.test(p.text)) ids.add(p.id);
  return ids;
}

const modelKey = (s: MoveState): string | undefined => (s.model ? `${s.engine}|${s.model.providerId}|${s.model.modelId}` : undefined);

/**
 * The move a change from `prev` to `next` calls for, or undefined. Each signal is a transition,
 * so a state that stays the same never fires twice. Opening another session is not news: only a
 * rewind or fork cue and a model switch count then.
 * @param now for the length of a turn that has just ended
 */
export function moveFor(prev: MoveState | undefined, next: MoveState, now = Date.now()): MoveName | undefined {
  if (!prev) return undefined;
  const found = new Set<MoveName>();
  const cue = next.companionCue;
  if (cue && cue.nonce !== prev.companionCue?.nonce) found.add(cue.kind === 'rewind' ? 'rewind' : 'deepBreath');
  const before = modelKey(prev);
  const after = modelKey(next);
  if (before && after && before !== after) found.add('colourSweep');

  if (prev.sessionId === next.sessionId && next.sessionId) {
    // Tool calls of the running turn that have just finished.
    if (prev.messages !== next.messages) {
      const was = new Map(turnTools(prev.messages).map((p) => [p.callId, p.status]));
      for (const p of turnTools(next.messages)) {
        if (was.get(p.callId) === p.status) continue;
        const m = toolMove(p);
        if (m) found.add(m);
      }
      const seen = compactions(prev.messages);
      for (const id of compactions(next.messages)) if (!seen.has(id)) found.add('deepBreath');
    }
    // A turn starts at the highest effort; a long turn ends well.
    const busyBefore = prev.activity !== 'idle';
    const busyNow = next.activity !== 'idle';
    if (!busyBefore && busyNow && topEffort(next)) found.add('powerUp');
    if (busyBefore && !busyNow && endedWell(next.messages)) {
      const start = next.messages[turnStart(next.messages) - 1]?.createdAt;
      if (start && now - start > LONG_TURN_MS) found.add('bigDance');
    }
    // An approved plan starts running.
    if (next.plan?.sessionId === next.sessionId && next.plan.status === 'approved' && prev.plan?.status !== 'approved') found.add('powerUp');
    // The command guard stopped something in this session.
    const stops = (s: MoveState) => s.guard.stops.filter((g) => g.sessionId === next.sessionId).length;
    if (stops(next) > stops(prev)) found.add('halt');
  }

  // Goal mode: started, or reached.
  const g0 = prev.workflow.goal;
  const g1 = next.workflow.goal;
  if (g1?.status === 'running' && (g0?.id !== g1.id || g0.status !== 'running')) found.add('powerUp');
  if (g1?.status === 'reached' && g0?.id === g1.id && g0.status === 'running') found.add('bigDance');
  // A failing test run in the terminal (the card that offers it to the agent).
  const tc = next.workflow.testCard;
  if (tc && tc.id !== prev.workflow.testCard?.id) found.add('pratfall');
  // A budget warning.
  const b0 = prev.workflow.budgetCard;
  const b1 = next.workflow.budgetCard;
  if (b1 && (b1.month !== b0?.month || b1.level !== b0?.level)) found.add('sweat');
  // A secret was saved (from the message box's check, or the secrets panel).
  if (next.secrets.saved.length > prev.secrets.saved.length) found.add('pocketKey');

  return PRIORITY.find((m) => found.has(m));
}

/** What keeps a move from playing now. */
export interface MoveContext {
  setting: MovesSetting | undefined;
  /** The latest turn, to keep to one dance per turn (session id and the user's last message id). */
  turn: string;
  /** prefers-reduced-motion: nothing plays, nothing is kept. */
  reduced: boolean;
  /** For now: the user types, the panel is hidden, he sleeps, or he is carried or falling. A move waits in the queue. */
  busy: boolean;
}

/** At least this long between the starts of two moves. */
export const MOVE_GAP_MS = 8000;
/** A move that waits longer than this is dropped: it is old news. */
export const QUEUE_KEEP_MS = 10_000;

/**
 * One move at a time, a queue of one (the newest wins), at least `MOVE_GAP_MS` between moves,
 * one dance per turn, and nothing while the user is busy. A move the user asked for (a
 * double-click) skips the gap and the dance rule, but not the rest.
 */
export class Manners {
  private lastStart = -Infinity;
  private playingUntil = -Infinity;
  private queued: { move: MoveName; to?: string; at: number } | undefined;
  private dancedIn: string | undefined;

  /** Offers a move; returns it when it should play now. Otherwise it is queued or dropped. */
  offer(move: MoveName, now: number, ctx: MoveContext, opts: { to?: string; user?: boolean } = {}): { move: MoveName; to?: string } | undefined {
    if (ctx.reduced || !moveAllowed(move, ctx.setting)) return undefined;
    if (opts.user) {
      if (ctx.busy || now < this.playingUntil) return undefined;
      return this.start(move, now, ctx, opts.to);
    }
    if (isDance(move) && this.dancedIn === ctx.turn) return undefined;
    if (ctx.busy || now < this.lastStart + MOVE_GAP_MS || now < this.playingUntil) {
      this.queued = { move, to: opts.to, at: now };
      return undefined;
    }
    return this.start(move, now, ctx, opts.to);
  }

  /** The queued move, when it may play now. */
  poll(now: number, ctx: MoveContext): { move: MoveName; to?: string } | undefined {
    const q = this.queued;
    if (!q) return undefined;
    if (now - q.at > QUEUE_KEEP_MS || ctx.reduced || !moveAllowed(q.move, ctx.setting) || (isDance(q.move) && this.dancedIn === ctx.turn)) {
      this.queued = undefined;
      return undefined;
    }
    if (ctx.busy || now < this.lastStart + MOVE_GAP_MS || now < this.playingUntil) return undefined;
    this.queued = undefined;
    return this.start(q.move, now, ctx, q.to);
  }

  /** When to poll again for the queued move; undefined when nothing waits. */
  nextPoll(now: number): number | undefined {
    if (!this.queued) return undefined;
    return Math.max(50, Math.min(this.queued.at + QUEUE_KEEP_MS + 1, Math.max(this.lastStart + MOVE_GAP_MS, this.playingUntil)) - now);
  }

  get pending(): MoveName | undefined {
    return this.queued?.move;
  }

  private start(move: MoveName, now: number, ctx: MoveContext, to: string | undefined): { move: MoveName; to?: string } {
    this.lastStart = now;
    this.playingUntil = now + MOVE_SECONDS[move] * 1000;
    if (isDance(move)) this.dancedIn = ctx.turn;
    return to === undefined ? { move } : { move, to };
  }
}

/** The voice level (0..1, from the OpenHub Voice add-on) above which the user is taken to be speaking. */
export const SPEECH_LEVEL = 0.35;
/** He keeps singing this long after the voice drops, so short pauses between words do not flicker. */
export const SING_HOLD_MS = 600;

/** Singing: only while dictation records and the user is speaking, with a short hold. */
export class Singing {
  private loudAt = -Infinity;
  update(recording: boolean, level: number, now: number): boolean {
    if (!recording) {
      this.loudAt = -Infinity;
      return false;
    }
    if (Number.isFinite(level) && level >= SPEECH_LEVEL) this.loudAt = now;
    return now - this.loudAt <= SING_HOLD_MS;
  }
}

/** The turn key for `MoveContext.turn`. */
export function turnKey(s: Pick<ViewState, 'sessionId' | 'messages'>): string {
  const i = turnStart(s.messages);
  return `${s.sessionId ?? ''}|${s.messages[i - 1]?.id ?? ''}`;
}
