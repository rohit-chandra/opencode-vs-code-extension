import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import type { CatalogMcp } from '../shared/agentSetup';
import type { EngineId } from '../shared/types';
import { runCapture } from './process';

/**
 * Adds a catalog MCP server to every engine that is installed, each in its own configuration, for
 * all projects (user scope):
 *
 * - opencode: `opencode.json` (or `.jsonc`) in its config folder, edited with jsonc-parser so the
 *   user's comments and layout stay. OpenCode 1 keeps servers under `mcp.<name>`, OpenCode 2 under
 *   `mcp.servers.<name>`; the shapes cannot be mixed in one file, so the installed major decides.
 * - Claude Code: `claude mcp add-json --scope user`.
 * - Codex: `codex mcp add`; a server with HTTP headers or variables it passes through (which that
 *   command has no flags for) is appended to `config.toml` as its own table instead.
 * - Direct BYOK and Copilot: the `opencodeHub.mcp.servers` setting, which `McpManager` reads.
 *
 * Nothing secret is written anywhere: a server that needs a key or a connection string reads it
 * from a variable the user sets (`envVars`), referenced by name in each engine's syntax; remote
 * servers sign in per engine (OAuth) on first use.
 */

export interface ResolvedServer {
  name: string;
  transport: 'http' | 'stdio';
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  envVars?: string[];
}

/** Fill the `{input}` placeholders of the catalog's url; throws when a value is missing or does not fit. */
export function resolveServer(m: CatalogMcp, inputs: Record<string, string> = {}): ResolvedServer {
  let url = m.url;
  for (const i of m.inputs ?? []) {
    const v = (inputs[i.id] ?? '').trim();
    if (!v) throw new Error(`${i.label} is needed.`);
    if (i.pattern && !new RegExp(i.pattern).test(v)) throw new Error(`${i.label} does not look right: ${v}`);
    url = url?.replace(`{${i.id}}`, encodeURIComponent(v));
  }
  return { name: m.server, transport: m.transport, url, headers: m.headers, command: m.command, args: m.args, envVars: m.envVars };
}

export interface McpTargets {
  opencode?: { configDir: string; major: number };
  claude?: { exe: string };
  codex?: { exe: string; home: string };
  /** The `opencodeHub.mcp.servers` setting (Direct BYOK and Copilot). */
  settings?: { read(): Record<string, unknown>; write(value: Record<string, unknown>): Promise<void> };
  /** Environment for the CLIs (`claude mcp`, `codex mcp`). */
  env?: NodeJS.ProcessEnv;
}

export interface McpAddResult {
  engine: EngineId | 'settings';
  ok: boolean;
  /** Added now, or found there already (left as it was). */
  state: 'added' | 'present' | 'failed';
  /** Where: a file, or "claude mcp (user)". */
  where?: string;
  error?: string;
}

/* ---------------------------------------------------------------- opencode */

export async function opencodeConfigFile(configDir: string): Promise<string> {
  for (const n of ['opencode.jsonc', 'opencode.json']) {
    const f = path.join(configDir, n);
    if (
      await fs.stat(f).then(
        () => true,
        () => false,
      )
    )
      return f;
  }
  return path.join(configDir, 'opencode.json');
}

export function opencodeEntry(s: ResolvedServer, major: number): Record<string, unknown> {
  const env = s.envVars?.length ? Object.fromEntries(s.envVars.map((v) => [v, `{env:${v}}`])) : undefined;
  const base = s.transport === 'http' ? { type: 'remote', url: s.url, ...(s.headers ? { headers: s.headers } : {}) } : { type: 'local', command: [s.command, ...(s.args ?? [])], ...(env ? { environment: env } : {}) };
  return major >= 2 ? base : { ...base, enabled: true };
}

const FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } };

/** The JSONC path of a server in this file; OpenCode 2's shape when the file already uses it. */
function opencodePath(text: string, name: string, major: number): (string | number)[] {
  const doc = (parseJsonc(text) ?? {}) as { mcp?: { servers?: unknown } };
  const v2 = major >= 2 || (doc.mcp && typeof doc.mcp === 'object' && 'servers' in doc.mcp && typeof doc.mcp.servers === 'object');
  return v2 ? ['mcp', 'servers', name] : ['mcp', name];
}

export async function addToOpencode(s: ResolvedServer, configDir: string, major: number): Promise<McpAddResult> {
  const file = await opencodeConfigFile(configDir);
  let text = await fs.readFile(file, 'utf8').catch(() => '');
  if (!text.trim()) text = '{\n  "$schema": "https://opencode.ai/config.json"\n}\n';
  const errors: ParseError[] = [];
  const doc = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length || typeof doc !== 'object' || Array.isArray(doc)) return { engine: 'opencode', ok: false, state: 'failed', where: file, error: `${file} could not be read as JSON; it was left as it is.` };
  const at = opencodePath(text, s.name, major);
  let node: unknown = doc;
  for (const k of at) node = (node as Record<string, unknown> | undefined)?.[k as string];
  if (node !== undefined) return { engine: 'opencode', ok: true, state: 'present', where: file };
  const next = applyEdits(text, modify(text, at, opencodeEntry(s, major), FORMAT));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, next, 'utf8');
  return { engine: 'opencode', ok: true, state: 'added', where: file };
}

export async function removeFromOpencode(name: string, configDir: string, major: number): Promise<boolean> {
  const file = await opencodeConfigFile(configDir);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  if (!text) return false;
  const at = opencodePath(text, name, major);
  const edits = modify(text, at, undefined, FORMAT);
  if (!edits.length) return false;
  await fs.writeFile(file, applyEdits(text, edits), 'utf8');
  return true;
}

/* ------------------------------------------------------------- Claude Code */

export function claudeEntry(s: ResolvedServer): Record<string, unknown> {
  if (s.transport === 'http') return { type: 'http', url: s.url, ...(s.headers ? { headers: s.headers } : {}) };
  const env = s.envVars?.length ? Object.fromEntries(s.envVars.map((v) => [v, `\${${v}}`])) : undefined;
  return { type: 'stdio', command: s.command, args: s.args ?? [], ...(env ? { env } : {}) };
}

export async function addToClaude(s: ResolvedServer, exe: string, env?: NodeJS.ProcessEnv): Promise<McpAddResult> {
  const where = 'claude mcp (user)';
  const got = await runCapture(exe, ['mcp', 'get', s.name], { env, timeoutMs: 30_000 }).catch(() => undefined);
  if (got && got.code === 0 && /scope:\s*user/i.test(got.stdout + got.stderr)) return { engine: 'claude-code', ok: true, state: 'present', where };
  const res = await runCapture(exe, ['mcp', 'add-json', '--scope', 'user', s.name, JSON.stringify(claudeEntry(s))], { env, timeoutMs: 30_000 });
  if (res.code === 0) return { engine: 'claude-code', ok: true, state: 'added', where };
  const msg = (res.stderr || res.stdout).trim().split('\n').pop() ?? '';
  if (/already exists/i.test(msg)) return { engine: 'claude-code', ok: true, state: 'present', where };
  return { engine: 'claude-code', ok: false, state: 'failed', where, error: msg || `claude mcp add-json ended with ${res.code}` };
}

export async function removeFromClaude(name: string, exe: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const res = await runCapture(exe, ['mcp', 'remove', '--scope', 'user', name], { env, timeoutMs: 30_000 });
  return res.code === 0;
}

/* ------------------------------------------------------------------- Codex */

const tomlString = (v: string) => JSON.stringify(v);
const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

/** The `[mcp_servers.<name>]` table for config.toml. */
export function codexTable(s: ResolvedServer): string {
  const lines = [`[mcp_servers.${tomlKey(s.name)}]`];
  if (s.transport === 'http') {
    lines.push(`url = ${tomlString(s.url ?? '')}`);
    if (s.headers) lines.push(`http_headers = { ${Object.entries(s.headers).map(([k, v]) => `${tomlKey(k)} = ${tomlString(v)}`).join(', ')} }`);
  } else {
    lines.push(`command = ${tomlString(s.command ?? '')}`);
    lines.push(`args = [${(s.args ?? []).map(tomlString).join(', ')}]`);
    if (s.envVars?.length) lines.push(`env_vars = [${s.envVars.map(tomlString).join(', ')}]`);
  }
  return lines.join('\n');
}

export async function addToCodex(s: ResolvedServer, exe: string, codexHome: string, env?: NodeJS.ProcessEnv): Promise<McpAddResult> {
  const file = path.join(codexHome, 'config.toml');
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  let current: { mcp_servers?: Record<string, unknown> } = {};
  try {
    current = parseToml(text) as typeof current;
  } catch {
    return { engine: 'codex', ok: false, state: 'failed', where: file, error: `${file} could not be read as TOML; it was left as it is.` };
  }
  if (current.mcp_servers?.[s.name]) return { engine: 'codex', ok: true, state: 'present', where: file };
  const plain = !s.headers && !s.envVars?.length;
  if (plain) {
    const args = s.transport === 'http' ? ['mcp', 'add', s.name, '--url', s.url ?? ''] : ['mcp', 'add', s.name, '--', s.command ?? '', ...(s.args ?? [])];
    await fs.mkdir(codexHome, { recursive: true });
    const res = await runCapture(exe, args, { env: { ...env, CODEX_HOME: codexHome }, timeoutMs: 60_000 });
    if (res.code === 0) return { engine: 'codex', ok: true, state: 'added', where: file };
    return { engine: 'codex', ok: false, state: 'failed', where: file, error: (res.stderr || res.stdout).trim().split('\n').pop() || `codex mcp add ended with ${res.code}` };
  }
  const next = `${text}${text && !text.endsWith('\n') ? '\n' : ''}${text ? '\n' : ''}${codexTable(s)}\n`;
  try {
    parseToml(next);
  } catch (err) {
    return { engine: 'codex', ok: false, state: 'failed', where: file, error: `The new table would not be valid TOML: ${err instanceof Error ? err.message : String(err)}` };
  }
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(file, next, 'utf8');
  return { engine: 'codex', ok: true, state: 'added', where: file };
}

export async function removeFromCodex(name: string, exe: string, codexHome: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const res = await runCapture(exe, ['mcp', 'remove', name], { env: { ...env, CODEX_HOME: codexHome }, timeoutMs: 30_000 });
  return res.code === 0;
}

/* --------------------------------------------- Direct BYOK and Copilot */

export function settingsEntry(s: ResolvedServer): Record<string, unknown> {
  return s.transport === 'http' ? { url: s.url, ...(s.headers ? { headers: s.headers } : {}), enabled: true } : { command: s.command, args: s.args ?? [], enabled: true };
}

/* -------------------------------------------------------------- all of them */

export async function addEverywhere(s: ResolvedServer, t: McpTargets): Promise<McpAddResult[]> {
  const out: McpAddResult[] = [];
  const guard = async (engine: McpAddResult['engine'], run: () => Promise<McpAddResult>) => {
    try {
      out.push(await run());
    } catch (err) {
      out.push({ engine, ok: false, state: 'failed', error: err instanceof Error ? err.message : String(err) });
    }
  };
  if (t.opencode) await guard('opencode', () => addToOpencode(s, t.opencode!.configDir, t.opencode!.major));
  if (t.claude) await guard('claude-code', () => addToClaude(s, t.claude!.exe, t.env));
  if (t.codex) await guard('codex', () => addToCodex(s, t.codex!.exe, t.codex!.home, t.env));
  if (t.settings)
    await guard('settings', async () => {
      const current = t.settings!.read();
      if (current[s.name]) return { engine: 'settings', ok: true, state: 'present', where: 'opencodeHub.mcp.servers' };
      await t.settings!.write({ ...current, [s.name]: settingsEntry(s) });
      return { engine: 'settings', ok: true, state: 'added', where: 'opencodeHub.mcp.servers' };
    });
  return out;
}
