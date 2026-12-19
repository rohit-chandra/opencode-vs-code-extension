// Pure audio helpers: level meter, mono mix-down, WAV encoding and reading, transcript
// bookkeeping, pause-based segmentation and the "can it keep up" check. No Node or vscode APIs
// beyond Buffer, so all of it is unit-tested.

export const SAMPLE_RATE = 16000;

// ---------------------------------------------------------------------------------------------
// Level

/**
 * Turns microphone samples into a 0..1 level for the waveform, at most `perSecond` values a
 * second. RMS in dBFS, mapped from -60 dB (0) to 0 dB (1); it rises at once and falls slowly, so
 * the bars do not flicker between words.
 */
export class LevelMeter {
  private level = 0;
  private lastEmitMs = -Infinity;
  private peak = 0;
  constructor(
    private readonly perSecond = 30,
    private readonly decayPerSecond = 3,
  ) {}

  /** Feeds a chunk; returns a level to send, or undefined when it is too soon for another one. */
  push(samples: Float32Array, nowMs: number, chunkSec = samples.length / SAMPLE_RATE): number | undefined {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      sum += v * v;
      const a = v < 0 ? -v : v;
      if (a > this.peak) this.peak = a;
    }
    const rms = samples.length ? Math.sqrt(sum / samples.length) : 0;
    const target = rmsToLevel(rms);
    if (target >= this.level) this.level = target;
    else this.level = Math.max(target, this.level - this.decayPerSecond * chunkSec);
    if (nowMs - this.lastEmitMs < 1000 / this.perSecond) return undefined;
    this.lastEmitMs = nowMs;
    return Math.round(this.level * 1000) / 1000;
  }

  /** Loudest absolute sample seen so far (0..1). */
  get peakLevel(): number {
    return Math.min(1, this.peak);
  }
}

export function rmsToLevel(rms: number): number {
  if (!(rms > 0)) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

/** Interleaved frames to mono by averaging the channels. */
export function toMono(data: Float32Array, channels: number): Float32Array {
  if (channels <= 1) return data;
  const frames = Math.floor(data.length / channels);
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let c = 0; c < channels; c++) s += data[f * channels + c];
    out[f] = s / channels;
  }
  return out;
}

/** Signed 16-bit little-endian PCM to floats in -1..1. */
export function s16leToFloat(buf: Buffer): Float32Array {
  const n = Math.floor(buf.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2) / 32768;
  return out;
}

/** Integer and float sample arrays from a capture device, as floats in -1..1. */
export function toFloat32(data: ArrayLike<number> & { BYTES_PER_ELEMENT?: number }, format: string): Float32Array {
  if (data instanceof Float32Array) return data;
  const scale: Record<string, [number, number]> = { i16: [32768, 0], i32: [2147483648, 0], u8: [128, 128], u16: [32768, 32768], f64: [1, 0], i8: [128, 0] };
  const [div, off] = scale[format] ?? [1, 0];
  const out = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = (data[i] - off) / div;
  return out;
}

// ---------------------------------------------------------------------------------------------
// WAV

/** 16-bit PCM mono WAV, the form `/audio/transcriptions` endpoints accept everywhere. */
export function encodeWav(samples: Float32Array, sampleRate = SAMPLE_RATE): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(v < 0 ? v * 32768 : v * 32767), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Reads a PCM16 / PCM32 / float32 WAV (any channel count) into mono floats. */
export function decodeWav(buf: Buffer): { samples: Float32Array; sampleRate: number } {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Not a WAV file.');
  let off = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      let format = buf.readUInt16LE(body);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(body + 24);
      fmt = { format, channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data before its format.');
      const end = Math.min(buf.length, body + size);
      const bytes = fmt.bits / 8;
      const n = Math.floor((end - body) / bytes);
      const inter = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const p = body + i * bytes;
        if (fmt.format === 3 && fmt.bits === 32) inter[i] = buf.readFloatLE(p);
        else if (fmt.bits === 16) inter[i] = buf.readInt16LE(p) / 32768;
        else if (fmt.bits === 32) inter[i] = buf.readInt32LE(p) / 2147483648;
        else if (fmt.bits === 8) inter[i] = (buf[p] - 128) / 128;
        else throw new Error(`WAV with ${fmt.bits}-bit samples is not supported.`);
      }
      return { samples: toMono(inter, fmt.channels), sampleRate: fmt.rate };
    }
    off = body + size + (size % 2);
  }
  throw new Error('WAV without data.');
}

// ---------------------------------------------------------------------------------------------
// Transcript

/** Joins finalised pieces with one space (none around CJK text, which has no spaces). */
export function joinText(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  const cjk = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;
  return cjk.test(a.slice(-1)) && cjk.test(b[0]) ? a + b : `${a} ${b}`;
}

/**
 * A streaming recogniser that is not reset during a recording returns the whole recording's text
 * each time, growing at the end. This splits it into what is final (up to the last pause) and what
 * is still being spoken.
 */
export class GrowingText {
  private committed = '';
  /** Text of the whole recording so far, and whether the recogniser saw a pause. Returns a newly final piece, if any. */
  update(text: string, endpoint: boolean): { partial: string; final?: string } {
    const rest = this.rest(text);
    if (endpoint && rest) {
      this.committed = text;
      return { partial: '', final: rest };
    }
    return { partial: rest };
  }
  /** At the end of the recording, everything left is final. */
  finish(text: string): string | undefined {
    const rest = this.rest(text);
    this.committed = text;
    return rest || undefined;
  }
  reset(): void {
    this.committed = '';
  }
  private rest(text: string): string {
    if (text.startsWith(this.committed)) return text.slice(this.committed.length).trim();
    // The recogniser rewrote earlier text (rare with greedy search): keep what was said final
    // and take only what goes beyond its length.
    return text.length > this.committed.length ? text.slice(this.committed.length).trim() : '';
  }
}

// ---------------------------------------------------------------------------------------------
// Segmentation by pauses (Silero VAD)

/** The parts of sherpa-onnx's `Vad` this needs. */
export interface VadLike {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  isDetected(): boolean;
  front(enableExternalBuffer?: boolean): { samples: Float32Array; start: number };
  pop(): void;
  flush(): void;
  reset(): void;
}

export interface Segment {
  samples: Float32Array;
  /** Position in the recording, seconds. */
  startSec: number;
}

/**
 * Feeds audio of any chunk size to the VAD in 512-sample windows and hands back finished
 * segments of speech. Also keeps the audio of the speech still going on, for partial results.
 */
export class Segmenter {
  private pending = new Float32Array(0);
  private fed = 0;
  private recent: Float32Array[] = [];
  private recentStart = 0;
  private recentLen = 0;
  private speechFrom: number | undefined;
  constructor(
    private readonly vad: VadLike,
    private readonly window = 512,
    private readonly keepSec = 32,
    private readonly minSegmentSec = 0.2,
  ) {}

  push(samples: Float32Array): Segment[] {
    this.remember(samples);
    const all = new Float32Array(this.pending.length + samples.length);
    all.set(this.pending);
    all.set(samples, this.pending.length);
    let off = 0;
    for (; off + this.window <= all.length; off += this.window) {
      this.vad.acceptWaveform(all.slice(off, off + this.window));
      this.fed += this.window;
      if (this.vad.isDetected()) {
        if (this.speechFrom === undefined) this.speechFrom = Math.max(0, this.fed - Math.round(0.5 * SAMPLE_RATE));
      }
    }
    this.pending = all.slice(off);
    return this.drain();
  }

  /** At the end: the speech that was still going on becomes a segment. */
  flush(): Segment[] {
    if (this.pending.length) {
      const last = new Float32Array(this.window);
      last.set(this.pending);
      this.vad.acceptWaveform(last);
      this.pending = new Float32Array(0);
    }
    this.vad.flush();
    const out = this.drain();
    this.speechFrom = undefined;
    return out;
  }

  /** The audio of speech that has started but not ended yet (with half a second before it), or undefined. */
  currentSpeech(): Float32Array | undefined {
    if (this.speechFrom === undefined || !this.vad.isDetected()) return undefined;
    return this.since(this.speechFrom);
  }

  reset(): void {
    this.vad.reset();
    this.pending = new Float32Array(0);
    this.fed = 0;
    this.recent = [];
    this.recentStart = 0;
    this.recentLen = 0;
    this.speechFrom = undefined;
  }

  private drain(): Segment[] {
    const out: Segment[] = [];
    while (!this.vad.isEmpty()) {
      const seg = this.vad.front(false);
      this.vad.pop();
      // A segment ended: the speech in progress, if any, starts after it.
      this.speechFrom = this.vad.isDetected() ? seg.start + seg.samples.length : undefined;
      if (seg.samples.length >= this.minSegmentSec * SAMPLE_RATE) out.push({ samples: Float32Array.from(seg.samples), startSec: seg.start / SAMPLE_RATE });
    }
    return out;
  }

  private remember(samples: Float32Array): void {
    this.recent.push(samples);
    this.recentLen += samples.length;
    const max = this.keepSec * SAMPLE_RATE;
    while (this.recentLen - this.recent[0].length >= max) {
      const dropped = this.recent.shift() as Float32Array;
      this.recentLen -= dropped.length;
      this.recentStart += dropped.length;
    }
  }

  private since(pos: number): Float32Array {
    const from = Math.max(pos, this.recentStart);
    const out = new Float32Array(this.recentStart + this.recentLen - from);
    let at = this.recentStart;
    let w = 0;
    for (const c of this.recent) {
      const end = at + c.length;
      if (end > from) {
        const s = Math.max(0, from - at);
        out.set(c.subarray(s), w);
        w += c.length - s;
      }
      at = end;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------------------------
// Fewer, larger chunks

/**
 * Capture devices hand over about 10 ms at a time. Joining them into pieces of at least `minSec`
 * means ten thread messages (and ten rounds of the recogniser's bookkeeping) a second instead of
 * a hundred.
 */
export class Batcher {
  private parts: Float32Array[] = [];
  private length = 0;
  constructor(private readonly minSec = 0.1) {}

  /** Adds a chunk; returns a new buffer once at least `minSec` of audio is waiting. */
  push(samples: Float32Array, sampleRate: number): Float32Array | undefined {
    if (!samples.length) return undefined;
    this.parts.push(samples);
    this.length += samples.length;
    return this.length >= this.minSec * sampleRate ? this.flush() : undefined;
  }

  /** What is waiting, as one new buffer (undefined when nothing is). */
  flush(): Float32Array | undefined {
    if (!this.length) return undefined;
    const out = new Float32Array(this.length);
    let at = 0;
    for (const p of this.parts) {
      out.set(p, at);
      at += p.length;
    }
    this.parts = [];
    this.length = 0;
    return out;
  }
}

// ---------------------------------------------------------------------------------------------
// Only speech reaches the streaming model

/**
 * A streaming model costs as much for silence as for speech. This lets audio through to it only
 * around speech: from `preRollSec` before the pause detector hears a voice (it needs a quarter of
 * a second to be sure, and the first word must not be lost) until `hangSec` after the voice
 * stopped (the model needs the trailing silence to finish its last chunk and to see the pause).
 * In between, only the pause detector runs, which costs next to nothing.
 */
export class SpeechGate {
  private pending = new Float32Array(0);
  private recent: Float32Array[] = [];
  private recentLen = 0;
  private fed = 0;
  private lastSpeech = -Infinity;
  private isOpen = false;
  constructor(
    private readonly vad: VadLike,
    private readonly window = 512,
    private readonly preRollSec = 0.64,
    private readonly hangSec = 2,
  ) {}

  get open(): boolean {
    return this.isOpen;
  }

  /** The audio the model should get for this chunk: more than the chunk when speech starts, nothing in silence. */
  push(samples: Float32Array): Float32Array | undefined {
    const all = new Float32Array(this.pending.length + samples.length);
    all.set(this.pending);
    all.set(samples, this.pending.length);
    let off = 0;
    for (; off + this.window <= all.length; off += this.window) {
      this.vad.acceptWaveform(all.slice(off, off + this.window));
      this.fed += this.window;
      if (this.vad.isDetected()) this.lastSpeech = this.fed;
    }
    this.pending = all.slice(off);
    // The detector keeps the segments it found; nobody reads them here.
    while (!this.vad.isEmpty()) this.vad.pop();

    const wasOpen = this.isOpen;
    this.isOpen = this.fed - this.lastSpeech <= this.hangSec * SAMPLE_RATE;
    if (!this.isOpen) {
      this.remember(samples);
      return undefined;
    }
    if (wasOpen) return samples;
    const out = new Float32Array(this.recentLen + samples.length);
    let at = 0;
    for (const c of this.recent) {
      out.set(c, at);
      at += c.length;
    }
    out.set(samples, at);
    this.recent = [];
    this.recentLen = 0;
    return out;
  }

  reset(): void {
    this.vad.reset();
    this.pending = new Float32Array(0);
    this.recent = [];
    this.recentLen = 0;
    this.fed = 0;
    this.lastSpeech = -Infinity;
    this.isOpen = false;
  }

  private remember(samples: Float32Array): void {
    this.recent.push(samples);
    this.recentLen += samples.length;
    const max = this.preRollSec * SAMPLE_RATE;
    while (this.recent.length > 1 && this.recentLen - this.recent[0].length >= max) {
      this.recentLen -= (this.recent.shift() as Float32Array).length;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Can the model keep up?

export interface SpeedSample {
  /** Seconds of audio the recogniser has processed (for a streaming model, only what the speech gate let through). */
  audioSec: number;
  /** Seconds it spent decoding them. */
  decodeSec: number;
}

/**
 * Measured over the first seconds of a recording: a model that needs more than 0.9 s of work for
 * each second of audio falls behind the microphone. Waits for 3 s of audio before deciding and
 * decides once, within the first 15 s.
 */
export function shouldFallBack(s: SpeedSample, threshold = 0.9, minAudioSec = 3, maxAudioSec = 15): 'wait' | 'keep' | 'switch' {
  if (s.audioSec < minAudioSec) return 'wait';
  if (s.audioSec > maxAudioSec) return 'keep';
  return s.decodeSec / s.audioSec > threshold ? 'switch' : 'keep';
}
