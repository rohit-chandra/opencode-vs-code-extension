/**
 * Goal mode: work toward a goal in rounds. After each reply OpenHub runs a check command; when it
 * fails, the output goes back as the next round, until it passes or a limit is hit. The types,
 * the round message and the decisions are here; `src/ui/workflow.ts` runs it. Pure.
 */
import type { EngineId } from './types';

export const GOAL_DEFAULT_ROUNDS = 5;
export const GOAL_DEFAULT_COST = 2;
/** Output lines of a failed check that go into the next round's message (its end, where the failures are summed up). */
export const GOAL_OUTPUT_LINES = 80;

export interface GoalRound {
  n: number;
  /** working: the agent is on it; checking: the command runs; then its result. */
  status: 'working' | 'checking' | 'failed' | 'passed' | 'stopped' | 'error';
  /** Failing tests the check reported, when it said. */
  failing?: number;
  exitCode?: number;
  /** The round started with the user's own message (steering), not OpenHub's. */
  byUser?: boolean;
}

export interface GoalRun {
  id: string;
  engine: EngineId;
  /** Set once the first message has created the session. */
  sessionId?: string;
  /** The goal as the user wrote it. */
  text: string;
  check: string;
  maxRounds: number;
  /** USD; 0 means no cost limit. */
  maxCost: number;
  startedAt: number;
  endedAt?: number;
  /** USD spent in the session since the goal started, as the ledger has it. */
  cost: number;
  /** Whether the engine reports cost: tokens were counted with no cost, so only the round limit applies. */
  costKnown: boolean;
  rounds: GoalRound[];
  status: 'running' | 'reached' | 'stopped' | 'limit' | 'failed';
  /** Why it ended, in a sentence. */
  reason?: string;
}

/** Engines that can work toward a goal: they edit files and run commands themselves. */
export function goalSupported(engine: EngineId): boolean {
  return engine === 'opencode' || engine === 'claude-code' || engine === 'codex';
}

/** Why `/goal` is greyed out for an engine. */
export function goalUnsupportedReason(engine: EngineId): string | undefined {
  if (engine === 'vscode-lm') return "Not with Copilot / VS Code models: they can't edit files or run commands. Use opencode, Claude Code or Codex.";
  if (engine === 'direct') return "Not with Direct BYOK: it can't edit files or run commands. Use opencode, Claude Code or Codex.";
  return undefined;
}

/** The check command a project suggests: `npm test` when package.json has a real test script. */
export function defaultCheck(packageJson: string | undefined): string {
  if (!packageJson) return '';
  try {
    const pkg = JSON.parse(packageJson) as { scripts?: Record<string, unknown> };
    const test = pkg.scripts?.test;
    if (typeof test !== 'string' || !test.trim() || /no test specified/i.test(test)) return '';
    return 'npm test';
  } catch {
    return '';
  }
}

/** The next round's message: the check still fails, with the end of its output. */
export function roundMessage(n: number, check: string, outputLines: string[], exitCode: number | undefined): string {
  const tail = outputLines.slice(-GOAL_OUTPUT_LINES);
  const cut = outputLines.length > tail.length ? `(last ${tail.length} of ${outputLines.length} lines)\n` : '';
  const how = exitCode === undefined ? '' : ` (exit code ${exitCode})`;
  const body = tail.length ? `${cut}\`\`\`\n${tail.join('\n')}\n\`\`\`` : '(it printed nothing)';
  return `Round ${n}: \`${check}\` still fails${how}. Output:\n\n${body}\n\nFix it, then stop.`;
}

/** What happens after a check, from the goal as it stands. */
export type GoalStep = { kind: 'reached' } | { kind: 'limit'; reason: string } | { kind: 'next' };

export function afterCheck(goal: Pick<GoalRun, 'rounds' | 'maxRounds' | 'maxCost' | 'cost' | 'costKnown' | 'check'>, passed: boolean): GoalStep {
  if (passed) return { kind: 'reached' };
  const rounds = goal.rounds.length;
  if (rounds >= goal.maxRounds) return { kind: 'limit', reason: `Stopped after ${rounds} ${rounds === 1 ? 'round' : 'rounds'}: \`${goal.check}\` still fails.` };
  if (goal.maxCost > 0 && goal.costKnown && goal.cost >= goal.maxCost) return { kind: 'limit', reason: `Stopped at $${goal.cost.toFixed(2)}: the $${trimMoney(goal.maxCost)} limit was reached and \`${goal.check}\` still fails.` };
  return { kind: 'next' };
}

const trimMoney = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

/** "4m 12s", "38s", "1h 3m". */
export function goalDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** The round's line on the card, right side: "7 failing", "fixing…", "passed". */
export function roundNote(r: GoalRound, check: string): string {
  if (r.status === 'working') return r.byUser ? 'your message…' : 'fixing…';
  if (r.status === 'checking') return `running ${check}…`;
  if (r.status === 'passed') return 'passed';
  if (r.status === 'stopped') return 'stopped';
  if (r.status === 'error') return 'reply failed';
  if (r.failing !== undefined) return `${r.failing} failing`;
  return r.exitCode !== undefined ? `failed (exit ${r.exitCode})` : 'failed';
}

/** The composer chip: "Goal: until npm test passes · max 5 rounds · $2". */
export function goalChip(goal: Pick<GoalRun, 'check' | 'maxRounds' | 'maxCost'>): string {
  return [`Goal: until ${goal.check} passes`, `max ${goal.maxRounds} ${goal.maxRounds === 1 ? 'round' : 'rounds'}`, goal.maxCost > 0 ? `$${trimMoney(goal.maxCost)}` : undefined].filter(Boolean).join(' · ');
}

/** The card's title once it is over. */
export function goalOutcome(goal: GoalRun): string {
  const n = goal.rounds.length;
  const rounds = `${n} ${n === 1 ? 'round' : 'rounds'}`;
  if (goal.status === 'reached') return `Goal reached in ${rounds}`;
  if (goal.status === 'limit') return `Goal not reached in ${rounds}`;
  if (goal.status === 'failed') return 'Goal ended: something went wrong';
  if (goal.status === 'stopped') return `Goal stopped after ${rounds}`;
  return `Goal · round ${n} of ${goal.maxRounds}`;
}
