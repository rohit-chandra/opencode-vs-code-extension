import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareKind, compareLabel, compareVerdict, costLabel, differencesRequest, distinctSentences, durationLabel, firstLines, keptAnswerNote, parseDifferences } from '../../src/shared/compare';
import type { CompareSide } from '../../src/shared/compare';
import { mergeMessage, numstatTotals, parseWorktreeList, uniqueSlug, worktreeBranch, worktreeCommitMessage, worktreeFolder, worktreeNote, worktreeSlug } from '../../src/shared/worktree';

describe('worktree names', () => {
  it('makes a branch- and folder-safe slug from a session title', () => {
    expect(worktreeSlug('Fix the refund rounding!', 'x')).toBe('fix-the-refund-rounding');
    expect(worktreeSlug('Ünïcödé  café — déjà vu', 'x')).toBe('unicode-cafe-deja-vu');
    expect(worktreeSlug('a'.repeat(80), 'x')).toHaveLength(40);
    expect(worktreeSlug('word-'.repeat(20), 'x').endsWith('-')).toBe(false);
  });
  it('falls back for empty, default and reserved names', () => {
    expect(worktreeSlug(undefined, 'Session 1A')).toBe('session-1a');
    expect(worktreeSlug('New session', 'abc')).toBe('abc');
    expect(worktreeSlug('!!!', 'abc')).toBe('abc');
    expect(worktreeSlug('CON', 'abc')).toBe('abc');
    expect(worktreeSlug('', '')).toBe('session');
  });
  it('finds the first free name', () => {
    const taken = new Set(['fix', 'fix-2']);
    expect(uniqueSlug('fix', (s) => taken.has(s))).toBe('fix-3');
    expect(uniqueSlug('new', (s) => taken.has(s))).toBe('new');
  });
  it('puts the branch under openhub/ and the folder beside the project, or under the setting', () => {
    expect(worktreeBranch('fix')).toBe('openhub/fix');
    expect(worktreeFolder('/home/me/app', 'fix', '', path.posix.join, path.posix.isAbsolute)).toBe('/home/me/app.worktrees/fix');
    expect(worktreeFolder('/home/me/app/', 'fix', undefined, path.posix.join, path.posix.isAbsolute)).toBe('/home/me/app.worktrees/fix');
    expect(worktreeFolder('/home/me/app', 'fix', '/tmp/wt', path.posix.join, path.posix.isAbsolute)).toBe('/tmp/wt/fix');
    expect(worktreeFolder('/home/me/app', 'fix', '.wt', path.posix.join, path.posix.isAbsolute)).toBe('/home/me/app/.wt/fix');
    expect(worktreeFolder('C:\\code\\app', 'fix', '', path.win32.join, path.win32.isAbsolute)).toBe('C:\\code\\app.worktrees\\fix');
  });
});

describe('git output', () => {
  it('parses `git worktree list --porcelain`, with and without -z', () => {
    const out = 'worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo.worktrees/fix\nHEAD def\nbranch refs/heads/openhub/fix\n\nworktree /x\nHEAD 123\ndetached\nprunable gitdir file points to non-existent location\n\n';
    const list = parseWorktreeList(out);
    expect(list.map((w) => [w.path, w.branch, !!w.detached, !!w.prunable])).toEqual([
      ['/repo', 'main', false, false],
      ['/repo.worktrees/fix', 'openhub/fix', false, false],
      ['/x', undefined, true, true],
    ]);
    expect(parseWorktreeList(out.replace(/\n/g, '\0'))).toHaveLength(3);
  });
  it('adds up --numstat, binary files counted without lines', () => {
    expect(numstatTotals('3\t1\tsrc/a.ts\n-\t-\timg.png\n10\t0\tnew file.txt\n')).toEqual({ files: 3, added: 13, removed: 1, paths: ['src/a.ts', 'img.png', 'new file.txt'] });
    expect(numstatTotals('')).toEqual({ files: 0, added: 0, removed: 0, paths: [] });
  });
});

describe('merge outcomes in plain words', () => {
  const wt = { branch: 'openhub/fix', base: 'main', path: '/r.worktrees/fix' };
  it('says what happened and what to do next', () => {
    expect(mergeMessage({ kind: 'merged', files: 3 }, wt)).toEqual({ level: 'info', text: 'Merged openhub/fix into main (3 files). The worktree and its branch were removed.' });
    expect(mergeMessage({ kind: 'conflict', files: ['a.ts', 'b.ts'] }, wt).text).toMatch(/both changed a\.ts, b\.ts\. The merge was taken back, so your folder is as it was\./);
    expect(mergeMessage({ kind: 'dirty', files: ['a', 'b', 'c', 'd', 'e'] }, wt).text).toMatch(/uncommitted changes in a, b, c and 2 more/);
    expect(mergeMessage({ kind: 'otherBranch', current: 'dev' }, wt).text).toMatch(/on dev, not main/);
    expect(mergeMessage({ kind: 'nothing' }, wt).level).toBe('info');
    expect(mergeMessage({ kind: 'failed', detail: 'boom' }, wt)).toEqual({ level: 'error', text: 'Could not merge openhub/fix: boom' });
  });
  it('names the engines whose agent may still touch the project folder', () => {
    expect(worktreeNote('direct')).toMatch(/MCP servers/);
    expect(worktreeNote('vscode-lm')).toMatch(/MCP servers/);
    expect(worktreeNote('claude-code')).toBeUndefined();
    expect(worktreeCommitMessage('  Fix   rounding ')).toBe('OpenHub: Fix rounding');
    expect(worktreeCommitMessage(undefined)).toBe('OpenHub: changes from a worktree session');
  });
});

describe('compare helpers', () => {
  it('labels the message box chip', () => {
    expect(compareLabel('Sonnet 5.5', 'GPT-5.6 Terra')).toBe('Sonnet vs GPT');
    expect(compareLabel('Claude Opus 5', 'Claude Sonnet 5')).toBe('Opus vs Sonnet');
    expect(compareLabel('Mock Small', 'Mock Large')).toBe('Mock Small vs Mock Large');
  });
  it('compares answers for a question and agents in build mode', () => {
    expect(compareKind({ engine: 'opencode', agent: 'build', worktrees: true })).toBe('agents');
    expect(compareKind({ engine: 'opencode', agent: 'plan', worktrees: true })).toBe('answers');
    expect(compareKind({ engine: 'claude-code', worktrees: true })).toBe('agents');
    expect(compareKind({ engine: 'claude-code', worktrees: true, readOnly: true })).toBe('answers');
    expect(compareKind({ engine: 'codex', worktrees: false })).toBe('answers');
    expect(compareKind({ engine: 'direct', worktrees: true })).toBe('answers');
    expect(compareKind({ engine: 'vscode-lm', worktrees: true })).toBe('answers');
  });
  it('formats time and cost', () => {
    expect(durationLabel(14_200)).toBe('14 s');
    expect(durationLabel(9_100)).toBe('9.1 s');
    expect(durationLabel(112_000)).toBe('1m 52s');
    expect(durationLabel(undefined)).toBe('');
    expect(costLabel(0.031)).toBe('$0.031');
    expect(costLabel(0.0002)).toBe('<$0.001');
    expect(costLabel(1.234)).toBe('$1.23');
    expect(costLabel(undefined)).toBe('');
  });
  it('says which side was faster, cheaper and read more', () => {
    const side = (key: 'a' | 'b', name: string, ms: number, cost: number, readFiles: number): CompareSide => ({ key, name, engine: 'codex', model: { providerId: 'p', modelId: name }, mode: 'session', status: 'done', startedAt: 0, endedAt: ms, cost, readFiles });
    const v = compareVerdict([side('a', 'Sonnet', 14_000, 0.031, 4), side('b', 'GPT', 9_000, 0.018, 2)]);
    expect(v.total).toBeCloseTo(0.049);
    expect(v).toMatchObject({ faster: 'GPT', cheaper: 'GPT', readMore: 'Sonnet' });
    expect(compareVerdict([side('a', 'A', 1, 1, 0), { ...side('b', 'B', 1, 1, 0), status: 'running' }])).toEqual({ total: 1, faster: undefined, cheaper: undefined, readMore: undefined });
  });
  it('cuts the first lines at a word and leaves code out', () => {
    expect(firstLines('Short **answer** with `code`.')).toBe('Short answer with code.');
    expect(firstLines('Use this:\n```ts\nconst x = 1;\n```\nThen done.')).toBe('Use this: Then done.');
    const long = firstLines('word '.repeat(100), 50);
    expect(long.endsWith('…')).toBe(true);
    expect(long.length).toBeLessThanOrEqual(51);
  });
  it('asks for two lines and reads them back', () => {
    const req = differencesRequest('Why?', [
      { name: 'A', text: 'Because x.' },
      { name: 'B', text: 'Because y.' },
    ]);
    expect(req).toMatch(/Both: /);
    expect(req).toMatch(/Answer 2 \(B\):\nBecause y\./);
    expect(parseDifferences('**Both:** rounding per line.\nDiffer: where to fix it.')).toEqual({ agree: 'rounding per line.', differ: 'where to fix it.', summary: 'Both: rounding per line. Differ: where to fix it.' });
    expect(parseDifferences('They mostly agree.\nmore').summary).toBe('They mostly agree.');
  });
  it('marks sentences only one answer says', () => {
    const a = 'Floats are rounded per line before summing. Keep integer cents and round once with roundHalfUp after the total.';
    const b = 'Each line rounds with toFixed, so pennies drift. Sum the raw amounts first and round once at the end.';
    expect(distinctSentences(a, [b])).toContain('Keep integer cents and round once with roundHalfUp after the total.');
    expect(distinctSentences('Same words here exactly.', ['Same words here exactly.'])).toEqual([]);
  });
  it('tells the model which answer was kept', () => {
    expect(keptAnswerNote('GPT', 'Do X.')).toMatch(/I chose GPT's answer[\s\S]*Do X\./);
  });
});
