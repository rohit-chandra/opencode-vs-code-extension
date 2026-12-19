// Recogniser thread (worker_threads) inside the engine child process. Turns 16 kHz audio into
// text with sherpa-onnx. decode() is synchronous and takes ~0.2 s per 560 ms chunk on a slow CPU,
// so it runs here and not on the thread that drains the microphone.
//
// Rules from the feasibility measurements (see voice/README.md):
// - one long-lived online stream per recogniser, `reset()` between recordings (a new stream per
//   recording leaks ~7 MB of native memory each time);
// - always feed 16 kHz (another rate aborts the process natively), so everything is resampled here
//   with sherpa's LinearResampler first;
// - never reset on endpoints during one recording (that ate the first word of the next phrase):
//   the text keeps growing and GrowingText splits it into final and partial;
// - a streaming model works as hard on silence as on speech, so a SpeechGate (Silero VAD) lets
//   only speech and its edges through to it;
// - `enableExternalBuffer = false` wherever sherpa hands back audio (Electron refuses external buffers).

import { parentPort } from 'node:worker_threads';
import { GrowingText, SAMPLE_RATE, Segmenter, SpeechGate, encodeWav, type VadLike } from '../audio';
import { GATE_THRESHOLD, moonshineConfig, onlineConfig, vadConfig } from '../models';
import { nativeModule } from './capture';
import type { FromChild, ModelLoad, ToWorker } from './protocol';

interface OnlineStream {
  acceptWaveform(o: { sampleRate: number; samples: Float32Array }): void;
  setOption(k: string, v: string): void;
}
interface OnlineRecognizer {
  createStream(): OnlineStream;
  isReady(s: OnlineStream): boolean;
  decode(s: OnlineStream): void;
  isEndpoint(s: OnlineStream): boolean;
  reset(s: OnlineStream): void;
  getResult(s: OnlineStream): { text: string };
}
interface OfflineStream {
  acceptWaveform(o: { sampleRate: number; samples: Float32Array }): void;
}
interface OfflineRecognizer {
  createStream(): OfflineStream;
  decode(s: OfflineStream): void;
  getResult(s: OfflineStream): { text: string };
}
interface Resampler {
  resample(s: Float32Array): Float32Array;
}
interface Sherpa {
  OnlineRecognizer: new (c: unknown) => OnlineRecognizer;
  OfflineRecognizer: new (c: unknown) => OfflineRecognizer;
  Vad: new (c: unknown, bufferSec: number) => VadLike;
  LinearResampler: new (from: number, to: number) => Resampler;
}

const port = parentPort;
if (!port) throw new Error('recognizer.js must run as a worker thread');
const post = (m: FromChild) => port.postMessage(m);

let sherpa: Sherpa | undefined;
const lib = (): Sherpa => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  sherpa ??= require(nativeModule('sherpa-onnx-node')) as Sherpa;
  return sherpa;
};

const now = () => Number(process.hrtime.bigint()) / 1e9;

// Loaded models stay loaded between recordings (loading Nemotron takes 2-3 s); the child process
// is ended by the extension host after a few idle minutes, which frees them.
const online = new Map<string, { rec: OnlineRecognizer; stream: OnlineStream }>();
const offline = new Map<string, OfflineRecognizer>();
const vads = new Map<string, VadLike>();
const resamplers = new Map<number, Resampler>();

interface Run {
  rid: number;
  mode: 'local' | 'byok';
  model?: ModelLoad;
  language?: string;
  threads: number;
  hotwordsFile?: string;
  vadPath?: string;
  provider: string;
  // online
  on?: { rec: OnlineRecognizer; stream: OnlineStream };
  gate?: SpeechGate;
  growing: GrowingText;
  lastPartial: string;
  // offline / byok
  seg?: Segmenter;
  off?: OfflineRecognizer;
  sinceLastPartial: number;
  partialEvery: number;
  // speed
  audioSec: number;
  decodeSec: number;
  lastSpeedPost: number;
  seq: number;
}

let run: Run | undefined;

function getVad(file: string, maxSpeech: number, threshold = 0.5): VadLike {
  const key = `${file}|${maxSpeech}|${threshold}`;
  let v = vads.get(key);
  if (!v) {
    v = new (lib().Vad)(vadConfig(file, maxSpeech, threshold), 60);
    vads.set(key, v);
  }
  v.reset();
  return v;
}

function load(r: Run, model: ModelLoad): void {
  const t0 = Date.now();
  if (model.kind === 'online-transducer') {
    const key = `${model.dir}|${r.threads}|${r.hotwordsFile ?? ''}|${r.provider}`;
    let o = online.get(key);
    if (!o) {
      const rec = new (lib().OnlineRecognizer)(onlineConfig(model.dir, r.threads, r.hotwordsFile, r.provider));
      o = { rec, stream: rec.createStream() };
      online.set(key, o);
    }
    o.rec.reset(o.stream);
    if (model.perStreamLanguage) o.stream.setOption('language', r.language && r.language !== 'auto' ? r.language : 'auto');
    if (model.leadSilenceSec > 0) o.stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: new Float32Array(Math.round(SAMPLE_RATE * model.leadSilenceSec)) });
    r.on = o;
    // Without the pause detector's file (an install from before it was fetched) everything is decoded, as before.
    r.gate = r.vadPath ? new SpeechGate(getVad(r.vadPath, 20, GATE_THRESHOLD)) : undefined;
    r.off = undefined;
    r.seg = undefined;
  } else {
    const key = `${model.dir}|${r.threads}|${r.provider}`;
    let rec = offline.get(key);
    if (!rec) {
      rec = new (lib().OfflineRecognizer)(moonshineConfig(model.dir, r.threads, r.provider));
      offline.set(key, rec);
    }
    if (!r.vadPath) throw new Error('The voice activity model (silero_vad.onnx) is missing. Download the model again.');
    r.off = rec;
    r.on = undefined;
    r.gate = undefined;
    r.seg = new Segmenter(getVad(r.vadPath, 20));
  }
  r.model = model;
  r.growing.reset();
  r.lastPartial = '';
  r.audioSec = 0;
  r.decodeSec = 0;
  r.lastSpeedPost = 0;
  post({ t: 'loaded', rid: r.rid, model: model.id, ms: Date.now() - t0 });
}

function resample(samples: Float32Array, rate: number): Float32Array {
  if (rate === SAMPLE_RATE) return samples;
  let rs = resamplers.get(rate);
  if (!rs) {
    rs = new (lib().LinearResampler)(rate, SAMPLE_RATE);
    resamplers.set(rate, rs);
  }
  return rs.resample(samples);
}

function decodeOffline(rec: OfflineRecognizer, samples: Float32Array): string {
  const s = rec.createStream();
  s.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
  rec.decode(s);
  return rec.getResult(s).text.trim();
}

function speed(r: Run): void {
  if (r.audioSec - r.lastSpeedPost >= 1 && r.audioSec <= 20) {
    r.lastSpeedPost = r.audioSec;
    post({ t: 'speed', rid: r.rid, model: r.model?.id ?? 'vad', audioSec: r.audioSec, decodeSec: r.decodeSec });
  }
}

function feed(r: Run, samples: Float32Array): void {
  const t0 = now();
  if (r.mode === 'byok') {
    for (const seg of r.seg?.push(samples) ?? []) post({ t: 'segment', rid: r.rid, seq: r.seq++, wav: encodeWav(seg.samples), startSec: seg.startSec });
  } else if (r.on) {
    const { rec, stream } = r.on;
    // In silence the gate hands back nothing and the model is left alone.
    const heard = r.gate ? r.gate.push(samples) : samples;
    if (heard) {
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: heard });
      while (rec.isReady(stream)) rec.decode(stream);
      const out = r.growing.update(rec.getResult(stream).text, rec.isEndpoint(stream));
      if (out.final) post({ t: 'final', rid: r.rid, text: out.final });
      if (out.partial !== r.lastPartial) {
        r.lastPartial = out.partial;
        post({ t: 'partial', rid: r.rid, text: out.partial });
      }
      // "Can it keep up" compares the work with the audio the model was given, not with the silence it skipped.
      r.audioSec += heard.length / SAMPLE_RATE;
      r.decodeSec += now() - t0;
      speed(r);
    }
    return;
  } else if (r.off && r.seg) {
    const done = r.seg.push(samples);
    for (const seg of done) {
      const text = decodeOffline(r.off, seg.samples);
      if (text) post({ t: 'final', rid: r.rid, text });
      r.lastPartial = '';
      post({ t: 'partial', rid: r.rid, text: '' });
      r.sinceLastPartial = 0;
    }
    // Moonshine is not a streaming model: partials come from decoding the speech so far again,
    // every 0.5 s, less often when one decode takes long (long utterances).
    r.sinceLastPartial += samples.length / SAMPLE_RATE;
    if (!done.length && r.sinceLastPartial >= r.partialEvery) {
      r.sinceLastPartial = 0;
      const cur = r.seg.currentSpeech();
      if (cur && cur.length > 0.3 * SAMPLE_RATE) {
        const a = now();
        const text = decodeOffline(r.off, cur);
        r.partialEvery = Math.max(0.5, 2 * (now() - a));
        if (text !== r.lastPartial) {
          r.lastPartial = text;
          post({ t: 'partial', rid: r.rid, text });
        }
      }
    }
  }
  r.audioSec += samples.length / SAMPLE_RATE;
  r.decodeSec += now() - t0;
  speed(r);
}

/** End of a recording (or of one model's part of it, before a switch): everything left becomes final. */
function finish(r: Run, cancel: boolean): number {
  let segments = 0;
  if (r.mode === 'byok' && r.seg) {
    if (!cancel)
      for (const seg of r.seg.flush()) {
        post({ t: 'segment', rid: r.rid, seq: r.seq++, wav: encodeWav(seg.samples), startSec: seg.startSec });
        segments++;
      }
    r.seg.reset();
  } else if (r.on) {
    const { rec, stream } = r.on;
    if (!cancel) {
      // A second of silence lets the last 560 ms chunk and its look-ahead through.
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: new Float32Array(SAMPLE_RATE) });
      while (rec.isReady(stream)) rec.decode(stream);
      const rest = r.growing.finish(rec.getResult(stream).text);
      if (rest) post({ t: 'final', rid: r.rid, text: rest });
    }
    rec.reset(stream);
    r.gate?.reset();
  } else if (r.off && r.seg) {
    if (!cancel)
      for (const seg of r.seg.flush()) {
        const text = decodeOffline(r.off, seg.samples);
        if (text) post({ t: 'final', rid: r.rid, text });
      }
    r.seg.reset();
  }
  if (!cancel && r.lastPartial) post({ t: 'partial', rid: r.rid, text: '' });
  r.lastPartial = '';
  return segments;
}

port.on('message', (m: ToWorker) => {
  try {
    if (m.t === 'begin') {
      const r: Run = {
        rid: m.rid,
        mode: m.mode,
        language: m.language,
        threads: m.threads,
        hotwordsFile: m.hotwordsFile,
        vadPath: m.vadPath,
        provider: m.provider ?? 'cpu',
        growing: new GrowingText(),
        lastPartial: '',
        sinceLastPartial: 0,
        partialEvery: 0.5,
        audioSec: 0,
        decodeSec: 0,
        lastSpeedPost: 0,
        seq: 0,
      };
      run = r;
      if (m.mode === 'byok') {
        if (!m.vadPath) throw new Error('The voice activity model (silero_vad.onnx) is missing.');
        const t0 = Date.now();
        r.seg = new Segmenter(getVad(m.vadPath, 30));
        post({ t: 'loaded', rid: r.rid, model: 'vad', ms: Date.now() - t0 });
      } else if (m.model) load(r, m.model);
      else throw new Error('No model to load.');
    } else if (m.t === 'switch') {
      if (!run || run.rid !== m.rid) return;
      finish(run, false);
      load(run, m.model);
    } else if (m.t === 'audio') {
      if (!run || run.rid !== m.rid) return;
      feed(run, resample(m.samples, m.sampleRate));
    } else if (m.t === 'end') {
      if (!run || run.rid !== m.rid) {
        post({ t: 'flushed', rid: m.rid, cancelled: m.cancel, segments: 0 });
        return;
      }
      const segments = finish(run, m.cancel);
      run = undefined;
      post({ t: 'flushed', rid: m.rid, cancelled: m.cancel, segments });
    }
  } catch (e) {
    const rid = 'rid' in m ? m.rid : 0;
    post({ t: 'error', rid, message: e instanceof Error ? e.message : String(e) });
    if (m.t === 'end') post({ t: 'flushed', rid, cancelled: m.cancel, segments: 0 });
    if (run && run.rid === rid) run = undefined;
  }
});
