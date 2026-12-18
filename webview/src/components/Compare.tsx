import { useEffect, useLayoutEffect, useMemo, useState } from 'preact/hooks';
import type { CompareAction, CompareRun, CompareSide } from '../../../src/shared/compare';
import { compareVerdict, costLabel, distinctSentences, durationLabel, firstLines } from '../../../src/shared/compare';
import type { ViewState } from '../../../src/shared/protocol';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { WorktreeInfo } from '../../../src/shared/worktree';
import { IconBranch, IconCheck, IconCompare, IconCopy, IconFile, IconMerge, IconPlus, IconStop } from '../icons';
import { renderBlocks } from '../markdown';
import { send, store } from '../store';
import { Counts } from './Changes';

/** The open conversation's comparisons; re-renders only when they change. */
function useCompare(): ViewState['compare'] {
  const [compare, setCompare] = useState(store.state.compare);
  useEffect(
    () =>
      store.subscribe(() => {
        if (store.state.compare !== compare) setCompare(store.state.compare);
      }),
    [compare],
  );
  return compare;
}

const act = (run: CompareRun, action: CompareAction, side?: CompareSide['key']) => send({ type: 'compareAction', runId: run.id, action, ...(side ? { side } : {}) });

/** "Claude Code · plan mode", "Codex · read-only", "Codex · worktree" */
function modeLabel(s: CompareSide): string {
  const engine = ENGINE_LABELS[s.engine];
  if (s.mode === 'session') return engine;
  if (s.mode === 'branched') return `${engine} · read-only`;
  if (s.mode === 'copy') return `${engine} · read-only copy`;
  return `${engine} · worktree`;
}

function stats(s: CompareSide): string {
  if (s.status === 'running') return 'working…';
  if (s.status === 'stopped') return 'stopped';
  const parts = [durationLabel(s.endedAt !== undefined ? s.endedAt - s.startedAt : undefined), costLabel(s.cost)].filter(Boolean);
  return parts.join(' · ');
}

const short = (name: string) => name.split(/\s+/)[0] || name;

/** Cards for the comparisons that belong under this user's message (or, without one, those not placed yet). */
export function CompareCards({ userId, unplaced }: { userId?: string; unplaced?: boolean }) {
  const compare = useCompare();
  const runs = compare.runs.filter((r) => (unplaced ? !r.turnId : !!userId && r.turnId === userId));
  if (runs.length === 0) return null;
  return (
    <>
      {runs.map((run) => (run.kind === 'agents' ? <AgentsCard key={run.id} run={run} /> : <AnswersCard key={run.id} run={run} />))}
    </>
  );
}

/** Two answers to one question: the session's model and a second one, read-only. */
function AnswersCard({ run }: { run: CompareRun }) {
  const kept = run.kept ? run.sides.find((s) => s.key === run.kept) : undefined;
  const running = run.sides.some((s) => s.status === 'running');
  const done = run.sides.filter((s) => s.status === 'done');
  return (
    <div class={`compare-card ${kept ? 'is-kept' : ''}`} data-run={run.id} role="group" aria-label={`Compared ${run.sides.length} models`}>
      <div class="compare-head">
        <IconCompare size={13} />
        <span class="compare-title">Compared {run.sides.length} models</span>
        <span class="spacer" />
        {running && (
          <button type="button" class="icon-btn compare-stop" title="Stop the second model" aria-label="Stop" onClick={() => act(run, 'stop')}>
            <IconStop size={11} />
          </button>
        )}
        <button type="button" class="btn small compare-sbs" onClick={() => act(run, 'sideBySide')}>
          Side by side
        </button>
      </div>
      {run.sides.map((s) => (
        <div key={s.key} class={`compare-side ${s.status} ${run.kept === s.key ? 'kept' : ''}`} data-side={s.key}>
          <div class="compare-side-top">
            <span class="compare-name">{s.name}</span>
            <span class="compare-engine">{modeLabel(s)}</span>
            <span class="spacer" />
            {run.kept === s.key && (
              <span class="change-mark kept">
                <IconCheck size={10} /> kept
              </span>
            )}
            <span class="compare-stats">{s.status === 'running' ? <span class="spinner small" /> : null}{stats(s)}</span>
          </div>
          {run.kept === s.key && s.key !== 'a' && s.text ? (
            <div class="compare-text md" dangerouslySetInnerHTML={{ __html: renderBlocks(s.text).map((b) => b.html).join('') }} />
          ) : s.error ? (
            <div class="compare-text bad">{s.error}</div>
          ) : (
            <div class="compare-text">{s.status === 'running' ? (s.mode === 'session' ? 'Answering in the chat above…' : 'Answering…') : firstLines(s.text)}</div>
          )}
          {s.note && s.status === 'done' && <div class="compare-note">{s.note}</div>}
        </div>
      ))}
      {run.diff?.status === 'done' && run.diff.summary && (
        <div class="compare-diff" role="note">
          <IconCompare size={12} />
          <span>{run.diff.summary}</span>
        </div>
      )}
      {!kept && (
        <div class="compare-actions">
          {done.map((s) => (
            <button key={s.key} type="button" class="btn small" onClick={() => act(run, 'keep', s.key)}>
              Keep {short(s.name)}'s
            </button>
          ))}
          <button type="button" class="btn small quiet" disabled={running} onClick={() => act(run, 'again')}>
            Ask both again
          </button>
        </div>
      )}
    </div>
  );
}

/** Two agents that edit, each in its own worktree; nothing reaches the project folder until one is kept. */
function AgentsCard({ run }: { run: CompareRun }) {
  const running = run.sides.some((s) => s.status === 'running');
  const kept = run.kept ? run.sides.find((s) => s.key === run.kept) : undefined;
  const closed = !!kept || run.discarded;
  return (
    <div class={`compare-card agents ${closed ? 'is-kept' : ''}`} data-run={run.id} role="group" aria-label={`Compared ${run.sides.length} agents`}>
      <div class="compare-ask">{run.question}</div>
      <div class="compare-head">
        <IconCompare size={13} />
        <span class="compare-title">Compared {run.sides.length} agents</span>
        <span class="compare-sub">each in its own worktree</span>
        <span class="spacer" />
        {running && (
          <button type="button" class="icon-btn compare-stop" title="Stop both agents" aria-label="Stop" onClick={() => act(run, 'stop')}>
            <IconStop size={11} />
          </button>
        )}
      </div>
      {run.sides.map((s) => (
        <div key={s.key} class={`compare-side ${s.status} ${run.kept === s.key ? 'kept' : ''}`} data-side={s.key}>
          <div class="compare-side-top">
            <span class="compare-name">{s.name}</span>
            <span class="compare-engine">{ENGINE_LABELS[s.engine]}</span>
            <span class="spacer" />
            <span class="compare-stats">{s.status === 'running' ? <span class="spinner small" /> : null}{stats(s)}</span>
          </div>
          {s.error ? (
            <div class="compare-text bad">{s.error}</div>
          ) : s.status === 'running' ? (
            <div class="compare-text">{s.worktree ? `Working in ${s.worktree.branch}…` : 'Making its worktree…'}</div>
          ) : (
            <div class="compare-files">
              <span class="compare-fact">
                <IconFile size={12} /> {s.files ?? 0} {(s.files ?? 0) === 1 ? 'file' : 'files'}
              </span>
              <Counts added={s.added ?? 0} removed={s.removed ?? 0} />
              <span class="spacer" />
              {!closed && (s.files ?? 0) > 0 && (
                <button type="button" class="btn small compare-review" onClick={() => act(run, 'review', s.key)}>
                  Review changes
                </button>
              )}
            </div>
          )}
          {s.status === 'done' && s.text && <div class="compare-note">{firstLines(s.text, 160)}</div>}
        </div>
      ))}
      {closed ? (
        <div class="compare-foot">{run.discarded ? 'Both worktrees were removed. Your folder is as it was.' : `Kept ${kept!.name}'s changes: merged into your folder; the other worktree was removed.`}</div>
      ) : (
        <>
          <div class="compare-actions">
            {run.sides.map((s, i) => (
              <button key={s.key} type="button" class={`btn small ${i === 0 ? 'primary' : ''}`} disabled={s.status !== 'done' || !(s.files ?? 0)} onClick={() => act(run, 'keep', s.key)}>
                {i === 0 ? `Keep ${short(s.name)}'s changes` : `Keep ${short(s.name)}'s`}
              </button>
            ))}
            <button type="button" class="btn small quiet" onClick={() => act(run, 'discard')}>
              Discard both
            </button>
          </div>
          <div class="compare-foot">Keeping one merges its worktree into your folder and removes the other. Nothing touches your folder until you choose. OpenHub does not run your tests: open each agent's session from History to see what it ran.</div>
        </>
      )}
    </div>
  );
}

/** Under a worktree session's finished turn: Merge, Open PR, Open folder, Discard. */
export function WorktreeDoneCard({ wt, title }: { wt: WorktreeInfo; title: string | undefined }) {
  const ch = wt.changes;
  if (!ch || ch.files === 0) return null;
  const sendAct = (action: 'merge' | 'pr' | 'open' | 'discard' | 'review') => send({ type: 'worktreeAction', engine: wt.engine, sessionId: wt.sessionId, action });
  const folder = wt.path.split(/[\\/]/).slice(-2).join('/');
  return (
    <div class="worktree-card" role="group" aria-label="Worktree session">
      <div class="compare-head">
        <IconBranch size={13} />
        <span class="compare-title">{title ? `${title} is done` : 'Done in the worktree'}</span>
        <span class="spacer" />
        <Counts added={ch.added} removed={ch.removed} />
        <span class="compare-sub">
          · {ch.files} {ch.files === 1 ? 'file' : 'files'}
        </span>
      </div>
      <div class="worktree-note">
        Worked in its own copy, <code>../{folder}</code>. Your folder and branch are untouched.
      </div>
      <div class="compare-actions">
        <button type="button" class="btn small primary" onClick={() => sendAct('merge')}>
          <IconMerge size={12} /> Merge into {wt.base}
        </button>
        <button type="button" class="btn small" onClick={() => sendAct('pr')}>
          Open PR
        </button>
        <button type="button" class="btn small" onClick={() => sendAct('open')}>
          Open folder
        </button>
        <button type="button" class="btn small" onClick={() => sendAct('review')}>
          Review
        </button>
        <button type="button" class="btn small quiet" onClick={() => sendAct('discard')}>
          Discard
        </button>
      </div>
    </div>
  );
}

/** The editor tab: the question, one column per model, and what to do with them. */
export function CompareTabView() {
  const [run, setRun] = useState<CompareRun | undefined>(undefined);
  const [marked, setMarked] = useState(false);
  // A layout effect, so the listener is there before main.tsx posts `ready`: the host answers `ready` with the run at once,
  // and a plain effect (after paint) could miss it, leaving the tab on "Waiting for the comparison…".
  useLayoutEffect(() => {
    const on = (e: MessageEvent) => {
      const m = e.data as { type?: string; run?: CompareRun };
      if (m?.type === 'compareTab' && m.run) setRun(m.run);
    };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, []);
  // Highlights: sentences each answer says that the others do not, worked out here, without a model.
  const distinct = useMemo(() => {
    const out = new Map<string, string[]>();
    if (!run || !marked) return out;
    for (const s of run.sides) out.set(s.key, distinctSentences(s.text ?? '', run.sides.filter((o) => o.key !== s.key).map((o) => o.text ?? '')));
    return out;
  }, [run, marked]);
  if (!run) return <div class="compare-tab empty">Waiting for the comparison…</div>;
  const verdict = compareVerdict(run.sides);
  const html = (s: CompareSide) => {
    let h = renderBlocks(s.text ?? '')
      .map((b) => b.html)
      .join('');
    for (const sentence of distinct.get(s.key) ?? []) {
      const esc = sentence.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      if (h.includes(esc)) h = h.replace(esc, `<mark class="compare-mark">${esc}</mark>`);
    }
    return h;
  };
  const diff = run.diff;
  return (
    <div class={`compare-tab cols-${run.sides.length}`}>
      <div class="compare-tab-head">
        <div class="compare-q">
          <span class="compare-q-label">Asked</span>
          <span class="compare-q-text">{run.question}</span>
        </div>
        <span class="spacer" />
        {run.kind === 'answers' && (
          <button
            type="button"
            class={`btn small ${marked ? 'on' : ''}`}
            disabled={run.sides.filter((s) => s.status === 'done').length < 2 || diff?.status === 'running'}
            onClick={() => {
              setMarked(true);
              if (!diff || diff.status === 'failed') act(run, 'diff');
            }}
          >
            {diff?.status === 'running' ? 'Comparing…' : 'Highlight differences'}
          </button>
        )}
        {run.kind === 'answers' && run.sides.length < 3 && (
          <button type="button" class="btn small" onClick={() => act(run, 'addModel')}>
            <IconPlus size={12} /> Add a model
          </button>
        )}
      </div>
      {diff && diff.status !== 'running' && (
        <div class={`compare-diff tab ${diff.status}`} role="note">
          {diff.status === 'failed' ? (
            <span>Could not compare the answers: {diff.error}</span>
          ) : (
            <>
              {diff.agree && (
                <span>
                  <b>Both:</b> {diff.agree}
                </span>
              )}
              {diff.differ && (
                <span>
                  <b>Differ:</b> {diff.differ}
                </span>
              )}
              {!diff.agree && !diff.differ && <span>{diff.summary}</span>}
              <span class="compare-diff-cost">
                {diff.model ? `by ${diff.model}` : ''}
                {diff.cost ? ` · ${costLabel(diff.cost)}` : ''}
              </span>
            </>
          )}
        </div>
      )}
      <div class="compare-cols">
        {run.sides.map((s) => (
          <section key={s.key} class={`compare-col ${s.status} ${run.kept === s.key ? 'kept' : ''}`} data-side={s.key} aria-label={s.name}>
            <header class="compare-col-head">
              <div class="compare-name">{s.name}</div>
              <div class="compare-engine">{modeLabel(s)}</div>
              <div class="compare-stats">
                {[stats(s), s.tokens ? `${(s.tokens / 1000).toFixed(1)}k tokens` : ''].filter(Boolean).join(' · ')}
              </div>
            </header>
            <div class="compare-col-body md">{s.error ? <p class="bad">{s.error}</p> : s.status === 'running' ? <p class="compare-wait">Answering…</p> : <div dangerouslySetInnerHTML={{ __html: html(s) }} />}</div>
            {s.note && <div class="compare-note">{s.note}</div>}
            <footer class="compare-col-foot">
              {run.kind === 'answers' ? (
                <button type="button" class="btn small primary" disabled={s.status !== 'done' || run.kept === s.key} onClick={() => act(run, 'keep', s.key)}>
                  {run.kept === s.key ? 'Kept' : `Continue with ${short(s.name)}`}
                </button>
              ) : (
                <button type="button" class="btn small" disabled={s.status !== 'done'} onClick={() => act(run, 'review', s.key)}>
                  Review changes
                </button>
              )}
              <button type="button" class="btn small quiet" disabled={!s.text} onClick={() => act(run, 'copy', s.key)}>
                <IconCopy size={12} /> Copy
              </button>
              <span class="spacer" />
              {!!s.readFiles && <span class="compare-engine">read {s.readFiles} files</span>}
            </footer>
          </section>
        ))}
      </div>
      <div class="compare-status" role="status">
        <span>OpenHub · comparing {run.sides.length} models</span>
        {verdict.total !== undefined && <span>Total {costLabel(verdict.total)}</span>}
        <span class="spacer" />
        <span>{[verdict.faster && `Faster: ${verdict.faster}`, verdict.cheaper && `Cheaper: ${verdict.cheaper}`, verdict.readMore && `Read more: ${verdict.readMore}`].filter(Boolean).join(' · ')}</span>
      </div>
    </div>
  );
}

/** The done card of the open session, when it works in a worktree and its turn is over. */
export function OpenWorktreeCard({ busy }: { busy: boolean }) {
  const [key, setKey] = useState(0);
  useEffect(() => {
    let last = [store.state.worktrees, store.state.sessionId, store.state.sessions] as const;
    return store.subscribe(() => {
      const now = [store.state.worktrees, store.state.sessionId, store.state.sessions] as const;
      if (now.some((x, i) => x !== last[i])) {
        last = now;
        setKey((k) => k + 1);
      }
    });
  }, []);
  void key;
  const s = store.state;
  const wt = s.sessionId ? s.worktrees.list.find((w) => w.engine === s.engine && w.sessionId === s.sessionId) : undefined;
  if (!wt || busy) return null;
  return <WorktreeDoneCard wt={wt} title={s.sessions.find((x) => x.id === s.sessionId)?.title} />;
}
