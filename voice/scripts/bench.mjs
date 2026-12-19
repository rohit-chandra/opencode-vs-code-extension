#!/usr/bin/env node
// How much CPU dictation costs on this computer. Runs the real recogniser thread (voice/dist/recognizer.js)
// on a recording that is mostly pauses, the way people dictate, at real-time pace, and prints the CPU
// seconds spent for each second of audio. No microphone, no network, nothing is written but a
// temporary options file.
//
//   node voice/scripts/build.mjs
//   node voice/scripts/bench.mjs --models <folder with the unpacked model folders and silero_vad.onnx>
//
// Options:
//   --models <dir>     default: $VOICE_MODELS
//   --seconds <n>      length of each run (default 45)
//   --threads <list>   thread counts to try, e.g. 1,2,4 (default: what OpenHub Voice picks here)
//   --old              also measure how 0.1.1 ran it (silence decoded, thread spinning on)
//
// Real-time pace matters: onnxruntime's threads spin while they wait for the next piece of audio,
// which a run at full speed would never show.

import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearInterval, setInterval } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const modelsDir = opt('models', process.env.VOICE_MODELS ?? '');
const seconds = Number(opt('seconds', '45'));
const cpus = os.cpus().length;
const picked = cpus <= 1 ? 1 : Math.max(2, Math.min(4, Math.floor(cpus / 2)));
const threadList = opt('threads', String(picked)).split(',').map(Number).filter((n) => n > 0);
const withOld = args.includes('--old');
const recognizer = path.join(here, '..', 'dist', 'recognizer.js');

if (!modelsDir || !existsSync(modelsDir)) {
  console.error('Give the folder with the speech models: --models <dir> (or set VOICE_MODELS).');
  process.exit(2);
}
if (!existsSync(recognizer)) {
  console.error('Build first: node voice/scripts/build.mjs');
  process.exit(2);
}

const find = (prefix, file) => {
  const direct = readdirSync(modelsDir).find((d) => d.startsWith(prefix) && existsSync(path.join(modelsDir, d, file)));
  return direct ? path.join(modelsDir, direct) : undefined;
};
// VOICE_MODELS holds the folders as the archives unpack them; the add-on's own storage names them by id.
const nemotron = find('sherpa-onnx-nemotron-speech-streaming-en', 'encoder.int8.onnx') ?? find('nemotron-en', 'encoder.int8.onnx');
const moonshine = find('sherpa-onnx-moonshine-tiny-en', 'encoder_model.ort') ?? find('moonshine-en', 'encoder_model.ort');
const vad = existsSync(path.join(modelsDir, 'silero_vad.onnx')) ? path.join(modelsDir, 'silero_vad.onnx') : undefined;

/** 16-bit PCM mono WAV at 16 kHz (the clips that ship with the models). */
function readWav(file) {
  const b = readFileSync(file);
  let off = 12;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'data') {
      const n = Math.floor(Math.min(size, b.length - off - 8) / 2);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = b.readInt16LE(off + 8 + i * 2) / 32768;
      return out;
    }
    off += 8 + size + (size % 2);
  }
  throw new Error(`${file}: no audio found`);
}

/** A sentence, then 8 s of quiet room noise, again and again: a little under half is speech. */
function recording(clip) {
  const out = new Float32Array(seconds * 16000);
  const period = clip.length + 8 * 16000;
  for (let i = 0; i < out.length; i++) {
    const p = i % period;
    out[i] = p < clip.length ? clip[p] : (Math.random() - 0.5) * 0.002;
  }
  return out;
}

function run({ label, model, threads, gate, provider, audio }) {
  return new Promise((resolve, reject) => {
    const w = new Worker(recognizer);
    let text = '';
    let cpu0;
    let t0;
    let timer;
    w.on('error', reject);
    w.on('message', (m) => {
      if (m.t === 'error') return reject(new Error(m.message));
      if (m.t === 'final') text += ` ${m.text}`;
      if (m.t === 'loaded') {
        // Measured from here: loading the model is paid once, not per second of dictation.
        cpu0 = process.cpuUsage();
        t0 = Date.now();
        let pos = 0;
        const chunk = 1600;
        timer = setInterval(() => {
          const due = Math.floor((Date.now() - t0) / 100) * chunk;
          while (pos < due && pos < audio.length) {
            const samples = audio.slice(pos, pos + chunk);
            w.postMessage({ t: 'audio', rid: 1, samples, sampleRate: 16000 }, [samples.buffer]);
            pos += chunk;
          }
          if (pos >= audio.length) {
            clearInterval(timer);
            w.postMessage({ t: 'end', rid: 1, cancel: false });
          }
        }, 20);
      }
      if (m.t === 'flushed') {
        const c = process.cpuUsage(cpu0);
        const wall = (Date.now() - t0) / 1000;
        void w.terminate().then(() => resolve({ label, threads, cpuPerSec: (c.user + c.system) / 1e6 / wall, words: text.trim().split(/\s+/).filter(Boolean).length }));
      }
    });
    w.postMessage({ t: 'begin', rid: 1, mode: 'local', model, threads, provider, vadPath: gate ? vad : undefined });
  });
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ohv-bench-'));
const conf = path.join(tmp, 'onnxruntime.conf');
writeFileSync(conf, 'SessionConfig.session.intra_op.allow_spinning=0\nSessionConfig.session.inter_op.allow_spinning=0\n');
const quiet = `cpu:${conf}`;

const clipFrom = nemotron ? path.join(nemotron, 'test_wavs', '0.wav') : undefined;
if (!clipFrom || !existsSync(clipFrom)) {
  console.error('The benchmark speaks the clip that ships with the Nemotron English model (test_wavs/0.wav); it was not found in --models.');
  process.exit(2);
}
const audio = recording(readWav(clipFrom));
const speechShare = Math.round((100 * readWav(clipFrom).length) / (readWav(clipFrom).length + 8 * 16000));

const plan = [];
for (const threads of threadList) {
  const nemo = { id: 'nemotron-en', kind: 'online-transducer', dir: nemotron, leadSilenceSec: 0.5, perStreamLanguage: false };
  if (withOld) plan.push({ label: 'Nemotron, as in 0.1.1 (silence decoded, spinning)', model: nemo, threads, gate: false, provider: 'cpu', audio });
  plan.push({ label: 'Nemotron', model: nemo, threads, gate: !!vad, provider: quiet, audio });
  if (moonshine && vad) {
    const moon = { id: 'moonshine-en', kind: 'offline-moonshine', dir: moonshine, leadSilenceSec: 0, perStreamLanguage: false };
    if (withOld) plan.push({ label: 'Moonshine Tiny, as in 0.1.1 (spinning)', model: moon, threads, gate: true, provider: 'cpu', audio });
    plan.push({ label: 'Moonshine Tiny', model: moon, threads, gate: true, provider: quiet, audio });
  }
}

console.log(`${os.cpus()[0]?.model ?? 'CPU'}, ${cpus} logical cores. ${seconds} s per run, about ${speechShare}% speech. ${plan.length} runs.`);
if (!vad) console.log('silero_vad.onnx not found: Nemotron runs without the speech gate and Moonshine is skipped.');
console.log('');
console.log('threads  CPU per second of dictation   share of this computer   words  what');
for (const p of plan) {
  const r = await run(p);
  console.log(`${String(r.threads).padStart(7)}  ${r.cpuPerSec.toFixed(2).padStart(6)} s                     ${((100 * r.cpuPerSec) / cpus).toFixed(0).padStart(3)}%                 ${String(r.words).padStart(5)}  ${r.label}`);
}
process.exit(0);
