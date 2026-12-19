import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const root = path.join(__dirname, '..', '..');
const changelog = readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as { version: string; packages: Record<string, { version?: string }> };
// (A Windows checkout may have CRLF line ends.)
const headings = changelog.split(/\r?\n/).filter((l) => l.startsWith('## '));

/**
 * The Release workflow releases whatever `version` says once CI is green, and takes the notes
 * from the changelog section with that heading. These keep the three in step.
 */
describe('changelog and version', () => {
  it('heads every section with a version that starts with v and the date it shipped', () => {
    expect(headings.length).toBeGreaterThan(0);
    for (const h of headings) {
      const m = /^## v\d+\.\d+\.\d+ - (\d{4}-\d{2}-\d{2})$/.exec(h);
      expect(m, h).not.toBeNull();
      // A real calendar date, not 2026-13-45.
      expect(new Date(`${m![1]}T00:00:00Z`).toISOString().slice(0, 10), h).toBe(m![1]);
    }
  });

  it('dates never go up as the versions go down', () => {
    const dates = headings.map((h) => h.slice(-10));
    for (let i = 1; i < dates.length; i++) expect(dates[i] <= dates[i - 1], `${headings[i]} after ${headings[i - 1]}`).toBe(true);
  });

  it('has the version of package.json as its topmost section', () => {
    expect(headings[0].startsWith(`## v${pkg.version} - `)).toBe(true);
  });

  it('lists versions newest first, each once', () => {
    const versions = headings.map((h) => h.slice(4).split(' ')[0].split('.').map(Number));
    const key = (v: number[]) => v[0] * 1e6 + v[1] * 1e3 + v[2];
    for (let i = 1; i < versions.length; i++) expect(key(versions[i - 1])).toBeGreaterThan(key(versions[i]));
  });

  it('has notes for the version about to be released', () => {
    const start = changelog.indexOf(headings[0]) + headings[0].length;
    const end = headings[1] ? changelog.indexOf(headings[1]) : changelog.length;
    expect(changelog.slice(start, end).trim().length).toBeGreaterThan(20);
  });

  it('package-lock.json carries the same version', () => {
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[''].version).toBe(pkg.version);
  });
});
