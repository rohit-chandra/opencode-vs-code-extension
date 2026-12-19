// End to end WITHOUT a microphone: the real engine child process, its recogniser thread and the
// real sherpa-onnx models, with a WAV file played at real-time pace standing in for the mic
// (OPENHUB_VOICE_TEST_WAV, read only by the test capture source). Needs `node voice/scripts/build.mjs`,
// `npm ci --prefix voice`, and VOICE_MODELS pointing at a folder with the unpacked model folders and
// silero_vad.onnx. Each suite skips when its model is not there.

import { once } from 'node:events';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeWav } from '../../src/audio';
import type { VoiceEvent } from '../../src/contract';
import { MODELS, ORT_CONFIG, ORT_CONFIG_FILE } from '../../src/models';
import { ModelStore } from '../../src/store';
import { DIST, available, built, composeWav, makeRoot, rig, sleep, vadAvailable, wer, type Rig } from './helpers';

const LIBRI0 = 'after early nightfall the yellow lamps would light up here and there the squalid quarter of the brothels';
// Moonshine's bundled 0.wav: the end of JFK's inaugural sentence, at 24 kHz.
const JFK = 'ask not what your country can do for you ask what you can do for your country';
const rigs: Rig[] = [];
afterEach(() => {
  for (const r of rigs.splice(0)) r.dispose();
});
const durationOf = (wav: string) => {
  const { samples, sampleRate } = decodeWav(readFileSync(wav));
  return samples.length / sampleRate;
};
const finals = (r: Rig) => r.events.filter((e): e is Extract<VoiceEvent, { type: 'final' }> & { at: number } => e.type === 'final');
const types = (r: Rig) => r.events.filter((e) => e.type !== 'level').map((e) => e.type);

function levelRate(r: Rig): number {
  const lv = r.events.filter((e) => e.type === 'level');
  let worst = 0;
  for (let i = 0; i < lv.length; i++) {
    let n = 0;
    for (let j = i; j < lv.length && lv[j].at - lv[i].at < 1000; j++) n++;
    worst = Math.max(worst, n);
  }
  return worst;
}

const enDir = available('nemotron-en');
describe.skipIf(!built() || !enDir)('Nemotron EN, streaming, from a WAV at real-time pace', () => {
  it('sends levels, partials while speaking, the final text, then stopped', async () => {
    const wav = path.join(enDir as string, 'test_wavs', '0.wav');
    const r = rig({ wav, root: makeRoot(['nemotron-en']) });
    rigs.push(r);
    const t0 = Date.now();
    const res = await r.voice.start({ sessionId: 's1', source: 'local', model: 'nemotron-en' });
    expect(res).toEqual({ ok: true });
    await r.waitFor((e) => e.type === 'partial' && e.text.length > 0, 20_000);
    await sleep(Math.max(0, durationOf(wav) * 1000 + 1500 - (Date.now() - t0)));
    // Partials arrived before the audio was over, i.e. while "speaking".
    const partials = r.events.filter((e) => e.type === 'partial' && e.text);
    expect(partials.length).toBeGreaterThan(0);
    expect((partials[0] as { at: number }).at - t0).toBeLessThan(durationOf(wav) * 1000);
    expect(await r.voice.stop({ sessionId: 's1', cancel: false })).toEqual({ ok: true });
    const last = finals(r).at(-1);
    expect(last).toBeTruthy();
    console.log('nemotron-en final:', last?.text);
    expect(wer(LIBRI0, (last as { text: string }).text)).toBeLessThan(0.15);
    // Finals only ever grow by appending.
    const fs = finals(r).map((f) => f.text);
    for (let i = 1; i < fs.length; i++) expect(fs[i].startsWith(fs[i - 1])).toBe(true);
    expect(r.events.at(-1)).toMatchObject({ type: 'stopped', reason: 'user', sessionId: 's1' });
    expect(levelRate(r)).toBeLessThanOrEqual(31);
    expect(r.events.filter((e) => e.type === 'level').length).toBeGreaterThan(30);
    const lv = r.events.filter((e): e is Extract<VoiceEvent, { type: 'level' }> & { at: number } => e.type === 'level').map((e) => e.value);
    expect(Math.max(...lv)).toBeGreaterThan(0.4);
    expect(Math.min(...lv)).toBeGreaterThanOrEqual(0);
  }, 90_000);

  it('skips silence without losing the first word after it, and runs onnxruntime without thread spinning', async () => {
    const src = path.join(enDir as string, 'test_wavs', '0.wav');
    // Silence long enough to close the speech gate (2 s after the last word) before each sentence.
    const wav = composeWav(path.join(mkdtempSync(path.join(os.tmpdir(), 'ohv-gate-')), 'gate.wav'), [3, src, 6, src, 1]);
    const r = rig({ wav, root: makeRoot(['nemotron-en']) });
    rigs.push(r);
    const t0 = Date.now();
    expect(await r.voice.start({ sessionId: 'g1', source: 'local', model: 'nemotron-en' })).toEqual({ ok: true });
    await sleep(Math.max(0, durationOf(wav) * 1000 + 1500 - (Date.now() - t0)));
    expect(await r.voice.stop({ sessionId: 'g1', cancel: false })).toEqual({ ok: true });
    const text = finals(r).at(-1)?.text ?? '';
    console.log('nemotron-en around silence:', text);
    expect(wer(`${LIBRI0} ${LIBRI0}`, text)).toBeLessThan(0.15);
    // Both sentences start with their first word.
    expect(text.toLowerCase().match(/after early/g)?.length).toBe(2);
    // The first sentence was final long before the second began: the pause was seen before the gate closed.
    const first = finals(r)[0];
    expect(wer(LIBRI0, first.text)).toBeLessThan(0.15);
    expect(first.at - t0).toBeLessThan((3 + durationOf(src) + 4) * 1000);
    expect(readFileSync(path.join(r.root, ORT_CONFIG_FILE), 'utf8')).toBe(ORT_CONFIG);
  }, 120_000);

  it('a second recording on the same engine reuses the loaded model and the long-lived stream', async () => {
    const wav = composeWav(path.join(os.tmpdir(), 'ohv-two.wav'), [path.join(enDir as string, 'test_wavs', '0.wav')]);
    const r = rig({ wav, root: makeRoot(['nemotron-en']) });
    rigs.push(r);
    for (const id of ['a', 'b']) {
      expect(await r.voice.start({ sessionId: id, source: 'local' })).toEqual({ ok: true });
      await sleep(durationOf(wav) * 1000 + 1500);
      await r.voice.stop({ sessionId: id, cancel: false });
      const f = finals(r).filter((e) => e.sessionId === id).at(-1);
      expect(wer(LIBRI0, f?.text ?? '')).toBeLessThan(0.15);
    }
    // The second recording's text does not carry the first one's.
    expect(finals(r).filter((e) => e.sessionId === 'b').at(-1)?.text.toLowerCase().match(/nightfall/g)?.length).toBe(1);
  }, 120_000);

  it('cancel sends no final text', async () => {
    const wav = path.join(enDir as string, 'test_wavs', '0.wav');
    const r = rig({ wav, root: makeRoot(['nemotron-en']) });
    rigs.push(r);
    await r.voice.start({ sessionId: 'c', source: 'local', model: 'nemotron-en' });
    await r.waitFor((e) => e.type === 'partial' && e.text.length > 0, 20_000);
    await r.voice.stop({ sessionId: 'c', cancel: true });
    expect(r.events.at(-1)).toMatchObject({ type: 'stopped', reason: 'cancel' });
    expect(types(r)).not.toContain('final');
  }, 60_000);

  it('stops by itself after the silence limit when nobody speaks', async () => {
    const wav = composeWav(path.join(os.tmpdir(), 'ohv-silence.wav'), [1]);
    const r = rig({ wav, root: makeRoot(['nemotron-en']), limits: { silenceMs: 4000 } });
    rigs.push(r);
    await r.voice.start({ sessionId: 'q', source: 'local' });
    const stopped = await r.waitFor((e) => e.type === 'stopped', 20_000);
    expect(stopped).toMatchObject({ reason: 'silence' });
  }, 30_000);

  it('stops at the total limit', async () => {
    const wav = path.join(enDir as string, 'test_wavs', '1.wav');
    const r = rig({ wav, root: makeRoot(['nemotron-en']), limits: { totalMs: 5000 } });
    rigs.push(r);
    await r.voice.start({ sessionId: 'l', source: 'local' });
    const stopped = await r.waitFor((e) => e.type === 'stopped', 20_000);
    expect(stopped).toMatchObject({ reason: 'limit' });
    expect(finals(r).length).toBeGreaterThan(0);
  }, 30_000);

  it('8 kHz input is resampled to 16 kHz before it reaches the model', async () => {
    const wav = path.join(enDir as string, 'test_wavs', '8k.wav');
    const r = rig({ wav, root: makeRoot(['nemotron-en']) });
    rigs.push(r);
    await r.voice.start({ sessionId: 'k', source: 'local' });
    await sleep(durationOf(wav) * 1000 + 2500);
    await r.voice.stop({ sessionId: 'k', cancel: false });
    expect(wer('yet these thoughts affected hester prynne less with hope than apprehension', finals(r).at(-1)?.text ?? '')).toBeLessThan(0.2);
  }, 60_000);

  it('hotwords load with beam search and still transcribe', async () => {
    const wav = path.join(enDir as string, 'test_wavs', '0.wav');
    const r = rig({ wav, root: makeRoot(['nemotron-en']) });
    rigs.push(r);
    await r.voice.start({ sessionId: 'h', source: 'local', hotwords: ['OpenHub', 'nightfall', 'main'], useHotwords: true });
    await sleep(durationOf(wav) * 1000 + 2500);
    await r.voice.stop({ sessionId: 'h', cancel: false });
    expect(wer(LIBRI0, finals(r).at(-1)?.text ?? '')).toBeLessThan(0.15);
  }, 60_000);
});

const multiDir = available('nemotron-multi');
describe.skipIf(!built() || !multiDir)('Nemotron multilingual', () => {
  it('takes a language per recording', async () => {
    const wav = path.join(multiDir as string, 'test_wavs', 'de.wav');
    const r = rig({ wav, root: makeRoot(['nemotron-multi']) });
    rigs.push(r);
    expect(await r.voice.start({ sessionId: 'de', source: 'local', language: 'de' })).toEqual({ ok: true });
    await sleep(durationOf(wav) * 1000 + 2500);
    await r.voice.stop({ sessionId: 'de', cancel: false });
    const text = finals(r).at(-1)?.text ?? '';
    console.log('nemotron-multi de:', text);
    expect(text.toLowerCase()).toContain('wurst');
  }, 60_000);
});

const moonDir = available('moonshine-en');
describe.skipIf(!built() || !moonDir || !vadAvailable())('Moonshine (offline model, partials by re-decoding)', () => {
  it('gives partials and a final from 24 kHz audio', async () => {
    const wav = path.join(moonDir as string, 'test_wavs', '0.wav');
    const r = rig({ wav, root: makeRoot(['moonshine-en']) });
    rigs.push(r);
    expect(await r.voice.start({ sessionId: 'm', source: 'local', model: 'moonshine-en' })).toEqual({ ok: true });
    await sleep(durationOf(wav) * 1000 + 1500);
    await r.voice.stop({ sessionId: 'm', cancel: false });
    console.log('moonshine final:', finals(r).at(-1)?.text);
    expect(r.events.some((e) => e.type === 'partial' && e.text)).toBe(true);
    expect(wer(JFK, finals(r).at(-1)?.text ?? '')).toBeLessThan(0.2);
    expect(r.events.at(-1)).toMatchObject({ type: 'stopped', reason: 'user' });
  }, 60_000);

  it('finalises each phrase at its pause', async () => {
    const src = path.join(os.tmpdir(), 'ohv-moon16.wav');
    // compose needs 16 kHz: take the Nemotron bundle's 16 kHz clip when there, else skip the check.
    const clip = enDir ? path.join(enDir, 'test_wavs', '0.wav') : undefined;
    if (!clip) return;
    const wav = composeWav(src, [0.5, clip, 1.5, clip, 1]);
    const r = rig({ wav, root: makeRoot(['moonshine-en']) });
    rigs.push(r);
    await r.voice.start({ sessionId: 'p', source: 'local', model: 'moonshine-en' });
    await sleep(durationOf(wav) * 1000 + 500);
    // Both phrases final before stop.
    expect(finals(r).length).toBeGreaterThanOrEqual(2);
    await r.voice.stop({ sessionId: 'p', cancel: false });
    expect(finals(r).at(-1)?.text.toLowerCase().match(/nightfall/g)?.length).toBe(2);
  }, 60_000);
});

describe.skipIf(!built() || !vadAvailable() || !(enDir || moonDir))('BYOK: one request per stretch of speech to the user\'s endpoint', () => {
  it('posts each segment as multipart 16 kHz mono WAV with the key, and appends answers in order', async () => {
    const requests: { auth?: string; ct?: string; body: Buffer; url?: string; extra?: string }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const n = requests.push({ auth: req.headers.authorization, ct: req.headers['content-type'], body: Buffer.concat(chunks), url: req.url, extra: req.headers['x-extra'] as string });
        // The first answer comes last: order must still be kept.
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ text: `phrase ${n}` }));
        }, n === 1 ? 800 : 10);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const clip = enDir ? path.join(enDir, 'test_wavs', '0.wav') : undefined;
      const wav = clip ? composeWav(path.join(os.tmpdir(), 'ohv-byok.wav'), [0.5, clip, 1.5, clip, 1]) : path.join(moonDir as string, 'test_wavs', '0.wav');
      const r = rig({ wav, root: makeRoot([]) });
      rigs.push(r);
      const res = await r.voice.start({ sessionId: 'b', source: 'byok', byok: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'whisper-1', apiKey: 'sk-test-123', headers: { 'X-Extra': 'yes' } } });
      expect(res).toEqual({ ok: true });
      await sleep(durationOf(wav) * 1000 + 500);
      await r.voice.stop({ sessionId: 'b', cancel: false });
      expect(requests.length).toBe(clip ? 2 : 1);
      for (const q of requests) {
        expect(q.url).toBe('/v1/audio/transcriptions');
        expect(q.auth).toBe('Bearer sk-test-123');
        expect(q.extra).toBe('yes');
        expect(q.ct).toMatch(/^multipart\/form-data; boundary=/);
        const body = q.body.toString('latin1');
        expect(body).toMatch(/name="model"\r\n\r\nwhisper-1\r\n/);
        const at = q.body.indexOf('RIFF');
        expect(at).toBeGreaterThan(0);
        const wavHead = q.body.subarray(at, at + 44);
        expect(wavHead.readUInt16LE(22)).toBe(1); // mono
        expect(wavHead.readUInt32LE(24)).toBe(16000);
        expect(wavHead.readUInt16LE(34)).toBe(16);
      }
      const last = finals(r).at(-1)?.text;
      expect(last).toBe(clip ? 'phrase 1 phrase 2' : 'phrase 1');
      expect(r.events.at(-1)).toMatchObject({ type: 'stopped', reason: 'user' });
    } finally {
      server.close();
    }
  }, 60_000);

  it('a refused key stops the recording with a message that does not contain the key', async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-test-xyz12345678' } }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const wav = enDir ? path.join(enDir, 'test_wavs', '0.wav') : path.join(moonDir as string, 'test_wavs', '0.wav');
      const r = rig({ wav, root: makeRoot([]) });
      rigs.push(r);
      await r.voice.start({ sessionId: 'x', source: 'byok', byok: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'm', apiKey: 'sk-test-xyz12345678' } });
      const stopped = await r.waitFor((e) => e.type === 'stopped', 30_000);
      expect(stopped).toMatchObject({ reason: 'error' });
      expect(JSON.stringify(stopped)).not.toContain('sk-test-xyz12345678');
      expect((stopped as { message?: string }).message).toMatch(/refused the key/);
    } finally {
      server.close();
    }
  }, 60_000);
});

describe.skipIf(!built() || !enDir)('the engine process', () => {
  it('a crash of the child ends the recording with an error instead of hanging', async () => {
    const wav = path.join(enDir as string, 'test_wavs', '1.wav');
    const r = rig({ wav, root: makeRoot(['nemotron-en']) });
    rigs.push(r);
    await r.voice.start({ sessionId: 'z', source: 'local' });
    await r.waitFor((e) => e.type === 'level');
    const child = (r.engine as unknown as { child?: { kill(s: string): void } }).child;
    child?.kill('SIGKILL');
    const stopped = await r.waitFor((e) => e.type === 'stopped', 10_000);
    expect(stopped).toMatchObject({ reason: 'error' });
    expect((stopped as { message?: string }).message).toMatch(/stopped unexpectedly/);
    // And it starts again afterwards.
    expect(await r.voice.start({ sessionId: 'z2', source: 'local' })).toEqual({ ok: true });
    await r.voice.stop({ sessionId: 'z2', cancel: true });
  }, 60_000);

  it('the microphone test reports a peak level', async () => {
    const wav = path.join(enDir as string, 'test_wavs', '0.wav');
    const r = rig({ wav, root: makeRoot(['nemotron-en']) });
    rigs.push(r);
    const res = await r.voice.test();
    expect(res).toMatchObject({ ok: true, mic: 'ok' });
    expect((res as { peakLevel: number }).peakLevel).toBeGreaterThan(0.1);
    const st = await r.voice.status();
    expect(st.models.find((m) => m.id === 'nemotron-en')).toMatchObject({ installed: true, sizeBytes: MODELS['nemotron-en'].archive.sizeBytes });
    expect(st.mic).toBe('ok');
  }, 30_000);
});

// Downloading and unpacking a real model archive, from a server on 127.0.0.1 that serves the
// files of VOICE_ARCHIVES (a folder with the release's .tar.bz2 files and silero_vad.onnx).
const ARCHIVES = process.env.VOICE_ARCHIVES ?? '';
const moonArchive = ARCHIVES && path.join(ARCHIVES, MODELS['moonshine-en'].archive.file);
describe.skipIf(!built() || !moonArchive || !existsSync(moonArchive))('model download and unpacking', () => {
  for (const extractor of ['system tar', 'JavaScript bzip2']) {
    it(`downloads, checks and unpacks Moonshine with ${extractor}, resuming after a break`, async () => {
      let broke = false;
      const server = http.createServer((req, res) => {
        const file = path.join(ARCHIVES, path.basename(req.url ?? ''));
        if (!existsSync(file)) {
          res.writeHead(404);
          return res.end();
        }
        const size = statSync(file).size;
        const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
        if (from) res.writeHead(206, { 'Content-Length': size - from, 'Content-Range': `bytes ${from}-${size - 1}/${size}` });
        else res.writeHead(200, { 'Content-Length': size });
        const stream = createReadStream(file, { start: from });
        // The first archive request breaks off after 5 MB.
        if (!broke && file.endsWith('.tar.bz2')) {
          broke = true;
          let sent = 0;
          stream.on('data', (c) => {
            sent += c.length;
            if (sent > 5e6) {
              stream.destroy();
              res.destroy();
            }
          });
        }
        stream.pipe(res);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const root = mkdtempSync(path.join(os.tmpdir(), 'ohv-dl-'));
      const events: { received: number; total: number; done?: boolean; error?: string }[] = [];
      const prev = process.env.OPENHUB_VOICE_EXTRACT;
      if (extractor !== 'system tar') process.env.OPENHUB_VOICE_EXTRACT = 'js';
      try {
        const store = new ModelStore({ root, baseUrl: base, extractScript: path.join(DIST, 'extract.js'), onEvent: (e) => events.push(e) });
        store.start('moonshine-en');
        await store.whenIdle('moonshine-en');
        expect(events.at(-1)?.error).toMatch(/broke off/);
        expect(store.isInstalled('moonshine-en')).toBe(false);
        expect(store.hasVad()).toBe(true); // the pause detector came first and is kept
        const t0 = Date.now();
        store.start('moonshine-en');
        await store.whenIdle('moonshine-en');
        console.log(`moonshine resumed + unpacked with ${extractor} in ${Date.now() - t0} ms`);
        expect(events.at(-1)).toMatchObject({ done: true, received: MODELS['moonshine-en'].archive.sizeBytes, total: MODELS['moonshine-en'].archive.sizeBytes });
        expect(store.isInstalled('moonshine-en')).toBe(true);
        expect(readdirSync(path.join(root, 'downloads'))).toEqual([]);
        expect(store.list().find((m) => m.id === 'moonshine-en')?.installed).toBe(true);
        await store.remove('moonshine-en');
        expect(store.isInstalled('moonshine-en')).toBe(false);
        expect(store.hasVad()).toBe(false);
      } finally {
        if (prev === undefined) delete process.env.OPENHUB_VOICE_EXTRACT;
        else process.env.OPENHUB_VOICE_EXTRACT = prev;
        server.close();
      }
    }, 180_000);
  }

  it('cancel stops a download and reports it', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Length': MODELS['moonshine-en'].archive.sizeBytes });
      res.write(Buffer.alloc(1000)); // then stalls
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const root = mkdtempSync(path.join(os.tmpdir(), 'ohv-dl-'));
    mkdirSync(path.join(root, 'models'), { recursive: true });
    writeFileSync(path.join(root, 'models', 'silero_vad.onnx'), ''); // skip the VAD
    const events: { error?: string }[] = [];
    try {
      const store = new ModelStore({ root, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, extractScript: path.join(DIST, 'extract.js'), onEvent: (e) => events.push(e) });
      store.start('moonshine-en');
      await sleep(300);
      expect(store.cancel('moonshine-en')).toBe(true);
      await store.whenIdle('moonshine-en');
      expect(events.at(-1)?.error).toBe('Cancelled.');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 30_000);
});
