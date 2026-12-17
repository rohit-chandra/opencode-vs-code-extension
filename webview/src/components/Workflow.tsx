import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { goalChip, goalDuration, goalOutcome, goalUnsupportedReason, roundNote } from '../../../src/shared/goal';
import type { GoalRun } from '../../../src/shared/goal';
import type { ViewState } from '../../../src/shared/protocol';
import { providerBrand } from '../../../src/shared/providerColors';
import { usd, usdShort } from '../../../src/shared/spend';
import type { MonthSpend, SpendLine } from '../../../src/shared/spend';
import { RUNNER_NAMES, rerunNote } from '../../../src/shared/testRuns';
import type { WorkflowAction } from '../../../src/shared/workflow';
import { IconClose, IconTerminal, IconWarn } from '../icons';
import { send, store } from '../store';
import '../styles/workflow.css';

/** Send one of the workflow actions to the host. */
export const act = (action: WorkflowAction): void => send({ type: 'workflow', action });

/* ------------------------------------------------------------------ icons */

type P = { size?: number; class?: string };
const icon = (path: JSX.Element) =>
  function Icon({ size = 14, class: cls }: P) {
    return (
      <svg class={`icon ${cls ?? ''}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        {path}
      </svg>
    );
  };
export const IconDollar = icon(<path d="M12 3v18M17 7H10a3 3 0 0 0 0 6h4a3 3 0 0 1 0 6H6" />);
export const IconBug = icon(
  <>
    <rect x="8" y="6" width="8" height="13" rx="4" />
    <path d="M9 4l1.5 2M15 4l-1.5 2M4 13h4M16 13h4M5 8l3 2M19 8l-3 2M5 18l3-2M19 18l-3-2" />
  </>,
);
export const IconBeaker = icon(<path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3M7.5 15h9" />);
export const IconTarget = icon(
  <>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="12" r="5" />
    <circle cx="12" cy="12" r="1.5" />
  </>,
);
const IconX = icon(<path d="M6 6l12 12M18 6L6 18" />);
const IconCycle = icon(<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5" />);
const IconOk = icon(<path d="M5 12l5 5 9-10" />);

/* ---------------------------------------------------------- budget popup */

let openBudgetPopup: (() => void) | undefined;
/** "Set budget…" and "Change budget": the popup of board 1b. */
export function showBudgetPopup(): void {
  openBudgetPopup?.();
}

/** Mounted once in the app; shows the budget popup over the chat when asked to. */
export function BudgetPopupHost({ s }: { s: ViewState }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    openBudgetPopup = () => setOpen(true);
    return () => (openBudgetPopup = undefined);
  }, []);
  if (!open) return null;
  return <BudgetPopup s={s} onClose={() => setOpen(false)} />;
}

export function BudgetPopup({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const b = s.workflow.budget;
  const [amount, setAmount] = useState(b.monthly ? String(b.monthly) : '');
  const [warn, setWarn] = useState(b.warnAt.join(', '));
  const [subs, setSubs] = useState(b.countSubscriptions);
  const [ask, setAsk] = useState(b.askAtLimit);
  const input = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, []);
  const value = Number(amount.replace(/[$,\s]/g, '') || '0');
  const levels = warn
    .split(/[,\s]+/)
    .map((x) => Number(x.replace('%', '')))
    .filter((n) => Number.isFinite(n) && n > 0 && n < 100);
  const valid = Number.isFinite(value) && value >= 0;
  const providers = Object.entries(b.perProvider);
  const save = () => {
    if (!valid) return;
    act({ kind: 'budgetSave', monthly: value, warnAt: levels.length ? levels : [70, 85], countSubscriptions: subs, askAtLimit: ask });
    onClose();
  };
  return (
    <div class="wf-budget-pop oh-pop" role="dialog" aria-label="Monthly budget" onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT' && (e.target as HTMLInputElement).type === 'text' && save()}>
      <h3>Monthly budget</h3>
      <label class="wf-row">
        <span>Budget</span>
        <span class="wf-money">
          <span aria-hidden="true">$</span>
          <input ref={input} type="text" inputMode="decimal" class="field-input" aria-label="Monthly budget in US dollars (0 for none)" placeholder="none" value={amount} onInput={(e) => setAmount(e.currentTarget.value)} />
        </span>
      </label>
      <label class="wf-row">
        <span>Warn at</span>
        <input type="text" class="field-input wf-warn" aria-label="Warn at these percentages" value={warn} onInput={(e) => setWarn(e.currentTarget.value)} />
      </label>
      <label class="check">
        <input type="checkbox" checked={subs} onChange={(e) => setSubs(e.currentTarget.checked)} />
        <span>Count subscription value too</span>
      </label>
      <label class="check">
        <input type="checkbox" checked={ask} onChange={(e) => setAsk(e.currentTarget.checked)} />
        <span>At 100%, ask before each send</span>
      </label>
      <p class="wf-note">
        Per provider limits: {providers.length ? providers.map(([id, n]) => `${id} ${usdShort(n)}`).join(', ') : 'none'} ·{' '}
        <button type="button" class="link-btn" onClick={() => act({ kind: 'budgetProviders' })}>
          edit
        </button>
      </p>
      {!value && <p class="wf-note">Leave it empty or 0 for no budget: the totals still show, nothing warns.</p>}
      <div class="wf-actions end">
        <button type="button" class="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" class="btn primary" disabled={!valid} onClick={save}>
          Save
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ month view */

function lineColor(l: SpendLine): string {
  if (l.billing === 'requests') return '#a371f7';
  if (l.engine === 'claude-code') return '#d97757';
  if (l.engine === 'codex') return '#10a37f';
  return providerBrand(l.engine, { providerId: l.providerId, modelId: '' }).color;
}

function Bar({ pct, color, ticks = [] }: { pct: number; color: string; ticks?: number[] }) {
  return (
    <div class="wf-bar-wrap">
      <div class="wf-bar">
        <div style={{ width: `${Math.max(0, Math.min(100, pct))}%`, background: color }} />
      </div>
      {ticks.map((t) => (
        <span key={t} class="wf-tick" style={{ left: `${t}%` }} />
      ))}
    </div>
  );
}

function Line({ l, max }: { l: SpendLine; max: number }) {
  const value = l.billing === 'requests' ? `${l.requests.toLocaleString('en-US')} ${l.requests === 1 ? 'request' : 'requests'}` : l.billing === 'subscription' ? `≈ ${l.cost >= 10 ? `$${Math.round(l.cost)}` : usd(l.cost)} value` : usd(l.cost);
  const showBar = l.billing === 'billed' && max > 0;
  return (
    <div class="wf-line">
      <div class="wf-line-head">
        <span class="wf-dot" style={{ background: lineColor(l) }} />
        <span class="wf-name">{l.name}</span>
        <span class="wf-via">{l.via}</span>
        <span class="wf-amount">{value}</span>
      </div>
      {showBar && <Bar pct={(l.cost / max) * 100} color={lineColor(l)} />}
      {l.limit !== undefined && (
        <span class="wf-sub">
          {usd(l.cost)} of its {usdShort(l.limit)} limit
        </span>
      )}
    </div>
  );
}

/** The Month tab of the usage panel (board 1). */
export function MonthView({ s }: { s: ViewState }) {
  useEffect(() => act({ kind: 'spendRefresh' }), []);
  const m: MonthSpend | undefined = s.workflow.spend;
  if (!m) return <p class="empty-note">Adding up this month…</p>;
  const level = m.percent === undefined ? 'none' : m.percent >= 100 ? 'over' : m.percent >= (m.warnAt.at(-1) ?? 85) ? 'high' : 'ok';
  const barColor = level === 'over' ? 'var(--oh-bad)' : 'var(--oh-warn)';
  const maxBilled = Math.max(m.budget, ...m.billedLines.map((l) => l.cost), 0.0001);
  const copilot = m.subscriptionLines.find((l) => l.billing === 'requests');
  return (
    <div class="wf-month">
      <div class={`wf-total ${level}`}>
        <div class="wf-total-head">
          <span class="wf-big">{usd(m.counted)}</span>
          <span class="wf-of">{m.budget > 0 ? `of ${usdShort(m.budget)} budget · ${Math.floor(m.percent! + 1e-9)}%` : 'no budget set'}</span>
        </div>
        {m.budget > 0 && <Bar pct={m.percent!} color={barColor} ticks={m.warnAt} />}
        <div class="wf-total-foot">
          <span>{m.countSubscriptions ? 'Billed to your API keys, plus subscription value' : 'Billed to your API keys'}</span>
          {m.budget > 0 && <span>warns at {m.warnAt.map((n) => `${n}%`).join(' · ')}</span>}
        </div>
        {m.projected !== undefined && m.counted > 0 && <div class="wf-pace">At this pace: about {m.projected >= 10 ? `$${Math.round(m.projected)}` : usd(m.projected)} by {m.lastDay}</div>}
      </div>

      <h3 class="wf-head">API keys · billed</h3>
      {m.billedLines.length ? m.billedLines.map((l) => <Line key={l.key} l={l} max={maxBilled} />) : <p class="wf-empty">Nothing billed to an API key this month.</p>}

      <h3 class="wf-head">Subscriptions · not billed per use</h3>
      {m.subscriptionLines.length ? m.subscriptionLines.map((l) => <Line key={l.key} l={l} max={0} />) : <p class="wf-empty">No subscription use this month.</p>}
      {copilot && <p class="wf-note">Copilot's monthly allowance is not something VS Code lets extensions read, so only the requests counted here are shown.</p>}

      <p class="wf-note">Estimates from token counts and list prices. Your provider's bill is the final word. Kept on this computer only.</p>
      <div class="wf-actions">
        <button type="button" class="btn" onClick={showBudgetPopup}>
          Set budget…
        </button>
        <button type="button" class="btn" onClick={() => act({ kind: 'spendExport' })}>
          Export CSV
        </button>
      </div>
    </div>
  );
}

/** "December · resets 1 Jan" for the panel's header row. */
export function monthTitle(s: ViewState): { name: string; resets: string } | undefined {
  const m = s.workflow.spend;
  if (m) return { name: m.name, resets: m.resets };
  const d = new Date();
  const next = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  return { name: d.toLocaleString('en-US', { month: 'long' }), resets: `${next.getDate()} ${next.toLocaleString('en-US', { month: 'short' })}` };
}

/* ----------------------------------------------------------------- cards */

function BudgetCard({ s }: { s: ViewState }) {
  const onUsage = () => send({ type: 'send', text: '/usage' });
  const w = s.workflow.budgetCard;
  if (!w) return null;
  const [lead, ...rest] = w.text.split(/(?<=\))\. /);
  return (
    <div class={`wf-card wf-warn-card ${w.over ? 'over' : ''}`} role="status">
      <div class="wf-card-row">
        <IconWarn size={14} />
        <p>
          <b>{rest.length ? `${lead}.` : w.text}</b>
          {rest.length ? ` ${rest.join('. ')}` : ''}
        </p>
      </div>
      <div class="wf-actions indent">
        <button type="button" class="btn small" onClick={onUsage}>
          Open usage
        </button>
        <button type="button" class="btn small" onClick={showBudgetPopup}>
          Change budget
        </button>
        <button type="button" class="btn small" onClick={() => act({ kind: 'budgetDismiss' })}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

function TestCard({ s }: { s: ViewState }) {
  const c = s.workflow.testCard;
  if (!c) return null;
  const note = rerunNote(s.engine);
  const names = RUNNER_NAMES.filter((r) => r !== 'npm test' && r !== 'mocha' && r !== 'gradle test' && r !== 'mvn test').map((r) => r.replace(' test', ''));
  return (
    <div class="wf-card wf-test-card" role="status">
      <div class="wf-card-row">
        <IconTerminal size={14} />
        <span class="wf-title">{c.headline}</span>
      </div>
      <div class="wf-actions">
        <button type="button" class="btn small primary" onClick={() => act({ kind: 'testCardFix' })}>
          Fix with OpenHub
        </button>
        <button type="button" class="btn small" onClick={() => act({ kind: 'testCardDismiss' })}>
          Dismiss
        </button>
      </div>
      {note && <p class="wf-note warn">{note}</p>}
      <p class="wf-note">Shown after a failing {names.slice(0, -1).join(', ')} or {names.at(-1)} run.</p>
    </div>
  );
}

function RoundIcon({ status }: { status: GoalRun['rounds'][number]['status'] }) {
  if (status === 'passed') return <IconOk size={12} class="wf-ok" />;
  if (status === 'working' || status === 'checking') return <IconCycle size={12} class="wf-busy" />;
  return <IconX size={12} class="wf-bad" />;
}

function GoalCard({ s }: { s: ViewState }) {
  const g = s.workflow.goal;
  const [, tick] = useState(0);
  useEffect(() => {
    if (g?.status !== 'running') return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [g?.status]);
  if (!g || !g.sessionId) return null;
  const running = g.status === 'running';
  const n = g.rounds.length;
  const title = running ? `Goal · round ${n} of ${g.maxRounds}` : goalOutcome(g);
  const time = goalDuration((g.endedAt ?? Date.now()) - g.startedAt);
  const cost = g.costKnown ? `$${g.cost.toFixed(2)}` : undefined;
  return (
    <div class={`wf-card wf-goal-card ${g.status}`} role="status" aria-live="polite">
      <div class="wf-card-row">
        <IconTarget size={14} class="wf-goal-icon" />
        <span class="wf-title">{title}</span>
        <span class="wf-meta">{[time, cost].filter(Boolean).join(' · ')}</span>
        {!running && (
          <button type="button" class="icon-btn" aria-label="Close" title="Close" onClick={() => act({ kind: 'goalDismiss' })}>
            <IconClose size={11} />
          </button>
        )}
      </div>
      <div class="wf-goal-until">
        Until <code>{g.check}</code> passes
      </div>
      <ul class="wf-rounds">
        {g.rounds.map((r) => (
          <li key={r.n} class={r.status}>
            <RoundIcon status={r.status} />
            <span class="wf-round">Round {r.n}</span>
            <span class="wf-round-note">{roundNote(r, g.check)}</span>
          </li>
        ))}
      </ul>
      {!g.costKnown && <p class="wf-note">This engine reports no cost, so only the round limit applies.</p>}
      {!running && g.reason && <p class="wf-note">{g.reason}</p>}
      {running && (
        <div class="wf-actions">
          <button type="button" class="btn small" onClick={() => act({ kind: 'goalStop' })}>
            Stop goal
          </button>
          <button type="button" class="btn small" onClick={() => store.receive({ type: 'focusInput' })}>
            Steer…
          </button>
        </div>
      )}
    </div>
  );
}

/** The workflow cards at the end of the conversation: budget warning, failing tests, the goal. */
export function WorkflowCards() {
  const [, setKey] = useState(0);
  useEffect(() => {
    let last = store.state.workflow;
    let engine = store.state.engine;
    return store.subscribe(() => {
      if (store.state.workflow !== last || store.state.engine !== engine) {
        last = store.state.workflow;
        engine = store.state.engine;
        setKey((k) => k + 1);
      }
    });
  }, []);
  const s = store.state;
  return (
    <>
      <GoalCard s={s} />
      <BudgetCard s={s} />
      <TestCard s={s} />
    </>
  );
}

/* --------------------------------------------------------------- composer */

/** `/goal …` in the message box: the goal is the text after it. */
export function goalText(text: string): string | undefined {
  const m = /^\s*\/goal(?:\s+([\s\S]*))?$/i.exec(text);
  return m ? (m[1] ?? '').trim() : undefined;
}

/** The popup of board 4b (left): the check command and the limits, then Start. */
export function GoalSetup({ s, goal, onStart, onCancel, startRef }: { s: ViewState; goal: string; onStart: () => void; onCancel: () => void; startRef?: { current: (() => void) | undefined } }) {
  const d = s.workflow.goalDefaults;
  const [check, setCheck] = useState(d.check);
  const [rounds, setRounds] = useState(String(d.maxRounds));
  const [cost, setCost] = useState(String(d.maxCost));
  const touched = useRef(false);
  useEffect(() => act({ kind: 'goalPrepare' }), []);
  // The project's command arrives a moment later: it fills the box unless the user typed already.
  useEffect(() => {
    if (!touched.current && d.check) setCheck(d.check);
  }, [d.check]);
  const reason = goalUnsupportedReason(s.engine);
  const busy = s.activity !== 'idle';
  const ready = !reason && !busy && !!goal && !!check.trim();
  const start = () => {
    if (!ready) return;
    act({ kind: 'goalStart', text: goal, check: check.trim(), maxRounds: Number(rounds) || d.maxRounds, maxCost: Number(cost.replace('$', '')) || 0 });
    onStart();
  };
  if (startRef) startRef.current = start;
  useEffect(() => () => startRef && (startRef.current = undefined), []);
  return (
    <div class="oh-pop wf-goal-pop" role="dialog" aria-label="Work toward a goal" onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onCancel();
        }
        if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
          e.preventDefault();
          start();
        }
      }}>
      <h3>Work toward a goal</h3>
      {reason ? (
        <p class="wf-note">{reason}</p>
      ) : (
        <>
          <label class="wf-field">
            <span>Done when this command passes</span>
            <input
              type="text"
              class="field-input mono"
              value={check}
              placeholder="npm test"
              aria-label="Done when this command passes"
              onInput={(e) => {
                touched.current = true;
                setCheck(e.currentTarget.value);
              }}
            />
          </label>
          <div class="wf-limits">
            <span>Stop after</span>
            <label class="wf-num">
              <input type="text" inputMode="numeric" class="field-input" aria-label="Most rounds" value={rounds} onInput={(e) => setRounds(e.currentTarget.value.replace(/\D/g, ''))} />
              <span>rounds</span>
            </label>
            <span>or</span>
            <label class="wf-num">
              <span>$</span>
              <input type="text" inputMode="decimal" class="field-input" aria-label="Most dollars" value={cost} onInput={(e) => setCost(e.currentTarget.value)} />
            </label>
          </div>
          <p class="wf-note">{goal ? 'OpenHub runs the command itself after each round and sends the failures back.' : 'Write what should be done after /goal in the message box, for example: /goal Make the refund tests pass.'}</p>
          {busy && <p class="wf-note warn">Wait for the reply to finish, or stop it, first.</p>}
        </>
      )}
      <div class="wf-actions end">
        <button type="button" class="btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" class="btn primary" disabled={!ready} onClick={start}>
          Start
        </button>
      </div>
    </div>
  );
}

/** The composer chip while a goal runs: "Goal: until npm test passes · max 5 rounds · $2 ×". */
export function GoalChip({ s }: { s: ViewState }) {
  const g = s.workflow.goal;
  if (!g || g.status !== 'running') return null;
  return (
    <span class="chip wf-goal-chip" title={g.text}>
      <IconTarget size={12} />
      <span>{goalChip(g)}</span>
      <button type="button" class="chip-x" aria-label="Stop the goal" title="Stop the goal" onClick={() => act({ kind: 'goalStop' })}>
        <IconClose size={11} />
      </button>
    </span>
  );
}
