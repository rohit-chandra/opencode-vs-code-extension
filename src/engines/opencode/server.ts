import { VAULT_SERVER } from '../../shared/vault';
import { ATTRIBUTION_INSTRUCTION, attributionMode } from '../../shared/gitAttribution';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { EngineContext } from '../../core/engine';
import { EngineError } from '../../core/engine';
import { signInVars } from '../../core/cleanEnv';
import { configVars } from '../../core/configVars';
import { findExecutable, killTree, runCapture, spawnCli } from '../../core/process';
import { opencodeV1Permission, opencodeV2Rules } from '../../shared/protectedFiles';
import type { OpencodeConnection } from './client';

export interface RunningServer {
  connection: OpencodeConnection;
  /** True when we spawned the process (and must stop it). */
  owned: boolean;
  version?: string;
  /** The program we started, when we started one. */
  exe?: string;
  /** Which API the server speaks: OpenCode 1 (`/session`, `/config/providers`) or OpenCode 2 (`/api/*`). */
  api: OpencodeApi;
  /** Started with OpenHub's saved-secrets tool server in its config (`OPENCODE_CONFIG_CONTENT`). */
  vault?: boolean;
  stop(): void;
  onExit(listener: (reason: string) => void): void;
}

export type OpencodeApi = 'v1' | 'v2';

/**
 * How long `opencode serve` gets to say where it listens. A warm start takes a second or two;
 * a cold one on a busy machine takes several times that. Giving up leaves the chat without an
 * engine until somebody presses "Try again", so the wait is generous, and the chat says when a
 * start is slow (`SLOW_START_MS`) instead of ending it early.
 */
export const START_TIMEOUT_MS = 120_000;
/** After this long the chat says that the start is taking longer than usual. */
export const SLOW_START_MS = 10_000;

export interface StartOptions {
  timeoutMs?: number;
  slowAfterMs?: number;
  /** Called once when the server has not come up after `slowAfterMs`. */
  onSlow?: () => void;
}

/** Start `opencode serve` for the workspace, or attach to a configured server. */
export async function startOpencodeServer(ctx: EngineContext, directory: string, options: StartOptions = {}): Promise<RunningServer> {
  const timeoutMs = options.timeoutMs ?? START_TIMEOUT_MS;
  const attachUrl = ctx.config<string>('opencode.serverUrl', '').trim();
  if (attachUrl) {
    const password = ctx.config<string>('opencode.serverPassword', '') || (ctx.env ?? process.env).OPENCODE_SERVER_PASSWORD || undefined;
    const connection: OpencodeConnection = { baseUrl: attachUrl, directory, password, username: (ctx.env ?? process.env).OPENCODE_SERVER_USERNAME };
    const { version, api } = await probe(connection);
    // Not ours: its environment and permission rules are whatever it was started with.
    ctx.safety?.external('opencode');
    ctx.safety?.noteProtection('opencode', { level: 'none', note: "OpenHub didn't start this opencode server, so its rules are its own", allowOnce: false });
    ctx.log.info(`Attached to opencode server ${attachUrl} (v${version ?? '?'}, ${api} API)`);
    return { connection, owned: false, version, api, stop: () => undefined, onExit: () => undefined };
  }

  const base = { ...(ctx.env ?? process.env) };
  const exe = await findExecutable('opencode', ctx.config<string>('opencode.path', ''), base);
  if (!exe) {
    throw new EngineError(
      'opencode is not installed (or not on PATH).',
      'Install it from https://opencode.ai (or `npm i -g @opencode/cli`; `npm i -g opencode-ai` for OpenCode 1), or set "opencodeHub.opencode.path". You can also switch to another engine with /engine.',
    );
  }
  // Without secrets that opencode does not sign in with (see `src/core/cleanEnv.ts`), and with the
  // rules that keep protected files from its file tools.
  const env = ctx.safety ? ctx.safety.env('opencode', base, { signIn: { ...(await configVars('opencode', base, directory)), ...signInVars('opencode', base) } }) : base;
  if (ctx.safety) await protectFiles(ctx, exe, directory, env);
  if (process.env.HANG_VARIANT !== 'noinstr' && attributionMode(ctx.config<string>('git.aiAttribution', 'off')) === 'off') await noAttribution(ctx, env);
  // Protect the local server: it can run tools in the workspace, so do not leave it open to other local processes.
  const password = randomBytes(24).toString('base64url');
  env.OPENCODE_SERVER_PASSWORD = password;
  env.OPENCODE_SERVER_USERNAME = 'opencode';
  env.OPENCODE_CLIENT = 'vscode-opencode-hub';
  // Saved secrets: OpenHub's tool server, added to the config opencode reads from the environment
  // (OpenCode 1 and 2 both read OPENCODE_CONFIG_CONTENT), only while a secret is saved.
  const vault = ctx.vaultServer?.('opencode');
  const config = vault ? withVaultServer(env.OPENCODE_CONFIG_CONTENT, vault) : undefined;
  if (config) env.OPENCODE_CONFIG_CONTENT = config;

  ctx.log.info(`Starting ${exe} serve in ${directory}`);
  const child = spawnCli(exe, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: directory, env });
  const exitListeners: ((reason: string) => void)[] = [];
  let exited = false;
  let stderrTail = '';

  const baseUrl = await new Promise<string>((resolve, reject) => {
    let out = '';
    let found = false;
    const slow = setTimeout(() => options.onSlow?.(), options.slowAfterMs ?? SLOW_START_MS);
    const timer = setTimeout(() => {
      killTree(child);
      reject(new EngineError(`opencode serve did not start within ${Math.round(timeoutMs / 1000)}s.`, stderrTail.trim().slice(-600) || 'Press "Try again". If it keeps happening, run `opencode serve` in a terminal to see what it is waiting for.'));
    }, timeoutMs);
    const clear = () => {
      clearTimeout(timer);
      clearTimeout(slow);
    };
    const onData = (chunk: Buffer) => {
      if (found) return; // keep draining the pipe, but stop buffering once the URL is known
      out += chunk.toString();
      const m = /listening on\s+(https?:\/\/[^\s]+)/i.exec(out);
      if (m) {
        found = true;
        out = '';
        clear();
        resolve(m[1]);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-4000);
      onData(chunk);
      for (const line of text.split(/\r?\n/)) if (line.trim() && !/OPENCODE_SERVER_PASSWORD/.test(line)) ctx.log.debug(`[opencode] ${line}`);
    });
    child.on('error', (err) => {
      clear();
      reject(new EngineError(`Failed to start opencode: ${err.message}`));
    });
    child.on('exit', (code, signal) => {
      exited = true;
      clear();
      const reason = `opencode serve exited (${signal ?? code})`;
      reject(new EngineError(reason, stderrTail.trim().slice(-600) || undefined));
      for (const l of exitListeners) l(reason);
    });
  });

  const connection: OpencodeConnection = { baseUrl, directory, username: 'opencode', password };
  let version: string | undefined;
  let api: OpencodeApi;
  try {
    ({ version, api } = await probe(connection));
  } catch (err) {
    killTree(child as ChildProcessWithoutNullStreams);
    throw err;
  }
  ctx.log.info(`opencode server ready at ${baseUrl} (v${version ?? '?'}, ${api} API)`);
  return {
    connection,
    owned: true,
    exe,
    version,
    api,
    vault: !!config,
    stop: () => {
      if (!exited) killTree(child as ChildProcessWithoutNullStreams);
    },
    onExit: (l) => exitListeners.push(l),
  };
}

/**
 * Make opencode ask before its file tools open a protected file; OpenHub answers those requests
 * (refused, unless the user allowed one read). OpenCode 1 merges `OPENCODE_PERMISSION` over the
 * user's own rules; OpenCode 2 reads more rules from `OPENCODE_CONFIG_CONTENT` (added to any the
 * user put there). The two refuse each other's format, so the version is asked first.
 */
async function protectFiles(ctx: EngineContext, exe: string, directory: string, env: NodeJS.ProcessEnv): Promise<void> {
  const safety = ctx.safety!;
  const patterns = safety.activePatterns();
  if (!patterns.length) {
    safety.noteProtection('opencode', { level: 'none', note: 'Protected files are switched off', allowOnce: false });
    return;
  }
  const res = await runCapture(exe, ['--version'], { env, timeoutMs: 15_000 }).catch(() => undefined);
  const major = majorOf((res?.stdout ?? '').trim().split(/\s+/).pop() ?? '');
  const paths = safety.paths(directory);
  try {
    if (major >= 2) {
      const own = env.OPENCODE_CONFIG_CONTENT ? (JSON.parse(env.OPENCODE_CONFIG_CONTENT) as Record<string, unknown>) : {};
      const rules = Array.isArray(own.permissions) ? own.permissions : [];
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...own, permissions: [...rules, ...opencodeV2Rules(patterns, paths)] });
    } else {
      const own = env.OPENCODE_PERMISSION ? (JSON.parse(env.OPENCODE_PERMISSION) as Record<string, Record<string, string> | string>) : {};
      const ours = opencodeV1Permission(patterns, paths);
      const merged: Record<string, unknown> = { ...own };
      for (const key of ['read', 'edit'] as const) merged[key] = typeof own[key] === 'object' ? { ...(own[key] as Record<string, string>), ...ours[key] } : ours[key];
      env.OPENCODE_PERMISSION = JSON.stringify(merged);
    }
    safety.noteProtection('opencode', { level: 'blocked', note: 'Its file tools are refused', allowOnce: true });
  } catch (err) {
    // The user's own value is not JSON: leave it, and say that nothing was added.
    ctx.log.warn(`Protected files: could not add opencode's rules (${err instanceof Error ? err.message : String(err)}).`);
    safety.noteProtection('opencode', { level: 'none', note: 'Your OPENCODE_CONFIG_CONTENT or OPENCODE_PERMISSION is not JSON, so no rules could be added', allowOnce: false });
  }
}

/**
 * No AI attribution on commits and pull requests (`opencodeHub.git.aiAttribution` off): opencode
 * has no setting for it, so it gets the instruction line as an instructions file (`instructions`
 * in the config it reads from `OPENCODE_CONFIG_CONTENT`, OpenCode 1 and 2), added to any the user
 * put there. The git hook (`Safety.env`) removes what it writes all the same.
 */
async function noAttribution(ctx: EngineContext, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const own = env.OPENCODE_CONFIG_CONTENT ? (JSON.parse(env.OPENCODE_CONFIG_CONTENT) as Record<string, unknown>) : {};
    const file = path.join(ctx.storageDir, 'openhub-instructions', 'no-ai-attribution.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const body = `${ATTRIBUTION_INSTRUCTION}\n`;
    if ((await fs.readFile(file, 'utf8').catch(() => '')) !== body) await fs.writeFile(file, body, 'utf8');
    const list = Array.isArray(own.instructions) ? own.instructions.filter((x) => x !== file) : [];
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...own, instructions: [...list, file] });
  } catch (err) {
    ctx.log.warn(`AI co-author: could not add the instruction to opencode's config (${err instanceof Error ? err.message : String(err)}). The git hook still removes the lines.`);
  }
}

/** JSON of a response, or undefined when it is something else (OpenCode 2 answers unknown routes with its web app). */
async function jsonOf(res: Response): Promise<Record<string, unknown> | undefined> {
  if (!res.ok || !/json/i.test(res.headers.get('content-type') ?? '')) return undefined;
  const j: unknown = await res.json().catch(() => undefined);
  return j && typeof j === 'object' ? (j as Record<string, unknown>) : undefined;
}

/** Wait for the server to answer, and find out which opencode it is. */
export async function probe(conn: OpencodeConnection): Promise<{ version: string | undefined; api: OpencodeApi }> {
  const headers: Record<string, string> = {};
  if (conn.password) headers.authorization = 'Basic ' + Buffer.from(`${conn.username ?? 'opencode'}:${conn.password}`).toString('base64');
  const base = conn.baseUrl.endsWith('/') ? conn.baseUrl : conn.baseUrl + '/';
  const get = (pathname: string) => fetch(new URL(pathname, base), { headers, signal: AbortSignal.timeout(3000) });
  let lastError = 'no response';
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      // OpenCode 2.
      const info = await get('api/info');
      if (info.status === 401) throw new EngineError('opencode server rejected the credentials (set opencodeHub.opencode.serverPassword).');
      const v2 = await jsonOf(info);
      if (typeof v2?.version === 'string') return { version: v2.version, api: majorOf(v2.version) >= 2 ? 'v2' : 'v1' };
      // OpenCode 1.
      const health = await get('global/health');
      if (health.status === 401) throw new EngineError('opencode server rejected the credentials (set opencodeHub.opencode.serverPassword).');
      const v1 = await jsonOf(health);
      if (v1) return { version: typeof v1.version === 'string' ? v1.version : undefined, api: 'v1' };
      // Older servers have no /global/health; a JSON answer from /config proves the server is up.
      if (await jsonOf(await get('config'))) return { version: undefined, api: 'v1' };
      lastError = `HTTP ${health.status}`;
    } catch (err) {
      if (err instanceof EngineError) throw err;
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new EngineError(`Could not reach the opencode server at ${conn.baseUrl}: ${lastError}`);
}

function majorOf(version: string): number {
  const n = Number.parseInt(version.replace(/^v/i, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

/** `OPENCODE_CONFIG_CONTENT` with the saved-secrets tool server added; undefined when the user's own content is not JSON. */
export function withVaultServer(content: string | undefined, vault: { command: string; args: string[]; env: Record<string, string> }): string | undefined {
  let config: Record<string, unknown> = {};
  if (content?.trim()) {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      config = parsed as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  const mcp = config.mcp && typeof config.mcp === 'object' ? (config.mcp as Record<string, unknown>) : {};
  return JSON.stringify({ ...config, mcp: { ...mcp, [VAULT_SERVER]: { type: 'local', command: [vault.command, ...vault.args], environment: vault.env, enabled: true } } });
}
