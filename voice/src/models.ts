// The speech models OpenHub Voice can download, and how each one is loaded.
//
// Pure module (only node:path). Every file comes from the `asr-models` release of
// github.com/k2-fsa/sherpa-onnx; nothing is redistributed by OpenHub. Sizes and SHA-256 were
// taken from the files downloaded from that release on 2026-12-18; a download that does not match
// both is thrown away.

import * as path from 'node:path';
import type { Licence, ModelId } from './contract';

export const ASSET_BASE_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models';

export interface Asset {
  file: string;
  sizeBytes: number;
  sha256: string;
}

export type ModelKind = 'online-transducer' | 'offline-moonshine';

export interface ModelSpec {
  id: ModelId;
  name: string;
  kind: ModelKind;
  archive: Asset;
  /** The folder the archive unpacks to (its single top-level folder). */
  folder: string;
  /** Files that must exist after unpacking (relative to the model folder). */
  files: string[];
  languages: string[];
  /** Feed this much silence before the speech of every recording. */
  leadSilenceSec: number;
  /** Whether the stream takes a `language` option. */
  perStreamLanguage: boolean;
  supportsHotwords: boolean;
  licence: Licence;
}

/** Codes the multilingual Nemotron model knows (from the model's own prompt dictionary, one per language). */
export const MULTI_LANGUAGES = [
  'af-ZA', 'am-ET', 'ar', 'ay-BO', 'az-AZ', 'bg', 'bn-IN', 'cs', 'da', 'de', 'el', 'en', 'en-GB', 'es', 'es-ES', 'et', 'fa-IR', 'fi', 'fr', 'fr-CA',
  'gn-PY', 'gu-IN', 'ha-NG', 'haw-US', 'he-IL', 'hi', 'hr', 'hu', 'hy-AM', 'id-ID', 'ig-NG', 'it', 'ja-JP', 'ka-GE', 'km-KH', 'kn-IN', 'ko', 'ku-TR',
  'ky-KG', 'ln-CD', 'lt', 'lv', 'mi-NZ', 'ml-IN', 'mr-IN', 'ms-MY', 'mt-MT', 'nah-MX', 'nb', 'ne-NP', 'nl', 'nn', 'no', 'ny-MW', 'or-KE', 'pl', 'pt',
  'pt-BR', 'qu-PE', 'ro', 'ru', 'rw-RW', 'si-LK', 'sk', 'sl', 'sm-WS', 'so-SO', 'sv', 'sw-KE', 'ta-IN', 'te-IN', 'tg-TJ', 'th-TH', 'to-TO', 'tr', 'uk',
  'ur-PK', 'uz-UZ', 'vi-VN', 'yo-NG', 'zh-CN', 'zh-TW', 'zu-ZA',
];

const TRANSDUCER_FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'];

export const MODELS: Record<ModelId, ModelSpec> = {
  'nemotron-en': {
    id: 'nemotron-en',
    name: 'Nemotron Speech Streaming (English)',
    kind: 'online-transducer',
    archive: {
      file: 'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25.tar.bz2',
      sizeBytes: 463_945_051,
      sha256: '78e2b79fcf7271553a74402a76b771b09ea40117a39566a79f52235b23db6358',
    },
    folder: 'sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25',
    files: TRANSDUCER_FILES,
    languages: ['en'],
    leadSilenceSec: 0.5,
    perStreamLanguage: false,
    supportsHotwords: true,
    licence: {
      name: 'NVIDIA Open Model License',
      url: 'https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-open-model-license/',
      notice: 'Licensed by NVIDIA Corporation under the NVIDIA Open Model License',
    },
  },
  'nemotron-multi': {
    id: 'nemotron-multi',
    name: 'Nemotron 3.5 ASR Streaming (many languages)',
    kind: 'online-transducer',
    archive: {
      file: 'sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11.tar.bz2',
      sizeBytes: 475_271_763,
      sha256: 'c6bf5e0df765f9d5b43bc9e0536d4b4b3e7d40bdf5ecf13e45f134c51c05ae3a',
    },
    folder: 'sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11',
    files: TRANSDUCER_FILES,
    languages: MULTI_LANGUAGES,
    leadSilenceSec: 0.5,
    perStreamLanguage: true,
    supportsHotwords: true,
    licence: { name: 'OpenMDW License Agreement 1.1', url: 'https://github.com/OpenMDW/openmdw' },
  },
  'moonshine-en': {
    id: 'moonshine-en',
    name: 'Moonshine Tiny (English, light)',
    kind: 'offline-moonshine',
    archive: {
      file: 'sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27.tar.bz2',
      sizeBytes: 29_858_559,
      sha256: '9ec31b342d8fa3240c3b81b8f82e1cf7e3ac467c93ca5a999b741d5887164f8d',
    },
    folder: 'sherpa-onnx-moonshine-tiny-en-quantized-2026-02-27',
    files: ['encoder_model.ort', 'decoder_model_merged.ort', 'tokens.txt'],
    languages: ['en'],
    leadSilenceSec: 0,
    perStreamLanguage: false,
    supportsHotwords: false,
    licence: { name: 'MIT License', url: 'https://github.com/moonshine-ai/moonshine/blob/main/LICENSE' },
  },
};

/** Silero VAD: finds pauses for Moonshine and for BYOK. Downloaded with the first model. */
export const VAD_ASSET: Asset = {
  file: 'silero_vad.onnx',
  sizeBytes: 643_854,
  sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
};
export const VAD_LICENCE: Licence = { name: 'MIT License', url: 'https://github.com/snakers4/silero-vad/blob/master/LICENSE' };

/** Where a model lives inside the add-on's storage folder. */
export const modelDir = (root: string, id: ModelId): string => path.join(root, 'models', id);
export const vadPath = (root: string): string => path.join(root, 'models', VAD_ASSET.file);
/** Written last, after every file was checked: a folder without it is an unfinished install. */
export const INSTALLED_MARKER = '.installed.json';

const isEnglish = (lang: string | undefined) => !lang || lang === 'auto' || /^en([-_]|$)/i.test(lang);

/**
 * Which model to use when OpenHub does not name one: English goes to Nemotron EN (or the light
 * Moonshine), anything else to the multilingual model. Returns undefined when none that fits is
 * installed.
 */
export function chooseModel(language: string | undefined, installed: ReadonlySet<ModelId>): ModelId | undefined {
  if (isEnglish(language)) {
    for (const id of ['nemotron-en', 'moonshine-en', 'nemotron-multi'] as const) if (installed.has(id)) return id;
    return undefined;
  }
  return installed.has('nemotron-multi') ? 'nemotron-multi' : undefined;
}

/** English-only models refuse another language instead of silently writing nonsense. */
export function languageFits(id: ModelId, language: string | undefined): boolean {
  return MODELS[id].perStreamLanguage || isEnglish(language);
}

/** onnxruntime threads: 2 was clearly faster than 1 on a 2-core machine; more than 4 does not help. */
export const recognitionThreads = (cpus: number): number => (cpus <= 1 ? 1 : Math.max(2, Math.min(4, Math.floor(cpus / 2))));

/**
 * onnxruntime's worker threads keep a core busy for a while after each piece of work, waiting for
 * the next one ("spinning"). Dictation hands them work for a fraction of every second, so that
 * wait is most of what they do: measured with Nemotron on 2 threads, 1.12 s of CPU for each second
 * of speech with spinning, 0.76 s without, at the same speed. sherpa-onnx reads onnxruntime
 * session options from a file named after the provider (`cpu:<file>`), `SessionConfig.` lines.
 */
export const ORT_CONFIG_FILE = 'onnxruntime.conf';
export const ORT_CONFIG = ['SessionConfig.session.intra_op.allow_spinning=0', 'SessionConfig.session.inter_op.allow_spinning=0', ''].join('\n');
/** The provider string for a model config: with the options file when there is one. */
export const cpuProvider = (configFile?: string): string => (configFile ? `cpu:${configFile}` : 'cpu');

/** The speech gate listens a little more keenly than the pause detector: a missed quiet word is worse than some extra work. */
export const GATE_THRESHOLD = 0.4;

/** The sherpa-onnx `OnlineRecognizer` config for a transducer model (plain object). */
export function onlineConfig(dir: string, threads: number, hotwordsFile?: string, provider = 'cpu'): Record<string, unknown> {
  return {
    featConfig: { sampleRate: 16000, featureDim: 128 },
    modelConfig: {
      transducer: {
        encoder: path.join(dir, 'encoder.int8.onnx'),
        decoder: path.join(dir, 'decoder.int8.onnx'),
        joiner: path.join(dir, 'joiner.int8.onnx'),
      },
      tokens: path.join(dir, 'tokens.txt'),
      numThreads: threads,
      provider,
      debug: 0,
    },
    // Hotwords need beam search (measured: about 15% slower), so greedy otherwise.
    decodingMethod: hotwordsFile ? 'modified_beam_search' : 'greedy_search',
    maxActivePaths: 4,
    enableEndpoint: true,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: 1.2,
    rule3MinUtteranceLength: 20,
    ...(hotwordsFile ? { hotwordsFile, hotwordsScore: 1.5 } : {}),
  };
}

export function moonshineConfig(dir: string, threads: number, provider = 'cpu'): Record<string, unknown> {
  return {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      moonshine: { encoder: path.join(dir, 'encoder_model.ort'), mergedDecoder: path.join(dir, 'decoder_model_merged.ort') },
      tokens: path.join(dir, 'tokens.txt'),
      numThreads: threads,
      provider,
      debug: 0,
    },
  };
}

export function vadConfig(model: string, maxSpeechSec = 30, threshold = 0.5): Record<string, unknown> {
  return {
    sileroVad: { model, threshold, minSpeechDuration: 0.25, minSilenceDuration: 0.5, maxSpeechDuration: maxSpeechSec, windowSize: 512 },
    sampleRate: 16000,
    debug: false,
    numThreads: 1,
  };
}

/**
 * Pre-tokenised hotwords. The model bundles ship no BPE vocabulary, so sherpa-onnx cannot split
 * words itself; it accepts lines that are already tokens from tokens.txt. Greedy longest match
 * per word ("▁" marks a word start). A term that cannot be written in the model's tokens is left out.
 */
export function tokeniseHotwords(terms: readonly string[], tokensTxt: string): string[] {
  const vocab = new Set(
    tokensTxt
      .split('\n')
      .map((l) => l.replace(/\s+-?\d+\s*$/, ''))
      .filter(Boolean),
  );
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const term of terms) {
    const toks: string[] = [];
    let ok = true;
    for (const w of term.split(/\s+/).filter(Boolean)) {
      let s = '\u2581' + w;
      while (s.length && ok) {
        let n = s.length;
        while (n > 0 && !vocab.has(s.slice(0, n))) n--;
        if (n === 0) ok = false;
        else {
          toks.push(s.slice(0, n));
          s = s.slice(n);
        }
      }
      if (!ok) break;
    }
    const line = toks.join(' ');
    if (ok && line && !seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines;
}
