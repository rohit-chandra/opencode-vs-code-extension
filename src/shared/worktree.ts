import type { EngineId } from './types';

/**
 * A session that works in a git worktree of its own: its own branch and folder next to the
 * project, so two agents can change files at once and the project folder stays as it was.
 * Pure helpers, shared by the host and the webview.
 */
export interface WorktreeInfo {
  /** The session that works there (its engine's id). */
  engine: EngineId;
  sessionId: string;
  /** The worktree's folder (absolute). */
  path: string;
  /** Its branch, e.g. `openhub/refund-rounding`. */
  branch: string;
  /** The branch the project folder was on when the worktree was made: what Merge goes into. */
  base: string;
  /** The commit the worktree started from. */
  baseCommit: string;
  /** The project folder (the main worktree). */
  repo: string;
  createdAt: number;
  /** Set when the worktree belongs to a comparison of two agents (see `compare.ts`). */
  compareId?: string;
  /** What the worktree changed from where it started, as of the end of its last turn. */
  changes?: { files: number; added: number; removed: number };
  /** What became of it: merged into `base`, or removed. A merged or discarded worktree is gone from disk. */
  state?: 'merged' | 'discarded';
}

/** What the chat shows about worktrees. */
export interface WorktreeState {
  /** The project folder is a git repository with at least one commit, so worktrees can be made. */
  available: boolean;
  /** Why not, when it is not (shown as the menu item's hint, never as an error). */
  reason?: string;
  /** The worktree sessions of this project, newest first (merged and discarded ones are left out). */
  list: WorktreeInfo[];
  /** The next new session starts in a worktree ("New session in a worktree"), made when its first message is sent. */
  next?: boolean;
}

/** What the done card of a worktree session can do. */
export type WorktreeAction = 'merge' | 'pr' | 'open' | 'discard' | 'review';

export const NO_WORKTREES: WorktreeState = { available: false, list: [] };

/** A branch- and folder-safe name from a session's title: "Fix the refund rounding!" → "fix-the-refund-rounding". */
export function worktreeSlug(title: string | undefined, fallback: string): string {
  const base = (title ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  const tidy = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  // Names Windows will not make a folder of, and git's own rules for a branch's parts.
  const reserved = /^(con|prn|aux|nul|com\d|lpt\d)$/;
  if (!base || base === 'new-session' || reserved.test(base)) return tidy(fallback).slice(0, 40) || 'session';
  return base;
}

/** The first name not taken yet: `slug`, then `slug-2`, `slug-3`, … */
export function uniqueSlug(slug: string, taken: (candidate: string) => boolean): string {
  if (!taken(slug)) return slug;
  for (let i = 2; i < 1000; i++) if (!taken(`${slug}-${i}`)) return `${slug}-${i}`;
  return `${slug}-${Date.now().toString(36)}`;
}

/** `openhub/<slug>` */
export function worktreeBranch(slug: string): string {
  return `openhub/${slug}`;
}

/**
 * Where a worktree goes: `<base>/<slug>`, with `<base>` the setting's folder or
 * `<repo>.worktrees` beside the project. `sep` and `dirname` are the platform's (`node:path`).
 */
export function worktreeFolder(repo: string, slug: string, configured: string | undefined, join: (...p: string[]) => string, isAbsolute: (p: string) => boolean): string {
  const trimmed = repo.replace(/[\\/]+$/, '');
  const base = configured && configured.trim() ? (isAbsolute(configured.trim()) ? configured.trim() : join(trimmed, configured.trim())) : `${trimmed}.worktrees`;
  return join(base, slug);
}

/** One entry of `git worktree list --porcelain -z`. */
export interface ListedWorktree {
  path: string;
  head?: string;
  branch?: string;
  bare?: boolean;
  detached?: boolean;
  prunable?: boolean;
}

/** Parse `git worktree list --porcelain` (with or without `-z`). The first entry is the main worktree. */
export function parseWorktreeList(out: string): ListedWorktree[] {
  const lines = out.includes('\0') ? out.split('\0') : out.split(/\r?\n/);
  const list: ListedWorktree[] = [];
  let cur: ListedWorktree | undefined;
  for (const line of lines) {
    if (!line) {
      cur = undefined;
      continue;
    }
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const value = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'worktree') {
      cur = { path: value };
      list.push(cur);
      continue;
    }
    if (!cur) continue;
    if (key === 'HEAD') cur.head = value;
    else if (key === 'branch') cur.branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'bare') cur.bare = true;
    else if (key === 'detached') cur.detached = true;
    else if (key === 'prunable') cur.prunable = true;
  }
  return list;
}

/** Totals of `git diff --numstat` output (binary files count as a file with no lines). */
export function numstatTotals(out: string): { files: number; added: number; removed: number; paths: string[] } {
  let added = 0;
  let removed = 0;
  const paths: string[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
    if (!m) continue;
    if (m[1] !== '-') added += Number(m[1]);
    if (m[2] !== '-') removed += Number(m[2]);
    paths.push(m[3]);
  }
  return { files: paths.length, added, removed, paths };
}

/** How a merge of the worktree's branch went, as the chat says it. */
export type MergeOutcome =
  | { kind: 'merged'; commit?: string; files: number }
  | { kind: 'nothing' }
  /** The project folder has changes of its own in the files the merge would write: nothing was done. */
  | { kind: 'dirty'; files: string[] }
  /** The project folder is on another branch than the one the worktree was made from. */
  | { kind: 'otherBranch'; current: string }
  /** The branches changed the same lines: the merge was taken back (`merge --abort`). */
  | { kind: 'conflict'; files: string[] }
  | { kind: 'failed'; detail: string };

/** Plain words for a merge outcome: what happened and what to do next. */
export function mergeMessage(outcome: MergeOutcome, wt: Pick<WorktreeInfo, 'branch' | 'base' | 'path'>): { level: 'info' | 'warn' | 'error'; text: string } {
  switch (outcome.kind) {
    case 'merged':
      return { level: 'info', text: `Merged ${wt.branch} into ${wt.base}${outcome.files ? ` (${outcome.files} ${outcome.files === 1 ? 'file' : 'files'})` : ''}. The worktree and its branch were removed.` };
    case 'nothing':
      return { level: 'info', text: `${wt.branch} has nothing that ${wt.base} does not have already. Nothing was merged.` };
    case 'dirty':
      return { level: 'warn', text: `Not merged: your project folder has uncommitted changes in ${listFiles(outcome.files)}, which the merge would overwrite. Commit or stash them, then press Merge again.` };
    case 'otherBranch':
      return { level: 'warn', text: `Not merged: your project folder is on ${outcome.current}, not ${wt.base}. Switch back to ${wt.base}, or merge ${wt.branch} yourself.` };
    case 'conflict':
      return { level: 'warn', text: `Not merged: ${wt.branch} and ${wt.base} both changed ${listFiles(outcome.files)}. The merge was taken back, so your folder is as it was. Open the worktree (Open folder), merge ${wt.base} into it and settle the conflicts there, then press Merge again; or open a pull request.` };
    case 'failed':
      return { level: 'error', text: `Could not merge ${wt.branch}: ${outcome.detail}` };
  }
}

function listFiles(files: string[]): string {
  if (files.length === 0) return 'some files';
  if (files.length <= 3) return files.join(', ');
  return `${files.slice(0, 3).join(', ')} and ${files.length - 3} more`;
}

/**
 * Whether a worktree is the right place for an engine's agent, and what is worth saying.
 * Every engine gets the folder; Direct BYOK and Copilot only touch files through the user's
 * MCP servers, which are started for the project folder.
 */
export function worktreeNote(engine: EngineId): string | undefined {
  if (engine === 'direct' || engine === 'vscode-lm') return 'This engine changes files only through your MCP servers, which run in the project folder: they may still read and write there. OpenHub tells the model to work in the worktree.';
  return undefined;
}

/** The commit message OpenHub makes in a worktree before merging what the agent left uncommitted. */
export function worktreeCommitMessage(title: string | undefined): string {
  const t = (title ?? '').replace(/\s+/g, ' ').trim();
  return `OpenHub: ${t ? t.slice(0, 72) : 'changes from a worktree session'}`;
}
