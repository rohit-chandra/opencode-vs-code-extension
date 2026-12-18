// The recording logic with a scripted stand-in for the engine process (the real one is driven
// in voice/test/e2e).
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModelId, VoiceEvent } from '../../src/contract';
import type { EngineLike } from '../../src/engineProcess';
import type { FromChild, ToChild } from '../../src/engine/protocol';
import { INSTALLED_MARKER, VAD_ASSET } from '../../src/models';
import { ModelStore } from '../../src/store';
import { Voice } from '../../src/voice';

class FakeEngine implements EngineLike {
  sent: ToChild[] = [];
  private l: ((m: FromChild) => void)[] = [];
  private x: ((d: string) => void)[] = [];
  /** How the "child" answers each message. */
  reply: (m: ToChild) => FromChild[] = (m) => {
    if (m.t === 'start') return [{ t: 'started', rid: m.rid, source: 'fake', sampleRate: 48000 }];
    if (m.t === 'stop') return [{ t: 'flushed', rid: m.rid, cancelled: m.cancel, segments: 0 }];
    if (m.t === 'probe') return [{ t: 'probeResult', mic: 'ok', source: 'fake' }];
    if (m.t === 'test') return [{ t: 'testResult', ok: true, mic: 'ok', peakLevel: 0.42 }];
    return [];
  };
  async ensure() {}
  send(m: ToChild) {
    this.sent.push(m);
    for (const r of this.reply(m)) setTimeout(() => this.emit(r), 1);
  }
  emit(m: FromChild) {
    for (const f of this.l) f(m);
  }
  crash(detail: string) {
    for (const f of this.x) f(detail);
  }
  onMessage(fn: (m: FromChild) => void) {
    this.l.push(fn);
  }
  onExit(fn: (d: string) => void) {
    this.x.push(fn);
  }
  idle() {}
  busy() {}
  dispose() {}
}

function setup(installed: ModelId[], opts: { vad?: boolean; openhub?: boolean; limits?: { silenceMs?: number; totalMs?: number }; transcribe?: (wav: Buffer) => Promise<string> } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ohv-voice-'));
  for (const id of installed) {
    mkdirSync(path.join(root, 'models', id), { recursive: true });
    writeFileSync(path.join(root, 'models', id, INSTALLED_MARKER), '{}');
    writeFileSync(path.join(root, 'models', id, 'tokens.txt'), '▁Open 1\nHub 2\n');
  }
  if (opts.vad !== false) {
    mkdirSync(path.join(root, 'models'), { recursive: true });
    writeFileSync(path.join(root, 'models', VAD_ASSET.file), '');
  }
  const engine = new FakeEngine();
  const events: VoiceEvent[] = [];
  const store = new ModelStore({ root, extractScript: '', onEvent: () => undefined });
  const voice = new Voice({
    version: '9.9.9',
    root,
    store,
    engine,
    supported: true,
    hasOpenHub: async () => opts.openhub !== false,
    emit: (e) => events.push(e),
    limits: opts.limits,
    transcribe: opts.transcribe ? (_c, wav) => (opts.transcribe as (w: Buffer) => Promise<string>)(wav) : undefined,
  });
  const rid = () => (engine.sent.filter((m) => m.t === 'start').at(-1) as { rid: number }).rid;
  return { root, engine, events, voice, rid };
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

describe('starting a recording', () => {
  it('refuses when OpenHub is not there, before touching the microphone', async () => {
    const { voice, engine } = setup(['nemotron-en'], { openhub: false });
    const r = await voice.start({ sessionId: 's', source: 'local' });
    expect(r).toMatchObject({ ok: false, error: { code: 'no_openhub' } });
    expect(engine.sent).toEqual([]);
  });
  it('needs a model', async () => {
    const { voice } = setup([]);
    expect(await voice.start({ sessionId: 's', source: 'local' })).toMatchObject({ ok: false, error: { code: 'not_installed' } });
    expect(await voice.start({ sessionId: 's', source: 'local', language: 'de' })).toMatchObject({ ok: false, error: { code: 'not_installed', message: expect.stringMatching(/multilingual/) } });
  });
  it('picks the model from the language, and refuses a language the model cannot do', async () => {
    const { voice, engine } = setup(['nemotron-en', 'nemotron-multi']);
    expect(await voice.start({ sessionId: 's', source: 'local', model: 'nemotron-en', language: 'fr' })).toMatchObject({ ok: false, error: { code: 'language' } });
    expect(await voice.start({ sessionId: 's', source: 'local', language: 'fr' })).toEqual({ ok: true });
    const start = engine.sent.find((m) => m.t === 'start') as Extract<ToChild, { t: 'start' }>;
    expect(start.model?.id).toBe('nemotron-multi');
    expect(start.language).toBe('fr');
    expect(start.model?.perStreamLanguage).toBe(true);
  });
  it('one recording at a time', async () => {
    const { voice } = setup(['nemotron-en']);
    expect(await voice.start({ sessionId: 'a', source: 'local' })).toEqual({ ok: true });
    expect(await voice.start({ sessionId: 'b', source: 'local' })).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(await voice.test()).toMatchObject({ ok: false, error: { code: 'busy' } });
    expect(await voice.stop({ sessionId: 'b', cancel: false })).toMatchObject({ ok: false, error: { code: 'no_session' } });
  });
  it('a microphone that does not open is a failed start, not an event', async () => {
    const { voice, engine, events } = setup(['nemotron-en']);
    engine.reply = (m) => (m.t === 'start' ? [{ t: 'startFailed', rid: m.rid, code: 'denied', message: 'Permission denied' }] : []);
    expect(await voice.start({ sessionId: 's', source: 'local' })).toEqual({ ok: false, error: { code: 'mic', message: 'Permission denied' } });
    expect(events).toEqual([]);
    expect((await voice.status()).mic).toBe('denied');
  });
  it('writes hotwords in the model\'s tokens only when asked', async () => {
    const { voice, engine } = setup(['nemotron-en']);
    await voice.start({ sessionId: 's', source: 'local', hotwords: ['OpenHub'] });
    expect((engine.sent[0] as { hotwordsFile?: string }).hotwordsFile).toBeUndefined();
    await voice.stop({ sessionId: 's', cancel: true });
    await voice.start({ sessionId: 's', source: 'local', hotwords: ['OpenHub'], useHotwords: true });
    expect((engine.sent.filter((m) => m.t === 'start')[1] as { hotwordsFile?: string }).hotwordsFile).toMatch(/hotwords[/\\]nemotron-en-[0-9a-f]{16}\.txt$/);
  });
  it('status lists the models and the mic', async () => {
    const { voice } = setup(['moonshine-en']);
    const s = await voice.status();
    expect(s).toMatchObject({ version: '9.9.9', supported: true, mic: 'ok', platform: process.platform, arch: process.arch });
    expect(s.models.map((m) => [m.id, m.installed])).toEqual([
      ['nemotron-en', false],
      ['nemotron-multi', false],
      ['moonshine-en', true],
    ]);
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  });
});

describe('during a recording', () => {
  it('passes levels and partials on, and finals as the whole text so far', async () => {
    const { voice, engine, events, rid } = setup(['nemotron-en']);
    await voice.start({ sessionId: 's', source: 'local' });
    engine.emit({ t: 'level', rid: rid(), value: 0.3 });
    engine.emit({ t: 'partial', rid: rid(), text: 'hello' });
    engine.emit({ t: 'partial', rid: rid(), text: 'hello' }); // unchanged: not sent again
    engine.emit({ t: 'final', rid: rid(), text: 'Hello world.' });
    engine.emit({ t: 'partial', rid: rid(), text: 'and' });
    engine.emit({ t: 'final', rid: rid(), text: 'And more.' });
    engine.emit({ t: 'final', rid: 999, text: 'from an older recording' });
    await voice.stop({ sessionId: 's', cancel: false });
    expect(events).toEqual([
      { sessionId: 's', type: 'level', value: 0.3 },
      { sessionId: 's', type: 'partial', text: 'hello' },
      { sessionId: 's', type: 'final', text: 'Hello world.' },
      { sessionId: 's', type: 'partial', text: 'and' },
      { sessionId: 's', type: 'final', text: 'Hello world. And more.' },
      { sessionId: 's', type: 'partial', text: '' },
      { sessionId: 's', type: 'stopped', reason: 'user' },
    ]);
  });
  it('stop with reason hidden', async () => {
    const { voice, events } = setup(['nemotron-en']);
    await voice.start({ sessionId: 's', source: 'local' });
    await voice.stop({ sessionId: 's', cancel: false, reason: 'hidden' });
    expect(events.at(-1)).toEqual({ sessionId: 's', type: 'stopped', reason: 'hidden' });
  });
  it('cancel tells the engine to throw the audio away', async () => {
    const { voice, engine, events } = setup(['nemotron-en']);
    await voice.start({ sessionId: 's', source: 'local' });
    await voice.stop({ sessionId: 's', cancel: true });
    expect(engine.sent.at(-1)).toMatchObject({ t: 'stop', cancel: true });
    expect(events.at(-1)).toEqual({ sessionId: 's', type: 'stopped', reason: 'cancel' });
  });
  it('stops by itself after the silence limit, and words push the limit back', async () => {
    const { voice, engine, events, rid } = setup(['nemotron-en'], { limits: { silenceMs: 80 } });
    await voice.start({ sessionId: 's', source: 'local' });
    await tick(50);
    engine.emit({ t: 'partial', rid: rid(), text: 'still talking' });
    await tick(50);
    expect(events.some((e) => e.type === 'stopped')).toBe(false);
    await tick(100);
    expect(events.at(-1)).toMatchObject({ type: 'stopped', reason: 'silence' });
  });
  it('stops at the total limit', async () => {
    const { voice, events } = setup(['nemotron-en'], { limits: { totalMs: 60 } });
    await voice.start({ sessionId: 's', source: 'local' });
    await tick(120);
    expect(events.at(-1)).toMatchObject({ type: 'stopped', reason: 'limit' });
  });
  it('a microphone that fails during the recording', async () => {
    const { voice, engine, events, rid } = setup(['nemotron-en']);
    await voice.start({ sessionId: 's', source: 'local' });
    engine.emit({ t: 'micError', rid: rid(), code: 'denied', message: 'Allow the microphone.' });
    await tick(20);
    expect(events.at(-1)).toEqual({ sessionId: 's', type: 'stopped', reason: 'mic', message: 'Allow the microphone.' });
    expect((await voice.status()).mic).toBe('denied');
  });
  it('the engine process dying ends the recording with an error', async () => {
    const { voice, engine, events } = setup(['nemotron-en']);
    await voice.start({ sessionId: 's', source: 'local' });
    engine.crash('SIGABRT');
    await tick(20);
    expect(events.at(-1)).toMatchObject({ type: 'stopped', reason: 'error', message: expect.stringMatching(/stopped unexpectedly \(SIGABRT\)/) });
    expect(voice.active).toBeUndefined();
  });
});

describe('falling back to the light model', () => {
  it('switches when Nemotron needs more than 0.9 s per second of audio, once', async () => {
    const { voice, engine, events, rid } = setup(['nemotron-en', 'moonshine-en']);
    await voice.start({ sessionId: 's', source: 'local', autoFallback: true });
    engine.emit({ t: 'speed', rid: rid(), model: 'nemotron-en', audioSec: 2, decodeSec: 3 });
    expect(engine.sent.some((m) => m.t === 'switch')).toBe(false); // too early to tell
    engine.emit({ t: 'speed', rid: rid(), model: 'nemotron-en', audioSec: 3, decodeSec: 3.3 });
    engine.emit({ t: 'speed', rid: rid(), model: 'nemotron-en', audioSec: 4, decodeSec: 4.4 });
    expect(engine.sent.filter((m) => m.t === 'switch')).toEqual([{ t: 'switch', rid: rid(), model: expect.objectContaining({ id: 'moonshine-en', kind: 'offline-moonshine' }) }]);
    expect(events.filter((e) => e.type === 'fallback')).toEqual([{ sessionId: 's', type: 'fallback', to: 'moonshine-en', why: expect.stringMatching(/1\.10 s of work/) }]);
  });
  it('keeps the model when it is fast enough, when not asked, or when Moonshine is not downloaded', async () => {
    for (const [installed, auto, speedRatio] of [
      [['nemotron-en', 'moonshine-en'], true, 0.5],
      [['nemotron-en', 'moonshine-en'], false, 2],
      [['nemotron-en'], true, 2],
    ] as [ModelId[], boolean, number][]) {
      const { voice, engine, events, rid } = setup(installed);
      await voice.start({ sessionId: 's', source: 'local', autoFallback: auto });
      engine.emit({ t: 'speed', rid: rid(), model: 'nemotron-en', audioSec: 4, decodeSec: 4 * speedRatio });
      expect(engine.sent.some((m) => m.t === 'switch')).toBe(false);
      expect(events.some((e) => e.type === 'fallback')).toBe(false);
    }
  });
});

describe('BYOK', () => {
  const byok = { baseUrl: 'https://example.invalid/v1', model: 'whisper-1', apiKey: 'k' };
  it('one request per segment, text appended in the order spoken even when answers come out of order', async () => {
    const { voice, engine, events, rid } = setup([], {
      transcribe: async (wav) => {
        const n = wav.readUInt8(0);
        await tick(n === 0 ? 60 : 5);
        return `part ${n}`;
      },
    });
    expect(await voice.start({ sessionId: 's', source: 'byok', byok })).toEqual({ ok: true });
    expect(engine.sent[0]).toMatchObject({ t: 'start', mode: 'byok', model: undefined, vadPath: expect.stringContaining('silero_vad.onnx') });
    engine.emit({ t: 'segment', rid: rid(), seq: 0, wav: Buffer.from([0]), startSec: 0 });
    engine.emit({ t: 'segment', rid: rid(), seq: 1, wav: Buffer.from([1]), startSec: 2 });
    await tick(20);
    expect(events.filter((e) => e.type === 'final')).toEqual([]); // part 1 waits for part 0
    await voice.stop({ sessionId: 's', cancel: false });
    expect(events.filter((e) => e.type !== 'level')).toEqual([
      { sessionId: 's', type: 'final', text: 'part 0' },
      { sessionId: 's', type: 'final', text: 'part 0 part 1' },
      { sessionId: 's', type: 'stopped', reason: 'user' },
    ]);
  });
  it('without the pause detector (and no way to fetch it) BYOK refuses to start', async () => {
    const { voice, engine } = setup([], { vad: false });
    const r = await voice.start({ sessionId: 's', source: 'byok', byok });
    expect(r).toMatchObject({ ok: false, error: { code: 'not_installed' } });
    expect(engine.sent).toEqual([]);
  });
  it('a failed request ends the recording with its message', async () => {
    const { voice, engine, events, rid } = setup([], { transcribe: async () => Promise.reject(new Error('example.invalid refused the key (HTTP 401).')) });
    await voice.start({ sessionId: 's', source: 'byok', byok });
    engine.emit({ t: 'segment', rid: rid(), seq: 0, wav: Buffer.from([0]), startSec: 0 });
    await tick(30);
    expect(events.at(-1)).toEqual({ sessionId: 's', type: 'stopped', reason: 'error', message: 'example.invalid refused the key (HTTP 401).' });
  });
});
