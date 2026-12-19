// Microphone capture, in the engine child process (never in the extension host, so a native
// crash cannot take VS Code's extensions down with it).
//
//   macOS x64/arm64, Windows x64, Linux x64/arm64   node-cpal (CoreAudio / WASAPI / ALSA), shipped in the VSIX
//   Linux, when node-cpal cannot open the mic         pw-record, parecord or arecord, if one is installed
//   Windows arm64 (no node-cpal binary)               Windows PowerShell + the waveIn API (winmm.dll), both part of Windows
//   tests                                             a WAV file played at real-time pace (OPENHUB_VOICE_TEST_WAV)
//
// UNTESTED: every real-microphone path above. The sandbox this was written in has no microphone;
// only the WAV source and node-cpal's loading and device listing on Linux x64 were run.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { decodeWav, s16leToFloat, toFloat32, toMono } from '../audio';

export interface CaptureHandle {
  /** Device sample rate; chunks arrive at this rate, mono. */
  sampleRate: number;
  source: string;
  close(): Promise<void>;
}

export interface CaptureCallbacks {
  onData(samples: Float32Array, sampleRate: number): void;
  onError(code: 'mic' | 'none' | 'denied', message: string): void;
}

/**
 * What a node-cpal stream error means for the recording. node-cpal reports warnings through the
 * same callback as failures: a buffer the system dropped (`XRUN`, `INPUT_OVERFLOW`), a device
 * switch it already followed (`DEVICE_CHANGED`), no real-time priority for its thread
 * (`REALTIME_DENIED`), and the stream being closed while we stop it. Those keep the recording
 * going. 0.1.0 ended the recording on any of them, and OpenHub said the microphone was not allowed.
 */
export function cpalErrorEffect(code: string | undefined): 'keep' | 'none' | 'denied' | 'mic' {
  switch (code) {
    case 'XRUN':
    case 'INPUT_OVERFLOW':
    case 'DEVICE_CHANGED':
    case 'REALTIME_DENIED':
    case 'STREAM_CLOSED':
      return 'keep';
    case 'PERMISSION_DENIED':
      return 'denied';
    case 'DEVICE_NOT_AVAILABLE':
      return 'none';
    default:
      return 'mic';
  }
}

export class CaptureError extends Error {
  constructor(
    readonly code: 'none' | 'denied' | 'mic',
    message: string,
  ) {
    super(message);
  }
}

/** Where node-cpal sits in the VSIX (dist/../native/node-cpal), or in voice/node_modules in development. */
export function nativeModule(name: string): string {
  const shipped = path.join(__dirname, '..', 'native', name);
  return existsSync(shipped) ? shipped : name;
}

/** The part of node-cpal's `convenience` API used here (typed locally so type checks need no native install). */
interface CpalDevice {
  deviceId: string;
  hostId: string;
  name: string;
  supportsInput: boolean;
}
interface Cpal {
  convenience: {
    getDefaultInputDevice(): CpalDevice | null;
    getDefaultInputConfig(deviceId: string): { sampleRate: number; channels: number; sampleFormat: string };
    getSupportedFormats(deviceId: string): string[];
    createInputStream(options: {
      deviceId: string;
      config: { sampleRate: number; channels: number; sampleFormat: string };
      autoStart: boolean;
      queueCapacityBuffers: number;
      onData: (data: ArrayLike<number>) => void;
      onError: (err: { code?: string; message: string }) => void;
    }): Promise<{ close(): Promise<void> }>;
  };
}
let cpalCache: Cpal | null | undefined;
let cpalLoadError = '';
export function loadCpal(): Cpal | null {
  if (cpalCache !== undefined) return cpalCache;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cpalCache = require(nativeModule('node-cpal')) as Cpal;
  } catch (e) {
    cpalLoadError = e instanceof Error ? e.message : String(e);
    cpalCache = null;
  }
  return cpalCache;
}

export function probeMic(): { mic: 'ok' | 'none' | 'unknown'; source: string; detail?: string } {
  if (process.env.OPENHUB_VOICE_TEST_WAV) return { mic: 'ok', source: 'test-wav' };
  const cpal = loadCpal();
  if (cpal) {
    try {
      const dev = cpal.convenience.getDefaultInputDevice();
      return { mic: dev && dev.supportsInput ? 'ok' : 'none', source: 'node-cpal', detail: dev?.name };
    } catch (e) {
      return { mic: 'none', source: 'node-cpal', detail: e instanceof Error ? e.message : String(e) };
    }
  }
  if (process.platform === 'linux' && linuxRecorder()) return { mic: 'unknown', source: linuxRecorder()?.[0] ?? '' };
  if (process.platform === 'win32') return { mic: 'unknown', source: 'powershell-wavein' };
  return { mic: 'unknown', source: 'none', detail: cpalLoadError };
}

export async function openCapture(cb: CaptureCallbacks): Promise<CaptureHandle> {
  const wav = process.env.OPENHUB_VOICE_TEST_WAV;
  if (wav) return openWavFile(wav, cb);
  const cpal = loadCpal();
  let cpalError: unknown;
  if (cpal) {
    try {
      return await openCpal(cpal, cb);
    } catch (e) {
      cpalError = e;
      if (process.platform !== 'linux') throw e;
    }
  }
  if (process.platform === 'linux') {
    const rec = linuxRecorder();
    if (rec) return openPipe(rec[0], rec.slice(1), 16000, rec[0], cb);
    if (cpalError) throw cpalError;
    throw new CaptureError('none', 'No way to record found: install PipeWire (pw-record), PulseAudio (parecord) or ALSA utilities (arecord).');
  }
  if (process.platform === 'win32') return openWindowsWaveIn(cb);
  throw new CaptureError('mic', `The microphone library did not load on this computer (${cpalLoadError || 'unknown reason'}).`);
}

// ---------------------------------------------------------------------------------------------

async function openCpal(cpal: Cpal, cb: CaptureCallbacks): Promise<CaptureHandle> {
  const c = cpal.convenience;
  let dev;
  try {
    dev = c.getDefaultInputDevice();
  } catch (e) {
    throw new CaptureError('none', `No microphone found (${e instanceof Error ? e.message : String(e)}).`);
  }
  if (!dev || !dev.supportsInput) throw new CaptureError('none', 'No microphone found. Plug one in or pick an input device in your system sound settings.');
  const def = c.getDefaultInputConfig(dev.deviceId);
  let formats: string[] = [];
  try {
    formats = c.getSupportedFormats(dev.deviceId);
  } catch {
    /* use the default */
  }
  const sampleFormat = formats.includes('f32') ? 'f32' : formats.includes('i16') ? 'i16' : def.sampleFormat;
  const config = { sampleRate: def.sampleRate, channels: def.channels, sampleFormat };
  let stream;
  try {
    stream = await c.createInputStream({
      deviceId: dev.deviceId,
      config,
      autoStart: true,
      // ~32 buffers is node-cpal's default; recognition runs on another thread, but give the
      // main thread room for a slow moment (GC, IPC) before anything is dropped.
      queueCapacityBuffers: 256,
      onData: (data: ArrayLike<number>) => cb.onData(toMono(toFloat32(data, sampleFormat), config.channels), config.sampleRate),
      onError: (err: { code?: string; message: string }) => {
        const effect = cpalErrorEffect(err.code);
        // On stderr, which the engine process keeps for its error reports; the recording goes on.
        if (effect === 'keep') return void console.warn(`node-cpal ${err.code}: ${err.message}`);
        cb.onError(effect, `The microphone stopped (${err.code ?? 'error'}): ${err.message}`);
      },
    });
  } catch (e) {
    const err = e as { code?: string; message?: string };
    throw new CaptureError(err.code === 'PERMISSION_DENIED' ? 'denied' : 'mic', `Could not open the microphone: ${err.message ?? String(e)}`);
  }
  return { sampleRate: config.sampleRate, source: `node-cpal:${dev.hostId}`, close: () => stream.close() };
}

// ---------------------------------------------------------------------------------------------

function onPath(cmd: string): boolean {
  const dirs = (process.env.PATH ?? '').split(path.delimiter);
  return dirs.some((d) => d && existsSync(path.join(d, cmd)));
}

/** A command-line recorder that writes 16 kHz mono s16le to stdout, if one is installed. */
export function linuxRecorder(): string[] | undefined {
  if (onPath('pw-record')) return ['pw-record', '--rate', '16000', '--channels', '1', '--format', 's16', '-'];
  if (onPath('parecord')) return ['parecord', '--raw', '--rate=16000', '--channels=1', '--format=s16le'];
  if (onPath('arecord')) return ['arecord', '-q', '-t', 'raw', '-f', 'S16_LE', '-r', '16000', '-c', '1'];
  return undefined;
}

function openPipe(cmd: string, args: string[], rate: number, source: string, cb: CaptureCallbacks, opts: { shell?: boolean } = {}): Promise<CaptureHandle> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts });
    } catch (e) {
      return reject(new CaptureError('mic', `Could not start ${source}: ${e instanceof Error ? e.message : String(e)}`));
    }
    let started = false;
    let carry: Buffer = Buffer.alloc(0);
    let err = '';
    let closing = false;
    child.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-1000)));
    child.stdout?.on('data', (d: Buffer) => {
      if (!started) {
        started = true;
        resolve(handle);
      }
      const all = carry.length ? Buffer.concat([carry, d]) : d;
      const even = all.length - (all.length % 2);
      carry = all.subarray(even);
      if (even) cb.onData(s16leToFloat(all.subarray(0, even)), rate);
    });
    child.on('error', (e) => (started ? cb.onError('mic', `${source} failed: ${e.message}`) : reject(new CaptureError('mic', `Could not start ${source}: ${e.message}`))));
    child.on('exit', (code) => {
      if (closing) return;
      const msg = `${source} stopped (exit code ${code})${err.trim() ? `: ${err.trim().split('\n').pop()}` : ''}`;
      if (!started) reject(new CaptureError('mic', msg));
      else cb.onError('mic', msg);
    });
    const handle: CaptureHandle = {
      sampleRate: rate,
      source,
      close: async () => {
        closing = true;
        child.kill();
      },
    };
    // A recorder that opens but stays silent for a long time is still "started"; give it 3 s.
    setTimeout(() => {
      if (!started && !closing) {
        started = true;
        resolve(handle);
      }
    }, 3000);
  });
}

// ---------------------------------------------------------------------------------------------
// Windows without node-cpal (arm64): Windows PowerShell compiles a few lines of C# that call the
// waveIn API of winmm.dll and write 16 kHz mono 16-bit PCM to stdout. Both ship with every Windows
// 10 and 11. UNTESTED: written from the API documentation, never run on a Windows machine.

const WAVEIN_PS = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
public static class OpenHubWaveIn {
  [StructLayout(LayoutKind.Sequential)] public struct WAVEFORMATEX { public ushort wFormatTag, nChannels; public uint nSamplesPerSec, nAvgBytesPerSec; public ushort nBlockAlign, wBitsPerSample, cbSize; }
  [StructLayout(LayoutKind.Sequential)] public struct WAVEHDR { public IntPtr lpData; public uint dwBufferLength, dwBytesRecorded; public IntPtr dwUser; public uint dwFlags, dwLoops; public IntPtr lpNext, reserved; }
  [DllImport("winmm.dll")] static extern int waveInOpen(out IntPtr h, int dev, ref WAVEFORMATEX f, IntPtr cb, IntPtr inst, int flags);
  [DllImport("winmm.dll")] static extern int waveInPrepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInUnprepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInAddBuffer(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInStart(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveInReset(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveInClose(IntPtr h);
  public static int Run() {
    var f = new WAVEFORMATEX { wFormatTag = 1, nChannels = 1, nSamplesPerSec = 16000, nAvgBytesPerSec = 32000, nBlockAlign = 2, wBitsPerSample = 16, cbSize = 0 };
    IntPtr h; int r = waveInOpen(out h, -1, ref f, IntPtr.Zero, IntPtr.Zero, 0);
    if (r != 0) { Console.Error.WriteLine("waveInOpen failed: " + r); return r == 2 ? 2 : 1; }
    const int N = 8, BYTES = 3200; int hs = Marshal.SizeOf(typeof(WAVEHDR));
    var hdrs = new IntPtr[N];
    for (int i = 0; i < N; i++) {
      var w = new WAVEHDR { lpData = Marshal.AllocHGlobal(BYTES), dwBufferLength = BYTES };
      hdrs[i] = Marshal.AllocHGlobal(hs); Marshal.StructureToPtr(w, hdrs[i], false);
      waveInPrepareHeader(h, hdrs[i], hs); waveInAddBuffer(h, hdrs[i], hs);
    }
    waveInStart(h);
    var o = Console.OpenStandardOutput(); var buf = new byte[BYTES];
    try {
      while (true) {
        bool any = false;
        for (int i = 0; i < N; i++) {
          var w = (WAVEHDR)Marshal.PtrToStructure(hdrs[i], typeof(WAVEHDR));
          if ((w.dwFlags & 1) != 0) { // WHDR_DONE
            any = true; int n = (int)w.dwBytesRecorded;
            Marshal.Copy(w.lpData, buf, 0, n); o.Write(buf, 0, n); o.Flush();
            waveInUnprepareHeader(h, hdrs[i], hs);
            w.dwFlags = 0; w.dwBytesRecorded = 0; Marshal.StructureToPtr(w, hdrs[i], false);
            waveInPrepareHeader(h, hdrs[i], hs); waveInAddBuffer(h, hdrs[i], hs);
          }
        }
        if (!any) Thread.Sleep(10);
      }
    } catch (IOException) { } finally { waveInReset(h); waveInClose(h); }
    return 0;
  }
}
'@
exit [OpenHubWaveIn]::Run()
`;

function openWindowsWaveIn(cb: CaptureCallbacks): Promise<CaptureHandle> {
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  const ps = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(WAVEIN_PS, 'utf16le').toString('base64');
  return openPipe(existsSync(ps) ? ps : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], 16000, 'powershell-wavein', cb);
}

// ---------------------------------------------------------------------------------------------
// Tests only: plays a WAV at real-time pace in 100 ms chunks, then silence until closed.

function openWavFile(file: string, cb: CaptureCallbacks): Promise<CaptureHandle> {
  const { samples, sampleRate } = decodeWav(readFileSync(file));
  const chunk = Math.round(sampleRate / 10);
  const speed = Number(process.env.OPENHUB_VOICE_TEST_SPEED ?? '1') || 1;
  let pos = 0;
  const t0 = Date.now();
  let sent = 0;
  const timer = setInterval(() => {
    // Catch up with the wall clock, so timer jitter does not slow the "microphone" down.
    const due = Math.floor(((Date.now() - t0) * speed) / 100);
    while (sent < due) {
      const end = pos + chunk;
      const out = pos < samples.length ? samples.slice(pos, Math.min(end, samples.length)) : new Float32Array(chunk);
      cb.onData(out.length === chunk ? out : Float32Array.from({ length: chunk }, (_, i) => out[i] ?? 0), sampleRate);
      pos = end;
      sent++;
    }
  }, 20);
  return Promise.resolve({ sampleRate, source: 'test-wav', close: async () => clearInterval(timer) });
}
