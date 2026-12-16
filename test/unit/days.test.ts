import { describe, expect, it } from 'vitest';
import { dayBreaks, dayKey, dayLabel } from '../../src/shared/days';
import { modelSource, shortModelName, shortProviderName } from '../../src/shared/modelSource';

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();
const now = at(2026, 12, 15);

describe('day separator', () => {
  it('labels a day of this year without the year, another year with it', () => {
    expect(dayLabel(at(2026, 12, 14), now)).toBe('Mon, Dec 14');
    expect(dayLabel(at(2025, 12, 31), now)).toBe('Wed, Dec 31, 2025');
  });

  it('keys local days, not 24-hour spans', () => {
    expect(dayKey(at(2026, 12, 14, 23))).not.toBe(dayKey(at(2026, 12, 15, 0)));
    expect(dayKey(at(2026, 12, 15, 0))).toBe(dayKey(at(2026, 12, 15, 23)));
  });

  it('marks the first row and every row on a new day', () => {
    const rows = [
      [{ id: 'u1', createdAt: at(2026, 12, 14, 9) }],
      [{ id: 'a1', createdAt: at(2026, 12, 14, 9) }],
      [{ id: 'u2', createdAt: at(2026, 12, 15, 8) }],
      [{ id: 'a2', createdAt: at(2026, 12, 15, 8) }],
    ];
    expect([...dayBreaks(rows, undefined, now)]).toEqual([
      ['u1', 'Mon, Dec 14'],
      ['u2', 'Tue, Dec 15'],
    ]);
  });

  it('goes by the day a turn ended on, and by the message before a later part of the list', () => {
    const turn = [{ id: 'a1', createdAt: at(2026, 12, 14, 23) }, { id: 'a1b', createdAt: at(2026, 12, 15, 0, ) }];
    const rows = [turn, [{ id: 'u2', createdAt: at(2026, 12, 15, 9) }]];
    expect([...dayBreaks(rows, at(2026, 12, 14, 22), now)]).toEqual([]);
    expect([...dayBreaks([[{ id: 'u3', createdAt: at(2026, 12, 15) }]], at(2026, 12, 14), now)]).toEqual([['u3', 'Tue, Dec 15']]);
  });

  it('skips messages without a time', () => {
    expect([...dayBreaks([[{ id: 'x', createdAt: 0 }]], undefined, now)]).toEqual([]);
  });
});

describe('model button source', () => {
  it('names who serves the model, and the engine only where the provider alone is ambiguous', () => {
    expect(modelSource('opencode', 'GitHub Copilot')).toEqual({ provider: 'Copilot', engine: 'opencode' });
    expect(modelSource('direct', 'GitHub Copilot')).toEqual({ provider: 'Copilot', engine: 'Direct' });
    expect(modelSource('vscode-lm', 'Copilot')).toEqual({ provider: 'Copilot' });
    expect(modelSource('opencode', 'OpenRouter')).toEqual({ provider: 'OpenRouter' });
    expect(modelSource('direct', 'Anthropic')).toEqual({ provider: 'Anthropic' });
    expect(modelSource('claude-code', 'Anthropic')).toEqual({});
    expect(modelSource('codex', 'OpenAI')).toEqual({});
    expect(modelSource('opencode', undefined)).toEqual({ provider: 'opencode' });
  });
  it('shortens Claude model names only where a family name follows', () => {
    expect(shortModelName('Claude Sonnet 5.5')).toBe('Sonnet 5.5');
    expect(shortModelName('Claude Opus 5.5')).toBe('Opus 5.5');
    expect(shortModelName('Opus 5.5')).toBe('Opus 5.5');
    expect(shortModelName('Gemini 3 Pro')).toBe('Gemini 3 Pro');
    expect(shortModelName('GPT-5.6 Terra')).toBe('GPT-5.6 Terra');
    expect(shortModelName('Claude 3.5 Sonnet')).toBe('Claude 3.5 Sonnet');
    expect(shortProviderName('GitHub Copilot')).toBe('Copilot');
    expect(shortProviderName('OpenRouter')).toBe('OpenRouter');
  });
});

import { modelSwitches } from '../../src/shared/days';

describe('model switch line', () => {
  const a = { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' };
  const b = { providerId: 'anthropic', modelId: 'claude-opus-5-5' };
  const c = { providerId: 'github-copilot', modelId: 'claude-opus-5-5' };
  const u = (id: string) => [{ id, role: 'user' }];
  const r = (id: string, model?: typeof a) => [{ id, role: 'assistant', model }];

  it('goes over the message the new model answered, not over the first model of a session', () => {
    const out = modelSwitches([u('u1'), r('a1', a), u('u2'), r('a2', a), u('u3'), r('a3', b), u('u4'), r('a4', c)]);
    expect([...out.keys()]).toEqual(['u3', 'u4']);
    expect(out.get('u3')).toEqual({ to: b, from: a });
    expect(out.get('u4')).toEqual({ to: c, from: b });
  });

  it('carries the model across parts of the list and skips replies without one', () => {
    expect([...modelSwitches([r('a2'), r('a3', b)], a).keys()]).toEqual(['a3']);
    expect([...modelSwitches([u('u1'), r('a1', a)], a).keys()]).toEqual([]);
  });
});
