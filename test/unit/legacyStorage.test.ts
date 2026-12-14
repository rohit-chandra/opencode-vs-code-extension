import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LEGACY_EXTENSION_ID, migrateLegacyStorage } from '../../src/core/legacyStorage';

describe('migrateLegacyStorage', () => {
  let root: string;
  let legacy: string;
  let current: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openhub-storage-'));
    legacy = path.join(root, LEGACY_EXTENSION_ID);
    current = path.join(root, 'rohit-chandra.openhub');
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('copies the old sessions into a new, empty folder and keeps the old ones', async () => {
    await fs.mkdir(path.join(legacy, 'sessions'), { recursive: true });
    await fs.writeFile(path.join(legacy, 'sessions', 'a.json'), '{"id":"a"}');
    expect(await migrateLegacyStorage(current)).toBe(true);
    expect(await fs.readFile(path.join(current, 'sessions', 'a.json'), 'utf8')).toBe('{"id":"a"}');
    expect(await fs.readFile(path.join(legacy, 'sessions', 'a.json'), 'utf8')).toBe('{"id":"a"}');
  });

  it('also fills a new folder that VS Code created but left empty', async () => {
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'x.json'), 'old');
    await fs.mkdir(current, { recursive: true });
    expect(await migrateLegacyStorage(current)).toBe(true);
    expect(await fs.readFile(path.join(current, 'x.json'), 'utf8')).toBe('old');
  });

  it('never touches a new folder that already holds files', async () => {
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'x.json'), 'old');
    await fs.mkdir(current, { recursive: true });
    await fs.writeFile(path.join(current, 'x.json'), 'new');
    expect(await migrateLegacyStorage(current)).toBe(false);
    expect(await fs.readFile(path.join(current, 'x.json'), 'utf8')).toBe('new');
  });

  it('does nothing when there is no old folder', async () => {
    expect(await migrateLegacyStorage(current)).toBe(false);
    await expect(fs.access(current)).rejects.toThrow();
  });
});
