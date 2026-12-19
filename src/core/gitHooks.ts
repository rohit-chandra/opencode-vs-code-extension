import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AI_LINE_PATTERNS, inWorkspace, parseRemovedLog, posixPattern, usablePatterns } from '../shared/gitAttribution';
import type { RemovedLine } from '../shared/gitAttribution';

/**
 * The git hooks that keep AI attribution out of commits an agent makes from OpenHub
 * (`opencodeHub.git.aiAttribution` off). They live in OpenHub's own storage, never in a repository,
 * and only the environment of the processes OpenHub starts for an engine points git at them
 * (`gitHookEnv`, applied by `Safety.env`): commits the user makes in a terminal are untouched.
 *
 * The folder holds a script for every standard hook name but four (see `GIT_HOOK_NAMES`). `commit-msg` removes the AI lines
 * (the patterns of `src/shared/gitAttribution.ts`, in `ai-lines.txt`) and `post-commit` notes the
 * commit's hash in the log; every script then hands over to the repository's own hook, found
 * where git would have looked without OpenHub: `core.hooksPath` of the repository, else of the
 * user, else of the system, else `<git common dir>/hooks`. Arguments, stdin and the exit code
 * pass through. The scripts are POSIX sh (Git for Windows runs hooks in its own sh) and use only
 * git, grep, awk, cksum and date.
 */

/**
 * The hooks git runs from `core.hooksPath` (githooks(5)), each handed over to the repository's own.
 * Left out on purpose: `reference-transaction` and `post-index-change`, which git runs for every ref
 * and index update, so a script there would start several git processes for each of the thousands
 * of updates an engine's own workspace snapshots make (opencode stalled under it); and
 * `push-to-checkout` and `proc-receive`, whose mere presence changes what git
 * does (a push to a checked-out branch with `updateInstead`, `receive.procReceiveRefs`), and
 * `fsmonitor-watchman`, which git runs from `core.fsmonitor`, not from the hooks folder.
 */
export const GIT_HOOK_NAMES = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-receive',
  'update',
  'post-receive',
  'post-update',
  'pre-auto-gc',
  'post-rewrite',
  'sendemail-validate',
  'p4-changelist',
  'p4-prepare-changelist',
  'p4-post-changelist',
  'p4-pre-submit',
] as const;

/** The hooks git writes to on stdin (githooks(5)). */
const STDIN_HOOKS = new Set<string>(['pre-push', 'pre-receive', 'post-receive', 'post-rewrite']);

/** Where the hooks' folders and their log are, under the extension's storage. */
export function hooksRoot(storageDir: string): string {
  return path.join(storageDir, 'git-hooks');
}

export function removedLogPath(storageDir: string): string {
  return path.join(hooksRoot(storageDir), 'removed.log');
}

/** A path as git and sh on every system take it: forward slashes (`C:/Users/…` on Windows). */
export function shPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** A value in single quotes for sh. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The pattern file `grep -E -i -f` reads: OpenHub's patterns, then the user's. Never an empty line. */
export function patternFile(extra: readonly unknown[] | undefined): string {
  return [...AI_LINE_PATTERNS, ...usablePatterns(extra).map(posixPattern)].filter((p) => p.trim()).join('\n') + '\n';
}

/** The sh script for one hook. `dir`: this folder; `root`: where the log is. */
export function hookScript(name: string, dir: string, root: string): string {
  const lines = [
    '#!/bin/sh',
    '# Written by OpenHub (opencodeHub.git.aiAttribution). Runs only for git commands an agent started',
    "# from OpenHub, then hands over to the repository's own hook. Safe to delete: OpenHub writes it again.",
    `hook_name=${shQuote(name)}`,
    `here=${shQuote(shPath(dir))}`,
    `root=${shQuote(shPath(root))}`,
  ];
  if (name === 'commit-msg') {
    lines.push(
      'msg=$1',
      'if [ -n "$msg" ] && [ -f "$msg" ] && [ -f "$here/ai-lines.txt" ] && LC_ALL=C grep -a -i -E -q -f "$here/ai-lines.txt" "$msg" 2>/dev/null; then',
      '  tmp="$msg.openhub.$$"',
      // Everything but the AI lines, without the blank lines they leave at the end.
      `  LC_ALL=C grep -a -v -i -E -f "$here/ai-lines.txt" "$msg" 2>/dev/null | LC_ALL=C awk '/^[ \\t\\r]*$/ { blank = blank $0 "\\n"; next } { printf "%s", blank; blank = ""; print }' > "$tmp" 2>/dev/null`,
      // A message with nothing left is kept as it was: git would refuse an empty one.
      '  if [ -s "$tmp" ]; then',
      '    top=$(git rev-parse --show-toplevel 2>/dev/null)',
      '    now=$(date +%s 2>/dev/null)',
      `    key=$(printf '%s' "$top" | cksum | awk '{ print $1 }')`,
      `    LC_ALL=C grep -a -i -E -f "$here/ai-lines.txt" "$msg" 2>/dev/null | LC_ALL=C awk -v now="$now" -v top="$top" '{ sub(/\\r$/, ""); printf "%s\\t%s\\t\\t%s\\n", now, top, $0 }' >> "$root/pending-$key" 2>/dev/null`,
      '    cat "$tmp" > "$msg"',
      '  fi',
      '  rm -f "$tmp"',
      'fi',
    );
  }
  if (name === 'post-commit') {
    lines.push(
      'top=$(git rev-parse --show-toplevel 2>/dev/null)',
      `key=$(printf '%s' "$top" | cksum | awk '{ print $1 }')`,
      'if [ -f "$root/pending-$key" ]; then',
      '  sha=$(git rev-parse --short HEAD 2>/dev/null)',
      `  LC_ALL=C awk -F '\\t' -v OFS='\\t' -v sha="$sha" '{ $3 = sha; print }' "$root/pending-$key" >> "$root/removed.log" 2>/dev/null`,
      '  rm -f "$root/pending-$key"',
      'fi',
    );
  }
  lines.push(
    // Where git would have looked without OpenHub.
    'real=$(git config --local --path --get core.hooksPath 2>/dev/null)',
    '[ -n "$real" ] || real=$(git config --global --path --get core.hooksPath 2>/dev/null)',
    '[ -n "$real" ] || real=$(git config --system --path --get core.hooksPath 2>/dev/null)',
    '[ -n "$real" ] || real="$(git rev-parse --git-common-dir 2>/dev/null)/hooks"',
    'case $real in',
    '  /* | [A-Za-z]:[\\\\/]* | \\\\*) ;;',
    '  *) top=$(git rev-parse --show-toplevel 2>/dev/null); [ -n "$top" ] && real="$top/$real" ;;',
    'esac',
    '[ "$real" = "$here" ] && exit 0',
    'if [ -f "$real/$hook_name" ] && [ -x "$real/$hook_name" ]; then',
    '  exec "$real/$hook_name" "$@"',
    'fi',
    // With no hook of its own to hand over to, read what git writes to stdin, so git never writes to a closed pipe.
    ...(STDIN_HOOKS.has(name) ? ['cat > /dev/null'] : []),
    'exit 0',
    '',
  );
  return lines.join('\n');
}

const written = new Map<string, string>();

/**
 * Write (when needed) the hooks folder for these user patterns and return it. One folder per set
 * of patterns, so two windows with different workspace settings do not overwrite each other.
 */
export function ensureHooks(storageDir: string, extra: readonly unknown[] | undefined): string {
  const root = hooksRoot(storageDir);
  const patterns = patternFile(extra);
  const stamp = createHash('sha256').update(patterns).update(shPath(root)).update(String(GIT_HOOK_NAMES.length)).update(hookScript('commit-msg', '', '')).digest('hex').slice(0, 12);
  const dir = path.join(root, stamp);
  if (written.get(dir) === stamp) return dir;
  fs.mkdirSync(dir, { recursive: true });
  const done = path.join(dir, '.complete');
  if (!fs.existsSync(done)) {
    fs.writeFileSync(path.join(dir, 'ai-lines.txt'), patterns, 'utf8');
    for (const name of GIT_HOOK_NAMES) fs.writeFileSync(path.join(dir, name), hookScript(name, dir, root), { encoding: 'utf8', mode: 0o755 });
    fs.writeFileSync(done, stamp, 'utf8');
  }
  written.set(dir, stamp);
  return dir;
}

/**
 * `env` with git pointed at `hooksDir` through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`
 * (git 2.31 and later), appended to any the environment already sets. Changes `env` in place.
 */
export function gitHookEnv(env: NodeJS.ProcessEnv, hooksDir: string): NodeJS.ProcessEnv {
  const raw = env.GIT_CONFIG_COUNT;
  const n = raw === undefined || raw === '' ? 0 : Number(raw);
  if (!Number.isInteger(n) || n < 0) return env;
  for (let i = 0; i < n; i++) if (env[`GIT_CONFIG_KEY_${i}`] === 'core.hooksPath' && env[`GIT_CONFIG_VALUE_${i}`] === shPath(hooksDir)) return env;
  env[`GIT_CONFIG_KEY_${n}`] = 'core.hooksPath';
  env[`GIT_CONFIG_VALUE_${n}`] = shPath(hooksDir);
  env.GIT_CONFIG_COUNT = String(n + 1);
  return env;
}

/** The lines the hooks removed, oldest first. Empty when there is no log. */
export function readRemoved(storageDir: string): RemovedLine[] {
  try {
    return parseRemovedLog(fs.readFileSync(removedLogPath(storageDir), 'utf8'));
  } catch {
    return [];
  }
}

/** How big the log is now: lines added after this size were removed since. */
export function removedLogSize(storageDir: string): number {
  try {
    return fs.statSync(removedLogPath(storageDir)).size;
  } catch {
    return 0;
  }
}

/** The lines added to the log after `offset` bytes. */
export function removedSince(storageDir: string, offset: number): RemovedLine[] {
  try {
    const buf = fs.readFileSync(removedLogPath(storageDir));
    return parseRemovedLog(buf.subarray(Math.min(offset, buf.length)).toString('utf8'));
  } catch {
    return [];
  }
}

const realPaths = new Map<string, string>();

/**
 * Whether a repository the hook logged (git's own spelling of its top-level) is the workspace folder or
 * inside it. The two can name one folder differently: a link on the way (macOS's /var is /private/var),
 * a Windows short name (RUNNER~1) or a drive in MSYS form (/c/...). Both sides are compared as written
 * and as the real path, each resolved once.
 */
export function repoInFolder(repo: string, folder: string | undefined): boolean {
  if (!folder) return false;
  const real = (p: string): string => {
    let r = realPaths.get(p);
    if (r === undefined) {
      try {
        r = fs.realpathSync.native(p);
      } catch {
        r = p;
      }
      if (realPaths.size > 200) realPaths.clear();
      realPaths.set(p, r);
    }
    return r;
  };
  if (inWorkspace(repo, folder)) return true;
  const repos = [repo, real(repo)];
  const folders = [folder, real(folder)];
  return repos.some((r) => folders.some((f) => inWorkspace(r, f)));
}
