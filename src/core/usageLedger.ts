import { addUsage, emptyUsage } from '../shared/types';
import { costOf } from '../shared/pricing';
import type { Pricing } from '../shared/pricing';
import { BILLING_KINDS, billingKind, monthKey } from '../shared/spend';
import type { BillingKind, MonthRow } from '../shared/spend';
import type { EngineId, ModelRef, SessionUsage, TokenUsage, UsageRow, UsageSummary } from '../shared/types';

/** Subset of `vscode.Memento` the ledger needs. */
export interface KeyValueStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void> | void;
}

type Tuple = [input: number, output: number, reasoning: number, cacheRead: number, cacheWrite: number, cost: number];

interface SessionEntry {
  /** title */
  t: string;
  /** last update */
  at: number;
  /** messageId -> [modelKey, ...usage, month, billing index]; the last two are missing in records made before months were kept. */
  m: Record<string, [string, ...Tuple] | [string, ...Tuple, string, number]>;
}

interface LedgerState {
  version: 1;
  since: number;
  /** `${engine}|${provider}|${model}` -> usage + message count */
  models: Record<string, { u: Tuple; n: number }>;
  /** yyyy-mm-dd -> usage */
  days: Record<string, Tuple>;
  /** `${engine}|${sessionId}` */
  sessions: Record<string, SessionEntry>;
  /** Keys of sessions dropped from `sessions`, so re-syncing their history does not double count. */
  pruned: string[];
  /** yyyy-mm -> `${billing}|${modelKey}` -> usage + message count. Missing in ledgers saved before it existed (see `migrateMonths`). */
  months?: Record<string, Record<string, MonthCell>>;
}

/** Usage and message count of one model in one month, billed one way. */
type MonthCell = [...Tuple, number];

const STORAGE_KEY = 'opencodeHub.usage.v1';
const MAX_SESSIONS = 400;
const MAX_PRUNED = 5000;
const MAX_DAYS = 120;
/** Months kept: this one and the twelve before it. */
const MAX_MONTHS = 13;

const toTuple = (u: TokenUsage): Tuple => [u.input, u.output, u.reasoning, u.cacheRead, u.cacheWrite, u.cost];
const fromTuple = (t: readonly number[]): TokenUsage => ({ input: t[0] ?? 0, output: t[1] ?? 0, reasoning: t[2] ?? 0, cacheRead: t[3] ?? 0, cacheWrite: t[4] ?? 0, cost: t[5] ?? 0 });
const isZero = (u: TokenUsage): boolean => !u.input && !u.output && !u.reasoning && !u.cacheRead && !u.cacheWrite && !u.cost;

export const modelKey = (engine: EngineId, model: ModelRef): string => `${engine}|${model.providerId}|${model.modelId}`;
export const sessionKey = (engine: EngineId, sessionId: string): string => `${engine}|${sessionId}`;

export function dayKey(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseModelKey(key: string): { engine: EngineId; providerId: string; modelId: string } {
  const [engine, providerId, ...rest] = key.split('|');
  return { engine: engine as EngineId, providerId, modelId: rest.join('|') };
}

export interface UsageRecord {
  engine: EngineId;
  sessionId: string;
  messageId: string;
  model: ModelRef;
  usage: TokenUsage;
  /** Message time; defaults to now. */
  at?: number;
  sessionTitle?: string;
  /** How it is paid for; asked of `billingOf` when left out. */
  billing?: BillingKind;
}

/**
 * Months for a ledger saved before months were kept. Replies carried no date then, so each
 * session's replies count toward the month the session was last used in, billed as its engine
 * and provider are now. Sessions already dropped from the ledger cannot be placed and are left out.
 */
export function migrateMonths(state: Pick<LedgerState, 'sessions'>, billingOf: (engine: EngineId, providerId: string) => BillingKind): Record<string, Record<string, MonthCell>> {
  const months: Record<string, Record<string, MonthCell>> = {};
  for (const entry of Object.values(state.sessions)) {
    const month = monthKey(entry.at);
    for (const [id, rec] of Object.entries(entry.m)) {
      const mKey = rec[0];
      const { engine, providerId } = parseModelKey(mKey);
      const billing = billingOf(engine, providerId);
      const key = `${billing}|${mKey}`;
      const cells = (months[month] ??= {});
      const old = cells[key] ?? [0, 0, 0, 0, 0, 0, 0];
      cells[key] = [...toTuple(addUsage(fromTuple(old), fromTuple(rec.slice(1, 7) as number[]))), (old[6] ?? 0) + 1];
      entry.m[id] = [mKey, ...(rec.slice(1, 7) as Tuple), month, BILLING_KINDS.indexOf(billing)];
    }
  }
  return months;
}

/**
 * Persistent token accounting.
 *
 * Usage is recorded per assistant message and is idempotent: recording the same message
 * again (history reload, repeated stream events with growing counters) only applies the
 * difference. Totals are kept per engine/provider/model, per day and per session.
 */
export class UsageLedger {
  private state: LedgerState;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<() => void>();

  constructor(private readonly store: KeyValueStore, private readonly now: () => number = Date.now) {
    const saved = store.get<LedgerState>(STORAGE_KEY);
    this.state = saved && saved.version === 1 ? saved : this.fresh();
    this.state.pruned ??= [];
    if (!this.state.months) {
      this.state.months = migrateMonths(this.state, this.billingOf);
      if (saved) this.schedule();
    }
  }

  /**
   * How a reply of an engine and provider is paid for. The controller replaces it with one that
   * knows the sign-ins; by default everything except Copilot / VS Code models counts as billed.
   */
  billingOf: (engine: EngineId, providerId: string) => BillingKind = (engine, providerId) => billingKind(engine, providerId);

  private fresh(): LedgerState {
    return { version: 1, since: this.now(), models: {}, days: {}, sessions: {}, pruned: [], months: {} };
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** @returns true when the totals changed. */
  record(rec: UsageRecord): boolean {
    const sKey = sessionKey(rec.engine, rec.sessionId);
    if (this.state.pruned.includes(sKey)) return false;
    const mKey = modelKey(rec.engine, rec.model);
    const at = rec.at ?? this.now();
    let session = this.state.sessions[sKey];
    const prev = session?.m[rec.messageId];
    const prevUsage = prev ? fromTuple(prev.slice(1) as number[]) : emptyUsage();
    const delta = addUsage(rec.usage, prevUsage, -1);
    const modelChanged = prev !== undefined && prev[0] !== mKey;
    if (isZero(delta) && !modelChanged) {
      if (session && rec.sessionTitle && session.t !== rec.sessionTitle) {
        session.t = rec.sessionTitle;
        this.schedule();
      }
      return false;
    }
    if (!session) {
      session = this.state.sessions[sKey] = { t: rec.sessionTitle ?? '', at, m: {} };
    }
    if (rec.sessionTitle) session.t = rec.sessionTitle;
    session.at = Math.max(session.at, at);

    if (modelChanged && prev) {
      // The message was re-attributed to another model: move the old amount.
      this.bump(prev[0], prevUsage, -1, -1);
      this.bump(mKey, rec.usage, 1, 1);
    } else {
      this.bump(mKey, delta, 1, prev ? 0 : 1);
    }
    const day = dayKey(at);
    this.state.days[day] = toTuple(addUsage(fromTuple(this.state.days[day] ?? []), delta));
    // The month and billing of the reply: what it had before comes off where it was counted.
    const month = prev && prev.length > 7 ? String(prev[7]) : monthKey(at);
    const billing = rec.billing ?? this.billingOf(rec.engine, rec.model.providerId);
    if (prev && prev.length > 7) this.bumpMonth(String(prev[7]), BILLING_KINDS[Number(prev[8])] ?? 'billed', prev[0], prevUsage, -1, -1);
    this.bumpMonth(month, billing, mKey, prev && prev.length > 7 ? rec.usage : delta, 1, prev && prev.length > 7 ? 1 : prev ? 0 : 1);
    session.m[rec.messageId] = [mKey, ...toTuple(rec.usage), month, BILLING_KINDS.indexOf(billing)];
    this.prune();
    this.schedule();
    return true;
  }

  private bump(mKey: string, usage: TokenUsage, sign: number, messages: number): void {
    const entry = (this.state.models[mKey] ??= { u: toTuple(emptyUsage()), n: 0 });
    entry.u = toTuple(addUsage(fromTuple(entry.u), usage, sign));
    entry.n = Math.max(0, entry.n + messages);
  }

  private bumpMonth(month: string, billing: BillingKind, mKey: string, usage: TokenUsage, sign: number, messages: number): void {
    const months = (this.state.months ??= {});
    const cells = (months[month] ??= {});
    const key = `${billing}|${mKey}`;
    const old = cells[key] ?? [0, 0, 0, 0, 0, 0, 0];
    const next = toTuple(addUsage(fromTuple(old), usage, sign));
    const n = Math.max(0, (old[6] ?? 0) + messages);
    if (isZero(fromTuple(next)) && n === 0) delete cells[key];
    else cells[key] = [...next, n];
  }

  /** Usage of one month (`yyyy-mm`; this month by default), by model and billing. */
  month(month = monthKey(this.now())): MonthRow[] {
    return Object.entries(this.state.months?.[month] ?? {}).map(([key, cell]) => {
      const sep = key.indexOf('|');
      const billing = key.slice(0, sep) as BillingKind;
      const { engine, providerId, modelId } = parseModelKey(key.slice(sep + 1));
      return { engine, providerId, modelId, billing, usage: fromTuple(cell), messages: cell[6] ?? 0 };
    });
  }

  /** Every month kept, newest first. */
  months(): { month: string; rows: MonthRow[] }[] {
    return Object.keys(this.state.months ?? {})
      .sort()
      .reverse()
      .map((month) => ({ month, rows: this.month(month) }));
  }

  /** Cost recorded for a session so far (USD), and whether any reply of it reported tokens. */
  sessionCost(engine: EngineId, sessionId: string): { cost: number; tokens: number } {
    const s = this.sessionUsage(engine, sessionId);
    return { cost: s?.usage.cost ?? 0, tokens: s ? s.usage.input + s.usage.output + s.usage.reasoning + s.usage.cacheWrite : 0 };
  }

  setSessionTitle(engine: EngineId, sessionId: string, title: string): void {
    const s = this.state.sessions[sessionKey(engine, sessionId)];
    if (s && s.t !== title) {
      s.t = title;
      this.schedule();
    }
  }

  private prune(): void {
    const keys = Object.keys(this.state.sessions);
    if (keys.length > MAX_SESSIONS) {
      keys.sort((a, b) => this.state.sessions[a].at - this.state.sessions[b].at);
      for (const k of keys.slice(0, keys.length - MAX_SESSIONS)) {
        delete this.state.sessions[k];
        this.state.pruned.push(k);
      }
      if (this.state.pruned.length > MAX_PRUNED) this.state.pruned = this.state.pruned.slice(-MAX_PRUNED);
    }
    const days = Object.keys(this.state.days);
    if (days.length > MAX_DAYS) {
      days.sort();
      for (const d of days.slice(0, days.length - MAX_DAYS)) delete this.state.days[d];
    }
    const months = Object.keys(this.state.months ?? {});
    if (months.length > MAX_MONTHS) {
      months.sort();
      for (const m of months.slice(0, months.length - MAX_MONTHS)) delete this.state.months![m];
    }
  }

  sessionUsage(engine: EngineId, sessionId: string): SessionUsage | undefined {
    const entry = this.state.sessions[sessionKey(engine, sessionId)];
    return entry ? this.toSessionUsage(sessionKey(engine, sessionId), entry) : undefined;
  }

  private toSessionUsage(key: string, entry: SessionEntry): SessionUsage {
    const sep = key.indexOf('|');
    const engine = key.slice(0, sep) as EngineId;
    const sessionId = key.slice(sep + 1);
    const rows = new Map<string, UsageRow>();
    let total = emptyUsage();
    let messages = 0;
    for (const [mKey, ...t] of Object.values(entry.m)) {
      const usage = fromTuple(t as number[]);
      total = addUsage(total, usage);
      messages++;
      const row = rows.get(mKey) ?? { ...parseModelKey(mKey), usage: emptyUsage(), messages: 0 };
      row.usage = addUsage(row.usage, usage);
      row.messages++;
      rows.set(mKey, row);
    }
    return { engine, sessionId, title: entry.t, updatedAt: entry.at, usage: total, messages, byModel: [...rows.values()] };
  }

  summary(maxSessions = 50): UsageSummary {
    let total = emptyUsage();
    let messages = 0;
    const byModel: UsageRow[] = Object.entries(this.state.models).map(([key, v]) => {
      const usage = fromTuple(v.u);
      total = addUsage(total, usage);
      messages += v.n;
      return { ...parseModelKey(key), usage, messages: v.n };
    });
    const weight = (r: UsageRow) => r.usage.input + r.usage.output + r.usage.reasoning + r.usage.cacheRead + r.usage.cacheWrite;
    byModel.sort((a, b) => weight(b) - weight(a));
    const byDay = Object.entries(this.state.days)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([day, t]) => ({ day, usage: fromTuple(t) }));
    const sessions = Object.entries(this.state.sessions)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, maxSessions)
      .map(([k, e]) => this.toSessionUsage(k, e));
    return { since: this.state.since, total, messages, byModel, byDay, sessions };
  }

  async reset(): Promise<void> {
    this.state = this.fresh();
    await this.flush();
    this.notify();
  }

  private schedule(): void {
    this.notify();
    if (this.timer) return;
    this.timer = setTimeout(() => void this.flush(), 400);
  }

  private notify(): void {
    for (const l of [...this.listeners]) l();
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.store.update(STORAGE_KEY, this.state);
  }
}

/** Estimate cost from per-million-token prices (see `costOf`). */
export function estimateCost(usage: Omit<TokenUsage, 'cost'>, pricing?: Pricing): number {
  return costOf(usage, pricing);
}

/**
 * Per-workspace values kept in VS Code's global (profile) storage, keyed by folder. Unlike
 * `workspaceState`, this survives restarts of a window with no folder open. Older values in
 * `fallback` (workspaceState) are still read.
 */
export function folderScopedState(global: KeyValueStore, fallback: KeyValueStore | undefined, folder: () => string | undefined): KeyValueStore {
  const key = (k: string) => `folder:${folder() ?? '(no folder)'}:${k}`;
  return {
    get: <T>(k: string): T | undefined => {
      const v = global.get<T | null>(key(k));
      // `null` marks a value that was cleared on purpose.
      if (v === null) return undefined;
      return v ?? fallback?.get<T>(k);
    },
    update: (k: string, value: unknown) => global.update(key(k), value === undefined ? null : value),
  };
}
