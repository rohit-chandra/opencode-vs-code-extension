import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { EngineId } from '../shared/types';

/**
 * Variables an engine's own configuration names, so they are kept when the environment is
 * cleaned: opencode's `{env:NAME}` (providers, MCP servers), Codex's `env_key`, `env_vars` and
 * `bearer_token_env_var` (model providers, MCP servers), Claude Code's `${NAME}` in `.mcp.json`
 * and its settings. Taking them out would break a setup the user made on purpose. Name → reason.
 */
export async function configVars(engine: EngineId, env: NodeJS.ProcessEnv, cwd: string | undefined): Promise<Record<string, string>> {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const read = async (files: string[]) => (await Promise.all(files.map((f) => fs.readFile(f, 'utf8').catch(() => '')))).join('\n');
  const out: Record<string, string> = {};
  const add = (names: Iterable<string>, reason: string) => {
    for (const n of names) if (env[n]) out[n] ??= reason;
  };
  const all = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1]);
  if (engine === 'opencode') {
    const config = env.XDG_CONFIG_HOME || path.join(home, '.config');
    const files = [path.join(config, 'opencode', 'opencode.json'), path.join(config, 'opencode', 'opencode.jsonc'), path.join(config, 'opencode', 'config.json')];
    if (cwd) files.push(path.join(cwd, 'opencode.json'), path.join(cwd, 'opencode.jsonc'), path.join(cwd, '.opencode', 'opencode.json'), path.join(cwd, '.opencode', 'opencode.jsonc'));
    if (env.OPENCODE_CONFIG) files.push(env.OPENCODE_CONFIG);
    const text = (await read(files)) + (env.OPENCODE_CONFIG_CONTENT ?? '');
    add(all(text, /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g), "opencode's config uses it");
  } else if (engine === 'codex') {
    const text = await read([path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml')]);
    add(all(text, /(?:env_key|bearer_token_env_var)\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/g), "Codex's config uses it");
    for (const list of all(text, /env_vars\s*=\s*\[([^\]]*)\]/g)) add(all(list, /["']([A-Za-z_][A-Za-z0-9_]*)["']/g), "Codex's config uses it");
  } else if (engine === 'claude-code') {
    const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
    const files = [path.join(claudeDir, 'settings.json')];
    if (cwd) files.push(path.join(cwd, '.mcp.json'), path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'));
    const text = await read(files);
    add(all(text, /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g), "Claude Code's config uses it");
  }
  return out;
}
