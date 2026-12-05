import type { TokenUsage } from './types';

/** Prices of one tier, in USD per million tokens. */
export interface PriceRow {
  input: number;
  output: number;
  /** Input read back from the prompt cache. */
  cacheRead?: number;
  /** Input stored in the prompt cache. */
  cacheWrite?: number;
}

/**
 * What a model costs. Some models have a second, dearer tier for long prompts: a model call
 * whose prompt is larger than `long.above` tokens is charged at the `long` prices.
 */
export interface Pricing extends PriceRow {
  long?: PriceRow & {
    /** Prompt size (all input tokens of one model call) above which the long tier applies. Absent when the source does not say. */
    above?: number;
  };
}

/** One GitHub AI credit in USD: the unit Copilot bills in. */
export const CREDIT_USD = 0.01;

export const usdToCredits = (usd: number): number => usd / CREDIT_USD;
export const creditsToUsd = (credits: number): number => credits * CREDIT_USD;

/** All input tokens of a model call: fresh, read from the cache and written to it. */
export const promptTokens = (u: Pick<TokenUsage, 'input' | 'cacheRead' | 'cacheWrite'>): number => u.input + u.cacheRead + u.cacheWrite;

/** The tier that applies to a model call with a prompt of `prompt` tokens. */
export function priceTier(pricing: Pricing, prompt: number): PriceRow {
  const long = pricing.long;
  return long && long.above !== undefined && prompt > long.above ? long : pricing;
}

/**
 * Cost in USD of tokens at per-million prices.
 *
 * Thinking tokens are output. A missing cache price falls back to the input price, as the
 * providers bill it when they have no separate rate.
 *
 * `usage` is treated as ONE model call when choosing the tier. For a reply of several calls
 * pass each call on its own; the sum of a whole reply would wrongly reach the long tier.
 */
export function costOf(usage: Omit<TokenUsage, 'cost'>, pricing: Pricing | undefined, opts: { tiered?: boolean } = {}): number {
  if (!pricing) return 0;
  const p = opts.tiered ? priceTier(pricing, promptTokens(usage)) : pricing;
  const m = 1_000_000;
  return (usage.input * p.input) / m + ((usage.output + usage.reasoning) * p.output) / m + (usage.cacheRead * (p.cacheRead ?? p.input)) / m + (usage.cacheWrite * (p.cacheWrite ?? p.input)) / m;
}

/** "200", "12.5", "0.125": a price or an amount in credits, without trailing zeros. */
export function creditNumber(credits: number): string {
  if (!credits) return '0';
  const abs = Math.abs(credits);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : abs >= 1 ? 2 : abs >= 0.01 ? 3 : 4;
  return String(Number(credits.toFixed(digits)));
}

/** A USD-per-million price as it is listed: "$2", "$0.10", "$0.125". */
export function usdPrice(usd: number): string {
  if (!usd) return '$0';
  const s = Number(usd.toFixed(4)).toString();
  const decimals = s.includes('.') ? s.split('.')[1]!.length : 0;
  return `$${decimals === 1 ? usd.toFixed(2) : s}`;
}

/** Makes ids and display names comparable: "Claude Sonnet 5.5 (Preview)" and "claude-sonnet-5.5" are the same model. */
export function modelKey(nameOrId: string): string {
  return nameOrId
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9]+/g, '');
}
