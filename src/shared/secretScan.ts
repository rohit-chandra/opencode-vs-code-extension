/**
 * Finds secrets (tokens, keys, passwords) in text before it is sent to a model, on this
 * computer. Pure: no Node, no `vscode`; the webview runs it too, so the card can appear before
 * the message leaves the message box.
 *
 * Two kinds of finds:
 * - known formats, recognised by their shape (`ghp_…`, `AKIA…`, `sk-ant-…`, a PEM private key…);
 * - labelled values (`token: …`, `password=…`, `"secret": "…"`) whose value looks random
 *   (long enough, mixed characters, enough entropy, not a placeholder).
 *
 * The documented example keys of AWS (`AKIAIOSFODNN7EXAMPLE`, `…EXAMPLEKEY`) and values that
 * say they are placeholders are not reported: they are in every tutorial and README.
 */

export interface SecretMatch {
  /** Plain name of what was found: "GitHub personal access token", "password in a connection string". */
  kind: string;
  start: number;
  end: number;
  value: string;
  /** A host named near the secret (or the provider's API host), for "Only for". */
  site?: string;
  /** Whether "Save for the agent to use" can work for it; when not, why. */
  saveable: boolean;
  why?: string;
  /** A name for the saved secret, `[a-z0-9-]`. */
  name: string;
}

export interface ScanOptions {
  /** Extra regular expressions (the whole match, or its first group, is the secret). */
  extraPatterns?: readonly string[];
  /** Values the user said are not secrets: exact text, or a regular expression written `/…/`. */
  ignore?: readonly string[];
}

interface Rule {
  kind: string;
  re: RegExp;
  /** Index of the group that holds the secret (0: the whole match). */
  group?: number;
  /** API host of the provider, when the token is for one. */
  site?: string;
  /** Short word for the suggested name. */
  short?: string;
  /** Why it cannot be saved for web requests. */
  notSaveable?: string;
  /** An extra test of the value. */
  check?: (value: string) => boolean;
}

const NOT_HEADER = 'It is not sent as a header, so the agent cannot use it through OpenHub.';

/** Known formats. Order matters where one prefix contains another (`sk-ant-` before `sk-`). */
const RULES: Rule[] = [
  { kind: 'private key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g, notSaveable: `A private key signs things; ${NOT_HEADER}` },
  { kind: 'AWS access key', re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[0-9A-Z]{16}\b/g, short: 'aws', notSaveable: 'AWS keys sign each request; they cannot be added as a header.' },
  { kind: 'GitHub personal access token', re: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g, site: 'api.github.com', short: 'pat' },
  { kind: 'GitHub personal access token', re: /\bghp_[A-Za-z0-9]{30,255}\b/g, site: 'api.github.com', short: 'pat' },
  { kind: 'GitHub token', re: /\bgh[ousr]_[A-Za-z0-9]{30,255}\b/g, site: 'api.github.com', short: 'token' },
  { kind: 'GitLab personal access token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g, site: 'gitlab.com', short: 'pat' },
  { kind: 'GitLab token', re: /\bgl(?:dt|rt|ptt|cbt|oas|soat|ft|imt|agent)-[A-Za-z0-9_-]{20,}\b/g, site: 'gitlab.com', short: 'token' },
  { kind: 'Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, site: 'api.anthropic.com', short: 'key' },
  { kind: 'OpenRouter API key', re: /\bsk-or-v1-[A-Za-z0-9]{40,}\b/g, site: 'openrouter.ai', short: 'key' },
  { kind: 'OpenAI API key', re: /\bsk-(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}/g, site: 'api.openai.com', short: 'key' },
  { kind: 'OpenAI API key', re: /\bsk-[A-Za-z0-9]{32,}\b/g, site: 'api.openai.com', short: 'key', check: (v) => /\d/.test(v) && /[A-Z]/.test(v) && /[a-z]/.test(v.slice(3)) },
  { kind: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g, short: 'key' },
  { kind: 'Google OAuth token', re: /\bya29\.[0-9A-Za-z_-]{20,}/g, short: 'token' },
  { kind: 'Slack webhook address', re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/g, notSaveable: `The secret is the address itself; ${NOT_HEADER}` },
  { kind: 'Slack token', re: /\bxox[abposre]-(?:\d+-)?[A-Za-z0-9-]{10,}\b/g, site: 'slack.com', short: 'token' },
  { kind: 'Discord webhook address', re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{30,}/g, notSaveable: `The secret is the address itself; ${NOT_HEADER}` },
  { kind: 'Stripe secret key', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/g, site: 'api.stripe.com', short: 'key' },
  { kind: 'Stripe test key', re: /\b(?:sk|rk)_test_[0-9A-Za-z]{20,}\b/g, site: 'api.stripe.com', short: 'test-key' },
  { kind: 'Twilio API key', re: /\bSK[0-9a-f]{32}\b/g, site: 'api.twilio.com', short: 'key' },
  { kind: 'SendGrid API key', re: /\bSG\.[A-Za-z0-9_-]{16,32}\.[A-Za-z0-9_-]{16,64}\b/g, site: 'api.sendgrid.com', short: 'key' },
  { kind: 'Mailgun API key', re: /\bkey-[0-9a-f]{32}\b/g, site: 'api.mailgun.net', short: 'key' },
  { kind: 'npm token', re: /\bnpm_[A-Za-z0-9]{36}\b/g, site: 'registry.npmjs.org', short: 'token' },
  { kind: 'PyPI token', re: /\bpypi-AgE[A-Za-z0-9_-]{50,}/g, site: 'upload.pypi.org', short: 'token' },
  { kind: 'Hugging Face token', re: /\bhf_[A-Za-z0-9]{30,}\b/g, site: 'huggingface.co', short: 'token' },
  { kind: 'Azure storage key', re: /\bAccountKey=([A-Za-z0-9+/]{40,}={0,2})/g, group: 1, notSaveable: 'Azure storage keys sign each request; they cannot be added as a header.' },
  { kind: 'DigitalOcean token', re: /\bdo[opr]_v1_[a-f0-9]{64}\b/g, site: 'api.digitalocean.com', short: 'token' },
  { kind: 'Shopify token', re: /\bshp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}\b/g, short: 'token' },
  { kind: 'Telegram bot token', re: /\b\d{8,10}:AA[0-9A-Za-z_-]{33}\b/g, site: 'api.telegram.org', short: 'token', notSaveable: `Telegram puts the token in the address; ${NOT_HEADER}` },
  { kind: 'Atlassian API token', re: /\bATATT3[A-Za-z0-9_=-]{100,}/g, short: 'token' },
  { kind: 'Linear API key', re: /\blin_api_[A-Za-z0-9]{40}\b/g, site: 'api.linear.app', short: 'key' },
  { kind: 'Notion token', re: /\b(?:secret_[A-Za-z0-9]{43}|ntn_[A-Za-z0-9]{40,})\b/g, site: 'api.notion.com', short: 'token' },
  { kind: 'Doppler token', re: /\bdp\.(?:pt|st|sa|ct|scim|audit)\.[A-Za-z0-9]{40,}\b/g, site: 'api.doppler.com', short: 'token' },
  { kind: 'Databricks token', re: /\bdapi[a-f0-9]{32}(?:-\d)?\b/g, short: 'token' },
  { kind: 'Groq API key', re: /\bgsk_[A-Za-z0-9]{48,}\b/g, site: 'api.groq.com', short: 'key' },
  { kind: 'xAI API key', re: /\bxai-[A-Za-z0-9]{60,}\b/g, site: 'api.x.ai', short: 'key' },
  { kind: 'Replicate token', re: /\br8_[A-Za-z0-9]{37}\b/g, site: 'api.replicate.com', short: 'token' },
  { kind: 'Perplexity API key', re: /\bpplx-[A-Za-z0-9]{40,}\b/g, site: 'api.perplexity.ai', short: 'key' },
  { kind: 'Square token', re: /\bsq0(?:atp|csp)-[0-9A-Za-z_-]{22,}\b/g, site: 'connect.squareup.com', short: 'token' },
  { kind: 'Postman API key', re: /\bPMAK-[a-f0-9]{24}-[a-f0-9]{34}\b/g, site: 'api.getpostman.com', short: 'key' },
  { kind: 'JSON web token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, short: 'token' },
  { kind: 'password in a connection string', re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"`]{1,64}:([^\s@/'"`]{3,200})@[A-Za-z0-9.-]+/g, group: 1, notSaveable: `A database password is not sent as a web header, so the agent cannot use it through OpenHub.`, check: (v) => !isPlaceholder(v) },
  { kind: 'bearer token', re: /\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)/g, group: 1, short: 'token', check: (v) => looksRandom(v) },
  { kind: 'password in a Basic header', re: /\bAuthorization:\s*Basic\s+([A-Za-z0-9+/]{12,}={0,2})/gi, group: 1, notSaveable: 'It is a user name and password together; save the password alone with Add secret… instead.' },
];

/** Words that name a secret in a label: `token: …`, `API_KEY=…`, `"password": "…"`. Found first, then the label around them. */
const LABEL_WORD = /personal[ _-]access[ _-]token|access[ _-]?token|auth[ _-]?token|api[ _-]?key|apikey|access[ _-]?key|secret[ _-]?key|client[ _-]?secret|private[ _-]?key|token|secret|password|passwd|pwd|passphrase|pat|credentials?/gi;
/** After the label: the rest of its name, a quote, `:` / `=` / `=>` / `is`, and the value. Anchored (`y`), so no scan runs twice. */
const LABEL_TAIL = /(?:[_.-][A-Za-z0-9]{1,30}){0,4}["']?\s{0,5}(?:[:=]|=>|\bis\b)\s{0,5}["'`]?([^\s"'`,;)}\]]{1,1000})/y;

/** Labelled values, in linear time (a regular expression with a repeated prefix took seconds on long snake_case text). */
function labelled(text: string): { label: string; value: string; index: number }[] {
  const out: { label: string; value: string; index: number }[] = [];
  for (const m of text.matchAll(LABEL_WORD)) {
    const at = m.index ?? 0;
    // The word must not run on into letters or digits on its left side (`mytoken` is not a label; `MY_TOKEN` is).
    const before = text[at - 1];
    if (before && /[A-Za-z0-9]/.test(before)) continue;
    LABEL_TAIL.lastIndex = at + m[0].length;
    const tail = LABEL_TAIL.exec(text);
    if (!tail) continue;
    // The label's own prefix (`AWS_`, `github.`), at most 40 characters back.
    let from = at;
    while (from > 0 && at - from < 40 && /[A-Za-z0-9_.-]/.test(text[from - 1])) from--;
    out.push({ label: text.slice(from, at) + m[0] + tail[0].slice(0, tail[0].length - tail[1].length), value: tail[1], index: LABEL_TAIL.lastIndex - tail[1].length });
  }
  return out;
}

const AWS_EXAMPLES = /EXAMPLE(?:KEY)?$/;
const PLACEHOLDER = /^(?:x+|\*+|\.+|-+|_+|0+|1234.*|abc.*|test|testing|password|secret|token|changeme|change[_-]?me|example.*|sample.*|dummy.*|placeholder.*|redacted|null|none|undefined|true|false|todo|tbd|fixme|your[_-].*|my[_-].*|<.*>|\[.*\]|\{.*\}|\$\{.*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_]+%|process\.env.*|os\.environ.*|env\..*|secrets\..*|.*\.\.\.)$/i;

/** A value that is obviously not real. */
export function isPlaceholder(value: string): boolean {
  const v = value.trim();
  if (PLACEHOLDER.test(v)) return true;
  if (/(?:xxxx|\*\*\*\*|<your|your[-_]?(?:key|token|secret|password)|example|placeholder|changeme|dummy|redacted)/i.test(v)) return true;
  if (/^\[(?:SECRET|saved as)/.test(v) || /^[$%{<]|^\{\{/.test(v)) return true;
  return new Set(v).size <= 3;
}

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let e = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    e -= p * Math.log2(p);
  }
  return e;
}

/** Long enough, mixed characters, high entropy, not a word, path, hex hash or placeholder. */
export function looksRandom(value: string): boolean {
  const v = value.trim();
  if (v.length < 12 || v.length > 1000) return false;
  if (isPlaceholder(v)) return false;
  if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(v) && !/[A-F]/.test(v)) return false; // a git SHA or a sha256 checksum
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return false; // a UUID
  if (/^(?:https?:|file:|\.{0,2}\/|[A-Za-z]:\\)/.test(v)) return false; // an address or a path
  if (/^[a-z]+(?:[_-][a-z]+)*$/i.test(v)) return false; // words: some_variable_name, CONSTANT_NAME
  if (/^\d+(?:\.\d+)*$/.test(v)) return false; // numbers and versions
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(v)).length;
  if (classes < 2) return false;
  return entropy(v) >= (v.length >= 24 ? 3.5 : 3.0);
}

const HOST = /\b(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,24}|internal|local|lan|corp))\b(?::\d+)?/gi;
const NOT_HOSTS = /\.(?:js|ts|tsx|jsx|json|md|py|rb|go|rs|java|cs|cpp|c|h|txt|yml|yaml|toml|ini|env|lock|log|sh|ps1|html|css|png|jpg|svg|pdf|zip)$/i;

/** The host named nearest to `at` (within 300 characters), for "Only for". */
export function nearestHost(text: string, start: number, end: number): string | undefined {
  const from = Math.max(0, start - 300);
  const to = Math.min(text.length, end + 300);
  const around = text.slice(from, to);
  let best: { host: string; d: number } | undefined;
  for (const m of around.matchAll(HOST)) {
    const host = m[1].toLowerCase();
    const at = from + (m.index ?? 0);
    if (at >= start && at < end) continue; // inside the secret itself
    if (NOT_HOSTS.test(host) || /^\d+(?:\.\d+)+$/.test(host)) continue;
    if (!/^https?:/i.test(m[0]) && host.split('.').length < 2) continue;
    const d = at < start ? start - at : at - end;
    if (!best || d < best.d) best = { host, d };
  }
  return best?.host;
}

/** `wiki.example.com` + "personal access token" → `wiki-pat`. */
export function suggestName(site: string | undefined, short: string): string {
  const labels = (site ?? '').split('.').filter((l) => l && !/^(?:api|www|app|my|portal|rest|v\d+)$/.test(l));
  const base = labels[0] ?? 'secret';
  return slug(`${base}-${short}`);
}

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'secret';
}

function labelKind(label: string): { kind: string; short: string; notSaveable?: string } {
  const l = label.toLowerCase().replace(/[_.\s-]+/g, ' ');
  if (/personal access token|\bpat\b/.test(l)) return { kind: 'personal access token', short: 'pat' };
  if (/private key/.test(l)) return { kind: 'private key', short: 'key', notSaveable: `A private key signs things; ${NOT_HEADER}` };
  if (/client secret/.test(l)) return { kind: 'client secret', short: 'secret' };
  if (/pass(?:wd|word|phrase)?\b|pwd/.test(l)) return { kind: 'password', short: 'password' };
  if (/token/.test(l)) return { kind: 'personal access token', short: 'pat' };
  if (/key/.test(l)) return { kind: 'API key', short: 'key' };
  if (/credential/.test(l)) return { kind: 'credential', short: 'secret' };
  return { kind: 'secret', short: 'secret' };
}

function ignored(value: string, ignore: readonly string[] | undefined): boolean {
  for (const rule of ignore ?? []) {
    if (!rule) continue;
    const re = /^\/(.+)\/([a-z]*)$/.exec(rule);
    if (re) {
      try {
        if (new RegExp(re[1], re[2].replace(/g/g, '')).test(value)) return true;
      } catch {
        /* a bad pattern in settings matches nothing */
      }
    } else if (rule === value) return true;
  }
  return false;
}

/** Every secret in `text`, in order, without overlaps (the first rule to claim a span keeps it). */
export function scanSecrets(text: string, options: ScanOptions = {}): SecretMatch[] {
  if (!text || text.length < 8) return [];
  const found: SecretMatch[] = [];
  const taken = (s: number, e: number) => found.some((f) => s < f.end && e > f.start);
  const add = (m: Omit<SecretMatch, 'name'> & { short?: string }) => {
    if (taken(m.start, m.end) || ignored(m.value, options.ignore)) return;
    const { short, ...rest } = m;
    found.push({ ...rest, name: suggestName(m.site, short ?? 'secret') });
  };
  for (const rule of RULES) {
    for (const m of text.matchAll(rule.re)) {
      const g = rule.group ?? 0;
      const value = m[g];
      if (!value) continue;
      const start = (m.index ?? 0) + (g ? m[0].indexOf(value) : 0);
      const end = start + value.length;
      if (AWS_EXAMPLES.test(value) && rule.kind.startsWith('AWS')) continue;
      if (rule.check && !rule.check(value)) continue;
      const site = nearestHost(text, start, end) ?? rule.site;
      add({ kind: rule.kind, start, end, value, site, saveable: !rule.notSaveable, why: rule.notSaveable, short: rule.short });
    }
  }
  // An AWS secret access key: 40 characters next to an access key id, or under its own label.
  for (const m of text.matchAll(/(?:aws_?secret_?access_?key|secret_?access_?key|SecretAccessKey)["']?\s*[:=]\s*["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+])/gi)) {
    const value = m[1];
    if (AWS_EXAMPLES.test(value)) continue;
    const start = (m.index ?? 0) + m[0].lastIndexOf(value);
    add({ kind: 'AWS secret key', start, end: start + value.length, value, saveable: false, why: 'AWS keys sign each request; they cannot be added as a header.', short: 'aws' });
  }
  if (found.some((f) => f.kind === 'AWS access key')) {
    for (const m of text.matchAll(/(?<![A-Za-z0-9/+])([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/g)) {
      const value = m[1];
      if (AWS_EXAMPLES.test(value) || !looksRandom(value) || !/[/+]|[A-Z].*\d|\d.*[A-Z]/.test(value)) continue;
      const start = m.index ?? 0;
      if (!found.some((f) => f.kind === 'AWS access key' && Math.abs(f.start - start) < 300)) continue;
      add({ kind: 'AWS secret key', start, end: start + value.length, value, saveable: false, why: 'AWS keys sign each request; they cannot be added as a header.', short: 'aws' });
    }
  }
  for (const pattern of options.extraPatterns ?? []) {
    let re: RegExp;
    try {
      re = new RegExp(pattern, 'g');
    } catch {
      continue;
    }
    for (const m of text.matchAll(re)) {
      const value = m[1] ?? m[0];
      if (!value || value.length < 4) continue;
      const start = (m.index ?? 0) + (m[1] ? m[0].indexOf(value) : 0);
      const site = nearestHost(text, start, start + value.length);
      add({ kind: 'secret', start, end: start + value.length, value, site, saveable: true, short: 'secret' });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  for (const l of labelled(text)) {
    const value = l.value.replace(/[.!?]+$/, '');
    if (!looksRandom(value)) continue;
    const start = l.index;
    const end = start + value.length;
    const k = labelKind(l.label);
    const site = nearestHost(text, start, end);
    add({ kind: k.kind, start, end, value, site, saveable: !k.notSaveable, why: k.notSaveable, short: k.short });
  }
  return found.sort((a, b) => a.start - b.start);
}

/** Replace each match (from the end, so offsets hold) with what `by` returns for it. */
export function replaceMatches(text: string, matches: readonly SecretMatch[], by: (m: SecretMatch) => string): string {
  let out = text;
  for (const m of [...matches].sort((a, b) => b.start - a.start)) out = out.slice(0, m.start) + by(m) + out.slice(m.end);
  return out;
}

/** What a masked secret is replaced with in a message. */
export const maskText = (m: Pick<SecretMatch, 'kind'>): string => `[SECRET: ${m.kind} removed]`;
/** What a saved secret is replaced with in a message: tells the model how to use it. */
export const savedText = (name: string): string => `[saved as ${name}: use the openhub_request tool]`;
/** Drafts keep this instead of the value. */
export const DRAFT_MASK = '[SECRET]';

/** `text` with every secret masked (`[SECRET: kind removed]`, or `replacement`). */
export function maskSecrets(text: string, options: ScanOptions = {}, replacement?: (m: SecretMatch) => string): { text: string; matches: SecretMatch[] } {
  const matches = scanSecrets(text, options);
  return { text: matches.length ? replaceMatches(text, matches, replacement ?? maskText) : text, matches };
}

/** Where in an outbound message a secret was found: the text, or an attachment by id. */
export interface OutboundMatch extends SecretMatch {
  where: 'text' | string;
  /** The attachment's chip name, when it is in one. */
  whereLabel?: string;
}

/** Everything that goes to the model with a message: its text and each attachment's text. */
export function scanOutbound(input: { text: string; attachments?: readonly { id: string; name: string; label?: string; text?: string }[] }, options: ScanOptions = {}): OutboundMatch[] {
  const out: OutboundMatch[] = scanSecrets(input.text, options).map((m) => ({ ...m, where: 'text' }));
  for (const a of input.attachments ?? []) {
    if (!a.text) continue;
    for (const m of scanSecrets(a.text, options)) out.push({ ...m, where: a.id, whereLabel: a.label ?? a.name });
  }
  return out;
}

/** How the card names what it found: "a personal access token", "3 secrets". */
export function secretsTitle(matches: readonly Pick<SecretMatch, 'kind'>[]): string {
  if (matches.length === 1) {
    const k = matches[0].kind;
    return `Your message has ${/^[aeiouAEIOU]/.test(k) && !/^(?:one|use)/i.test(k) ? 'an' : 'a'} ${k}`;
  }
  return `This looks like ${matches.length} secrets`;
}

/** A valid "Only for" site: a host name, or an https address whose host is taken. */
export function siteOf(input: string): string | undefined {
  const s = input.trim().toLowerCase();
  if (!s) return undefined;
  if (/^http:\/\//.test(s)) return undefined;
  const host = s.replace(/^https:\/\//, '').replace(/[/?#].*$/, '').replace(/:443$/, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/.test(host)) return undefined;
  if (!host.includes('.') && !/^localhost(?::\d+)?$/.test(host)) return undefined;
  return host;
}

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Hosts of models that run on this computer: their messages skip the check. */
export function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127\./.test(h) || h.endsWith('.localhost');
}

/** The host of a base URL, or undefined. */
export function hostOfUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(url.trim());
  return m?.[1];
}
