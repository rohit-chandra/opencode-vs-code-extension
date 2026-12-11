import { useEffect } from 'preact/hooks';
import type { ViewState } from '../../../src/shared/protocol';
import { folderName } from '../../../src/shared/projects';
import { ENGINE_LABELS } from '../../../src/shared/types';
import { relativeTime } from '../format';
import { IconChevron, IconClose, IconFolder, IconLink, IconLock, IconOpen } from '../icons';
import { send } from '../store';
import { MessageList } from './Messages';

/**
 * A session of another project, to read. The agent works on the files of the folder that is
 * open, so the session is not continued here: the view offers to open its folder (where it
 * continues) or to bring a condensed copy into the current chat.
 */
export function PeekView({ s, brand }: { s: ViewState; brand?: string }) {
  const { session, messages } = s.peek!;
  const name = folderName(session.directory ?? '') || 'its folder';
  const close = () => send({ type: 'peekClose' });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div class={`app has-messages no-avatar no-rewind peek ${brand ? 'branded' : ''}`} data-provider={brand}>
      <header class="topbar">
        <button type="button" class="icon-btn peek-back" title="Back to your session (Esc)" aria-label="Back to your session" onClick={close}>
          <IconChevron />
        </button>
        <span class="session-title peek-session" title={session.title}>
          {session.title}
        </span>
        <span class="spacer" />
        <button type="button" class="icon-btn" title="Close (Esc)" aria-label="Close" onClick={close}>
          <IconClose />
        </button>
      </header>
      <div class="body">
        <div class="peek-banner" role="note">
          <p class="peek-title">
            <IconFolder size={14} />
            From another project: {name}
          </p>
          <p>You can read it here. To continue it, open its folder: the agent works on the files of the folder that is open.</p>
          <p class="peek-path" title={session.directory}>
            {session.directory} · {ENGINE_LABELS[session.engine]}, {relativeTime(session.updatedAt)}
          </p>
          <div class="callout-actions">
            <button type="button" class="btn primary" onClick={() => send({ type: 'openSessionFolder', sessionId: session.id, engine: session.engine })}>
              <IconOpen size={13} /> Open {name}
            </button>
            <button type="button" class="btn" onClick={() => (send({ type: 'attachSession', sessionId: session.id, engine: session.engine }), close())}>
              <IconLink size={13} /> Use as context here
            </button>
          </div>
        </div>
        {messages.length > 0 ? <MessageList messages={messages} busy={false} canRetry={false} /> : <p class="empty-note">This session has no messages.</p>}
      </div>
      <div class="peek-composer" role="note">
        <IconLock size={13} />
        <span>Open {name} to continue this session</span>
      </div>
    </div>
  );
}
