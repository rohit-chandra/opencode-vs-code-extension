import { describe, expect, it } from 'vitest';
import { copilotListPrice, copilotPriceRows, priceIn } from '../../src/core/copilotPrices';
import type { CopilotPriceRow } from '../../src/core/copilotPrices';
import { listPriceInfo, listedModels } from '../../src/core/listPrices';
import { callCost, copilotModelDetails, readUsagePart } from '../../src/engines/vscodeLm/copilot';
import { costOf, creditNumber, modelKey, priceTier, usdPrice, usdToCredits } from '../../src/shared/pricing';
import type { Pricing } from '../../src/shared/pricing';

const usagePart = (usage: unknown) => ({ mimeType: 'usage', data: new TextEncoder().encode(JSON.stringify(usage)) });
const DEC_2026 = new Date('2026-12-04T12:00:00Z');

describe('costOf: a bill worked out by hand', () => {
  // Claude Sonnet 5.5 as GitHub lists it: $2 input, $10 output, $0.10 cached input, $2.50 cache write per million.
  const sonnet: Pricing = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };

  it('charges each kind of token at its own price, thinking as output', () => {
    const usage = { input: 50_000, cacheWrite: 10_000, cacheRead: 200_000, output: 3_000, reasoning: 1_000 };
    // 50,000 × $2/M = $0.10; 10,000 × $2.50/M = $0.025; 200,000 × $0.10/M = $0.02; 4,000 × $10/M = $0.04
    expect(costOf(usage, sonnet)).toBeCloseTo(0.1 + 0.025 + 0.02 + 0.04, 10);
    expect(usdToCredits(costOf(usage, sonnet))).toBeCloseTo(18.5, 8);
  });

  it('is exactly the listed price for a million tokens of each kind', () => {
    const one = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    expect(usdToCredits(costOf({ ...one, input: 1e6 }, sonnet))).toBeCloseTo(200, 8);
    expect(usdToCredits(costOf({ ...one, output: 1e6 }, sonnet))).toBeCloseTo(1000, 8);
    expect(usdToCredits(costOf({ ...one, cacheRead: 1e6 }, sonnet))).toBeCloseTo(10, 8);
    expect(usdToCredits(costOf({ ...one, cacheWrite: 1e6 }, sonnet))).toBeCloseTo(250, 8);
  });

  it('uses the long-context prices only for a call whose prompt is over the threshold', () => {
    const haiku: Pricing = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, long: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } };
    const small = { input: 40_000, cacheRead: 60_000, cacheWrite: 0, output: 1_000, reasoning: 0 }; // a prompt of exactly 100,000: still the default tier
    const large = { ...small, input: 40_001 };
    expect(priceTier(haiku, 100_000)).toBe(haiku);
    expect(priceTier(haiku, 100_001)).toBe(haiku.long);
    expect(costOf(small, haiku, { tiered: true })).toBeCloseTo(0.004 + 0.0006 + 0.0005, 10);
    expect(costOf(large, haiku, { tiered: true })).toBeCloseTo((40_001 * 0.5 + 60_000 * 0.05 + 1_000 * 2.5) / 1e6, 10);
    // Without `tiered` (a whole reply's tokens added up) the default prices apply.
    expect(costOf(large, haiku)).toBeCloseTo((40_001 * 0.1 + 60_000 * 0.01 + 1_000 * 0.5) / 1e6, 10);
    // A long tier with no known threshold is never applied.
    expect(priceTier({ ...haiku, long: { input: 9, output: 9 } }, 5_000_000)).toMatchObject({ input: 0.1 });
  });

  it('costs nothing without a price', () => {
    expect(costOf({ input: 5, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, undefined)).toBe(0);
  });
});

describe('number formats', () => {
  it('shows credits and dollar prices the way price lists do', () => {
    expect([200, 1000, 10, 250, 12.5, 0.125, 1.25, 0.5, 18.5, 0.0123, 0].map(creditNumber)).toEqual(['200', '1000', '10', '250', '12.5', '0.125', '1.25', '0.5', '18.5', '0.012', '0']);
    expect([2, 10, 0.1, 2.5, 0.125, 0.01, 1.75, 0.175, 0].map(usdPrice)).toEqual(['$2', '$10', '$0.10', '$2.50', '$0.125', '$0.01', '$1.75', '$0.175', '$0']);
  });

  it('matches a model by name or id', () => {
    expect(modelKey('Claude Sonnet 5.5 (Preview)')).toBe(modelKey('claude-sonnet-5.5'));
    expect(modelKey('GPT-6.2 Astra')).toBe(modelKey('gpt-6.2-astra'));
    expect(modelKey('Claude Sonnet 5.5')).not.toBe(modelKey('Claude Sonnet 5'));
  });
});

// A copy of rows of GitHub's table as it stood on 4 Dec 2026 (github/docs@65078419f0c9). The bundled
// table is refreshed every week, so exact prices are checked on this copy and the live one for its shape.
const ROWS: CopilotPriceRow[] = [
  { name: 'Claude Sonnet 5.5', provider: 'anthropic', category: 'Versatile', input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  { name: 'Claude Haiku 5.5', provider: 'anthropic', category: 'Lightweight', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, long: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } },
  { name: 'GPT-6.2 Astra', provider: 'openai', category: 'Powerful', input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, long: { above: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 } },
  { name: 'Gemini 3.8 Flash', provider: 'google', category: 'Versatile', input: 0.75, output: 3.75, cacheRead: 0.075, promo: { ends: '2027-01-01' } },
  { name: 'MAI Code 2', provider: 'microsoft', category: 'Powerful', input: 0.5, output: 2.5, cacheRead: 0.025, promo: { ends: '2027-05-17', then: { input: 1, output: 5, cacheRead: 0.05 } } },
];

describe("GitHub's Copilot price list", () => {
  it('finds a model by its name or its id', () => {
    // The same figures Copilot's own model picker shows for Sonnet 5.5: 200 / 1000 / 10 / 250 credits.
    expect(priceIn(ROWS, 'Claude Sonnet 5.5', DEC_2026)).toEqual({ pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, category: 'Versatile', longAbove: undefined });
    expect(priceIn(ROWS, 'claude-sonnet-5.5', DEC_2026)!.pricing).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
    expect(priceIn(ROWS, 'claude-haiku-5.5', DEC_2026)).toMatchObject({ pricing: { input: 0.1, long: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } }, longAbove: 100_000 });
    expect(priceIn(ROWS, 'gpt-6.2-astra', DEC_2026)!.pricing.long).toEqual({ above: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 });
  });

  it('knows nothing about a model that is not listed', () => {
    expect(priceIn(ROWS, 'Claude Sonnet 5', DEC_2026)).toBeUndefined();
    expect(priceIn(ROWS, 'Claude Sonnet 9', DEC_2026)).toBeUndefined();
    expect(priceIn(ROWS, '', DEC_2026)).toBeUndefined();
    expect(copilotListPrice('No Such Model 1')).toBeUndefined();
  });

  it('stops quoting a promotional price when it ends', () => {
    // Promotional "through December 31, 2026", and GitHub has not said what follows.
    expect(priceIn(ROWS, 'Gemini 3.8 Flash', new Date('2026-12-31T12:00:00Z'))!.pricing).toEqual({ input: 0.75, output: 3.75, cacheRead: 0.075 });
    expect(priceIn(ROWS, 'Gemini 3.8 Flash', new Date('2027-01-01T12:00:00Z'))).toBeUndefined();
    // Promotional "until May 17, 2027", then $1 / $0.05 / $5.
    expect(priceIn(ROWS, 'MAI Code 2', new Date('2027-05-16T12:00:00Z'))!.pricing).toEqual({ input: 0.5, output: 2.5, cacheRead: 0.025 });
    expect(priceIn(ROWS, 'MAI Code 2', new Date('2027-05-17T12:00:00Z'))!.pricing).toEqual({ input: 1, output: 5, cacheRead: 0.05 });
  });

  it('ships a table whose every row makes sense', () => {
    const rows = copilotPriceRows();
    expect(rows.length).toBeGreaterThanOrEqual(20);
    expect(new Set(rows.map((r) => modelKey(r.name))).size).toBe(rows.length);
    const sane = (r: { input: number; output: number; cacheRead?: number; cacheWrite?: number }, name: string) => {
      expect(r.input, name).toBeGreaterThan(0);
      expect(r.output, name).toBeGreaterThan(r.input);
      if (r.cacheRead !== undefined) expect(r.cacheRead, name).toBeLessThan(r.input);
      if (r.cacheWrite !== undefined) expect(r.cacheWrite, name).toBeGreaterThanOrEqual(r.input);
      expect(r.output, name).toBeLessThan(1000);
    };
    for (const r of rows) {
      sane(r, r.name);
      if (r.long) {
        sane(r.long, `${r.name} (long context)`);
        expect(r.long.above, r.name).toBeGreaterThanOrEqual(50_000);
        expect(r.long.input, r.name).toBeGreaterThan(r.input);
      }
      if (r.promo) {
        expect(r.promo.ends, r.name).toMatch(/^\d{4}-\d\d-\d\d$/);
        if (r.promo.then) sane(r.promo.then, `${r.name} (after the promotion)`);
      }
    }
  });
});

describe('what VS Code says about a Copilot model', () => {
  // Any listed model with and without a long-context tier, whatever the table holds this week.
  const plain = copilotPriceRows().find((r) => !r.long && !r.promo)!;
  const tiered = copilotPriceRows().find((r) => r.long && !r.promo)!;
  const sonnet = { vendor: 'copilot', id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' };

  it("takes VS Code's own prices (credits per million) when it reports them", () => {
    const d = copilotModelDetails({ ...sonnet, inputCost: 200, outputCost: 1000, cacheCost: 10, cacheWriteCost: 250, priceCategory: 'medium', category: 'versatile' }, DEC_2026);
    expect(d.pricing).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
    expect(d).toMatchObject({ pricingSource: 'Reported by VS Code', credits: true, category: 'Medium cost' });
    expect(d.effortNote).toMatch(/VS Code's own chat model picker/);
  });

  it("adds where the long-context prices start from GitHub's list, which VS Code does not give", () => {
    const d = copilotModelDetails({ vendor: 'copilot', id: 'x', name: tiered.name, inputCost: 10, outputCost: 50, cacheCost: 1, cacheWriteCost: 12.5, longContextInputCost: 50, longContextOutputCost: 250, longContextCacheCost: 5, longContextCacheWriteCost: 62.5 }, DEC_2026);
    expect(d.pricing).toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, long: { above: tiered.long!.above, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } });
    // An unlisted model keeps its long prices, without a threshold: they are shown, never applied.
    expect(copilotModelDetails({ vendor: 'copilot', id: 'new-model', name: 'New Model', inputCost: 10, outputCost: 50, longContextInputCost: 20, longContextOutputCost: 75 }, DEC_2026).pricing).toEqual({ input: 0.1, output: 0.5, long: { input: 0.2, output: 0.75 } });
  });

  it("falls back to GitHub's list when VS Code reports no prices, and to nothing for an unknown model", () => {
    const d = copilotModelDetails({ vendor: 'copilot', id: 'x', name: plain.name });
    expect(d.pricing).toEqual(copilotListPrice(plain.name)!.pricing);
    expect(d.pricingSource).toMatch(/^GitHub's price list of \d{4}-\d\d-\d\d$/);
    expect(d.category).toBe(plain.category);
    expect(copilotModelDetails({ vendor: 'copilot', id: 'mystery', name: 'Mystery 1' }, DEC_2026)).toEqual({ credits: true, effortNote: expect.any(String) });
    // Nonsense values are not prices.
    expect(copilotModelDetails({ vendor: 'copilot', id: 'mystery', inputCost: '200', outputCost: -1 }, DEC_2026).pricing).toBeUndefined();
  });

  it('says nothing about models of other extensions', () => {
    expect(copilotModelDetails({ vendor: 'someone', id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', inputCost: 200, outputCost: 1000 }, DEC_2026)).toEqual({});
  });
});

describe('the usage a Copilot response ends with', () => {
  it('reads an Anthropic model: prompt_tokens includes cached and newly cached input', () => {
    const r = readUsagePart(usagePart({ prompt_tokens: 260_000, completion_tokens: 4_000, total_tokens: 264_000, prompt_tokens_details: { cached_tokens: 200_000, cache_creation_input_tokens: 10_000 }, copilot_usage: { total_nano_aiu: 18_500_000_000 } }))!;
    expect(r.usage).toEqual({ input: 50_000, output: 4_000, reasoning: 0, cacheRead: 200_000, cacheWrite: 10_000 });
    expect(r.credits).toBe(18.5);
    // What Copilot billed is the cost, whatever the price list says.
    expect(callCost(r.usage, { input: 99, output: 99 }, r.credits)).toBeCloseTo(0.185, 10);
    // Without it: the reported tokens at the model's prices, which here is the same bill.
    expect(callCost(r.usage, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 })).toBeCloseTo(0.185, 10);
  });

  it('reads an OpenAI model: completion_tokens includes the thinking', () => {
    const r = readUsagePart(usagePart({ prompt_tokens: 12_000, completion_tokens: 900, total_tokens: 12_900, prompt_tokens_details: { cached_tokens: 8_000 }, completion_tokens_details: { reasoning_tokens: 600 } }))!;
    expect(r.usage).toEqual({ input: 4_000, output: 300, reasoning: 600, cacheRead: 8_000, cacheWrite: 0 });
    expect(r.credits).toBeUndefined();
  });

  it('ignores everything that is not a usage report', () => {
    expect(readUsagePart(usagePart({ prompt_tokens: 'many' }))).toBeUndefined();
    expect(readUsagePart({ mimeType: 'usage', data: new TextEncoder().encode('not json') })).toBeUndefined();
    expect(readUsagePart({ mimeType: 'stateful_marker', data: new Uint8Array([1]) })).toBeUndefined();
    expect(readUsagePart({ mimeType: 'usage', data: '{"prompt_tokens":1,"completion_tokens":1}' })).toBeUndefined();
    expect(readUsagePart(undefined)).toBeUndefined();
    expect(readUsagePart({ value: 'text' })).toBeUndefined();
  });
});

describe('list prices of the API providers', () => {
  it('come with where they are from', () => {
    expect(listPriceInfo('anthropic', listedModels('anthropic')[0])).toMatchObject({ pricing: { input: expect.any(Number), output: expect.any(Number) }, pricingSource: expect.stringMatching(/^Anthropic's API list price of \d{4}-\d\d-\d\d$/) });
    expect(listPriceInfo('anthropic', 'default')).toEqual({});
    expect(listPriceInfo(undefined, 'gpt-x')).toEqual({});
  });
});
