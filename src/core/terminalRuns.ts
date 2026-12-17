import type { TerminalRun } from '../shared/context';

/** Output kept per command; a longer output keeps its end (where errors and summaries are). */
export const TERMINAL_KEEP_CHARS = 512 * 1024;
/** Commands kept per terminal. */
export const TERMINAL_KEEP_RUNS = 5;

/**
 * The last few commands of each terminal and what they printed, as VS Code's shell integration
 * reports them (the extension feeds it `start`, `data` and `end`). Only kept in memory, in this
 * window, and only read when the user adds a terminal's output to a message. No `vscode`.
 */
export class TerminalRuns<K = unknown> {
  private runs = new Map<K, TerminalRun[]>();
  private live = new Map<object, { key: K; run: TerminalRun }>();

  /** A command started in a terminal. `execution` is the handle that later `data` and `end` calls name. */
  start(key: K, execution: object, info: { terminal: string; command: string; cwd?: string }, now = Date.now()): void {
    const run: TerminalRun = { terminal: info.terminal, command: info.command, cwd: info.cwd, output: '', startedAt: now, endedAt: now };
    this.live.set(execution, { key, run });
  }

  data(execution: object, chunk: string): void {
    const l = this.live.get(execution);
    if (!l) return;
    l.run.output += chunk;
    if (l.run.output.length > TERMINAL_KEEP_CHARS * 1.25) {
      l.run.output = l.run.output.slice(-TERMINAL_KEEP_CHARS);
      l.run.truncated = true;
    }
  }

  end(execution: object, result: { exitCode?: number; command?: string }, now = Date.now()): void {
    const l = this.live.get(execution);
    if (!l) return;
    this.live.delete(execution);
    const run = { ...l.run, exitCode: result.exitCode, endedAt: now, command: result.command?.trim() || l.run.command };
    if (run.output.length > TERMINAL_KEEP_CHARS) {
      run.output = run.output.slice(-TERMINAL_KEEP_CHARS);
      run.truncated = true;
    }
    const list = [...(this.runs.get(l.key) ?? []), run].slice(-TERMINAL_KEEP_RUNS);
    this.runs.set(l.key, list);
  }

  /** The terminal was closed: its commands are forgotten. */
  closed(key: K): void {
    this.runs.delete(key);
    for (const [e, l] of this.live) if (l.key === key) this.live.delete(e);
  }

  /** The terminal's commands that have finished, oldest first. */
  of(key: K): TerminalRun[] {
    return this.runs.get(key) ?? [];
  }

  /** The command of that terminal that is still running, if any. */
  running(key: K): TerminalRun | undefined {
    for (const l of this.live.values()) if (l.key === key) return l.run;
    return undefined;
  }
}
