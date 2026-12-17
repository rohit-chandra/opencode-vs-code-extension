import type { ShellRun } from '../../../src/shared/shell';
import { compact } from '../format';
import { IconCheck, IconClose, IconCopy, IconQuote, IconStop, IconWarn } from '../icons';
import { send, store } from '../store';
import { useEffect, useState } from 'preact/hooks';

function took(run: ShellRun): string {
  const ms = (run.endedAt ?? Date.now()) - run.startedAt;
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/**
 * A command the user ran with `!`: what it printed (repeats and the middle folded away), how it
 * ended, and what to do with the output. Nothing on it reaches the model until "Send to agent".
 */
export function ShellCard({ run }: { run: ShellRun }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  const running = run.status === 'running';
  const failed = run.status === 'failed';
  const outcome = running ? 'Running' : run.status === 'stopped' ? 'Stopped' : `exit ${run.exitCode ?? '?'}`;
  const text = run.preview.map((l) => l.text).join('\n');
  return (
    <div class={`shell-card ${run.status}`} role="group" aria-label={`Command ${run.command}`}>
      <div class="shell-head">
        <code class="shell-cmd">
          <span class="shell-bang" aria-hidden="true">
            !
          </span>
          {run.command}
        </code>
        <span class="shell-status" role="status">
          {running ? <span class="spinner" aria-hidden="true" /> : failed ? <IconClose size={12} /> : run.status === 'stopped' ? <IconWarn size={12} /> : <IconCheck size={12} />}
          <span>
            {outcome} · {took(run)}
            {run.lines > 0 ? ` · ${run.lines.toLocaleString()} ${run.lines === 1 ? 'line' : 'lines'}` : ''}
          </span>
        </span>
      </div>
      {run.preview.length > 0 ? (
        <div class="shell-out">
          {run.preview.map((l, i) => (
            <div key={i} class={`shell-line ${l.kind}`}>
              {l.text || ' '}
              {l.kind === 'error' && !running && (
                <button type="button" class="shell-quote" title="Quote this line in your next message" aria-label="Quote this line" onClick={() => store.setQuote(`${run.command}: ${l.text}`)}>
                  <IconQuote size={11} /> Quote
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        !running && <div class="shell-empty">It printed nothing.</div>
      )}
      <div class="shell-actions">
        {running ? (
          <button type="button" class="btn small" onClick={() => send({ type: 'shellStop', id: run.id })}>
            <IconStop size={10} /> Stop
          </button>
        ) : (
          <>
            <button
              type="button"
              class={`btn small ${run.sent ? 'quiet' : 'primary'}`}
              title={run.lines > 150 ? 'Adds a shortened copy to your next message: the first lines, every error with the lines around it, the last lines, and where the full log is.' : 'Adds the output to your next message.'}
              onClick={() => send({ type: 'shellSend', id: run.id })}
            >
              {run.sent ? 'Added to your message' : `Send to agent · ~${compact(run.tokens)} tokens`}
            </button>
            {run.logPath && (
              <button type="button" class="btn small quiet" title={run.logPath} onClick={() => send({ type: 'shellLog', id: run.id })}>
                {run.lines > run.preview.length ? `Show all ${run.lines.toLocaleString()} lines` : 'Open log'}
              </button>
            )}
          </>
        )}
        <button
          type="button"
          class="icon-btn shell-copy"
          aria-label={copied ? 'Copied' : 'Copy what is shown'}
          title={copied ? 'Copied' : 'Copy what is shown'}
          onClick={() => {
            send({ type: 'copy', text: `$ ${run.command}\n${text}` });
            setCopied(true);
          }}
        >
          {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
        </button>
      </div>
    </div>
  );
}
