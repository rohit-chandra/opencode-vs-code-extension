/**
 * Protected files: files an agent's own file tools may not open (`.env`, private keys, cloud
 * credentials…). Pure, shared with the webview: which paths match, which tool arguments name
 * one, and the rules each engine is given (Claude Code's deny rules, opencode's permission rules).
 *
 * A pattern without a `/` is matched against the file's name, in any folder (`.env`, `*.pem`,
 * `id_rsa*`). A pattern with a `/` is a path: `~/` is the home folder, a relative one starts at
 * the project folder. `*` matches within one name, `**` across folders.
 */

export const DEFAULT_PROTECTED = ['.env', '.env.*', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*', '~/.ssh/*', '~/.aws/credentials', '~/.config/gh/hosts.yml', '.npmrc', '.netrc', '.pypirc'];

/** Names that look protected but are meant to be read: templates of a `.env` without values. */
export const NEVER_PROTECTED = ['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults'];

/** Public keys sit next to private ones and are fine to read. */
const PUBLIC_KEY = /\.pub$/i;

export interface PathContext {
  /** The project folder. */
  cwd?: string;
  /** The user's home folder. */
  home?: string;
}

/** Forward slashes, no `.`/`..` segments, absolute when `cwd` allows it. */
export function normalizePath(p: string, cwd?: string): string {
  let s = p.trim().replace(/\\/g, '/');
  if (s.startsWith('file://')) s = decodeURIComponent(s.slice(7));
  // file:///C:/x arrives as /C:/x
  if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  const absolute = s.startsWith('/') || /^[A-Za-z]:\//.test(s);
  if (!absolute && cwd) s = `${cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/${s}`;
  const lead = s.startsWith('/') ? '/' : '';
  const out: string[] = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return lead + out.join('/');
}

const isWindowsPath = (p: string) => /^[A-Za-z]:\//.test(p);

function globRegex(glob: string, anyDepth: boolean): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += anyDepth ? '.*' : '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/** The pattern as an absolute glob, or undefined for a name pattern. */
function pathPattern(pattern: string, ctx: PathContext): string | undefined {
  const p = pattern.trim().replace(/\\/g, '/');
  if (!p.includes('/')) return undefined;
  if (p.startsWith('~/')) return ctx.home ? `${normalizePath(ctx.home)}/${p.slice(2)}` : undefined;
  if (p.startsWith('/') || isWindowsPath(p)) return p;
  return ctx.cwd ? `${normalizePath(ctx.cwd)}/${p.replace(/^\.\//, '')}` : p;
}

/** The first pattern that protects `file`, or undefined. */
export function protectedBy(file: string, patterns: string[], ctx: PathContext = {}): string | undefined {
  if (!file || !file.trim()) return undefined;
  const expanded = /^~[\\/]/.test(file.trim()) && ctx.home ? `${ctx.home}/${file.trim().slice(2)}` : file;
  const full = normalizePath(expanded, ctx.cwd);
  const name = full.split('/').pop() ?? full;
  if (NEVER_PROTECTED.some((n) => n.toLowerCase() === name.toLowerCase())) return undefined;
  if (PUBLIC_KEY.test(name)) return undefined;
  for (const pattern of patterns) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    const abs = pathPattern(trimmed, ctx);
    if (abs === undefined) {
      if (trimmed.includes('/')) continue;
      if (globRegex(trimmed, false).test(name)) return trimmed;
    } else if (globRegex(abs, false).test(full)) return trimmed;
  }
  return undefined;
}

/** Argument names that hold a file path in file tools (Claude Code, opencode, MCP file-system servers). */
const PATH_KEYS = /^(path|paths|file|files|filePath|file_path|filepath|filename|fileName|notebook_path|uri|target|source|destination|src|dest|absolute_path|relative_path)$/i;

/** Every path-like string in a tool call's arguments (one level of nesting and arrays). */
export function pathArgs(args: unknown): string[] {
  const out: string[] = [];
  const visit = (value: unknown, key: string | undefined, depth: number) => {
    if (depth > 3 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (key !== undefined && PATH_KEYS.test(key)) out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const v of value) visit(v, key, depth + 1);
      return;
    }
    if (typeof value === 'object') for (const [k, v] of Object.entries(value as Record<string, unknown>)) visit(v, k, depth + 1);
  };
  visit(args, undefined, 0);
  return out;
}

/** The protected file a tool call's arguments name, if any: `{ path, pattern }`. */
export function protectedArg(args: unknown, patterns: string[], ctx: PathContext = {}): { path: string; pattern: string } | undefined {
  for (const p of pathArgs(args)) {
    const pattern = protectedBy(p, patterns, ctx);
    if (pattern) return { path: p, pattern };
  }
  return undefined;
}

/** What a tool gets back when it was refused a protected file. */
export function blockedMessage(file: string): string {
  return `OpenHub blocked this: ${file} is a protected file (secrets). Do not try to read it another way; ask the user for the value you need instead.`;
}

/** The short name of a file for the chat ("config/.env" → ".env" when it is in the project). */
export function shortFile(file: string, ctx: PathContext = {}): string {
  const full = normalizePath(file, ctx.cwd);
  const root = ctx.cwd ? normalizePath(ctx.cwd) : undefined;
  if (root && full.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return full.slice(root.length + 1);
  const home = ctx.home ? normalizePath(ctx.home) : undefined;
  if (home && full.toLowerCase().startsWith(`${home.toLowerCase()}/`)) return `~/${full.slice(home.length + 1)}`;
  return full;
}

/**
 * Claude Code's deny rules for the patterns (`--settings` `permissions.deny`): its Read rules also
 * hold for Grep and Glob, its Edit rules for every tool that writes. Deny rules have no exceptions,
 * so `.env.*` also covers `.env.example` there.
 */
export function claudeDenyRules(patterns: string[]): string[] {
  const rules: string[] = [];
  for (const raw of patterns) {
    const p = raw.trim().replace(/\\/g, '/');
    if (!p) continue;
    let target: string;
    if (!p.includes('/')) target = `**/${p}`;
    else if (p.startsWith('~/')) target = p;
    else if (p.startsWith('/')) target = `/${p}`; // Claude Code: `//` starts an absolute path
    else if (isWindowsPath(p)) target = `//${p}`;
    else target = p.startsWith('./') ? p : `./${p}`;
    rules.push(`Read(${target})`, `Edit(${target})`);
  }
  return [...new Set(rules)];
}

/** opencode's own globs for a pattern (its `*` matches across folders, and paths may come relative or absolute). */
function opencodeGlobs(raw: string, ctx: PathContext): string[] {
  const p = raw.trim().replace(/\\/g, '/');
  if (!p) return [];
  if (!p.includes('/')) return [p, `*/${p}`];
  const abs = pathPattern(p, ctx);
  if (!abs) return [];
  const rel = ctx.cwd && abs.toLowerCase().startsWith(`${normalizePath(ctx.cwd).toLowerCase()}/`) ? abs.slice(normalizePath(ctx.cwd).length + 1) : undefined;
  return rel ? [abs, rel] : [abs];
}

/**
 * OpenCode 1's `OPENCODE_PERMISSION` (merged over the user's own config): reading or editing a
 * protected file asks, and OpenHub answers it (refuses, or allows once when the user said so).
 */
export function opencodeV1Permission(patterns: string[], ctx: PathContext): Record<string, Record<string, 'ask' | 'allow'>> {
  const rules: Record<string, 'ask' | 'allow'> = {};
  for (const p of patterns) for (const g of opencodeGlobs(p, ctx)) rules[g] = 'ask';
  if (Object.keys(rules).length) {
    for (const n of NEVER_PROTECTED) {
      rules[n] = 'allow';
      rules[`*/${n}`] = 'allow';
    }
  }
  return { read: { ...rules }, edit: { ...rules } };
}

/** OpenCode 2's permission rules (`permissions` of `OPENCODE_CONFIG_CONTENT`), the same as above. */
export function opencodeV2Rules(patterns: string[], ctx: PathContext): { action: string; resource: string; effect: 'ask' | 'allow' }[] {
  const out: { action: string; resource: string; effect: 'ask' | 'allow' }[] = [];
  for (const action of ['read', 'edit']) {
    for (const p of patterns) for (const g of opencodeGlobs(p, ctx)) out.push({ action, resource: g, effect: 'ask' });
    if (out.length) for (const n of NEVER_PROTECTED) out.push({ action, resource: `*/${n}`, effect: 'allow' }, { action, resource: n, effect: 'allow' });
  }
  return out;
}

/** How each engine keeps protected files from the agent, as the panel says it. */
export type ProtectionLevel = 'blocked' | 'partly' | 'none';

export interface EngineProtection {
  level: ProtectionLevel;
  /** One line under the engine's name. */
  note: string;
  /** The engine asks OpenHub before the read, so the user can allow one read afterwards. */
  allowOnce: boolean;
}
