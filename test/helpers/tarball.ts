import { gzipSync } from 'node:zlib';

/**
 * A `.tar.gz` like GitHub's archive of a commit (everything under `<repo>-<sha>/`), built in memory
 * so the tests install skills without a network. Long paths get a pax header, as `git archive` does.
 */
export interface TarFile {
  name: string;
  data?: string | Uint8Array;
  type?: '0' | '2' | '5';
  mode?: number;
  linkname?: string;
}

function header(name: string, size: number, type: string, mode: number, linkname = ''): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write(mode.toString(8).padStart(7, '0') + '\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(linkname, 157);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512, 0)]);

export function makeTar(files: TarFile[]): Buffer {
  const parts: Buffer[] = [];
  for (const f of files) {
    const data = f.data === undefined ? Buffer.alloc(0) : Buffer.from(f.data);
    if (Buffer.byteLength(f.name) > 100) {
      const rec = (body: string) => {
        let len = body.length + 3;
        for (;;) {
          const line = `${len} ${body}\n`;
          if (Buffer.byteLength(line) === len) return line;
          len = Buffer.byteLength(line);
        }
      };
      const pax = Buffer.from(rec(`path=${f.name}`));
      parts.push(header('pax_header', pax.length, 'x', 0o644), pad(pax));
    }
    const type = f.type ?? '0';
    parts.push(header(f.name, type === '0' ? data.length : 0, type, f.mode ?? (type === '5' ? 0o755 : 0o644), f.linkname));
    if (type === '0') parts.push(pad(data));
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

export function makeTarGz(files: TarFile[]): Uint8Array {
  return new Uint8Array(gzipSync(makeTar(files)));
}
