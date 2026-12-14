import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/**
 * The extension's ID until v0.20.0. VS Code keeps an extension's files under a folder named
 * after its ID, so the rename to `rohit-chandra.openhub` would otherwise start every user with
 * an empty session store.
 */
export const LEGACY_EXTENSION_ID = 'rohit-chandra.opencode-hub';

/**
 * Copies the files the old extension ID left in global storage (the local sessions of Claude
 * Code, Codex, Copilot and Direct BYOK) into the new folder, once. Does nothing when the new
 * folder already holds files, so it never overwrites anything, and leaves the old folder in
 * place. Returns whether it copied.
 */
export async function migrateLegacyStorage(storageDir: string, legacyId = LEGACY_EXTENSION_ID): Promise<boolean> {
  const legacyDir = path.join(path.dirname(storageDir), legacyId);
  if (path.resolve(legacyDir) === path.resolve(storageDir)) return false;
  if (!(await hasEntries(legacyDir))) return false;
  if (await hasEntries(storageDir)) return false;
  await fs.mkdir(storageDir, { recursive: true });
  await fs.cp(legacyDir, storageDir, { recursive: true, force: false, errorOnExist: false });
  return true;
}

async function hasEntries(dir: string): Promise<boolean> {
  try {
    return (await fs.readdir(dir)).length > 0;
  } catch {
    return false;
  }
}
