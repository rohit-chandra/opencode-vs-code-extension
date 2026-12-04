import type { ChatMessage, SubAgentTool, ToolPart } from './types';

/**
 * The sub-agents of a conversation, read from its messages for the agent map.
 *
 * A sub-agent lives on the tool call that started it (`ToolPart.sub`), so this file knows
 * nothing about engines. It only decides which turn to show and what each agent's state
 * means once the session's own activity is taken into account.
 *
 * This file must stay free of `vscode` and Node imports.
 */

/** `stopped`: the agent was still running when its session went idle (stopped, or left running by the model). */
export type AgentState = 'running' | 'completed' | 'error' | 'stopped';

export interface AgentNode {
  /** Id of the part that carries the agent; stable while it streams. */
  id: string;
  messageId: string;
  callId: string;
  /** What to call it: the task's short description, else the start of its prompt, else its type. */
  label: string;
  /** Kind of agent, as the engine names it. */
  type?: string;
  state: AgentState;
  startedAt?: number;
  endedAt?: number;
  tokens?: number;
  model?: string;
  activity?: string;
  toolCount: number;
  /** Its latest tool calls, oldest first. */
  tools: SubAgentTool[];
  prompt?: string;
  result?: string;
  error?: string;
}

export interface AgentTurn {
  /** In the order they were started. */
  agents: AgentNode[];
  running: number;
}

const NONE: AgentTurn = { agents: [], running: 0 };

/** Messages the extension wrote itself (`/help`, `/doctor`) are not part of the conversation. */
const isLocal = (m: ChatMessage): boolean => m.id.startsWith('local_');

/**
 * The agents of the latest turn: everything after the last message the user sent. Earlier
 * turns are not looked at, so this stays cheap however long the conversation is (it runs
 * on every streamed update).
 *
 * @param busy The session is working. An agent still marked running in an idle session is
 *   shown as stopped: nothing is running any more.
 */
export function agentTurn(messages: ChatMessage[], busy: boolean): AgentTurn {
  let start = messages.length;
  while (start > 0 && (messages[start - 1].role !== 'user' || isLocal(messages[start - 1]))) start--;
  const agents = collect(messages, start, messages.length, busy);
  return agents.length ? { agents, running: agents.filter((a) => a.state === 'running').length } : NONE;
}

function collect(messages: ChatMessage[], from: number, to: number, busy: boolean): AgentNode[] {
  const out: AgentNode[] = [];
  for (let i = from; i < to; i++) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    for (const p of m.parts) {
      if (p.type !== 'tool' || !p.sub) continue;
      out.push(node(m, p, busy));
    }
  }
  return out;
}

function node(message: ChatMessage, part: ToolPart, busy: boolean): AgentNode {
  const sub = part.sub!;
  // Calls the agent made that the engine put into the reply itself (Claude Code).
  const own = sub.tools ? undefined : message.parts.filter((p): p is ToolPart => p.type === 'tool' && p.parentCallId === part.callId);
  const tools = sub.tools ?? (own ?? []).map((p) => ({ tool: p.tool, title: p.title, status: p.status }));
  const state: AgentState = sub.status === 'running' ? (busy ? 'running' : 'stopped') : sub.status;
  return {
    id: part.id,
    messageId: message.id,
    callId: part.callId,
    label: agentLabel(sub.description, sub.prompt, sub.type),
    type: sub.type,
    state,
    startedAt: part.startedAt,
    endedAt: part.endedAt,
    tokens: sub.tokens,
    model: sub.model,
    activity: state === 'running' ? sub.activity : undefined,
    toolCount: Math.max(sub.toolCount ?? 0, tools.length),
    tools,
    prompt: sub.prompt,
    result: sub.result ?? (sub.status === 'completed' ? part.output : undefined),
    error: sub.status === 'error' ? (part.error ?? sub.result) : undefined,
  };
}

export function agentLabel(description: string | undefined, prompt: string | undefined, type: string | undefined): string {
  const one = (v: string | undefined) => (v ?? '').replace(/\s+/g, ' ').trim();
  const text = one(description) || one(prompt);
  if (!text) return type ? `${type} agent` : 'Agent';
  return text.length > 80 ? text.slice(0, 79) + '…' : text;
}

/** `3m 31s`, `45s`, `1h 02m`. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** How long an agent has run (or ran), or undefined when its start is not known. */
export function agentElapsed(agent: Pick<AgentNode, 'startedAt' | 'endedAt' | 'state'>, now: number): number | undefined {
  if (!agent.startedAt) return undefined;
  if (agent.endedAt) return Math.max(0, agent.endedAt - agent.startedAt);
  return agent.state === 'running' ? Math.max(0, now - agent.startedAt) : undefined;
}
