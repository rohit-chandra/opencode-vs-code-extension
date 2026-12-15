import { MAX_SUBAGENT_TOOLS } from '../../shared/types';
import type { ChatMessage, EngineEvent, SubAgentRun, SubAgentTool, ToolPart, ToolStatus } from '../../shared/types';
import { messageText } from '../../shared/reducer';

/**
 * opencode runs a sub-agent in a child session. What the agent does there (its tool calls,
 * its tokens, when it is done) arrives as events of that session, not of the conversation on
 * screen. This class follows the child sessions and puts what it learns onto the tool call
 * that started each one, which is where the chat looks for it (`ToolPart.sub`).
 *
 * It is used by both opencode APIs: OpenCode 1 (`task` tool, the call waits for the agent)
 * and OpenCode 2 (`subagent` tool, the call returns at once and the agent works on).
 */

interface Child {
  /** The call that started the agent, as last mapped (without what is tracked here). */
  parent?: { sessionId: string; messageId: string; part: ToolPart };
  tools: (SubAgentTool & { callId: string })[];
  toolCount: number;
  tokens?: number;
  /** Set where the child session, not the call, says when the agent is done (OpenCode 2). */
  status?: SubAgentRun['status'];
  lastText?: string;
  result?: string;
  endedAt?: number;
}

/** Child sessions remembered at once; the oldest are forgotten first. */
const MAX_CHILDREN = 200;
const MAX_RESULT = 20_000;

export class SubAgentTracker {
  private children = new Map<string, Child>();

  constructor(private readonly emit: (event: EngineEvent) => void) {}

  /** A session was created with a parent: its events are an agent's. */
  child(sessionId: string): void {
    this.get(sessionId);
  }

  isChild(sessionId: string | undefined): boolean {
    return !!sessionId && this.children.has(sessionId);
  }

  private get(sessionId: string): Child {
    let c = this.children.get(sessionId);
    if (!c) {
      c = { tools: [], toolCount: 0 };
      this.children.set(sessionId, c);
      if (this.children.size > MAX_CHILDREN) this.children.delete(this.children.keys().next().value as string);
    }
    return c;
  }

  /**
   * Every tool part goes through here on its way out. A call that started an agent is
   * remembered, and comes back with what the agent has done so far.
   */
  parent(sessionId: string, messageId: string, part: ToolPart): ToolPart {
    const childId = part.sub?.sessionId;
    if (!childId) return part;
    const c = this.get(childId);
    c.parent = { sessionId, messageId, part };
    return merged(c);
  }

  /**
   * Agents still at work in a conversation that was just read from history: follow them from
   * here on, starting from what the history said they had done.
   */
  adopt(sessionId: string, messages: ChatMessage[]): void {
    for (const m of messages) {
      for (const part of m.parts) {
        if (part.type !== 'tool' || part.sub?.status !== 'running' || !part.sub.sessionId) continue;
        const c = this.get(part.sub.sessionId);
        c.parent = { sessionId, messageId: m.id, part };
        c.tools = (part.sub.tools ?? []).map((t, i) => ({ ...t, callId: `history:${i}` }));
        c.toolCount = part.sub.toolCount ?? c.tools.length;
        c.tokens = part.sub.tokens;
      }
    }
  }

  /** A tool call the agent made, or an update to one. */
  tool(sessionId: string, call: { callId: string; tool: string; title?: string; status: ToolStatus }): void {
    const c = this.children.get(sessionId);
    if (!c) return;
    const i = c.tools.findIndex((t) => t.callId === call.callId);
    if (i === -1) {
      c.tools.push(call);
      c.toolCount++;
      if (c.tools.length > MAX_SUBAGENT_TOOLS) c.tools.splice(0, c.tools.length - MAX_SUBAGENT_TOOLS);
    } else {
      const before = c.tools[i];
      if (before.status === call.status && before.title === (call.title ?? before.title) && before.tool === call.tool) return;
      c.tools[i] = { ...before, ...call, title: call.title ?? before.title };
    }
    this.push(c);
  }

  /** Tokens in the agent's context after a model call. */
  tokens(sessionId: string, tokens: number): void {
    const c = this.children.get(sessionId);
    if (!c || tokens <= 0 || c.tokens === tokens) return;
    c.tokens = tokens;
    this.push(c);
  }

  /** Text the agent wrote; the last one is its report when it ends. */
  text(sessionId: string, text: string): void {
    const c = this.children.get(sessionId);
    if (c && text.trim()) c.lastText = text;
  }

  /** The child session started or stopped working (engines where that, not the call, ends the agent). */
  status(sessionId: string, status: SubAgentRun['status'], at: number): void {
    const c = this.children.get(sessionId);
    if (!c) return;
    c.status = status;
    c.endedAt = status === 'running' ? undefined : at;
    c.result = status === 'completed' ? clip(c.lastText) : undefined;
    this.push(c);
  }

  /**
   * The agents a conversation started that are still at work, by their session. An agent
   * launched in the background works on after the reply that started it has ended.
   */
  running(parentSessionId: string): string[] {
    const out: string[] = [];
    for (const [id, c] of this.children) {
      if (c.parent?.sessionId !== parentSessionId || c.parent.part.status === 'error') continue;
      if ((c.status ?? c.parent.part.sub?.status) === 'running') out.push(id);
    }
    return out;
  }

  private push(c: Child): void {
    if (c.parent) this.emit({ type: 'part.updated', sessionId: c.parent.sessionId, messageId: c.parent.messageId, part: merged(c) });
  }
}

function clip(text: string | undefined): string | undefined {
  return text && text.length > MAX_RESULT ? text.slice(0, MAX_RESULT) + '…' : text;
}

function merged(c: Child): ToolPart {
  const part = c.parent!.part;
  const sub: SubAgentRun = {
    ...part.sub!,
    ...(c.status ? { status: c.status } : {}),
    ...(c.tokens ? { tokens: c.tokens } : {}),
    toolCount: c.toolCount,
    tools: c.tools.map(({ tool, title, status }) => ({ tool, title, status })),
    ...(c.result ? { result: c.result } : {}),
  };
  return withAgent(part, sub, c.endedAt);
}

/**
 * The call as the chat should show it. A call that returned while its agent works on keeps
 * spinning until the agent is done, and then shows the agent's report.
 */
function withAgent(part: ToolPart, sub: SubAgentRun, endedAt: number | undefined): ToolPart {
  if (sub.status === 'running') return { ...part, sub, status: part.status === 'error' ? 'error' : 'running', endedAt: undefined };
  return { ...part, sub, status: part.status === 'error' || sub.status === 'error' ? 'error' : 'completed', output: sub.result ?? part.output, endedAt: endedAt ?? part.endedAt };
}

/** What a child session's own history says about the agent that ran in it. */
export interface ChildHistory {
  messages: ChatMessage[];
  /** Where the child session, not the call, says whether the agent is done (OpenCode 2). */
  status?: SubAgentRun['status'];
}

/** Agents whose child session is read when a conversation is opened; older ones keep what their call says. */
const MAX_HYDRATED = 12;

/**
 * A conversation read from history has the calls that started agents, not what the agents
 * did. This reads the child sessions of the latest agents and fills that in. Failing to read
 * one leaves its call as it is.
 */
export async function hydrateAgents(messages: ChatMessage[], load: (childSessionId: string) => Promise<ChildHistory | undefined>): Promise<void> {
  const calls: ToolPart[] = [];
  for (const m of messages) for (const p of m.parts) if (p.type === 'tool' && p.sub?.sessionId) calls.push(p);
  if (!calls.length) return;
  await Promise.all(
    calls.slice(-MAX_HYDRATED).map(async (part) => {
      const history = await load(part.sub!.sessionId!).catch(() => undefined);
      if (!history) return;
      const tools: SubAgentTool[] = [];
      let tokens: number | undefined;
      let last: ChatMessage | undefined;
      for (const m of history.messages) {
        if (m.role !== 'assistant') continue;
        last = m;
        if (m.contextTokens) tokens = m.contextTokens;
        for (const p of m.parts) if (p.type === 'tool') tools.push({ tool: p.tool, title: p.title, status: p.status });
      }
      const status = history.status ?? part.sub!.status;
      const sub: SubAgentRun = {
        ...part.sub!,
        status,
        ...(tokens ? { tokens } : {}),
        toolCount: tools.length,
        tools: tools.slice(-MAX_SUBAGENT_TOOLS),
        ...(history.status === 'completed' && last ? { result: clip(messageText(last)) || undefined } : {}),
      };
      Object.assign(part, withAgent(part, sub, history.status && history.status !== 'running' ? (last?.completedAt ?? last?.createdAt) : undefined));
    }),
  );
}

/** One line about a tool call, from its arguments (for calls whose engine gives no title). */
export function callTitle(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const i = input as Record<string, unknown>;
  const pick = i.command ?? i.path ?? i.filePath ?? i.pattern ?? i.url ?? i.query ?? i.description;
  if (typeof pick !== 'string') return undefined;
  const one = pick.replace(/\s+/g, ' ').trim();
  return one.length > 120 ? one.slice(0, 119) + '…' : one;
}
