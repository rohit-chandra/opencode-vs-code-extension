// BYOK requests, model downloads and archive unpacking, against servers on 127.0.0.1.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { ByokError, buildMultipart, transcribe, transcriptionsUrl } from '../../src/byok';
import { DownloadError, downloadAsset } from '../../src/download';
import type { Asset } from '../../src/models';
import { TarExtractor, safeRelative } from '../../src/tar';

const servers: http.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ohv-unit-'));

describe('BYOK multipart body', () => {
  it('has the fields, then the file, with CRLFs and the closing boundary', () => {
    const mp = buildMultipart({ model: 'whisper-1', language: 'de' }, { field: 'file', name: 'speech.wav', type: 'audio/wav', data: Buffer.from('RIFFdata') }, 'B');
    expect(mp.contentType).toBe('multipart/form-data; boundary=B');
    expect(mp.body.toString()).toBe(
      '--B\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n' +
        '--B\r\nContent-Disposition: form-data; name="language"\r\n\r\nde\r\n' +
        '--B\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\nRIFFdata\r\n--B--\r\n',
    );
  });
  it('a random boundary each time', () => {
    const a = buildMultipart({}, { field: 'f', name: 'n', type: 't', data: Buffer.alloc(0) }).contentType;
    const b = buildMultipart({}, { field: 'f', name: 'n', type: 't', data: Buffer.alloc(0) }).contentType;
    expect(a).not.toBe(b);
  });
  it('appends /audio/transcriptions to the base URL', () => {
    expect(transcriptionsUrl('https://api.openai.com/v1').href).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(transcriptionsUrl('http://localhost:8000/v1/').href).toBe('http://localhost:8000/v1/audio/transcriptions');
    expect(transcriptionsUrl('https://x.example/openai/v1?api-version=1').href).toBe('https://x.example/openai/v1/audio/transcriptions?api-version=1');
  });
});

describe('BYOK request', () => {
  it('sends the key, the model and the language, and returns the text', async () => {
    let seen: { auth?: string; body?: string } = {};
    const base = await serve((req, res) => {
      const c: Buffer[] = [];
      req.on('data', (d: Buffer) => c.push(d));
      req.on('end', () => {
        seen = { auth: req.headers.authorization, body: Buffer.concat(c).toString('latin1') };
        res.end(JSON.stringify({ text: ' hello there ' }));
      });
    });
    const text = await transcribe({ baseUrl: `${base}/v1`, model: 'gpt-4o-transcribe', apiKey: 'k1' }, Buffer.from('RIFF'), { language: 'pt-BR' });
    expect(text).toBe('hello there');
    expect(seen.auth).toBe('Bearer k1');
    expect(seen.body).toContain('name="model"\r\n\r\ngpt-4o-transcribe');
    expect(seen.body).toContain('name="language"\r\n\r\npt\r\n');
  });
  it('no Authorization header without a key; plain-text answers are accepted', async () => {
    let auth: string | undefined = 'unset';
    const base = await serve((req, res) => {
      auth = req.headers.authorization;
      req.resume();
      req.on('end', () => res.end('plain words'));
    });
    expect(await transcribe({ baseUrl: base, model: 'm', apiKey: '' }, Buffer.from('x'))).toBe('plain words');
    expect(auth).toBeUndefined();
  });
  it('errors say what happened without the key', async () => {
    const base = await serve((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'model overloaded, key sk-abcdefghijklmnop' } }));
      });
    });
    const err = await transcribe({ baseUrl: base, model: 'm', apiKey: 'sk-abcdefghijklmnop' }, Buffer.from('x')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ByokError);
    expect((err as ByokError).status).toBe(500);
    expect((err as Error).message).toMatch(/HTTP 500.*model overloaded/);
    expect((err as Error).message).not.toContain('abcdefghijklmnop');
  });
  it('cannot reach the server', async () => {
    const err = await transcribe({ baseUrl: 'http://127.0.0.1:1', model: 'm', apiKey: 'k' }, Buffer.from('x')).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/Could not reach 127\.0\.0\.1:1/);
  });
});

const asset = (data: Buffer, file = 'f.bin'): Asset => ({ file, sizeBytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });

describe('model download', () => {
  const data = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7) % 251));

  it('follows a redirect, reports progress and checks size and checksum', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/release/f.bin') {
        res.writeHead(302, { Location: '/storage/f.bin?sig=1' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Length': data.length });
      res.end(data);
    });
    const dir = tmp();
    const progress: number[] = [];
    await downloadAsset(`${base}/release/f.bin`, path.join(dir, 'f.bin'), asset(data), { onProgress: (n) => progress.push(n) });
    expect(readFileSync(path.join(dir, 'f.bin')).equals(data)).toBe(true);
    expect(progress.at(-1)).toBe(data.length);
    expect(existsSync(path.join(dir, 'f.bin.part'))).toBe(false);
  });

  it('resumes a broken download with a Range request', async () => {
    let calls = 0;
    const ranges: (string | undefined)[] = [];
    const base = await serve((req, res) => {
      calls++;
      ranges.push(req.headers.range);
      if (calls === 1) {
        // Send half, then break the connection.
        res.writeHead(200, { 'Content-Length': data.length });
        res.write(data.subarray(0, 120_000), () => setTimeout(() => res.destroy(), 50));
        return;
      }
      const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
      res.writeHead(206, { 'Content-Length': data.length - from, 'Content-Range': `bytes ${from}-${data.length - 1}/${data.length}` });
      res.end(data.subarray(from));
    });
    const dir = tmp();
    const dest = path.join(dir, 'f.bin');
    const first = await downloadAsset(`${base}/f.bin`, dest, asset(data)).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(DownloadError);
    expect((first as DownloadError).code).toBe('network');
    expect(existsSync(`${dest}.part`)).toBe(true);
    await downloadAsset(`${base}/f.bin`, dest, asset(data));
    expect(ranges[1]).toMatch(/^bytes=\d+-$/);
    expect(readFileSync(dest).equals(data)).toBe(true);
  });

  it('refuses a file of the wrong size before downloading it', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Length': 10 });
      res.end(Buffer.alloc(10));
    });
    const dir = tmp();
    const err = await downloadAsset(`${base}/f.bin`, path.join(dir, 'f.bin'), asset(data)).catch((e: unknown) => e);
    expect((err as DownloadError).code).toBe('size');
    expect(existsSync(path.join(dir, 'f.bin'))).toBe(false);
  });

  it('throws away a file whose checksum does not match', async () => {
    const wrong = Buffer.from(data);
    wrong[1000] ^= 0xff;
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Length': wrong.length });
      res.end(wrong);
    });
    const dir = tmp();
    const err = await downloadAsset(`${base}/f.bin`, path.join(dir, 'f.bin'), asset(data)).catch((e: unknown) => e);
    expect((err as DownloadError).code).toBe('checksum');
    expect(existsSync(path.join(dir, 'f.bin'))).toBe(false);
    expect(existsSync(path.join(dir, 'f.bin.part'))).toBe(false);
  });

  it('can be cancelled, and keeps the part for later', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Length': data.length });
      res.write(data.subarray(0, 50_000)); // and then nothing more
    });
    const dir = tmp();
    const ac = new AbortController();
    const p = downloadAsset(`${base}/f.bin`, path.join(dir, 'f.bin'), asset(data), { signal: ac.signal, onProgress: (n) => n >= 50_000 && ac.abort() });
    const err = await p.catch((e: unknown) => e);
    expect((err as DownloadError).code).toBe('cancelled');
    expect(existsSync(path.join(dir, 'f.bin.part'))).toBe(true);
  });

  it('HTTP errors', async () => {
    const base = await serve((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const err = await downloadAsset(`${base}/f.bin`, path.join(tmp(), 'f.bin'), asset(data)).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/HTTP 404/);
  });
});

/** A tar archive built by hand: ustar headers, one top-level folder. */
function tarOf(entries: { name: string; data?: string; type?: string }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100, 'utf8');
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    const body = Buffer.from(e.data ?? '');
    h.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    h.write('00000000000\0', 136);
    h.write(e.type ?? '0', 156);
    h.write('ustar\0', 257);
    h.write('00', 263);
    h.fill(' ', 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

describe('tar unpacking', () => {
  it('strips the top folder and writes files, in small chunks too', async () => {
    const tar = tarOf([
      { name: 'model-x/', type: '5' },
      { name: 'model-x/tokens.txt', data: 'a 0\nb 1\n' },
      { name: 'model-x/test_wavs/', type: '5' },
      { name: 'model-x/test_wavs/0.wav', data: 'RIFF'.repeat(300) },
      { name: 'model-x/empty', data: '' },
    ]);
    const dir = tmp();
    const chunks = Array.from({ length: Math.ceil(tar.length / 77) }, (_, i) => tar.subarray(i * 77, (i + 1) * 77));
    await pipeline(Readable.from(chunks), new TarExtractor(dir, 1));
    expect(readFileSync(path.join(dir, 'tokens.txt'), 'utf8')).toBe('a 0\nb 1\n');
    expect(readFileSync(path.join(dir, 'test_wavs', '0.wav'), 'utf8')).toBe('RIFF'.repeat(300));
    expect(readFileSync(path.join(dir, 'empty'), 'utf8')).toBe('');
  });
  it('never writes outside the target, and skips links', async () => {
    const outside = tmp();
    const dir = path.join(outside, 'inside');
    const tar = tarOf([
      { name: 'm/../../escape.txt', data: 'x' },
      { name: '/abs.txt', data: 'x' },
      { name: 'm/link', type: '2' },
      { name: 'm/ok.txt', data: 'fine' },
    ]);
    await pipeline(Readable.from([tar]), new TarExtractor(dir, 1));
    expect(existsSync(path.join(outside, 'escape.txt'))).toBe(false);
    expect(existsSync(path.join(dir, 'link'))).toBe(false);
    expect(readFileSync(path.join(dir, 'ok.txt'), 'utf8')).toBe('fine');
  });
  it('safe names', () => {
    expect(safeRelative('a/b/c', 1)).toBe('b/c');
    expect(safeRelative('a/', 1)).toBeUndefined();
    expect(safeRelative('a/../b', 1)).toBeUndefined();
    expect(safeRelative('C:/x/y', 1)).toBeUndefined();
    expect(safeRelative('./a/b', 1)).toBe('b');
  });
  it('a truncated archive is an error', async () => {
    const tar = tarOf([{ name: 'm/big', data: 'x'.repeat(5000) }]).subarray(0, 1500);
    const dir = tmp();
    writeFileSync(path.join(dir, 'keep'), '');
    await expect(pipeline(Readable.from([tar]), new TarExtractor(dir, 1))).rejects.toThrow(/ends in the middle/);
  });
});
