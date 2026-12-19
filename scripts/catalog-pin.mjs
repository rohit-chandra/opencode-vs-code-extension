#!/usr/bin/env node
// Pins the skills of OpenHub's catalog (src/core/harnessCatalog.json) to a commit and a checksum.
//
//   node scripts/catalog-pin.mjs [--work DIR] [--only id,id] [--summary FILE]   (npm run catalog:pin)
//
// For each repository in the catalog (one at a time), it makes a shallow, sparse clone of the
// default branch, runs `git archive` on the skill folders (the same bytes GitHub's archive of that
// commit holds, `.gitattributes` export rules included) and computes each folder's checksum with
// src/core/skillArchive.ts, the code the extension runs at install. An entry whose files changed
// gets the new commit, date, checksum and sizes; an entry whose files did not change keeps its
// pin, so a weekly run without changes changes nothing. Nothing from the repositories is run.
// It also counts what the secret check and the command guard flag in each folder (the checks the
// extension runs before it installs); the reviewer reads those lines, and the count is pinned with
// the files, so an install that finds more than the reviewed count holds the skill back.
//
// The catalog workflow (.github/workflows/catalog.yml) runs this weekly and opens a pull request
// with the changes for a person to review (docs/MAINTAINING.md, "Skills catalog").
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The extension's own code for reading archives, checksums and the checks before install.
const lib = path.join(mkdtempSync(path.join(os.tmpdir(), 'openhub-pin-lib-')), 'pin-lib.mjs');
await build({ stdin: { contents: "export * from './src/core/skillArchive';\nexport { checkSkillFiles } from './src/core/skillChecks';\n", resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', outfile: lib, logLevel: 'warning' });
const { LICENCE_FILE, folderChecksum, parseTar, skillFiles, checkSkillFiles } = await import(pathToFileURL(lib).href);
const file = path.join(root, 'src/core/harnessCatalog.json');
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const only = arg('--only')?.split(',');
const work = arg('--work') ?? mkdtempSync(path.join(os.tmpdir(), 'openhub-catalog-'));
const summaryFile = arg('--summary');
mkdirSync(work, { recursive: true });

const catalog = JSON.parse(readFileSync(file, 'utf8'));
const pinned = catalog.entries.filter((e) => e.kind === 'skill' && !e.install && e.source?.repo && (!only || only.includes(e.id)));
const byRepo = new Map();
for (const e of pinned) byRepo.set(e.source.repo, [...(byRepo.get(e.source.repo) ?? []), e]);

const git = (cwd, args, opts = {}) => execFileSync('git', args, { cwd, maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const changes = [];
const problems = [];

for (const [repo, entries] of byRepo) {
  const dir = path.join(work, repo.replace('/', '__'));
  rmSync(dir, { recursive: true, force: true });
  try {
    // Hooks never run on clone; no checkout of the whole tree, only the folders we pin.
    git(work, ['clone', '--quiet', '--depth', '1', '--filter=blob:none', '--no-checkout', `https://github.com/${repo}`, dir]);
    git(dir, ['sparse-checkout', 'set', '--no-cone', ...entries.map((e) => `/${e.source.path}/`)]);
    git(dir, ['checkout', '--quiet']);
    const commit = git(dir, ['rev-parse', 'HEAD']).toString().trim();
    const date = git(dir, ['show', '-s', '--format=%cs', 'HEAD']).toString().trim();
    const rootFiles = git(dir, ['ls-tree', '--name-only', 'HEAD']).toString().split('\n').filter(Boolean);
    const tar = git(dir, ['archive', '--format=tar', `--prefix=${repo.split('/')[1]}-${commit}/`, 'HEAD', '--', ...entries.map((e) => e.source.path), ...rootFiles.filter((f) => LICENCE_FILE.test(f))]);
    const archive = parseTar(new Uint8Array(tar));
    for (const e of entries) {
      try {
        const inFolder = archive.some((t) => new RegExp(`^[^/]+/${e.source.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+$`).test(t.name) && LICENCE_FILE.test(t.name.split('/').pop()));
        const licenceFiles = inFolder ? undefined : rootFiles.filter((f) => LICENCE_FILE.test(f));
        const exclude = e.source.exclude;
        const files = skillFiles(archive, { path: e.source.path, licenceFiles, exclude });
        const checksum = folderChecksum(files);
        const skill = files.find((f) => f.path === 'SKILL.md');
        const tokens = Math.round(skill.data.length / 4 / 10) * 10;
        const bytes = files.reduce((n, f) => n + f.data.length, 0);
        const flagged = checkSkillFiles(e.id, files);
        if (e.source.checksum === checksum && (e.source.findings ?? 0) === flagged.length) continue;
        changes.push({ id: e.id, repo, from: e.source.commit, to: commit, files: files.length, flagged });
        e.source = { repo: e.source.repo, path: e.source.path, commit, date, checksum, files: files.length, bytes, ...(licenceFiles?.length ? { licenceFiles } : {}), ...(exclude?.length ? { exclude } : {}), ...(flagged.length ? { findings: flagged.length } : {}) };
        e.tokens = tokens;
      } catch (err) {
        problems.push(`${e.id}: ${err.message}`);
      }
    }
  } catch (err) {
    problems.push(`${repo}: ${String(err.stderr || err.message).trim().split('\n').pop()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  process.stdout.write(`${repo}: ${entries.length} skill(s) checked\n`);
}

writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`);
const lines = [];
if (changes.length) {
  lines.push(`${changes.length} skill(s) changed upstream. Read each diff before merging (docs/MAINTAINING.md, "Skills catalog"):`, '');
  for (const c of changes) {
    lines.push(`- **${c.id}** (${c.repo}): ${!c.from ? `first pin at ${c.to}` : c.from === c.to ? 'same commit, checks counted again' : `https://github.com/${c.repo}/compare/${c.from}...${c.to}`} · ${c.files} files`);
    // What the checks before install will flag: read each line; it is pinned as reviewed.
    for (const f of c.flagged.slice(0, 15)) lines.push(`  - \`${f.file}:${f.line}\` ${f.what}`);
    if (c.flagged.length > 15) lines.push(`  - …and ${c.flagged.length - 15} more`);
  }
}
if (problems.length) lines.push('', 'Could not check:', ...problems.map((p) => `- ${p}`));
const summary = lines.join('\n');
if (summaryFile) writeFileSync(summaryFile, summary);
process.stdout.write(`${summary || 'No skill changed.'}\n`);
process.exitCode = problems.length && !changes.length && problems.length === pinned.length ? 1 : 0;
