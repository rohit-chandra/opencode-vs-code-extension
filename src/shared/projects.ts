import type { SessionInfo } from './types';

/** The last part of a folder path, as a project is called in the history. */
export function folderName(directory: string): string {
  const parts = directory.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? directory;
}

export interface ProjectGroup {
  directory: string;
  name: string;
  sessions: SessionInfo[];
}

/**
 * Sessions of other projects, grouped by folder: the folder used most recently first, and each
 * folder's sessions newest first. `query` keeps the sessions whose title, folder or engine
 * contain it.
 */
export function otherProjects(sessions: SessionInfo[], query: string): ProjectGroup[] {
  const q = query.trim().toLowerCase();
  const groups = new Map<string, ProjectGroup>();
  for (const s of sessions) {
    if (!s.directory) continue;
    if (q && !s.title.toLowerCase().includes(q) && !s.directory.toLowerCase().includes(q) && !s.engine.toLowerCase().includes(q)) continue;
    // Windows spells one folder in several ways.
    const key = /^[A-Za-z]:[\\/]|^\\\\/.test(s.directory) ? s.directory.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : s.directory.replace(/\/+$/, '');
    const g = groups.get(key) ?? { directory: s.directory, name: folderName(s.directory), sessions: [] };
    g.sessions.push(s);
    groups.set(key, g);
  }
  const out = [...groups.values()];
  for (const g of out) g.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return out.sort((a, b) => b.sessions[0].updatedAt - a.sessions[0].updatedAt);
}
