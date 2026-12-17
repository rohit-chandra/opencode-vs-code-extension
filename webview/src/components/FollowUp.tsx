import { useEffect, useState } from 'preact/hooks';
import type { NextTask } from '../../../src/shared/followUp';
import { IconSpark } from '../icons';
import { send, store } from '../store';

/** The suggestion and whether a turn runs; re-renders only when those change, not with every streamed token. */
function useSuggestion(): { task: NextTask | undefined; idle: boolean; sessionId: string | undefined } {
  const pick = () => ({ task: store.state.suggestion, idle: store.state.activity === 'idle', sessionId: store.state.sessionId });
  const [v, setV] = useState(pick);
  useEffect(
    () =>
      store.subscribe(() => {
        const next = pick();
        if (next.task !== v.task || next.idle !== v.idle || next.sessionId !== v.sessionId) setV(next);
      }),
    [v],
  );
  return v;
}

/**
 * "Suggested next" under the answer of the turn it came from: one task the agent noticed but
 * left alone (see `src/shared/followUp.ts`). Never while a turn runs.
 */
export function SuggestedNextCard({ replyIds }: { replyIds: string[] }) {
  const { task, idle, sessionId } = useSuggestion();
  if (!task || !idle || task.sessionId !== sessionId || !replyIds.includes(task.afterId)) return null;
  return (
    <div class="next-card" role="group" aria-label="Suggested next task" data-next={task.id}>
      <span class="next-head">
        <IconSpark size={13} />
        Suggested next
      </span>
      <span class="next-text">{task.text}</span>
      <span class="next-actions">
        <button type="button" class="btn small primary" title="Start a new session with this task and a short summary of this one" onClick={() => send({ type: 'suggestion', id: task.id, action: 'new' })}>
          Start in new session
        </button>
        <button type="button" class="btn small" title="Send this task as your next message here" onClick={() => send({ type: 'suggestion', id: task.id, action: 'here' })}>
          Here
        </button>
        <span class="spacer" />
        <button type="button" class="btn small quiet" onClick={() => send({ type: 'suggestion', id: task.id, action: 'dismiss' })}>
          Dismiss
        </button>
      </span>
    </div>
  );
}
