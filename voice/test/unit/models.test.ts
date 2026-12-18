import { describe, expect, it } from 'vitest';
import { MODEL_IDS } from '../../src/contract';
import { ASSET_BASE_URL, MODELS, VAD_ASSET, chooseModel, languageFits, onlineConfig, recognitionThreads, tokeniseHotwords } from '../../src/models';

describe('model registry', () => {
  it('has one entry per contract id, each pinned by size and SHA-256', () => {
    expect(Object.keys(MODELS).sort()).toEqual([...MODEL_IDS].sort());
    for (const m of [...Object.values(MODELS).map((x) => x.archive), VAD_ASSET]) {
      expect(m.sizeBytes).toBeGreaterThan(100_000);
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const m of Object.values(MODELS)) {
      expect(m.archive.file).toBe(`${m.folder}.tar.bz2`);
      expect(m.licence.url).toMatch(/^https:\/\//);
      expect(m.languages.length).toBeGreaterThan(0);
    }
    expect(ASSET_BASE_URL).toBe('https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models');
  });

  it('carries NVIDIA\'s required notice on the English Nemotron model', () => {
    expect(MODELS['nemotron-en'].licence).toEqual({
      name: 'NVIDIA Open Model License',
      url: 'https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/',
      notice: 'Licensed by NVIDIA Corporation under the NVIDIA Open Model License',
    });
    expect(MODELS['nemotron-multi'].licence.name).toMatch(/OpenMDW/);
    expect(MODELS['moonshine-en'].licence.name).toBe('MIT License');
  });

  it('the sizes the spike measured', () => {
    expect(MODELS['nemotron-en'].archive.sizeBytes).toBe(463_945_051);
    expect(MODELS['nemotron-multi'].archive.sizeBytes).toBe(475_271_763);
    expect(MODELS['moonshine-en'].archive.sizeBytes).toBe(29_858_559);
    expect(VAD_ASSET.sizeBytes).toBe(643_854);
  });
});

describe('choosing a model', () => {
  const all = new Set(MODEL_IDS);
  it('English goes to Nemotron EN, then Moonshine, then the multilingual model', () => {
    expect(chooseModel(undefined, all)).toBe('nemotron-en');
    expect(chooseModel('en-GB', new Set(['moonshine-en', 'nemotron-multi'] as const))).toBe('moonshine-en');
    expect(chooseModel('auto', new Set(['nemotron-multi'] as const))).toBe('nemotron-multi');
    expect(chooseModel('en', new Set())).toBeUndefined();
  });
  it('other languages need the multilingual model', () => {
    expect(chooseModel('de', all)).toBe('nemotron-multi');
    expect(chooseModel('de', new Set(['nemotron-en'] as const))).toBeUndefined();
  });
  it('English-only models refuse other languages', () => {
    expect(languageFits('nemotron-en', 'de')).toBe(false);
    expect(languageFits('moonshine-en', 'en-US')).toBe(true);
    expect(languageFits('nemotron-multi', 'ja-JP')).toBe(true);
  });
  it('threads: 2 on two cores, never more than 4', () => {
    expect(recognitionThreads(1)).toBe(1);
    expect(recognitionThreads(2)).toBe(2);
    expect(recognitionThreads(8)).toBe(4);
    expect(recognitionThreads(64)).toBe(4);
  });
  it('hotwords switch decoding to beam search', () => {
    expect(onlineConfig('/m', 2).decodingMethod).toBe('greedy_search');
    expect(onlineConfig('/m', 2, '/h.txt')).toMatchObject({ decodingMethod: 'modified_beam_search', hotwordsFile: '/h.txt' });
  });
});

describe('hotwords', () => {
  const tokens = ['<blk> 0', '▁Open 1', 'Hub 2', '▁main 3', '▁m 4', 'a 5', 'in 6', '▁Type 7', 'Script 8', '▁J 9', 'SON 10'].join('\n');
  it('writes each term in the model\'s own tokens, longest match first', () => {
    expect(tokeniseHotwords(['OpenHub', 'main', 'TypeScript JSON'], tokens)).toEqual(['▁Open Hub', '▁main', '▁Type Script ▁J SON']);
  });
  it('leaves out terms it cannot spell, and duplicates', () => {
    expect(tokeniseHotwords(['zzz', 'main', 'main'], tokens)).toEqual(['▁main']);
  });
});
