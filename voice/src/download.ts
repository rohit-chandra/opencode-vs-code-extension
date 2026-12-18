// Downloads one file to disk: follows redirects (GitHub release assets redirect to a storage
// host), resumes a `.part` file left by an earlier attempt with an HTTP Range request, and accepts
// the file only when its size and SHA-256 are exactly the expected ones.
//
// Runs in the extension host so that VS Code's proxy settings apply; it only streams to disk and
// never blocks the thread on decompression (that happens in a child process, see extract.ts).

import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fsp } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { Asset } from './models';

export interface DownloadOptions {
  signal?: AbortSignal;
  /** Called with the bytes of this file on disk so far (resumed bytes included). */
  onProgress?: (received: number) => void;
  maxRedirects?: number;
}

export class DownloadError extends Error {
  constructor(
    message: string,
    readonly code: 'size' | 'checksum' | 'http' | 'network' | 'cancelled',
  ) {
    super(message);
  }
}

async function hashExisting(file: string): Promise<{ size: number; hash: ReturnType<typeof createHash> }> {
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(file)) {
      hash.update(chunk as Buffer);
      size += (chunk as Buffer).length;
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  return { size, hash };
}

function get(url: URL, headers: Record<string, string>, signal: AbortSignal | undefined, redirects: number): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.get(url, { headers: { 'User-Agent': 'openhub-voice', ...headers }, signal }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new DownloadError('Too many redirects.', 'http'));
        const next = new URL(res.headers.location, url);
        if (next.protocol !== 'https:' && url.protocol === 'https:') return reject(new DownloadError('Refused a redirect from https to http.', 'http'));
        return get(next, headers, signal, redirects - 1).then(resolve, reject);
      }
      resolve(res);
    });
    req.on('error', (e) => reject(e.name === 'AbortError' ? new DownloadError('Cancelled.', 'cancelled') : new DownloadError(`Could not download: ${(e as NodeJS.ErrnoException).code ?? e.message}.`, 'network')));
  });
}

/**
 * Downloads `url` to `dest`. Keeps `dest + ".part"` while it runs so that a later call resumes it.
 * Resolves when `dest` holds exactly the expected bytes.
 */
export async function downloadAsset(url: string, dest: string, asset: Asset, opts: DownloadOptions = {}): Promise<void> {
  const part = `${dest}.part`;
  let { size, hash } = await hashExisting(part);
  if (size > asset.sizeBytes) {
    await fsp.rm(part, { force: true });
    ({ size, hash } = await hashExisting(part));
  }
  if (size < asset.sizeBytes) {
    const headers: Record<string, string> = size > 0 ? { Range: `bytes=${size}-` } : {};
    const res = await get(new URL(url), headers, opts.signal, opts.maxRedirects ?? 5);
    const status = res.statusCode ?? 0;
    if (status === 200 && size > 0) {
      // The server ignored the Range header: start over.
      size = 0;
      hash = createHash('sha256');
    } else if (status === 416) {
      res.resume();
      await fsp.rm(part, { force: true });
      throw new DownloadError('The partial download did not match the file on the server; it was removed. Try again.', 'size');
    } else if (status !== 200 && status !== 206) {
      res.resume();
      throw new DownloadError(`The download server answered HTTP ${status}.`, 'http');
    }
    const announced = Number(res.headers['content-length']);
    if (Number.isFinite(announced) && announced > 0 && size + announced !== asset.sizeBytes) {
      res.resume();
      await fsp.rm(part, { force: true });
      throw new DownloadError(`The file on the server is ${size + announced} bytes, not the expected ${asset.sizeBytes}. Nothing was installed.`, 'size');
    }
    const out = createWriteStream(part, { flags: size > 0 ? 'a' : 'w' });
    let received = size;
    opts.onProgress?.(received);
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => res.destroy(new DownloadError('Cancelled.', 'cancelled'));
        opts.signal?.addEventListener('abort', onAbort, { once: true });
        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          hash.update(chunk);
          if (received > asset.sizeBytes) res.destroy(new DownloadError('The server sent more bytes than expected.', 'size'));
          else if (!out.write(chunk)) {
            res.pause();
            out.once('drain', () => res.resume());
          }
          opts.onProgress?.(received);
        });
        res.on('end', resolve);
        const broke = (e?: Error) =>
          reject(opts.signal?.aborted ? new DownloadError('Cancelled.', 'cancelled') : e instanceof DownloadError ? e : new DownloadError(`The download broke off${e ? `: ${e.message}` : ''}. Start it again to resume.`, 'network'));
        res.on('error', broke);
        res.on('aborted', () => broke());
        res.on('close', () => {
          if (!res.complete) broke();
        });
      }).finally(() => new Promise<void>((r) => out.end(r)));
    } catch (e) {
      if (e instanceof DownloadError && e.code === 'size') await fsp.rm(part, { force: true });
      throw e;
    }
    size = received;
  }
  if (size !== asset.sizeBytes) throw new DownloadError(`Downloaded ${size} bytes, expected ${asset.sizeBytes}. Start it again to resume.`, 'size');
  const digest = hash.digest('hex');
  if (digest !== asset.sha256) {
    await fsp.rm(part, { force: true });
    throw new DownloadError(`The downloaded file's checksum does not match (${digest.slice(0, 12)}…). It was deleted and nothing was installed.`, 'checksum');
  }
  await fsp.rename(part, dest);
}
