import { promises as fs } from 'node:fs';
import { EngineError } from '../../core/engine';
import type { AsideAnswer, Logger, TitleSuggestion } from '../../core/engine';
import { fileUrlFor, hostOs, inlineAttachment, osOfPath } from './fileRef';
import type { ServerOs } from './fileRef';
import type { AgentInfo, Attachment, ChatMessage, EngineEvent, McpServerInfo, ModelRef, PermissionReply, PromptInput, ProviderInfo, RewindResult, SessionActivity, SessionInfo, SignInAttempt, SlashCommand } from '../../shared/types';
import { OpencodeClient } from './client';
import type { OpencodeConnection } from './client';
import { mergeProviderLists } from './mapping';
import type { OcApiModel, OcTokens } from './mapping';
import { connectionsKey, formAnswer, v2SignIn, isAbort, mapV2Form, mapV2Integration, mapV2Mcp, mapV2Messages, mapV2Permission, mapV2Session, mapV2Tool, mapV2Usage, reasoningPartId, textPartId, v2ModelRef } from './mappingV2';
import type { V2Error, V2File, V2Form, V2Integration, V2Message, V2ModelRef, V2Permission, V2Session, V2ToolContent, V2ToolState, V2ToolTime } from './mappingV2';
import { SubAgentTracker, callTitle, hydrateAgents } from './subagents';

interface V2Event {
  id?: string;
  type: string;
  created?: number;
  data?: Record<string, unknown>;
}

interface StepInfo {
  sessionId: string;
  createdAt: number;
  model?: ModelRef;
  agent?: string;
}

/** What a session is set to answer with. OpenCode 2 keeps model and agent on the session, not on the prompt. */
interface Selection {
  model?: V2ModelRef;
  agent?: string;
}

const PAGE = 200;
/** Pages of the session list that are read: 10,000 sessions of one project. */
const MAX_SESSION_PAGES = 50;
const MAX_MESSAGES = 5000;
const SIGN_IN_POLL_MS = 1500;
const SETTLE_STEP_MS = 200;
const SETTLE_MAX_MS = 6000;

/**
 * OpenCode 2's API (`/api/*`). It differs from OpenCode 1's in every route and payload:
 * model and agent belong to the session, replies stream as step/text/tool events, sign-ins
 * are "integrations" with their own OAuth endpoints. This class is the same translation
 * `OpencodeEngine` does for OpenCode 1, for the newer server.
 */
export class OpencodeV2 {
  private readonly client: OpencodeClient;
  /** The server's own spelling of the project directory; filters the session list. */
  private directory: string | undefined;
  /** Set when the program that was started says which system the server runs on (the Windows opencode started from WSL). */
  serverOs: ServerOs | undefined;
  private sessions = new Map<string, SessionInfo>();
  private selections = new Map<string, Selection>();
  private steps = new Map<string, StepInfo>();
  private tools = new Map<string, { id: string; name: string; state: V2ToolState; time: V2ToolTime }>();
  /** Follows the child sessions sub-agents run in. */
  private subagents: SubAgentTracker;
  private startedParts = new Set<string>();
  private forms = new Map<string, V2Form>();
  private compactions = new Map<string, string>();

  constructor(
    conn: OpencodeConnection,
    /** True when the extension started the server in the project directory, so the server's default location is ours. */
    private readonly owned: boolean,
    private readonly emit: (event: EngineEvent) => void,
    private readonly log: Logger,
  ) {
    // OpenCode 1 takes `directory` on every call; here it would filter lists by an unnormalized path.
    this.client = new OpencodeClient({ ...conn, directory: undefined });
    this.requested = conn.directory;
    this.subagents = new SubAgentTracker(emit);
  }
  private readonly requested: string | undefined;

  /** Query that scopes a call to the project, for a server that was not started in it. */
  private where(): Record<string, string | undefined> {
    return this.owned ? {} : { 'location[directory]': this.directory ?? this.requested };
  }

  async init(): Promise<void> {
    const loc = await this.client.get<{ directory?: string }>('api/location', this.owned ? {} : { 'location[directory]': this.requested }).catch(() => undefined);
    this.directory = loc?.directory ?? this.requested;
    this.log.debug(`OpenCode 2 API, project directory ${this.directory ?? '(server default)'}`);
    await this.settle();
  }

  /**
   * The server answers before it has read the project's configuration and the stored
   * logins: for about a second its lists are empty, then fill up in steps. Asked that
   * early, a provider the user is signed in to would look missing. Wait until two looks
   * in a row see the same catalog.
   */
  private async settle(): Promise<void> {
    const look = async () => {
      const [integrations, models, providers] = await Promise.all([
        this.client.get<{ data?: unknown[] }>('api/integration', this.where()).catch(() => undefined),
        this.client.get<{ data?: unknown[] }>('api/model', this.where()).catch(() => undefined),
        this.client.get<{ data?: { id: string }[] }>('api/provider', this.where()).catch(() => undefined),
      ]);
      const count = integrations?.data?.length ?? 0;
      return { count, key: `${count}:${models?.data?.length ?? 0}:${(providers?.data ?? []).map((p) => p.id).join(',')}` };
    };
    const deadline = Date.now() + SETTLE_MAX_MS;
    let last = '';
    let same = 0;
    while (Date.now() < deadline) {
      const now = await look();
      same = now.count > 0 && now.key === last ? same + 1 : 0;
      if (same >= 2) return;
      last = now.key;
      await sleep(SETTLE_STEP_MS);
    }
    this.log.debug('OpenCode 2: the catalog was still changing when the wait ended; it is listed again when the server says it changed.');
  }

  eventsUrl(): string {
    return this.client.url('api/event');
  }

  /* ------------------------------------------------------------------ events */

  handleEvent(event: V2Event): void {
    const d = event.data ?? {};
    const sessionId = d.sessionID as string | undefined;
    const mid = d.assistantMessageID as string | undefined;
    const now = event.created ?? Date.now();
    if (this.subagents.isChild(sessionId)) this.followAgent(event.type, sessionId!, d, now);
    switch (event.type) {
      case 'session.created': {
        if (!sessionId) break;
        if (d.parentID) this.subagents.child(sessionId);
        const info = mapV2Session({ id: sessionId, parentID: d.parentID as string | undefined, title: d.title as string | undefined, time: { created: now, updated: now } });
        this.sessions.set(sessionId, info);
        this.selections.set(sessionId, { model: d.model as V2ModelRef | undefined, agent: d.agent as string | undefined });
        this.emit({ type: 'session.updated', session: info });
        break;
      }
      case 'session.renamed':
        if (sessionId) void this.touchSession(sessionId, { title: (d.title as string) || 'New session', updatedAt: now });
        break;
      case 'session.deleted':
        if (!sessionId) break;
        this.sessions.delete(sessionId);
        this.selections.delete(sessionId);
        this.emit({ type: 'session.deleted', sessionId });
        break;
      case 'session.model.selected':
        if (sessionId) this.selections.set(sessionId, { ...this.selections.get(sessionId), model: d.model as V2ModelRef });
        break;
      case 'session.agent.selected':
        if (sessionId) this.selections.set(sessionId, { ...this.selections.get(sessionId), agent: d.agent as string });
        break;
      case 'session.inbox.enqueued': {
        // The user's message, as soon as the server has it (it may wait behind a running step).
        const item = d.item as { type?: string; payload?: { text?: string; files?: V2File[] } } | undefined;
        const id = d.inboxID as string | undefined;
        if (!sessionId || !id || item?.type !== 'user') break;
        const message = mapV2Messages(sessionId, [{ id, type: 'user', time: { created: now }, text: item.payload?.text, files: item.payload?.files }])[0];
        if (message) this.emit({ type: 'message.updated', message });
        break;
      }
      case 'session.inbox.cancelled':
        if (sessionId && d.inboxID) this.emit({ type: 'message.removed', sessionId, messageId: d.inboxID as string });
        break;
      case 'session.execution.started':
        if (sessionId) this.emit({ type: 'session.status', sessionId, activity: 'busy' });
        break;
      case 'session.execution.failed': {
        if (!sessionId) break;
        const err = d.error as V2Error | undefined;
        if (err && !isAbort(err)) this.emit({ type: 'error', sessionId, message: describe(err) });
        this.endTurn(sessionId, now);
        break;
      }
      case 'session.execution.succeeded':
      case 'session.execution.interrupted':
        if (sessionId) this.endTurn(sessionId, now);
        break;
      case 'session.step.started': {
        if (!sessionId || !mid) break;
        const step: StepInfo = { sessionId, createdAt: (d.started as number | undefined) ?? now, model: v2ModelRef(d.model as V2ModelRef | undefined), agent: d.agent as string | undefined };
        this.steps.set(mid, step);
        this.emit({ type: 'message.updated', infoOnly: true, message: this.stepMessage(mid, step) });
        break;
      }
      case 'session.text.started':
      case 'session.reasoning.started':
        if (sessionId && mid) this.startPart(sessionId, mid, event.type === 'session.text.started' ? 'text' : 'reasoning', (d.ordinal as number) ?? 0);
        break;
      case 'session.text.delta':
      case 'session.reasoning.delta': {
        if (!sessionId || !mid || typeof d.delta !== 'string') break;
        const kind = event.type === 'session.text.delta' ? 'text' : 'reasoning';
        const partId = this.startPart(sessionId, mid, kind, (d.ordinal as number) ?? 0);
        this.emit({ type: 'part.delta', sessionId, messageId: mid, partId, delta: d.delta });
        break;
      }
      case 'session.text.ended':
      case 'session.reasoning.ended': {
        if (!sessionId || !mid) break;
        const kind = event.type === 'session.text.ended' ? 'text' : 'reasoning';
        const ordinal = (d.ordinal as number) ?? 0;
        const id = kind === 'text' ? textPartId(mid, ordinal) : reasoningPartId(mid, ordinal);
        this.startedParts.add(id);
        this.emit({ type: 'part.updated', sessionId, messageId: mid, part: { id, type: kind, text: (d.text as string) ?? '' } });
        break;
      }
      case 'session.tool.input.started':
        if (sessionId && mid && d.id) this.tool(sessionId, mid, d.id as string, { name: d.name as string, state: { status: 'streaming' } }, now);
        break;
      case 'session.tool.called':
        if (sessionId && mid && d.id) this.tool(sessionId, mid, d.id as string, { state: { status: 'running', input: d.input } }, now);
        break;
      case 'session.tool.progress':
        // What a running tool reports about itself; the `subagent` tool says which session its agent runs in.
        if (sessionId && mid && d.id && d.metadata && this.tools.get(`${mid}:${d.id as string}`)?.state.status === 'running') {
          this.tool(sessionId, mid, d.id as string, { state: { status: 'running', metadata: d.metadata as Record<string, unknown> } }, now);
        }
        break;
      case 'session.tool.success':
        if (sessionId && mid && d.id) this.tool(sessionId, mid, d.id as string, { state: { status: 'completed', content: d.content as V2ToolContent[] | undefined } }, now);
        break;
      case 'session.tool.failed':
        if (sessionId && mid && d.id) this.tool(sessionId, mid, d.id as string, { state: { status: 'error', error: d.error as V2Error | undefined, content: d.content as V2ToolContent[] | undefined } }, now);
        break;
      case 'session.step.ended':
      case 'session.step.failed': {
        if (!sessionId || !mid) break;
        const step = this.steps.get(mid) ?? { sessionId, createdAt: now };
        const usage = mapV2Usage(d.tokens as OcTokens | undefined, d.cost as number | undefined);
        const err = event.type === 'session.step.failed' ? (d.error as V2Error | undefined) : undefined;
        const message: ChatMessage = { ...this.stepMessage(mid, step), completedAt: now, usage, error: err && !isAbort(err) ? describe(err) : undefined };
        if (usage) Object.assign(message, { contextTokens: usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite, calls: 1 });
        this.emit({ type: 'message.updated', infoOnly: true, message });
        if (usage && step.model) this.emit({ type: 'usage', sessionId, messageId: mid, model: step.model, usage });
        this.forgetStep(mid);
        break;
      }
      case 'session.retry.scheduled': {
        if (!sessionId) break;
        const err = d.error as V2Error | undefined;
        this.emit({ type: 'session.status', sessionId, activity: 'retry', detail: `Retrying (attempt ${(d.attempt as number | undefined) ?? '?'}): ${err?.message ?? 'provider error'}` });
        break;
      }
      case 'session.compaction.started':
        if (sessionId && d.inputID) this.compactions.set(sessionId, d.inputID as string);
        break;
      case 'session.compaction.ended':
      case 'session.compaction.failed': {
        if (!sessionId) break;
        const failed = event.type === 'session.compaction.failed';
        const id = this.compactions.get(sessionId) ?? (d.inputID as string | undefined) ?? `compaction:${event.id ?? now}`;
        this.compactions.delete(sessionId);
        const message = mapV2Messages(sessionId, [{ id, type: 'compaction', time: { created: now }, status: failed ? 'failed' : 'completed', error: d.error as V2Error | undefined, model: d.model as V2ModelRef | undefined, tokens: d.tokens as OcTokens | undefined, cost: d.cost as number | undefined }])[0];
        if (message) this.emit({ type: 'message.updated', message });
        if (message?.usage && message.model) this.emit({ type: 'usage', sessionId, messageId: id, model: message.model, usage: message.usage });
        break;
      }
      case 'permission.asked':
        if (d.id && sessionId) this.emit({ type: 'permission.asked', request: mapV2Permission(d as unknown as V2Permission) });
        break;
      case 'permission.replied':
        if (sessionId && d.requestID) this.emit({ type: 'permission.resolved', sessionId, requestId: d.requestID as string });
        break;
      case 'form.created': {
        const form = d.form as V2Form | undefined;
        if (form?.id && form.sessionID) this.askForm(form);
        break;
      }
      case 'form.replied':
      case 'form.cancelled':
        if (d.id) {
          this.forms.delete(d.id as string);
          this.emit({ type: 'question.resolved', sessionId: sessionId ?? '', requestId: d.id as string });
        }
        break;
      case 'mcp.status.changed':
        this.emit({ type: 'mcp.changed' });
        break;
      case 'integration.updated':
      case 'provider.updated':
      case 'model.updated':
      case 'models-dev.refreshed':
      case 'credential.updated':
      case 'credential.switched':
      case 'agent.updated':
      case 'command.updated':
        this.emit({ type: 'catalog.changed' });
        break;
      case 'config.updated':
        this.emit({ type: 'catalog.changed' });
        this.emit({ type: 'mcp.changed' });
        break;
      default:
        break;
    }
  }

  private stepMessage(id: string, step: StepInfo): ChatMessage {
    return { id, sessionId: step.sessionId, role: 'assistant', createdAt: step.createdAt, parts: [], model: step.model, agent: step.agent };
  }

  /** Make sure a text or reasoning part exists before its first delta. */
  private startPart(sessionId: string, messageId: string, kind: 'text' | 'reasoning', ordinal: number): string {
    const id = kind === 'text' ? textPartId(messageId, ordinal) : reasoningPartId(messageId, ordinal);
    if (!this.startedParts.has(id)) {
      this.startedParts.add(id);
      this.emit({ type: 'part.updated', sessionId, messageId, part: { id, type: kind, text: '' } });
    }
    return id;
  }

  private tool(sessionId: string, messageId: string, callId: string, patch: { name?: string; state: V2ToolState }, at: number): void {
    const key = `${messageId}:${callId}`;
    const before = this.tools.get(key);
    const st = patch.state.status;
    const time: V2ToolTime = { ...before?.time, created: before?.time.created ?? at };
    if (st === 'running') time.ran ??= at;
    if (st === 'completed' || st === 'error') time.completed = at;
    const next = { id: callId, name: patch.name ?? before?.name ?? 'tool', time, state: { ...patch.state, input: patch.state.input ?? before?.state.input, metadata: patch.state.metadata ?? before?.state.metadata } };
    this.tools.set(key, next);
    const part = mapV2Tool(messageId, next);
    // A call made by a sub-agent is also shown on the call that started the agent.
    if (this.subagents.isChild(sessionId) && st !== 'streaming') this.subagents.tool(sessionId, { callId: part.id, tool: part.tool, title: callTitle(part.input), status: part.status });
    this.emit({ type: 'part.updated', sessionId, messageId, part: this.subagents.parent(sessionId, messageId, part) });
  }

  /**
   * An event of a child session, where a sub-agent works. The `subagent` call that started
   * it has long returned, so the session itself says when the agent is busy and when it is done.
   */
  private followAgent(type: string, sessionId: string, d: Record<string, unknown>, at: number): void {
    switch (type) {
      case 'session.execution.started':
        this.subagents.status(sessionId, 'running', at);
        break;
      case 'session.execution.succeeded':
        this.subagents.status(sessionId, 'completed', at);
        break;
      case 'session.execution.failed':
      case 'session.execution.interrupted':
        this.subagents.status(sessionId, 'error', at);
        break;
      case 'session.text.ended':
        if (typeof d.text === 'string') this.subagents.text(sessionId, d.text);
        break;
      case 'session.step.ended': {
        const usage = mapV2Usage(d.tokens as OcTokens | undefined, d.cost as number | undefined);
        if (usage) this.subagents.tokens(sessionId, usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite);
        break;
      }
      default:
        break;
    }
  }

  private forgetStep(messageId: string): void {
    this.steps.delete(messageId);
    for (const key of this.tools.keys()) if (key.startsWith(`${messageId}:`)) this.tools.delete(key);
    for (const id of this.startedParts) if (id.startsWith(`${messageId}:`)) this.startedParts.delete(id);
  }

  private endTurn(sessionId: string, at: number): void {
    for (const [id, step] of this.steps) if (step.sessionId === sessionId) this.forgetStep(id);
    this.emit({ type: 'session.status', sessionId, activity: 'idle' });
    void this.touchSession(sessionId, { updatedAt: at });
  }

  private async touchSession(sessionId: string, patch: Partial<SessionInfo>): Promise<void> {
    let info = this.sessions.get(sessionId);
    if (!info) {
      const fetched = await this.client.get<{ data: V2Session }>(`api/session/${sessionId}`).catch(() => undefined);
      if (!fetched?.data) return;
      info = this.remember(fetched.data);
    }
    const next = { ...info, ...patch };
    if (next.title === info.title && next.updatedAt === info.updatedAt) return;
    this.sessions.set(sessionId, next);
    this.emit({ type: 'session.updated', session: next });
  }

  private remember(s: V2Session): SessionInfo {
    const info = mapV2Session(s);
    this.sessions.set(s.id, info);
    this.selections.set(s.id, { model: s.model, agent: s.agent });
    return info;
  }

  private askForm(form: V2Form): void {
    this.forms.set(form.id, form);
    const request = mapV2Form(form);
    if (request.questions.length > 0) this.emit({ type: 'question.asked', request });
  }

  /* ---------------------------------------------------------------- sessions */

  /** Root sessions, every page of them: of one folder, or of every folder when none is given. */
  private async sessionPages(directory: string | false | undefined): Promise<V2Session[]> {
    const all: V2Session[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_SESSION_PAGES; page++) {
      const res = await this.client.get<{ data: V2Session[]; cursor?: { next?: string | null } }>('api/session', { limit: PAGE, parentID: 'null', directory, ...(cursor ? { cursor } : {}) });
      const data = res.data ?? [];
      all.push(...data);
      cursor = data.length >= PAGE ? (res.cursor?.next ?? undefined) : undefined;
      if (!cursor) break;
    }
    const seen = new Set<string>();
    return all.filter((s) => !s.parentID && !seen.has(s.id) && seen.add(s.id));
  }

  async listSessions(): Promise<SessionInfo[]> {
    // Every page: a project with more sessions than one page holds must not lose the older ones.
    const pages = await this.sessionPages(this.directory);
    for (const dir of this.extraDirs) {
      const more = await this.sessionPages(dir).catch(() => [] as V2Session[]);
      for (const m of more) if (!pages.some((x) => x.id === m.id)) pages.push(m);
    }
    return pages.map((s) => this.remember(s)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async listAllSessions(): Promise<SessionInfo[]> {
    return (await this.sessionPages(false))
      .filter((s) => s.location?.directory)
      .map((s) => ({ ...mapV2Session(s), directory: s.location!.directory }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** A session of another folder, to read: nothing is remembered or replayed. */
  async peekMessages(session: SessionInfo): Promise<ChatMessage[]> {
    return mapV2Messages(session.id, await this.rawMessages(session.id));
  }

  /** Worktree folders of this project whose sessions are listed too (`useDirectories`). */
  private extraDirs: string[] = [];

  useDirectories(directories: string[]): void {
    this.extraDirs = directories;
  }

  async createSession(title?: string, options?: { directory?: string }): Promise<SessionInfo> {
    const body: Record<string, unknown> = {};
    if (title) body.title = title;
    // A worktree session keeps its folder (`location`): its tools run there.
    if (options?.directory) body.location = { directory: options.directory };
    else if (!this.owned && this.directory) body.location = { directory: this.directory };
    return this.remember((await this.client.post<{ data: V2Session }>('api/session', body)).data);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.client.request('DELETE', `api/session/${sessionId}`);
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.client.request('PATCH', `api/session/${sessionId}`, { body: { title } });
  }

  /**
   * A name for a session. `session.generate` answers one prompt from the session's context with
   * the session's model and changes nothing: no message is added and no event is sent. The server
   * counts the tokens toward the session's own totals, and reports them here.
   */
  async suggestTitle(sessionId: string, request: { text: string }, signal?: AbortSignal): Promise<TitleSuggestion | undefined> {
    const res = await this.client.post<{ data?: { text?: string; tokens?: OcTokens; cost?: number } }>(`api/session/${sessionId}/generate`, { prompt: request.text }, { timeoutMs: 60_000, signal });
    const model = this.selections.get(sessionId)?.model;
    return { text: res?.data?.text ?? '', usage: mapV2Usage(res?.data?.tokens, res?.data?.cost), model: model ? { providerId: model.providerID, modelId: model.id } : undefined };
  }

  /**
   * A side question, answered by `session.generate` from the session's context: like a title
   * request, it adds no message and sends no event, so the conversation is left as it is.
   */
  async askAside(sessionId: string, request: { text: string }, signal?: AbortSignal): Promise<AsideAnswer | undefined> {
    const res = await this.client.post<{ data?: { text?: string; tokens?: OcTokens; cost?: number } }>(`api/session/${sessionId}/generate`, { prompt: request.text }, { timeoutMs: 5 * 60_000, signal });
    const model = this.selections.get(sessionId)?.model;
    return { text: res?.data?.text ?? '', branched: true, usage: mapV2Usage(res?.data?.tokens, res?.data?.cost), model: model ? { providerId: model.providerID, modelId: model.id } : undefined };
  }

  private async rawMessages(sessionId: string): Promise<V2Message[]> {
    const all: V2Message[] = [];
    let cursor: string | undefined;
    do {
      // A cursor carries the order of the page it came from; the server refuses both together.
      const page = await this.client.get<{ data: V2Message[]; cursor?: { next?: string | null } }>(`api/session/${sessionId}/message`, cursor ? { limit: PAGE, cursor } : { order: 'asc', limit: PAGE });
      all.push(...(page.data ?? []));
      cursor = (page.data?.length ?? 0) >= PAGE ? (page.cursor?.next ?? undefined) : undefined;
    } while (cursor && all.length < MAX_MESSAGES);
    return all;
  }

  async getMessages(sessionId: string): Promise<ChatMessage[]> {
    const [session, raw] = await Promise.all([this.client.get<{ data: V2Session }>(`api/session/${sessionId}`).catch(() => undefined), this.rawMessages(sessionId)]);
    if (session?.data) this.remember(session.data);
    void this.replayPending(sessionId);
    const messages = mapV2Messages(sessionId, raw, session?.data?.revert?.messageID);
    // What the sub-agents of this conversation did, and whether they are done, is in their own sessions.
    await hydrateAgents(messages, async (child) => {
      const history = await this.rawMessages(child);
      const end = history[history.length - 1];
      return { messages: mapV2Messages(child, history), status: end?.type !== 'idle' ? 'running' : end.outcome === 'succeeded' ? 'completed' : 'error' };
    });
    this.subagents.adopt(sessionId, messages);
    return messages;
  }

  /** A sub-agent's own session, as it stands. Nothing else is touched: it is only read. */
  async agentTranscript(childSessionId: string): Promise<ChatMessage[]> {
    return mapV2Messages(childSessionId, await this.rawMessages(childSessionId));
  }

  /** Requests raised before we connected, or while another session was open. */
  private async replayPending(sessionId: string): Promise<void> {
    const [perms, forms] = await Promise.all([
      this.client.get<{ data: V2Permission[] }>(`api/session/${sessionId}/permission`).catch(() => undefined),
      this.client.get<{ data: V2Form[] }>(`api/session/${sessionId}/form`).catch(() => undefined),
    ]);
    for (const p of perms?.data ?? []) this.emit({ type: 'permission.asked', request: mapV2Permission(p) });
    for (const f of forms?.data ?? []) this.askForm(f);
  }

  /* ----------------------------------------------------------------- catalog */

  async listProviders(): Promise<ProviderInfo[]> {
    const [models, providers] = await Promise.all([
      this.client.get<{ data?: OcApiModel[] }>('api/model', this.where()),
      this.client.get<{ data?: { id: string; name?: string }[] }>('api/provider', this.where()).catch(() => undefined),
    ]);
    const names = Object.fromEntries((providers?.data ?? []).filter((p) => p?.id).map((p) => [p.id, p.name || p.id]));
    const list = mergeProviderLists([], Array.isArray(models?.data) ? models.data : [], names);
    // How each provider is connected, for the model button's card. A provider's integration has its id, or names it.
    const integrations = await this.integrations().catch(() => [] as V2Integration[]);
    const via = new Map((providers?.data ?? []).map((p) => [p.id, (p as { integrationID?: string }).integrationID ?? p.id]));
    return list.map((p) => {
      const integration = integrations.find((i) => i.id === (via.get(p.id) ?? p.id));
      return { ...p, signIn: v2SignIn(integration) ?? (p.id === 'opencode' && !integration?.connections?.length ? 'Free models, no sign-in' : 'opencode sign-in') };
    });
  }

  async integrations(): Promise<V2Integration[]> {
    return (await this.client.get<{ data?: V2Integration[] }>('api/integration', this.where())).data ?? [];
  }

  async connections(): Promise<string> {
    return connectionsKey(await this.integrations().catch(() => undefined));
  }

  async listConnectableProviders(): Promise<ProviderInfo[]> {
    return (await this.integrations())
      .map(mapV2Integration)
      .filter((p) => (p.authMethods ?? []).length > 0)
      .sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
  }

  async setProviderApiKey(providerId: string, apiKey: string, answers?: Record<string, unknown>): Promise<void> {
    await this.client.post(`api/integration/${encodeURIComponent(providerId)}/connect/key`, { key: apiKey, ...(hasKeys(answers) ? { answer: answers } : {}) }, { query: this.where() });
    this.emit({ type: 'catalog.changed' });
  }

  async connectExternal(providerId: string, methodId: string, answers?: Record<string, unknown>): Promise<void> {
    await this.client.post(`api/integration/${encodeURIComponent(providerId)}/connect/external`, { methodID: methodId, ...(hasKeys(answers) ? { answer: answers } : {}) }, { query: this.where() });
    this.emit({ type: 'catalog.changed' });
  }

  async beginSignIn(providerId: string, methodId: string, answers?: Record<string, unknown>): Promise<SignInAttempt> {
    const res = await this.client.post<{ data: { attemptID: string; url: string; instructions?: string; mode?: string; time?: { expires?: number | string } } }>(
      `api/integration/${encodeURIComponent(providerId)}/connect/oauth`,
      { methodID: methodId, ...(hasKeys(answers) ? { answer: answers } : {}) },
      { query: this.where(), timeoutMs: 60_000 },
    );
    const a = res.data;
    return { id: a.attemptID, url: a.url, instructions: a.instructions?.trim() || undefined, mode: a.mode === 'code' ? 'code' : 'auto', expiresAt: typeof a.time?.expires === 'number' ? a.time.expires : undefined };
  }

  async finishSignIn(providerId: string, attempt: SignInAttempt, code?: string, signal?: AbortSignal): Promise<void> {
    const base = `api/integration/${encodeURIComponent(providerId)}/connect/oauth/${encodeURIComponent(attempt.id)}`;
    if (code !== undefined) await this.client.post(`${base}/complete`, { code }, { query: this.where(), timeoutMs: 60_000, signal });
    const deadline = attempt.expiresAt ?? Date.now() + 15 * 60_000;
    for (;;) {
      if (signal?.aborted) throw new EngineError('The sign-in was cancelled.');
      const res = await this.client.request<{ data: { status: string; message?: string } }>('GET', base, { query: this.where(), signal });
      const status = res.data?.status;
      if (status === 'complete') break;
      if (status === 'failed') throw new EngineError(res.data.message || 'The sign-in failed.');
      if (status === 'expired' || Date.now() > deadline) throw new EngineError('The sign-in expired before it was finished.', 'Start it again from /providers.');
      await sleep(SIGN_IN_POLL_MS, signal);
    }
    this.emit({ type: 'catalog.changed' });
  }

  async cancelSignIn(providerId: string, attemptId: string): Promise<void> {
    await this.client.request('DELETE', `api/integration/${encodeURIComponent(providerId)}/connect/oauth/${encodeURIComponent(attemptId)}`, { query: this.where() }).catch(() => undefined);
  }

  async defaultModel(): Promise<ModelRef | undefined> {
    const res = await this.client.get<{ data?: V2ModelRef | null }>('api/model/default', this.where());
    return v2ModelRef(res.data ?? undefined);
  }

  async listAgents(): Promise<AgentInfo[]> {
    const res = await this.client.get<{ data?: { id: string; name?: string; description?: string; mode?: string; hidden?: boolean }[] }>('api/agent', this.where());
    return (res.data ?? []).filter((a) => a.mode !== 'subagent' && !a.hidden).map((a) => ({ name: a.id, description: a.description }));
  }

  async listCommands(): Promise<SlashCommand[]> {
    const res = await this.client.get<{ data?: { name: string; description?: string }[] }>('api/command', this.where()).catch(() => undefined);
    return (res?.data ?? []).map((c) => ({ name: c.name, description: c.description ?? '', source: 'engine' as const, argumentHint: /\[|</.test(c.description ?? '') ? '[arguments]' : undefined }));
  }

  /* --------------------------------------------------------------- prompting */

  /** Point the session at the model, thinking level and agent of this turn, when they differ. */
  private async select(sessionId: string, input: PromptInput): Promise<void> {
    let current = this.selections.get(sessionId);
    if (!current) {
      const s = await this.client.get<{ data: V2Session }>(`api/session/${sessionId}`).catch(() => undefined);
      current = { model: s?.data?.model, agent: s?.data?.agent };
    }
    const next: Selection = { ...current };
    if (input.model) {
      const variant = input.effort || undefined;
      const m = current.model;
      // No model on the session and no thinking level asked for: still set it, the default may be another model.
      if (!m || m.id !== input.model.modelId || m.providerID !== input.model.providerId || (m.variant && m.variant !== 'default' ? m.variant : undefined) !== variant) {
        next.model = { id: input.model.modelId, providerID: input.model.providerId, ...(variant ? { variant } : {}) };
        await this.client.post(`api/session/${sessionId}/model`, { model: next.model });
      }
    }
    if (input.agent && input.agent !== current.agent) {
      await this.client.post(`api/session/${sessionId}/agent`, { agent: input.agent });
      next.agent = input.agent;
    }
    this.selections.set(sessionId, next);
  }

  async sendPrompt(sessionId: string, input: PromptInput): Promise<void> {
    if (!input.text && input.attachments.length === 0) return;
    await this.select(sessionId, input);
    const files = await Promise.all(input.attachments.map((a) => toV2File(a, this.serverOs ?? osOfPath(this.directory) ?? hostOs())));
    await this.client.post(`api/session/${sessionId}/prompt`, { text: input.text, ...(files.length ? { files } : {}) });
  }

  async runCommand(sessionId: string, name: string, args: string, input: PromptInput): Promise<void> {
    await this.select(sessionId, input);
    const files = await Promise.all(input.attachments.map((a) => toV2File(a, this.serverOs ?? osOfPath(this.directory) ?? hostOs())));
    await this.client.post(`api/session/${sessionId}/command`, { name, text: args, ...(files.length ? { files } : {}) });
  }

  /**
   * "Steer now": a prompt sent while the session works goes to its inbox, and the server hands
   * it to the model after the current step, in the same turn. When the session is not working
   * the caller sends the message as usual.
   */
  async steer(sessionId: string, input: PromptInput): Promise<boolean> {
    if ((await this.sessionActivity(sessionId)) === 'idle') return false;
    await this.sendPrompt(sessionId, input);
    return true;
  }

  async abort(sessionId: string): Promise<void> {
    // Stop means everything of the turn: the agents it left working in the background too.
    const agents = this.subagents.running(sessionId);
    await Promise.all([this.client.post(`api/session/${sessionId}/interrupt`), ...agents.map((id) => this.client.post(`api/session/${id}/interrupt`).catch(() => undefined))]);
  }

  async sessionActivity(sessionId: string): Promise<SessionActivity> {
    const res = await this.client.get<{ data?: Record<string, { type?: string }> }>('api/session/active');
    const active = res?.data ?? {};
    const type = active[sessionId]?.type;
    if (type) return type === 'retry' ? 'retry' : 'busy';
    // The conversation's own model is idle; an agent it launched in the background may still be at work.
    return this.subagents.running(sessionId).some((id) => active[id]?.type) ? 'busy' : 'idle';
  }

  async replyPermission(sessionId: string, requestId: string, reply: PermissionReply): Promise<void> {
    await this.client.post(`api/session/${sessionId}/permission/${requestId}/reply`, { decision: reply });
    this.emit({ type: 'permission.resolved', sessionId, requestId });
  }

  async replyQuestion(sessionId: string, requestId: string, answers: string[][] | null): Promise<void> {
    const base = `api/session/${sessionId}/form/${requestId}`;
    if (answers === null) await this.client.request('DELETE', base);
    else {
      const form = this.forms.get(requestId) ?? (await this.client.get<{ data: V2Form }>(base)).data;
      await this.client.post(`${base}/reply`, { answer: formAnswer(form, answers) });
    }
    this.forms.delete(requestId);
    this.emit({ type: 'question.resolved', sessionId, requestId });
  }

  async forkSession(sessionId: string, messageId?: string): Promise<SessionInfo> {
    return this.remember((await this.client.post<{ data: V2Session }>(`api/session/${sessionId}/fork`, messageId ? { before: messageId } : {})).data);
  }

  async compactSession(sessionId: string): Promise<void> {
    await this.client.post(`api/session/${sessionId}/compact`, {});
  }

  /** Undo is staged: the last exchange is hidden and its file changes rolled back until the next prompt, or `redo`. */
  async undo(sessionId: string): Promise<void> {
    const raw = await this.rawMessages(sessionId);
    const session = await this.client.get<{ data: V2Session }>(`api/session/${sessionId}`).catch(() => undefined);
    const staged = session?.data?.revert?.messageID;
    const visible = staged ? raw.slice(0, Math.max(0, raw.findIndex((m) => m.id === staged))) : raw;
    const last = visible.filter((m) => m.type === 'user').pop();
    if (!last) throw new EngineError('Nothing to undo.');
    await this.client.post(`api/session/${sessionId}/revert/stage`, { messageID: last.id, files: true });
  }

  /** Files back, conversation kept: the staged revert runs in a throw-away copy (see the OpenCode 1 engine). */
  async rewindFiles(sessionId: string, messageId: string): Promise<RewindResult> {
    const at = (await this.rawMessages(sessionId)).findIndex((m) => m.id === messageId);
    if (at < 0) throw new EngineError('That message is no longer in this session.');
    const copy = (await this.client.post<{ data: V2Session }>(`api/session/${sessionId}/fork`, {})).data;
    try {
      const target = (await this.rawMessages(copy.id))[at];
      if (!target || target.type !== 'user') throw new EngineError('opencode could not find that message in its copy of the session.');
      await this.client.post(`api/session/${copy.id}/revert/stage`, { messageID: target.id, files: true });
    } finally {
      await this.deleteSession(copy.id).catch(() => undefined);
    }
    return {};
  }

  async redo(sessionId: string): Promise<void> {
    await this.client.request('DELETE', `api/session/${sessionId}/revert`);
  }

  /* --------------------------------------------------------------------- mcp */

  async listMcp(): Promise<McpServerInfo[]> {
    return mapV2Mcp((await this.client.get<{ data?: { name: string; status?: { status?: string; error?: string } }[] }>('api/mcp', this.where())).data ?? []);
  }

  async setMcpEnabled(name: string, enabled: boolean): Promise<void> {
    await this.client.post(`api/experimental/mcp/${encodeURIComponent(name)}/${enabled ? 'connect' : 'disconnect'}`, {}, { query: this.where() });
    this.emit({ type: 'mcp.changed' });
  }

}

function hasKeys(o: Record<string, unknown> | undefined): o is Record<string, unknown> {
  return !!o && Object.keys(o).length > 0;
}

function describe(err: V2Error): string {
  const text = err.message || err.type || 'opencode reported an error';
  return err.status && !text.includes(String(err.status)) ? `${text} (HTTP ${err.status})` : text;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** An attachment as OpenCode 2's prompt takes it: a `file:` or `data:` URI the server reads itself. */
export async function toV2File(a: Attachment, os: ServerOs = hostOs(), platform: NodeJS.Platform = process.platform): Promise<{ uri: string; name: string }> {
  if (a.dataUrl) return { uri: a.dataUrl, name: a.name };
  const inline = (text: string) => ({ uri: `data:text/plain;base64,${Buffer.from(text, 'utf8').toString('base64')}`, name: a.name });
  // A PDF from the + menu carries its text, which every model can read.
  if (a.text !== undefined && (!a.path || a.range || a.mime === 'application/pdf')) return inline(a.text);
  if (a.path && a.range) {
    // The server takes whole files; a line range is cut here.
    try {
      const lines = (await fs.readFile(a.path, 'utf8')).split(/\r?\n/);
      return inline(lines.slice(Math.max(0, a.range.startLine - 1), a.range.endLine).join('\n'));
    } catch {
      /* unreadable: send the file and let the server report it */
    }
  }
  // A file the server cannot open by its path (a network share or WSL folder on Windows) goes as its content.
  const url = fileUrlFor(a.path, os, platform);
  return { uri: url ? url.toString() : (await inlineAttachment(a)).url, name: a.name };
}
