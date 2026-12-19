// Messages between the extension host, the engine child process and its recogniser thread.
// Plain JSON plus Buffers / Float32Arrays (the child is forked with `serialization: 'advanced'`).

import type { ModelId } from '../contract';
import type { ModelKind } from '../models';

export interface ModelLoad {
  id: ModelId;
  kind: ModelKind;
  dir: string;
  leadSilenceSec: number;
  perStreamLanguage: boolean;
}

export interface StartMsg {
  t: 'start';
  rid: number;
  mode: 'local' | 'byok';
  model?: ModelLoad;
  language?: string;
  hotwordsFile?: string;
  vadPath?: string;
  threads: number;
  /** sherpa-onnx provider string (`cpu` or `cpu:<options file>`). */
  provider?: string;
}

export type ToChild =
  | StartMsg
  | { t: 'switch'; rid: number; model: ModelLoad }
  | { t: 'stop'; rid: number; cancel: boolean }
  | { t: 'test'; seconds: number }
  | { t: 'probe' }
  | { t: 'exit' };

export type FromChild =
  | { t: 'ready' }
  | { t: 'started'; rid: number; source: string; sampleRate: number }
  | { t: 'startFailed'; rid: number; code: 'none' | 'denied' | 'mic'; message: string }
  | { t: 'level'; rid: number; value: number }
  | { t: 'partial'; rid: number; text: string }
  | { t: 'final'; rid: number; text: string }
  | { t: 'segment'; rid: number; seq: number; wav: Buffer; startSec: number }
  | { t: 'speed'; rid: number; model: ModelId | 'vad'; audioSec: number; decodeSec: number }
  | { t: 'loaded'; rid: number; model: ModelId | 'vad'; ms: number }
  | { t: 'micError'; rid: number; code: 'none' | 'denied' | 'mic'; message: string }
  | { t: 'error'; rid: number; message: string }
  | { t: 'flushed'; rid: number; cancelled: boolean; segments: number }
  | { t: 'testResult'; ok: boolean; mic: 'ok' | 'none' | 'denied' | 'unknown'; peakLevel: number; message?: string }
  | { t: 'probeResult'; mic: 'ok' | 'none' | 'unknown'; source: string; detail?: string };

/** Main thread of the child → recogniser thread. */
export type ToWorker =
  | { t: 'begin'; rid: number; mode: 'local' | 'byok'; model?: ModelLoad; language?: string; hotwordsFile?: string; vadPath?: string; threads: number; provider?: string }
  | { t: 'switch'; rid: number; model: ModelLoad }
  | { t: 'audio'; rid: number; samples: Float32Array; sampleRate: number }
  | { t: 'end'; rid: number; cancel: boolean };
