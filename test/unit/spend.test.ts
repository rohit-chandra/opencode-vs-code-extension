import { describe, expect, it } from 'vitest';
import { UsageLedger } from '../../src/core/usageLedger';
import { billingKind, budgetSettings, monthSpend, newWarnings, overBudget, spendCsv, warnedLevels, DEFAULT_BUDGET } from '../../src/shared/spend';
import type { MonthRow } from '../../src/shared/spend';
import type { TokenUsage } from '../../src/shared/types';
import { MemoryStore } from '../helpers/context';

const usage = (input: number, output: number, cost = 0): TokenUsage => ({ input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost });
const at = (s: string) => new Date(s).getTime();

describe('usage ledger by month', () => {
  it('keeps months, billing kinds and moves a reply that changes', () => {
    let now = at('2026-11-30T10:00:00');
    const ledger = new UsageLedger(new MemoryStore(), () => now);
    ledger.record({ engine: 'direct', sessionId: 's1', messageId: 'm1', model: { providerId: 'anthropic', modelId: 'sonnet' }, usage: usage(100, 10, 0.5), at: now });
    now = at('2026-12-02T10:00:00');
    ledger.record({ engine: 'direct', sessionId: 's1', messageId: 'm2', model: { providerId: 'anthropic', modelId: 'sonnet' }, usage: usage(100, 10, 1), at: now });
    ledger.record({ engine: 'claude-code', sessionId: 's2', messageId: 'm3', model: { providerId: 'claude-code', modelId: 'opus' }, usage: usage(10, 1, 3), at: now });
    ledger.record({ engine: 'vscode-lm', sessionId: 's3', messageId: 'm4', model: { providerId: 'copilot', modelId: 'gpt' }, usage: usage(10, 1), at: now });
    // The same reply again with larger numbers: only the difference counts, in the month it was first counted in.
    ledger.record({ engine: 'direct', sessionId: 's1', messageId: 'm2', model: { providerId: 'anthropic', modelId: 'sonnet' }, usage: usage(200, 10, 1.5), at: now });

    expect(ledger.month('2026-11')).toEqual([{ engine: 'direct', providerId: 'anthropic', modelId: 'sonnet', billing: 'billed', usage: usage(100, 10, 0.5), messages: 1 }]);
    const dec = ledger.month('2026-12');
    expect(dec.find((r) => r.engine === 'direct')).toMatchObject({ billing: 'billed', messages: 1, usage: usage(200, 10, 1.5) });
    expect(dec.find((r) => r.engine === 'claude-code')).toMatchObject({ billing: 'subscription', messages: 1 });
    expect(dec.find((r) => r.engine === 'vscode-lm')).toMatchObject({ billing: 'requests', messages: 1 });
    expect(ledger.months().map((m) => m.month)).toEqual(['2026-12', '2026-11']);
  });

  it('asks the controller how a reply is billed', () => {
    const ledger = new UsageLedger(new MemoryStore());
    ledger.billingOf = (engine) => (engine === 'claude-code' ? 'billed' : 'subscription');
    ledger.record({ engine: 'claude-code', sessionId: 's', messageId: 'm', model: { providerId: 'claude-code', modelId: 'opus' }, usage: usage(1, 1, 2) });
    expect(ledger.month()[0].billing).toBe('billed');
  });

  it('migrates a ledger saved before months were kept, without losing totals', () => {
    const store = new MemoryStore();
    const oct = at('2026-10-15T12:00:00');
    store.update('opencodeHub.usage.v1', {
      version: 1,
      since: oct,
      models: { 'direct|openai|gpt': { u: [300, 30, 0, 0, 0, 2], n: 2 } },
      days: { '2026-10-15': [300, 30, 0, 0, 0, 2] },
      sessions: { 'direct|s1': { t: 'Old', at: oct, m: { a: ['direct|openai|gpt', 100, 10, 0, 0, 0, 1], b: ['direct|openai|gpt', 200, 20, 0, 0, 0, 1] } } },
      pruned: [],
    });
    const ledger = new UsageLedger(store, () => at('2026-12-01T00:00:00'));
    expect(ledger.summary().total.cost).toBe(2);
    expect(ledger.month('2026-10')).toEqual([{ engine: 'direct', providerId: 'openai', modelId: 'gpt', billing: 'billed', usage: usage(300, 30, 2), messages: 2 }]);
    // An old reply recorded again does not count twice.
    ledger.record({ engine: 'direct', sessionId: 's1', messageId: 'a', model: { providerId: 'openai', modelId: 'gpt' }, usage: usage(100, 10, 1) });
    expect(ledger.month('2026-10')[0].usage.cost).toBe(2);
    expect(ledger.month('2026-12')).toEqual([]);
  });

  it('keeps thirteen months', () => {
    let now = at('2025-01-10T00:00:00');
    const ledger = new UsageLedger(new MemoryStore(), () => now);
    for (let i = 0; i < 16; i++) {
      now = new Date(2025, i, 10).getTime();
      ledger.record({ engine: 'direct', sessionId: `s${i}`, messageId: 'm', model: { providerId: 'openai', modelId: 'gpt' }, usage: usage(1, 1, 1), at: now });
    }
    expect(ledger.months()).toHaveLength(13);
  });
});

describe('billing kinds', () => {
  it('follows the engine and the sign-in', () => {
    expect(billingKind('direct', 'anthropic')).toBe('billed');
    expect(billingKind('vscode-lm', 'copilot')).toBe('requests');
    expect(billingKind('claude-code', 'claude-code')).toBe('subscription');
    expect(billingKind('claude-code', 'claude-code', { apiKeyBilling: true })).toBe('billed');
    expect(billingKind('codex', 'openai', { apiKeyBilling: false })).toBe('subscription');
    expect(billingKind('opencode', 'github-copilot')).toBe('subscription');
    expect(billingKind('opencode', 'anthropic', { signIn: 'Subscription sign-in' })).toBe('subscription');
    expect(billingKind('opencode', 'anthropic', { signIn: 'API key' })).toBe('billed');
    expect(billingKind('opencode', 'opencode', { signIn: 'Free models, no sign-in' })).toBe('billed');
  });
});

describe('month spend and budget', () => {
  const rows: MonthRow[] = [
    { engine: 'direct', providerId: 'anthropic', modelId: 'sonnet', billing: 'billed', usage: usage(1, 1, 21.4), messages: 40 },
    { engine: 'codex', providerId: 'openai', modelId: 'gpt', billing: 'billed', usage: usage(1, 1, 9.25), messages: 10 },
    { engine: 'opencode', providerId: 'xai', modelId: 'grok', billing: 'billed', usage: usage(1, 1, 3.45), messages: 3 },
    { engine: 'claude-code', providerId: 'claude-code', modelId: 'opus', billing: 'subscription', usage: usage(1, 1, 88), messages: 90 },
    { engine: 'vscode-lm', providerId: 'copilot', modelId: 'gpt', billing: 'requests', usage: usage(1, 1, 0), messages: 212 },
  ];
  const now = at('2026-12-17T12:00:00');

  it('adds up billed and subscription lines and projects the month', () => {
    const s = monthSpend(rows, { ...DEFAULT_BUDGET, monthly: 50 }, now);
    expect(s.name).toBe('December');
    expect(s.resets).toBe('1 Jan');
    expect(s.billed).toBeCloseTo(34.1);
    expect(s.counted).toBeCloseTo(34.1);
    expect(Math.round(s.percent!)).toBe(68);
    expect(s.billedLines.map((l) => [l.name, l.via])).toEqual([
      ['Anthropic', 'Direct BYOK'],
      ['OpenAI', 'Codex · API key'],
      ['xAI', 'opencode'],
    ]);
    expect(s.subscriptionLines.map((l) => l.name)).toEqual(['Claude account', 'GitHub Copilot']);
    expect(s.subscriptionLines[1].requests).toBe(212);
    expect(Math.round(s.projected!)).toBe(Math.round((34.1 / 16.5) * 31));
    expect(s.passesOn).toBe('25 Dec');
    expect(s.lastDay).toBe('31 Dec');
  });

  it('counts subscriptions only when asked to', () => {
    expect(monthSpend(rows, { ...DEFAULT_BUDGET, monthly: 50, countSubscriptions: true }, now).counted).toBeCloseTo(122.1);
  });

  it('warns once per threshold, the highest new one, and asks at the limit', () => {
    const at86 = monthSpend([{ ...rows[0], usage: usage(1, 1, 43.1) }], { ...DEFAULT_BUDGET, monthly: 50 }, now);
    const w = newWarnings(at86, []);
    expect(w).toHaveLength(1);
    expect(w[0].level).toBe('85');
    expect(w[0].text).toBe("86% of this month's $50 budget used ($43.10). At this pace you pass it around 20 Dec.");
    expect(warnedLevels(at86, w[0])).toEqual(['70', '85']);
    expect(newWarnings(at86, ['70', '85'])).toEqual([]);
    expect(overBudget(at86)).toBeUndefined();
    const over = monthSpend([{ ...rows[0], usage: usage(1, 1, 52) }], { ...DEFAULT_BUDGET, monthly: 50 }, now);
    expect(newWarnings(over, ['70', '85'])[0]).toMatchObject({ level: '100', over: true });
    expect(overBudget(over)).toMatch(/^You're over this month's \$50 budget/);
    // No budget: totals only, no warnings.
    expect(newWarnings(monthSpend(rows, DEFAULT_BUDGET, now), [])).toEqual([]);
  });

  it('warns about a provider over its own limit', () => {
    const s = monthSpend(rows, { ...DEFAULT_BUDGET, perProvider: { anthropic: 20 } }, now);
    expect(newWarnings(s, [])[0]).toMatchObject({ level: 'provider:anthropic', over: true });
    expect(overBudget(s)).toMatch(/Anthropic is over its \$20 limit/);
  });

  it('reads the settings defensively', () => {
    expect(budgetSettings({ monthly: -5, warnAt: [85, 'x', 70, 120], perProvider: { a: 3, b: -1 } })).toEqual({ monthly: 0, warnAt: [70, 85], countSubscriptions: false, askAtLimit: true, perProvider: { a: 3 } });
  });

  it('exports CSV', () => {
    const csv = spendCsv([{ month: '2026-12', rows: rows.slice(0, 1) }]);
    expect(csv.split('\n')[0]).toBe('month,engine,provider,model,billing,replies,input_tokens,output_tokens,reasoning_tokens,cache_read_tokens,cache_write_tokens,cost_usd');
    expect(csv.split('\n')[1]).toBe('2026-12,Direct BYOK,anthropic,sonnet,billed,40,1,1,0,0,0,21.400000');
  });
});
