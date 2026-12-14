import { describe, expect, it } from 'vitest';
import { modelVersion, newestFirst, shortList } from '../../src/shared/modelOrder';

const models = (...ids: string[]) => ids.map((modelId) => ({ modelId, name: modelId }));
const order = (...ids: string[]) => newestFirst(models(...ids)).map((m) => m.modelId);

describe('modelVersion', () => {
  it('reads the version from ids of every naming style', () => {
    const v = (modelId: string, resolvedId?: string) => modelVersion({ modelId, resolvedId, name: modelId });
    expect(v('claude-opus-5-5')).toMatchObject({ line: 'claude', version: [5, 5], tier: 0, date: 0 });
    expect(v('claude-sonnet-4-5-20250929')).toMatchObject({ line: 'claude', version: [4, 5], tier: 1, date: 20250929 });
    expect(v('claude-3-5-haiku-20241022')).toMatchObject({ version: [3, 5], tier: 2, date: 20241022 });
    expect(v('claude-sonnet-4')).toMatchObject({ version: [4] });
    expect(v('claude-opus-4.1')).toMatchObject({ version: [4, 1] });
    expect(v('gpt-5.5')).toMatchObject({ line: 'gpt', version: [5, 5], tier: 1 });
    expect(v('gpt-5.5-mini')).toMatchObject({ version: [5, 5], tier: 2 });
    expect(v('gpt-5-nano')).toMatchObject({ version: [5], tier: 3 });
    expect(v('gpt-4o')).toMatchObject({ line: 'gpt', version: [4] });
    expect(v('gpt-4o-2024-08-06')).toMatchObject({ version: [4], date: 20240806 });
    expect(v('gpt-4-0125-preview')).toMatchObject({ version: [4] });
    expect(v('gpt-4-32k')).toMatchObject({ version: [4] });
    expect(v('gpt-4.1-2025-04-14')).toMatchObject({ version: [4, 1], date: 20250414 });
    expect(v('o3')).toMatchObject({ line: 'o', version: [3] });
    expect(v('o4-mini')).toMatchObject({ line: 'o', version: [4], tier: 2 });
    expect(v('gemini-2.5-flash-lite')).toMatchObject({ line: 'gemini', version: [2, 5], tier: 3 });
    expect(v('gemini-2.0-flash-001')).toMatchObject({ version: [2, 0], tier: 2 });
    expect(v('gemini-3-pro-preview')).toMatchObject({ version: [3], tier: 0 });
    expect(v('grok-4.7')).toMatchObject({ line: 'grok', version: [4, 7] });
    expect(v('llama3.3:70b')).toMatchObject({ line: 'llama', version: [3, 3] });
    expect(v('llama-3.1-70b-versatile')).toMatchObject({ version: [3, 1] });
    expect(v('qwen2.5-coder:32b')).toMatchObject({ line: 'qwen', version: [2, 5] });
    expect(v('mistral-7b-instruct')).toMatchObject({ line: 'mistral', version: [] });
    expect(v('gpt-oss-120b')).toMatchObject({ version: [] });
    expect(v('kimi-k2')).toMatchObject({ line: 'kimi', version: [2] });
    expect(v('deepseek-r1')).toMatchObject({ version: [1] });
    expect(v('big-pickle')).toMatchObject({ line: 'big', version: [] });
    // Prefixes of routers and clouds are not part of the model's name.
    expect(v('anthropic/claude-sonnet-4.5')).toMatchObject({ line: 'claude', version: [4, 5] });
    expect(v('us.anthropic.claude-3-5-sonnet-20241022-v2:0')).toMatchObject({ line: 'claude', version: [3, 5], date: 20241022 });
    expect(v('accounts/fireworks/models/llama-v3p1-70b-instruct').line).toBe('llama');
    // An alias is read through the model it stands for.
    expect(v('opus', 'claude-opus-5-5')).toMatchObject({ line: 'claude', version: [5, 5], tier: 0 });
    expect(v('sonnet')).toMatchObject({ line: 'sonnet', version: [] });
  });
});

describe('newestFirst', () => {
  it('one maker: newest version first, larger before smaller within a version', () => {
    expect(order('claude-haiku-4-5', 'claude-opus-4-1', 'claude-opus-5-5', 'claude-sonnet-4-5', 'claude-sonnet-5-5', 'claude-3-5-sonnet-20241022', 'claude-haiku-5-5', 'claude-opus-5', 'claude-3-haiku-20240307')).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-opus-5',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'claude-opus-4-1',
      'claude-3-5-sonnet-20241022',
      'claude-3-haiku-20240307',
    ]);
    expect(order('gpt-4.1', 'gpt-4o', 'gpt-5', 'gpt-5-mini', 'gpt-5.5', 'gpt-5.5-mini', 'gpt-5.5-pro', 'gpt-5-nano', 'gpt-3.5-turbo', 'gpt-4.1-mini')).toEqual(['gpt-5.5-pro', 'gpt-5.5', 'gpt-5.5-mini', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-3.5-turbo']);
    expect(order('gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-2.5-pro', 'gemini-3.8-pro', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-001')).toEqual(['gemini-3.8-pro', 'gemini-3.8-flash', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash-001']);
    // 10 is newer than 9: numbers, not text.
    expect(order('grok-9', 'grok-10', 'grok-4.7', 'grok-4.10')).toEqual(['grok-10', 'grok-9', 'grok-4.10', 'grok-4.7']);
  });

  it('several makers under one provider: the newest of every line first, then the one before it of each', () => {
    expect(order('claude-sonnet-4-5', 'gemini-2.5-pro', 'gpt-5', 'claude-sonnet-5-5', 'gpt-5.5', 'gemini-3.8-pro', 'grok-4.7', 'gpt-4.1', 'claude-opus-5-5', 'o3', 'o4-mini')).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gemini-3.8-pro',
      'gpt-5.5',
      'grok-4.7',
      'o4-mini',
      'claude-sonnet-4-5',
      'gemini-2.5-pro',
      'gpt-5',
      'o3',
      'gpt-4.1',
    ]);
  });

  it('a newer snapshot of the same version comes first, and names without a version count as current', () => {
    expect(order('gpt-4o-2024-05-13', 'gpt-4o-2024-08-06', 'gpt-4o')).toEqual(['gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-2024-05-13']);
    expect(order('claude-opus-4-1', 'big-pickle', 'claude-opus-5-5', 'default')).toEqual(['default', 'big-pickle', 'claude-opus-5-5', 'claude-opus-4-1']);
  });

  it('Claude Code aliases sort by the model they stand for; the default stays on top', () => {
    const list = [
      { modelId: 'claude-opus-5', name: 'Opus 5' },
      { modelId: 'haiku', resolvedId: 'claude-haiku-5-5', name: 'Haiku' },
      { modelId: 'default', name: 'Default (recommended)' },
      { modelId: 'claude-sonnet-4-5', name: 'Sonnet 4.5' },
      { modelId: 'opus', resolvedId: 'claude-opus-5-5', name: 'Opus' },
      { modelId: 'sonnet', resolvedId: 'claude-sonnet-5-5', name: 'Sonnet' },
    ];
    expect(newestFirst(list).map((m) => m.modelId)).toEqual(['default', 'opus', 'sonnet', 'haiku', 'claude-opus-5', 'claude-sonnet-4-5']);
  });

  it('does not change the list it was given, keeps every model, and is stable', () => {
    const input = models('b-1', 'a-1', 'a-2', 'zeta', 'alpha');
    const copy = [...input];
    const out = newestFirst(input);
    expect(input).toEqual(copy);
    expect(out).toHaveLength(5);
    expect(new Set(out)).toEqual(new Set(input));
    expect(newestFirst(out)).toEqual(out);
    expect(newestFirst([])).toEqual([]);
  });
});

describe('shortList', () => {
  const m = (providerId: string, modelId: string) => ({ providerId, modelId });
  const providers = [{ models: [m('a', 'a3'), m('a', 'a2'), m('a', 'a1')] }, { models: [m('b', 'b2'), m('b', 'b1')] }, { models: [m('c', 'c1')] }];
  const ids = (list: { modelId: string }[]) => list.map((x) => x.modelId);

  it('takes the newest of every provider in turn', () => {
    expect(ids(shortList(providers, undefined))).toEqual(['a3', 'b2', 'c1', 'a2', 'b1']);
  });
  it('puts the model in use first, then the ones picked lately', () => {
    expect(ids(shortList(providers, m('a', 'a1'), [m('b', 'b1'), m('a', 'a1'), m('x', 'gone')]))).toEqual(['a1', 'b1', 'a3', 'b2', 'c1']);
  });
  it('never repeats a model and never exceeds the limit', () => {
    expect(ids(shortList(providers, m('a', 'a3'), [], 3))).toEqual(['a3', 'b2', 'c1']);
    expect(shortList([], m('a', 'a3'))).toEqual([]);
  });
});
