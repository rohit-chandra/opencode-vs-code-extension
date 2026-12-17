import { useEffect, useState } from 'preact/hooks';
import { keepsPartialTurn, markKey, stoppedLine, stoppedTime } from '../../../src/shared/sessionStates';
import type { SessionMark } from '../../../src/shared/sessionStates';
import { IconAsked, IconResume } from '../sessionIcons';
import { send, store } from '../store';
import '../styles/sessions.css';

/** The open session's mark; re-renders only when it changes, not with every streamed token. */
function useOpenMark(): SessionMark | undefined {
  const pick = () => (store.state.sessionId ? store.state.sessionMarks?.[markKey(store.state.engine, store.state.sessionId)] : undefined);
  const [mark, setMark] = useState(pick);
  useEffect(
    () =>
      store.subscribe(() => {
        const next = pick();
        if (next !== mark) setMark(next);
      }),
    [mark],
  );
  return mark;
}

/** Whether the open session's last turn was cut off by a reload (its card replaces the Retry row). */
export function openStopped(): boolean {
  const s = store.state;
  return !!s.sessionId && !!s.sessionMarks?.[markKey(s.engine, s.sessionId)]?.stopped;
}

/** "Asked you a question" next to the footer icons of the reply that asked it. */
export function AskedPill({ replyId }: { replyId: string }) {
  const mark = useOpenMark();
  if (!mark?.asked || (mark.asked.messageId && mark.asked.messageId !== replyId)) return null;
  return (
    <span class="asked-pill" title="This reply ends by asking you something. Answering clears it; it counts under Needs you until then.">
      <IconAsked size={11} />
      Asked you a question
    </span>
  );
}

/**
 * The card at the end of a conversation whose turn VS Code's reload cut off. Engines that keep
 * the half-finished turn in their own history can continue it; the others can only start over.
 */
export function ResumeCard({ busy }: { busy: boolean }) {
  const mark = useOpenMark();
  const stopped = mark?.stopped;
  if (!stopped || busy) return null;
  const engine = store.state.engine;
  const keeps = keepsPartialTurn(engine);
  return (
    <section class="resume-card" aria-label="Reply cut off by a reload">
      <div class="resume-head">
        <IconResume size={14} />
        <span>Stopped when VS Code reloaded at {stoppedTime(stopped.at)}</span>
      </div>
      <div class="resume-line">{stoppedLine(engine, stopped.files)}</div>
      <div class="resume-actions">
        {keeps ? (
          <>
            <button type="button" class="btn primary small" title="Ask the agent to pick up where it stopped" onClick={() => send({ type: 'resumeTurn', action: 'continue' })}>
              Continue
            </button>
            <button type="button" class="btn small" title="Send your last message again" onClick={() => send({ type: 'resumeTurn', action: 'retry' })}>
              Try again from start
            </button>
          </>
        ) : (
          <button type="button" class="btn primary small" title="Send your last message again" onClick={() => send({ type: 'resumeTurn', action: 'retry' })}>
            Try again
          </button>
        )}
        <button type="button" class="btn small" onClick={() => send({ type: 'resumeTurn', action: 'dismiss' })}>
          Dismiss
        </button>
      </div>
      {keeps && <div class="resume-note">A step that was cut off may run again.</div>}
    </section>
  );
}
