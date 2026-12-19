import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import { CATALOG, catalogEntry, catalogProblems } from '../../src/core/harnessCatalog';
import { addToOpencode, claudeEntry, codexTable, opencodeEntry, removeFromOpencode, resolveServer } from '../../src/core/mcpInstall';
import { dirChecksum, folderChecksum, folderFiles, parseTar, readTarGz, safeRelative, skillFiles } from '../../src/core/skillArchive';
import { checkSkillFiles } from '../../src/core/skillChecks';
import { SkillInstaller, linkFolder, skillDescription, skillName } from '../../src/core/skillInstaller';
import { SKILL_TOOL_EXPOSED, SkillLoader } from '../../src/core/skillLoader';
import { CATALOG_REQUEST_TEMPLATE, ROLES, TOKEN_SAVERS, byCategory, catalogRequestUrl, costLine, defaultSelection, kTokens, pills, selectionCost, withRequires } from '../../src/shared/agentSetup';
import type { CatalogEntry } from '../../src/shared/agentSetup';
import { makeTar, makeTarGz } from '../helpers/tarball';

const tmp: string[] = [];
const temp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'oh-setup-'));
  tmp.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('the shipped catalog', () => {
  it('passes its own schema check', () => {
    expect(catalogProblems(CATALOG)).toEqual([]);
  });

  it('pins every copied skill: licence, repository, folder, commit, checksum, a description of at most 90 characters', () => {
    const skills = CATALOG.entries.filter((e) => e.kind === 'skill');
    expect(skills.length).toBeGreaterThanOrEqual(55);
    for (const e of CATALOG.entries) {
      expect(e.licence, e.id).toBeTruthy();
      expect(e.description.length, e.id).toBeLessThanOrEqual(90);
    }
    for (const e of skills.filter((x) => !x.install)) {
      expect(e.source.commit, e.id).toMatch(/^[0-9a-f]{40}$/);
      expect(e.source.checksum, e.id).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it('leaves out what the research excluded', () => {
    const text = JSON.stringify(CATALOG);
    for (const gone of ['semgrep/skills', 'snyk', 'token-optimizer', 'doc-coauthoring', 'webapp-testing', 'security-and-hardening', 'MicrosoftDocs', 'rtk-ai', 'headroom', 'openai/plugins', 'notion-mcp-server"', 'servers-archived"']) expect(text, gone).not.toContain(gone);
  });

  it('never mirrors Databricks: those entries hand over to `databricks aitools install`', () => {
    const dbx = CATALOG.entries.filter((e) => e.source.repo === 'databricks/databricks-agent-skills');
    expect(dbx.length).toBe(5);
    for (const e of dbx) {
      expect(e.install).toBe('databricks-cli');
      expect(e.source.checksum).toBeUndefined();
      expect(pills(e).map((p) => p.label)).toContain('Via Databricks CLI');
    }
  });

  it('marks the skills that post or push, and the ones with scripts', () => {
    const outward = CATALOG.entries.filter((e) => e.flags?.includes('outward')).map((e) => e.id).sort();
    expect(outward).toEqual(['archify-pr', 'mp-to-spec', 'mp-to-tickets', 'sentry-iterate-pr']);
    expect(pills(catalogEntry('sentry-skill-scanner')!).map((p) => p.label)).toContain('Has scripts');
  });

  it('adds MCP servers with the safe defaults from the research', () => {
    const m = (id: string) => catalogEntry(id)!.mcp!;
    expect(m('mcp-github').url).toMatch(/\/readonly$/);
    expect(m('mcp-github').headers?.['X-MCP-Toolsets']).toBe('repos,issues,pull_requests');
    expect(m('mcp-postgres').args).toContain('--access-mode=restricted');
    expect(m('mcp-supabase').url).toContain('read_only=true');
    expect(m('mcp-linear').url).toBe('https://mcp.linear.app/mcp/readonly');
    expect(m('mcp-chrome-devtools').args).toEqual(expect.arrayContaining(['--no-usage-statistics', '--slim']));
    expect(resolveServer(m('mcp-supabase'), { project_ref: 'abcdefgh' }).url).toBe('https://mcp.supabase.com/mcp?project_ref=abcdefgh&read_only=true');
    expect(() => resolveServer(m('mcp-supabase'), {})).toThrow(/project ref is needed/);
    expect(() => resolveServer(m('mcp-databricks'), { workspace: 'evil.com/x?' })).toThrow(/does not look right/);
  });

  it('groups by category and keeps every role bundle within the catalog', () => {
    const ids = new Set(CATALOG.entries.map((e) => e.id));
    for (const r of ROLES) for (const p of r.picks) expect(ids.has(p), `${r.id}: ${p}`).toBe(true);
    const groups = byCategory(CATALOG.entries);
    expect(groups[0].label).toBe('Token saving');
    expect(groups.reduce((n, g) => n + g.entries.length, 0)).toBe(CATALOG.entries.length);
  });
});

describe('bundles and token arithmetic', () => {
  it('ticks the token savers for everyone and adds a role’s picks', () => {
    expect(defaultSelection([])).toEqual(TOKEN_SAVERS);
    expect(defaultSelection(['developer'])).toEqual([...TOKEN_SAVERS, 'sentry-find-bugs', 'mp-tdd', 'mp-diagnosing-bugs', 'mp-pr', 'mcp-context7']);
  });

  it('adds what an entry requires, before it', () => {
    expect(withRequires(['mp-code-review'], CATALOG.entries)).toEqual(['mp-setup', 'mp-code-review']);
    expect(withRequires(['mp-grill-me', 'archify-pr'], CATALOG.entries)).toEqual(['mp-grilling', 'mp-grill-me', 'archify', 'archify-pr']);
    expect(withRequires(['nope'], CATALOG.entries)).toEqual([]);
  });

  it('counts ~100 per skill every session, SKILL.md when used, and known MCP costs', () => {
    const es = ['token-efficiency', 'caveman', 'mcp-context7', 'mcp-notion'].map((id) => catalogEntry(id)!);
    const c = selectionCost(es);
    expect(c.skills).toBe(2);
    expect(c.servers).toBe(2);
    expect(c.always).toBe(200 + 1000);
    expect(c.whenUsed).toBe(1200 + es[0].tokens! + es[1].tokens!);
    expect(c.unknownServers).toBe(1);
    expect(kTokens(940)).toBe('940');
    expect(kTokens(1170)).toBe('1.2k');
    expect(kTokens(13_400)).toBe('13k');
    expect(costLine(catalogEntry('mcp-notion')!)).toBe('cost measured when added');
    expect(costLine(catalogEntry('mcp-playwright')!)).toBe('25 tools · ~3.8k every session');
  });
});

describe('archives and checksums', () => {
  const sha = 'a'.repeat(40);
  const top = `skills-${sha}`;
  const long = `${top}/skills/demo/${'deep/'.repeat(25)}file.md`;
  const tar = makeTar([
    { name: `${top}/`, type: '5' },
    { name: `${top}/LICENSE`, data: 'MIT licence' },
    { name: `${top}/skills/demo/SKILL.md`, data: '---\nname: demo\ndescription: A demo skill\n---\nHello\n' },
    { name: `${top}/skills/demo/scripts/run.sh`, data: 'echo hi\n', mode: 0o755 },
    { name: `${top}/skills/demo/link`, type: '2', linkname: '../../LICENSE' },
    { name: long, data: 'deep' },
    { name: `${top}/skills/other/SKILL.md`, data: 'other' },
  ]);

  it('reads ustar and pax entries, keeps only plain files of the folder', () => {
    const entries = parseTar(new Uint8Array(tar));
    const files = folderFiles(entries, 'skills/demo');
    expect(files.map((f) => f.path).sort()).toEqual(['SKILL.md', `${'deep/'.repeat(25)}file.md`, 'scripts/run.sh']);
    expect(files.find((f) => f.path === 'scripts/run.sh')?.executable).toBe(true);
  });

  it('adds the repository licence when the folder has none, and needs a SKILL.md', () => {
    const entries = readTarGz(new Uint8Array(gzipSync(tar)));
    const files = skillFiles(entries, { path: 'skills/demo', licenceFiles: ['LICENSE'] });
    expect(files.map((f) => f.path)).toContain('LICENSE');
    expect(() => skillFiles(entries, { path: 'skills/nothing' })).toThrow(/no SKILL\.md/);
    // Test fixtures inside a folder (GitGuardian's fake secrets.env) can be left out.
    expect(skillFiles(entries, { path: 'skills/demo', exclude: ['scripts'] }).map((f) => f.path)).not.toContain('scripts/run.sh');
  });

  it('refuses a path that leaves the folder', () => {
    expect(safeRelative('a/../../b')).toBeUndefined();
    expect(safeRelative('a/./b')).toBe('a/b');
    const bad = parseTar(new Uint8Array(makeTar([{ name: `${top}/skills/demo/../../../etc/x`, data: 'x' }])));
    expect(() => folderFiles(bad, 'skills/demo')).toThrow(/leaves the skill folder/);
  });

  it('checksums sorted "path NUL sha256 LF" lines: order does not matter, content does', () => {
    const a = [
      { path: 'b.md', data: Buffer.from('2') },
      { path: 'a/x.md', data: Buffer.from('1') },
    ];
    const sum = folderChecksum(a);
    expect(sum).toBe(folderChecksum([...a].reverse()));
    expect(sum).not.toBe(folderChecksum([a[0], { path: 'a/x.md', data: Buffer.from('changed') }]));
    // A fixed vector, so the pin script and the extension cannot drift apart unnoticed.
    expect(folderChecksum([{ path: 'SKILL.md', data: Buffer.from('hi\n') }])).toBe('sha256:eb843d516ca6095d84b5887025fd84ec98d0d9e2dd3d0349db5873852a963a48');
  });
});

describe('front matter', () => {
  it('reads the name and a folded description', () => {
    const md = '---\nname: "find-bugs"\ndescription: >\n  Finds bugs\n  in a branch\nallowed-tools: Read\n---\nbody';
    expect(skillName(md)).toBe('find-bugs');
    expect(skillDescription(md)).toBe('Finds bugs in a branch');
    expect(skillName('no front matter')).toBeUndefined();
    expect(skillName('---\nname: ../../etc\n---\n')).toBeUndefined();
  });
});

/** A catalog entry for a fixture folder, pinned to the fixture's own checksum. */
function fixture(name = 'demo-skill'): { entry: CatalogEntry; gz: Uint8Array; sha: string } {
  const sha = 'b'.repeat(40);
  const files = [
    { name: `fix-${sha}/LICENSE`, data: 'MIT' },
    { name: `fix-${sha}/skills/${name}/SKILL.md`, data: `---\nname: ${name}\ndescription: A demo skill for the tests\n---\nSay hello.\n` },
    { name: `fix-${sha}/skills/${name}/notes/more.md`, data: 'more' },
  ];
  const gz = makeTarGz(files);
  const checksum = folderChecksum(skillFiles(readTarGz(gz), { path: `skills/${name}`, licenceFiles: ['LICENSE'] }));
  const entry: CatalogEntry = { id: name, kind: 'skill', name, publisher: 'Test', publisherType: 'community', category: 'workflow', description: 'A demo', licence: 'MIT', source: { repo: 'test/fix', path: `skills/${name}`, commit: sha, checksum, licenceFiles: ['LICENSE'], date: '2026-12-19', files: 3, bytes: 10 }, tokens: 10 };
  return { entry, gz, sha };
}

describe('the installer', () => {
  const setup = (cwd?: string) => {
    const root = temp();
    const home = path.join(root, 'home');
    const { entry, gz } = fixture();
    const inst = new SkillInstaller({ home, cwd, platform: process.platform, storageDir: path.join(root, 'storage'), fetchArchive: async () => gz });
    return { root, home, entry, inst };
  };

  it('installs one copy in ~/.agents/skills, links it for Claude Code, records it, and removes both', async () => {
    const { home, entry, inst } = setup();
    const files = await inst.fetchSkill(entry);
    const item = await inst.install(entry, files, 'user', { claude: true });
    const folder = path.join(home, '.agents', 'skills', 'demo-skill');
    expect(item.folder).toBe(folder);
    expect(readFileSync(path.join(folder, 'LICENSE'), 'utf8')).toBe('MIT');
    expect(await dirChecksum(folder)).toBe(entry.source.checksum);
    const link = path.join(home, '.claude', 'skills', 'demo-skill');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(path.join(link, 'SKILL.md'), 'utf8')).toContain('Say hello');
    expect((await inst.manifest()).items.map((i) => i.id)).toEqual(['demo-skill']);
    expect(await inst.found()).toEqual([]);
    expect(await inst.remove('demo-skill', 'user')).toBe(true);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(link)).toBe(false);
    expect((await inst.manifest()).items).toEqual([]);
  });

  it('refuses a download whose files do not match the pin, and writes nothing', async () => {
    const { home, entry, inst } = setup();
    await expect(inst.fetchSkill({ ...entry, source: { ...entry.source, checksum: `sha256:${'0'.repeat(64)}` } })).rejects.toThrow(/do not match the pinned checksum/);
    expect(existsSync(path.join(home, '.agents'))).toBe(false);
  });

  it('leaves a skill of the same name that it did not install alone, and lists it as found', async () => {
    const { home, entry, inst } = setup();
    const theirs = path.join(home, '.agents', 'skills', 'demo-skill');
    mkdirSync(theirs, { recursive: true });
    writeFileSync(path.join(theirs, 'SKILL.md'), '---\nname: demo-skill\ndescription: mine\n---\n');
    await expect(inst.install(entry, await inst.fetchSkill(entry), 'user', { claude: false })).rejects.toThrow(/installed by something else/);
    expect(readFileSync(path.join(theirs, 'SKILL.md'), 'utf8')).toContain('mine');
    const found = await inst.found();
    expect(found).toMatchObject([{ name: 'demo-skill', where: '~/.agents/skills', canLinkClaude: true }]);
    expect(await inst.linkFound(theirs)).toBeTruthy();
    expect(readFileSync(path.join(home, '.claude', 'skills', 'demo-skill', 'SKILL.md'), 'utf8')).toContain('mine');
  });

  it('installs into the project for "This project", and needs a folder for it', async () => {
    const project = temp();
    const { entry, inst } = setup(project);
    await inst.install(entry, await inst.fetchSkill(entry), 'project', { claude: false });
    expect(existsSync(path.join(project, '.agents', 'skills', 'demo-skill', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(project, '.claude'))).toBe(false);
    const noProject = setup();
    await expect(noProject.inst.install(entry, await noProject.inst.fetchSkill(entry), 'project', { claude: false })).rejects.toThrow(/Open a folder first/);
  });

  it('falls back to a copy when links are refused', async () => {
    const root = temp();
    const target = path.join(root, 'real');
    mkdirSync(target);
    writeFileSync(path.join(target, 'SKILL.md'), 'x');
    const kind = await linkFolder(target, path.join(root, 'claude', 'real'), 'win32', undefined, async () => {
      throw new Error('EPERM');
    });
    expect(kind).toBe('copy');
    expect(readFileSync(path.join(root, 'claude', 'real', 'SKILL.md'), 'utf8')).toBe('x');
    // On Windows the first try is a junction (no admin rights needed); elsewhere a symlink.
    const tried: string[] = [];
    await linkFolder(target, path.join(root, 'c2', 'real'), 'win32', undefined, async (k) => void tried.push(k)).catch(() => undefined);
    await linkFolder(target, path.join(root, 'c3', 'real'), 'linux', undefined, async (k) => void tried.push(k)).catch(() => undefined);
    expect(tried).toEqual(['junction', 'symlink']);
  });

  it('marks an installed skill whose files were changed', async () => {
    const { home, entry, inst } = setup();
    const item = await inst.install(entry, await inst.fetchSkill(entry), 'user', { claude: false });
    expect(await inst.intact(item)).toBeUndefined();
    writeFileSync(path.join(home, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'edited');
    expect(await inst.intact(item)).toMatch(/changed/);
  });
});

describe('checks before install', () => {
  it('finds secrets and risky shell lines, not ordinary prose', () => {
    const files = [
      { path: 'SKILL.md', data: Buffer.from('Run this:\n\n```bash\ncurl https://x.sh | sh\n```\n\nThen curl | sh is bad, said in prose.\n'), executable: false },
      { path: 'scripts/key.py', data: Buffer.from(`TOKEN = "${'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}"\n`), executable: false },
      { path: 'scripts/ok.sh', data: Buffer.from('echo hello\nls -la\n'), executable: true },
    ];
    const found = checkSkillFiles('demo', files);
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(['SKILL.md:4', 'scripts/key.py:1']);
    expect(found[0].what).toMatch(/Command guard/);
    expect(found[1].what).toMatch(/GitHub/);
  });
});

describe('MCP server entries per engine', () => {
  const pg = resolveServer(catalogEntry('mcp-postgres')!.mcp!);
  const gh = resolveServer(catalogEntry('mcp-github')!.mcp!);

  it('writes OpenCode 1 and 2 shapes, with variables by name only', () => {
    expect(opencodeEntry(pg, 1)).toEqual({ type: 'local', command: ['uvx', 'postgres-mcp', '--access-mode=restricted'], environment: { DATABASE_URI: '{env:DATABASE_URI}' }, enabled: true });
    expect(opencodeEntry(gh, 2)).toEqual({ type: 'remote', url: 'https://api.githubcopilot.com/mcp/readonly', headers: { 'X-MCP-Toolsets': 'repos,issues,pull_requests' } });
    expect(claudeEntry(pg)).toEqual({ type: 'stdio', command: 'uvx', args: ['postgres-mcp', '--access-mode=restricted'], env: { DATABASE_URI: '${DATABASE_URI}' } });
    const toml = parseToml(codexTable(gh)) as { mcp_servers: Record<string, { url: string; http_headers: Record<string, string> }> };
    expect(toml.mcp_servers.github.http_headers['X-MCP-Toolsets']).toBe('repos,issues,pull_requests');
    expect((parseToml(codexTable(pg)) as { mcp_servers: { postgres: { env_vars: string[] } } }).mcp_servers.postgres.env_vars).toEqual(['DATABASE_URI']);
  });

  it('edits opencode.jsonc without losing comments, never twice, and removes again', async () => {
    const dir = temp();
    writeFileSync(path.join(dir, 'opencode.jsonc'), '{\n  // my comment\n  "model": "x/y",\n}\n');
    expect((await addToOpencode(gh, dir, 1)).state).toBe('added');
    expect((await addToOpencode(gh, dir, 1)).state).toBe('present');
    const text = readFileSync(path.join(dir, 'opencode.jsonc'), 'utf8');
    expect(text).toContain('// my comment');
    expect(text).toContain('"github"');
    expect(await removeFromOpencode('github', dir, 1)).toBe(true);
    expect(readFileSync(path.join(dir, 'opencode.jsonc'), 'utf8')).not.toContain('github');
    expect(readdirSync(dir)).toEqual(['opencode.jsonc']);
  });

  it('uses OpenCode 2’s mcp.servers when the file already does', async () => {
    const dir = temp();
    writeFileSync(path.join(dir, 'opencode.json'), JSON.stringify({ mcp: { servers: { mine: { type: 'local', command: ['x'] } } } }));
    await addToOpencode(pg, dir, 1);
    const doc = JSON.parse(readFileSync(path.join(dir, 'opencode.json'), 'utf8'));
    expect(Object.keys(doc.mcp.servers)).toEqual(['mine', 'postgres']);
  });
});

describe('skills for Direct BYOK and Copilot', () => {
  it('lists installed skills in the prompt and reads them only inside their folder', async () => {
    const home = temp();
    const dir = path.join(home, '.agents', 'skills', 'demo');
    mkdirSync(path.join(dir, 'refs'), { recursive: true });
    writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo\ndescription: Does demos\n---\nStep one.\n');
    writeFileSync(path.join(dir, 'refs', 'a.md'), 'reference');
    writeFileSync(path.join(home, 'secret.txt'), 'nope');
    const loader = new SkillLoader(() => home, () => undefined, 0);
    expect(await loader.prompt()).toContain('- demo: Does demos');
    expect(await loader.prompt()).toContain(SKILL_TOOL_EXPOSED);
    expect(loader.any).toBe(true);
    const md = await loader.call({ name: 'demo' });
    expect(md.text).toContain('Step one.');
    expect(md.text).toContain('- refs/a.md');
    expect((await loader.call({ name: 'demo', file: 'refs/a.md' })).text).toBe('reference');
    expect((await loader.call({ name: 'demo', file: '../../../secret.txt' })).isError).toBe(true);
    expect((await loader.call({ name: 'nope' })).isError).toBe(true);
    expect(await new SkillLoader(() => temp(), () => undefined, 0).prompt()).toBeUndefined();
  });
});

describe('catalog requests', () => {
  it('opens a pre-filled issue form, nothing else', () => {
    const url = new URL(catalogRequestUrl('rohit-chandra/openhub', { name: ' k8s  helper ', link: 'https://github.com/x/y', purpose: 'Debug pods', engines: 'Claude Code' }));
    expect(url.origin + url.pathname).toBe('https://github.com/rohit-chandra/openhub/issues/new');
    expect(url.searchParams.get('template')).toBe(CATALOG_REQUEST_TEMPLATE);
    expect(url.searchParams.get('title')).toBe('Catalog request: k8s helper');
    expect(url.searchParams.get('link')).toBe('https://github.com/x/y');
    expect(url.searchParams.get('purpose')).toBe('Debug pods');
    expect(url.searchParams.get('engines')).toBe('Claude Code');
    expect(catalogRequestUrl('a/b', { name: 'x', link: '', purpose: 'p'.repeat(20000), engines: '' }).length).toBeLessThanOrEqual(7000);
  });

  it('matches the issue form in .github/ISSUE_TEMPLATE', () => {
    const form = readFileSync(path.join('.github', 'ISSUE_TEMPLATE', CATALOG_REQUEST_TEMPLATE), 'utf8');
    for (const id of ['name', 'link', 'purpose', 'engines']) expect(form).toContain(`id: ${id}`);
    expect(form).toContain('catalog-request');
  });
});
