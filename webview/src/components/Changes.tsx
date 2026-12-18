import { useEffect, useState } from 'preact/hooks';
import type { FileChange, ReviewMark, SessionFileChange, TurnChanges } from '../../../src/shared/changes';
import { splitPath, totals } from '../../../src/shared/changes';
import type { ViewState } from '../../../src/shared/protocol';
import { IconCheck, IconChevron, IconFile, IconPencil, IconRewind, IconTrash } from '../icons';
import { send, store } from '../store';
import { Sheet } from './Panels';

/** The changes of the open session; re-renders only when they change, not with every streamed token. */
function useChanges(): ViewState['changes'] {
  const [changes, setChanges] = useState(store.state.changes);
  useEffect(
    () =>
      store.subscribe(() => {
        if (store.state.changes !== changes) setChanges(store.state.changes);
      }),
    [changes],
  );
  return changes;
}

/** The user's message that started the turn whose first reply is `replyId`. */
function turnOf(replyId: string): string | undefined {
  const list = store.state.messages;
  let i = list.findIndex((m) => m.id === replyId);
  while (--i >= 0) if (list[i].role === 'user') return list[i].id;
  return undefined;
}

/** "+42 −7" */
export function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span class="change-counts" aria-label={`${added} lines added, ${removed} removed`}>
      <span class="add">+{added}</span> <span class="del">−{removed}</span>
    </span>
  );
}

function StatusIcon({ f }: { f: FileChange }) {
  const label = f.status === 'A' ? 'New file' : f.status === 'D' ? 'Deleted' : f.status === 'R' ? `Renamed from ${f.oldPath}` : 'Changed';
  return (
    <span class={`change-icon ${f.status}`} role="img" aria-label={label} title={label}>
      {f.status === 'A' ? <IconFile size={13} /> : f.status === 'D' ? <IconTrash size={13} /> : <IconPencil size={13} />}
    </span>
  );
}

function Mark({ mark }: { mark: ReviewMark | undefined }) {
  if (!mark) return null;
  return <span class={`change-mark ${mark}`}>{mark === 'kept' ? 'kept' : 'undone'}</span>;
}

function FileName({ f }: { f: FileChange }) {
  const { name, dir } = splitPath(f.path);
  return (
    <span class="change-name" title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
      <span class={f.status === 'D' ? 'gone' : ''}>{name}</span>
      {dir && <span class="change-dir"> {dir}</span>}
    </span>
  );
}

/** "Undo 3 files?" before anything is put back (the session sheet). */
function ConfirmUndo({ files, onYes, onNo }: { files: FileChange[]; onYes: () => void; onNo: () => void }) {
  const names = files.map((f) => splitPath(f.path).name);
  return (
    <div class="change-confirm" role="alertdialog" aria-label="Undo the changes">
      <span>
        Put back {files.length === 1 ? names[0] : `${files.length} files`} as before the agent changed {files.length === 1 ? 'it' : 'them'}? {files.length > 1 && <span class="change-confirm-list">{names.slice(0, 6).join(', ') + (names.length > 6 ? `, and ${names.length - 6} more` : '')}. </span>}
        Your own later edits stay.
      </span>
      <span class="change-confirm-actions">
        <button type="button" class="btn small primary" onClick={onYes}>
          Undo {files.length === 1 ? 'file' : 'all'}
        </button>
        <button type="button" class="btn small quiet" onClick={onNo}>
          Cancel
        </button>
      </span>
    </div>
  );
}

/** A changed file in the card or the sheet: click opens the diff; Keep and Undo are always there. */
function FileRow({ f, turnId, mark, open, sub }: { f: FileChange; turnId?: string; mark?: ReviewMark; open: boolean; sub?: string }) {
  const { name } = splitPath(f.path);
  return (
    <li class={`row change-row ${open ? 'active' : ''} ${mark ? `decided ${mark}` : ''}`}>
      <StatusIcon f={f} />
      <button type="button" class="row-main change-open" title={`Open ${f.path} as a diff`} onClick={() => send({ type: 'reviewChanges', turnId, path: f.path })}>
        <FileName f={f} />
        {sub && <span class="row-sub">{sub}</span>}
      </button>
      {open && <span class="change-mark open">open</span>}
      {f.binary ? <span class="change-dir">binary</span> : <Counts added={f.added} removed={f.removed} />}
      <Mark mark={mark} />
      <span class="row-actions change-row-actions">
        {mark !== 'kept' && (
          <button type="button" class="icon-btn change-keep" title={`Keep ${name}`} aria-label={`Keep ${f.path}`} onClick={() => send({ type: 'keepChanges', turnId, paths: [f.path] })}>
            <IconCheck size={13} />
          </button>
        )}
        {mark !== 'undone' && (
          <button type="button" class="icon-btn change-undo" title={`Undo ${name}: put it back as it was`} aria-label={`Undo ${f.path}`} onClick={() => send({ type: 'undoChanges', turnId, paths: [f.path] })}>
            <IconRewind size={13} />
          </button>
        )}
      </span>
    </li>
  );
}

/** Whether each turn's card is open, by turn: kept while the view lives, so a re-render does not fold it again. */
const cardOpen = new Map<string, boolean>();

/** "3 files", "1 file" */
const filesWord = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

/** The quiet line of a turn whose files are all decided: "Kept 16 files", "Undid 16 files", "Kept 12 · undid 4". */
export function decidedTitle(kept: number, undone: number): string {
  if (undone === 0) return `Kept ${filesWord(kept)}`;
  if (kept === 0) return `Undid ${filesWord(undone)}`;
  return `Kept ${kept} · undid ${undone}`;
}

/**
 * Under a finished turn's answer: the files it changed, folded to one line ("Changed 16 files",
 * Keep all, Review) that opens the list. Once every file is kept or undone it is a quiet line.
 */
export function TurnChangesCard({ replyId, userId }: { replyId: string; userId?: string }) {
  const changes = useChanges();
  const [, rerender] = useState(0);
  const [confirming, setConfirming] = useState(false);
  if (changes.turns.length === 0) return null;
  const turnId = userId ?? turnOf(replyId);
  const turn = turnId ? changes.turns.find((t) => t.turnId === turnId) : undefined;
  if (!turn || turn.files.length === 0) return null;
  const newest = changes.turns[changes.turns.length - 1] === turn;
  const sum = totals(turn.files);
  const count = turn.files.length;
  const left = turn.files.filter((f) => !turn.review[f.path]);
  const undoable = turn.files.filter((f) => turn.review[f.path] !== 'undone');
  const kept = turn.files.filter((f) => turn.review[f.path] === 'kept').length;
  const done = left.length === 0;
  const expanded = cardOpen.get(turn.turnId) ?? (store.state.changesCardOpen && newest && !done);
  const setOpen = (v: boolean) => {
    cardOpen.set(turn.turnId, v);
    if (!v) setConfirming(false);
    rerender((n) => n + 1);
  };
  const undoAll = () => {
    setConfirming(false);
    send({ type: 'undoChanges', turnId: turn.turnId });
  };
  return (
    <div class={`change-card ${done ? 'done' : ''} ${expanded ? 'open' : ''}`} data-turn-changes={turn.turnId}>
      <div class="change-head">
        <button type="button" class="change-toggle" aria-expanded={expanded} title={expanded ? 'Fold the list of changed files' : `Show the ${filesWord(count)}`} onClick={() => setOpen(!expanded)}>
          <IconChevron size={12} class="change-chev" />
          {done ? (
            <>
              <span class={`change-done-icon ${kept ? 'kept' : 'undone'}`} aria-hidden="true">
                {kept ? <IconCheck size={13} /> : <IconRewind size={13} />}
              </span>
              <span class="change-title">{decidedTitle(kept, count - kept)}</span>
            </>
          ) : (
            <span class="change-title">
              <span class="change-verb">Changed </span>
              {filesWord(count)}
            </span>
          )}
          <Counts {...sum} />
          {!done && left.length < count && <span class="change-left">· {left.length} to review</span>}
        </button>
        {!done && (
          <span class="change-head-actions">
            <button type="button" class="btn small change-keep-all" onClick={() => (setOpen(false), send({ type: 'keepChanges', turnId: turn.turnId, paths: left.map((f) => f.path) }))}>
              Keep all
            </button>
            <button type="button" class="btn small primary change-review" onClick={() => send({ type: 'reviewChanges', turnId: turn.turnId })}>
              Review
            </button>
          </span>
        )}
      </div>
      {expanded && (
        <>
          <ul class="list change-list">
            {turn.files.map((f) => (
              <FileRow key={f.path} f={f} turnId={turn.turnId} mark={turn.review[f.path]} open={changes.reviewing?.turnId === turn.turnId && changes.reviewing.path === f.path} />
            ))}
          </ul>
          <div class={`change-foot ${confirming ? 'confirming' : ''}`} role={confirming ? 'alertdialog' : undefined} aria-label={confirming ? 'Undo the changes' : undefined}>
            {confirming ? (
              <>
                <span class="change-foot-text">
                  {undoable.length === 1 ? `Undo ${splitPath(undoable[0].path).name}? It goes back as it was before this turn.` : `Undo all ${undoable.length} files? They go back as they were before this turn.`}
                </span>
                <button type="button" class="btn small" onClick={() => setConfirming(false)}>
                  Cancel
                </button>
                <button type="button" class="btn small danger change-undo-yes" onClick={undoAll}>
                  {undoable.length === 1 ? 'Undo' : 'Undo all'}
                </button>
              </>
            ) : (
              <>
                <span class="change-foot-text muted">Keep only marks a file as reviewed. Nothing is committed.</span>
                {undoable.length > 0 && (
                  <button type="button" class="change-undo-all" onClick={() => setConfirming(true)}>
                    Undo all…
                  </button>
                )}
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

type Scope = 'session' | 'last' | 'review';

/** "Turns 2 and 4", from the user's messages of the session. */
function turnsLabel(s: ViewState, ids: string[]): string {
  const users = s.messages.filter((m) => m.role === 'user' && !m.id.startsWith('local_')).map((m) => m.id);
  const nums = ids.map((id) => users.indexOf(id) + 1).filter((n) => n > 0);
  if (nums.length === 0) return ids.length === 1 ? 'One turn' : `${ids.length} turns`;
  if (nums.length === 1) return `Turn ${nums[0]}`;
  return `Turns ${nums.slice(0, -1).join(', ')} and ${nums[nums.length - 1]}`;
}

/** Every file the agent changed in the session, with what the review made of it. */
export function ChangesPanel({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const [scope, setScope] = useState<Scope>('session');
  const [confirming, setConfirming] = useState(false);
  const c = s.changes;
  const last: TurnChanges | undefined = c.turns[c.turns.length - 1];
  const todo = c.session.filter((f) => !f.review);
  const files: (FileChange & Partial<SessionFileChange>)[] = scope === 'last' ? (last?.files ?? []) : scope === 'review' ? todo : c.session;
  const turnId = scope === 'last' ? last?.turnId : undefined;
  const markOf = (f: FileChange & Partial<SessionFileChange>) => (scope === 'last' ? last?.review[f.path] : f.review);
  const pending = files.filter((f) => !markOf(f));
  const undoable = files.filter((f) => markOf(f) !== 'undone');
  const sum = totals(files);
  const reviewing = c.reviewing;
  return (
    <Sheet title="Session changes" onClose={onClose}>
      <div class="segmented" role="tablist" aria-label="Which changes">
        <button type="button" role="tab" aria-selected={scope === 'session'} class={scope === 'session' ? 'on sheet-focus' : 'sheet-focus'} onClick={() => setScope('session')}>
          Whole session
        </button>
        <button type="button" role="tab" aria-selected={scope === 'last'} class={scope === 'last' ? 'on' : ''} onClick={() => setScope('last')}>
          Last turn
        </button>
        <button type="button" role="tab" aria-selected={scope === 'review'} class={scope === 'review' ? 'on' : ''} onClick={() => setScope('review')}>
          To review{todo.length ? ` · ${todo.length}` : ''}
        </button>
      </div>
      {c.session.length === 0 ? (
        <p class="empty-note">The agent has not changed any files in this session yet. When a turn changes files, they show up here and under the turn's answer.</p>
      ) : (
        <>
          <div class="change-summary">
            <span>{scope === 'last' ? `${files.length} ${files.length === 1 ? 'file' : 'files'} in the last turn` : scope === 'review' ? `${files.length} ${files.length === 1 ? 'file' : 'files'} to review` : `${files.length} ${files.length === 1 ? 'file' : 'files'} in ${c.turns.length} ${c.turns.length === 1 ? 'turn' : 'turns'}`}</span>
            <Counts {...sum} />
          </div>
          {files.length === 0 && <p class="empty-note">Every changed file has been kept or undone.</p>}
          <ul class="list change-list">
            {files.map((f) => (
              <FileRow key={f.path} f={f} turnId={turnId} mark={markOf(f)} open={!!reviewing && reviewing.turnId === turnId && reviewing.path === f.path} sub={scope === 'last' ? undefined : [f.turns ? turnsLabel(s, f.turns) : '', f.status === 'R' && f.oldPath ? `renamed from ${f.oldPath}` : ''].filter(Boolean).join(' · ')} />
            ))}
          </ul>
          {confirming && <ConfirmUndo files={undoable} onNo={() => setConfirming(false)} onYes={() => (setConfirming(false), send({ type: 'undoChanges', turnId, paths: undoable.map((f) => f.path) }))} />}
          <div class="change-actions">
            {pending.length > 0 && (
              <button type="button" class="btn primary" onClick={() => send({ type: 'reviewChanges', turnId, path: pending[0].path })}>
                Review {pending.length} {pending.length === 1 ? 'file' : 'files'}
              </button>
            )}
            {pending.length > 0 && (
              <button type="button" class="btn" onClick={() => send({ type: 'keepChanges', turnId, paths: pending.map((f) => f.path) })}>
                Keep all
              </button>
            )}
            {undoable.length > 0 && (
              <button type="button" class="btn" onClick={() => setConfirming(true)}>
                Undo all…
              </button>
            )}
          </div>
        </>
      )}
      <p class="sheet-foot">Kept only marks a file as reviewed; nothing is committed. Undo puts a file back as it was before the agent changed it and keeps your own later edits. Also: OpenHub: Review Session Changes.</p>
    </Sheet>
  );
}
