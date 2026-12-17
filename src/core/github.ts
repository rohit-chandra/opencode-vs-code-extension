import { errorMessage } from './engine';
import { findExecutable, runCapture } from './process';
import type { GithubItem, GithubRef } from '../shared/context';
import { GITHUB_COMMENTS, parseGithubRemote } from '../shared/context';

/**
 * Reads a GitHub issue or pull request for the chat, the way the user is already signed in:
 * the `gh` CLI first, then VS Code's own GitHub sign-in. Nothing else is asked, and nothing is
 * sent anywhere but GitHub's API, and only when the user added a GitHub link. No `vscode`.
 */
export interface GithubAccess {
  /** The project folder, for `#12` and the list of its issues (`git remote get-url origin`). */
  cwd?: string;
  /** VS Code's GitHub session: a token, or undefined. With `create`, VS Code may ask the user to sign in. */
  token(create: boolean): Promise<string | undefined>;
  /** Ask before signing in to GitHub in VS Code. */
  confirm(message: string, action: string): Promise<boolean>;
  /** The `gh` program; `null` to use none (the tests). Found on the PATH when undefined. */
  gh?: string | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class GithubError extends Error {}

type Json = Record<string, unknown>;

/** One API call made one way or the other. Resolves to undefined when this way cannot be used (not installed, not signed in). */
type Call = (path: string) => Promise<unknown>;

class NotSignedIn extends Error {}

function ghCall(gh: string, cwd: string | undefined, timeoutMs: number): Call {
  return async (path) => {
    const res = await runCapture(gh, ['api', '-H', 'Accept: application/vnd.github+json', path], { cwd, timeoutMs, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
    if (res.code === 0) return JSON.parse(res.stdout || 'null');
    const err = `${res.stderr}\n${res.stdout}`;
    if (/auth login|not logged in|no oauth token|authentication required|HTTP 401|Bad credentials/i.test(err)) throw new NotSignedIn(err.trim());
    if (/HTTP 404|Not Found/i.test(err)) throw new GithubError('not found');
    throw new Error(err.trim().split('\n')[0] || `gh exited with code ${res.code}`);
  };
}

function restCall(token: string, doFetch: typeof fetch, timeoutMs: number): Call {
  return async (path) => {
    const res = await doFetch(`https://api.github.com/${path.replace(/^\//, '')}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'OpenHub-VSCode' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) throw new NotSignedIn('GitHub did not accept the sign-in');
    if (res.status === 404) throw new GithubError('not found');
    if (!res.ok) throw new Error(`GitHub answered ${res.status} ${res.statusText}`);
    return res.json();
  };
}

/** The way to call GitHub's API, or a plain error that says what to do. */
async function connect(access: GithubAccess): Promise<Call[]> {
  const timeoutMs = access.timeoutMs ?? 20_000;
  const calls: Call[] = [];
  const gh = access.gh === null ? undefined : (access.gh ?? (await findExecutable('gh')));
  if (gh) calls.push(ghCall(gh, access.cwd, timeoutMs));
  const doFetch = access.fetch ?? fetch;
  let token = await access.token(false).catch(() => undefined);
  calls.push(async (path) => {
    if (!token) {
      const yes = await access.confirm(gh ? 'The GitHub CLI (gh) is not signed in. Sign in to GitHub in VS Code to read this issue or pull request?' : 'Sign in to GitHub in VS Code to read this issue or pull request? (Or install the GitHub CLI, gh, and run "gh auth login".)', 'Sign in');
      if (!yes) throw new GithubError('Not signed in to GitHub. Sign in with the GitHub CLI ("gh auth login") or in VS Code (Accounts menu), then try again.');
      token = await access.token(true).catch(() => undefined);
      if (!token) throw new GithubError('GitHub sign-in did not finish. Try again, or sign in with the GitHub CLI ("gh auth login").');
    }
    return restCall(token, doFetch, timeoutMs)(path);
  });
  return calls;
}

/** Runs the calls with the first way that works; a way that is not signed in hands over to the next. */
async function withGithub<T>(access: GithubAccess, run: (call: Call) => Promise<T>): Promise<T> {
  const ways = await connect(access);
  let last: unknown;
  for (const call of ways) {
    try {
      return await run(call);
    } catch (err) {
      if (err instanceof NotSignedIn) {
        last = err;
        continue;
      }
      throw err;
    }
  }
  throw last instanceof GithubError ? last : new GithubError('Not signed in to GitHub. Sign in with the GitHub CLI ("gh auth login") or in VS Code (Accounts menu), then try again.');
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const login = (v: unknown): string | undefined => str((v as Json | null)?.login);

/** The issue or pull request with its labels and latest comments. */
export async function readGithubItem(ref: GithubRef, access: GithubAccess): Promise<GithubItem> {
  const base = `repos/${ref.owner}/${ref.repo}`;
  try {
    return await withGithub(access, async (call) => {
      const issue = (await call(`${base}/issues/${ref.number}`)) as Json;
      const isPull = !!issue.pull_request;
      const count = typeof issue.comments === 'number' ? issue.comments : 0;
      let comments: Json[] = [];
      if (count > 0) {
        const lastPage = Math.ceil(count / GITHUB_COMMENTS);
        const page = (n: number) => call(`${base}/issues/${ref.number}/comments?per_page=${GITHUB_COMMENTS}&page=${n}`).then((r) => (Array.isArray(r) ? (r as Json[]) : []));
        comments = await page(lastPage);
        if (comments.length < GITHUB_COMMENTS && lastPage > 1) comments = [...(await page(lastPage - 1)), ...comments];
      }
      let pull: GithubItem['pull'];
      if (isPull) {
        const pr = (await call(`${base}/pulls/${ref.number}`).catch(() => undefined)) as Json | undefined;
        if (pr) pull = { head: str((pr.head as Json | undefined)?.ref), base: str((pr.base as Json | undefined)?.ref), merged: pr.merged === true, draft: pr.draft === true, additions: pr.additions as number, deletions: pr.deletions as number, changedFiles: pr.changed_files as number };
      }
      return {
        ref,
        kind: isPull ? 'pull' : 'issue',
        title: str(issue.title) ?? `#${ref.number}`,
        state: str(issue.state) ?? 'unknown',
        url: str(issue.html_url) ?? `https://github.com/${ref.owner}/${ref.repo}/${isPull ? 'pull' : 'issues'}/${ref.number}`,
        author: login(issue.user),
        labels: Array.isArray(issue.labels) ? issue.labels.map((l) => (typeof l === 'string' ? l : (str((l as Json).name) ?? ''))).filter(Boolean) : [],
        body: str(issue.body) ?? '',
        comments: comments.slice(-GITHUB_COMMENTS).map((c) => ({ author: login(c.user), at: str(c.created_at), body: str(c.body) ?? '' })),
        commentCount: count,
        pull,
      } satisfies GithubItem;
    });
  } catch (err) {
    if (err instanceof GithubError && err.message === 'not found') throw new GithubError(`GitHub has no issue or pull request #${ref.number} in ${ref.owner}/${ref.repo}, or the signed-in account cannot see it.`);
    if (err instanceof GithubError) throw err;
    throw new GithubError(`Could not read #${ref.number} from GitHub: ${errorMessage(err)}`);
  }
}

/** Open issues and pull requests of a repository, most recently updated first. */
export async function listGithubItems(repo: { owner: string; repo: string }, access: GithubAccess, limit = 30): Promise<{ number: number; title: string; pull: boolean; updated?: string }[]> {
  return withGithub(access, async (call) => {
    const list = await call(`repos/${repo.owner}/${repo.repo}/issues?state=open&sort=updated&per_page=${limit}`);
    return (Array.isArray(list) ? (list as Json[]) : []).map((i) => ({ number: Number(i.number), title: str(i.title) ?? '', pull: !!i.pull_request, updated: str(i.updated_at) }));
  });
}

/** The project's repository on GitHub, from its `origin` remote. */
export async function originRepo(cwd: string | undefined): Promise<{ owner: string; repo: string } | undefined> {
  if (!cwd) return undefined;
  const git = await findExecutable('git');
  if (!git) return undefined;
  const res = await runCapture(git, ['remote', 'get-url', 'origin'], { cwd, timeoutMs: 5_000 });
  return res.code === 0 ? parseGithubRemote(res.stdout.trim()) : undefined;
}

/** Whether the `gh` CLI can be used without asking anyone (installed and signed in). */
export async function ghSignedIn(gh?: string | null): Promise<boolean> {
  const exe = gh === null ? undefined : (gh ?? (await findExecutable('gh')));
  if (!exe) return false;
  const res = await runCapture(exe, ['auth', 'status'], { timeoutMs: 5_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  return res.code === 0;
}
