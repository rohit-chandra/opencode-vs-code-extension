import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ViewState } from '../../src/shared/protocol';
import { agentTurn } from '../../src/shared/subagents';
import type { AgentTurn } from '../../src/shared/subagents';
import { ENGINE_LABELS } from '../../src/shared/types';
import { isWaitingKind, statusText, turnStatus } from '../../src/shared/turnStatus';
import type { ToolWork, TurnStatus } from '../../src/shared/turnStatus';
import type { Mood, Reaction, WorkKind } from './avatar/face';
import { store } from './store';

export function useStore(): ViewState {
  const [, force] = useState(0);
  useEffect(() => store.subscribe(() => force((n) => n + 1)), []);
  return store.state;
}

/** The sub-agents of the reply on screen. Recomputed only when a message or the activity changes. */
export function useAgents(s: ViewState): AgentTurn {
  const busy = s.activity !== 'idle';
  return useMemo(() => agentTurn(s.messages, busy), [s.messages, busy]);
}

/** Re-render on an interval while `active` (used for moods that depend on elapsed time). */
export function useTick(active: boolean, ms: number): void {
  const [, force] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => force((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [active, ms]);
}

/** What a drag has to carry for a drop to attach something: files, or the paths VS Code sends. */
const DROP_TYPES = ['Files', 'text/uri-list', 'resourceurls', 'codefiles'];
/** A drag over the page reports itself at least every 350 ms; silence for longer means it is gone. */
const DRAG_SILENCE_MS = 800;

/**
 * Whether files are being dragged over the chat, for the "Drop to attach" hint.
 *
 * The end of a drag is not reliably reported: `dragleave` arrives on whichever child the pointer
 * was over, and a drag cancelled with Escape, dropped outside the view or interrupted by a native
 * dialog may report nothing at all. So the hint never depends on one event to go away: it ends
 * when the pointer leaves the chat, on a drop, when dragovers stop coming, and on the first click
 * or key press (neither can happen while a drag is still in progress).
 */
export function useFileDrag(resetKey?: unknown): { dragging: boolean; over: (e: DragEvent) => void; leave: (e: DragEvent) => void; end: () => void } {
  const [dragging, setDragging] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const end = () => {
    clearTimeout(timer.current);
    setDragging(false);
  };
  const over = (e: DragEvent) => {
    const types = e.dataTransfer?.types;
    if (!types || !DROP_TYPES.some((t) => types.includes(t))) return;
    e.preventDefault();
    clearTimeout(timer.current);
    timer.current = setTimeout(end, DRAG_SILENCE_MS);
    setDragging(true);
  };
  const leave = (e: DragEvent) => {
    const to = e.relatedTarget as Node | null;
    if (!to || !(e.currentTarget as Node).contains(to)) end();
  };
  // Always listening, not only while the hint is up: an effect that starts with the hint runs a
  // moment after it is drawn, and a click in that moment would be missed.
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && end();
    const events = ['drop', 'dragend', 'pointerdown', 'blur'] as const;
    for (const name of events) window.addEventListener(name, end, true);
    window.addEventListener('keydown', key, true);
    return () => {
      for (const name of events) window.removeEventListener(name, end, true);
      window.removeEventListener('keydown', key, true);
      clearTimeout(timer.current);
    };
  }, []);
  useEffect(end, [resetKey]);
  return { dragging, over, leave, end };
}

export interface MoodInfo {
  mood: Mood;
  caption: string;
  work: WorkKind;
  /** What the open turn is doing, with the moment that began (see `src/shared/turnStatus.ts`); unset when no turn is open or it waits for the user. */
  status?: TurnStatus;
  /**
   * The turn only waits for a background task or agents: Agent Smith stands calm and keeps
   * looking up at the waiting strip instead of following the pointer. Not the `waiting` mood,
   * which means "waiting for your approval or answer".
   */
  gazeHeld?: boolean;
}

/** Where Agent Smith looks while a turn waits for background work: up and to the left, at the waiting strip over the message box. */
export const WAITING_GAZE = { x: -0.8, y: -0.75 };

/** After this long without a streamed chunk the model no longer counts as thinking (or writing) right now. */
const THINKING_FRESH_MS = 3000;
const WRITING_FRESH_MS = 700;

/** Which prop fits a tool: hammer for running things, pencil for edits, magnifying glass for lookups. */
export function workKind(tool: string): WorkKind {
  const t = tool.toLowerCase();
  if (/(edit|write|patch|apply|replace|create|notebook|todo)/.test(t)) return 'edit';
  if (/(read|grep|glob|search|find|list|ls|fetch|web|view|open|lookup|query|get)/.test(t)) return 'search';
  return 'build';
}

/** Idle for this long (nothing typed, sent or answered), and Agent Smith dozes off: the avatar then stops drawing. */
const SLEEP_AFTER_MS = 2 * 60_000;

interface Tracker {
  activity: ViewState['activity'];
  sessionId: string | undefined;
  /** tool call id -> last seen status, for the turn in progress */
  tools: Map<string, string>;
  toolOk: number;
  toolFailed: number;
  until: number;
  result: 'happy' | 'excited' | 'sad' | undefined;
  noticeNonce: number;
  lastActive: number;
  work: WorkKind;
  /** The state of the open turn as last shown, so a state that goes on keeps its timer. */
  status: TurnStatus | undefined;
}
const tr: Tracker = { status: undefined, activity: 'idle', sessionId: undefined, tools: new Map(), toolOk: 0, toolFailed: 0, until: 0, result: undefined, noticeNonce: 0, lastActive: Date.now(), work: 'build' };
const reactions: Reaction[] = [];

/** One-off reactions (a tool finished or failed) collected since the last call. */
export function takeReactions(): Reaction[] {
  return reactions.splice(0);
}

/**
 * What Agent Smith should be doing right now, and the status line shown next to it.
 * Called on every render; it keeps a little state to notice transitions (a tool that just
 * finished, a turn that just ended) and turn them into feelings.
 */
export function deriveMood(s: ViewState, now = Date.now()): MoodInfo {
  const busy = s.activity !== 'idle';
  const last = s.messages[s.messages.length - 1];
  // The turn in progress: every assistant message after the last thing the user said. Engines
  // such as opencode split one turn into several messages (tool call, then the answer).
  let turnStart = s.messages.length;
  while (turnStart > 0 && s.messages[turnStart - 1].role === 'assistant') turnStart--;
  const turn = s.messages.slice(turnStart);

  const sessionChanged = s.sessionId !== tr.sessionId;
  if (sessionChanged || (tr.activity === 'idle' && busy)) {
    // A new turn (or another session): whatever is on screen already is history, not news.
    // A session that gets its id on the first send keeps the turn it has just started.
    const sameTurn = sessionChanged && tr.sessionId === undefined && tr.activity !== 'idle';
    tr.sessionId = s.sessionId;
    if (!sameTurn) {
      tr.tools.clear();
      for (const m of s.messages) for (const p of m.parts) if (p.type === 'tool') tr.tools.set(p.callId, p.status);
      tr.toolOk = tr.toolFailed = 0;
      tr.result = undefined;
      tr.status = undefined;
      if (sessionChanged) tr.activity = s.activity;
    }
  }
  if (busy) tr.lastActive = now;

  // Tool calls of the running turn: celebrate each success, wince at each failure.
  const ending = tr.activity !== 'idle' && !busy;
  if (busy || ending) {
    for (const m of turn) {
      for (const p of m.parts) {
        if (p.type !== 'tool') continue;
        if (tr.tools.get(p.callId) === p.status) continue;
        tr.tools.set(p.callId, p.status);
        if (p.status === 'completed') {
          tr.toolOk++;
          reactions.push('success');
        } else if (p.status === 'error') {
          tr.toolFailed++;
          reactions.push('fail');
        }
      }
    }
  }

  // A turn just ended: decide how Agent Smith feels about it.
  if (ending) {
    const lastTool = turn.flatMap((m) => m.parts).reverse().find((p) => p.type === 'tool');
    const endedBadly = !!last?.error || (lastTool?.type === 'tool' && lastTool.status === 'error');
    if (endedBadly) {
      tr.result = 'sad';
      tr.until = now + 6000;
    } else if (tr.toolOk > 0) {
      tr.result = 'excited'; // something was actually built or run, and it worked
      tr.until = now + 3200;
    } else {
      tr.result = 'happy';
      tr.until = now + 1800;
    }
    tr.toolOk = tr.toolFailed = 0;
  }
  tr.activity = s.activity;

  if (s.notice && s.notice.nonce !== tr.noticeNonce) {
    tr.noticeNonce = s.notice.nonce;
    if (s.notice.level === 'error') {
      tr.result = 'sad';
      tr.until = now + 6000;
    }
  }

  const engine = s.engines.find((e) => e.engine === s.engine);
  if (!busy) tr.status = undefined;
  if (s.permissions.length || s.questions.length) return { mood: 'waiting', caption: s.permissions.length ? 'Waiting for your approval' : s.questions.some((q) => q.plan) ? 'Plan waiting for you' : s.questions.some((q) => q.form) ? 'The agent is waiting for the form above' : 'Waiting for your answer', work: tr.work };
  if (busy) {
    const part = last?.role === 'assistant' ? last.parts[last.parts.length - 1] : undefined;
    const waitsOnly = s.agentsWaitingSince !== undefined || s.background.replyEndedAt !== undefined;
    // A call that started an agent stays open while the agent works. Once the turn only waits for
    // such agents (or the agent runs in the background), that call is not something in the foreground.
    const running = part?.type === 'tool' && (part.status === 'running' || part.status === 'pending') && !(part.sub && (waitsOnly || part.sub.background)) ? part : undefined;
    if (running) tr.work = workKind(running.tool);
    const command = running && tr.work === 'build' ? commandOf(running.input) : undefined;
    const fresh = now - store.lastDelta;
    const status = turnStatus(
      {
        activity: s.activity,
        activityDetail: s.activityDetail,
        engineName: ENGINE_LABELS[s.engine],
        thinking: part?.type === 'reasoning' && fresh < THINKING_FRESH_MS,
        writing: part?.type === 'text' && fresh < WRITING_FRESH_MS,
        tool: running ? { callId: running.callId, name: running.tool, work: toolWork(tr.work), command, startedAt: running.startedAt } : undefined,
        background: s.background,
        agents: { running: turn.reduce((n, m) => n + m.parts.filter((p) => p.type === 'tool' && p.sub?.status === 'running').length, 0), total: turn.reduce((n, m) => n + m.parts.filter((p) => p.type === 'tool' && !!p.sub).length, 0), waitingSince: s.agentsWaitingSince },
        lastEventAt: store.lastEvent,
      },
      now,
      tr.status,
    )!;
    tr.status = status;
    const caption = statusText({ ...status, timed: false }, now);
    // Waiting for background work: calm, as at rest, with the gaze held on the strip. "Working" with nothing in hand reads better as thinking than at the laptop.
    if (isWaitingKind(status.kind)) return { mood: 'idle', caption, work: tr.work, status, gazeHeld: true };
    const mood: Mood = status.kind === 'tool' ? 'working' : status.kind === 'writing' ? 'speaking' : 'thinking';
    return { mood, caption, work: tr.work, status };
  }
  // Dictating: Agent Smith listens for as long as the recording runs.
  if (s.dictation?.recording) {
    tr.lastActive = now;
    return { mood: 'listening', caption: 'Listening', work: tr.work };
  }
  if (tr.result && now < tr.until) {
    const caption = tr.result === 'sad' ? 'That did not work' : tr.result === 'excited' ? 'It worked!' : 'Done';
    return { mood: tr.result, caption, work: tr.work };
  }
  if (engine?.state === 'unavailable') return { mood: 'sad', caption: 'Engine not available', work: tr.work };
  if (s.loading || engine?.state === 'starting') return { mood: 'thinking', caption: 'Starting…', work: tr.work };
  if (now - store.typingAt < 1600) {
    tr.lastActive = now;
    return { mood: 'listening', caption: s.messages.length ? 'Listening' : 'What are we building?', work: tr.work };
  }
  if (now - Math.max(tr.lastActive, store.lastInteraction) > SLEEP_AFTER_MS) return { mood: 'sleepy', caption: 'Resting', work: tr.work };
  return { mood: 'idle', caption: s.messages.length ? 'Ready' : 'What are we building?', work: tr.work };
}

const toolWork = (kind: WorkKind): ToolWork => (kind === 'edit' ? 'edit' : kind === 'search' ? 'search' : 'run');

/** The command line of a tool call that runs one (`command` in its input), to name it in the status line. */
function commandOf(input: unknown): string | undefined {
  const command = input && typeof input === 'object' ? (input as { command?: unknown }).command : undefined;
  if (Array.isArray(command) && command.every((c) => typeof c === 'string')) return command.join(' ').trim() || undefined;
  return typeof command === 'string' && command.trim() ? command.trim() : undefined;
}

/** Time until the current timed mood ends, so the view can re-render exactly then. */
export function moodDeadline(now = Date.now()): number | undefined {
  const candidates = [tr.until, store.typingAt + 1600, Math.max(tr.lastActive, store.lastInteraction) + SLEEP_AFTER_MS].filter((t) => t > now);
  return candidates.length ? Math.min(...candidates) - now : undefined;
}

/** Moods that need no words: the model chip already says who is ready, and a finished reply speaks for itself. */
const QUIET_MOODS = new Set<Mood>(['idle', 'listening', 'sleepy', 'happy', 'excited']);

/**
 * The one line above the message box: what the agent is doing right now, that it waits for an
 * answer, or that something went wrong. Undefined when there is nothing to say. An empty chat
 * says engine trouble in its own notice, so the line stays out of it.
 */
export function statusLine(info: MoodInfo, s: ViewState): string | undefined {
  // An open turn always says what it is doing, also while Agent Smith stands calm and waits with it.
  if (info.status) return info.caption;
  if (QUIET_MOODS.has(info.mood)) return undefined;
  const busy = s.activity !== 'idle';
  if (!busy && s.messages.length === 0 && !s.permissions.length && !s.questions.length) return undefined;
  return info.caption;
}

/** Room a message-box popup keeps from the top of the view. */
const POP_TOP_MARGIN = 8;
/** Below this the popup stops shrinking: its own list scrolls instead of vanishing. */
const POP_MIN_HEIGHT = 140;

/**
 * Keeps a popup that opens above the message box inside the view. The popup sits on top of its
 * anchor, so a tall message box (a long draft) leaves less room above than its CSS `max-height`
 * assumes and the top used to go off screen. This measures the room left and sets `--pop-room`,
 * which the CSS caps the height with; it is measured again when the view or the anchor resizes.
 */
export function useFitAbove(root: { current: HTMLElement | null }): void {
  useLayoutEffect(() => {
    const el = root.current;
    const anchor = el?.offsetParent as HTMLElement | null;
    if (!el || !anchor) return;
    const fit = () => {
      // The popup is pinned by its bottom edge, so that edge does not move as its height changes.
      const room = Math.floor(el.getBoundingClientRect().bottom - POP_TOP_MARGIN);
      el.style.setProperty('--pop-room', `${Math.max(POP_MIN_HEIGHT, room)}px`);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(anchor);
    window.addEventListener('resize', fit);
    return () => (ro.disconnect(), window.removeEventListener('resize', fit));
  }, []);
}

/**
 * Keeps every small menu (`.menu`, `.popup`) inside the view: in a short panel one that opens above
 * the message box used to start past the top, where its first rows could not be reached. When a menu
 * appears, or the view or the menu changes size, its height is capped at the room it has on the side
 * it opens to, and its list scrolls. The "/" menu and the model picker do this themselves (useFitAbove).
 */
export function useFitMenus(): void {
  useLayoutEffect(() => {
    const MARGIN = 8;
    const fit = (el: HTMLElement) => {
      if (!el.isConnected || el.classList.contains('oh-pop')) return;
      el.style.maxHeight = '';
      const r = el.getBoundingClientRect();
      if (r.height === 0) return;
      const anchor = (el.offsetParent as HTMLElement | null)?.getBoundingClientRect();
      const above = anchor ? r.top + r.height / 2 < anchor.top + anchor.height / 2 : r.bottom > innerHeight / 2;
      const room = Math.floor(above ? r.bottom - MARGIN : innerHeight - MARGIN - r.top);
      if (r.height <= room) return;
      el.style.maxHeight = `${Math.max(POP_MIN_HEIGHT, room)}px`;
      el.style.overflowY = 'auto';
    };
    const sizes = new ResizeObserver((entries) => entries.forEach((e) => fit(e.target as HTMLElement)));
    const watched = new Set<HTMLElement>();
    const scan = () => {
      for (const el of document.querySelectorAll<HTMLElement>('.menu, .popup')) {
        if (watched.has(el)) continue;
        watched.add(el);
        sizes.observe(el);
        fit(el);
      }
      for (const el of watched) {
        if (el.isConnected) continue;
        watched.delete(el);
        sizes.unobserve(el);
      }
    };
    const added = new MutationObserver(scan);
    added.observe(document.body, { childList: true, subtree: true });
    const all = () => watched.forEach(fit);
    window.addEventListener('resize', all);
    scan();
    return () => (added.disconnect(), sizes.disconnect(), window.removeEventListener('resize', all));
  }, []);
}
