import { MAX_ARCHIVE_BYTES } from './skillArchive';

/**
 * The one request agent setup makes: GitHub's archive of a pinned commit, on the user's click
 * (Install selected, Update). Nothing else is sent: no account, no token, no information about
 * the user or the project, only the public repository and commit from the shipped catalog. The
 * bytes are checked against the pinned checksum before anything is written (`skillInstaller.ts`).
 * Like the speech model download of OpenHub Voice, it is listed in the privacy rules (CLAUDE.md,
 * `test/unit/privacy.test.ts`).
 */
export async function downloadArchive(repo: string, commit: string, signal?: AbortSignal): Promise<Uint8Array> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`Not a pinned GitHub source: ${repo}@${commit}`);
  const res = await fetch(`https://codeload.github.com/${repo}/tar.gz/${commit}`, { signal, redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`GitHub answered ${res.status} for ${repo} at ${commit.slice(0, 7)}.`);
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > MAX_ARCHIVE_BYTES) throw new Error(`The archive of ${repo} is larger than OpenHub accepts.`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_ARCHIVE_BYTES) {
      await reader.cancel();
      throw new Error(`The archive of ${repo} is larger than OpenHub accepts.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
