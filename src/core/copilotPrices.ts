import { modelKey } from '../shared/pricing';
import type { PriceRow, Pricing } from '../shared/pricing';
import table from './copilotPrices.json';

/**
 * What GitHub Copilot charges per model, from GitHub's published table (see
 * `scripts/update-copilot-prices.mjs`). It is bundled with the extension and used when VS Code
 * does not report a model's prices itself; nothing is downloaded at run time.
 */
export interface CopilotPriceRow extends PriceRow {
  name: string;
  provider: string;
  category?: string;
  long?: PriceRow & { above: number };
  /** The prices are promotional until `ends` (the first day they no longer hold); `then` are the regular ones, when GitHub has said. */
  promo?: { ends: string; then?: PriceRow };
}

const TABLE = table as { updated: string; source: string; page: string; models: CopilotPriceRow[] };

export const COPILOT_PRICES_UPDATED = TABLE.updated;
export const COPILOT_PRICES_PAGE = TABLE.page;

export interface CopilotListPrice {
  pricing: Pricing;
  category?: string;
  /** Prompt size above which the long-context prices apply, for models that have such a tier. */
  longAbove?: number;
}

const rowOf = ({ input, output, cacheRead, cacheWrite }: PriceRow): PriceRow => ({ input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) });

/** `copilotListPrice` over any table (the bundled one by default). */
export function priceIn(rows: readonly CopilotPriceRow[], nameOrId: string, today: Date = new Date()): CopilotListPrice | undefined {
  const key = modelKey(nameOrId);
  const m = key ? rows.find((r) => modelKey(r.name) === key) : undefined;
  if (!m) return undefined;
  let base: PriceRow = m;
  if (m.promo && today.toISOString().slice(0, 10) >= m.promo.ends) {
    if (!m.promo.then) return undefined;
    base = m.promo.then;
  }
  const pricing: Pricing = { ...rowOf(base), ...(m.long ? { long: { above: m.long.above, ...rowOf(m.long) } } : {}) };
  return { pricing, category: m.category, longAbove: m.long?.above };
}

/**
 * GitHub's price for a Copilot model, found by its name or id ("Claude Sonnet 5.5",
 * `claude-sonnet-5.5`). Undefined for a model the table does not have, and for one whose
 * promotional price has run out without GitHub having said what follows: no price is better
 * than a wrong one.
 */
export function copilotListPrice(nameOrId: string, today: Date = new Date()): CopilotListPrice | undefined {
  return priceIn(TABLE.models, nameOrId, today);
}

/** The bundled table, for tests and diagnostics. */
export const copilotPriceRows = (): readonly CopilotPriceRow[] => TABLE.models;
