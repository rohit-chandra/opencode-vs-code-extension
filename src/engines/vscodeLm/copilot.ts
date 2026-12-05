import { COPILOT_PRICES_UPDATED, copilotListPrice } from '../../core/copilotPrices';
import { costOf, creditsToUsd } from '../../shared/pricing';
import type { PriceRow, Pricing } from '../../shared/pricing';
import type { ModelInfo, TokenUsage } from '../../shared/types';

/*
 * What VS Code and GitHub Copilot say about a model and a request, beyond the documented
 * `vscode.lm` API. Everything here was read from VS Code's own source (microsoft/vscode,
 * December 2026) and is taken only when it is really there, in the shape expected:
 *
 *  - A `LanguageModelChat` carries the model's prices in AI credits per million tokens
 *    (`inputCost`, `outputCost`, `cacheCost`, `cacheWriteCost` and their `longContext…`
 *    twins), a `priceCategory` and a `category`. That is what Copilot's model picker shows.
 *  - A response ends with a data part of type `usage`: the tokens the provider counted
 *    (`prompt_tokens` includes cached and newly cached input) and, from Copilot's server,
 *    `copilot_usage.total_nano_aiu`: what the request was billed, in billionths of a credit.
 *
 * Older VS Code versions have neither. Then prices come from GitHub's published table and
 * tokens from the model's tokenizer, and the reply is marked as an estimate.
 */

/** Extra fields of `vscode.LanguageModelChat` (the `languageModelPricing` proposal; present at run time without it). */
interface PricedModel {
  id: string;
  name?: string;
  vendor: string;
  inputCost?: unknown;
  outputCost?: unknown;
  cacheCost?: unknown;
  cacheWriteCost?: unknown;
  longContextInputCost?: unknown;
  longContextOutputCost?: unknown;
  longContextCacheCost?: unknown;
  longContextCacheWriteCost?: unknown;
  priceCategory?: unknown;
  category?: unknown;
}

const price = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Credits per million tokens → USD per million tokens. */
function creditRow(input: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown): PriceRow | undefined {
  const i = price(input);
  const o = price(output);
  if (i === undefined || o === undefined || (i === 0 && o === 0)) return undefined;
  const r = price(cacheRead);
  const w = price(cacheWrite);
  return { input: creditsToUsd(i), output: creditsToUsd(o), ...(r !== undefined ? { cacheRead: creditsToUsd(r) } : {}), ...(w !== undefined ? { cacheWrite: creditsToUsd(w) } : {}) };
}

const CATEGORIES: Record<string, string> = { low: 'Low cost', medium: 'Medium cost', high: 'High cost', very_high: 'Very high cost' };
const titled = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ');

export const COPILOT_EFFORT_NOTE = "Copilot uses the effort level and context size you chose for this model in VS Code's own chat model picker. VS Code does not let other extensions read or change them.";
const CREDIT_NOTE = 'Copilot bills in AI credits: 1 credit is $0.01. Your plan includes a monthly allowance.';

/** What is known about a Copilot model's prices: VS Code's own figures first, then GitHub's published table. */
export function copilotModelDetails(model: PricedModel, today: Date = new Date()): Pick<ModelInfo, 'pricing' | 'pricingSource' | 'pricingNote' | 'credits' | 'category' | 'effortNote'> {
  if (model.vendor !== 'copilot') return {};
  const listed = copilotListPrice(model.name || model.id, today) ?? copilotListPrice(model.id, today);
  const base = creditRow(model.inputCost, model.outputCost, model.cacheCost, model.cacheWriteCost);
  const out: Pick<ModelInfo, 'pricing' | 'pricingSource' | 'pricingNote' | 'credits' | 'category' | 'effortNote'> = { credits: true, effortNote: COPILOT_EFFORT_NOTE };
  if (base) {
    const long = creditRow(model.longContextInputCost, model.longContextOutputCost, model.longContextCacheCost, model.longContextCacheWriteCost);
    // VS Code gives the long-context prices but not where they start; GitHub's table does.
    out.pricing = { ...base, ...(long ? { long: { ...long, ...(listed?.longAbove !== undefined ? { above: listed.longAbove } : {}) } } : {}) };
    out.pricingSource = 'Reported by VS Code';
  } else if (listed) {
    out.pricing = listed.pricing;
    out.pricingSource = `GitHub's price list of ${COPILOT_PRICES_UPDATED}`;
  }
  if (out.pricing) out.pricingNote = CREDIT_NOTE;
  const category = typeof model.priceCategory === 'string' && model.priceCategory ? (CATEGORIES[model.priceCategory] ?? titled(model.priceCategory)) : typeof model.category === 'string' && model.category ? titled(model.category) : listed?.category;
  if (category) out.category = category;
  return out;
}

export interface ReportedUsage {
  usage: Omit<TokenUsage, 'cost'>;
  /** What Copilot's server billed for the request, in AI credits, when it said. */
  credits?: number;
}

const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Reads the `usage` data part that ends a response, if `part` is one. */
export function readUsagePart(part: unknown): ReportedUsage | undefined {
  const p = part as { mimeType?: unknown; data?: unknown } | null;
  if (!p || typeof p !== 'object' || p.mimeType !== 'usage' || !(p.data instanceof Uint8Array)) return undefined;
  let raw: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown; cache_creation_input_tokens?: unknown } | null;
    completion_tokens_details?: { reasoning_tokens?: unknown } | null;
    copilot_usage?: { total_nano_aiu?: unknown } | null;
  };
  try {
    raw = JSON.parse(new TextDecoder().decode(p.data));
  } catch {
    return undefined;
  }
  const prompt = count(raw?.prompt_tokens);
  const completion = count(raw?.completion_tokens);
  if (prompt === undefined || completion === undefined) return undefined;
  const cacheRead = Math.min(prompt, count(raw.prompt_tokens_details?.cached_tokens) ?? 0);
  const cacheWrite = Math.min(prompt - cacheRead, count(raw.prompt_tokens_details?.cache_creation_input_tokens) ?? 0);
  const reasoning = Math.min(completion, count(raw.completion_tokens_details?.reasoning_tokens) ?? 0);
  const nano = count(raw.copilot_usage?.total_nano_aiu);
  return {
    usage: { input: prompt - cacheRead - cacheWrite, output: completion - reasoning, reasoning, cacheRead, cacheWrite },
    ...(nano !== undefined ? { credits: nano / 1_000_000_000 } : {}),
  };
}

/** USD for one model call: what Copilot billed when it said, otherwise the tokens at the model's prices. */
export function callCost(usage: Omit<TokenUsage, 'cost'>, pricing: Pricing | undefined, billedCredits?: number): number {
  return billedCredits !== undefined ? creditsToUsd(billedCredits) : costOf(usage, pricing, { tiered: true });
}
