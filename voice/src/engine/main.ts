// The engine child process: forked by the extension host with Electron's own Node
// (ELECTRON_RUN_AS_NODE=1). It owns the microphone and a recogniser thread. A native crash here
// (sherpa-onnx aborts on bad input, a capture driver misbehaves) ends only this process; the
// extension host sees it exit and tells OpenHub the recording stopped.

import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { Batcher, LevelMeter, rmsToLevel } from '../audio';
import { CaptureError, openCapture, probeMic, type CaptureHandle } from './capture';
import type { FromChild, ToChild, ToWorker } from './protocol';

const send = (m: FromChild) => {
  if (process.connected) process.send?.(m);
};

let worker: Worker | undefined;
function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(path.join(__dirname, 'recognizer.js'));
  w.on('message', (m: FromChild) => {
    if (m.t === 'flushed') onFlushed(m.rid);
    send(m);
  });
  w.on('error', (e) => {
    send({ t: 'error', rid: current?.rid ?? 0, message: `The recogniser failed: ${e.message}` });
    if (current) onFlushed(current.rid);
  });
  w.on('exit', () => (worker = undefined));
  worker = w;
  return w;
}
const toWorker = (m: ToWorker, transfer?: ArrayBuffer[]) => getWorker().postMessage(m, transfer);

interface Rec {
  rid: number;
  capture?: CaptureHandle;
  meter: LevelMeter;
  batch: Batcher;
  sampleRate: number;
  zeroSince: number;
  anyNonZero: boolean;
  stopping: boolean;
}
let current: Rec | undefined;

function onFlushed(rid: number): void {
  if (current && current.rid === rid) current = undefined;
}

async function closeCapture(r: Rec): Promise<void> {
  const c = r.capture;
  r.capture = undefined;
  if (c) await c.close().catch(() => undefined);
}

async function start(m: Extract<ToChild, { t: 'start' }>): Promise<void> {
  if (current) {
    await closeCapture(current);
    toWorker({ t: 'end', rid: current.rid, cancel: true });
    current = undefined;
  }
  const r: Rec = { rid: m.rid, meter: new LevelMeter(30), batch: new Batcher(0.1), sampleRate: 16000, zeroSince: Date.now(), anyNonZero: false, stopping: false };
  current = r;
  // Load the model first: audio that arrives while it loads waits in the thread's queue.
  toWorker({ t: 'begin', rid: m.rid, mode: m.mode, model: m.model, language: m.language, hotwordsFile: m.hotwordsFile, vadPath: m.vadPath, threads: m.threads, provider: m.provider });
  try {
    r.capture = await openCapture({
      onData: (samples, sampleRate) => {
        if (r.stopping || current !== r) return;
        const level = r.meter.push(samples, Date.now(), samples.length / sampleRate);
        if (level !== undefined) send({ t: 'level', rid: r.rid, value: level });
        // macOS gives an app without microphone permission silence (exact zeros), not an error.
        if (!r.anyNonZero) {
          if (samples.some((v) => v !== 0)) r.anyNonZero = true;
          else if (process.platform === 'darwin' && Date.now() - r.zeroSince > 2500) {
            r.anyNonZero = true;
            send({ t: 'micError', rid: r.rid, code: 'denied', message: 'The microphone sends only silence. On macOS, allow Visual Studio Code in System Settings > Privacy & Security > Microphone, then restart VS Code.' });
          }
        }
        // The device's buffer is reused after this call, so the batch keeps its own copy.
        r.sampleRate = sampleRate;
        const out = r.batch.push(Float32Array.from(samples), sampleRate);
        if (out) toWorker({ t: 'audio', rid: r.rid, samples: out, sampleRate }, [out.buffer as ArrayBuffer]);
      },
      // A device reports errors while it is being closed; the recording has already ended by then.
      onError: (code, message) => {
        if (r.stopping || current !== r) return;
        send({ t: 'micError', rid: r.rid, code, message });
      },
    });
    if (current !== r) {
      await closeCapture(r);
      return;
    }
    send({ t: 'started', rid: r.rid, source: r.capture.source, sampleRate: r.capture.sampleRate });
  } catch (e) {
    const code = e instanceof CaptureError ? e.code : 'mic';
    toWorker({ t: 'end', rid: r.rid, cancel: true });
    if (current === r) current = undefined;
    send({ t: 'startFailed', rid: r.rid, code, message: e instanceof Error ? e.message : String(e) });
  }
}

async function stop(rid: number, cancel: boolean): Promise<void> {
  const r = current;
  if (!r || r.rid !== rid) {
    send({ t: 'flushed', rid, cancelled: cancel, segments: 0 });
    return;
  }
  r.stopping = true;
  await closeCapture(r);
  // The last tenth of a second is still waiting in the batch.
  const rest = cancel ? undefined : r.batch.flush();
  if (rest) toWorker({ t: 'audio', rid, samples: rest, sampleRate: r.sampleRate }, [rest.buffer as ArrayBuffer]);
  toWorker({ t: 'end', rid, cancel });
}

async function test(seconds: number): Promise<void> {
  let peak = 0;
  let any = false;
  let failed: { code: 'none' | 'denied' | 'mic'; message: string } | undefined;
  let cap: CaptureHandle | undefined;
  try {
    cap = await openCapture({
      onData: (s) => {
        for (let i = 0; i < s.length; i++) {
          const a = Math.abs(s[i]);
          if (a > peak) peak = a;
          if (a !== 0) any = true;
        }
      },
      onError: (code, message) => (failed ??= { code, message }),
    });
    await new Promise((r) => setTimeout(r, seconds * 1000));
  } catch (e) {
    failed = { code: e instanceof CaptureError ? e.code : 'mic', message: e instanceof Error ? e.message : String(e) };
  } finally {
    await cap?.close().catch(() => undefined);
  }
  if (failed) return send({ t: 'testResult', ok: false, mic: failed.code === 'mic' ? 'unknown' : failed.code, peakLevel: 0, message: failed.message });
  if (!any && process.platform === 'darwin') return send({ t: 'testResult', ok: false, mic: 'denied', peakLevel: 0, message: 'The microphone sent only silence. On macOS, allow Visual Studio Code in System Settings > Privacy & Security > Microphone.' });
  send({ t: 'testResult', ok: true, mic: 'ok', peakLevel: Math.round(Math.min(1, peak) * 1000) / 1000, ...(rmsToLevel(peak) < 0.2 ? { message: 'Very quiet: check that the right microphone is selected and not muted.' } : {}) });
}

process.on('message', (m: ToChild) => {
  if (m.t === 'start') void start(m);
  else if (m.t === 'switch') toWorker({ t: 'switch', rid: m.rid, model: m.model });
  else if (m.t === 'stop') void stop(m.rid, m.cancel);
  else if (m.t === 'test') void test(m.seconds);
  else if (m.t === 'probe') send({ t: 'probeResult', ...probeMic() });
  else if (m.t === 'exit') void shutdown();
});

async function shutdown(): Promise<void> {
  if (current) await closeCapture(current);
  await worker?.terminate();
  process.exit(0);
}
process.on('disconnect', () => void shutdown());

send({ t: 'ready' });
