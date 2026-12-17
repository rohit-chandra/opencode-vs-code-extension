/** When the computer is kept from sleeping, and what the chat shows about it. Pure; no `vscode`, no Node. */

export type AwakeMode = 'never' | 'agents' | 'always';

export const AWAKE_MODES: { id: AwakeMode; label: string; hint?: string }[] = [
  { id: 'never', label: 'Never' },
  { id: 'agents', label: 'While agents run', hint: 'Sub-agents, or a reply or ! command longer than 2 minutes' },
  { id: 'always', label: 'While any reply runs' },
];

export const AWAKE_HOURS = [1, 3, 8] as const;

/** A reply this long counts as long work in the "While agents run" mode. */
export const LONG_TURN_MS = 2 * 60_000;

export interface AwakeState {
  mode: AwakeMode;
  /** Give up after this many hours of holding in one stretch. */
  hours: number;
  /** Keep the screen on too. */
  screen: boolean;
  /** The computer is being kept awake right now. */
  holding: boolean;
  /** Why it is not held though work is running (on battery, time limit, not possible here). */
  note?: string;
}

export const DEFAULT_AWAKE: AwakeState = { mode: 'agents', hours: 3, screen: false, holding: false };

export function awakeMode(value: unknown): AwakeMode {
  return value === 'never' || value === 'always' ? value : 'agents';
}

export function awakeHours(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(24, n) : 3;
}

export interface AwakeWork {
  /** A reply is running in the open session; since when. */
  busySince: number | undefined;
  /** Sub-agents still running in the open session's latest turn. */
  agents: number;
  /** `!` commands still running. */
  commands: number;
  /** When the longest-running of them started. */
  commandSince?: number;
  now: number;
}

/** Whether the work going on now should keep the computer awake, by the chosen mode. */
export function awakeWanted(mode: AwakeMode, work: AwakeWork): boolean {
  if (mode === 'never') return false;
  const busy = work.busySince !== undefined;
  if (mode === 'always') return busy || work.commands > 0;
  const long = (since: number | undefined) => since !== undefined && work.now - since >= LONG_TURN_MS;
  return work.agents > 0 || (busy && long(work.busySince)) || (work.commands > 0 && long(work.commandSince));
}

/** "Awake · 3 agents" for the status bar and the chat header. */
export function awakeLabel(work: Pick<AwakeWork, 'agents' | 'commands'>): string {
  if (work.agents > 0) return `Awake · ${work.agents} ${work.agents === 1 ? 'agent' : 'agents'}`;
  if (work.commands > 0) return 'Awake · command running';
  return 'Awake';
}
