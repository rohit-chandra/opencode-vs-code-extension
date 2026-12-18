// Starts and keeps the engine child process. Forked with the editor's own runtime
// (process.execPath is Electron inside VS Code; ELECTRON_RUN_AS_NODE=1 makes it plain Node), so
// nothing has to be installed. Ended after a few idle minutes to give back the ~1 GB a loaded
// Nemotron model holds.

import { fork, type ChildProcess } from 'node:child_process';
import type { FromChild, ToChild } from './engine/protocol';

export interface EngineLike {
  ensure(): Promise<void>;
  send(m: ToChild): void;
  onMessage(fn: (m: FromChild) => void): void;
  onExit(fn: (detail: string) => void): void;
  /** Called when a recording ends: the process may go after the idle time. */
  idle(): void;
  busy(): void;
  dispose(): void;
}

export class EngineProcess implements EngineLike {
  private child: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private listeners: ((m: FromChild) => void)[] = [];
  private exitListeners: ((d: string) => void)[] = [];
  private idleTimer: NodeJS.Timeout | undefined;
  private stderr = '';

  constructor(
    private readonly script: string,
    private readonly idleMs = 3 * 60_000,
    private readonly extraEnv: Record<string, string> = {},
  ) {}

  ensure(): Promise<void> {
    if (this.ready) return this.ready;
    this.stderr = '';
    const child = fork(this.script, [], {
      env: { ...process.env, ...this.extraEnv, ELECTRON_RUN_AS_NODE: '1' },
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      execArgv: [],
    });
    this.child = child;
    child.stderr?.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-4000)));
    this.ready = new Promise<void>((resolve, reject) => {
      const onFirst = (m: FromChild) => {
        if (m.t === 'ready') resolve();
      };
      child.on('message', onFirst);
      child.once('exit', (code, signal) => reject(new Error(`The speech engine did not start (${signal ?? `exit code ${code}`}). ${this.lastError()}`.trim())));
    });
    child.on('message', (m: FromChild) => {
      for (const l of this.listeners) l(m);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.ready = undefined;
      const detail = `${signal ?? `exit code ${code}`}${this.lastError() ? `: ${this.lastError()}` : ''}`;
      for (const l of this.exitListeners) l(detail);
    });
    this.ready.catch(() => undefined);
    return this.ready;
  }

  private lastError(): string {
    const lines = this.stderr.trim().split('\n').filter(Boolean);
    return lines.slice(-2).join(' ').slice(0, 300);
  }

  send(m: ToChild): void {
    if (this.child?.connected) this.child.send(m);
  }
  onMessage(fn: (m: FromChild) => void): void {
    this.listeners.push(fn);
  }
  onExit(fn: (d: string) => void): void {
    this.exitListeners.push(fn);
  }
  busy(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
  idle(): void {
    this.busy();
    this.idleTimer = setTimeout(() => this.dispose(), this.idleMs);
    this.idleTimer.unref?.();
  }
  dispose(): void {
    this.busy();
    const c = this.child;
    this.child = undefined;
    this.ready = undefined;
    if (c) {
      if (c.connected) c.send({ t: 'exit' } satisfies ToChild);
      const kill = setTimeout(() => c.kill(), 2000);
      kill.unref?.();
      c.once('exit', () => clearTimeout(kill));
    }
  }
}
