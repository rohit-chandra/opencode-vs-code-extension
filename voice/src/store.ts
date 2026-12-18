// The models on disk: which are installed, downloading one (with the VAD the first time),
// cancelling, removing. Lives in the add-on's global storage folder on the user's machine.
// No vscode import: the extension passes the folder and an event sink.

import { fork } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { ModelId, ModelStatus } from './contract';
import { DownloadError, downloadAsset } from './download';
import { ASSET_BASE_URL, INSTALLED_MARKER, MODELS, VAD_ASSET, modelDir, vadPath } from './models';
import { MODEL_IDS } from './contract';

export type DownloadEvent = { type: 'download'; id: ModelId; received: number; total: number; done?: boolean; error?: string };

export interface StoreOptions {
  root: string;
  /** dist/extract.js */
  extractScript: string;
  baseUrl?: string;
  onEvent: (e: DownloadEvent) => void;
  /** At most this many progress events a second per download. */
  progressPerSecond?: number;
}

export class ModelStore {
  private running = new Map<ModelId, AbortController>();
  constructor(private readonly o: StoreOptions) {}

  isInstalled(id: ModelId): boolean {
    return existsSync(path.join(modelDir(this.o.root, id), INSTALLED_MARKER));
  }
  installed(): Set<ModelId> {
    return new Set(MODEL_IDS.filter((id) => this.isInstalled(id)));
  }
  hasVad(): boolean {
    return existsSync(vadPath(this.o.root));
  }
  isDownloading(id: ModelId): boolean {
    return this.running.has(id);
  }

  list(): ModelStatus[] {
    return MODEL_IDS.map((id) => {
      const m = MODELS[id];
      return { id, name: m.name, languages: [...m.languages], sizeBytes: m.archive.sizeBytes, installed: this.isInstalled(id), licence: { ...m.licence } };
    });
  }

  /** Starts the download in the background; progress and the outcome arrive as events. */
  start(id: ModelId): void {
    if (this.running.has(id) || this.isInstalled(id)) {
      if (this.isInstalled(id)) this.o.onEvent({ type: 'download', id, received: MODELS[id].archive.sizeBytes, total: MODELS[id].archive.sizeBytes, done: true });
      return;
    }
    const ac = new AbortController();
    this.running.set(id, ac);
    void this.run(id, ac.signal).finally(() => this.running.delete(id));
  }

  /** Resolves when the download (started with start) has ended, for tests and for removeModel. */
  async whenIdle(id: ModelId): Promise<void> {
    while (this.running.has(id)) await new Promise((r) => setTimeout(r, 50));
  }

  cancel(id: ModelId): boolean {
    const ac = this.running.get(id);
    if (!ac) return false;
    ac.abort();
    return true;
  }

  async remove(id: ModelId): Promise<void> {
    if (this.cancel(id)) await this.whenIdle(id);
    await fsp.rm(modelDir(this.o.root, id), { recursive: true, force: true });
    await fsp.rm(path.join(this.o.root, 'downloads', `${MODELS[id].archive.file}.part`), { force: true });
    if (this.installed().size === 0) await fsp.rm(vadPath(this.o.root), { force: true });
  }

  async removeAll(): Promise<void> {
    for (const id of MODEL_IDS) this.cancel(id);
    for (const id of MODEL_IDS) await this.whenIdle(id);
    await fsp.rm(path.join(this.o.root, 'models'), { recursive: true, force: true });
    await fsp.rm(path.join(this.o.root, 'downloads'), { recursive: true, force: true });
  }

  /** Only the pause detector (644 KB), for BYOK dictation without any local model. */
  async downloadVad(signal?: AbortSignal): Promise<void> {
    if (this.hasVad()) return;
    const downloads = path.join(this.o.root, 'downloads');
    await fsp.mkdir(downloads, { recursive: true });
    await fsp.mkdir(path.join(this.o.root, 'models'), { recursive: true });
    const tmp = path.join(downloads, VAD_ASSET.file);
    await downloadAsset(`${this.o.baseUrl ?? ASSET_BASE_URL}/${VAD_ASSET.file}`, tmp, VAD_ASSET, { signal });
    await fsp.rename(tmp, vadPath(this.o.root));
  }

  private async run(id: ModelId, signal: AbortSignal): Promise<void> {
    const m = MODELS[id];
    const base = this.o.baseUrl ?? ASSET_BASE_URL;
    const needVad = !this.hasVad();
    const total = m.archive.sizeBytes + (needVad ? VAD_ASSET.sizeBytes : 0);
    const downloads = path.join(this.o.root, 'downloads');
    const models = path.join(this.o.root, 'models');
    let vadBytes = 0;
    let lastEmit = 0;
    const every = 1000 / (this.o.progressPerSecond ?? 4);
    const progress = (received: number, force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < every) return;
      lastEmit = now;
      this.o.onEvent({ type: 'download', id, received, total });
    };
    const archive = path.join(downloads, m.archive.file);
    const tmp = path.join(models, `${id}.unpacking`);
    try {
      await fsp.mkdir(downloads, { recursive: true });
      await fsp.mkdir(models, { recursive: true });
      if (needVad) {
        const vadTmp = path.join(downloads, VAD_ASSET.file);
        await downloadAsset(`${base}/${VAD_ASSET.file}`, vadTmp, VAD_ASSET, { signal, onProgress: (n) => progress((vadBytes = n)) });
        await fsp.rename(vadTmp, vadPath(this.o.root));
      }
      if (!existsSync(archive)) await downloadAsset(`${base}/${m.archive.file}`, archive, m.archive, { signal, onProgress: (n) => progress(vadBytes + n) });
      progress(total, true);
      await fsp.rm(tmp, { recursive: true, force: true });
      await this.extract(archive, tmp, signal);
      for (const f of m.files) if (!existsSync(path.join(tmp, f))) throw new Error(`The archive did not contain ${f}.`);
      const dir = modelDir(this.o.root, id);
      await fsp.rm(dir, { recursive: true, force: true });
      await fsp.rename(tmp, dir);
      await fsp.writeFile(path.join(dir, INSTALLED_MARKER), JSON.stringify({ id, archive: m.archive.file, sha256: m.archive.sha256, installedAt: new Date().toISOString() }));
      await fsp.rm(archive, { force: true });
      this.o.onEvent({ type: 'download', id, received: total, total, done: true });
    } catch (e) {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      const cancelled = signal.aborted || (e instanceof DownloadError && e.code === 'cancelled');
      const message = cancelled ? 'Cancelled.' : e instanceof Error ? e.message : String(e);
      this.o.onEvent({ type: 'download', id, received: 0, total, error: message });
    }
  }

  private extract(archive: string, dest: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = fork(this.o.extractScript, [archive, dest], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: [] });
      let err = '';
      child.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
      const onAbort = () => child.kill();
      signal.addEventListener('abort', onAbort, { once: true });
      child.on('error', (e) => reject(e));
      child.on('exit', (code) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) return reject(new DownloadError('Cancelled.', 'cancelled'));
        if (code === 0) resolve();
        else reject(new Error(`Could not unpack the model: ${err.trim().split('\n').pop() || `exit code ${code}`}`));
      });
    });
  }
}
