import type { EngineId } from './types';

/** Engine names short enough for the model button. */
export const ENGINE_SHORT: Record<EngineId, string> = {
  opencode: 'opencode',
  direct: 'Direct',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'vscode-lm': 'Copilot',
};

/** Claude's model families: "Claude Sonnet 5.5" reads as "Sonnet 5.5" on the button. */
const CLAUDE_FAMILY = /^Claude\s+(?=(?:Opus|Sonnet|Haiku|Fable|Mythos)\b)/i;

/**
 * The model's name as the button shows it. The maker's word goes only where a family name
 * follows it ("Claude Opus 5.5" → "Opus 5.5"); a name that would turn into a bare number
 * ("Gemini 3 Pro") or lose its meaning ("Grok Code Fast") is kept whole. The full name stays in
 * the hover card and in the button's accessible name.
 */
export function shortModelName(name: string): string {
  const short = name.replace(CLAUDE_FAMILY, '');
  return short.trim() ? short : name;
}

/** A provider's name, shortened for the button: "GitHub Copilot" → "Copilot". */
export function shortProviderName(name: string): string {
  const short = name.trim().replace(/^GitHub\s+/i, '');
  return short || name.trim();
}

/**
 * What the model button names after the model: who serves it, and the engine only where the
 * provider alone would be ambiguous.
 *
 * - Claude Code and Codex are their own provider, so nothing follows the model ("Opus 5.5").
 * - The Copilot / VS Code models engine is named as its provider ("Sonnet 5.5 · Copilot").
 * - opencode and Direct BYOK name the provider ("Qwen3 Coder · OpenRouter"). When that provider
 *   reads like another engine (opencode's GitHub Copilot is "Copilot", like the Copilot engine),
 *   the engine is added: "Sonnet 5.5 · Copilot (opencode)".
 * - opencode or Direct with no provider name falls back to the engine.
 */
export function modelSource(engine: EngineId, providerName: string | undefined): { provider?: string; engine?: string } {
  if (engine === 'claude-code' || engine === 'codex') return {};
  if (engine === 'vscode-lm') return { provider: ENGINE_SHORT[engine] };
  const name = providerName?.trim();
  if (!name) return { provider: ENGINE_SHORT[engine] };
  const provider = shortProviderName(name);
  const others = (Object.keys(ENGINE_SHORT) as EngineId[]).filter((e) => e !== engine).map((e) => ENGINE_SHORT[e].toLowerCase());
  return others.includes(provider.toLowerCase()) ? { provider, engine: ENGINE_SHORT[engine] } : { provider };
}
