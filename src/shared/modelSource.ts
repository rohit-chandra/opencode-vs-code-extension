import type { EngineId } from './types';

/** Engine names short enough for the model button ("Claude Code / Opus 5.5"). */
export const ENGINE_SHORT: Record<EngineId, string> = {
  opencode: 'opencode',
  direct: 'Direct',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'vscode-lm': 'Copilot',
};

/**
 * What the model button names before the model: the engine, and the provider when the engine
 * reaches more than one (opencode and Direct BYOK can run the same model through Anthropic,
 * GitHub Copilot or OpenRouter, so the model name alone does not say which account pays).
 */
export function modelSource(engine: EngineId, providerName: string | undefined): { engine: string; provider?: string } {
  const multi = engine === 'opencode' || engine === 'direct';
  const provider = providerName?.trim();
  return { engine: ENGINE_SHORT[engine], ...(multi && provider ? { provider } : {}) };
}
