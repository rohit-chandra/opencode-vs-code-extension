import type { EngineId } from './types';
import { MAX_ISSUE_URL, prefilledIssueUrl } from './feedback';

/**
 * Optional agent setup: skills and MCP servers from OpenHub's own pinned catalog
 * (`src/core/harnessCatalog.json`). Shared by the host (`src/ui/agentSetup.ts`) and the webview
 * (`webview/src/components/AgentSetup.tsx`): the catalog's types, the role bundles, the pills,
 * the token arithmetic and the link that asks for something missing. No Node, no vscode.
 */

export type PublisherType = 'official' | 'maintainer' | 'community';
export type EntryFlag = 'scripts' | 'subAgents' | 'outward' | 'manual' | 'heavy' | 'bestOnClaude';

export interface CatalogSource {
  repo?: string;
  path?: string;
  commit?: string;
  /** Commit date, YYYY-MM-DD. */
  date?: string;
  /** `sha256:<hex>` over the files OpenHub installs (`folderChecksum` in `src/core/skillArchive.ts`). */
  checksum?: string;
  files?: number;
  bytes?: number;
  /** Licence files from the repository root added to the copy, when its folder has none. */
  licenceFiles?: string[];
  /** Paths inside the folder that are not installed (test fixtures with fake secrets and the like). */
  exclude?: string[];
  /** How many lines the secret check and the command guard flag in this pin; read by the reviewer. */
  findings?: number;
  /** Databricks: the name `databricks aitools install` takes. */
  skill?: string;
}

export interface McpInput {
  id: string;
  label: string;
  placeholder?: string;
  /** What a value must look like (a regular expression), checked before anything is written. */
  pattern?: string;
}

export interface CatalogMcp {
  /** The name it gets in each engine's configuration. */
  server: string;
  transport: 'http' | 'stdio';
  /** May hold `{input}` placeholders from `inputs`. */
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  /** Variables the server reads from the user's own environment (named, never stored by OpenHub). */
  envVars?: string[];
  inputs?: McpInput[];
  /** none: works as added; oauth: each engine signs in on first use; env: needs a variable set. */
  signIn: 'none' | 'oauth' | 'env';
  /** A program that must be on PATH for a stdio server. */
  needsCommand?: string;
  tools?: number;
  /** Measured tokens of its tool definitions, when known. */
  tokens?: number;
  costNote?: string;
}

export interface CatalogEntry {
  id: string;
  kind: 'skill' | 'mcp';
  name: string;
  publisher: string;
  publisherType: PublisherType;
  category: string;
  /** One line, at most 90 characters. */
  description: string;
  licence: string;
  source: CatalogSource;
  /** Databricks' skills are installed by its own CLI, never copied. */
  install?: 'databricks-cli';
  /** About what SKILL.md costs when an agent uses it (its size ÷ 4). */
  tokens?: number;
  needs?: string[];
  flags?: EntryFlag[];
  /** Other entries that are added with this one. */
  requires?: string[];
  /** A short, measured reason to pick it, shown in green. */
  evidence?: string;
  /** What to know before adding it. */
  note?: string;
  mcp?: CatalogMcp;
}

export interface Catalog {
  version: number;
  entries: CatalogEntry[];
}

export type SetupScope = 'user' | 'project';
export const SCOPE_LABELS: Record<SetupScope, string> = { user: 'All my projects', project: 'This project' };

/** Every skill costs its name and description in every session, before it is used. */
export const SKILL_LISTING_TOKENS = 100;

export const CATEGORY_LABELS: Record<string, string> = {
  'token-saving': 'Token saving',
  security: 'Security',
  'code-review': 'Code review and pull requests',
  workflow: 'Workflow and debugging',
  planning: 'Planning',
  diagrams: 'Diagrams',
  testing: 'Testing and browsers',
  frontend: 'Front end',
  'ai-engineering': 'AI engineering',
  data: 'Data',
  documents: 'Documents',
  management: 'Managers and leads',
  cloud: 'Cloud',
  docs: 'Docs',
  'code-hosting': 'Code hosting',
  observability: 'Errors and monitoring',
  'project-tracking': 'Project tracking',
  design: 'Design',
};
const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS);

/** The token savers, ticked for everyone (Serena is listed with them, not ticked). */
export const TOKEN_SAVERS = ['token-efficiency', 'caveman', 'ponytail'];
export const TOKEN_SAVING_GROUP = [...TOKEN_SAVERS, 'mcp-serena'];

export interface SetupRole {
  id: string;
  label: string;
  picks: string[];
}

/** Role bundles from the catalog research (section 5): 3 to 5 items, the smallest useful context. */
export const ROLES: SetupRole[] = [
  { id: 'developer', label: 'Software developer', picks: ['sentry-find-bugs', 'mp-tdd', 'mp-diagnosing-bugs', 'mp-pr', 'mcp-context7'] },
  { id: 'ai', label: 'AI engineer', picks: ['anthropic-mcp-builder', 'owasp-mcp-server-review', 'owasp-agent-security-audit', 'mp-writing-for-agents', 'sentry-skill-scanner'] },
  { id: 'ml', label: 'ML engineer', picks: ['openai-jupyter-notebook', 'tob-property-based-testing', 'mp-diagnosing-bugs'] },
  { id: 'data-engineer', label: 'Data engineer', picks: ['ac-sql-code-review', 'google-bigquery-basics', 'mcp-postgres'] },
  { id: 'data-analyst', label: 'Data analyst', picks: ['anthropic-xlsx', 'openai-jupyter-notebook', 'ac-sql-optimization', 'mcp-postgres'] },
  { id: 'lead', label: 'Lead or reviewer', picks: ['mp-grill-me', 'mp-code-review', 'mp-to-tickets', 'mermaid-diagrams'] },
  { id: 'manager', label: 'Manager', picks: ['anthropic-internal-comms', 'ac-meeting-minutes', 'mp-handoff', 'mcp-linear'] },
  { id: 'security', label: 'Security-minded', picks: ['sentry-security-review', 'tob-differential-review', 'sentry-gha-security-review', 'tob-supply-chain-risk-auditor'] },
];

/** What an engine does with skills and MCP servers, for the "Works in" lines. */
export const ENGINE_SKILLS: Record<EngineId, string> = {
  opencode: 'reads ~/.agents/skills itself',
  'claude-code': 'reads ~/.claude/skills: OpenHub links each skill there',
  codex: 'reads ~/.agents/skills itself',
  'vscode-lm': 'loaded by OpenHub',
  direct: 'loaded by OpenHub',
};

export function categoryLabel(c: string): string {
  return CATEGORY_LABELS[c] ?? c.replace(/-/g, ' ').replace(/^./, (x) => x.toUpperCase());
}

/** Entries grouped by category, in the sheet's order. */
export function byCategory(entries: readonly CatalogEntry[]): { id: string; label: string; entries: CatalogEntry[] }[] {
  const map = new Map<string, CatalogEntry[]>();
  for (const e of entries) map.set(e.category, [...(map.get(e.category) ?? []), e]);
  const rank = (c: string) => (CATEGORY_ORDER.includes(c) ? CATEGORY_ORDER.indexOf(c) : CATEGORY_ORDER.length);
  return [...map.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0])).map(([id, list]) => ({ id, label: categoryLabel(id), entries: list }));
}

/** The ids to tick for these roles: the token savers plus each role's picks. */
export function defaultSelection(roles: readonly string[]): string[] {
  const out = new Set(TOKEN_SAVERS);
  for (const r of ROLES) if (roles.includes(r.id)) r.picks.forEach((p) => out.add(p));
  return [...out];
}

/** The selection with what each entry needs added (setup for code-review, archify for archify-pr …). */
export function withRequires(ids: readonly string[], catalog: readonly CatalogEntry[]): string[] {
  const by = new Map(catalog.map((e) => [e.id, e]));
  const out: string[] = [];
  const add = (id: string) => {
    if (out.includes(id) || !by.has(id)) return;
    for (const r of by.get(id)?.requires ?? []) add(r);
    out.push(id);
  };
  ids.forEach(add);
  return out;
}

export interface SelectionCost {
  skills: number;
  servers: number;
  /** Tokens in every session: each skill's listing, and the tool definitions of servers whose cost is known. */
  always: number;
  /** Plus every selected skill's SKILL.md, if an agent used them all. */
  whenUsed: number;
  /** Servers whose cost is not known until they are added. */
  unknownServers: number;
}

export function selectionCost(entries: readonly CatalogEntry[]): SelectionCost {
  const c: SelectionCost = { skills: 0, servers: 0, always: 0, whenUsed: 0, unknownServers: 0 };
  for (const e of entries) {
    if (e.kind === 'mcp') {
      c.servers++;
      if (e.mcp?.tokens) c.always += e.mcp.tokens;
      else c.unknownServers++;
    } else {
      c.skills++;
      c.always += SKILL_LISTING_TOKENS;
      c.whenUsed += e.tokens ?? 0;
    }
  }
  c.whenUsed += c.always;
  return c;
}

/** 940, 1.2k, 13k. */
export function kTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  return n >= 10_000 ? `${Math.round(n / 1000)}k` : `${(Math.round(n / 100) / 10).toFixed(1).replace(/\.0$/, '')}k`;
}

/** The cost line under an entry. */
export function costLine(e: CatalogEntry): string {
  if (e.kind === 'mcp') {
    const m = e.mcp;
    if (m?.costNote) return `${m.costNote} every session`;
    if (m?.tokens) return `${m.tools ? `${m.tools} tools · ` : ''}~${kTokens(m.tokens)} every session`;
    return 'cost measured when added';
  }
  return `~${SKILL_LISTING_TOKENS} every session · ${kTokens(e.tokens ?? 0)} when used`;
}

export interface Pill {
  label: string;
  tone?: 'official' | 'warn';
  title?: string;
}

export function pills(e: CatalogEntry): Pill[] {
  const p: Pill[] = [];
  const f = new Set(e.flags ?? []);
  p.push(e.publisherType === 'official' ? { label: 'Official', tone: 'official', title: `Published by ${e.publisher}` } : e.publisherType === 'maintainer' ? { label: 'Maintainer', title: 'A well-known individual maintainer' } : { label: 'Community', title: 'A community project' });
  if (e.kind === 'mcp') p.push({ label: 'MCP server' });
  if (f.has('scripts')) p.push({ label: 'Has scripts', tone: 'warn', title: 'Comes with scripts the agent may run. OpenHub runs nothing on install.' });
  if (f.has('subAgents')) p.push({ label: 'Needs sub-agents', title: 'Works in engines with sub-agents: opencode, Claude Code, Codex' });
  if (f.has('outward')) p.push({ label: 'Posts or pushes', tone: 'warn', title: 'Can post to GitHub or your tracker: comments, issues or pushes' });
  if (e.install === 'databricks-cli') p.push({ label: 'Via Databricks CLI', title: 'Installed by `databricks aitools install`, not copied by OpenHub' });
  if (f.has('bestOnClaude')) p.push({ label: 'Best on Claude Code' });
  if (f.has('heavy')) p.push({ label: 'Heavy', title: 'Large: costs many tokens when used' });
  if (f.has('manual')) p.push({ label: 'Runs when asked', title: 'Runs only when you ask for it by name' });
  return p;
}

/** The licence without its explanation: "Apache-2.0 (reference files …)" → "Apache-2.0". */
export function shortLicence(l: string): string {
  return l.replace(/\s*\(.*\)\s*$/, '').trim();
}

/** The folder a scope installs into, as the user would type it. */
export function scopeFolder(scope: SetupScope): string {
  return scope === 'user' ? '~/.agents/skills' : '.agents/skills';
}

/** A link to the pinned SKILL.md (or the folder) on GitHub. */
export function sourceUrl(e: CatalogEntry, file = 'SKILL.md'): string | undefined {
  const s = e.source;
  if (!s.repo) return undefined;
  if (!s.path) return `https://github.com/${s.repo}`;
  return `https://github.com/${s.repo}/blob/${s.commit ?? 'HEAD'}/${s.path}/${file}`;
}

/* ---------------------------------------------------------------- the view */

export interface EngineReach {
  engine: EngineId;
  /** The CLI or API is there (opencode, Claude Code and Codex: found on PATH; Copilot: models in VS Code; Direct: a provider set). */
  found: boolean;
  /** For opencode: 1 or 2 (they write different configuration). */
  version?: string;
}

/** One thing OpenHub installed, from its manifest. */
export interface InstalledItem {
  id: string;
  kind: 'skill' | 'mcp';
  name: string;
  publisher: string;
  scope: SetupScope;
  /** The checksum that was installed; differs from the catalog's when an update was reviewed and shipped. */
  checksum?: string;
  /** Where the skill's real copy is. */
  folder?: string;
  /** Engines that see it now. */
  engines: EngineId[];
  /** A newer, reviewed pin ships in this OpenHub. */
  update?: boolean;
  /** Its folder was changed or removed by something else. */
  problem?: string;
}

/** A skill on this computer that OpenHub did not install. Never changed by OpenHub. */
export interface FoundSkill {
  name: string;
  /** `~/.agents/skills`, `~/.claude/skills`, `.agents/skills` … */
  where: string;
  folder: string;
  engines: EngineId[];
  /** In the agents' folder but not visible to Claude Code: OpenHub may link it there. */
  canLinkClaude?: boolean;
}

export type RowState = 'waiting' | 'running' | 'done' | 'failed' | 'skipped';

export interface ProgressRow {
  id: string;
  name: string;
  state: RowState;
  /** What it is doing now or what happened: "checking files…", "checked · installed". */
  note: string;
}

/** What the secret scan and the command guard found in a skill's files, before install. */
export interface Finding {
  id: string;
  file: string;
  line: number;
  what: string;
}

export interface EngineResult {
  engine: EngineId;
  /** "7 skills, Context7" or what went wrong. */
  text: string;
  ok: boolean;
}

export interface NeedsYou {
  id: string;
  title: string;
  text: string;
  /** Run a command in a terminal ("Run in terminal"), or open a link. */
  command?: string;
  link?: string;
}

export interface SetupRun {
  scope: SetupScope;
  rows: ProgressRow[];
  done: boolean;
  /** Findings that stopped an install until the user says go on (per entry id). */
  findings?: Finding[];
  result?: {
    skills: number;
    servers: number;
    failed: number;
    folder: string;
    engines: EngineResult[];
    needs: NeedsYou[];
  };
}

export interface AgentSetupView {
  /** The welcome screen's line. */
  offer: boolean;
  /** The catalog, sent once the sheet opens. */
  catalog?: CatalogEntry[];
  /** The scope the sheet starts with (the default is all projects). */
  scope: SetupScope;
  /** A folder is open, so "This project" can be chosen. */
  hasProject: boolean;
  engines: EngineReach[];
  installed: InstalledItem[];
  found: FoundSkill[];
  /** Programs a catalog entry needs, found on PATH or not: node, git, python, uv, gh, databricks … */
  tools: Record<string, boolean>;
  run?: SetupRun;
  /** Which view the sheet opens on, with a nonce so the same one can open again. */
  open?: { view: 'setup' | 'manage'; nonce: number };
}

export const NO_AGENT_SETUP: AgentSetupView = { offer: false, scope: 'user', hasProject: false, engines: [], installed: [], found: [], tools: {} };

/** Webview → host. */
export type AgentSetupAction =
  | { kind: 'open'; view: 'setup' | 'manage' }
  | { kind: 'offer'; answer: 'later' | 'never' }
  | { kind: 'install'; ids: string[]; scope: SetupScope; inputs?: Record<string, Record<string, string>>; acceptFindings?: string[] }
  | { kind: 'remove'; id: string; scope: SetupScope }
  | { kind: 'update'; id: string; scope: SetupScope }
  | { kind: 'linkClaude'; folder: string }
  | { kind: 'openFolder'; folder?: string; scope?: SetupScope }
  | { kind: 'readSkill'; id: string }
  | { kind: 'request'; name: string; link: string; purpose: string; engines: string }
  | { kind: 'runCommand'; id: string }
  | { kind: 'refresh' }
  | { kind: 'dismissRun' };

/* ---------------------------------------------------- catalog requests */

export const CATALOG_REQUEST_TEMPLATE = 'catalog-request.yml';

export interface CatalogRequest {
  name: string;
  link: string;
  purpose: string;
  engines: string;
}

/**
 * "Missing something?": a pre-filled issue on OpenHub's repository, opened in the user's browser.
 * The field ids are those of `.github/ISSUE_TEMPLATE/catalog-request.yml`. Nothing is sent until
 * the user submits it on GitHub.
 */
export function catalogRequestUrl(slug: string, req: CatalogRequest): string {
  const name = req.name.replace(/\s+/g, ' ').trim().slice(0, 80);
  return prefilledIssueUrl(slug, CATALOG_REQUEST_TEMPLATE, name ? `Catalog request: ${name}` : 'Catalog request: ', { name, link: req.link.trim(), purpose: req.purpose.trim(), engines: req.engines.trim() }, 'purpose', MAX_ISSUE_URL);
}
