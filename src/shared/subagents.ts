import type { ChatMessage, Part, SubAgentNote, SubAgentTool, ToolPart } from './types';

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
  /** Session or thread the agent runs in, when the engine gives it one of its own. */
  sessionId?: string;
  /** What it wrote between its tool calls (engines that keep the agent's calls in the reply). */
  notes?: SubAgentNote[];
  /** Launched in the background, where the engine says. */
  background?: boolean;
  /** `id` of the agent that started this one; unset for an agent the conversation itself started. */
  parentId?: string;
  /** How many agents this one started. */
  children: number;
}

/** One line of the agent map: an agent, and where the tree's lines run beside it. */
export interface AgentRow {
  agent: AgentNode;
  /** 0 for an agent the conversation started, 1 for one that agent started, and so on. */
  depth: number;
  /** The first and the last of the agents its parent started. */
  first: boolean;
  last: boolean;
  /** Levels above this one whose line runs on past this row (an ancestor there has a later sibling). */
  rails: number[];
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

/**
 * Whether the latest turn still has an agent at work: a call that started one and shows as
 * running, with the agent itself running. Some engines call the conversation idle while its
 * agents work in the background and wake its model when they report; the turn is not over
 * then. A turn that ended in an error is over whatever its agents say.
 */
export function agentsAtWork(messages: readonly ChatMessage[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant' || last.error) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && !isLocal(m)) break;
    if (m.role !== 'assistant') continue;
    for (const p of m.parts) if (p.type === 'tool' && p.sub?.status === 'running' && (p.status === 'running' || p.status === 'pending')) return true;
  }
  return false;
}

/** How many sub-agents of the latest turn are still running, background agents included. */
export function agentsRunning(messages: readonly ChatMessage[]): number {
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user' && !isLocal(m)) break;
    if (m.role !== 'assistant' || m.error) continue;
    for (const p of m.parts) if (p.type === 'tool' && p.sub?.status === 'running') n++;
  }
  return n;
}

function collect(messages: ChatMessage[], from: number, to: number, busy: boolean): AgentNode[] {
  const out: AgentNode[] = [];
  /** The call that started each agent, to find who started an agent that an agent started. */
  const byCall = new Map<string, AgentNode>();
  const startedBy: [AgentNode, string][] = [];
  for (let i = from; i < to; i++) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    for (const p of m.parts) {
      if (p.type !== 'tool' || !p.sub) continue;
      const n = node(m, p, busy);
      out.push(n);
      byCall.set(p.callId, n);
      if (p.parentCallId) startedBy.push([n, p.parentCallId]);
    }
  }
  for (const [n, call] of startedBy) {
    const parent = byCall.get(call);
    // Its own parent, or a loop of two: bad data, shown as started by the conversation.
    if (!parent || parent === n || parent.parentId === n.id) continue;
    n.parentId = parent.id;
    parent.children++;
  }
  return out;
}

/**
 * The agents as the lines of a tree: each one followed by the agents it started. An agent
 * whose parent is not in the list is shown as started by the conversation.
 */
export function agentRows(agents: AgentNode[]): AgentRow[] {
  const ids = new Set(agents.map((a) => a.id));
  const kids = new Map<string | undefined, AgentNode[]>();
  for (const a of agents) {
    const key = a.parentId && ids.has(a.parentId) ? a.parentId : undefined;
    const list = kids.get(key);
    if (list) list.push(a);
    else kids.set(key, [a]);
  }
  const rows: AgentRow[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | undefined, depth: number, rails: number[]) => {
    const list = kids.get(parent) ?? [];
    list.forEach((agent, i) => {
      if (seen.has(agent.id)) return;
      seen.add(agent.id);
      const last = i === list.length - 1;
      rows.push({ agent, depth, first: i === 0, last, rails });
      walk(agent.id, depth + 1, last ? rails : [...rails, depth]);
    });
  };
  walk(undefined, 0, []);
  return rows;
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
    sessionId: sub.sessionId,
    notes: sub.notes,
    background: sub.background || undefined,
    children: 0,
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

/**
 * Where an agent's transcript comes from: `reply`, its steps are in the reply itself (Claude
 * Code); `session`, they were read from the session the agent ran in (opencode); `summary`,
 * the engine reports neither, so only the names of its latest tool calls and its report are known.
 */
export interface AgentTranscript {
  source: 'reply' | 'session' | 'summary';
  /** In the order they happened, ready to be drawn like the parts of a reply. */
  parts: Part[];
}

/** Whether an agent's steps are in the reply itself, so its transcript needs nothing from the engine. */
export function agentStepsInReply(messages: ChatMessage[], agent: AgentNode): boolean {
  if (agent.notes?.length) return true;
  const message = messages.find((m) => m.id === agent.messageId);
  return !!message?.parts.some((p) => p.type === 'tool' && p.parentCallId === agent.callId);
}

/**
 * Everything known of what an agent did, in order.
 *
 * @param session The messages of the agent's own session, when the engine has one and it was read.
 */
export function agentTranscript(messages: ChatMessage[], agent: AgentNode, session?: ChatMessage[]): AgentTranscript {
  const said = (text: string | undefined) => (text ?? '').trim();
  const closing = (parts: Part[], lastText: string | undefined): Part[] => {
    // The report is usually the last thing the agent wrote: it is not shown twice.
    if (agent.result && said(agent.result) && said(agent.result) !== said(lastText)) parts.push({ id: `${agent.id}:report`, type: 'text', text: agent.result });
    if (agent.error) parts.push({ id: `${agent.id}:error`, type: 'notice', level: 'error', text: agent.error });
    return parts;
  };

  if (agentStepsInReply(messages, agent)) {
    const message = messages.find((m) => m.id === agent.messageId);
    const own = (message?.parts ?? []).filter((p): p is ToolPart => p.type === 'tool' && p.parentCallId === agent.callId);
    const notes = agent.notes ?? [];
    const parts: Part[] = [];
    let n = 0;
    const notesUpTo = (calls: number) => {
      for (; n < notes.length && notes[n].after <= calls; n++) parts.push({ id: `${agent.id}:note:${n}`, type: 'text', text: notes[n].text });
    };
    own.forEach((call, i) => {
      notesUpTo(i);
      parts.push(call);
    });
    notesUpTo(Infinity);
    return { source: 'reply', parts: closing(parts, notes[notes.length - 1]?.text) };
  }

  if (session) {
    const parts: Part[] = [];
    let lastText: string | undefined;
    for (const m of session) {
      // The first message of the session is the prompt, which the transcript shows on its own.
      if (m.role !== 'assistant') continue;
      for (const p of m.parts) {
        parts.push(p);
        if (p.type === 'text' && p.text.trim()) lastText = p.text;
      }
      if (m.error) parts.push({ id: `${m.id}:error`, type: 'notice', level: 'error', text: m.error });
    }
    return { source: 'session', parts: closing(parts, lastText) };
  }

  const parts: Part[] = agent.tools.map((t, i) => ({ id: `${agent.id}:tool:${i}`, type: 'tool', tool: t.tool, callId: `${agent.callId}:${i}`, status: t.status, title: t.title }));
  return { source: 'summary', parts: closing(parts, undefined) };
}
