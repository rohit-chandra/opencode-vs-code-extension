// The add-on's behaviour behind the commands: one recording at a time, its limits, BYOK
// requests, the fallback to the light model, and the events OpenHub receives. No vscode import:
// extension.ts passes in the storage folder, the engine process and the event sink, so this is
// driven directly by the tests.

import { createHash } from 'node:crypto';
import { existsSync, promises as fsp, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { joinText, shouldFallBack } from './audio';
import { ByokError, transcribe as byokTranscribe } from './byok';
import {
  LIMITS,
  fail,
  parseStartArgs,
  parseStopArgs,
  toFailure,
  type ByokConfig,
  type Failure,
  type MicState,
  type ModelId,
  type Result,
  type StartArgs,
  type Status,
  type StopReason,
  type VoiceEvent,
} from './contract';
import type { EngineLike } from './engineProcess';
import type { FromChild, ModelLoad } from './engine/protocol';
import { MODELS, ORT_CONFIG, ORT_CONFIG_FILE, chooseModel, cpuProvider, languageFits, modelDir, recognitionThreads, tokeniseHotwords, vadPath } from './models';
import type { ModelStore } from './store';

export interface VoiceOptions {
  version: string;
  root: string;
  store: ModelStore;
  engine: EngineLike;
  emit: (e: VoiceEvent) => void;
  /** Whether OpenHub's event command exists right now. */
  hasOpenHub: () => Promise<boolean>;
  /** Whether this build carries the native libraries for this platform. */
  supported: boolean;
  /** Fetches silero_vad.onnx when BYOK is used before any local model was downloaded. */
  ensureVad?: () => Promise<void>;
  transcribe?: (cfg: ByokConfig, wav: Buffer, opts: { language?: string; signal?: AbortSignal }) => Promise<string>;
  limits?: Partial<typeof LIMITS>;
  startTimeoutMs?: number;
}

interface Session {
  sessionId: string;
  rid: number;
  args: StartArgs;
  model?: ModelId;
  finalText: string;
  partial: string;
  startedAt: number;
  stopping: boolean;
  silenceTimer?: NodeJS.Timeout;
  totalTimer?: NodeJS.Timeout;
  fallbackDecided: boolean;
  /** The engine answered `loaded`: the model (and the options file) were accepted. */
  loaded: boolean;
  usedOptions: boolean;
  byok?: { cfg: ByokConfig; abort: AbortController; next: number; results: Map<number, string | Error>; pending: Set<Promise<void>> };
  flushed?: () => void;
  started?: (m: FromChild) => void;
}

export class Voice {
  private session: Session | undefined;
  private rid = 0;
  private mic: MicState = 'unknown';
  private testing = false;
  private waiters: ((m: FromChild) => void)[] = [];
  private readonly limits: typeof LIMITS;
  /** The engine ended while loading a model with the options file: the next recordings go without it. */
  private optionsBroken = false;

  constructor(private readonly o: VoiceOptions) {
    this.limits = { ...LIMITS, ...o.limits };
    o.engine.onMessage((m) => this.onChild(m));
    o.engine.onExit((detail) => {
      const s = this.session;
      if (s && s.usedOptions && !s.loaded) this.optionsBroken = true;
      if (s) void this.end(s, 'error', false, `The speech engine stopped unexpectedly (${detail}).`, true);
    });
  }

  get active(): string | undefined {
    return this.session?.sessionId;
  }

  async status(): Promise<Status> {
    if (this.mic === 'unknown' && this.o.supported && !this.session && !this.testing) {
      try {
        const r = await this.ask({ t: 'probe' }, 'probeResult', 5000);
        if (r.t === 'probeResult' && r.mic !== 'unknown') this.mic = r.mic;
      } catch {
        /* stays unknown */
      }
      if (!this.session) this.o.engine.idle();
    }
    return { version: this.o.version, platform: process.platform, arch: process.arch, supported: this.o.supported, mic: this.mic, models: this.o.store.list() };
  }

  async test(): Promise<{ ok: boolean; mic: MicState; peakLevel: number; message?: string } | Failure> {
    if (!this.o.supported) return fail('unsupported', `OpenHub Voice has no microphone support for ${process.platform}-${process.arch} in this build.`);
    if (this.session || this.testing) return fail('busy', 'A recording is running. Stop it first.');
    this.testing = true;
    try {
      const r = await this.ask({ t: 'test', seconds: 3 }, 'testResult', 15000);
      if (r.t !== 'testResult') return fail('internal', 'Unexpected answer from the speech engine.');
      if (r.mic !== 'unknown') this.mic = r.mic;
      return { ok: r.ok, mic: r.mic, peakLevel: r.peakLevel, ...(r.message ? { message: r.message } : {}) };
    } catch (e) {
      return toFailure(e);
    } finally {
      this.testing = false;
      this.o.engine.idle();
    }
  }

  async start(raw: unknown): Promise<Result> {
    const p = parseStartArgs(raw);
    if (!p.ok) return p;
    const args = p.value;
    if (!this.o.supported) return fail('unsupported', `OpenHub Voice has no microphone support for ${process.platform}-${process.arch} in this build.`);
    if (this.session) return fail('busy', this.session.sessionId === args.sessionId ? 'This session is already recording.' : 'Another chat is recording. Stop it first.');
    if (this.testing) return fail('busy', 'The microphone test is running.');
    if (!(await this.o.hasOpenHub())) return fail('no_openhub', 'OpenHub is not running, so there is nowhere to send the text.');

    let model: ModelId | undefined;
    let load: ModelLoad | undefined;
    let hotwordsFile: string | undefined;
    if (args.source === 'local') {
      const installed = this.o.store.installed();
      model = args.model ?? chooseModel(args.language, installed);
      if (!model) return fail('not_installed', args.language && args.language !== 'auto' && !/^en/i.test(args.language) ? 'Download the multilingual model to dictate in this language.' : 'Download a speech model first.');
      if (!installed.has(model)) return fail('not_installed', `${MODELS[model].name} is not downloaded yet.`);
      if (!languageFits(model, args.language)) return fail('language', `${MODELS[model].name} understands English only. Choose the multilingual model for ${args.language}.`);
      if (MODELS[model].kind === 'offline-moonshine' && !this.o.store.hasVad()) return fail('not_installed', 'The pause detector (silero_vad.onnx) is missing. Remove the model and download it again.');
      load = this.modelLoad(model);
      if (args.useHotwords && args.hotwords?.length && MODELS[model].supportsHotwords) hotwordsFile = await this.hotwordsFile(model, args.hotwords);
    } else if (!this.o.store.hasVad()) {
      try {
        await this.o.ensureVad?.();
      } catch (e) {
        return fail('download', `Could not fetch the pause detector BYOK dictation needs: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!this.o.store.hasVad()) return fail('not_installed', 'The pause detector (silero_vad.onnx) is missing.');
    }

    const rid = ++this.rid;
    const s: Session = { sessionId: args.sessionId, rid, args, model, finalText: '', partial: '', startedAt: Date.now(), stopping: false, fallbackDecided: !args.autoFallback || model === 'moonshine-en' || args.source === 'byok', loaded: false, usedOptions: false };
    if (args.source === 'byok' && args.byok) s.byok = { cfg: args.byok, abort: new AbortController(), next: 0, results: new Map(), pending: new Set() };
    this.session = s;
    this.o.engine.busy();
    try {
      await this.o.engine.ensure();
    } catch (e) {
      this.clear(s);
      return toFailure(e, 'internal');
    }
    const options = await this.optionsFile();
    s.usedOptions = !!options;
    try {
      const answer = await new Promise<FromChild>((resolve, reject) => {
        s.started = resolve;
        const t = setTimeout(() => reject(new Error('The microphone did not open within 10 seconds.')), this.o.startTimeoutMs ?? 10_000);
        t.unref?.();
        this.o.engine.send({ t: 'start', rid, mode: args.source, model: load, language: args.language, hotwordsFile, vadPath: this.o.store.hasVad() ? vadPath(this.o.root) : undefined, threads: recognitionThreads(os.cpus().length), provider: cpuProvider(options) });
      });
      s.started = undefined;
      if (answer.t === 'startFailed') {
        this.mic = answer.code === 'mic' ? this.mic : answer.code;
        this.clear(s);
        this.o.engine.send({ t: 'stop', rid, cancel: true });
        return fail('mic', answer.message);
      }
      this.mic = 'ok';
    } catch (e) {
      this.clear(s);
      this.o.engine.send({ t: 'stop', rid, cancel: true });
      return toFailure(e, 'mic');
    }
    this.armSilence(s);
    s.totalTimer = setTimeout(() => void this.end(s, 'limit', false, `Stopped after ${Math.round(this.limits.totalMs / 60000)} minutes, the longest one recording can be.`), this.limits.totalMs);
    return { ok: true };
  }

  async stop(raw: unknown): Promise<Result> {
    const p = parseStopArgs(raw);
    if (!p.ok) return p;
    const s = this.session;
    if (!s || s.sessionId !== p.value.sessionId) return fail('no_session', 'This session is not recording.');
    await this.end(s, p.value.cancel ? 'cancel' : (p.value.reason ?? 'user'), p.value.cancel);
    return { ok: true };
  }

  dispose(): void {
    const s = this.session;
    if (s) void this.end(s, 'hidden', true);
  }

  // -------------------------------------------------------------------------------------------

  private modelLoad(id: ModelId): ModelLoad {
    const m = MODELS[id];
    return { id, kind: m.kind, dir: modelDir(this.o.root, id), leadSilenceSec: m.leadSilenceSec, perStreamLanguage: m.perStreamLanguage };
  }

  private async hotwordsFile(model: ModelId, words: string[]): Promise<string | undefined> {
    const tokens = path.join(modelDir(this.o.root, model), 'tokens.txt');
    if (!existsSync(tokens)) return undefined;
    const lines = tokeniseHotwords(words, readFileSync(tokens, 'utf8'));
    if (!lines.length) return undefined;
    const body = `${lines.join('\n')}\n`;
    const dir = path.join(this.o.root, 'hotwords');
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${model}-${createHash('sha256').update(body).digest('hex').slice(0, 16)}.txt`);
    if (!existsSync(file)) await fsp.writeFile(file, body);
    return file;
  }

  /**
   * The onnxruntime options file (no thread spinning), written once into the storage folder.
   * sherpa-onnx ends the process when it cannot read the file it was given, so it is only named
   * when it is there, and never again after the engine ended while loading with it.
   */
  private async optionsFile(): Promise<string | undefined> {
    if (this.optionsBroken) return undefined;
    const file = path.join(this.o.root, ORT_CONFIG_FILE);
    try {
      if (!existsSync(file) || readFileSync(file, 'utf8') !== ORT_CONFIG) {
        await fsp.mkdir(this.o.root, { recursive: true });
        await fsp.writeFile(file, ORT_CONFIG);
      }
      return file;
    } catch {
      return undefined;
    }
  }

  private ask(msg: Parameters<EngineLike['send']>[0], answer: FromChild['t'], timeoutMs: number): Promise<FromChild> {
    return this.o.engine.ensure().then(
      () =>
        new Promise<FromChild>((resolve, reject) => {
          const w = (m: FromChild) => {
            if (m.t !== answer) return;
            clearTimeout(t);
            this.waiters = this.waiters.filter((x) => x !== w);
            resolve(m);
          };
          const t = setTimeout(() => {
            this.waiters = this.waiters.filter((x) => x !== w);
            reject(new Error('The speech engine did not answer.'));
          }, timeoutMs);
          this.waiters.push(w);
          this.o.engine.send(msg);
        }),
    );
  }

  private emit(e: VoiceEvent): void {
    try {
      this.o.emit(e);
    } catch {
      /* the sink never throws back into the engine */
    }
  }

  private armSilence(s: Session): void {
    if (s.silenceTimer) clearTimeout(s.silenceTimer);
    s.silenceTimer = setTimeout(() => void this.end(s, 'silence', false, `Stopped after ${Math.round(this.limits.silenceMs / 1000)} seconds without words.`), this.limits.silenceMs);
  }

  private onChild(m: FromChild): void {
    for (const w of [...this.waiters]) w(m);
    const s = this.session;
    if (!s || !('rid' in m) || m.rid !== s.rid) return;
    switch (m.t) {
      case 'started':
      case 'startFailed':
        s.started?.(m);
        return;
      case 'level':
        if (!s.stopping) this.emit({ sessionId: s.sessionId, type: 'level', value: m.value });
        return;
      case 'partial':
        if (m.text !== s.partial) {
          s.partial = m.text;
          if (m.text) this.armSilence(s);
          this.emit({ sessionId: s.sessionId, type: 'partial', text: m.text });
        }
        return;
      case 'final':
        this.appendFinal(s, m.text);
        return;
      case 'segment':
        this.sendSegment(s, m.seq, m.wav);
        return;
      case 'loaded':
        s.loaded = true;
        return;
      case 'speed':
        this.checkSpeed(s, m.audioSec, m.decodeSec);
        return;
      case 'micError':
        if (m.code !== 'mic') this.mic = m.code;
        void this.end(s, 'mic', false, m.message);
        return;
      case 'error':
        void this.end(s, 'error', true, m.message);
        return;
      case 'flushed':
        s.flushed?.();
        return;
      default:
        return;
    }
  }

  private appendFinal(s: Session, piece: string): void {
    const text = piece.trim();
    if (!text) return;
    s.finalText = joinText(s.finalText, text);
    this.armSilence(s);
    this.emit({ sessionId: s.sessionId, type: 'final', text: s.finalText });
  }

  private checkSpeed(s: Session, audioSec: number, decodeSec: number): void {
    if (s.fallbackDecided || s.stopping) return;
    const d = shouldFallBack({ audioSec, decodeSec });
    if (d === 'wait') return;
    s.fallbackDecided = true;
    if (d !== 'switch' || !this.o.store.isInstalled('moonshine-en') || !this.o.store.hasVad()) return;
    const factor = (decodeSec / audioSec).toFixed(2);
    s.model = 'moonshine-en';
    this.o.engine.send({ t: 'switch', rid: s.rid, model: this.modelLoad('moonshine-en') });
    this.emit({ sessionId: s.sessionId, type: 'fallback', to: 'moonshine-en', why: `${MODELS[s.args.model ?? 'nemotron-en']?.name ?? 'The model'} needed ${factor} s of work for each second of speech on this computer, too slow to keep up, so the light English model took over.` });
  }

  private sendSegment(s: Session, seq: number, wav: Buffer): void {
    const b = s.byok;
    if (!b) return;
    const run = (this.o.transcribe ?? byokTranscribe)(b.cfg, wav, { language: s.args.language, signal: b.abort.signal }).then(
      (text) => void b.results.set(seq, text),
      (e: unknown) => void b.results.set(seq, e instanceof Error ? e : new Error(String(e))),
    );
    const p: Promise<void> = run.then(() => {
      b.pending.delete(p);
      this.drainByok(s);
    });
    b.pending.add(p);
  }

  /** BYOK answers can arrive out of order; text is appended in the order it was spoken. */
  private drainByok(s: Session): void {
    const b = s.byok;
    if (!b) return;
    while (b.results.has(b.next)) {
      const r = b.results.get(b.next) as string | Error;
      b.results.delete(b.next);
      b.next++;
      if (r instanceof Error) {
        if (!s.stopping || !(r instanceof ByokError && r.message === 'Cancelled.')) void this.end(s, 'error', true, r.message);
        return;
      }
      this.appendFinal(s, r);
    }
  }

  private clear(s: Session): void {
    if (s.silenceTimer) clearTimeout(s.silenceTimer);
    if (s.totalTimer) clearTimeout(s.totalTimer);
    if (this.session === s) this.session = undefined;
    this.o.engine.idle();
  }

  /** Ends a recording: final text first (unless cancelled), then `stopped`. */
  private async end(s: Session, reason: StopReason, cancel: boolean, message?: string, engineGone = false): Promise<void> {
    if (s.stopping) return;
    s.stopping = true;
    if (s.silenceTimer) clearTimeout(s.silenceTimer);
    if (s.totalTimer) clearTimeout(s.totalTimer);
    if (cancel) s.byok?.abort.abort();
    if (!engineGone) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 15_000);
        t.unref?.();
        s.flushed = () => {
          clearTimeout(t);
          resolve();
        };
        this.o.engine.send({ t: 'stop', rid: s.rid, cancel });
      });
    }
    if (s.byok && !cancel) {
      const until = Date.now() + 30_000;
      while (s.byok.pending.size && Date.now() < until) {
        await Promise.race([Promise.all([...s.byok.pending]), new Promise<void>((r) => setTimeout(r, Math.max(1, until - Date.now())).unref?.())]);
      }
      s.byok.abort.abort();
    }
    if (s.partial && !cancel) this.emit({ sessionId: s.sessionId, type: 'partial', text: '' });
    this.clear(s);
    this.emit({ sessionId: s.sessionId, type: 'stopped', reason, ...(message ? { message } : {}) });
  }
}
