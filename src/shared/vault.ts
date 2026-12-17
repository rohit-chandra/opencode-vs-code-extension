/**
 * Shared shapes of the secret check and the saved secrets (vault), for the host and the
 * webview. Pure: no Node, no `vscode`.
 */

/** How OpenHub adds a saved secret to a request. */
export interface VaultAuth {
  /** `bearer`: `Authorization: Bearer <value>`; `basic`: `Authorization: Basic base64(user:value)`; `header`: `<header>: <value>`. */
  style: 'bearer' | 'basic' | 'header';
  user?: string;
  header?: string;
}

/** A saved secret as the chat shows it: never its value. */
export interface VaultEntryView {
  name: string;
  /** The one host it may be sent to (`wiki.example.com`). */
  site: string;
  keep: 'session' | 'forever';
  auth: VaultAuth;
  created: number;
  lastUsed?: number;
}

/** What the user chose on the secret card for one secret (matched by its value). */
export interface SecretDecision {
  value: string;
  action: 'save' | 'mask' | 'send';
  name?: string;
  site?: string;
  keep?: 'session' | 'forever';
}

/** An agent's request with a saved secret that waits for the user (board A3). */
export interface VaultAsk {
  id: string;
  secret: string;
  site: string;
  method: string;
  path: string;
  /** `read`: the first GET/HEAD of this secret in this session; `change`: every POST/PUT/PATCH/DELETE. */
  kind: 'read' | 'change';
  /** "Updates the page Release notes: +34 lines, −6 lines." */
  summary: string;
  /** Whether See change has something to open. */
  hasBody: boolean;
  engine: string;
  /** Reads of this site were allowed earlier in this conversation. */
  readAllowed?: boolean;
}

/** Everything the secret card, the Saved secrets panel and the approval cards need. */
export interface SecretsView {
  /** `opencodeHub.secrets.check`. */
  check: boolean;
  extraPatterns: string[];
  ignore: string[];
  /** The model in use runs on this computer: its messages are not checked. */
  local: boolean;
  /** Whether "Save for the agent to use" works with this engine now, and why not. */
  save: { ok: boolean; why?: string };
  saved: VaultEntryView[];
  asks: VaultAsk[];
}

export const NO_SECRETS: SecretsView = { check: true, extraPatterns: [], ignore: [], local: false, save: { ok: true }, saved: [], asks: [] };

/** The tool's name, as agents see it (Claude Code shows `mcp__openhub_vault__openhub_request`). */
export const VAULT_SERVER = 'openhub_vault';
export const VAULT_TOOL = 'openhub_request';
export const VAULT_LIST_TOOL = 'openhub_saved_secrets';

/** `[a-z0-9-]`, at most 40, starting with a letter or digit. */
export const VAULT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** "2 min ago", "yesterday", "5 days ago". */
export function agoText(at: number | undefined, now = Date.now()): string {
  if (!at) return 'never used';
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return 'yesterday';
  return `${d} days ago`;
}

/** What a step line says for a call of the tool: "Read Release notes page · wiki.example.com · wiki-pat". */
export function vaultStep(input: unknown): { verb: string; target: string } | undefined {
  const i = (input ?? {}) as { secret?: unknown; method?: unknown; url?: unknown };
  if (typeof i.url !== 'string') return undefined;
  let host = i.url;
  let path = '';
  try {
    const u = new URL(i.url);
    host = u.host;
    path = u.pathname === '/' ? '' : u.pathname;
  } catch {
    /* shown as it came */
  }
  const method = typeof i.method === 'string' ? i.method.toUpperCase() : 'GET';
  const verb = method === 'GET' || method === 'HEAD' ? 'Read' : method === 'DELETE' ? 'Deleted' : 'Changed';
  return { verb, target: [host + path, typeof i.secret === 'string' ? i.secret : undefined].filter(Boolean).join(' · ') };
}

/** Count of added and removed lines between two texts (a multiset of lines; enough for a summary). */
export function lineChange(before: string, after: string): { added: number; removed: number } {
  const a = new Map<string, number>();
  for (const l of before.split('\n')) a.set(l, (a.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of after.split('\n')) {
    const n = a.get(l) ?? 0;
    if (n > 0) a.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of a.values()) removed += n;
  return { added, removed };
}

/** A page title in a JSON body (`title`, `name`, `subject`, or `page.title`), for the change card. */
export function bodyTitle(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    for (const k of ['title', 'name', 'subject', 'summary']) if (typeof j[k] === 'string' && (j[k] as string).trim()) return (j[k] as string).trim().slice(0, 120);
    const page = j.page as Record<string, unknown> | undefined;
    if (page && typeof page.title === 'string') return page.title.slice(0, 120);
  } catch {
    /* not JSON */
  }
  return undefined;
}

export function bytesText(n: number): string {
  return n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** The tools of the saved-secrets server, as every engine's agent sees them. */
export const VAULT_TOOLS = [
  {
    name: 'openhub_request',
    description:
      'Make an HTTPS request with a secret the user saved in OpenHub (a token, key or password). You never see the value: OpenHub adds it to the request itself (as the Authorization header unless the secret is set up otherwise), only for that secret\'s own site, and removes it from the answer. Use the name from the user\'s message ("[saved as NAME: ...]") or from openhub_saved_secrets. Do not set Authorization or Cookie headers yourself. Redirects are not followed. Changes (POST, PUT, PATCH, DELETE) and the first read of a site ask the user, so a call may wait for them.',
    inputSchema: {
      type: 'object',
      properties: {
        secret: { type: 'string', description: 'Name of the saved secret, e.g. wiki-pat' },
        method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        url: { type: 'string', description: 'Full https:// address on the secret\'s site' },
        headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Other headers (Content-Type, Accept…)' },
        body: { type: 'string', description: 'Request body, for POST, PUT and PATCH' },
      },
      required: ['secret', 'method', 'url'],
    },
  },
  {
    name: 'openhub_saved_secrets',
    description: 'List the secrets the user saved in OpenHub for agents to use: names and the one site each works on. Never the values.',
    inputSchema: { type: 'object', properties: {} },
  },
];
