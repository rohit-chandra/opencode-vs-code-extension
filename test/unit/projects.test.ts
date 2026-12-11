import { describe, expect, it } from 'vitest';
import { folderName, otherProjects } from '../../src/shared/projects';
import type { SessionInfo } from '../../src/shared/types';

const s = (id: string, directory: string | undefined, updatedAt: number, title = id, engine: SessionInfo['engine'] = 'opencode'): SessionInfo => ({ id, engine, title, createdAt: updatedAt, updatedAt, directory });

describe('sessions of other projects, grouped by folder', () => {
  it('names a project by the last part of its folder, on every system', () => {
    expect(folderName('/home/me/Projects/docs-site')).toBe('docs-site');
    expect(folderName('/home/me/Projects/docs-site/')).toBe('docs-site');
    expect(folderName('C:\\Users\\me\\mobile app')).toBe('mobile app');
    expect(folderName('/')).toBe('/');
  });

  it('groups by folder, the folder used last first, each folder newest first', () => {
    const groups = otherProjects([s('a1', '/p/a', 10), s('b1', '/p/b', 50), s('a2', '/p/a', 30), s('b2', '/p/b/', 5), s('nowhere', undefined, 99)], '');
    expect(groups.map((g) => [g.name, g.sessions.map((x) => x.id)])).toEqual([
      ['b', ['b1', 'b2']],
      ['a', ['a2', 'a1']],
    ]);
  });

  it('treats two spellings of one Windows folder as one project, and two POSIX folders that differ in case as two', () => {
    expect(otherProjects([s('1', 'C:\\Work\\App', 2), s('2', 'c:/work/app/', 1)], '')).toHaveLength(1);
    expect(otherProjects([s('1', '/work/App', 2), s('2', '/work/app', 1)], '')).toHaveLength(2);
  });

  it('searches titles, folders and engines', () => {
    const all = [s('1', '/p/docs-site', 3, 'Fix the build'), s('2', '/p/mobile', 2, 'Crash on start', 'codex'), s('3', '/p/mobile', 1, 'Docs for the API')];
    expect(otherProjects(all, 'docs').flatMap((g) => g.sessions.map((x) => x.id))).toEqual(['1', '3']);
    expect(otherProjects(all, 'CODEX').flatMap((g) => g.sessions.map((x) => x.id))).toEqual(['2']);
    expect(otherProjects(all, 'nothing like it')).toEqual([]);
  });
});
