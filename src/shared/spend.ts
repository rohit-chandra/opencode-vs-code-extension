/**
 * Monthly spend and the budget: how a reply is billed, the month's totals by provider, the pace
 * projection, budget warnings and the CSV export. Pure; no `vscode`, no Node.
 */
import { ENGINE_LABELS } from './types';
import type { EngineId, TokenUsage } from './types';

/**
 * How a reply is paid for.
 * - `billed`: per use, to an API key (Direct BYOK, Claude Code or Codex with an API key, opencode providers with keys or Zen credits).
 * - `subscription`: covered by a plan already paid for (Claude account, ChatGPT account, GitHub Copilot through opencode, other sign-ins).
 * - `requests`: Copilot / VS Code models, counted in requests against the user's Copilot plan.
 */
export type BillingKind = 'billed' | 'subscription' | 'requests';

export const BILLING_KINDS: readonly BillingKind[] = ['billed', 'subscription', 'requests'];

/** One month's usage of one model, as the ledger keeps it. */
export interface MonthRow {
  engine: EngineId;
  providerId: string;
  modelId: string;
  billing: BillingKind;
  usage: TokenUsage;
  /** Replies (model requests as the chat counts them). */
  messages: number;
}

export interface BudgetSettings {
  /** USD a month; 0 means no budget and no warnings. */
  monthly: number;
  /** Percentages at which a warning card appears, once each per month. */
  warnAt: number[];
  /** Count the list-price value of subscriptions toward the budget too (off: it is money already paid). */
  countSubscriptions: boolean;
  /** At 100%, ask before each message is sent. */
  askAtLimit: boolean;
  /** Optional limits per provider id, in USD a month. */
  perProvider: Record<string, number>;
}

export const DEFAULT_BUDGET: BudgetSettings = { monthly: 0, warnAt: [70, 85], countSubscriptions: false, askAtLimit: true, perProvider: {} };

/** The settings as they come from the configuration, cleaned (negative or odd values ignored). */
export function budgetSettings(raw: Partial<Record<keyof BudgetSettings, unknown>>): BudgetSettings {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const warnAt = Array.isArray(raw.warnAt) ? [...new Set(raw.warnAt.filter((n): n is number => typeof n === 'number' && n > 0 && n < 100).map((n) => Math.round(n)))].sort((a, b) => a - b) : DEFAULT_BUDGET.warnAt;
  const perProvider: Record<string, number> = {};
  if (raw.perProvider && typeof raw.perProvider === 'object') for (const [k, v] of Object.entries(raw.perProvider as Record<string, unknown>)) if (num(v)) perProvider[k] = num(v);
  return {
    monthly: num(raw.monthly),
    warnAt,
    countSubscriptions: raw.countSubscriptions === true,
    askAtLimit: raw.askAtLimit !== false,
    perProvider,
  };
}

/** `2026-12` for a time, in local time. */
export function monthKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "December", and "1 Jan" for when it resets. */
export function monthLabels(now: number): { name: string; resets: string; lastDay: string } {
  const d = new Date(now);
  const next = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return { name: MONTHS[d.getMonth()], resets: `${next.getDate()} ${SHORT[next.getMonth()]}`, lastDay: `${last.getDate()} ${SHORT[last.getMonth()]}` };
}

/** "24 Dec" */
export function dayLabel(ts: number): string {
  const d = new Date(ts);
  return `${d.getDate()} ${SHORT[d.getMonth()]}`;
}

/**
 * How an engine's reply is paid for, from what is known about its sign-in.
 * `signIn` is the provider's sign-in in words (`ProviderInfo.signIn`); `apiKeyBilling` is the
 * CLI engines' `AuthStatus.billing` (or mode) being `apiKey`.
 */
export function billingKind(engine: EngineId, providerId: string, info: { signIn?: string; apiKeyBilling?: boolean } = {}): BillingKind {
  if (engine === 'vscode-lm') return 'requests';
  if (engine === 'direct') return 'billed';
  if (engine === 'claude-code' || engine === 'codex') return info.apiKeyBilling ? 'billed' : 'subscription';
  // opencode: what the provider is signed in with.
  if (providerId === 'github-copilot' || providerId.startsWith('github-copilot')) return 'subscription';
  const s = (info.signIn ?? '').toLowerCase();
  if (s.startsWith('subscription') || s.includes('existing login') || s.includes('organization login')) return 'subscription';
  // API keys, keys in the config or the environment, OpenCode Zen credits, free models, and anything unknown.
  return 'billed';
}

const PROVIDER_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'xAI',
  google: 'Google',
  'google-vertex': 'Google Vertex',
  mistral: 'Mistral',
  groq: 'Groq',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  opencode: 'OpenCode Zen',
  'github-copilot': 'GitHub Copilot',
  copilot: 'GitHub Copilot',
  azure: 'Azure',
  'amazon-bedrock': 'Amazon Bedrock',
  together: 'Together',
  fireworks: 'Fireworks',
  cerebras: 'Cerebras',
  moonshotai: 'Moonshot',
  zai: 'Z.ai',
  ollama: 'Ollama',
};

/** A provider's name for the panel: a known name, the one the engine gave, or the id. */
export function providerName(providerId: string, names?: Record<string, string>): string {
  return names?.[providerId] ?? PROVIDER_NAMES[providerId] ?? providerId.charAt(0).toUpperCase() + providerId.slice(1);
}

/** A line of the Month view: one provider through one engine. */
export interface SpendLine {
  key: string;
  /** "Anthropic", "Claude account", "GitHub Copilot". */
  name: string;
  /** "Direct BYOK", "Codex · API key", "opencode". */
  via: string;
  billing: BillingKind;
  engine: EngineId;
  /** USD: billed, or the value at list prices for a subscription. */
  cost: number;
  /** Replies counted (Copilot: requests). */
  requests: number;
  /** The provider id, for per-provider limits. */
  providerId: string;
  /** The provider's own monthly limit, when one is set. */
  limit?: number;
}

export interface MonthSpend {
  month: string;
  name: string;
  resets: string;
  /** What counts toward the budget: billed, plus subscription value when that setting is on. */
  counted: number;
  billed: number;
  subscriptionValue: number;
  budget: number;
  /** 0–100+, when there is a budget. */
  percent: number | undefined;
  warnAt: number[];
  /** Projected total at the end of the month at this month's pace; undefined too early to say. */
  projected: number | undefined;
  lastDay: string;
  /** When the budget is passed at this pace ("24 Dec"); undefined when it is not, or already was. */
  passesOn: string | undefined;
  billedLines: SpendLine[];
  subscriptionLines: SpendLine[];
  /** Copilot requests the user's plan allows a month, when it can be read (it cannot today). */
  copilotAllowance?: number;
  countSubscriptions: boolean;
}

function lineOf(row: MonthRow, names?: Record<string, string>): Omit<SpendLine, 'cost' | 'requests' | 'limit'> {
  return { ...lineName(row, names), engine: row.engine };
}

function lineName(row: MonthRow, names?: Record<string, string>): Omit<SpendLine, 'cost' | 'requests' | 'limit' | 'engine'> {
  const engine = row.engine === 'codex' ? 'Codex' : ENGINE_LABELS[row.engine];
  if (row.billing === 'requests') return { key: `requests|${row.engine}`, name: 'GitHub Copilot', via: 'VS Code models', billing: row.billing, providerId: row.providerId };
  if (row.billing === 'subscription') {
    if (row.engine === 'claude-code') return { key: 'sub|claude-code', name: 'Claude account', via: engine, billing: row.billing, providerId: row.providerId };
    if (row.engine === 'codex') return { key: 'sub|codex', name: 'ChatGPT account', via: engine, billing: row.billing, providerId: row.providerId };
    return { key: `sub|${row.engine}|${row.providerId}`, name: providerName(row.providerId, names), via: engine, billing: row.billing, providerId: row.providerId };
  }
  if (row.engine === 'claude-code') return { key: 'billed|claude-code', name: 'Anthropic', via: `${engine} · API key`, billing: row.billing, providerId: 'anthropic' };
  if (row.engine === 'codex') return { key: 'billed|codex', name: 'OpenAI', via: `${engine} · API key`, billing: row.billing, providerId: 'openai' };
  return { key: `billed|${row.engine}|${row.providerId}`, name: providerName(row.providerId, names), via: engine, billing: row.billing, providerId: row.providerId };
}

/** Days in the month of `now`, and how far into it `now` is (in days, at least one). */
function monthProgress(now: number): { days: number; elapsed: number; start: number } {
  const d = new Date(now);
  const start = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const days = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  return { days, elapsed: Math.max(1, (now - start) / 86_400_000), start };
}

/** The Month view: the month's rows added up by provider, against the budget. */
export function monthSpend(rows: MonthRow[], budget: BudgetSettings, now: number, names?: Record<string, string>): MonthSpend {
  const lines = new Map<string, SpendLine>();
  for (const r of rows) {
    const base = lineOf(r, names);
    const line = lines.get(base.key) ?? { ...base, cost: 0, requests: 0 };
    line.cost += r.usage.cost;
    line.requests += r.messages;
    lines.set(base.key, line);
  }
  const all = [...lines.values()].map((l) => (budget.perProvider[l.providerId] ? { ...l, limit: budget.perProvider[l.providerId] } : l));
  const billedLines = all.filter((l) => l.billing === 'billed' && (l.cost > 0 || l.requests > 0)).sort((a, b) => b.cost - a.cost);
  const subscriptionLines = all.filter((l) => l.billing !== 'billed').sort((a, b) => (a.billing === b.billing ? b.cost - a.cost : a.billing === 'subscription' ? -1 : 1));
  const billed = billedLines.reduce((n, l) => n + l.cost, 0);
  const subscriptionValue = subscriptionLines.reduce((n, l) => n + l.cost, 0);
  const counted = billed + (budget.countSubscriptions ? subscriptionValue : 0);
  const { days, elapsed, start } = monthProgress(now);
  const labels = monthLabels(now);
  // Too early in the month (under a day of data) the pace says little; it is still shown from day one.
  const rate = counted / elapsed;
  const projected = counted > 0 ? rate * days : undefined;
  let passesOn: string | undefined;
  if (budget.monthly > 0 && counted < budget.monthly && rate > 0) {
    const at = start + (budget.monthly / rate) * 86_400_000;
    const end = new Date(new Date(now).getFullYear(), new Date(now).getMonth() + 1, 1).getTime();
    if (at < end) passesOn = dayLabel(at);
  }
  return {
    month: monthKey(now),
    name: labels.name,
    resets: labels.resets,
    lastDay: labels.lastDay,
    counted,
    billed,
    subscriptionValue,
    budget: budget.monthly,
    percent: budget.monthly > 0 ? (counted / budget.monthly) * 100 : undefined,
    warnAt: budget.warnAt,
    projected,
    passesOn,
    billedLines,
    subscriptionLines,
    countSubscriptions: budget.countSubscriptions,
  };
}

/** "$43.10" (cents always), "$1,204" over a thousand. */
export function usd(n: number): string {
  if (n >= 1000) return `$${Math.round(n).toLocaleString('en-US')}`;
  return `$${n.toFixed(2)}`;
}

/** "$50" for a round budget, "$12.50" otherwise. */
export function usdShort(n: number): string {
  return Number.isInteger(n) ? `$${n.toLocaleString('en-US')}` : usd(n);
}

/** A threshold crossed for the first time this month: what the warning card says. */
export interface BudgetWarning {
  month: string;
  /** The threshold crossed (70, 85, 100), or for a provider `provider:<id>:<n>`. */
  level: string;
  text: string;
  /** Over the whole budget (or a provider's limit). */
  over: boolean;
}

/**
 * The thresholds `spend` has crossed that have not been warned about this month (`warned`
 * holds the levels already told). Only the highest new one of the budget is returned, plus
 * any provider limit passed.
 */
export function newWarnings(spend: MonthSpend, warned: string[]): BudgetWarning[] {
  const out: BudgetWarning[] = [];
  const told = new Set(warned);
  if (spend.budget > 0 && spend.percent !== undefined) {
    const levels = [...spend.warnAt, 100].filter((n) => spend.percent! >= n);
    const top = levels.at(-1);
    if (top !== undefined && !told.has(String(top))) {
      const pct = Math.floor(spend.percent + 1e-9);
      const over = top >= 100;
      const pace = spend.passesOn && !over ? ` At this pace you pass it around ${spend.passesOn}.` : '';
      const text = over ? `You've used ${pct}% of this month's ${usdShort(spend.budget)} budget (${usd(spend.counted)}).` : `${pct}% of this month's ${usdShort(spend.budget)} budget used (${usd(spend.counted)}).${pace}`;
      out.push({ month: spend.month, level: String(top), text, over });
    }
  }
  for (const l of spend.billedLines) {
    if (!l.limit || l.cost < l.limit) continue;
    const level = `provider:${l.providerId}`;
    if (told.has(level)) continue;
    out.push({ month: spend.month, level, text: `${l.name} passed its own ${usdShort(l.limit)} limit this month (${usd(l.cost)}).`, over: true });
  }
  return out;
}

/** Every level a warning covers, so lower ones are not told after a higher one. */
export function warnedLevels(spend: MonthSpend, warning: BudgetWarning): string[] {
  if (warning.level.startsWith('provider:')) return [warning.level];
  const top = Number(warning.level);
  return [...spend.warnAt, 100].filter((n) => n <= top).map(String);
}

/** Over the budget (or a provider limit) right now: a send asks first when `askAtLimit` is on. */
export function overBudget(spend: MonthSpend): string | undefined {
  if (spend.budget > 0 && spend.counted >= spend.budget) return `You're over this month's ${usdShort(spend.budget)} budget (${usd(spend.counted)} so far). Send anyway?`;
  const line = spend.billedLines.find((l) => l.limit && l.cost >= l.limit);
  return line ? `${line.name} is over its ${usdShort(line.limit!)} limit this month (${usd(line.cost)}). Send anyway?` : undefined;
}

const csvCell = (v: string | number): string => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Every month's rows as CSV, newest month first. */
export function spendCsv(months: { month: string; rows: MonthRow[] }[]): string {
  const head = ['month', 'engine', 'provider', 'model', 'billing', 'replies', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost_usd'];
  const lines = [head.join(',')];
  for (const m of [...months].sort((a, b) => (a.month < b.month ? 1 : -1))) {
    for (const r of [...m.rows].sort((a, b) => b.usage.cost - a.usage.cost)) {
      const u = r.usage;
      lines.push([m.month, ENGINE_LABELS[r.engine], r.providerId, r.modelId, r.billing, r.messages, u.input, u.output, u.reasoning, u.cacheRead, u.cacheWrite, u.cost.toFixed(6)].map(csvCell).join(','));
    }
  }
  return `${lines.join('\n')}\n`;
}
