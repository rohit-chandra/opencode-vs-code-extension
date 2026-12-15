import { useEffect, useState } from 'preact/hooks';
import { OPEN_AGENTS, takeWantedAgent } from '../agentOpen';
import type { ViewState } from '../../../src/shared/protocol';
import { agentElapsed, agentRows, agentStepsInReply, agentTranscript, formatDuration } from '../../../src/shared/subagents';
import type { ChatMessage } from '../../../src/shared/types';
import type { AgentNode, AgentState, AgentTurn } from '../../../src/shared/subagents';
import { compact, contextAfter } from '../format';
import { useTick } from '../hooks';
import { IconCheck, IconClose, IconCopy } from '../icons';
import { send, store } from '../store';
import { PartList } from './Messages';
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
 * An agent that another agent started hangs under that agent. Clicking an agent shows the
 * prompt it was given, its tool calls and its report.
 */

/** Deeper levels are not indented further: a side bar has no room for it. */
const MAX_INDENT = 4;
export function AgentMapPanel({ s, turn, onClose }: { s: ViewState; turn: AgentTurn; onClose: () => void }) {
  const [picked, setPicked] = useState<string>();
  /** The agent whose transcript is open in place of the map. */
  const [reading, setReading] = useState<string | undefined>(takeWantedAgent);
  // Asked for again while the map is already open.
  useEffect(() => {
    const on = () => {
      const id = takeWantedAgent();
      if (id) setReading(id);
    };
    window.addEventListener(OPEN_AGENTS, on);
    return () => window.removeEventListener(OPEN_AGENTS, on);
  }, []);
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
  const read = turn.agents.find((a) => a.id === reading);
  if (read) {
    return (
      <AgentTranscriptView
        key={read.id}
        s={s}
        agent={read}
        parent={turn.agents.find((a) => a.id === read.parentId)}
        now={now}
        onBack={() => {
          setPicked(read.id);
          setReading(undefined);
        }}
        onClose={onClose}
      />
    );
  }
  const rows = agentRows(turn.agents);
  const nested = rows.some((r) => r.depth > 0);
  return (
    <Sheet title="Agent map" onClose={onClose}>
      <p class="sheet-lede agent-summary">
        {plural(turn.agents.length, 'agent')}
        {turn.running > 0 && done > 0 ? ` · ${turn.running} running, ${done} finished` : turn.running > 0 ? ' · all running' : ''}
        {turn.agents.length > 1 ? ' · click an agent for details' : ''}
      </p>
      <div class={`agent-map ${nested ? 'nested' : ''}`}>
        <div class={`agent-node agent-root ${busy ? 'running' : 'completed'}`}>
          <span class={`agent-dot ${busy ? 'running' : 'completed'}`} role="img" aria-label={busy ? 'Working' : 'Idle'} />
          <span class="agent-text">
            <span class="agent-name">{title}</span>
            <span class="agent-meta">{[s.model?.modelId, context ? `${compact(context)} tokens in context` : ''].filter(Boolean).join(' · ') || 'Main conversation'}</span>
          </span>
        </div>
        <ul class="agent-branches" aria-label="Sub-agents">
          {rows.map(({ agent: a, depth, first, last, rails }) => (
            <li key={a.id} class={`${first ? 'first' : ''} ${last ? 'last' : ''} ${depth ? 'child' : ''}`} style={{ '--depth': Math.min(depth, MAX_INDENT) }} data-depth={depth}>
              {rails.filter((level) => level < MAX_INDENT).map((level) => (
                <span key={level} class="agent-rail" style={{ '--level': level }} aria-hidden="true" />
              ))}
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
      {selected ? (
        <AgentDetails key={selected.id} agent={selected} parent={turn.agents.find((a) => a.id === selected.parentId)} now={now} onPick={setPicked} onRead={() => setReading(selected.id)} onClose={onClose} />
      ) : (
        <p class="empty-note agent-hint">Click an agent to see its prompt, its tool calls and what it reported.</p>
      )}
    </Sheet>
  );
}

/** The whole prompt an agent was given, as the model that started it wrote it. It can be folded away and copied. */
function AgentPrompt({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <details class="agent-prompt" open>
      <summary>
        <span class="fold-label">Prompt</span>
        <button
          type="button"
          class="icon-btn agent-copy"
          title={copied ? 'Copied' : 'Copy the prompt'}
          aria-label={copied ? 'Copied' : 'Copy the prompt'}
          onClick={(e) => {
            e.preventDefault();
            send({ type: 'copy', text });
            setCopied(true);
          }}
        >
          {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
        </button>
      </summary>
      <pre class="tool-io agent-long">{text}</pre>
    </details>
  );
}

/**
 * Everything one agent did, in order: the prompt it was given, then each step with its
 * output, as a reply is drawn in the chat. Where the steps come from depends on the engine:
 * Claude Code keeps them in the reply, opencode in the session the agent ran in (read here,
 * and again as the agent goes on). An engine that reports neither gets what is known.
 */
function AgentTranscriptView({ s, agent, parent, now, onBack, onClose }: { s: ViewState; agent: AgentNode; parent?: AgentNode; now: number; onBack: () => void; onClose: () => void }) {
  const inReply = agentStepsInReply(s.messages, agent);
  const [session, setSession] = useState<ChatMessage[]>();
  const [loading, setLoading] = useState(!inReply && !!agent.sessionId);
  const [problem, setProblem] = useState<string>();
  const [whole, setWhole] = useState(false);
  // Read the agent's session when the view opens, and again when the agent has moved on.
  useEffect(() => {
    if (inReply || !agent.sessionId) return;
    let gone = false;
    const timer = setTimeout(
      () => {
        void store.agentTranscript(agent.sessionId!).then((answer) => {
          if (gone) return;
          setLoading(false);
          setProblem(answer.error);
          if (answer.messages) setSession(answer.messages);
        });
      },
      session ? 700 : 0,
    );
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [inReply, agent.sessionId, agent.toolCount, agent.state]);

  const transcript = agentTranscript(s.messages, agent, session);
  const elapsed = agentElapsed(agent, now);
  const line = [STATE_WORD[agent.state], agent.type, agent.model, agent.background ? 'background' : ''].filter(Boolean).join(' · ');
  const size = [elapsed !== undefined ? formatDuration(elapsed) : '', agent.tokens ? `${compact(agent.tokens)} tokens` : '', agent.toolCount ? plural(agent.toolCount, 'tool call') : ''].filter(Boolean).join(' · ');
  const long = (agent.prompt?.length ?? 0) > 400 || (agent.prompt?.split('\n').length ?? 0) > 6;
  return (
    <Sheet title={agent.label} onBack={onBack} onClose={onClose}>
      <div class={`agent-read ${agent.state}`}>
        <p class="agent-read-meta">
          <span class={`agent-dot ${agent.state}`} aria-hidden="true" />
          <span>{line}</span>
        </p>
        <p class="agent-read-meta">{parent ? `Spawned by ${parent.label}` : 'Spawned by the main agent'}</p>
        {size && <p class="agent-read-meta">{size}</p>}
        {agent.prompt && (
          <div class="msg user agent-read-prompt">
            <div class={`bubble ${long && !whole ? 'clamped' : ''}`}>{agent.prompt}</div>
            {long && (
              <button type="button" class="btn small agent-read-more" aria-expanded={whole} onClick={() => setWhole(!whole)}>
                {whole ? 'Show less' : 'Show the whole prompt'}
              </button>
            )}
          </div>
        )}
        {loading && !session && (
          <p class="agent-now">
            <span class="spinner" /> Reading what this agent did…
          </p>
        )}
        {problem && <p class="agent-note agent-read-problem">Could not read this agent's session: {problem}</p>}
        {transcript.source === 'summary' && !loading && !problem && (
          <p class="agent-note agent-read-limit">
            {transcript.parts.length > 0
              ? `This engine does not report an agent's steps one by one. Shown here: ${agent.toolCount > agent.tools.length ? `its latest ${agent.tools.length} of ${agent.toolCount} tool calls` : 'its tool calls'} by name, and its report.`
              : "This engine does not report an agent's steps, and the agent has not reported back yet."}
          </p>
        )}
        <div class="msg assistant agent-read-steps">
          <PartList parts={transcript.parts} live={agent.state === 'running'} />
          {agent.state === 'running' && agent.activity && (
            <p class="agent-now">
              <span class="spinner" /> {agent.activity}
            </p>
          )}
          {agent.state === 'stopped' && <p class="agent-note">The reply ended while this agent was still running.</p>}
        </div>
      </div>
    </Sheet>
  );
}

function AgentDetails({ agent, parent, now, onPick, onRead, onClose }: { agent: AgentNode; parent?: AgentNode; now: number; onPick: (id: string) => void; onRead: () => void; onClose: () => void }) {
  const elapsed = agentElapsed(agent, now);
  const showInChat = () => {
    onClose();
    // After the sheet is gone: find the call that started the agent in the conversation.
    requestAnimationFrame(() => {
      const find = () => [...document.querySelectorAll<HTMLElement>('[data-part]')].find((el) => el.dataset.part === agent.id);
      const show = (card: HTMLElement | undefined) => {
        card?.scrollIntoView({ block: 'center' });
        card?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
      };
      const card = find();
      if (card) return show(card);
      // A finished turn has folded its steps into one line: open that line, then go to the call.
      const line = [...document.querySelectorAll<HTMLElement>('.work-line[data-parts]:not(.open)')].find((el) => (el.dataset.parts ?? '').split(' ').includes(agent.id));
      line?.querySelector<HTMLElement>('.step-head')?.click();
      requestAnimationFrame(() => show(find()));
    });
  };
  const facts: [string, string][] = [];
  if (elapsed !== undefined) facts.push([agent.state === 'running' ? 'Running for' : 'Ran for', formatDuration(elapsed)]);
  if (agent.tokens) facts.push(['Context', `${agent.tokens.toLocaleString()} tokens`]);
  if (agent.toolCount) facts.push(['Tool calls', String(agent.toolCount)]);
  if (agent.model) facts.push(['Model', agent.model]);
  if (agent.children) facts.push(['Agents started', String(agent.children)]);
  return (
    <section class={`agent-detail ${agent.state}`} aria-label={`Agent: ${agent.label}`}>
      <div class="agent-detail-head">
        <span class={`agent-dot ${agent.state}`} aria-hidden="true" />
        <h3>{agent.label}</h3>
        {agent.type && <span class="agent-type">{agent.type}</span>}
        {agent.background && <span class="agent-type agent-bg">background</span>}
        <span class={`agent-state ${agent.state}`}>{STATE_WORD[agent.state]}</span>
      </div>
      <p class="agent-origin">
        {parent ? (
          <>
            Spawned by{' '}
            <button type="button" class="link agent-parent" onClick={() => onPick(parent.id)}>
              {parent.label}
            </button>
          </>
        ) : (
          'Spawned by the main agent'
        )}
      </p>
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
      {agent.prompt && <AgentPrompt text={agent.prompt} />}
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
        <button type="button" class="btn small agent-open" title="Every step this agent took, with its output" onClick={onRead}>
          Open transcript
        </button>
        <button type="button" class="btn small agent-show" onClick={showInChat}>
          Show in chat
        </button>
      </div>
    </section>
  );
}
