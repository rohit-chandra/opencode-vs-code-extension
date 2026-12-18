import { describe, expect, it } from 'vitest';
import { GrowingText, LevelMeter, Segmenter, decodeWav, encodeWav, joinText, rmsToLevel, s16leToFloat, shouldFallBack, toFloat32, toMono, type VadLike } from '../../src/audio';

describe('level meter', () => {
  it('maps RMS from -60 dBFS (0) to 0 dBFS (1)', () => {
    expect(rmsToLevel(0)).toBe(0);
    expect(rmsToLevel(0.001)).toBeCloseTo(0, 5);
    expect(rmsToLevel(1)).toBe(1);
    expect(rmsToLevel(Math.pow(10, -30 / 20))).toBeCloseTo(0.5, 5);
    expect(rmsToLevel(NaN)).toBe(0);
  });

  it('sends at most 30 values a second however often audio arrives', () => {
    const m = new LevelMeter(30);
    const loud = new Float32Array(160).fill(0.5);
    let sent = 0;
    for (let t = 0; t < 1000; t += 10) if (m.push(loud, t) !== undefined) sent++; // 100 chunks of 10 ms
    expect(sent).toBeLessThanOrEqual(30);
    expect(sent).toBeGreaterThanOrEqual(25);
  });

  it('rises at once and falls slowly', () => {
    const m = new LevelMeter(1000, 3);
    const loud = new Float32Array(1600).fill(0.5); // 100 ms
    const quiet = new Float32Array(1600);
    const up = m.push(loud, 0) as number;
    expect(up).toBeGreaterThan(0.8);
    const down = m.push(quiet, 100) as number;
    expect(down).toBeCloseTo(up - 0.3, 2); // 3 per second for 0.1 s
    expect(m.peakLevel).toBe(0.5);
  });
});

describe('sample conversions', () => {
  it('mixes channels down to mono', () => {
    expect(Array.from(toMono(new Float32Array([1, 0, 0.5, 0.5]), 2))).toEqual([0.5, 0.5]);
    const mono = new Float32Array([1, 2]);
    expect(toMono(mono, 1)).toBe(mono);
  });
  it('integer formats to floats', () => {
    expect(Array.from(toFloat32(new Int16Array([-32768, 0, 16384]), 'i16'))).toEqual([-1, 0, 0.5]);
    expect(Array.from(toFloat32(new Uint8Array([0, 128]), 'u8'))).toEqual([-1, 0]);
    expect(Array.from(s16leToFloat(Buffer.from([0x00, 0x80, 0x00, 0x40, 0x01])))).toEqual([-1, 0.5]);
  });
});

describe('WAV', () => {
  it('encodes 16 kHz mono 16-bit PCM and reads it back', () => {
    const s = Float32Array.from({ length: 1600 }, (_, i) => Math.sin(i / 10) * 0.8);
    const wav = encodeWav(s);
    expect(wav.length).toBe(44 + 3200);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + 3200);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt32LE(28)).toBe(32000);
    const back = decodeWav(wav);
    expect(back.sampleRate).toBe(16000);
    expect(back.samples.length).toBe(1600);
    for (let i = 0; i < s.length; i += 97) expect(back.samples[i]).toBeCloseTo(s[i], 3);
  });
  it('clips instead of wrapping', () => {
    const w = encodeWav(new Float32Array([2, -2]));
    expect(w.readInt16LE(44)).toBe(32767);
    expect(w.readInt16LE(46)).toBe(-32768);
  });
  it('refuses what is not a WAV', () => {
    expect(() => decodeWav(Buffer.from('hello world, not a wave'))).toThrow(/Not a WAV/);
  });
});

describe('transcript: finals only grow by appending', () => {
  it('splits the growing text of an unreset stream at pauses', () => {
    const g = new GrowingText();
    expect(g.update('hello', false)).toEqual({ partial: 'hello' });
    expect(g.update('hello world', true)).toEqual({ partial: '', final: 'hello world' });
    expect(g.update('hello world', true)).toEqual({ partial: '' }); // still silent: nothing new
    expect(g.update('hello world and more', false)).toEqual({ partial: 'and more' });
    expect(g.finish('hello world and more text')).toBe('and more text');
    expect(g.finish('hello world and more text')).toBeUndefined();
  });
  it('survives a rewrite of earlier text without repeating it', () => {
    const g = new GrowingText();
    g.update('the cat sat', true);
    expect(g.update('the cat sad on', false)).toEqual({ partial: 'on' });
  });
  it('joins pieces with spaces, but not CJK', () => {
    expect(joinText('', 'a')).toBe('a');
    expect(joinText('a', 'b')).toBe('a b');
    expect(joinText('你好', '世界')).toBe('你好世界');
  });
});

/** A VAD stand-in: a window is speech when its mean |x| is above 0.1; a segment ends after 2 quiet windows. */
class FakeVad implements VadLike {
  private segs: { samples: Float32Array; start: number }[] = [];
  private cur: number[] = [];
  private curStart = 0;
  private quiet = 0;
  private pos = 0;
  windows: number[] = [];
  acceptWaveform(s: Float32Array) {
    this.windows.push(s.length);
    const loud = s.reduce((a, v) => a + Math.abs(v), 0) / s.length > 0.1;
    if (loud) {
      if (!this.cur.length) this.curStart = this.pos;
      this.cur.push(...s);
      this.quiet = 0;
    } else if (this.cur.length && ++this.quiet >= 2) this.close();
    this.pos += s.length;
  }
  private close() {
    this.segs.push({ samples: Float32Array.from(this.cur), start: this.curStart });
    this.cur = [];
  }
  isEmpty() {
    return this.segs.length === 0;
  }
  isDetected() {
    return this.cur.length > 0;
  }
  front() {
    return this.segs[0];
  }
  pop() {
    this.segs.shift();
  }
  flush() {
    if (this.cur.length) this.close();
  }
  reset() {
    this.segs = [];
    this.cur = [];
    this.pos = 0;
  }
}

describe('segmentation by pauses', () => {
  const speech = (sec: number) => new Float32Array(Math.round(sec * 16000)).fill(0.5);
  const silence = (sec: number) => new Float32Array(Math.round(sec * 16000));

  it('feeds the VAD whole 512-sample windows whatever the chunk size', () => {
    const vad = new FakeVad();
    const seg = new Segmenter(vad);
    for (let i = 0; i < 10; i++) seg.push(new Float32Array(300));
    expect(vad.windows.every((n) => n === 512)).toBe(true);
    expect(vad.windows.length).toBe(Math.floor(3000 / 512));
  });

  it('returns one segment per stretch of speech, with its position', () => {
    const seg = new Segmenter(new FakeVad());
    const out = [...seg.push(silence(0.5)), ...seg.push(speech(1)), ...seg.push(silence(0.5)), ...seg.push(speech(0.7)), ...seg.push(silence(0.5))];
    expect(out.length).toBe(2);
    expect(out[0].startSec).toBeCloseTo(0.5, 1);
    expect(out[0].samples.length / 16000).toBeCloseTo(1, 1);
    expect(out[1].startSec).toBeCloseTo(2, 1);
  });

  it('drops blips shorter than 0.2 s', () => {
    const seg = new Segmenter(new FakeVad());
    expect([...seg.push(speech(0.1)), ...seg.push(silence(0.5))]).toEqual([]);
  });

  it('flush turns speech still going on into a last segment', () => {
    const seg = new Segmenter(new FakeVad());
    expect(seg.push(speech(1))).toEqual([]);
    const out = seg.flush();
    expect(out.length).toBe(1);
  });

  it('keeps the audio of speech in progress for partial results', () => {
    const seg = new Segmenter(new FakeVad());
    seg.push(silence(1));
    expect(seg.currentSpeech()).toBeUndefined();
    seg.push(speech(1));
    const cur = seg.currentSpeech() as Float32Array;
    // the speech plus up to half a second before it
    expect(cur.length / 16000).toBeGreaterThan(1);
    expect(cur.length / 16000).toBeLessThanOrEqual(1.6);
    seg.push(silence(0.5));
    expect(seg.currentSpeech()).toBeUndefined();
  });
});

describe('can the model keep up', () => {
  it('waits for 3 s of audio, then switches above 0.9 of real time', () => {
    expect(shouldFallBack({ audioSec: 2, decodeSec: 10 })).toBe('wait');
    expect(shouldFallBack({ audioSec: 4, decodeSec: 3.5 })).toBe('keep');
    expect(shouldFallBack({ audioSec: 4, decodeSec: 3.7 })).toBe('switch');
    expect(shouldFallBack({ audioSec: 30, decodeSec: 40 })).toBe('keep'); // too late to decide
  });
});
