import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';

/**
 * Reading a skill out of a repository archive, and the checksum that pins it.
 *
 * The catalog (`harnessCatalog.json`) pins every skill to a commit and to the checksum of its
 * folder at that commit. At install, OpenHub downloads GitHub's archive of that commit (the same
 * bytes `git archive` makes, `.gitattributes` export rules included), keeps only the skill's
 * folder and compares the checksum before anything is written. `scripts/catalog-pin.mjs` uses
 * this file to compute the pins, so both sides count the same way.
 *
 * Only plain files count and are kept. Links, devices and other entries in the archive are
 * dropped, and a path that would leave the folder is refused. Nothing in the archive is run.
 *
 * `scripts/catalog-pin.mjs` bundles this file with esbuild, so it must stay free of `vscode`.
 */

export interface ArchiveFile {
  /** Relative to the skill folder, with `/` separators. */
  path: string;
  data: Uint8Array;
  /** Executable bit from the archive (kept on install outside Windows). */
  executable: boolean;
}

/** Limits that keep a bad download from filling the disk or the memory. */
export const MAX_ARCHIVE_BYTES = 150 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 400 * 1024 * 1024;
export const MAX_FOLDER_BYTES = 60 * 1024 * 1024;

export interface TarEntry {
  name: string;
  type: string;
  mode: number;
  data: Uint8Array;
}

const decoder = new TextDecoder();

function str(buf: Uint8Array, start: number, len: number): string {
  let end = start;
  while (end < start + len && buf[end] !== 0) end++;
  return decoder.decode(buf.subarray(start, end));
}

function octal(buf: Uint8Array, start: number, len: number): number {
  // GNU base-256 for very large sizes: first byte has the high bit set.
  if (buf[start] & 0x80) {
    let n = 0;
    for (let i = start + 1; i < start + len; i++) n = n * 256 + buf[i];
    return n;
  }
  const s = str(buf, start, len).trim();
  return s ? parseInt(s, 8) : 0;
}

/** pax extended header records: "len key=value\n". */
function paxRecords(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const text = decoder.decode(data);
  let i = 0;
  while (i < text.length) {
    const sp = text.indexOf(' ', i);
    if (sp < 0) break;
    const len = parseInt(text.slice(i, sp), 10);
    if (!len || len <= 0) break;
    const rec = text.slice(sp + 1, i + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** A ustar / pax / GNU tar stream, as GitHub and `git archive` write it. */
export function parseTar(buf: Uint8Array): TarEntry[] {
  const out: TarEntry[] = [];
  let off = 0;
  let longName: string | undefined;
  let pax: Record<string, string> = {};
  let unpacked = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = str(header, 345, 155);
    let name = str(header, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    const mode = octal(header, 100, 8);
    const start = off + 512;
    if (start + size > buf.length) throw new Error('The archive is cut short.');
    const data = buf.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      pax = paxRecords(data);
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      longName = str(data, 0, data.length);
      continue;
    }
    if (pax.path) name = pax.path;
    else if (longName) name = longName;
    pax = {};
    longName = undefined;
    unpacked += size;
    if (unpacked > MAX_UNPACKED_BYTES) throw new Error('The archive is larger than OpenHub accepts.');
    out.push({ name, type: type === '\0' ? '0' : type, mode, data });
  }
  return out;
}

/** `.tar.gz` bytes to entries. */
export function readTarGz(gz: Uint8Array): TarEntry[] {
  if (gz.length > MAX_ARCHIVE_BYTES) throw new Error('The archive is larger than OpenHub accepts.');
  return parseTar(gunzipSync(gz, { maxOutputLength: MAX_UNPACKED_BYTES }));
}

/** A relative path that stays inside its folder, with `/` separators; undefined when it would not. */
export function safeRelative(rel: string): string | undefined {
  const parts = rel.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
  if (!parts.length || parts.some((p) => p === '..' || /[\0:]/.test(p))) return undefined;
  return parts.join('/');
}

/**
 * The files of one folder of the archive. GitHub's and `git archive --prefix`'s archives put
 * everything under one top folder (`repo-<sha>/`), which is dropped first. Only plain files.
 */
export function folderFiles(entries: TarEntry[], folder: string): ArchiveFile[] {
  const want = safeRelative(folder);
  if (!want) throw new Error(`Bad folder path: ${folder}`);
  const out: ArchiveFile[] = [];
  let total = 0;
  for (const e of entries) {
    if (e.type !== '0' && e.type !== '7') continue;
    const name = e.name.replace(/\\/g, '/');
    const slash = name.indexOf('/');
    if (slash < 0) continue;
    const inRepo = name.slice(slash + 1);
    if (!inRepo.startsWith(`${want}/`)) continue;
    const rel = safeRelative(inRepo.slice(want.length + 1));
    if (!rel) throw new Error(`The archive has a path that leaves the skill folder: ${inRepo}`);
    total += e.data.length;
    if (total > MAX_FOLDER_BYTES) throw new Error('The skill folder is larger than OpenHub accepts.');
    out.push({ path: rel, data: e.data, executable: (e.mode & 0o111) !== 0 });
  }
  return out;
}

/** A licence or notice file by name (LICENSE, LICENSE.txt, COPYING, NOTICE.md …). */
export const LICENCE_FILE = /^(LICEN[CS]E|COPYING|NOTICE)([.-][\w.-]+)?$/i;

/**
 * What OpenHub installs for one catalog entry: the plain files of its folder, plus the repository's
 * licence files named in `licenceFiles` (paths from the repository root) when the folder has no
 * file of that name, so the licence travels with the copy. The pin's checksum is over this set.
 */
export function skillFiles(entries: TarEntry[], source: { path: string; licenceFiles?: readonly string[]; exclude?: readonly string[] }): ArchiveFile[] {
  const skip = (source.exclude ?? []).map((x) => safeRelative(x)).filter((x): x is string => !!x);
  const files = folderFiles(entries, source.path).filter((f) => !skip.some((x) => f.path === x || f.path.startsWith(`${x}/`)));
  if (!files.some((f) => f.path === 'SKILL.md')) throw new Error(`There is no SKILL.md in ${source.path}.`);
  for (const lic of source.licenceFiles ?? []) {
    const want = safeRelative(lic);
    if (!want) continue;
    const base = want.split('/').pop() as string;
    if (files.some((f) => f.path === base)) continue;
    const e = entries.find((x) => (x.type === '0' || x.type === '7') && x.name.replace(/\\/g, '/').replace(/^[^/]*\//, '') === want);
    if (e) files.push({ path: base, data: e.data, executable: false });
  }
  return files;
}

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

/**
 * The folder's checksum: sha256 over the lines `relative-path NUL sha256(file) LF`, sorted by path
 * (code-unit order, `/` separators). Only the bytes of plain files count, not modes or dates.
 */
export function folderChecksum(files: readonly { path: string; data: Uint8Array }[]): string {
  const lines = files.map((f) => ({ p: f.path.replace(/\\/g, '/'), h: sha256(f.data) })).sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
  return `sha256:${sha256(lines.map((l) => `${l.p}\0${l.h}\n`).join(''))}`;
}

/** Plain files of a folder on disk, the same way the archive is read (links are left out). */
export async function readFolder(dir: string): Promise<ArchiveFile[]> {
  const out: ArchiveFile[] = [];
  const walk = async (rel: string): Promise<void> => {
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(r);
      else if (e.isFile()) {
        const full = path.join(dir, ...r.split('/'));
        const [data, st] = await Promise.all([fs.readFile(full), fs.stat(full)]);
        out.push({ path: r, data, executable: (st.mode & 0o111) !== 0 });
      }
    }
  };
  await walk('');
  return out;
}

/** The checksum of a folder on disk. */
export async function dirChecksum(dir: string): Promise<string> {
  return folderChecksum(await readFolder(dir));
}
