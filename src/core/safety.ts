import * as os from 'node:os';
import type { CommandDanger, GuardOptions } from '../shared/commandGuard';
import { checkCommand, commandOf } from '../shared/commandGuard';
import { DEFAULT_PROTECTED, normalizePath, protectedArg } from '../shared/protectedFiles';
import type { EngineProtection, PathContext } from '../shared/protectedFiles';
import type { EngineId } from '../shared/types';
import { cleanEnv } from './cleanEnv';
import type { KeptVar, RemovedVar } from './cleanEnv';
import type { Logger } from './engine';
import { attributionMode } from '../shared/gitAttribution';
import type { AttributionMode } from '../shared/gitAttribution';
import { ensureHooks, gitHookEnv } from './gitHooks';

/** Workspace-scoped storage (VS Code's `workspaceState`), so the allow list is per project and never committed. */
export interface SafetyStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): unknown;
}

export interface SafetyHost {
  log: Logger;
  config<T>(key: string, fallback: T): T;
  state: SafetyStore;
  cwd(): string | undefined;
  /** The user's home folder (defaults to the OS's). */
  home?: string;
  /**
   * The extension's own storage: the git hooks that keep AI attribution out of an agent's commits
   * are written there (`src/core/gitHooks.ts`). Without it no hook is set.
   */
  storageDir?: string;
}

/** What an engine was started without, for the notice at the top of a session. */
export interface EnvReport {
  engine: EngineId;
  removed: RemovedVar[];
  kept: KeptVar[];
  /** OpenHub attached to a server it did not start, so nothing could be removed. */
  external?: boolean;
  /** Changes when the removed list does: a new notice. */
  signature: string;
}

const ALLOWED_KEY = 'environment.allowed';

/**
 * The safety settings in one place, shared by the engines (through `EngineContext.safety`) and
 * the chat controller: the clean environment and its allow list, protected files and the
 * one-time passes the user gave for them, and the command guard's options.
 */
export class Safety {
  private reports = new Map<EngineId, EnvReport>();
  private listeners: ((report: EnvReport) => void)[] = [];
  /** "Allow once" for a protected file: session → normalised paths that may be opened once. */
  private passes = new Map<string, Set<string>>();

  constructor(private readonly host: SafetyHost) {}

  get home(): string {
    return this.host.home ?? os.homedir();
  }

  /* ------------------------------------------------------------ environment */

  envEnabled(): boolean {
    return this.host.config<boolean>('environment.clean', true) !== false;
  }

  allowed(): string[] {
    const list = this.host.state.get<string[]>(ALLOWED_KEY);
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  }

  async allow(name: string): Promise<void> {
    const list = this.allowed();
    if (list.some((n) => n.toUpperCase() === name.toUpperCase())) return;
    await this.host.state.update(ALLOWED_KEY, [...list, name]);
  }

  async disallow(name: string): Promise<void> {
    await this.host.state.update(ALLOWED_KEY, this.allowed().filter((n) => n.toUpperCase() !== name.toUpperCase()));
  }

  /**
   * The environment to start `engine`'s process with. `signIn`: the variables it signs in with
   * (kept, and named on the notice); `explicit`: names the caller set on purpose. `quiet`: a
   * helper process (an MCP server, a version check) that does not change the notice.
   */
  env(engine: EngineId, env: NodeJS.ProcessEnv, options: { signIn?: Record<string, string>; explicit?: string[]; quiet?: boolean } = {}): NodeJS.ProcessEnv {
    if (!this.envEnabled()) {
      if (!options.quiet) this.record({ engine, removed: [], kept: [], signature: '' });
      return this.withGitHooks(withSkillEnv({ ...env }));
    }
    const result = cleanEnv(env, { signIn: options.signIn, allowed: this.allowed(), explicit: options.explicit });
    if (!options.quiet) this.record({ engine, removed: result.removed, kept: result.kept, signature: result.removed.map((r) => r.name).join(',') });
    return this.withGitHooks(withSkillEnv(result.env));
  }

  /* ------------------------------------------------------- AI attribution */

  /** `opencodeHub.git.aiAttribution`: off (the default) keeps AI lines out of an agent's commits and pull requests. */
  attribution(): AttributionMode {
    return attributionMode(this.host.config<string>('git.aiAttribution', 'off'));
  }

  attributionPatterns(): string[] {
    const list = this.host.config<unknown>('git.attributionPatterns', []);
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  }

  /**
   * With attribution off, git in this process (and every process it starts) runs OpenHub's hooks,
   * which remove AI lines from commit messages and then run the repository's own hooks.
   */
  private withGitHooks(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (this.attribution() !== 'off' || !this.host.storageDir) return env;
    try {
      return gitHookEnv(env, ensureHooks(this.host.storageDir, this.attributionPatterns()));
    } catch (err) {
      this.host.log.warn(`Could not write the git hooks that remove AI co-author lines: ${err instanceof Error ? err.message : String(err)}`);
      return env;
    }
  }

  /** OpenHub uses a server it did not start (opencode's server URL setting): nothing could be removed. */
  external(engine: EngineId): void {
    if (this.envEnabled()) this.record({ engine, removed: [], kept: [], external: true, signature: 'external' });
  }

  report(engine: EngineId): EnvReport | undefined {
    return this.reports.get(engine);
  }

  onReport(listener: (report: EnvReport) => void): () => void {
    this.listeners.push(listener);
    return () => (this.listeners = this.listeners.filter((l) => l !== listener));
  }

  private record(report: EnvReport): void {
    const before = this.reports.get(report.engine);
    this.reports.set(report.engine, report);
    if (before && before.signature === report.signature && before.kept.length === report.kept.length) return;
    if (report.removed.length) this.host.log.info(`${report.engine}: started without ${report.removed.map((r) => r.name).join(', ')} (opencodeHub.environment.clean).`);
    for (const l of this.listeners) l(report);
  }

  /* ---------------------------------------------------------- protected files */

  protectedEnabled(): boolean {
    return this.host.config<boolean>('protectedFiles.enabled', true) !== false;
  }

  protectedPatterns(): string[] {
    const list = this.host.config<string[] | undefined>('protectedFiles.patterns', undefined);
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()) : [...DEFAULT_PROTECTED];
  }

  /** The patterns in force: none when protection is off. */
  activePatterns(): string[] {
    return this.protectedEnabled() ? this.protectedPatterns() : [];
  }

  paths(directory?: string): PathContext {
    return { cwd: directory ?? this.host.cwd(), home: this.home };
  }

  private noted = new Map<EngineId, EngineProtection>();

  /** What an engine found when it set its rules up (opencode: its own server or one it attached to). */
  noteProtection(engine: EngineId, protection: EngineProtection): void {
    this.noted.set(engine, protection);
  }

  /** How each engine keeps protected files from its agent, as the panel says it. */
  protection(engine: EngineId): EngineProtection {
    if (!this.protectedEnabled()) return { level: 'none', note: 'Switched off', allowOnce: false };
    if (!this.protectedPatterns().length) return { level: 'none', note: 'No patterns', allowOnce: false };
    switch (engine) {
      case 'claude-code':
        return { level: 'blocked', note: 'Its file tools are refused', allowOnce: false };
      case 'opencode':
        return this.noted.get('opencode') ?? { level: 'blocked', note: 'Its file tools are refused', allowOnce: true };
      case 'vscode-lm':
      case 'direct':
        return { level: 'blocked', note: 'Through MCP tools, refused', allowOnce: true };
      case 'codex':
        return { level: 'none', note: "Codex doesn't ask OpenHub. Keep its sandbox on.", allowOnce: false };
    }
  }

  /** The user allowed one read of `file` in `sessionId` ("Allow once" on the card). */
  grant(sessionId: string, file: string): void {
    const set = this.passes.get(sessionId) ?? new Set<string>();
    set.add(normalizePath(file, this.host.cwd()).toLowerCase());
    this.passes.set(sessionId, set);
  }

  /** Use up a pass for `file`; true when there was one. */
  take(sessionId: string, file: string): boolean {
    const set = this.passes.get(sessionId);
    const key = normalizePath(file, this.host.cwd()).toLowerCase();
    return !!set?.delete(key);
  }

  /**
   * The protected file a tool call names, unless the user allowed it once (that pass is used up
   * here). For tools OpenHub runs itself (Direct BYOK and Copilot's MCP tools).
   */
  blockedArg(sessionId: string, args: unknown, directory?: string): { path: string; pattern: string } | undefined {
    const patterns = this.activePatterns();
    if (!patterns.length) return undefined;
    const hit = protectedArg(args, patterns, this.paths(directory));
    if (!hit) return undefined;
    if (this.take(sessionId, hit.path)) {
      this.host.log.info(`Allowed once: ${hit.path}`);
      return undefined;
    }
    return hit;
  }

  /* ----------------------------------------------------------- command guard */

  guardEnabled(): boolean {
    return this.host.config<boolean>('commandGuard.enabled', true) !== false;
  }

  guardOptions(directory?: string): GuardOptions {
    const extra = this.host.config<string[]>('commandGuard.extraPatterns', []);
    return { ...this.paths(directory), extra: Array.isArray(extra) ? extra : [], protectedPatterns: this.activePatterns() };
  }

  /** Whether a command is dangerous; undefined when it is not or the guard is off. */
  dangerOf(command: string | undefined, directory?: string): CommandDanger | undefined {
    if (!command || !this.guardEnabled()) return undefined;
    return checkCommand(command, this.guardOptions(directory));
  }

  /** The danger of a permission request (or a tool call's input), when it is a command. */
  requestDanger(request: { kind: string; detail?: string }, input?: unknown, directory?: string): CommandDanger | undefined {
    return this.dangerOf(commandOf(request.kind, request.detail, input), directory);
  }
}

/**
 * Settings some catalog skills read from the agent's environment. Archify checks for its own updates
 * over the network each time it delivers a diagram and nudges the user to update outside OpenHub;
 * catalog skills change only through OpenHub's reviewed pins (src/core/harnessCatalog.json), so that
 * check is off. A value the user set themselves is kept.
 */
export const SKILL_ENV: Readonly<Record<string, string>> = { ARCHIFY_UPDATE_CHECK_DISABLED: '1' };

export function withSkillEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const [k, v] of Object.entries(SKILL_ENV)) if (env[k] === undefined) env[k] = v;
  return env;
}
