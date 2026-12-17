import * as path from 'node:path';
import type { Engine, Logger } from '../core/engine';
import { errorMessage } from '../core/engine';
import type { KeyValueStore } from '../core/usageLedger';
import { Worktrees } from '../core/worktrees';
import type { EngineId, SessionInfo } from '../shared/types';
import type { WorktreeAction, WorktreeInfo, WorktreeState } from '../shared/worktree';
import { NO_WORKTREES, mergeMessage, worktreeCommitMessage } from '../shared/worktree';
import type { DiffSide } from './changeTracker';

/** Where the worktree sessions of a workspace are kept (VS Code's storage of the workspace). */
const KEY = 'worktrees.sessions';
const MAX_KEPT = 100;

export interface WorktreeHost {
  log: Logger;
  state: KeyValueStore;
  cwd(): string | undefined;
  config<T>(key: string, fallback: T): T;
  env?: NodeJS.ProcessEnv;
  engines: Map<EngineId, Engine>;
  notify(level: 'info' | 'warn' | 'error', text: string): void;
  confirm(message: string, action: string): Promise<boolean>;
  openWindow(directory: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  openChanges(title: string, files: { left: DiffSide; right: DiffSide; label: string }[]): Promise<void>;
  /** The view's worktree state changed. */
  changed(state: WorktreeState): void;
  /** A session's title, for commit messages. */
  title(engine: EngineId, sessionId: string): string | undefined;
  /** An explicit git, for the tests. */
  git?: string;
  gh?: string | null;
}

/**
 * Sessions that work in a git worktree of their own (see `src/core/worktrees.ts`): made on the
 * first message of a session started with "New session in a worktree", kept in the workspace's
 * storage so they survive a reload, and ended with Merge, Open PR, Open folder or Discard.
 */
export class WorktreeSessions {
  readonly git: Worktrees;
  private view: WorktreeState = NO_WORKTREES;
  private busy = new Set<string>();

  constructor(private readonly host: WorktreeHost) {
    this.git = new Worktrees({ log: host.log, env: host.env, git: host.git, gh: host.gh });
  }

  get state(): WorktreeState {
    return this.view;
  }

  private saved(): WorktreeInfo[] {
    const list = this.host.state.get<WorktreeInfo[]>(KEY);
    return Array.isArray(list) ? list.filter((w) => w && typeof w.path === 'string' && typeof w.sessionId === 'string') : [];
  }

  private save(list: WorktreeInfo[]): void {
    void this.host.state.update(KEY, list.slice(0, MAX_KEPT));
    this.publish(list);
  }

  private publish(list = this.saved(), patch: Partial<WorktreeState> = {}): void {
    this.view = { ...this.view, ...patch, list: list.filter((w) => !w.state) };
    this.host.changed(this.view);
    // opencode lists and streams sessions per folder: tell every engine which folders there are.
    const dirs = this.view.list.map((w) => w.path);
    for (const e of this.host.engines.values()) e.useDirectories?.(dirs);
  }

  /** Whether worktrees can be made here; called when the chat starts. */
  async refresh(): Promise<void> {
    const checked = await this.git.check(this.host.cwd()).catch((err) => ({ ok: false as const, reason: errorMessage(err) }));
    this.publish(this.saved(), checked.ok ? { available: true, reason: undefined } : { available: false, reason: checked.reason, next: false });
  }

  setNext(on: boolean): void {
    if (on && !this.view.available) return this.host.notify('warn', this.view.reason ?? 'This folder is not a git repository, so sessions cannot have worktrees here.');
    this.publish(undefined, { next: on });
  }

  of(engine: EngineId, sessionId: string | undefined): WorktreeInfo | undefined {
    if (!sessionId) return undefined;
    return this.view.list.find((w) => w.engine === engine && w.sessionId === sessionId);
  }

  /** The folder a session works in, when it is a worktree session. */
  dirOf(engine: EngineId, sessionId: string): string | undefined {
    return this.of(engine, sessionId)?.path;
  }

  /**
   * A new session in a new worktree: `git worktree add` on a branch named after `title`, then
   * the engine's session with that folder. Throws with a plain message when either fails (and
   * removes the worktree again when the session could not be made).
   */
  async createSession(engine: Engine, title: string | undefined, compareId?: string, sessionTitle?: string): Promise<{ session: SessionInfo; worktree: WorktreeInfo }> {
    const cwd = this.host.cwd();
    if (!cwd) throw new Error('Open a folder first.');
    const wt = await this.git.add({ cwd, title, fallback: `session-${Date.now().toString(36)}`, baseFolder: this.host.config<string>('worktrees.folder', ''), engine: engine.id, sessionId: '' });
    let session: SessionInfo;
    try {
      session = await engine.createSession(sessionTitle, { directory: wt.path });
    } catch (err) {
      await this.git.remove(wt).catch(() => undefined);
      throw err;
    }
    const info: WorktreeInfo = { ...wt, sessionId: session.id, ...(compareId ? { compareId } : {}) };
    this.save([info, ...this.saved()]);
    return { session, worktree: info };
  }

  /** A turn of a worktree session ended: count what the worktree changed, for the done card. */
  async turnEnded(engine: EngineId, sessionId: string): Promise<WorktreeInfo | undefined> {
    const wt = this.of(engine, sessionId);
    if (!wt) return undefined;
    const stats = await this.git.stats(wt).catch(() => undefined);
    if (!stats) return wt;
    const next: WorktreeInfo = { ...wt, changes: { files: stats.files, added: stats.added, removed: stats.removed } };
    this.update(next);
    return next;
  }

  private update(wt: WorktreeInfo): void {
    this.save(this.saved().map((w) => (w.engine === wt.engine && w.sessionId === wt.sessionId ? wt : w)));
  }

  private drop(wt: WorktreeInfo, state: 'merged' | 'discarded'): void {
    // Kept a while with its outcome, so a reload knows the session is no longer in a worktree.
    this.update({ ...wt, state });
  }

  /** The done card's buttons. */
  async act(engine: EngineId, sessionId: string, action: WorktreeAction): Promise<void> {
    const wt = this.of(engine, sessionId);
    if (!wt) return this.host.notify('warn', 'That session is no longer in a worktree.');
    const key = `${engine}|${sessionId}`;
    if (this.busy.has(key)) return;
    this.busy.add(key);
    try {
      if (action === 'merge') await this.merge(wt);
      else if (action === 'discard') await this.discard(wt, true);
      else if (action === 'open') await this.host.openWindow(wt.path);
      else if (action === 'review') await this.review(wt);
      else if (action === 'pr') await this.pullRequest(wt);
    } catch (err) {
      this.host.notify('error', errorMessage(err));
    } finally {
      this.busy.delete(key);
    }
  }

  /** Merge into the branch the folder was on; the worktree and its branch go when it worked. */
  async merge(wt: WorktreeInfo): Promise<boolean> {
    const outcome = await this.git.merge(wt, worktreeCommitMessage(this.host.title(wt.engine, wt.sessionId)));
    const said = mergeMessage(outcome, wt);
    this.host.notify(said.level, said.text);
    if (outcome.kind === 'merged') this.drop(wt, 'merged');
    else if (outcome.kind === 'nothing') {
      await this.git.remove(wt).catch((err) => this.host.log.warn(`Could not remove the worktree: ${errorMessage(err)}`));
      this.drop(wt, 'discarded');
    }
    return outcome.kind === 'merged' || outcome.kind === 'nothing';
  }

  /** Remove the worktree and its branch (asks first when `ask`). */
  async discard(wt: WorktreeInfo, ask: boolean): Promise<boolean> {
    const what = wt.changes?.files ? ` and the ${wt.changes.files === 1 ? 'change' : `${wt.changes.files} changed files`} in it` : '';
    if (ask && !(await this.host.confirm(`Remove the worktree ${wt.path}, its branch ${wt.branch}${what}? This cannot be undone. Your project folder is not touched.`, 'Remove'))) return false;
    await this.git.remove(wt);
    this.drop(wt, 'discarded');
    if (ask) this.host.notify('info', `Removed the worktree and the branch ${wt.branch}.`);
    return true;
  }

  async pullRequest(wt: WorktreeInfo): Promise<void> {
    this.host.notify('info', `Pushing ${wt.branch} and opening a pull request…`);
    const r = await this.git.openPullRequest(wt, worktreeCommitMessage(this.host.title(wt.engine, wt.sessionId)));
    if (r.error) return this.host.notify('warn', r.error);
    if (r.url) {
      this.host.notify('info', `Opened a pull request for ${wt.branch}.`);
      await this.host.openExternal(r.url);
    }
  }

  /** Every file the worktree changed, as diffs against where it started (VS Code's multi-file diff). */
  async review(wt: WorktreeInfo, label?: string): Promise<void> {
    const files = await this.git.changedFiles(wt);
    if (files.length === 0) return this.host.notify('info', `${label ?? wt.branch} changed no files.`);
    const list = await Promise.all(
      files.map(async (f) => {
        const name = path.basename(f.path);
        const was = f.status === 'A' ? undefined : await this.git.showBase(wt, f.path);
        const left: DiffSide = { content: was ?? '', label: `${name} (${was === undefined ? 'new file' : `on ${wt.base}`})` };
        const right: DiffSide = f.status === 'D' ? { content: '', label: `${name} (deleted)` } : { file: path.join(wt.path, f.path) };
        return { left, right, label: f.path };
      }),
    );
    await this.host.openChanges(`${label ?? wt.branch}: ${files.length} ${files.length === 1 ? 'file' : 'files'}`, list);
  }
}
