import { useEffect, useRef, useState } from 'preact/hooks';
import { lineLabel, planLines, planText } from '../../../src/shared/plan';
import type { PlanDoc } from '../../../src/shared/plan';
import { IconClose, IconFile, IconList, IconPencil } from '../icons';
import { useStore } from '../hooks';
import { send } from '../store';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The plan's title: its first heading, or its first line. */
function planTitle(text: string): string {
  const lines = planLines(text).filter((l) => l.trim());
  const heading = lines.find((l) => /^#{1,3}\s/.test(l));
  return (heading ?? lines[0] ?? 'Plan').replace(/^#+\s*/, '').slice(0, 120);
}

/**
 * The plan in the chat: a card above the message box that says a plan waits, links to the
 * document, and approves it in one click. Gone once the plan is approved.
 */
export function PlanCard({ plan }: { plan: PlanDoc }) {
  if (plan.status === 'approved') return null;
  const revising = plan.status === 'revising';
  return (
    <div class={`request plan-card ${revising ? 'revising' : ''}`} role="group" aria-label="Plan">
      <div class="plan-card-head">
        <IconList size={13} />
        <span class="request-title">{revising ? 'The agent is revising the plan' : 'Plan waiting for you'}</span>
        {plan.revision > 1 && <span class="plan-card-rev">version {plan.revision}</span>}
      </div>
      <div class="plan-card-title">{planTitle(planText(plan))}</div>
      <div class="plan-card-meta">
        {planLines(planText(plan)).length} lines
        {plan.comments.length > 0 ? ` · ${plural(plan.comments.length, 'comment')}` : ''}
        {plan.edited !== undefined ? ' · edited by you' : ''}
      </div>
      <div class="request-actions">
        <button type="button" class="btn primary" onClick={() => send({ type: 'planOpen' })}>
          <IconFile size={12} /> Open plan
        </button>
        {!revising && (
          <button type="button" class="btn" onClick={() => send({ type: 'planApprove' })}>
            Approve and build
          </button>
        )}
        {revising && <span class="spinner" aria-label="Revising" />}
      </div>
    </div>
  );
}

/** A line of the plan, lightly styled the way Markdown reads: headings bold, a list item's number stands out. */
function PlanLine({ text }: { text: string }) {
  const heading = /^(#{1,6})\s+(.*)$/.exec(text);
  if (heading) return <span class={`plan-h plan-h${heading[1].length}`}>{heading[2]}</span>;
  const item = /^(\s*(?:\d+[.)]|[-*+])\s+)(.*)$/.exec(text);
  if (item) {
    // "1. Add toCents() in money.ts": the step's lead (up to a colon or " in ") stands out.
    const rest = item[2];
    const cut = rest.search(/:\s|\s(in|to|for|and)\s/);
    return (
      <span>
        <span class="plan-step">{item[1]}</span>
        {cut > 0 ? (
          <>
            <span class="plan-lead">{rest.slice(0, cut)}</span>
            {rest.slice(cut)}
          </>
        ) : (
          <span class="plan-lead">{rest}</span>
        )}
      </span>
    );
  }
  const bold = /^\*\*(.+)\*\*$/.exec(text.trim());
  if (bold) return <span class="plan-lead">{bold[1]}</span>;
  return <span>{text}</span>;
}

/** Lines picked for a comment: from a click on a number (Shift extends) or the text selection. */
type Pick = { line: number; endLine: number };

function selectedLines(): Pick | undefined {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return undefined;
  const lineOf = (n: Node | null): number | undefined => {
    const el = (n instanceof Element ? n : n?.parentElement)?.closest('[data-line]');
    return el ? Number(el.getAttribute('data-line')) : undefined;
  };
  const a = lineOf(sel.anchorNode);
  const b = lineOf(sel.focusNode);
  if (!a || !b) return undefined;
  return { line: Math.min(a, b), endLine: Math.max(a, b) };
}

/**
 * The plan as a document, in an editor tab of its own ("plan.md · <session>"): numbered lines,
 * comments in a column beside them, and the decision at the top. Click a line's number (or
 * select lines and press Ctrl+Shift+M) to comment; Send comments returns them to the agent,
 * which revises the plan; Approve and build lets it start.
 */
export function PlanDocument() {
  const s = useStore();
  const plan = s.plan;
  const [pick, setPick] = useState<Pick>();
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<string>();
  const box = useRef<HTMLTextAreaElement>(null);
  const waiting = plan?.status === 'waiting';

  useEffect(() => {
    document.title = plan ? `plan.md · ${plan.sessionTitle}` : 'plan.md';
  }, [plan?.sessionTitle]);
  // A new version of the plan: what was picked or being edited belonged to the old one.
  useEffect(() => {
    setPick(undefined);
    setEditing(undefined);
  }, [plan?.revision, plan?.sessionId]);
  useEffect(() => {
    if (pick) box.current?.focus();
  }, [pick?.line, pick?.endLine]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        const lines = selectedLines();
        if (!lines || !waiting) return;
        e.preventDefault();
        setPick(lines);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [waiting]);

  if (!plan)
    return (
      <div class="plan-doc empty">
        <p>No plan is waiting in the open session. When the agent proposes one (Claude Code plan mode, or opencode's plan agent), it shows here.</p>
      </div>
    );

  const text = planText(plan);
  const lines = planLines(text);
  const commented = new Set(plan.comments.flatMap((c) => Array.from({ length: (c.endLine ?? c.line) - c.line + 1 }, (_, i) => c.line + i)));
  const picked = (n: number) => !!pick && n >= pick.line && n <= pick.endLine;
  const addComment = () => {
    if (!pick || !draft.trim()) return;
    send({ type: 'planComment', line: pick.line, endLine: pick.endLine > pick.line ? pick.endLine : undefined, text: draft.trim() });
    setDraft('');
    setPick(undefined);
  };
  const clickNumber = (n: number, extend: boolean) => {
    if (!waiting || editing !== undefined) return;
    if (extend && pick) setPick({ line: Math.min(pick.line, n), endLine: Math.max(pick.endLine, n) });
    else setPick({ line: n, endLine: n });
  };
  const status =
    plan.status === 'waiting' ? 'plan waiting for you' : plan.status === 'revising' ? 'the agent is revising the plan' : 'plan approved, the agent is building';
  const canSend = plan.comments.length > 0 || plan.edited !== undefined;

  return (
    <div class="plan-doc" role="main" aria-label="Plan">
      <div class="plan-bar">
        <span class="plan-name">
          <IconFile size={13} /> plan.md · {plan.sessionTitle}
        </span>
        <span class="plan-actions">
          {plan.comments.length > 0 && <span class="plan-count">{plural(plan.comments.length, 'comment')}</span>}
          {waiting && editing === undefined && (
            <>
              <button type="button" class="btn primary" onClick={() => send({ type: 'planApprove' })}>
                Approve and build
              </button>
              <button type="button" class="btn" disabled={!canSend} title={canSend ? 'The agent revises the plan with your comments' : 'Comment on a line first: click its number'} onClick={() => send({ type: 'planSendComments' })}>
                Send comments
              </button>
              <button type="button" class="btn quiet" onClick={() => setEditing(text)}>
                <IconPencil size={12} /> Edit as text
              </button>
            </>
          )}
          {editing !== undefined && (
            <>
              <button
                type="button"
                class="btn primary"
                onClick={() => {
                  send({ type: 'planEdit', text: editing });
                  setEditing(undefined);
                }}
              >
                Save edit
              </button>
              <button type="button" class="btn quiet" onClick={() => setEditing(undefined)}>
                Cancel
              </button>
            </>
          )}
        </span>
      </div>
      <div class="plan-body">
        <div class="plan-text">
          <div class="plan-meta">
            {plan.source} · from the session “{plan.sessionTitle}”{plan.revision > 1 ? ` · version ${plan.revision}` : ''}
            {plan.edited !== undefined && editing === undefined && (
              <>
                {' · '}
                <span class="plan-edited">edited by you</span>{' '}
                {waiting && (
                  <button type="button" class="link" onClick={() => send({ type: 'planEdit', text: null })}>
                    Use the agent's version
                  </button>
                )}
              </>
            )}
          </div>
          {editing !== undefined ? (
            <textarea class="plan-editor" aria-label="Plan text" value={editing} onInput={(e) => setEditing((e.target as HTMLTextAreaElement).value)} spellcheck={false} />
          ) : (
            <div class="plan-lines">
              {lines.map((l, i) => {
                const n = i + 1;
                return (
                  <div key={n} class={`plan-row ${commented.has(n) ? 'commented' : ''} ${picked(n) ? 'picked' : ''}`} data-line={n}>
                    <button type="button" class="plan-num" disabled={!waiting} title={waiting ? `Comment on line ${n} (Shift+click to take in more lines)` : undefined} aria-label={`Comment on line ${n}`} onClick={(e) => clickNumber(n, e.shiftKey)}>
                      {n}
                    </button>
                    <span class="plan-line">
                      <PlanLine text={l} />
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <aside class="plan-comments" aria-label="Comments for the agent">
          <span class="plan-comments-title">Comments for the agent</span>
          {plan.comments.map((c) => (
            <div key={c.id} class="plan-comment">
              <span class="plan-comment-head">
                <span class="plan-avatar" aria-hidden="true">
                  You
                </span>
                <span class="plan-comment-ref">{lineLabel(c)}</span>
                {waiting && (
                  <button type="button" class="icon-btn plan-comment-remove" title="Remove this comment" aria-label={`Remove the comment on ${lineLabel(c)}`} onClick={() => send({ type: 'planCommentRemove', id: c.id })}>
                    <IconClose size={11} />
                  </button>
                )}
              </span>
              <span class="plan-comment-text">{c.text}</span>
            </div>
          ))}
          {pick && (
            <div class="plan-comment new">
              <span class="plan-comment-head">
                <span class="plan-comment-ref">{lineLabel({ line: pick.line, endLine: pick.endLine > pick.line ? pick.endLine : undefined })}</span>
              </span>
              <textarea
                ref={box}
                class="question-input plan-comment-box"
                rows={3}
                value={draft}
                placeholder="What should change here?"
                aria-label="Your comment"
                onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    addComment();
                  } else if (e.key === 'Escape') setPick(undefined);
                }}
              />
              <span class="request-actions">
                <button type="button" class="btn primary small" disabled={!draft.trim()} onClick={addComment}>
                  Add comment
                </button>
                <button type="button" class="btn quiet small" onClick={() => setPick(undefined)}>
                  Cancel
                </button>
              </span>
            </div>
          )}
          {waiting && !pick && <div class="plan-hint">Select a line and press Ctrl+Shift+M, or click its number, to comment</div>}
        </aside>
      </div>
      <div class="plan-status" role="status">
        <span>OpenHub · {status}</span>
        {waiting && <span class="plan-status-hint">Send comments → the agent revises the plan; Approve → it starts building</span>}
      </div>
    </div>
  );
}
