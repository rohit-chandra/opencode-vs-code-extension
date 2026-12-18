import type { ViewState } from '../../../src/shared/protocol';
import { formatDuration } from '../../../src/shared/subagents';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { AgentNode, AgentTurn } from '../../../src/shared/subagents';
import { lastOutputLine, recentOutput, statusElapsed } from '../../../src/shared/turnStatus';
import type { BackgroundTask, TurnStatus } from '../../../src/shared/turnStatus';
import { openAgentTranscript } from '../agentOpen';
import { IconAgent, IconHourglass, IconTerminal } from '../icons';
import { send } from '../store';
import { Sheet } from './Panels';
import '../styles/waiting.css';

/** Who goes on when the wait is over: "Claude" for Claude Code, "The agent" for every other engine. */
export const agentName = (engine: ViewState['engine']): string => (engine === 'claude-code' ? 'Claude' : 'The agent');

const commandsOf = (s: ViewState): BackgroundTask[] => s.background.tasks.filter((t) => t.kind !== 'agent');
/** Agents of the turn that still run. A background task that is an agent is one of these (same tool call). */
const runningAgents = (agents: AgentTurn): AgentNode[] => agents.agents.filter((a) => a.state === 'running');

/**
 * Under the last message while a turn only waits for a background command or its agents, in
 * place of the status line: what it waits for, how long, the command's last output, and that
 * nothing is needed from the user. Still, no spinner: nothing here is being computed.
 */
export function WaitingStrip({ s, status, agents, now, onDetails }: { s: ViewState; status: TurnStatus; agents: AgentTurn; now: number; onDetails: () => void }) {
  const commands = commandsOf(s);
  const first = commands[0];
  const line = first ? lastOutputLine(first) : undefined;
  const many = commands.length + runningAgents(agents).length > 1;
  const elapsed = statusElapsed(status, now);
  return (
    <section class={`waiting-strip ${status.kind}`} data-kind={status.kind} aria-label="Waiting for background work">
      <div class="wait-head">
        {status.kind === 'agents' ? <IconAgent size={14} class="wait-icon" /> : <IconHourglass size={14} class="wait-icon" />}
        <span class="wait-title" aria-live="polite">
          {status.text}
        </span>
        {/* The time ticks every second: it is not read out again each time. */}
        {elapsed && (
          <span class="wait-time" aria-hidden="true">
            · {elapsed}
          </span>
        )}
        <span class="spacer" />
        <button type="button" class="btn small quiet wait-details" aria-haspopup="dialog" onClick={onDetails}>
          Details
        </button>
      </div>
      {first && (
        <div class="wait-cmd" title={first.command ?? first.label}>
          <code>{first.command ?? first.label}</code>
          {commands.length > 1 && <span class="wait-more"> and {commands.length - 1} more</span>}
        </div>
      )}
      {first && line && (
        <div class="wait-last">
          Last output{first.outputAt ? ` ${formatDuration(Math.max(0, now - first.outputAt))} ago` : ''}: <span class="wait-line">{line}</span>
        </div>
      )}
      <div class="wait-note">
        {agentName(s.engine)} carries on when {many ? 'they finish' : 'it finishes'}. Nothing needed from you.
      </div>
    </section>
  );
}

/** "Details": everything the open turn has running in the background, one card each. */
export function BackgroundPanel({ s, agents, now, onClose }: { s: ViewState; agents: AgentTurn; now: number; onClose: () => void }) {
  const commands = commandsOf(s);
  const running = runningAgents(agents);
  // An agent the engine lists as a task but that has no step in the conversation yet.
  const calls = new Set(running.map((a) => a.callId));
  const unlisted = s.background.tasks.filter((t) => t.kind === 'agent' && !(t.callId && calls.has(t.callId)));
  const none = commands.length + running.length + unlisted.length === 0;
  return (
    <Sheet title="Running in the background" onClose={onClose}>
      {none && <p class="empty-note">Nothing is running in the background any more.</p>}
      <ul class="bg-list">
        {commands.map((t) => {
          const lines = recentOutput(t);
          // More was printed than is shown here: say so with a leading ellipsis.
          const more = t.outputMore || lines.length < (t.output ?? '').replace(/\n+$/, '').split('\n').length;
          return (
            <li class="bg-task" key={t.id} data-kind={t.kind}>
              <div class="bg-head">
                <IconTerminal size={13} />
                <span class="bg-label">{t.kind === 'monitor' ? `Monitor: ${t.label}` : t.label}</span>
                <span class="bg-time">{formatDuration(Math.max(0, now - t.startedAt))}</span>
              </div>
              {t.command && t.command !== t.label && <code class="bg-cmd">{t.command}</code>}
              {lines.length > 0 ? (
                <pre class="bg-output" aria-label="Recent output">
                  {(more ? '…\n' : '') + lines.join('\n')}
                </pre>
              ) : (
                <p class="bg-quiet">{t.output === undefined ? `${ENGINE_LABELS[s.engine]} has not reported any output of this task.` : 'It has not printed anything yet.'}</p>
              )}
              <div class="bg-actions">
                {t.outputAt && lines.length > 0 && <span class="bg-when">Last output {formatDuration(Math.max(0, now - t.outputAt))} ago</span>}
                <span class="spacer" />
                {(t.outputPath || t.output !== undefined) && (
                  <button type="button" class="btn small" onClick={() => send({ type: 'backgroundOutput', taskId: t.id })}>
                    Open full output
                  </button>
                )}
                {t.canStop && (
                  <button type="button" class="btn small bg-stop" title="Stops this task only. The turn and its other tasks go on." onClick={() => send({ type: 'backgroundStop', taskId: t.id })}>
                    Stop this task
                  </button>
                )}
              </div>
            </li>
          );
        })}
        {running.map((a) => (
          <li class="bg-task" key={a.id} data-kind="agent">
            <div class="bg-head">
              <IconAgent size={13} />
              <span class="bg-label">{a.label}</span>
              {a.startedAt && <span class="bg-time">{formatDuration(Math.max(0, now - a.startedAt))}</span>}
            </div>
            <p class="bg-step">{a.activity ? `Now: ${a.activity}` : a.toolCount ? `${a.toolCount} ${a.toolCount === 1 ? 'step' : 'steps'} so far` : 'Working'}</p>
            <div class="bg-actions">
              <span class="spacer" />
              <button type="button" class="btn small" onClick={() => openAgentTranscript(a.id)}>
                Open in agent map
              </button>
            </div>
          </li>
        ))}
        {unlisted.map((t) => (
          <li class="bg-task" key={t.id} data-kind="agent">
            <div class="bg-head">
              <IconAgent size={13} />
              <span class="bg-label">{t.label}</span>
              <span class="bg-time">{formatDuration(Math.max(0, now - t.startedAt))}</span>
            </div>
            <p class="bg-step">Working</p>
          </li>
        ))}
      </ul>
      {!none && <p class="bg-foot">Stop (Esc) ends the turn and everything listed here.</p>}
    </Sheet>
  );
}
