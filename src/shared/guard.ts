import { words } from './commandGuard';
import { pathArgs, protectedBy, shortFile } from './protectedFiles';
import type { EngineProtection, PathContext } from './protectedFiles';
import type { EngineId, ToolPart } from './types';

/**
 * What the chat shows of the clean environment, protected files and the command guard
 * (`ViewState.guard`). The host fills it from `src/core/safety.ts`; the cards read it.
 */

export interface EnvNotice {
  engine: EngineId;
  removed: { name: string; kind: string }[];
  kept: { name: string; reason: string }[];
  /** OpenHub attached to a server it did not start: nothing could be removed. */
  external?: boolean;
}

/** "gh needs GITHUB_TOKEN, which OpenHub kept from the agent." */
export interface EnvHint {
  engine: EngineId;
  sessionId: string;
  /** The command-line tool that failed ("gh"), or the variable's name when only the output named it. */
  cli: string;
  name: string;
}

/** A dangerous command an engine started without asking OpenHub (Codex, or Claude Code with Bash allowed by its own settings): the reply was stopped. */
export interface GuardStop {
  engine: EngineId;
  sessionId: string;
  command: string;
  reason: string;
  emphasis?: string;
  /** The user chose "Leave stopped" or "Let it continue": the card stays, without its buttons. */
  settled?: 'stopped' | 'continued';
}

export interface GuardState {
  /** `opencodeHub.environment.clean`. */
  envClean: boolean;
  /** The notice per engine, while it is shown (dismissed ones are taken out). */
  notices: Partial<Record<EngineId, EnvNotice>>;
  hint: EnvHint | undefined;
  /** Variables the user allowed for this project. */
  allowed: string[];
  protectedOn: boolean;
  patterns: string[];
  /** Paths are judged relative to these (the panel and the chat's Blocked lines). */
  home: string;
  engines: Record<EngineId, EngineProtection>;
  guardOn: boolean;
  /** Stopped replies, by session. */
  stops: GuardStop[];
  /** Sessions in which the Codex guard's explanation was shown already. */
  codexInfoSeen: string[];
  /** `opencodeHub.codex.sandbox`. */
  codexSandbox: string;
}

export const GUARD_DEFAULT: GuardState = {
  envClean: true,
  notices: {},
  hint: undefined,
  allowed: [],
  protectedOn: true,
  patterns: [],
  home: '',
  engines: {
    opencode: { level: 'blocked', note: 'Its file tools are refused', allowOnce: true },
    'claude-code': { level: 'blocked', note: 'Its file tools are refused', allowOnce: false },
    'vscode-lm': { level: 'blocked', note: 'Through MCP tools, refused', allowOnce: true },
    direct: { level: 'blocked', note: 'Through MCP tools, refused', allowOnce: true },
    codex: { level: 'none', note: "Codex doesn't ask OpenHub. Keep its sandbox on.", allowOnce: false },
  },
  guardOn: true,
  stops: [],
  codexInfoSeen: [],
  codexSandbox: 'workspace-write',
};

/** Actions of the guard's cards and panel, from the webview. */
export type GuardAction =
  | { action: 'allowEnv'; name: string }
  | { action: 'disallowEnv'; name: string }
  | { action: 'dismissNotice'; engine: EngineId }
  | { action: 'showNotice' }
  | { action: 'dismissHint' }
  | { action: 'allowOnce'; path: string }
  | { action: 'setProtected'; on: boolean }
  | { action: 'setPatterns'; patterns: string[] }
  | { action: 'addPattern' }
  | { action: 'resetPatterns' }
  | { action: 'stopChoice'; sessionId: string; choice: 'stopped' | 'continued' }
  | { action: 'codexInfoSeen'; sessionId: string }
  | { action: 'openSettings'; query: string };

/** Which variables a command-line tool needs to sign in. */
const CLI_VARS: [RegExp, RegExp][] = [
  [/^(gh|hub)$/, /^(GITHUB_TOKEN|GH_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/],
  [/^glab$/, /^(GITLAB_TOKEN|GITLAB_ACCESS_TOKEN)$/],
  [/^(npm|yarn|pnpm|npx|bun)$/, /^(NPM_TOKEN|NODE_AUTH_TOKEN|YARN_NPM_AUTH_TOKEN)$/],
  [/^(aws|sam|cdk|terraform|tf|pulumi)$/, /^AWS_/],
  [/^(huggingface-cli|hf)$/, /^(HF_TOKEN|HUGGING_FACE_HUB_TOKEN)$/],
  [/^docker$/, /^DOCKER_/],
  [/^(az|azd)$/, /^AZURE_/],
  [/^(vercel)$/, /^VERCEL_/],
  [/^(netlify)$/, /^NETLIFY_/],
  [/^heroku$/, /^HEROKU_/],
  [/^(cargo)$/, /^CARGO_REGISTRY_TOKEN$/],
  [/^(twine)$/, /^TWINE_/],
  [/^(psql|pg_dump)$/, /^PGPASSWORD$/],
  [/^(mysql|mysqldump)$/, /^MYSQL_PWD$/],
  [/^sentry-cli$/, /^SENTRY_AUTH_TOKEN$/],
  [/^(stripe)$/, /^STRIPE_/],
  [/^(gcloud|gsutil|bq)$/, /^GOOGLE_/],
];

/** Output that says a tool could not sign in. */
const AUTH_FAILURE = /not logged in|log ?in (first|required)|please (log|sign) ?in|authenticat|unauthori[sz]ed|\b401\b|\b403\b|forbidden|no (auth|credentials|token)|missing (auth|credentials|token)|credentials? (not found|missing|could not)|token (is )?(missing|required|not set)|ENEEDAUTH|E401|could not read Username|access denied|requires authentication/i;

const COMMAND_TOOLS = /^(bash|shell|run|exec|command|terminal|local_shell|exec_command|run_command|powershell)$/i;

/** The command of a tool call, when it ran one. */
export function toolCommand(part: ToolPart): string | undefined {
  const input = part.input as Record<string, unknown> | undefined;
  const cmd = input && (typeof input.command === 'string' ? input.command : Array.isArray(input.command) ? (input.command as unknown[]).join(' ') : typeof input.cmd === 'string' ? input.cmd : undefined);
  if (cmd) return cmd;
  return COMMAND_TOOLS.test(part.tool) ? part.title : undefined;
}

/**
 * Whether a finished command failed for want of a variable OpenHub took out: the output names it,
 * or a tool that signs in with it says it could not sign in. `removed`: the names taken out.
 */
export function envHintFor(part: ToolPart, removed: string[]): { cli: string; name: string } | undefined {
  if (part.status !== 'error' && part.status !== 'completed') return undefined;
  if (removed.length === 0) return undefined;
  const command = toolCommand(part);
  if (!command) return undefined;
  const output = `${part.error ?? ''}\n${part.output ?? ''}`;
  const named = removed.find((n) => new RegExp(`\\b${n}\\b`).test(output));
  const programs = command
    .split(/&&|\|\||[;|\n]/)
    .map((seg) => words(seg.trim()).find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && !['sudo', 'npx', 'env', 'time'].includes(w)))
    .filter((w): w is string => !!w)
    .map((w) => (w.split(/[\\/]/).pop() ?? w).toLowerCase().replace(/\.(exe|cmd)$/, ''));
  if (named) return { cli: programs[0] ?? named, name: named };
  const failed = part.status === 'error' || /exit code [1-9]/.test(output);
  if (!failed || !AUTH_FAILURE.test(output)) return undefined;
  for (const program of programs) {
    const vars = CLI_VARS.find(([re]) => re.test(program))?.[1];
    const name = vars && removed.find((n) => vars.test(n));
    if (name) return { cli: program, name };
  }
  return undefined;
}

/** Text of a refusal for a protected file (Claude Code's deny rules, opencode's refused request, OpenHub's own). */
const REFUSED = /denied|not allowed|permission|protected file|blocked|rejected|declined/i;

/** The protected file a failed file-tool call was refused, if that is what happened: `{ path, short }`. */
export function blockedFile(part: ToolPart, patterns: string[], ctx: PathContext): { path: string; short: string } | undefined {
  if (part.status !== 'error' || patterns.length === 0) return undefined;
  if (toolCommand(part)) return undefined;
  if (!REFUSED.test(part.error ?? '')) return undefined;
  for (const p of pathArgs(part.input)) if (protectedBy(p, patterns, ctx)) return { path: p, short: shortFile(p, ctx) };
  return undefined;
}

/** "read" or "edit": what the blocked call tried to do, from its tool's name. */
export function blockedVerb(tool: string): string {
  return /edit|write|patch|create|replace|delete|move|rename/i.test(tool) ? 'edit' : 'read';
}
