// Speech-to-text with the user's own key: one OpenAI-compatible
// `POST {baseUrl}/audio/transcriptions` per stretch of speech. The audio goes only to the endpoint
// the user configured in OpenHub; the key is held in memory for this one recording and never
// written anywhere, never logged and never put in an error message.

import * as http from 'node:http';
import * as https from 'node:https';
import { randomBytes } from 'node:crypto';
import type { ByokConfig } from './contract';

export interface Multipart {
  body: Buffer;
  contentType: string;
}

/** multipart/form-data with text fields and one file. */
export function buildMultipart(fields: Record<string, string>, file: { field: string; name: string; type: string; data: Buffer }, boundary = `----openhubvoice${randomBytes(12).toString('hex')}`): Multipart {
  const parts: Buffer[] = [];
  const esc = (s: string) => s.replace(/["\r\n\\]/g, '_');
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${esc(k)}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${esc(file.field)}"; filename="${esc(file.name)}"\r\nContent-Type: ${file.type}\r\n\r\n`, 'utf8'));
  parts.push(file.data);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export function transcriptionsUrl(baseUrl: string): URL {
  const u = new URL(baseUrl);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/audio/transcriptions`;
  return u;
}

export class ByokError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Sends one WAV, returns its text. Rejects with a ByokError whose message is safe to show. */
export function transcribe(cfg: ByokConfig, wav: Buffer, opts: { language?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  const url = transcriptionsUrl(cfg.baseUrl);
  const fields: Record<string, string> = { model: cfg.model, response_format: 'json' };
  if (opts.language && opts.language !== 'auto') fields.language = opts.language.split(/[-_]/)[0].toLowerCase();
  const mp = buildMultipart(fields, { field: 'file', name: 'speech.wav', type: 'audio/wav', data: wav });
  const headers: Record<string, string | number> = { ...(cfg.headers ?? {}), 'Content-Type': mp.contentType, 'Content-Length': mp.body.length, Accept: 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const lib = url.protocol === 'http:' ? http : https;
  return new Promise<string>((resolve, reject) => {
    const req = lib.request(url, { method: 'POST', headers, signal: opts.signal, timeout: opts.timeoutMs ?? 60_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', () => reject(new ByokError(`The connection to ${url.host} broke while reading the answer.`)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 0;
        if (status === 401 || status === 403) return reject(new ByokError(`${url.host} refused the key (HTTP ${status}). Check the provider's key in OpenHub's settings.`, status));
        if (status < 200 || status >= 300) return reject(new ByokError(`${url.host} answered HTTP ${status} to the transcription request${errorDetail(text)}.`, status));
        try {
          const json = JSON.parse(text) as { text?: unknown };
          resolve(typeof json.text === 'string' ? json.text.trim() : '');
        } catch {
          // response_format=json was asked for; a few servers still answer plain text.
          resolve(text.trim());
        }
      });
    });
    req.on('timeout', () => req.destroy(new ByokError(`${url.host} did not answer within ${Math.round((opts.timeoutMs ?? 60_000) / 1000)} s.`)));
    req.on('error', (e) => {
      if (e instanceof ByokError) return reject(e);
      if (e.name === 'AbortError') return reject(new ByokError('Cancelled.'));
      reject(new ByokError(`Could not reach ${url.host}: ${(e as NodeJS.ErrnoException).code ?? e.message}.`));
    });
    req.end(mp.body);
  });
}

/** The server's own error message, short, without anything that looks like a key. */
function errorDetail(body: string): string {
  let msg = '';
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    msg = typeof j.error === 'string' ? j.error : typeof j.error?.message === 'string' ? j.error.message : typeof j.message === 'string' ? j.message : '';
  } catch {
    /* not JSON */
  }
  msg = msg.replace(/\b(sk|key|Bearer)[-_ ]?[A-Za-z0-9_-]{8,}/g, '[hidden]').slice(0, 200);
  return msg ? `: ${msg}` : '';
}
