// Shared set-up for OpenHub Voice's end-to-end tests: a storage folder with the models found in
// VOICE_MODELS, the real engine process playing a WAV as its "microphone", and a recorder of the
// events OpenHub would receive.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, copyFileSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { decodeWav, encodeWav } from '../../src/audio';
import type { ModelId, VoiceEvent } from '../../src/contract';
import { EngineProcess } from '../../src/engineProcess';
import { INSTALLED_MARKER, MODELS, VAD_ASSET } from '../../src/models';
import { ModelStore } from '../../src/store';
import { Voice, type VoiceOptions } from '../../src/voice';

export const VOICE = path.resolve(__dirname, '..', '..');

/**
 * The engine under test: voice/dist (with the native modules from voice/node_modules), or, with
 * VOICE_VSIX=<file.vsix>, the dist folder of that unpacked VSIX, which must find its native modules
 * in its own native/ folder (it is unpacked under the system temp folder, far from any node_modules).
 */
function distUnderTest(): string {
  const vsix = process.env.VOICE_VSIX;
  if (!vsix) return path.join(VOICE, 'dist');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ohv-vsix-'));
  execFileSync('unzip', ['-q', path.resolve(vsix), '-d', dir]);
  return path.join(dir, 'extension', 'dist');
}
export const DIST = distUnderTest();
export const MODELS_DIR = process.env.VOICE_MODELS ?? '';

export const available = (id: ModelId): string | undefined => {
  if (!MODELS_DIR) return undefined;
  const d = path.join(MODELS_DIR, MODELS[id].folder);
  return existsSync(path.join(d, MODELS[id].files[0])) ? d : undefined;
};
export const vadAvailable = () => !!MODELS_DIR && existsSync(path.join(MODELS_DIR, VAD_ASSET.file));
export const built = () => existsSync(path.join(DIST, 'engine.js')) && existsSync(path.join(DIST, 'recognizer.js'));

/** A storage root with the given models "installed" (linked from VOICE_MODELS). */
export function makeRoot(ids: ModelId[]): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'openhub-voice-'));
  mkdirSync(path.join(root, 'models'), { recursive: true });
  for (const id of ids) {
    const src = available(id);
    if (!src) continue;
    const dir = path.join(root, 'models', id);
    mkdirSync(dir);
    for (const f of MODELS[id].files) symlinkSync(path.join(src, f), path.join(dir, f));
    writeFileSync(path.join(dir, INSTALLED_MARKER), '{}');
  }
  if (vadAvailable()) copyFileSync(path.join(MODELS_DIR, VAD_ASSET.file), path.join(root, 'models', VAD_ASSET.file));
  return root;
}

/** Writes a 16 kHz WAV made of pieces of other WAVs and silences (seconds). */
export function composeWav(file: string, parts: (string | number)[]): string {
  const chunks: Float32Array[] = [];
  for (const p of parts) {
    if (typeof p === 'number') chunks.push(new Float32Array(Math.round(p * 16000)));
    else {
      const { samples, sampleRate } = decodeWav(readFileSync(p));
      if (sampleRate !== 16000) throw new Error(`${p}: compose needs 16 kHz input`);
      chunks.push(samples);
    }
  }
  const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  writeFileSync(file, encodeWav(all));
  return file;
}

export interface Rig {
  voice: Voice;
  engine: EngineProcess;
  events: (VoiceEvent & { at: number })[];
  root: string;
  waitFor(pred: (e: VoiceEvent) => boolean, timeoutMs?: number): Promise<VoiceEvent>;
  dispose(): void;
}

export function rig({ wav, root, speed, ...extra }: { wav: string; root: string; speed?: number } & Partial<VoiceOptions>): Rig {
  const events: (VoiceEvent & { at: number })[] = [];
  const listeners: (() => void)[] = [];
  const engine = new EngineProcess(path.join(DIST, 'engine.js'), 60_000, { OPENHUB_VOICE_TEST_WAV: wav, OPENHUB_VOICE_TEST_SPEED: String(speed ?? 1) });
  const store = new ModelStore({ root, extractScript: path.join(DIST, 'extract.js'), onEvent: () => undefined });
  const voice = new Voice({
    version: '0.0.0-test',
    root,
    store,
    engine,
    supported: true,
    hasOpenHub: async () => true,
    emit: (e) => {
      events.push({ ...e, at: Date.now() });
      for (const l of [...listeners]) l();
    },
    ...extra,
  });
  return {
    voice,
    engine,
    events,
    root,
    waitFor: (pred, timeoutMs = 60_000) =>
      new Promise((resolve, reject) => {
        const hit = () => events.find(pred);
        const found = hit();
        if (found) return resolve(found);
        const t = setTimeout(() => reject(new Error(`timed out; events: ${JSON.stringify(events.filter((e) => e.type !== 'level')).slice(0, 2000)}`)), timeoutMs);
        const l = () => {
          const f = hit();
          if (f) {
            clearTimeout(t);
            listeners.splice(listeners.indexOf(l), 1);
            resolve(f);
          }
        };
        listeners.push(l);
      }),
    dispose: () => {
      voice.dispose();
      engine.dispose();
    },
  };
}

/** Word error rate of `hyp` against `ref`, ignoring case and punctuation. */
export function wer(ref: string, hyp: string): number {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
  const r = norm(ref);
  const h = norm(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...new Array<number>(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) for (let j = 1; j <= h.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
  return d[r.length][h.length] / Math.max(1, r.length);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
