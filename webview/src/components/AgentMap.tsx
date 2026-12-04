import { useEffect, useState } from 'preact/hooks';
import type { ViewState } from '../../../src/shared/protocol';
import { agentElapsed, formatDuration } from '../../../src/shared/subagents';
import type { AgentNode, AgentState, AgentTurn } from '../../../src/shared/subagents';
import { compact, contextAfter } from '../format';
import { useTick } from '../hooks';
import { IconCheck, IconClose } from '../icons';
import { Sheet } from './Panels';

const STATE_WORD: Record<AgentState, string> = { running: 'Running', completed: 'Done', error: 'Failed', stopped: 'Stopped' };

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** `3m 31s · 90.8k tokens`: what is known of an agent's time and size, or its state when nothing is. */
function agentMeta(a: AgentNode, now: number): string {
  const elapsed = agentElapsed(a, now);
  const bits = [elapsed !== undefined ? formatDuration(elapsed) : '', a.tokens ? `${compact(a.tokens)} tokens` : a.toolCount ? plural(a.toolCount, 'tool call') : ''].filter(Boolean);
  if (a.state === 'error' || a.state === 'stopped') bits.unshift(STATE_WORD[a.state]);
  return bits.join(' · ') || STATE_WORD[a.state];
}

/** The sub-agents of the reply, always in view while there are any; opens the agent map. */
export function AgentsPill({ turn, onOpen }: { turn: AgentTurn; onOpen: () => void }) {
  const total = turn.agents.length;
  if (!total) return null;
  const shown = turn.running || total;
  const label = turn.running
    ? `${turn.running} of ${plural(total, 'sub-agent')} running. Click to see what each one is doing.`
    : `${plural(total, 'sub-agent')} worked on this reply. Click to see what each one did.`;
  return (
    <button type="button" class={`pill agents-pill ${turn.running ? 'running' : ''}`} title={label} aria-label={label} aria-haspopup="dialog" onClick={onOpen}>
      <span class={`agent-dot ${turn.running ? 'running' : 'completed'}`} aria-hidden="true" />
      <span class="pill-text">
        {shown}
        <span class="agents-word"> {shown === 1 ? 'agent' : 'agents'}</span>
      </span>
    </button>
  );
}

/** Tokens in the main conversation's context, from its latest reply that says. */
function mainContext(s: ViewState): number | undefined {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m.role !== 'assistant' || !m.usage) continue;
    return contextAfter(m, s.engine);
  }
  return undefined;
}

/**
 * Who is working on the reply: the conversation on the left, each sub-agent it started on
 * the right, with what the agent is for, how long it has run and how large its context is.
 * Clicking an agent shows its task, its tool calls and its report.
 */
export function AgentMapPanel({ s, turn, onClose }: { s: ViewState; turn: AgentTurn; onClose: () => void }) {
  const [picked, setPicked] = useState<string>();
  // Elapsed times count up while something runs; nothing ticks once all agents are done.
  useTick(turn.running > 0, 1000);
  // The conversation moved on (new message, another session): there is nothing left to show.
  useEffect(() => {
    if (!turn.agents.length) onClose();
  }, [turn.agents.length]);
  const now = Date.now();
  const busy = s.activity !== 'idle';
  const title = s.sessions.find((x) => x.id === s.sessionId)?.title ?? 'This conversation';
  const context = mainContext(s);
  const selected = turn.agents.find((a) => a.id === picked) ?? (turn.agents.length === 1 ? turn.agents[0] : undefined);
  const done = turn.agents.length - turn.running;
  return (
    <Sheet title="Agent map" onClose={onClose}>
      <p class="sheet-lede agent-summary">
        {plural(turn.agents.length, 'agent')}
        {turn.running > 0 && done > 0 ? ` · ${turn.running} running, ${done} finished` : turn.running > 0 ? ' · all running' : ''}
        {turn.agents.length > 1 ? ' · click an agent for details' : ''}
      </p>
      <div class="agent-map">
        <div class={`agent-node agent-root ${busy ? 'running' : 'completed'}`}>
          <span class={`agent-dot ${busy ? 'running' : 'completed'}`} role="img" aria-label={busy ? 'Working' : 'Idle'} />
          <span class="agent-text">
            <span class="agent-name">{title}</span>
            <span class="agent-meta">{[s.model?.modelId, context ? `${compact(context)} tokens in context` : ''].filter(Boolean).join(' · ') || 'Main conversation'}</span>
          </span>
        </div>
        <ul class="agent-branches" aria-label="Sub-agents">
          {turn.agents.map((a) => (
            <li key={a.id}>
              <button type="button" class={`agent-node ${a.state} ${selected?.id === a.id ? 'selected' : ''}`} aria-pressed={selected?.id === a.id} title={a.activity ?? a.label} onClick={() => setPicked(a.id)}>
                <span class={`agent-dot ${a.state}`} role="img" aria-label={STATE_WORD[a.state]} />
                <span class="agent-text">
                  <span class="agent-name">{a.label}</span>
                  <span class="agent-meta">{agentMeta(a, now)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      {selected ? <AgentDetails agent={selected} now={now} onClose={onClose} /> : <p class="empty-note agent-hint">Click an agent to see its task, its tool calls and what it reported.</p>}
    </Sheet>
  );
}

function AgentDetails({ agent, now, onClose }: { agent: AgentNode; now: number; onClose: () => void }) {
  const elapsed = agentElapsed(agent, now);
  const showInChat = () => {
    onClose();
    // After the sheet is gone: find the call that started the agent in the conversation.
    requestAnimationFrame(() => {
      const card = [...document.querySelectorAll<HTMLElement>('[data-part]')].find((el) => el.dataset.part === agent.id);
      card?.scrollIntoView({ block: 'center' });
      card?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    });
  };
  const facts: [string, string][] = [];
  if (elapsed !== undefined) facts.push([agent.state === 'running' ? 'Running for' : 'Ran for', formatDuration(elapsed)]);
  if (agent.tokens) facts.push(['Context', `${agent.tokens.toLocaleString()} tokens`]);
  if (agent.toolCount) facts.push(['Tool calls', String(agent.toolCount)]);
  if (agent.model) facts.push(['Model', agent.model]);
  return (
    <section class={`agent-detail ${agent.state}`} aria-label={`Agent: ${agent.label}`}>
      <div class="agent-detail-head">
        <span class={`agent-dot ${agent.state}`} aria-hidden="true" />
        <h3>{agent.label}</h3>
        {agent.type && <span class="agent-type">{agent.type}</span>}
        <span class={`agent-state ${agent.state}`}>{STATE_WORD[agent.state]}</span>
      </div>
      {facts.length > 0 && (
        <dl class="agent-facts">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {agent.activity && (
        <p class="agent-now">
          <span class="spinner" /> {agent.activity}
        </p>
      )}
      {agent.state === 'stopped' && <p class="agent-note">The reply ended while this agent was still running.</p>}
      {agent.prompt && (
        <>
          <div class="fold-label">Task</div>
          <pre class="tool-io agent-long">{agent.prompt}</pre>
        </>
      )}
      {agent.tools.length > 0 && (
        <>
          <div class="fold-label">Tool calls{agent.toolCount > agent.tools.length ? ` (latest ${agent.tools.length} of ${agent.toolCount})` : ''}</div>
          <ul class="agent-tools">
            {agent.tools.map((t, i) => (
              <li key={i}>
                <span class={`tool-state ${t.status}`} role="img" aria-label={t.status}>
                  {t.status === 'running' || t.status === 'pending' ? <span class="spinner" /> : t.status === 'error' ? <IconClose size={12} /> : <IconCheck size={12} />}
                </span>
                <span class="tool-name">{t.tool}</span>
                {t.title && <span class="tool-title">{t.title}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {agent.error && (
        <>
          <div class="fold-label">Error</div>
          <pre class="tool-io error agent-long">{agent.error}</pre>
        </>
      )}
      {agent.result && (
        <>
          <div class="fold-label">Report</div>
          <pre class="tool-io agent-long">{agent.result}</pre>
        </>
      )}
      <div class="agent-actions">
        <button type="button" class="btn small" onClick={showInChat}>
          Show in chat
        </button>
      </div>
    </section>
  );
}
