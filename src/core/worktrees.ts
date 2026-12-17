import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { MergeOutcome, WorktreeInfo } from '../shared/worktree';
import { numstatTotals, parseWorktreeList, uniqueSlug, worktreeBranch, worktreeFolder, worktreeSlug } from '../shared/worktree';
import type { Logger } from './engine';
import { findExecutable, runCapture } from './process';

type Run = { code: number | null; stdout: string; stderr: string };

/** Used only when the user has no git identity: a commit OpenHub makes must not fail for want of a name. */
const FALLBACK_IDENTITY = ['-c', 'user.name=OpenHub', '-c', 'user.email=openhub@localhost'];

/**
 * Git worktrees for sessions that work apart from the project folder: `git worktree add` on a
 * new branch, then merge, push, open a pull request or remove. Every call goes through the
 * user's own git (`findExecutable`), with arguments and no shell, and a time limit.
 */
export class Worktrees {
  private gitPath: Promise<string | undefined> | undefined;
  private ghPath: Promise<string | undefined> | undefined;

  constructor(
    private readonly options: {
      log: Logger;
      env?: NodeJS.ProcessEnv;
      /** An explicit git, for the tests. */
      git?: string;
      gh?: string | null;
    },
  ) {}

  private env(): NodeJS.ProcessEnv {
    // A GIT_DIR or GIT_WORK_TREE of the user's shell would point every call at another repository.
    const env = { ...(this.options.env ?? process.env) };
    for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR)$/.test(k)) delete env[k];
    env.GIT_TERMINAL_PROMPT = '0';
    return env;
  }

  git(cwd: string, args: string[], timeoutMs = 30_000): Promise<Run> {
    this.gitPath ??= this.options.git ? Promise.resolve(this.options.git) : findExecutable('git', undefined, this.options.env ?? process.env);
    return this.gitPath.then((git) => (git ? runCapture(git, args, { cwd, env: this.env(), timeoutMs }) : { code: -1, stdout: '', stderr: 'git was not found. Install git and make sure it is on the PATH.' }));
  }

  /** The repository's top folder, or why worktrees cannot be made here. */
  async check(cwd: string | undefined): Promise<{ ok: true; top: string } | { ok: false; reason: string }> {
    if (!cwd) return { ok: false, reason: 'Open a folder first.' };
    const top = await this.git(cwd, ['rev-parse', '--show-toplevel'], 10_000);
    if (top.code !== 0) return { ok: false, reason: /not found/.test(top.stderr) ? top.stderr.trim() : 'This folder is not a git repository.' };
    const head = await this.git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], 10_000);
    if (head.code !== 0) return { ok: false, reason: 'The repository has no commit yet. Make a first commit to work in worktrees.' };
    return { ok: true, top: path.resolve(top.stdout.trim()) };
  }

  /** The branch the folder is on, or undefined when HEAD is detached. */
  async currentBranch(cwd: string): Promise<string | undefined> {
    const r = await this.git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 10_000);
    return r.code === 0 ? r.stdout.trim() || undefined : undefined;
  }

  /** `git worktree add -b openhub/<slug> <folder>` from the folder's HEAD. */
  async add(input: { cwd: string; title?: string; fallback: string; baseFolder?: string; engine: WorktreeInfo['engine']; sessionId: string }): Promise<WorktreeInfo> {
    const checked = await this.check(input.cwd);
    if (!checked.ok) throw new Error(checked.reason);
    const repo = checked.top;
    const base = (await this.currentBranch(repo)) ?? 'HEAD';
    const headRun = await this.git(repo, ['rev-parse', 'HEAD']);
    const baseCommit = headRun.stdout.trim();
    const listed = parseWorktreeList((await this.git(repo, ['worktree', 'list', '--porcelain'])).stdout);
    const slugBase = worktreeSlug(input.title, input.fallback);
    const branches = new Set(
      (await this.git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/openhub/'])).stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    const folderOf = (slug: string) => worktreeFolder(repo, slug, input.baseFolder, path.join, path.isAbsolute);
    const taken = (slug: string) => branches.has(worktreeBranch(slug)) || listed.some((w) => path.resolve(w.path) === path.resolve(folderOf(slug))) || existsSync(folderOf(slug));
    const slug = uniqueSlug(slugBase, taken);
    const folder = folderOf(slug);
    const branch = worktreeBranch(slug);
    await fs.mkdir(path.dirname(folder), { recursive: true });
    const r = await this.git(repo, ['worktree', 'add', '-b', branch, folder, baseCommit], 120_000);
    if (r.code !== 0) throw new Error(`git worktree add failed: ${tail(r.stderr)}`);
    this.options.log.info(`Worktree ${folder} on ${branch} (from ${base})`);
    return { engine: input.engine, sessionId: input.sessionId, path: folder, branch, base, baseCommit, repo, createdAt: Date.now() };
  }

  /** Commit whatever the agent left uncommitted in the worktree. Returns false when there was nothing. */
  async commitAll(wt: WorktreeInfo, message: string): Promise<boolean> {
    const add = await this.git(wt.path, ['add', '-A']);
    if (add.code !== 0) throw new Error(`git add failed in the worktree: ${tail(add.stderr)}`);
    const staged = await this.git(wt.path, ['diff', '--cached', '--quiet']);
    if (staged.code === 0) return false;
    let commit = await this.git(wt.path, ['commit', '-q', '--no-verify', '-m', message]);
    if (commit.code !== 0 && /tell me who you are|user\.(name|email)|identity/i.test(commit.stderr + commit.stdout)) commit = await this.git(wt.path, [...FALLBACK_IDENTITY, 'commit', '-q', '--no-verify', '-m', message]);
    if (commit.code !== 0) throw new Error(`git commit failed in the worktree: ${tail(commit.stderr || commit.stdout)}`);
    return true;
  }

  /** What the worktree changed from where it started, committed or not: files and lines. */
  async stats(wt: WorktreeInfo): Promise<{ files: number; added: number; removed: number; paths: string[] }> {
    if (!existsSync(wt.path)) return { files: 0, added: 0, removed: 0, paths: [] };
    // The worktree's own index: staging there touches nothing of the user's.
    await this.git(wt.path, ['add', '-A']);
    const r = await this.git(wt.path, ['diff', '--cached', '--numstat', '-M', wt.baseCommit]);
    return r.code === 0 ? numstatTotals(r.stdout) : { files: 0, added: 0, removed: 0, paths: [] };
  }

  /** A file as it was where the worktree started (undefined for a file the agent created). */
  async showBase(wt: WorktreeInfo, file: string): Promise<string | undefined> {
    const r = await this.git(wt.repo, ['show', `${wt.baseCommit}:${file.split(path.sep).join('/')}`]);
    return r.code === 0 ? r.stdout : undefined;
  }

  /** The files the worktree changed, with their status letter (A, M, D, R). */
  async changedFiles(wt: WorktreeInfo): Promise<{ status: string; path: string }[]> {
    if (!existsSync(wt.path)) return [];
    await this.git(wt.path, ['add', '-A']);
    const r = await this.git(wt.path, ['diff', '--cached', '--name-status', '--no-renames', wt.baseCommit]);
    if (r.code !== 0) return [];
    return r.stdout
      .split(/\r?\n/)
      .map((l) => /^([AMDTU])\t(.+)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ status: m[1], path: m[2] }));
  }

  /**
   * Merge the worktree's branch into the branch the project folder is on (which must be the
   * one it was made from). What the agent left uncommitted is committed first. A merge that
   * stops on a conflict is taken back with `merge --abort`: the folder is never left half merged.
   */
  async merge(wt: WorktreeInfo, message: string): Promise<MergeOutcome> {
    try {
      if (existsSync(wt.path)) await this.commitAll(wt, message);
    } catch (err) {
      return { kind: 'failed', detail: err instanceof Error ? err.message : String(err) };
    }
    const current = await this.currentBranch(wt.repo);
    if (current !== wt.base) return { kind: 'otherBranch', current: current ?? 'a detached HEAD' };
    const ahead = await this.git(wt.repo, ['rev-list', '--count', `${wt.base}..${wt.branch}`]);
    if (ahead.code !== 0) return { kind: 'failed', detail: tail(ahead.stderr) };
    if (Number(ahead.stdout.trim()) === 0) return { kind: 'nothing' };
    const theirs = (await this.git(wt.repo, ['diff', '--name-only', `${wt.base}...${wt.branch}`])).stdout.split(/\r?\n/).filter(Boolean);
    const dirty = (await this.git(wt.repo, ['status', '--porcelain', '-z', '--untracked-files=all'])).stdout
      .split('\0')
      .filter(Boolean)
      .map((l) => l.slice(3));
    const clash = dirty.filter((f) => theirs.includes(f));
    if (clash.length) return { kind: 'dirty', files: clash };
    let r = await this.git(wt.repo, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${wt.branch} (OpenHub)`, wt.branch], 120_000);
    if (r.code !== 0 && /tell me who you are|user\.(name|email)|identity/i.test(r.stderr + r.stdout)) r = await this.git(wt.repo, [...FALLBACK_IDENTITY, 'merge', '--no-ff', '--no-edit', '-m', `Merge ${wt.branch} (OpenHub)`, wt.branch], 120_000);
    if (r.code !== 0) {
      const merging = await this.git(wt.repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
      if (merging.code === 0) {
        const conflicted = (await this.git(wt.repo, ['diff', '--name-only', '--diff-filter=U'])).stdout.split(/\r?\n/).filter(Boolean);
        const abort = await this.git(wt.repo, ['merge', '--abort']);
        if (abort.code !== 0) return { kind: 'failed', detail: `the merge stopped on a conflict and could not be taken back (${tail(abort.stderr)}). Run "git merge --abort" in the project folder.` };
        return { kind: 'conflict', files: conflicted };
      }
      const out = r.stderr + r.stdout;
      if (/would be overwritten/i.test(out)) return { kind: 'dirty', files: [...out.matchAll(/^\t(.+)$/gm)].map((m) => m[1].trim()) };
      return { kind: 'failed', detail: tail(out) };
    }
    await this.remove(wt);
    return { kind: 'merged', files: theirs.length };
  }

  /** Remove the worktree's folder and its branch. */
  async remove(wt: WorktreeInfo): Promise<void> {
    if (existsSync(wt.path)) {
      const r = await this.git(wt.repo, ['worktree', 'remove', '--force', wt.path], 120_000);
      if (r.code !== 0) throw new Error(`git worktree remove failed: ${tail(r.stderr)}`);
    }
    await this.git(wt.repo, ['worktree', 'prune']);
    const b = await this.git(wt.repo, ['branch', '-D', wt.branch]);
    if (b.code !== 0 && !/not found/i.test(b.stderr)) this.options.log.warn(`Could not delete branch ${wt.branch}: ${tail(b.stderr)}`);
  }

  /** `gh`, when it is installed and signed in. */
  async ghReady(): Promise<string | undefined> {
    if (this.options.gh === null) return undefined;
    this.ghPath ??= this.options.gh ? Promise.resolve(this.options.gh) : findExecutable('gh', undefined, this.options.env ?? process.env);
    const gh = await this.ghPath;
    if (!gh) return undefined;
    const r = await runCapture(gh, ['auth', 'status'], { env: this.env(), timeoutMs: 15_000 });
    return r.code === 0 ? gh : undefined;
  }

  /** Commit, push the branch and open a pull request with `gh pr create`. Resolves to its address. */
  async openPullRequest(wt: WorktreeInfo, title: string): Promise<{ url?: string; error?: string }> {
    const gh = await this.ghReady();
    if (!gh) return { error: `Opening a pull request needs the GitHub CLI (gh), installed and signed in (gh auth login). Or push the branch yourself: git push -u origin ${wt.branch}` };
    try {
      await this.commitAll(wt, title);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    const push = await this.git(wt.path, ['push', '-u', 'origin', wt.branch], 180_000);
    if (push.code !== 0) return { error: `git push failed: ${tail(push.stderr)}` };
    const r = await runCapture(gh, ['pr', 'create', '--fill', '--base', wt.base, '--head', wt.branch], { cwd: wt.path, env: this.env(), timeoutMs: 120_000 });
    if (r.code !== 0) return { error: `gh pr create failed: ${tail(r.stderr || r.stdout)}` };
    const url = /https?:\/\/\S+/.exec(r.stdout)?.[0];
    return { url };
  }
}

function tail(s: string): string {
  const t = s.trim();
  return t.length > 400 ? `…${t.slice(-400)}` : t || 'no details';
}
