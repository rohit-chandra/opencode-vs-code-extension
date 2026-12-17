import type { VaultAuth } from '../shared/vault';

/** What the agent asked for through `openhub_request`. */
export interface VaultCall {
  secret: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface VaultResult {
  text: string;
  isError: boolean;
  /** The response body as received (scrubbed), for "See change" of a later write and the line count. */
  body?: string;
  status?: number;
}

export const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
export const TIMEOUT_MS = 30_000;

/** Headers the agent may not set: OpenHub adds the credential itself, and nothing else may carry one. */
const STRIPPED = /^(?:authorization|proxy-authorization|cookie|cookie2|host|content-length|connection|transfer-encoding|x-api-key|api-key|x-auth-token|private-token|x-access-token)$/i;

/** Check what the agent asked for against the saved secret's site. Returns the problem in words, or the parsed URL. */
export function checkCall(call: VaultCall, site: string): { url: URL } | { problem: string } {
  const method = String(call.method ?? 'GET').toUpperCase();
  if (!(METHODS as readonly string[]).includes(method)) return { problem: `Method ${method} is not allowed; use GET, HEAD, POST, PUT, PATCH or DELETE.` };
  let url: URL;
  try {
    url = new URL(call.url);
  } catch {
    return { problem: `"${String(call.url).slice(0, 200)}" is not a full address. Use https://${site}/…` };
  }
  if (url.protocol !== 'https:') return { problem: `Only https addresses can be used with a saved secret (got ${url.protocol.replace(/:$/, '')}).` };
  if (url.username || url.password) return { problem: 'The address may not contain a user name or password.' };
  const host = url.port && url.port !== '443' ? `${url.hostname}:${url.port}` : url.hostname;
  if (host.toLowerCase() !== site.toLowerCase()) return { problem: `The secret ${call.secret} works only on ${site}, not on ${host}.` };
  return { url };
}

/** The headers OpenHub sends: the agent's, without any credential, plus the saved secret in the chosen style. */
export function requestHeaders(agent: Record<string, string> | undefined, auth: VaultAuth, value: string): { headers: Record<string, string>; stripped: string[] } {
  const headers: Record<string, string> = {};
  const stripped: string[] = [];
  for (const [k, v] of Object.entries(agent ?? {})) {
    if (typeof v !== 'string' || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k) || /[\r\n]/.test(v)) continue;
    if (STRIPPED.test(k) || (auth.style === 'header' && auth.header && k.toLowerCase() === auth.header.toLowerCase())) {
      stripped.push(k);
      continue;
    }
    headers[k] = v;
  }
  if (auth.style === 'basic') headers.Authorization = `Basic ${Buffer.from(`${auth.user ?? ''}:${value}`).toString('base64')}`;
  else if (auth.style === 'header' && auth.header) headers[auth.header] = value;
  else headers.Authorization = `Bearer ${value}`;
  return { headers, stripped };
}

/** Every form the value could come back in: as is, base64 (also URL-safe), URL-encoded, and the Basic `user:value`. */
export function secretForms(value: string, auth?: VaultAuth): string[] {
  const forms = new Set<string>([value]);
  const b64 = Buffer.from(value).toString('base64');
  forms.add(b64);
  forms.add(b64.replace(/=+$/, ''));
  forms.add(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  forms.add(encodeURIComponent(value));
  forms.add(encodeURIComponent(value).replace(/%20/g, '+'));
  if (auth?.style === 'basic' || auth?.user !== undefined) {
    const basic = Buffer.from(`${auth?.user ?? ''}:${value}`).toString('base64');
    forms.add(basic);
    forms.add(basic.replace(/=+$/, ''));
  }
  return [...forms].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length);
}

/** `text` without any form of the value. */
export function scrub(text: string, value: string, auth?: VaultAuth, name = 'secret'): string {
  let out = text;
  for (const f of secretForms(value, auth)) out = out.split(f).join(`[${name}]`);
  return out;
}

export interface RunOptions {
  fetch?: typeof fetch;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Make the request: the saved secret added by OpenHub, no redirects followed, the answer cut at
 * 1 MB and scrubbed of the value in every form before the agent gets it.
 */
export async function runVaultCall(call: VaultCall, entry: { name: string; site: string; auth: VaultAuth }, value: string, options: RunOptions = {}): Promise<VaultResult> {
  const checked = checkCall(call, entry.site);
  if ('problem' in checked) return { text: checked.problem, isError: true };
  const method = call.method.toUpperCase();
  const { headers, stripped } = requestHeaders(call.headers, entry.auth, value);
  const body = method === 'GET' || method === 'HEAD' ? undefined : call.body;
  if (body !== undefined && Buffer.byteLength(body) > MAX_BODY_BYTES) return { text: `The body is larger than ${MAX_BODY_BYTES / 1024 / 1024} MB.`, isError: true };
  const doFetch = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await doFetch(checked.url, { method, headers, body, redirect: 'manual', signal });
  } catch (err) {
    const why = timeout.aborted ? `no answer within ${(options.timeoutMs ?? TIMEOUT_MS) / 1000} s` : err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
    return { text: scrub(`The request to ${entry.site} failed: ${why}`, value, entry.auth, entry.name), isError: true };
  }
  const max = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const { text: raw, cut } = await readCapped(res, max);
  const lines: string[] = [`${method} ${checked.url.host}${checked.url.pathname} → ${res.status} ${res.statusText}`.trim()];
  if (stripped.length) lines.push(`(OpenHub removed these headers; it adds the credential itself: ${stripped.join(', ')})`);
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    lines.push(`Redirect not followed${location ? `: Location: ${location}` : ''}. Requests with a saved secret never follow redirects; call again with the new address if it is on ${entry.site}.`);
  }
  const type = res.headers.get('content-type');
  if (type) lines.push(`Content-Type: ${type}`);
  const scrubbed = scrub(raw, value, entry.auth, entry.name);
  const note = cut ? `\n\n[Cut at ${Math.round(max / 1024)} KB: the response was longer.]` : '';
  const text = scrub(lines.join('\n'), value, entry.auth, entry.name) + (scrubbed ? `\n\n${scrubbed}` : '') + note;
  return { text, isError: res.status >= 400, body: scrubbed, status: res.status };
}

async function readCapped(res: Response, max: number): Promise<{ text: string; cut: boolean }> {
  if (!res.body) return { text: '', cut: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      chunks.push(value.subarray(0, max - size));
      cut = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), cut };
}
