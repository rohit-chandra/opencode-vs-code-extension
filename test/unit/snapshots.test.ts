import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Snapshots } from '../../src/core/snapshots';
import { parseDiff, sessionReview, splitPath, toReview, totals } from '../../src/shared/changes';

const log = { debug() {}, info() {}, warn() {}, error() {} };

describe('parseDiff', () => {
  it('reads counts, statuses and renames from -z output', () => {
    const numstat = ['3\t1\tsrc/a.ts', '0\t0\t', 'old.ts', 'new.ts', '-\t-\tlogo.png', '5\t0\tadded.ts', '0\t7\tgone.ts', ''].join('\0');
    const names = ['M', 'src/a.ts', 'R100', 'old.ts', 'new.ts', 'M', 'logo.png', 'A', 'added.ts', 'D', 'gone.ts', ''].join('\0');
    expect(parseDiff(numstat, names)).toEqual([
      { path: 'src/a.ts', status: 'M', added: 3, removed: 1 },
      { path: 'new.ts', oldPath: 'old.ts', status: 'R', added: 0, removed: 0 },
      { path: 'logo.png', status: 'M', added: 0, removed: 0, binary: true },
      { path: 'added.ts', status: 'A', added: 5, removed: 0 },
      { path: 'gone.ts', status: 'D', added: 0, removed: 7 },
    ]);
  });
  it('handles empty output', () => {
    expect(parseDiff('', '')).toEqual([]);
  });
});

describe('changes helpers', () => {
  const turn = (id: string, files: string[], review: Record<string, 'kept' | 'undone'> = {}) => ({ turnId: id, files: files.map((p) => ({ path: p, status: 'M' as const, added: 2, removed: 1 })), review, at: 0 });
  it('sums, splits and lists what is left to review', () => {
    expect(totals(turn('t', ['a', 'b']).files)).toEqual({ added: 4, removed: 2 });
    expect(splitPath('src/x/vat.ts')).toEqual({ name: 'vat.ts', dir: 'src/x' });
    expect(splitPath('README.md')).toEqual({ name: 'README.md', dir: '' });
    expect(toReview(turn('t', ['a', 'b'], { a: 'kept' })).map((f) => f.path)).toEqual(['b']);
  });
  it('marks a session file only when every turn that touched it was reviewed', () => {
    const turns = [turn('t1', ['a']), turn('t2', ['a', 'b'], { a: 'kept', b: 'undone' })];
    expect(sessionReview(turns, 'a')).toEqual({ turns: ['t1', 't2'], review: undefined });
    expect(sessionReview(turns, 'b')).toEqual({ turns: ['t2'], review: 'undone' });
  });
});

let hasGit = true;
try {
  execFileSync('git', ['--version']);
} catch {
  hasGit = false;
}

describe.skipIf(!hasGit)('Snapshots', () => {
  let root: string;
  let work: string;
  let snaps: Snapshots;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openhub-snap-'));
    work = path.join(root, 'work');
    await fs.mkdir(work);
    snaps = new Snapshots({ storageDir: path.join(root, 'storage'), cwd: work, log, git: 'git' });
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const write = (f: string, s: string) => fs.mkdir(path.dirname(path.join(work, f)), { recursive: true }).then(() => fs.writeFile(path.join(work, f), s));
  const read = (f: string) => fs.readFile(path.join(work, f), 'utf8');

  it('finds what changed between two snapshots, honours .gitignore and leaves no trace in the folder', async () => {
    await write('src/vat.ts', 'a\nb\nc\n');
    await write('old.txt', 'keep me\n');
    await write('.gitignore', 'dist/\n');
    await write('dist/out.js', 'x');
    await write('node_modules/x/index.js', 'x');
    const before = await snaps.snapshot();
    expect(before).toMatch(/^[0-9a-f]{40}/);
    await write('src/vat.ts', 'a\nB\nc\nd\n');
    await write('test/new.test.ts', '1\n2\n');
    await fs.rm(path.join(work, 'old.txt'));
    await write('dist/out.js', 'changed');
    const after = (await snaps.snapshot())!;
    const changes = await snaps.changes(before!, after);
    expect(changes).toEqual(
      expect.arrayContaining([
        { path: 'src/vat.ts', status: 'M', added: 2, removed: 1 },
        { path: 'test/new.test.ts', status: 'A', added: 2, removed: 0 },
        { path: 'old.txt', status: 'D', added: 0, removed: 1 },
      ]),
    );
    expect(changes).toHaveLength(3);
    // No .git was created in the user's folder.
    await expect(fs.stat(path.join(work, '.git'))).rejects.toThrow();
    expect((await snaps.show(before!, 'src/vat.ts'))!.toString()).toBe('a\nb\nc\n');
    expect(await snaps.show(before!, 'test/new.test.ts')).toBeUndefined();
  });

  it('leaves the user own repository alone', async () => {
    execFileSync('git', ['init', '-q'], { cwd: work });
    await write('a.txt', '1\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: work });
    const before = await snaps.snapshot();
    await write('a.txt', '2\n');
    await write('b.txt', 'new\n');
    await snaps.snapshot();
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: work }).toString();
    // a.txt is staged as the user left it (A), the snapshot did not stage the edit or b.txt.
    expect(status).toContain('AM a.txt');
    expect(status).toContain('?? b.txt');
    expect(before).toBeTruthy();
  });

  it('puts files back, keeps the user later lines, and refuses on a conflict', async () => {
    await write('f.ts', 'one\ntwo\nthree\nfour\nfive\nsix\n');
    const before = (await snaps.snapshot())!;
    await write('f.ts', 'one\nTWO\nthree\nfour\nfive\nsix\n');
    await write('made.ts', 'new\n');
    const after = (await snaps.snapshot())!;
    const removed: string[] = [];
    const remove = async (p: string) => {
      removed.push(path.basename(p));
      await fs.rm(p);
    };
    // The agent created made.ts: undoing removes it.
    expect(await snaps.restore('made.ts', before, after, remove)).toBe('restored');
    expect(removed).toEqual(['made.ts']);
    // The user edited another line since: only the agent's line goes back.
    await write('f.ts', 'one\nTWO\nthree\nfour\nfive\nSIX (mine)\n');
    expect(await snaps.restore('f.ts', before, after, remove)).toBe('merged');
    expect(await read('f.ts')).toBe('one\ntwo\nthree\nfour\nfive\nSIX (mine)\n');
    // Same line changed by both: nothing is written.
    await write('f.ts', 'one\nTWO\nthree\nfour\nfive\nsix\n');
    const after2 = (await snaps.snapshot())!;
    await write('f.ts', 'one\nTWO and mine\nthree\nfour\nfive\nsix\n');
    expect(await snaps.restore('f.ts', before, after2, remove)).toBe('conflict');
    expect(await read('f.ts')).toBe('one\nTWO and mine\nthree\nfour\nfive\nsix\n');
  });

  it('writes a short patch of what changed', async () => {
    await write('a.ts', 'x\n');
    const a = (await snaps.snapshot())!;
    await write('a.ts', 'y\n');
    const b = (await snaps.snapshot())!;
    const p = await snaps.patch(a, b, ['a.ts']);
    expect(p).toContain('-x');
    expect(p).toContain('+y');
    expect(await snaps.patch(a, b, ['other.ts'])).toBeUndefined();
  });

  it('refuses a home folder or a drive root', () => {
    expect(Snapshots.usable(os.homedir())).toBe(false);
    expect(Snapshots.usable(path.parse(process.cwd()).root)).toBe(false);
    expect(Snapshots.usable(undefined)).toBe(false);
    expect(Snapshots.usable(work)).toBe(true);
  });
});
