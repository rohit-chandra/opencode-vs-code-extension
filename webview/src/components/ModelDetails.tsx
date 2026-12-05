import { effortHint, effortLabel } from '../../../src/shared/effort';
import { creditNumber, usdPrice, usdToCredits } from '../../../src/shared/pricing';
import type { PriceRow } from '../../../src/shared/pricing';
import type { ModelInfo } from '../../../src/shared/types';
import { send } from '../store';

/**
 * Everything known about one model, on one quiet page: effort, context size and prices.
 * Each part is shown only when the engine really reported it; nothing is filled in by guessing.
 */
export function ModelDetails({ model, provider, active, effort, onUse }: { model: ModelInfo; provider: string; active: boolean; effort: string | undefined; onUse: () => void }) {
  const efforts = model.efforts ?? [];
  const chosen = active ? effort : undefined;
  const pick = (id: string | null) => {
    if (!active) send({ type: 'setModel', model: { providerId: model.providerId, modelId: model.modelId } });
    send({ type: 'setEffort', effort: id });
  };
  const id = model.resolvedId ?? model.modelId;
  const p = model.pricing;
  return (
    <div class="model-details">
      <p class="md-sub">{[provider, id !== model.name ? id : '', model.description].filter(Boolean).join(' · ')}</p>

      {(efforts.length > 0 || model.effortNote) && (
        <section class="md-section">
          <h3>Effort level</h3>
          {efforts.length > 0 ? (
            <div class="segmented" role="radiogroup" aria-label="Effort level">
              <button type="button" role="radio" aria-checked={active && !chosen} class={`seg ${active && !chosen ? 'on' : ''}`} title={model.defaultEffort ? `${effortLabel(model.defaultEffort)}, the model's own setting` : "The model's own setting"} onClick={() => pick(null)}>
                Default
              </button>
              {efforts.map((e) => (
                <button type="button" role="radio" aria-checked={chosen === e.id} class={`seg ${chosen === e.id ? 'on' : ''}`} key={e.id} title={effortHint(e)} onClick={() => pick(e.id)}>
                  {effortLabel(e.id)}
                </button>
              ))}
            </div>
          ) : (
            <p class="md-note">{model.effortNote}</p>
          )}
        </section>
      )}

      {model.contextWindow ? (
        <section class="md-section">
          <h3>Context size</h3>
          <p class="md-value" title={`${model.contextWindow.toLocaleString()} tokens`}>
            {tokenCount(model.contextWindow)} <span class="md-unit">tokens</span>
          </p>
        </section>
      ) : null}

      <section class="md-section">
        <div class="md-head">
          <h3>Pricing</h3>
          {model.category && <span class="md-tag">{model.category}</span>}
        </div>
        {p ? (
          <div class="md-card">
            <div class="md-unit-line">{model.credits ? 'Credits per 1M tokens' : 'USD per 1M tokens'}</div>
            <PriceRows row={p} credits={!!model.credits} />
            {p.long && (
              <>
                <div class="md-unit-line tier">{p.long.above ? `Prompts over ${tokenCount(p.long.above)} tokens` : 'Long context'}</div>
                <PriceRows row={p.long} credits={!!model.credits} />
              </>
            )}
          </div>
        ) : (
          <p class="md-note">No price is known for this model, so replies show tokens only.</p>
        )}
        {p && <p class="md-source">{[model.pricingSource && `${model.pricingSource}.`, model.pricingNote].filter(Boolean).join(' ')}</p>}
      </section>

      {!active && (
        <button type="button" class="btn primary md-use" onClick={onUse}>
          Use this model
        </button>
      )}
    </div>
  );
}

/** A context size as model cards write it: 200K, 272K, 1M, 1.05M. */
function tokenCount(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  if (n >= 1_000) return `${Number((n / 1_000).toFixed(n >= 100_000 ? 0 : 1))}K`;
  return String(n);
}

function PriceRows({ row, credits }: { row: PriceRow; credits: boolean }) {
  const show = (usd: number) => (credits ? creditNumber(usdToCredits(usd)) : usdPrice(usd));
  const rows: [string, number | undefined][] = [
    ['Input', row.input],
    ['Output', row.output],
    ['Cache read', row.cacheRead],
    ['Cache write', row.cacheWrite],
  ];
  return (
    <dl class="md-prices">
      {rows.map(([label, value]) =>
        value === undefined ? null : (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{show(value)}</dd>
          </div>
        ),
      )}
    </dl>
  );
}
