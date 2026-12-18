// A small streaming tar reader: regular files and folders only, the archive's single top-level
// folder stripped, and nothing written outside the target folder. Used for the model archives
// when no system `tar` can unpack them.

import { mkdirSync, openSync, writeSync, closeSync } from 'node:fs';
import * as path from 'node:path';
import { Writable } from 'node:stream';

export function safeRelative(name: string, strip: number): string | undefined {
  const parts = name.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name) || parts.includes('..')) return undefined;
  const rest = parts.slice(strip);
  return rest.length ? rest.join('/') : undefined;
}

const str = (b: Buffer, off: number, len: number) => {
  const s = b.subarray(off, off + len);
  const z = s.indexOf(0);
  return (z < 0 ? s : s.subarray(0, z)).toString('utf8');
};
const octal = (b: Buffer, off: number, len: number) => {
  // GNU base-256 for large sizes.
  if (b[off] & 0x80) {
    let v = 0;
    for (let i = off + 1; i < off + len; i++) v = v * 256 + b[i];
    return v;
  }
  const s = str(b, off, len).trim();
  return s ? parseInt(s, 8) : 0;
};

export class TarExtractor extends Writable {
  private buf: Buffer = Buffer.alloc(0);
  private state: 'header' | 'body' | 'skip' | 'meta' = 'header';
  private remaining = 0;
  private padding = 0;
  private fd: number | undefined;
  private metaKind = '';
  private meta: Buffer[] = [];
  private nextName: string | undefined;
  private zeroBlocks = 0;
  readonly written: string[] = [];

  constructor(
    private readonly dest: string,
    private readonly strip = 1,
  ) {
    super();
    mkdirSync(dest, { recursive: true });
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    try {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.process();
      cb();
    } catch (e) {
      this.closeFile();
      cb(e as Error);
    }
  }

  override _final(cb: (e?: Error | null) => void): void {
    this.closeFile();
    if (this.state === 'body' && this.remaining > 0) return cb(new Error('The archive ends in the middle of a file.'));
    cb();
  }

  private process(): void {
    for (;;) {
      if (this.state === 'header') {
        if (this.buf.length < 512) return;
        const h = this.buf.subarray(0, 512);
        this.buf = this.buf.subarray(512);
        if (h.every((x) => x === 0)) {
          this.zeroBlocks++;
          continue;
        }
        this.zeroBlocks = 0;
        const size = octal(h, 124, 12);
        const type = String.fromCharCode(h[156] || 48);
        let name = str(h, 0, 100);
        const prefix = str(h, 345, 155);
        if (h.toString('ascii', 257, 262) === 'ustar' && prefix) name = `${prefix}/${name}`;
        if (this.nextName) {
          name = this.nextName;
          this.nextName = undefined;
        }
        this.remaining = size;
        this.padding = (512 - (size % 512)) % 512;
        if (type === 'L' || type === 'x') {
          this.metaKind = type;
          this.meta = [];
          this.state = 'meta';
          continue;
        }
        const rel = safeRelative(name, this.strip);
        if ((type === '0' || type === '7') && rel) {
          const target = path.join(this.dest, ...rel.split('/'));
          mkdirSync(path.dirname(target), { recursive: true });
          this.fd = openSync(target, 'w');
          this.written.push(rel);
          this.state = 'body';
        } else {
          if (type === '5' && rel) mkdirSync(path.join(this.dest, ...rel.split('/')), { recursive: true });
          // Links, devices and unsafe names are skipped.
          this.state = 'skip';
        }
        continue;
      }
      // body, skip or meta: consume `remaining` bytes, then the padding.
      if (this.remaining > 0) {
        if (!this.buf.length) return;
        const n = Math.min(this.remaining, this.buf.length);
        const piece = this.buf.subarray(0, n);
        if (this.state === 'body' && this.fd !== undefined) writeSync(this.fd, piece);
        else if (this.state === 'meta') this.meta.push(Buffer.from(piece));
        this.buf = this.buf.subarray(n);
        this.remaining -= n;
        if (this.remaining > 0) return;
      }
      if (this.buf.length < this.padding) return;
      this.buf = this.buf.subarray(this.padding);
      this.padding = 0;
      if (this.state === 'body') this.closeFile();
      if (this.state === 'meta') {
        const m = Buffer.concat(this.meta);
        if (this.metaKind === 'L') this.nextName = str(m, 0, m.length);
        else {
          const p = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(m.toString('utf8'));
          if (p) this.nextName = p[1];
        }
      }
      this.state = 'header';
    }
  }

  private closeFile(): void {
    if (this.fd !== undefined) {
      closeSync(this.fd);
      this.fd = undefined;
    }
  }
}
