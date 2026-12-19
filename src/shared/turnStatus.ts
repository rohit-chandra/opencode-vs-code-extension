import { formatDuration } from './subagents';
import type { SessionActivity } from './types';

/**
 * What an open turn is doing right now, said in one line.
 *
 * "Thinking…" used to stand for every moment of a turn, including the long ones in which the
 * model had finished its reply and the turn was only kept open for a command or an agent in the
 * background. This file tells those moments apart. `turnStatus` is the one decision the status
 * line, the waiting strip, the message box and Agent Smith read; the attention tracker asks
 * `isWaiting` the same question for sessions that are not on screen.
 *
 * Pure: no VS Code, no Node, no clock of its own.
 */

/** `command`: a shell command. `monitor`: a watch the agent set up. `agent`: a sub-agent. */
export type BackgroundKind = 'command' | 'monitor' | 'agent' | 'other';

/** Something a session left running in the background, as its engine reports it. */
export interface BackgroundTask {
  /** The engine's id of the task. */
  id: string;
  kind: BackgroundKind;
  /** What it is, in the engine's or the model's words ("Watch the CI run"). */
  label: string;
  /** The command line, for a command the engine names. */
  command?: string;
  /** The tool call that started it, when the engine says. */
  callId?: string;
  startedAt: number;
  /** The end of what it has printed so far, when the engine gives output. */
  output?: string;
  /** `output` is only the end of a longer output. */
  outputMore?: boolean;
  /** When `output` was last seen to grow. */
  outputAt?: number;
  /** A file that holds the whole output, when the engine writes one. */
  outputPath?: string;
  /** The engine can stop this one task and leave the rest of the turn alone. */
  canStop?: boolean;
}

export interface BackgroundState {
  tasks: BackgroundTask[];
  /**
   * When the model's reply ended with these tasks still running: from then on the turn only
   * waits. Unset while the model is still answering, and for a reply that has not ended.
   */
  replyEndedAt?: number;
}

export const NO_BACKGROUND: BackgroundState = { tasks: [] };

/** After this long without any event of the session, an open turn says so. */
export const SILENT_AFTER_MS = 30_000;

/** How a running tool call is worded: "Running", "Editing with", "Looking with". */
export type ToolWork = 'run' | 'edit' | 'search';

export interface TurnFacts {
  activity: SessionActivity;
  /** What the engine says about a retry ("Rate limited, retrying in 12s"). */
  activityDetail?: string;
  /** The engine's name, for "No word from Claude Code". */
  engineName: string;
  /** The model's thinking is streaming, or the engine reports that it reasons. */
  thinking: boolean;
  /** The reply's text is streaming. */
  writing: boolean;
  /** A tool call of the reply that is still running in the foreground. */
  tool?: { callId: string; name: string; work: ToolWork; command?: string; startedAt?: number };
  background: BackgroundState;
  /** Agents of the turn, and since when the turn has been kept open for them alone (see `waitingForAgents` in the controller). */
  agents: { running: number; total: number; waitingSince?: number };
  /** When anything was last heard of the session. */
  lastEventAt: number;
}

export type TurnStatusKind = 'thinking' | 'working' | 'writing' | 'tool' | 'background' | 'agents' | 'retry' | 'silent';

export interface TurnStatus {
  kind: TurnStatusKind;
  /** One stretch of a state: the timer starts again when it changes (another tool call, say). */
  key: string;
  /** When this state began. The timer counts from here, not from the start of the turn. */
  since: number;
  /** The words, without the time. */
  text: string;
  /** A command to show beside the words, in code type. */
  code?: string;
  /** `spinner` turns; the others stand still. */
  icon: 'spinner' | 'hourglass' | 'agents' | 'clock';
  /** Whether the line shows the time since `since` (not when the words say a time already). */
  timed: boolean;
}

/** Whether a turn in this state is only waiting for background work: nothing for the model or the user to do. */
export const isWaitingKind = (kind: TurnStatusKind | undefined): boolean => kind === 'background' || kind === 'agents';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A command in a few words: `gh run watch 123 --exit-status` is "gh run watch". Leading
 * variable assignments are left out, and it stops at the first flag or after three words.
 */
export function shortCommand(command: string, max = 40): string {
  const words = command.trim().split('\n')[0].trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length - 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
  const out: string[] = [];
  for (; i < words.length && out.length < 3; i++) {
    if (out.length && /^(-|[|&;<>])/.test(words[i])) break;
    // An id or a number says nothing about what runs.
    if (out.length && /^\d+$/.test(words[i])) break;
    out.push(words[i]);
  }
  const text = out.join(' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** What to call a background task in a line of text: its command in short, else its label. */
export function taskName(task: BackgroundTask): string {
  if (task.command) return shortCommand(task.command);
  const label = task.label.replace(/\s+/g, ' ').trim();
  return label.length > 40 ? `${label.slice(0, 39)}…` : label;
}

/** The background tasks that are not agents: agents are counted from the conversation itself. */
const commandsOf = (background: BackgroundState): BackgroundTask[] => background.tasks.filter((t) => t.kind !== 'agent');

/** How many things a waiting turn waits for: background commands, and agents still running. */
export function waitingCount(background: BackgroundState, agentsRunning: number): number {
  return commandsOf(background).length + Math.max(agentsRunning, background.tasks.length - commandsOf(background).length);
}

/**
 * Whether a session whose turn is open only waits for background work, from what its engine
 * and the chat know of it. `agentsWaiting`: the engine called the session idle while agents
 * of the turn still ran.
 */
export function isWaiting(background: BackgroundState, agentsWaiting: boolean): boolean {
  return agentsWaiting || (background.tasks.length > 0 && background.replyEndedAt !== undefined);
}

/** "Waiting for 1 background task · gh run watch", for History, the banner-free surfaces and tooltips. */
export function waitingText(background: BackgroundState, agents: { running: number; total: number }): string {
  const commands = commandsOf(background);
  if (!commands.length) {
    const running = Math.max(agents.running, background.tasks.length);
    const total = Math.max(agents.total, running);
    return running > 0 && total > 0 ? `Waiting for agents · ${total - running} of ${total} done` : 'Waiting for agents';
  }
  const n = waitingCount(background, agents.running);
  const name = taskName(commands[0]);
  return `Waiting for ${plural(n, 'background task')}${name ? ` · ${name}` : ''}`;
}

/**
 * The state of an open turn. `prev` is what this returned last time for the same turn: a state
 * that goes on keeps the moment it began, so its timer counts from the change of state.
 * Undefined when no turn is open.
 */
export function turnStatus(facts: TurnFacts, now: number, prev?: TurnStatus): TurnStatus | undefined {
  if (facts.activity === 'idle') return undefined;
  const state = decide(facts, now);
  const since = prev && prev.key === state.key ? prev.since : (state.since ?? now);
  return { ...state, since };
}

function decide(f: TurnFacts, now: number): Omit<TurnStatus, 'since'> & { since?: number } {
  // The engine's own words for a retry, as they are: no countdown it did not report.
  if (f.activity === 'retry') return { kind: 'retry', key: 'retry', text: f.activityDetail?.trim() || 'Retrying…', icon: 'spinner', timed: false };

  const commands = commandsOf(f.background);
  const replyEnded = f.background.replyEndedAt !== undefined;
  // The model is producing something: that is what is happening, whatever runs behind it.
  const producing = f.thinking || f.writing || !!f.tool;

  if (!producing && replyEnded && commands.length > 0) {
    const n = waitingCount(f.background, f.agents.running);
    const more = commands.length - 1;
    return { kind: 'background', key: 'background', since: f.background.replyEndedAt, text: `Waiting for ${plural(n, 'background task')}`, code: `${taskName(commands[0])}${more > 0 ? ` +${more}` : ''}`, icon: 'hourglass', timed: true };
  }
  const agentsOnly = f.agents.waitingSince !== undefined || (replyEnded && f.background.tasks.length > 0);
  if (!producing && agentsOnly) {
    return { kind: 'agents', key: 'agents', since: f.agents.waitingSince ?? f.background.replyEndedAt, text: waitingText(NO_BACKGROUND, { running: Math.max(f.agents.running, f.background.tasks.length), total: f.agents.total }), icon: 'agents', timed: true };
  }

  if (f.tool) {
    const t = f.tool;
    const key = `tool:${t.callId}`;
    if (t.work === 'run' && t.command) return { kind: 'tool', key, since: t.startedAt, text: 'Running', code: oneLine(t.command, 60), icon: 'spinner', timed: true };
    const verb = t.work === 'edit' ? 'Editing with' : t.work === 'search' ? 'Looking with' : 'Running';
    return { kind: 'tool', key, since: t.startedAt, text: `${verb} ${t.name}`, icon: 'spinner', timed: true };
  }
  if (f.thinking) return { kind: 'thinking', key: 'thinking', text: 'Thinking', icon: 'spinner', timed: true };
  if (f.writing) return { kind: 'writing', key: 'writing', text: 'Writing…', icon: 'spinner', timed: false };

  const quiet = now - f.lastEventAt;
  if (f.lastEventAt > 0 && quiet >= SILENT_AFTER_MS) {
    // Keyed by the moment it went quiet, and worded with the time itself.
    return { kind: 'silent', key: 'silent', since: f.lastEventAt, text: `No word from ${f.engineName} for ${formatDuration(quiet)}`, icon: 'clock', timed: false };
  }
  return { kind: 'working', key: 'working', text: 'Working', icon: 'spinner', timed: true };
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** How long the state has lasted, as the line shows it; empty in its first second and where the words say a time. */
export function statusElapsed(status: TurnStatus, now: number): string {
  if (!status.timed) return '';
  const ms = now - status.since;
  return ms >= 1000 ? formatDuration(ms) : '';
}

/** The whole line as text: "Waiting for 1 background task · gh run watch · 4m 12s". */
export function statusText(status: TurnStatus, now: number): string {
  return [status.text, status.code, statusElapsed(status, now)].filter(Boolean).join(' · ');
}

/** The last line of a task's output that says anything, and how long ago it came. */
export function lastOutputLine(task: BackgroundTask): string | undefined {
  const lines = (task.output ?? '').split('\n').map((l) => l.trimEnd());
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return lines[i].length > 160 ? `${lines[i].slice(0, 159)}…` : lines[i];
  return undefined;
}

/** The last `max` lines of a task's output. */
export function recentOutput(task: BackgroundTask, max = 8): string[] {
  const lines = (task.output ?? '').replace(/\n+$/, '').split('\n');
  return task.output?.trim() ? lines.slice(-max) : [];
}
