import { effortHint, effortLabel, effortShortLabel, isCostlyEffort } from '../../../src/shared/effort';
import type { ViewState } from '../../../src/shared/protocol';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { EngineId, ModelInfo } from '../../../src/shared/types';
import { IconCheck, IconWarn } from '../icons';
import { send } from '../store';

// Subscription sign-ins first; API keys (Direct BYOK) last.
export const ENGINE_ORDER: EngineId[] = ['opencode', 'claude-code', 'codex', 'vscode-lm', 'direct'];

/** The model in use, with what its engine reported about it. */
export function currentModel(s: ViewState): ModelInfo | undefined {
  return s.model && s.providers.flatMap((p) => p.models).find((m) => m.providerId === s.model!.providerId && m.modelId === s.model!.modelId);
}

/** The stops of the effort slider: the model's own setting first (`null`), then its levels, lightest first. */
export function effortStops(model: ModelInfo | undefined): (string | null)[] {
  const efforts = model?.efforts ?? [];
  return efforts.length ? [null, ...efforts.map((e) => e.id)] : [];
}

/** Move the effort one stop down or up; returns false at either end. */
export function stepEffort(s: ViewState, model: ModelInfo | undefined, by: number): boolean {
  const stops = effortStops(model);
  const at = Math.max(0, stops.indexOf(s.effort ?? null));
  const next = at + by;
  if (next < 0 || next >= stops.length) return false;
  send({ type: 'setEffort', effort: stops[next] });
  return true;
}

/**
 * How hard the model thinks, as a slider: "Default" (the model's own setting) and then the
 * levels this model has. Shown only for models whose engine has such a setting.
 */
export function EffortSlider({ s, model, id }: { s: ViewState; model: ModelInfo | undefined; id?: string }) {
  const stops = effortStops(model);
  if (!model || stops.length === 0) return null;
  const at = Math.max(0, stops.indexOf(s.effort ?? null));
  const chosen = stops[at];
  const level = model.efforts?.find((e) => e.id === chosen);
  const costly = !!chosen && isCostlyEffort(chosen);
  const name = (stop: string | null, short: boolean) => (stop === null ? 'Default' : short ? effortShortLabel(stop) : effortLabel(stop));
  const current = chosen ? effortLabel(chosen) : model.defaultEffort ? `Default (${effortLabel(model.defaultEffort)})` : 'Default';
  const hint = chosen ? (level ? effortHint(level) : '') : "The model's own setting";
  return (
    <div class={`effort-row ${costly ? 'costly' : ''}`} id={id} title="How hard the model thinks. Higher levels are more thorough, but slower, and use up your plan's limits (or tokens) faster.">
      <div class="effort-head">
        <span>Effort</span>
        <span class="effort-now">{current}</span>
      </div>
      <input
        type="range"
        class="effort-range"
        aria-label="Effort"
        aria-valuetext={current}
        min={0}
        max={stops.length - 1}
        step={1}
        value={at}
        data-nav
        onInput={(e) => {
          const next = stops[Number(e.currentTarget.value)];
          if (next !== chosen) send({ type: 'setEffort', effort: next ?? null });
        }}
      />
      <div class="effort-stops" aria-hidden="true">
        {stops.map((stop, i) => (
          <button type="button" tabIndex={-1} key={stop ?? 'default'} class={`effort-stop ${i === at ? 'on' : ''}`} onClick={() => send({ type: 'setEffort', effort: stop })}>
            {name(stop, stops.length > 5)}
          </button>
        ))}
      </div>
      {costly ? (
        <div class="effort-hint warn">
          <IconWarn size={11} /> Uses your limits much faster
        </div>
      ) : (
        hint && <div class="effort-hint">{hint}</div>
      )}
    </div>
  );
}

/** The engines, each with its state, and the way to sign-in, providers and API keys. */
export function EngineRows({ s, onDone }: { s: ViewState; onDone: () => void }) {
  return (
    <>
      {ENGINE_ORDER.filter((id) => s.engines.some((e) => e.engine === id)).map((id) => {
        const st = s.engines.find((e) => e.engine === id)!;
        return (
          <button type="button" role="menuitemradio" aria-checked={id === s.engine} data-nav data-row={`engine:${id}`} class={`menu-item engine-item ${id === s.engine ? 'active' : ''}`} key={id} title={st.detail} onClick={() => (onDone(), send({ type: 'setEngine', engine: id }))}>
            <span class={`dot ${st.state}`} />
            <span class="menu-label">{ENGINE_LABELS[id]}</span>
            <span class="menu-sub">{st.state === 'ready' ? (st.version ? `v${st.version}` : 'ready') : st.state === 'unavailable' ? 'not available' : ''}</span>
          </button>
        );
      })}
      <div class="menu-sep" />
      <button type="button" role="menuitem" data-nav data-row="engine:providers" class="menu-item" onClick={() => (onDone(), send({ type: 'manageProviders' }))}>
        <span class="menu-label">Sign in, providers and API keys…</span>
      </button>
    </>
  );
}

/** The engine's agents (opencode's build, plan, …). */
export function AgentRows({ s, onDone }: { s: ViewState; onDone: () => void }) {
  return (
    <>
      {s.agents.map((a) => (
        <button type="button" role="menuitemradio" aria-checked={a.name === s.agent} data-nav data-row={`agent:${a.name}`} class={`menu-item agent-item ${a.name === s.agent ? 'active' : ''}`} key={a.name} title={a.description} onClick={() => (onDone(), send({ type: 'setAgent', agent: a.name }))}>
          <span class="menu-check">{a.name === s.agent && <IconCheck size={12} />}</span>
          <span class="menu-label">{a.name}</span>
        </button>
      ))}
    </>
  );
}

/** Arrow keys move the focus between the controls of a popup (`data-nav`), top to bottom. */
export function moveFocus(container: HTMLElement | null, e: KeyboardEvent): boolean {
  if (!container || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return false;
  const items = [...container.querySelectorAll<HTMLElement>('[data-nav]')].filter((el) => !(el as HTMLButtonElement).disabled);
  if (!items.length) return false;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = e.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1;
  e.preventDefault();
  items[next].focus();
  return true;
}
