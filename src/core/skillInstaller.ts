import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { CatalogEntry, FoundSkill, SetupScope } from '../shared/agentSetup';
import type { EngineId } from '../shared/types';
import { dirChecksum, folderChecksum, readFolder, readTarGz, skillFiles } from './skillArchive';
import type { ArchiveFile } from './skillArchive';

/**
 * Installs, links and removes the skills of OpenHub's catalog. Runs on the extension host, so in
 * WSL, SSH and containers the files land where the agents run.
 *
 * One real copy per skill: `~/.agents/skills/<name>` (scope "All my projects") or
 * `<project>/.agents/skills/<name>` ("This project"). opencode (1 and 2) and Codex read those
 * folders themselves. Claude Code reads only `.claude/skills`, so each skill is linked there: a
 * directory junction on Windows (no admin rights needed), a symlink elsewhere, and a copy when
 * neither can be made (kept in step on update). Copilot and Direct BYOK get the skills from
 * OpenHub itself (`skillLoader.ts`).
 *
 * OpenHub writes down what it installed in its own manifest (`agent-setup.json` in the
 * extension's storage) and never changes or removes anything that is not in it.
 */

export interface InstallerEnv {
  /** The user's home on the extension host. */
  home: string;
  /** The open project, for scope "This project". */
  cwd?: string;
  platform: NodeJS.Platform;
  /** Claude Code's own folder (`CLAUDE_CONFIG_DIR`), when set. */
  claudeDir?: string;
  /** opencode's config folder (`XDG_CONFIG_HOME`/opencode), when set. */
  opencodeConfigDir?: string;
  /** The extension's storage folder, for the manifest. */
  storageDir: string;
  /** GitHub's `.tar.gz` of a commit. The tests hand in a local archive. */
  fetchArchive(repo: string, commit: string, signal?: AbortSignal): Promise<Uint8Array>;
}

export type LinkKind = 'symlink' | 'junction' | 'copy';

export interface ManifestSkill {
  id: string;
  kind: 'skill';
  scope: SetupScope;
  /** The project folder, for scope "project". */
  project?: string;
  name: string;
  folder: string;
  commit: string;
  checksum: string;
  /** Where Claude Code sees it, and how. */
  claude?: { path: string; kind: LinkKind };
  installedAt: number;
}

export interface ManifestServer {
  id: string;
  kind: 'mcp';
  scope: 'user';
  name: string;
  /** Where it was added: engine → file or how. */
  engines: Partial<Record<EngineId, string>>;
  installedAt: number;
}

export type ManifestItem = ManifestSkill | ManifestServer;

export interface Manifest {
  version: 1;
  items: ManifestItem[];
}

export const MANIFEST_FILE = 'agent-setup.json';

export class InstallError extends Error {
  constructor(
    message: string,
    readonly code: 'checksum' | 'exists' | 'download' | 'archive' | 'scope' | 'write',
  ) {
    super(message);
  }
}

/** The folders a scope uses. */
export function scopeDirs(env: Pick<InstallerEnv, 'home' | 'cwd' | 'claudeDir'>, scope: SetupScope): { skills: string; claude: string } {
  if (scope === 'project') {
    if (!env.cwd) throw new InstallError('Open a folder first: "This project" installs into its .agents/skills.', 'scope');
    return { skills: path.join(env.cwd, '.agents', 'skills'), claude: path.join(env.cwd, '.claude', 'skills') };
  }
  return { skills: path.join(env.home, '.agents', 'skills'), claude: path.join(env.claudeDir || path.join(env.home, '.claude'), 'skills') };
}

/** The `name:` of SKILL.md's front matter, which the folder must be called after. */
export function skillName(skillMd: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd.replace(/^\uFEFF/, ''));
  const m = fm && /^name:\s*["']?([^"'\r\n#]+?)["']?\s*$/m.exec(fm[1]);
  const name = m?.[1].trim();
  return name && /^[A-Za-z0-9][\w.-]{0,63}$/.test(name) ? name : undefined;
}

/** `description:` of SKILL.md's front matter (single line or folded). */
export function skillDescription(skillMd: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd.replace(/^\uFEFF/, ''));
  if (!fm) return undefined;
  const lines = fm[1].split(/\r?\n/);
  const at = lines.findIndex((l) => /^description:/.test(l));
  if (at < 0) return undefined;
  let value = lines[at].replace(/^description:\s*/, '');
  if (/^[>|][-+]?\s*$/.test(value)) {
    const more: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (!/^\s+/.test(l)) break;
      more.push(l.trim());
    }
    value = more.join(' ');
  }
  return value.replace(/^["']|["']$/g, '').trim() || undefined;
}

const exists = (p: string) =>
  fs.lstat(p).then(
    () => true,
    () => false,
  );

/** Is `p` a link (symlink or junction) that points at `target`? */
async function linksTo(p: string, target: string): Promise<boolean> {
  try {
    const st = await fs.lstat(p);
    if (!st.isSymbolicLink()) return false;
    const to = path.resolve(path.dirname(p), await fs.readlink(p));
    return path.resolve(to).toLowerCase() === path.resolve(target).toLowerCase() || (await fs.realpath(p)) === (await fs.realpath(target));
  } catch {
    return false;
  }
}

/**
 * Make `link` show the folder `target`: a junction on Windows, a symlink elsewhere, and a copy of
 * the files when the system refuses both. Returns what it made.
 */
export async function linkFolder(target: string, link: string, platform: NodeJS.Platform, files?: readonly ArchiveFile[], attempt: (kind: LinkKind) => Promise<void> = (kind) => fs.symlink(target, link, kind === 'junction' ? 'junction' : 'dir')): Promise<LinkKind> {
  await fs.mkdir(path.dirname(link), { recursive: true });
  const first: LinkKind = platform === 'win32' ? 'junction' : 'symlink';
  try {
    await attempt(first);
    return first;
  } catch {
    // A file system without links (some network shares, FAT), or a policy that forbids them.
    await writeFiles(link, files ?? (await readFolder(target)), platform);
    return 'copy';
  }
}

async function writeFiles(dir: string, files: readonly ArchiveFile[], platform: NodeJS.Platform): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  for (const f of files) {
    const to = path.join(dir, ...f.path.split('/'));
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.writeFile(to, f.data, platform !== 'win32' && f.executable ? { mode: 0o755 } : undefined);
  }
}

/** Remove a link (symlink or junction) or, for a copy OpenHub made, the folder. Never follows a link into its target. */
async function removeLinkOrCopy(p: string, kind: LinkKind): Promise<void> {
  const st = await fs.lstat(p).catch(() => undefined);
  if (!st) return;
  if (st.isSymbolicLink()) {
    await fs.unlink(p).catch(() => fs.rmdir(p));
    return;
  }
  if (kind === 'copy' && st.isDirectory()) await fs.rm(p, { recursive: true, force: true });
}

export class SkillInstaller {
  private archives = new Map<string, Promise<Uint8Array>>();

  constructor(readonly env: InstallerEnv) {}

  /* --------------------------------------------------------------- manifest */

  private get manifestPath(): string {
    return path.join(this.env.storageDir, MANIFEST_FILE);
  }

  async manifest(): Promise<Manifest> {
    try {
      const m = JSON.parse(await fs.readFile(this.manifestPath, 'utf8')) as Manifest;
      return m && Array.isArray(m.items) ? { version: 1, items: m.items.filter((i) => i && typeof i.id === 'string') } : { version: 1, items: [] };
    } catch {
      return { version: 1, items: [] };
    }
  }

  private writing: Promise<unknown> = Promise.resolve();

  /** Change the manifest; one change at a time, written through a temporary file. */
  async updateManifest(change: (m: Manifest) => void): Promise<void> {
    const run = this.writing.then(async () => {
      const m = await this.manifest();
      change(m);
      await fs.mkdir(this.env.storageDir, { recursive: true });
      const tmp = `${this.manifestPath}.${randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(m, null, 2), 'utf8');
      await fs.rename(tmp, this.manifestPath);
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  /** The skills installed for a scope; for "project", only this project's. */
  async skills(scope?: SetupScope): Promise<ManifestSkill[]> {
    const items = (await this.manifest()).items.filter((i): i is ManifestSkill => i.kind === 'skill');
    return items.filter((i) => (scope ? i.scope === scope : true) && (i.scope === 'user' || (this.env.cwd && i.project && path.resolve(i.project) === path.resolve(this.env.cwd))));
  }

  /* --------------------------------------------------------------- install */

  private archive(repo: string, commit: string, signal?: AbortSignal): Promise<Uint8Array> {
    const key = `${repo}@${commit}`;
    let p = this.archives.get(key);
    if (!p) {
      p = this.env.fetchArchive(repo, commit, signal);
      this.archives.set(key, p);
      p.catch(() => this.archives.delete(key));
    }
    return p;
  }

  /** Forget the downloads of this run (they can be large). */
  clearCache(): void {
    this.archives.clear();
  }

  /**
   * The files of a catalog skill, downloaded and checked against the pin. Throws when the
   * checksum differs: then nothing is written.
   */
  async fetchSkill(entry: CatalogEntry, signal?: AbortSignal): Promise<ArchiveFile[]> {
    const s = entry.source;
    if (!s.repo || !s.path || !s.commit || !s.checksum) throw new InstallError(`${entry.name} has no pin in this OpenHub.`, 'archive');
    let gz: Uint8Array;
    try {
      gz = await this.archive(s.repo, s.commit, signal);
    } catch (err) {
      throw new InstallError(`Could not download ${s.repo}: ${err instanceof Error ? err.message : String(err)}`, 'download');
    }
    let files: ArchiveFile[];
    try {
      files = skillFiles(readTarGz(gz), { path: s.path, licenceFiles: s.licenceFiles });
    } catch (err) {
      throw new InstallError(`The download of ${s.repo} could not be read: ${err instanceof Error ? err.message : String(err)}`, 'archive');
    }
    const sum = folderChecksum(files);
    if (sum !== s.checksum) throw new InstallError(`${entry.name}'s files do not match the pinned checksum, so nothing was installed. The download may be damaged, or the repository's history was changed.`, 'checksum');
    return files;
  }

  /**
   * Install checked files into the scope's folder, link them for Claude Code when `claude` is
   * set, and record them. A folder of that name that OpenHub did not install is left alone.
   */
  async install(entry: CatalogEntry, files: readonly ArchiveFile[], scope: SetupScope, options: { claude: boolean }): Promise<ManifestSkill> {
    const dirs = scopeDirs(this.env, scope);
    const md = files.find((f) => f.path === 'SKILL.md');
    const name = (md && skillName(new TextDecoder().decode(md.data))) || entry.name;
    const folder = path.join(dirs.skills, name);
    const mine = (await this.skills(scope)).find((i) => i.id === entry.id || path.resolve(i.folder) === path.resolve(folder));
    if (!mine && (await exists(folder))) throw new InstallError(`There is already a skill called ${name} in ${dirs.skills}, installed by something else. OpenHub leaves it as it is.`, 'exists');

    // Write next to the target, then swap, so an agent never reads half a skill.
    await fs.mkdir(dirs.skills, { recursive: true });
    const tmp = path.join(dirs.skills, `.openhub-${name}-${randomBytes(4).toString('hex')}`);
    try {
      await writeFiles(tmp, files, this.env.platform);
      if (await exists(folder)) {
        const old = `${tmp}-old`;
        await fs.rename(folder, old);
        await fs.rename(tmp, folder);
        await fs.rm(old, { recursive: true, force: true });
      } else await fs.rename(tmp, folder);
    } catch (err) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      throw new InstallError(`Could not write ${folder}: ${err instanceof Error ? err.message : String(err)}`, 'write');
    }
    const installed = await dirChecksum(folder);
    if (installed !== entry.source.checksum) throw new InstallError(`${name} was written but reads back differently. Remove it and try again.`, 'write');

    let claude = mine?.claude;
    if (claude?.kind === 'copy') {
      // A copy is kept in step with the real folder.
      await removeLinkOrCopy(claude.path, 'copy');
      claude = { path: claude.path, kind: await linkFolder(folder, claude.path, this.env.platform, files, async () => Promise.reject(new Error('copy'))) };
    } else if (!claude && options.claude) claude = await this.linkClaude(folder, scope, files);

    const item: ManifestSkill = { id: entry.id, kind: 'skill', scope, project: scope === 'project' ? this.env.cwd : undefined, name, folder, commit: entry.source.commit ?? '', checksum: entry.source.checksum ?? installed, claude, installedAt: Date.now() };
    await this.updateManifest((m) => {
      m.items = m.items.filter((i) => !(i.kind === 'skill' && i.id === entry.id && i.scope === scope && (scope === 'user' || i.project === item.project)));
      m.items.push(item);
    });
    return item;
  }

  /** Link a skill folder into Claude Code's folder, unless something of that name is there already. */
  async linkClaude(folder: string, scope: SetupScope, files?: readonly ArchiveFile[]): Promise<{ path: string; kind: LinkKind } | undefined> {
    const link = path.join(scopeDirs(this.env, scope).claude, path.basename(folder));
    if (await linksTo(link, folder)) return { path: link, kind: this.env.platform === 'win32' ? 'junction' : 'symlink' };
    if (await exists(link)) return undefined;
    return { path: link, kind: await linkFolder(folder, link, this.env.platform, files) };
  }

  /**
   * "Link to Claude Code" for a skill OpenHub found but did not install: only a link (or copy)
   * is added, the skill itself is not touched. Recorded so Remove can take the link away again.
   */
  async linkFound(folder: string): Promise<LinkKind | undefined> {
    const scope: SetupScope = this.env.cwd && path.resolve(folder).startsWith(path.resolve(this.env.cwd) + path.sep) ? 'project' : 'user';
    const made = await this.linkClaude(folder, scope);
    return made?.kind;
  }

  /** Remove what OpenHub installed for this entry and scope: the folder and its Claude Code link. */
  async remove(id: string, scope: SetupScope): Promise<boolean> {
    const item = (await this.skills(scope)).find((i) => i.id === id);
    if (!item) return false;
    const dirs = scopeDirs(this.env, scope);
    // Only ever a folder directly inside the scope's skills folder.
    if (path.resolve(path.dirname(item.folder)) !== path.resolve(dirs.skills)) throw new InstallError(`${item.folder} is not in ${dirs.skills}; OpenHub leaves it alone.`, 'scope');
    if (item.claude) {
      if (item.claude.kind === 'copy' || (await linksTo(item.claude.path, item.folder))) await removeLinkOrCopy(item.claude.path, item.claude.kind);
    }
    await fs.rm(item.folder, { recursive: true, force: true });
    await this.updateManifest((m) => {
      m.items = m.items.filter((i) => i !== undefined && !(i.kind === 'skill' && i.id === id && i.scope === scope && (scope === 'user' || i.project === item.project)));
    });
    return true;
  }

  /** Whether an installed skill's folder still holds what was installed. */
  async intact(item: ManifestSkill): Promise<string | undefined> {
    if (!(await exists(path.join(item.folder, 'SKILL.md')))) return 'Its folder is gone or has no SKILL.md.';
    const sum = await dirChecksum(item.folder).catch(() => '');
    return sum === item.checksum ? undefined : 'Its files were changed after OpenHub installed it.';
  }

  /** Does Claude Code see this folder (a link, a copy, or a folder of that name)? */
  async claudeSees(folder: string, scope: SetupScope): Promise<boolean> {
    return exists(path.join(scopeDirs(this.env, scope).claude, path.basename(folder), 'SKILL.md'));
  }

  /* ----------------------------------------------------- found on this computer */

  /**
   * Skills in the folders the engines read that OpenHub did not install. They are listed, never
   * changed. One row per folder; a link into another listed folder is not listed again.
   */
  async found(): Promise<FoundSkill[]> {
    const mine = new Set((await this.manifest()).items.flatMap((i) => (i.kind === 'skill' ? [path.resolve(i.folder), ...(i.claude ? [path.resolve(i.claude.path)] : [])] : [])));
    const home = this.env.home;
    const claudeHome = this.env.claudeDir || path.join(home, '.claude');
    const ocConfig = this.env.opencodeConfigDir || path.join(home, '.config', 'opencode');
    const places: { dir: string; where: string; engines: EngineId[] }[] = [
      { dir: path.join(home, '.agents', 'skills'), where: '~/.agents/skills', engines: ['opencode', 'codex'] },
      { dir: path.join(claudeHome, 'skills'), where: '~/.claude/skills', engines: ['claude-code', 'opencode'] },
      { dir: path.join(ocConfig, 'skills'), where: '~/.config/opencode/skills', engines: ['opencode'] },
      { dir: path.join(ocConfig, 'skill'), where: '~/.config/opencode/skill', engines: ['opencode'] },
    ];
    if (this.env.cwd) {
      places.push({ dir: path.join(this.env.cwd, '.agents', 'skills'), where: '.agents/skills', engines: ['opencode', 'codex'] });
      places.push({ dir: path.join(this.env.cwd, '.claude', 'skills'), where: '.claude/skills', engines: ['claude-code', 'opencode'] });
      places.push({ dir: path.join(this.env.cwd, '.opencode', 'skills'), where: '.opencode/skills', engines: ['opencode'] });
    }
    const out: FoundSkill[] = [];
    const real = new Map<string, FoundSkill>();
    for (const p of places) {
      const names = await fs.readdir(p.dir).catch(() => [] as string[]);
      for (const n of names.sort()) {
        if (n.startsWith('.')) continue;
        const folder = path.join(p.dir, n);
        if (mine.has(path.resolve(folder))) continue;
        if (!(await exists(path.join(folder, 'SKILL.md')))) continue;
        const target = await fs.realpath(folder).catch(() => folder);
        const seen = real.get(target);
        if (seen) {
          for (const e of p.engines) if (!seen.engines.includes(e)) seen.engines.push(e);
          continue;
        }
        const row: FoundSkill = { name: n, where: p.where, folder, engines: [...p.engines] };
        real.set(target, row);
        out.push(row);
      }
    }
    for (const row of out) {
      if (row.engines.includes('claude-code')) continue;
      const inAgents = row.where.endsWith('.agents/skills');
      if (!inAgents) continue;
      const scope: SetupScope = row.where.startsWith('~') ? 'user' : 'project';
      row.canLinkClaude = !(await exists(path.join(scopeDirs(this.env, scope).claude, row.name)));
    }
    return out;
  }
}
