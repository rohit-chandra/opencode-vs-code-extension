import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { modelListNote } from '../../../src/shared/modelList';
import { shortList } from '../../../src/shared/modelOrder';
import type { ViewState } from '../../../src/shared/protocol';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { ModelInfo, ModelRef } from '../../../src/shared/types';
import { compact } from '../format';
import { IconCheck, IconChevron, IconInfo, IconSearch } from '../icons';
import { useFitAbove } from '../hooks';
import { send } from '../store';
import { AgentRows, EffortSlider, EngineRows, moveFocus } from './Pickers';

/** What the picker says while it has no models: what it is waiting for, or what went wrong and how to try again. */
function ModelsNote({ s }: { s: ViewState }) {
  const note = modelListNote(s.modelList, s.engines.find((e) => e.engine === s.engine), ENGINE_LABELS[s.engine], s.loading);
  return (
    <div class="empty-note models-note" role="status">
      <p>
        {note.busy && <span class="spinner" aria-hidden="true" />}
        {note.text}
      </p>
      {note.retry && (
        <button type="button" class="btn small" data-nav onClick={() => send({ type: 'retryModels' })}>
          Try again
        </button>
      )}
    </div>
  );
}

/** Some engines offer thousands of models; draw a bounded list and let search narrow it down. */
const MAX_MODEL_ROWS = 150;

/**
 * The model picker, small: the engine, the few newest models, effort and agent. "More models"
 * opens the whole list in place, with a search box and one group per provider.
 */
export function ModelPopup({ s, model, left, onClose, onDetails }: { s: ViewState; model: ModelInfo | undefined; left: number; onClose: (refocus?: boolean) => void; onDetails: (ref: ModelRef) => void }) {
  const [view, setView] = useState<'models' | 'engine' | 'agent'>('models');
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useFitAbove(root);
  // Opening the picker asks the engine whether its list is still current (new models, a changed plan).
  useEffect(() => {
    send({ type: 'modelsShown' });
  }, []);
  // The keyboard starts on the model in use (or the first control there is).
  useLayoutEffect(() => {
    if (more && view === 'models') return search.current?.focus();
    (root.current?.querySelector<HTMLElement>('.model-row.active .model-pick, .cmd-back') ?? root.current?.querySelector<HTMLElement>('[data-nav]'))?.focus();
  }, [view, more]);

  const isActive = (m: ModelRef) => s.model?.providerId === m.providerId && s.model?.modelId === m.modelId;
  const pick = (m: ModelRef) => (send({ type: 'setModel', model: { providerId: m.providerId, modelId: m.modelId } }), onClose(true));
  const providerName = new Map(s.providers.map((p) => [p.id, p.name]));
  const any = s.providers.some((p) => p.models.length > 0);
  const few = shortList(s.providers, s.model, s.recentModels, 5);

  const q = query.trim().toLowerCase();
  let room = MAX_MODEL_ROWS;
  let hidden = 0;
  const groups = !more
    ? []
    : s.providers
        .map((p) => {
          const matches = p.models.filter((m) => !q || m.name.toLowerCase().includes(q) || m.modelId.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
          const shown = matches.slice(0, Math.max(0, room));
          room -= shown.length;
          hidden += matches.length - shown.length;
          return { ...p, models: shown };
        })
        .filter((p) => p.models.length > 0);

  const modelRow = (m: ModelInfo, sub: string, title?: string) => (
    <li key={`${m.providerId}/${m.modelId}`} class={`model-row ${isActive(m) ? 'active' : ''}`}>
      <button type="button" role="option" aria-selected={isActive(m)} class="model-pick" data-nav title={title} onClick={() => pick(m)}>
        <span class="model-name">{m.name}</span>
        {sub && <span class="model-sub">{sub}</span>}
      </button>
      {isActive(m) && <IconCheck size={14} class="row-check" />}
      <button type="button" class="icon-btn row-more" data-nav aria-label={`Details of ${m.name}`} title="Effort, context size and pricing" onClick={() => (onClose(), onDetails({ providerId: m.providerId, modelId: m.modelId }))}>
        <IconInfo size={13} />
      </button>
    </li>
  );
  const context = (m: ModelInfo) => (m.contextWindow ? `${compact(m.contextWindow)} context` : '');
  const engineState = s.engines.find((e) => e.engine === s.engine);

  return (
    <div
      class={`oh-pop model-pop ${more ? 'more' : ''}`}
      ref={root}
      role="dialog"
      aria-label="Model"
      style={{ left: `${left}px` }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          return onClose(true);
        }
        // The slider keeps its own left and right; up and down walk the popup.
        moveFocus(root.current, e);
      }}
    >
      <div class="model-pop-head">
        <span class="pop-title">Model</span>
        <button type="button" class="engine-switch" data-nav aria-haspopup="menu" aria-expanded={view === 'engine'} title={engineState?.detail ?? `Engine: ${ENGINE_LABELS[s.engine]}. Click to switch.`} onClick={() => setView(view === 'engine' ? 'models' : 'engine')}>
          <span class={`dot ${engineState?.state ?? 'idle'}`} />
          <span class="engine-switch-name">{ENGINE_LABELS[s.engine]}</span>
          <IconChevron size={11} />
        </button>
      </div>

      {view === 'engine' && (
        <div class="pop-scroll" role="menu" aria-label="Engine">
          <EngineRows s={s} onDone={() => setView('models')} />
        </div>
      )}
      {view === 'agent' && (
        <div class="pop-scroll" role="menu" aria-label="Agent">
          <button type="button" role="menuitem" class="cmd-row cmd-back" data-nav onClick={() => setView('models')}>
            <IconChevron size={11} class="chev-left" />
            <span class="cmd-label">Agent</span>
          </button>
          <AgentRows s={s} onDone={() => setView('models')} />
        </div>
      )}

      {view === 'models' && (
        <>
          <div class="pop-scroll">
            {more && (
              <label class="search">
                <IconSearch size={13} />
                <input ref={search} type="text" data-nav aria-label="Search models" placeholder="Search models" value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
              </label>
            )}
            {!any && <ModelsNote s={s} />}
            {!more && any && (
              <ul class="model-list" role="listbox" aria-label="Newest models">
                {few.map((m) => modelRow(m, [providerName.get(m.providerId), context(m)].filter(Boolean).join(' · '), `${m.providerId}/${m.resolvedId ?? m.modelId}`))}
              </ul>
            )}
            {more && any && groups.length === 0 && <p class="empty-note">No model matches.</p>}
            {groups.map((p) => (
              <section key={p.id} class="model-group">
                <h3>{p.name}</h3>
                <ul class="model-list" role="listbox" aria-label={p.name}>
                  {p.models.map((m) => modelRow(m, [m.modelId !== m.name ? m.modelId : '', context(m), m.description ?? ''].filter(Boolean).join(' · '), [m.resolvedId ?? m.modelId, m.description].filter(Boolean).join(' · ')))}
                </ul>
              </section>
            ))}
            {more && hidden > 0 && <p class="pop-foot">{hidden} more not shown. Type to search.</p>}
            {more && (s.engine === 'claude-code' || s.engine === 'codex') && (
              <div class="pop-foot add-model">
                <span>{s.engine === 'claude-code' ? 'First the models Claude Code reports for your account, then every other Claude version, by name.' : 'This is the list Codex reports for your account.'} Missing one?</span>
                <button type="button" class="btn small" data-nav onClick={() => (send({ type: 'addModel' }), onClose())}>
                  Add a model by name…
                </button>
              </div>
            )}
            {(more || !any) && (
              <div class="pop-foot">
                <button type="button" class="btn small" data-nav onClick={() => (send({ type: 'manageProviders' }), onClose())}>
                  Connect provider
                </button>
              </div>
            )}
          </div>
          {any && (
            <button type="button" class="more-models" data-nav aria-expanded={more} onClick={() => (setMore(!more), setQuery(''))}>
              {more ? 'Fewer models' : 'More models'}
              <IconChevron size={11} class={more ? 'chev-up' : ''} />
            </button>
          )}
          {(model?.efforts?.length || s.agents.length > 0) && <div class="menu-sep" />}
          <EffortSlider s={s} model={model} />
          {s.agents.length > 0 && (
            <button type="button" class="cmd-row" data-nav aria-haspopup="menu" onClick={() => setView('agent')}>
              <span class="cmd-label">Agent</span>
              <span class="cmd-value">
                <span class="cmd-value-text">{s.agent ?? 'agent'}</span>
                <IconChevron size={11} class="chev-right" />
              </span>
            </button>
          )}
          {any && (
            <button type="button" class="cmd-row compare-row" data-nav title="Send the next message to a second model too, of any engine, and compare the answers. Applies to one message." onClick={() => (send({ type: s.compare.next ? 'compareClear' : 'compareWith' }), onClose())}>
              <span class="cmd-label">{s.compare.next ? 'Stop comparing' : 'Compare with…'}</span>
              <span class="cmd-value">
                <span class="cmd-value-text">{s.compare.next ? s.compare.next.name : ''}</span>
              </span>
            </button>
          )}
        </>
      )}
    </div>
  );
}
