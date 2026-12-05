import { describe, expect, it } from 'vitest';
import { BRAND_COLORS, engineBrand, providerBrand } from '../../src/shared/providerColors';
import type { EngineId } from '../../src/shared/types';

const brand = (engine: Parameters<typeof providerBrand>[0], providerId?: string, modelId?: string) => providerBrand(engine, providerId ? { providerId, modelId: modelId ?? '' } : undefined)?.id;

describe('provider colours', () => {
  it('Claude is orange and OpenAI green, whatever the engine or route', () => {
    expect(providerBrand('claude-code', { providerId: 'claude-code', modelId: 'default' })?.color).toBe('#d97757');
    expect(brand('claude-code', 'claude-code', 'sonnet')).toBe('anthropic');
    expect(brand('codex', 'codex', 'default')).toBe('openai');
    expect(brand('codex', 'codex', 'gpt-5.6')).toBe('openai');
    // The same model reached through other engines keeps its maker's colour.
    expect(brand('opencode', 'anthropic', 'claude-sonnet-5-5')).toBe('anthropic');
    expect(brand('direct', 'openrouter', 'anthropic/claude-opus-5-5')).toBe('anthropic');
    expect(brand('vscode-lm', 'copilot', 'claude-sonnet-4')).toBe('anthropic');
    expect(brand('vscode-lm', 'copilot', 'gpt-4.1')).toBe('openai');
    expect(brand('direct', 'openai', 'o3-mini')).toBe('openai');
  });

  it('knows the other common makers', () => {
    expect(brand('direct', 'google', 'gemini-2.5-pro')).toBe('google');
    expect(brand('direct', 'xai', 'grok-4')).toBe('xai');
    expect(brand('direct', 'mistral', 'codestral-latest')).toBe('mistral');
    expect(brand('direct', 'deepseek', 'deepseek-chat')).toBe('deepseek');
    expect(brand('direct', 'huggingface', 'Qwen/Qwen3-Coder-480B-A35B-Instruct')).toBe('qwen');
    expect(brand('direct', 'groq', 'llama-3.3-70b-versatile')).toBe('meta');
    expect(brand('direct', 'openrouter', 'moonshotai/kimi-k2')).toBe('moonshot');
    expect(brand('opencode', 'opencode', 'big-pickle')).toBe('opencode');
  });

  it('falls back to the provider, then the engine, so nothing is left without a colour', () => {
    expect(brand('direct', 'ollama', 'my-finetune')).toBe('local');
    expect(brand('direct', 'huggingface', 'some-org/unknown-model')).toBe('huggingface');
    expect(brand('vscode-lm', 'copilot', 'mystery')).toBe('copilot');
    expect(brand('vscode-lm')).toBe('copilot');
    expect(brand('claude-code')).toBe('anthropic');
    // A maker the table has not heard of: the engine's own colour.
    expect(brand('direct', 'my-vllm', 'house-model')).toBe('direct');
    expect(brand('opencode', 'openrouter', 'minimax/minimax-m2')).toBe('opencode');
    expect(brand('opencode', 'amazon-bedrock', 'amazon.nova-pro-v1:0')).toBe('opencode');
    expect(brand('opencode', 'azure', 'my-deployment')).toBe('opencode');
    expect(brand('opencode')).toBe('opencode');
  });

  it('Opus through opencode is Claude orange, Grok is pink on every route', () => {
    expect(providerBrand('opencode', { providerId: 'opencode', modelId: 'claude-opus-5-5' }).color).toBe('#d97757');
    expect(providerBrand('opencode', { providerId: 'opencode', modelId: 'opus-5.5' }).color).toBe('#d97757');
    for (const [engine, providerId, modelId] of [
      ['opencode', 'xai', 'grok-4.7'],
      ['opencode', 'opencode', 'grok-4.7'],
      ['opencode', 'opencode', 'grok-code-fast-1'],
      ['vscode-lm', 'copilot', 'grok-code-fast-1'],
      ['direct', 'openrouter', 'x-ai/grok-4.7'],
    ] as [EngineId, string, string][]) {
      expect(providerBrand(engine, { providerId, modelId }).color, `${engine} ${providerId}/${modelId}`).toBe('#ec4899');
    }
  });

  it('every engine has a colour of its own for the history, and opencode, Claude Code and Codex differ', () => {
    const engines: EngineId[] = ['opencode', 'claude-code', 'codex', 'vscode-lm', 'direct'];
    const colors = engines.map((e) => engineBrand(e).color);
    expect(new Set(colors).size).toBe(engines.length);
    expect(engineBrand('opencode').color).toBe('#e8c547');
  });

  const rgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  const luminance = ([r, g, b]: [number, number, number]): number => {
    const lin = (v: number): number => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const contrast = (a: [number, number, number], b: [number, number, number]): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };

  it('no colour is a grey, and every one can be read on a dark and on a light theme', () => {
    for (const b of BRAND_COLORS) {
      const c = rgb(b.color);
      const max = Math.max(...c);
      const saturation = (max - Math.min(...c)) / max;
      expect(saturation, `${b.id} ${b.color} is a colour, not a grey`).toBeGreaterThan(0.35);
      // Dark themes show the colour as it is; light themes mix it 55% with black (styles.css).
      expect(contrast(c, [30, 30, 30]), `${b.id} on a dark theme`).toBeGreaterThanOrEqual(3);
      const ink = c.map((v) => Math.round(v * 0.55)) as [number, number, number];
      expect(contrast(ink, [255, 255, 255]), `${b.id} on a light theme`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
