import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FileChange } from '../shared/changes';
import { parseDiff } from '../shared/changes';
import type { Logger } from './engine';
import { findExecutable, killTree, spawnCli } from './process';

/**
 * Snapshots of the workspace, to show what a turn changed and to put files back.
 *
 * A snapshot is a git tree written into a private repository under the extension's storage
 * (`<storageDir>/snapshots/<hash of the folder>`), with its own index, and the workspace as
 * its work tree. The user's own repository, index, branch and stash are never touched, and a
 * folder that is not a repository works too. `.gitignore` files are honoured; `node_modules/`
 * and `.openhub/` are left out as well. Nothing is committed: trees are enough to compare.
 *
 * Every git call has a time limit; when git is missing or a call fails the caller gets
 * `undefined` and simply shows no changes.
 */
export class Snapshots {
  private gitPath: Promise<string | undefined> | undefined;
  private initialized: Promise<boolean> | undefined;
  private readonly dir: string;
  private warned = false;
  /** One git call at a time: two `add -A` on the same index would trip over its lock file. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: {
      storageDir: string;
      cwd: string;
      log: Logger;
      /** An explicit git, for the tests. */
      git?: string;
      timeoutMs?: number;
    },
  ) {
    const key = crypto.createHash('sha256').update(path.resolve(options.cwd)).digest('hex').slice(0, 16);
    this.dir = path.join(options.storageDir, 'snapshots', key);
  }

  get cwd(): string {
    return this.options.cwd;
  }

  /** A whole home folder or a drive root is too big to snapshot every turn. */
  static usable(cwd: string | undefined): boolean {
    if (!cwd) return false;
    const resolved = path.resolve(cwd);
    if (resolved === path.parse(resolved).root) return false;
    if (resolved === path.resolve(os.homedir())) return false;
    return true;
  }

  /** The workspace as it is now: a tree id, or undefined when it could not be taken. */
  async snapshot(): Promise<string | undefined> {
    if (!(await this.init())) return undefined;
    const add = await this.git(['add', '-A', '--ignore-errors', '.'], { timeoutMs: this.options.timeoutMs ?? 20_000 });
    // --ignore-errors: an unreadable file is left out, not a reason to lose the whole snapshot,
    // so a failed add is only logged; write-tree below says whether there is a snapshot.
    if (add.code !== 0) this.fail('add', add.stderr);
    const tree = await this.git(['write-tree']);
    if (tree.code !== 0) return this.fail('write-tree', tree.stderr);
    const id = tree.stdout.toString('utf8').trim();
    return /^[0-9a-f]{40,64}$/.test(id) ? id : undefined;
  }

  /** What changed from one tree to the other, optionally only under `paths`. */
  async changes(before: string, after: string, paths?: string[]): Promise<FileChange[] | undefined> {
    if (!(await this.init())) return undefined;
    if (before === after) return [];
    const spec = paths && paths.length ? ['--', ...paths.slice(0, 500)] : [];
    const [num, names] = await Promise.all([this.git(['diff-tree', '-r', '-M', '--numstat', '-z', before, after, ...spec]), this.git(['diff-tree', '-r', '-M', '--name-status', '-z', before, after, ...spec])]);
    if (num.code !== 0 || names.code !== 0) return this.fail('diff-tree', num.stderr.toString() + names.stderr.toString());
    return parseDiff(num.stdout.toString('utf8'), names.stdout.toString('utf8'));
  }

  /** A unified diff between two trees under `paths`, cut at `maxChars`. */
  async patch(before: string, after: string, paths: string[], maxChars = 4000): Promise<string | undefined> {
    if (!(await this.init()) || before === after || paths.length === 0) return undefined;
    const r = await this.git(['diff-tree', '-r', '-M', '-p', '--no-color', '--unified=2', before, after, '--', ...paths.slice(0, 500)]);
    if (r.code !== 0) return this.fail('diff-tree -p', r.stderr);
    const text = r.stdout.toString('utf8').trim();
    if (!text) return undefined;
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (cut; ${text.length - maxChars} more characters)` : text;
  }

  /** A file's content in a tree, or undefined when the tree has no such file. */
  async show(tree: string, file: string): Promise<Buffer | undefined> {
    if (!(await this.init())) return undefined;
    const r = await this.git(['cat-file', 'blob', `${tree}:${toGitPath(file)}`]);
    return r.code === 0 ? r.stdout : undefined;
  }

  /**
   * Put a file back to how it was in `before`, undoing what happened up to `after`.
   * - The file is still as `after` left it: it is written back (or removed, when `before` had no such file).
   * - The user changed it since: only the agent's lines are taken back (`git merge-file`), the user's stay.
   *   Where the two overlap nothing is written and `conflict` comes back, for the caller to open the diff.
   */
  async restore(file: string, before: string, after: string, remove: (absolute: string) => Promise<void>): Promise<'restored' | 'merged' | 'conflict' | 'failed'> {
    const absolute = path.join(this.options.cwd, file);
    const [was, became, now] = await Promise.all([this.show(before, file), this.show(after, file), readOrUndefined(absolute)]);
    try {
      if (same(now, became)) {
        if (was === undefined) {
          if (now !== undefined) await remove(absolute);
        } else {
          await fs.mkdir(path.dirname(absolute), { recursive: true });
          await fs.writeFile(absolute, was);
        }
        return 'restored';
      }
      // Changed since the turn. A file that the agent created, or that is gone now, or binary: let the user decide.
      if (was === undefined || now === undefined || became === undefined || isBinary(was) || isBinary(became) || isBinary(now)) return 'conflict';
      const merged = await this.merge(now, became, was);
      if (merged === undefined) return 'conflict';
      await fs.writeFile(absolute, merged);
      return 'merged';
    } catch (err) {
      this.options.log.warn(`Snapshots: could not put back ${file}: ${err instanceof Error ? err.message : String(err)}`);
      return 'failed';
    }
  }

  /** current with the change from base to other applied; undefined on a conflict. */
  private async merge(current: Buffer, base: Buffer, other: Buffer): Promise<Buffer | undefined> {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'openhub-merge-'));
    try {
      const [c, b, o] = ['current', 'base', 'other'].map((n) => path.join(tmp, n));
      await Promise.all([fs.writeFile(c, current), fs.writeFile(b, base), fs.writeFile(o, other)]);
      const r = await this.git(['merge-file', '-p', '-q', c, b, o], { plain: true });
      // Exit code: the number of conflicts (0 = clean), negative on an error.
      return r.code === 0 ? r.stdout : undefined;
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private init(): Promise<boolean> {
    this.initialized ??= this.setUp();
    return this.initialized;
  }

  private async setUp(): Promise<boolean> {
    this.gitPath ??= this.options.git ? Promise.resolve(this.options.git) : findExecutable('git');
    const git = await this.gitPath;
    if (!git) {
      this.options.log.info('Snapshots: git was not found, so the chat cannot show which files a turn changed.');
      return false;
    }
    try {
      await fs.mkdir(this.dir, { recursive: true });
      const exists = await fs
        .stat(path.join(this.dir, 'HEAD'))
        .then(() => true)
        .catch(() => false);
      if (!exists) {
        const r = await this.git(['init', '-q'], { bare: true });
        if (r.code !== 0) {
          this.fail('init', r.stderr);
          return false;
        }
      }
      for (const [k, v] of [
        ['core.autocrlf', 'false'],
        ['core.safecrlf', 'false'],
        ['core.quotepath', 'false'],
        ['core.longpaths', 'true'],
        ['gc.autoDetach', 'false'],
      ]) {
        await this.git(['config', k, v], { bare: true });
      }
      await fs.mkdir(path.join(this.dir, 'info'), { recursive: true });
      await fs.writeFile(path.join(this.dir, 'info', 'exclude'), 'node_modules/\n.openhub/\n');
      return true;
    } catch (err) {
      this.fail('set up', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private fail(what: string, stderr: Buffer | string): undefined {
    if (!this.warned) {
      this.warned = true;
      this.options.log.warn(`Snapshots: git ${what} failed: ${stderr.toString().trim().slice(0, 300)}`);
    }
    return undefined;
  }

  private git(args: string[], opts: { timeoutMs?: number; bare?: boolean; plain?: boolean } = {}): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
    const run = this.chain.then(() => this.run(args, opts));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async run(args: string[], opts: { timeoutMs?: number; bare?: boolean; plain?: boolean }): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
    const git = await this.gitPath;
    if (!git) return { code: -1, stdout: Buffer.alloc(0), stderr: Buffer.from('git not found') };
    // The user's GIT_* variables (a GIT_DIR or GIT_INDEX_FILE from a hook or a terminal) must not redirect us.
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.toUpperCase().startsWith('GIT_')) env[k] = v;
    env.GIT_OPTIONAL_LOCKS = '0';
    env.GIT_TERMINAL_PROMPT = '0';
    const full = opts.plain ? args : opts.bare ? ['--git-dir', this.dir, ...args] : ['--git-dir', this.dir, '--work-tree', this.options.cwd, ...args];
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawnCli>;
      try {
        child = spawnCli(git, full, { cwd: this.options.cwd, env });
      } catch (err) {
        resolve({ code: -1, stdout: Buffer.alloc(0), stderr: Buffer.from(String(err)) });
        return;
      }
      const out: Buffer[] = [];
      const errs: Buffer[] = [];
      const timer = setTimeout(() => killTree(child), opts.timeoutMs ?? 15_000);
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => errs.push(d));
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout: Buffer.concat(out), stderr: Buffer.from(String(err)) });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(errs) });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end();
    });
  }
}

function toGitPath(p: string): string {
  return p.split(path.sep).join('/');
}

async function readOrUndefined(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(file);
  } catch {
    return undefined;
  }
}

function same(a: Buffer | undefined, b: Buffer | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.equals(b);
}

function isBinary(b: Buffer): boolean {
  return b.subarray(0, 8000).includes(0);
}
