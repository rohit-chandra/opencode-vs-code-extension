import { existsSync } from 'node:fs';
import { Emitter } from './emitter';
import type { Disposable } from './emitter';
import type { Engine, EngineContext } from './engine';
import { EngineError, errorMessage } from './engine';
import { newId } from './ids';
import type { Pricing } from './listPrices';
import { LocalSessionStore } from './localSessions';
import type { StoredSession } from './localSessions';
import { cleanMessageText } from '../shared/sessionTitle';
import { clipOutput } from '../shared/steps';
import { truncate } from './slashCommands';
import { estimateCost } from './usageLedger';
import type { FormReply, FormRequest } from '../shared/elicitation';
import type { PlanReply } from '../shared/plan';
import { QUESTIONS_SKIPPED, answersAsText, parseQuestions } from '../shared/questions';
import { addUsage, approvalMode, emptyUsage } from '../shared/types';
import type {
  AgentInfo,
  ChatMessage,
  EngineCapabilities,
  EngineEvent,
  EngineId,
  EngineStatus,
  McpServerInfo,
  ModelRef,
  Part,
  PermissionReply,
  PermissionRequest,
  PromptInput,
  ProviderInfo,
  QuestionItem,
  SessionActivity,
  SessionInfo,
  SlashCommand,
  SubAgentRun,
  TokenUsage,
  ToolPart,
  ToolStatus,
} from '../shared/types';

/** What a translator may set on a tool call. `sub` is merged into what is already known of the call's sub-agent. */
export interface ToolPatch {
  tool?: string;
  status?: ToolStatus;
  title?: string;
  input?: unknown;
  output?: string;
  error?: string;
  /** The call was made by the sub-agent that this other call started. */
  parentCallId?: string;
  sub?: Partial<SubAgentRun>;
}

/** Helper handed to `runTurn` for building the assistant message while streaming. */
export class AssistantWriter {
  private current: Extract<Part, { type: 'text' | 'reasoning' }> | undefined;
  private tools = new Map<string, ToolPart>();
  /** The message each tool call's part is in: after a steering message the reply goes on in a new one. */
  private owners = new Map<string, ChatMessage>();
  usage: TokenUsage = emptyUsage();
  private hasUsage = false;

  constructor(
    /** The message being written; `continueIn` moves on to the next one. */
    public message: ChatMessage,
    private readonly emit: (event: EngineEvent) => void,
  ) {}

  /**
   * Go on writing the reply in `next`: the user handed the agent a message while it worked
   * (see `LocalEngine.landSteering`). Tool calls already started stay in their own message.
   */
  continueIn(next: ChatMessage): void {
    this.current = undefined;
    this.message = next;
  }

  private append(type: 'text' | 'reasoning', delta: string): void {
    if (!delta) return;
    if (!this.current || this.current.type !== type) {
      const part: Extract<Part, { type: 'text' | 'reasoning' }> = { id: newId('prt'), type, text: delta };
      this.current = part;
      this.message.parts.push(part);
      this.emit({ type: 'part.updated', sessionId: this.message.sessionId, messageId: this.message.id, part: { ...part } });
      return;
    }
    this.current.text += delta;
    this.emit({ type: 'part.delta', sessionId: this.message.sessionId, messageId: this.message.id, partId: this.current.id, delta });
  }

  text(delta: string): void {
    this.append('text', delta);
  }

  reasoning(delta: string): void {
    this.append('reasoning', delta);
  }

  /** Close the current text block so the next delta starts a new part. */
  breakText(): void {
    this.current = undefined;
  }

  tool(callId: string, patch: ToolPatch): void {
    this.current = undefined;
    let part = this.tools.get(callId);
    if (!part) {
      part = { id: newId('prt'), type: 'tool', tool: patch.tool ?? 'tool', callId, status: patch.status ?? 'running', startedAt: Date.now() };
      this.tools.set(callId, part);
      this.owners.set(callId, this.message);
      this.message.parts.push(part);
    }
    const owner = this.owners.get(callId) ?? this.message;
    const { sub, ...rest } = patch;
    Object.assign(part, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
    if (rest.output) part.output = clipOutput(rest.output);
    // A fresh object every time: the copies already handed out must not change under their readers.
    if (sub) part.sub = { status: 'running', ...part.sub, ...Object.fromEntries(Object.entries(sub).filter(([, v]) => v !== undefined)) };
    if ((part.status === 'completed' || part.status === 'error') && !part.endedAt) part.endedAt = Date.now();
    this.emit({ type: 'part.updated', sessionId: owner.sessionId, messageId: owner.id, part: { ...part } });
  }

  hasTool(callId: string): boolean {
    return this.tools.has(callId);
  }

  /** The sub-agent a tool call started, if it started one. */
  subAgent(callId: string): SubAgentRun | undefined {
    return this.tools.get(callId)?.sub;
  }

  /** Mark tools that never reported a result (aborted turn) so they do not spin forever. */
  finishOpenTools(error: string): void {
    for (const part of this.tools.values()) {
      const open = part.status === 'pending' || part.status === 'running';
      const agentOpen = part.sub?.status === 'running';
      if (open || agentOpen) this.tool(part.callId, { ...(open ? { status: 'error' as const, error } : {}), ...(agentOpen ? { sub: { status: 'error' as const } } : {}) });
    }
  }

  notice(level: 'info' | 'warn' | 'error', text: string): void {
    this.current = undefined;
    const part: Part = { id: newId('prt'), type: 'notice', level, text };
    this.message.parts.push(part);
    this.emit({ type: 'part.updated', sessionId: this.message.sessionId, messageId: this.message.id, part });
  }

  addUsage(u: Partial<TokenUsage>): void {
    this.usage = addUsage(this.usage, u);
    this.hasUsage = true;
  }

  setUsage(u: TokenUsage): void {
    this.usage = u;
    this.hasUsage = true;
  }

  get usageKnown(): boolean {
    return this.hasUsage;
  }

  /** Size of the model's context after the last model call of this turn, and how many calls the turn took. */
  context: { tokens: number; calls: number } | undefined;

  /**
   * Record one model call: `tokens` is what it read (fresh, cached and newly cached input)
   * plus what it wrote. The last call's size is the context the next message starts from.
   */
  modelCall(tokens: number): void {
    this.context = { tokens: Math.max(0, Math.round(tokens)), calls: (this.context?.calls ?? 0) + 1 };
  }
}

export interface ForkCut {
  ids: Map<string, string>;
  before?: string;
}

export interface Turn {
  session: StoredSession;
  input: PromptInput;
  user: ChatMessage;
  assistant: AssistantWriter;
  signal: AbortSignal;
  model: ModelRef | undefined;
}

/**
 * Base class for engines whose sessions are stored by the extension (direct BYOK, VS Code
 * LM, Claude Code, Codex). Subclasses implement `runTurn`; this class handles session
 * persistence, message bookkeeping, events, aborts, titles and usage reporting.
 */
export abstract class LocalEngine implements Engine {
  abstract readonly id: EngineId;
  abstract readonly capabilities: EngineCapabilities;

  protected emitter = new Emitter<EngineEvent>();
  protected state: EngineStatus;
  private _store: LocalSessionStore | undefined;
  private running = new Map<string, AbortController>();
  /** Messages handed to a working session (`steer`), oldest first, until the turn reads them. */
  private inbox = new Map<string, (PromptInput & { id: string })[]>();
  private pendingPermissions = new Map<string, { sessionId: string; resolve: (reply: PermissionReply) => void }>();

  constructor(protected readonly ctx: EngineContext, id: EngineId) {
    this.state = { engine: id, state: 'idle' };
  }

  protected get store(): LocalSessionStore {
    this._store ??= new LocalSessionStore(this.ctx.storageDir, this.id, this.ctx.cwd() ?? '', keepDays(this.ctx.config<number>('sessions.keepDays', 30)), this.cliRefKey);
    return this._store;
  }

  /* ---------------------------------------- conversations the engine's CLI keeps itself */

  /**
   * Engines that run a CLI with a session store of its own (Claude Code, Codex) name the `meta`
   * key that holds the CLI's id of a conversation, and say how to list and read what the CLI
   * has saved for this project. Then the history here and the CLI's are one: a conversation
   * started in a terminal is listed and can be opened and continued, and one continued in a
   * terminal shows the turns made there.
   */
  protected readonly cliRefKey: string | undefined = undefined;

  protected async cliSessions(): Promise<CliSession[]> {
    return [];
  }

  protected async readCliSession(_session: CliSession, _sessionId: string, _from: number): Promise<CliTranscript> {
    return { messages: [], size: 0 };
  }

  /** The CLI's conversations of every project, each with its `directory`. */
  protected async cliAllSessions(): Promise<CliSession[]> {
    return [];
  }

  /** Every project's sessions: the ones kept here (the store knows each one's folder) and the CLI's own. */
  async listAllSessions(): Promise<SessionInfo[]> {
    const kept = await this.store.listAll();
    if (!this.cliRefKey) return kept;
    const all = await this.cliAllSessions().catch(() => [] as CliSession[]);
    const [refs, hidden] = await Promise.all([this.store.refs(), this.store.hidden()]);
    const listed: SessionInfo[] = all.filter((c) => c.directory && !refs.has(c.cliId) && !hidden.has(c.cliId)).map((c) => ({ id: CLI_PREFIX + c.cliId, engine: this.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, directory: c.directory }));
    return [...kept, ...listed].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** A session of another project, to read: nothing is taken into this workspace's sessions. */
  async peekMessages(session: SessionInfo): Promise<ChatMessage[]> {
    const kept = await this.store.peek(session.id);
    if (kept) return kept;
    if (!this.cliRefKey || !session.id.startsWith(CLI_PREFIX)) return [];
    const cliId = session.id.slice(CLI_PREFIX.length);
    const found = (await this.cliAllSessions()).find((c) => c.cliId === cliId);
    return found ? (await this.readCliSession(found, session.id, 0)).messages : [];
  }

  /** The CLI's conversations of this project that are not kept here yet and were not deleted here. */
  private async foreignSessions(): Promise<CliSession[]> {
    if (!this.cliRefKey) return [];
    // The history asks often (every change of a session); the CLI's folder is looked through at most every few seconds.
    if (!this.cliListed || Date.now() - this.cliListed.at > CLI_LIST_TTL_MS) {
      const list = await this.cliSessions().catch((e) => (this.ctx.log.warn(`[${this.id}] could not read the CLI's sessions: ${errorMessage(e)}`), [] as CliSession[]));
      this.cliListed = { at: Date.now(), list };
    }
    const all = this.cliListed.list;
    if (all.length === 0) return [];
    const [refs, hidden] = await Promise.all([this.store.refs(), this.store.hidden()]);
    return all.filter((c) => !refs.has(c.cliId) && !hidden.has(c.cliId));
  }

  private cliListed: { at: number; list: CliSession[] } | undefined;
  private adopting = new Map<string, Promise<StoredSession | undefined>>();

  /**
   * A session by its id. A conversation of the CLI that is only listed so far is taken into
   * the store first; one kept here that the CLI has added to since (it was continued in a
   * terminal) gets those turns appended.
   */
  protected async load(sessionId: string): Promise<StoredSession | undefined> {
    const kept = await this.store.get(sessionId);
    if (kept) return this.cliRefKey && !this.running.has(sessionId) && !this.cliWriting(sessionId) ? this.catchUp(kept) : kept;
    if (!this.cliRefKey || !sessionId.startsWith(CLI_PREFIX)) return undefined;
    let adopting = this.adopting.get(sessionId);
    if (!adopting) {
      adopting = this.adopt(sessionId).finally(() => this.adopting.delete(sessionId));
      this.adopting.set(sessionId, adopting);
    }
    return adopting;
  }

  private async adopt(sessionId: string): Promise<StoredSession | undefined> {
    const cliId = sessionId.slice(CLI_PREFIX.length);
    const found = (await this.cliSessions()).find((c) => c.cliId === cliId);
    if (!found) return undefined;
    const read = await this.readCliSession(found, sessionId, 0);
    const session: StoredSession = {
      info: { id: sessionId, engine: this.id, title: found.title, createdAt: found.createdAt, updatedAt: found.updatedAt },
      messages: read.messages,
      // `titled`: the title comes from the conversation's first message and must not be replaced by the next one.
      meta: { [this.cliRefKey!]: cliId, cliSize: read.size, titled: true },
    };
    await this.store.put(session);
    return session;
  }

  /** Append what the CLI has added to a conversation since we last looked. */
  private async catchUp(session: StoredSession): Promise<StoredSession> {
    const cliId = session.meta[this.cliRefKey!];
    if (typeof cliId !== 'string') return session;
    try {
      const found = (await this.cliSessions()).find((c) => c.cliId === cliId);
      if (!found) return session;
      const seen = session.meta.cliSize;
      if (typeof seen !== 'number') {
        // Saved before sizes were kept: everything in the file so far is taken as already here.
        session.meta.cliSize = found.size;
        await this.store.persist(session.info.id);
        return session;
      }
      if (found.size <= seen) return session;
      const read = await this.readCliSession(found, session.info.id, seen);
      session.meta.cliSize = read.size;
      if (read.messages.length) {
        session.messages.push(...read.messages);
        session.info = { ...session.info, updatedAt: Math.max(session.info.updatedAt, found.updatedAt) };
        this.emit({ type: 'session.updated', session: session.info });
        this.cliAdvanced(session.info.id);
      }
      await this.store.persist(session.info.id);
    } catch (err) {
      this.ctx.log.warn(`[${this.id}] could not read what the CLI added to this session: ${errorMessage(err)}`);
    }
    return session;
  }

  /**
   * Whether the CLI is still writing what a reply of ours left (a stopped reply winds down after
   * the chat is free again). Until it is done, its file is not read for turns made elsewhere.
   */
  protected cliWriting(_sessionId: string): boolean {
    return false;
  }

  /** The CLI added turns to a conversation by itself (it was continued in a terminal). For engines that keep a process per session. */
  protected cliAdvanced(_sessionId: string): void {
    /* nothing to do by default */
  }

  /** After a turn of ours: what the CLI wrote for it is already on screen, so it is not read back. */
  protected async markCliRead(session: StoredSession): Promise<void> {
    const cliId = this.cliRefKey ? session.meta[this.cliRefKey] : undefined;
    if (typeof cliId !== 'string') return;
    const found = (await this.cliSessions().catch(() => [] as CliSession[])).find((c) => c.cliId === cliId);
    if (found) session.meta.cliSize = found.size;
  }

  onEvent(listener: (event: EngineEvent) => void): Disposable {
    return this.emitter.event(listener);
  }

  protected emit = (event: EngineEvent): void => this.emitter.fire(event);

  status(): EngineStatus {
    return this.state;
  }

  protected setStatus(state: EngineStatus['state'], detail?: string, version?: string): EngineStatus {
    this.state = { engine: this.id, state, detail, version: version ?? this.state.version };
    this.emit({ type: 'engine.status', status: this.state });
    return this.state;
  }

  /** Decide whether the engine can be used (CLI present, provider configured, …). */
  protected abstract checkAvailability(): Promise<{ ok: boolean; detail?: string; version?: string }>;
  protected abstract runTurn(turn: Turn): Promise<void>;

  /**
   * Public list price of a model, for engines whose backend reports tokens without a cost.
   * Undefined (the default) means "unknown": the reply then shows tokens only.
   */
  protected listPricing(_model: ModelRef): Pricing | undefined | Promise<Pricing | undefined> {
    return undefined;
  }

  async start(): Promise<EngineStatus> {
    if (this.state.state === 'ready') return this.state;
    this.setStatus('starting');
    try {
      const r = await this.checkAvailability();
      return this.setStatus(r.ok ? 'ready' : 'unavailable', r.detail, r.version);
    } catch (err) {
      return this.setStatus('unavailable', errorMessage(err));
    }
  }

  async restart(): Promise<EngineStatus> {
    this.state = { engine: this.id, state: 'idle' };
    return this.start();
  }

  /** Turns in flight; shutdown waits for them to save what they have. */
  private turns = new Set<Promise<void>>();

  async dispose(): Promise<void> {
    for (const c of this.running.values()) c.abort();
    // Give stopped turns a moment to write their last state, then wait for the disk.
    await Promise.race([Promise.all([...this.turns]), new Promise((r) => setTimeout(r, 2000))]);
    await this._store?.flush().catch(() => undefined);
    this.running.clear();
    this.emitter.dispose();
  }

  async listSessions(): Promise<SessionInfo[]> {
    const kept = await this.store.list();
    const foreign = await this.foreignSessions();
    if (foreign.length === 0) return kept;
    const listed: SessionInfo[] = foreign.map((c) => ({ id: CLI_PREFIX + c.cliId, engine: this.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt }));
    return [...kept, ...listed].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async createSession(title?: string, options?: { directory?: string }): Promise<SessionInfo> {
    const now = Date.now();
    const info: SessionInfo = { id: newId('ses'), engine: this.id, title: title ?? 'New session', createdAt: now, updatedAt: now };
    await this.store.put({ info, messages: [], meta: options?.directory ? { directory: options.directory } : {} });
    this.emit({ type: 'session.updated', session: info });
    return info;
  }

  /**
   * The folder a session's agent works in: its worktree (`meta.directory`, see `createSession`)
   * while that folder is there, else the project folder.
   */
  protected cwdOf(session: { meta: Record<string, unknown> } | undefined): string | undefined {
    const dir = session?.meta.directory;
    if (typeof dir === 'string' && dir && existsSync(dir)) return dir;
    return this.ctx.cwd();
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.running.get(sessionId)?.abort();
    if (this.cliRefKey) {
      // The CLI keeps its own copy, which is not ours to delete: remember not to list it again.
      const kept = await this.store.get(sessionId);
      const cliId = kept ? kept.meta[this.cliRefKey] : sessionId.startsWith(CLI_PREFIX) ? sessionId.slice(CLI_PREFIX.length) : undefined;
      if (typeof cliId === 'string' && cliId) await this.store.hide(cliId);
    }
    await this.store.delete(sessionId);
    this.emit({ type: 'session.deleted', sessionId });
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    const s = await this.load(sessionId);
    if (!s) return;
    s.info = { ...s.info, title, updatedAt: Date.now() };
    s.meta.titled = true;
    await this.store.persist(sessionId);
    this.emit({ type: 'session.updated', session: s.info });
  }

  async getMessages(sessionId: string): Promise<ChatMessage[]> {
    return (await this.load(sessionId))?.messages ?? [];
  }

  async forkSession(sessionId: string, messageId?: string): Promise<SessionInfo> {
    const s = await this.load(sessionId);
    if (!s) throw new Error('Session not found');
    if (messageId && this.running.has(sessionId)) throw new EngineError('This session is still responding. Stop it, or wait for the reply, before forking.');
    const cut = messageId ? s.messages.findIndex((m) => m.id === messageId) : -1;
    if (messageId && cut < 0) throw new EngineError('That message is no longer in this session.');
    const now = Date.now();
    const info: SessionInfo = { id: newId('ses'), engine: this.id, title: `${s.info.title} (fork)`, createdAt: now, updatedAt: now, parentId: undefined };
    const kept = messageId ? s.messages.slice(0, cut) : s.messages;
    const ids = new Map<string, string>();
    const messages = (JSON.parse(JSON.stringify(kept)) as ChatMessage[]).map((m) => {
      const id = newId('msg');
      ids.set(m.id, id);
      return { ...m, sessionId: info.id, id, usage: undefined };
    });
    const meta = this.forkMeta(JSON.parse(JSON.stringify(s.meta)), { ids, before: messageId });
    await this.store.put({ info, messages, meta });
    this.emit({ type: 'session.updated', session: info });
    return info;
  }

  /**
   * Subclasses can drop engine-private state that must not be shared between forks.
   * `ids` maps each kept message's id to its id in the fork; `before` is the message the
   * fork ends in front of (absent for a copy of the whole session).
   */
  protected forkMeta(meta: Record<string, unknown>, _fork: ForkCut): Record<string, unknown> {
    return meta;
  }

  abstract listProviders(): Promise<ProviderInfo[]>;

  async defaultModel(): Promise<ModelRef | undefined> {
    const p = (await this.listProviders()).find((x) => x.models.length > 0);
    return p ? { providerId: p.id, modelId: p.models[0].modelId } : undefined;
  }

  async listAgents(): Promise<AgentInfo[]> {
    return [];
  }

  async listCommands(): Promise<SlashCommand[]> {
    return [];
  }

  async listMcp(): Promise<McpServerInfo[]> {
    return [];
  }

  async setMcpEnabled(_name: string, _enabled: boolean): Promise<void> {
    throw new Error('This engine cannot toggle MCP servers.');
  }

  /** Engine-defined slash commands are passed through as prompt text by default. */
  runCommand(sessionId: string, name: string, args: string, input: PromptInput): Promise<void> {
    return this.sendPrompt(sessionId, { ...input, text: `/${name}${args ? ' ' + args : ''}` });
  }

  async sendPrompt(sessionId: string, input: PromptInput): Promise<void> {
    const session = await this.load(sessionId);
    if (!session) throw new Error('Session not found');
    if (this.running.has(sessionId)) throw new Error('This session is still responding. Stop it first.');
    const controller = new AbortController();
    this.running.set(sessionId, controller);

    const now = Date.now();
    const user: ChatMessage = {
      id: newId('msg'),
      sessionId,
      role: 'user',
      createdAt: now,
      completedAt: now,
      model: input.model,
      parts: [
        ...(input.text ? [{ id: newId('prt'), type: 'text' as const, text: input.text }] : []),
        ...input.attachments.map((a) => ({ id: newId('prt'), type: 'file' as const, filename: a.name, mime: a.mime, url: a.path })),
      ],
    };
    const assistantMessage: ChatMessage = { id: newId('msg'), sessionId, role: 'assistant', createdAt: now + 1, parts: [], model: input.model, agent: input.agent };
    session.messages.push(user, assistantMessage);
    if (!session.meta.titled && session.messages.length <= 2 && input.text) {
      // Until the session gets its name (see `SessionNamer`) it goes by what the user wrote, without
      // what tools put around it. With automatic names switched off it is the message as it was sent.
      const said = this.ctx.config<boolean>('sessions.autoName', true) !== false ? cleanMessageText(input.text) : '';
      session.info = { ...session.info, title: truncate(said || input.text, 60) };
    }
    session.info = { ...session.info, updatedAt: now };
    this.emit({ type: 'session.updated', session: session.info });
    this.emit({ type: 'message.updated', message: structuredClone(user) });
    this.emit({ type: 'message.updated', message: structuredClone(assistantMessage) });
    this.emit({ type: 'session.status', sessionId, activity: 'busy' });

    // Save right away, and every few seconds while the reply streams, so closing VS Code
    // in the middle of a reply keeps the conversation.
    this.store.pin(sessionId);
    const save = () => this.store.persist(sessionId).catch((e) => this.ctx.log.warn(`Could not save session: ${errorMessage(e)}`));
    void save();
    const autosave = setInterval(() => void save(), 3000);

    const writer = new AssistantWriter(assistantMessage, this.emit);
    // Run detached: callers get control back as soon as the turn has started.
    const turn = (async () => {
      try {
        await this.runTurn({ session, input, user, assistant: writer, signal: controller.signal, model: input.model });
      } catch (err) {
        if (!controller.signal.aborted) {
          writer.message.error = errorMessage(err);
          this.ctx.log.error(`[${this.id}] turn failed: ${errorMessage(err)}`);
        }
      } finally {
        clearInterval(autosave);
        // Messages handed over too late for this turn go back to the chat, which sends them next.
        const unread = this.inbox.get(sessionId) ?? [];
        this.inbox.delete(sessionId);
        this.running.delete(sessionId);
        this.cancelPermissions(sessionId);
        const last = writer.message;
        if (controller.signal.aborted) {
          writer.finishOpenTools('Stopped');
          writer.notice('info', 'Stopped');
        }
        last.completedAt = Date.now();
        if (writer.usageKnown) {
          let usage = writer.usage;
          // The engine counted tokens but gave no cost: estimate one from list prices.
          if (!usage.cost && input.model && this.ctx.config<boolean>('usage.estimateCost', true)) {
            const cost = estimateCost(usage, await Promise.resolve(this.listPricing(input.model)).catch(() => undefined));
            if (cost > 0) usage = { ...usage, cost };
          }
          last.usage = usage;
        }
        if (writer.context && writer.context.tokens > 0) {
          last.contextTokens = writer.context.tokens;
          last.calls = writer.context.calls;
        }
        session.info = { ...session.info, updatedAt: last.completedAt };
        await this.markCliRead(session).catch(() => undefined);
        await save();
        this.store.unpin(sessionId);
        this.emit({ type: 'message.updated', message: structuredClone(last) });
        if (last.usage && last.model) {
          this.emit({ type: 'usage', sessionId, messageId: last.id, model: last.model, usage: last.usage });
        }
        this.emit({ type: 'session.updated', session: session.info });
        if (unread.length) this.emit({ type: 'steer.returned', sessionId, ids: unread.map((m) => m.id) });
        this.emit({ type: 'session.status', sessionId, activity: 'idle' });
      }
    })();
    this.turns.add(turn);
    void turn.finally(() => this.turns.delete(turn));
  }

  async abort(sessionId: string): Promise<void> {
    this.running.get(sessionId)?.abort();
  }

  /**
   * "Steer now": keep the message for the turn that is running, which reads it after its current
   * step (`landSteering`). Engines that cannot take one say so in `capabilities.steer`.
   */
  async steer(sessionId: string, input: PromptInput & { id: string }): Promise<boolean> {
    if (!this.capabilities.steer || !this.running.has(sessionId)) return false;
    const box = this.inbox.get(sessionId) ?? [];
    box.push(input);
    this.inbox.set(sessionId, box);
    if (await this.onSteer(sessionId, input)) return true;
    // The engine could not pass it on: it is the chat's again.
    const left = (this.inbox.get(sessionId) ?? []).filter((m) => m !== input);
    if (left.length) this.inbox.set(sessionId, left);
    else this.inbox.delete(sessionId);
    return false;
  }

  /**
   * A message was handed to a working session. Engines that pass it on at once (a CLI's stdin) do
   * it here and say whether it went; the others read it from the inbox between steps.
   */
  protected onSteer(_sessionId: string, _input: PromptInput & { id: string }): boolean | Promise<boolean> {
    return true;
  }

  /** Whether messages are waiting to be read by the running turn. */
  protected hasSteering(sessionId: string): boolean {
    return (this.inbox.get(sessionId)?.length ?? 0) > 0;
  }

  /**
   * The turn reads the messages handed to it (all of them, or the next `count`): each becomes a
   * user message of the conversation at this point, marked `steered`, and the reply goes on in
   * a new assistant message after it. Returns them, for the engine to put in its next request.
   */
  protected landSteering(turn: Turn, count = Infinity): (PromptInput & { id: string })[] {
    const sid = turn.session.info.id;
    const box = this.inbox.get(sid) ?? [];
    const taken = box.splice(0, count);
    if (box.length === 0) this.inbox.delete(sid);
    for (const input of taken) {
      const now = Date.now();
      const before = turn.assistant.message;
      before.completedAt = now;
      // An empty reply so far (the agent was still thinking) is not worth a message of its own.
      if (before.parts.length === 0) {
        turn.session.messages = turn.session.messages.filter((m) => m !== before);
        this.emit({ type: 'message.removed', sessionId: sid, messageId: before.id });
      } else this.emit({ type: 'message.updated', message: structuredClone(before) });
      const user: ChatMessage = {
        id: newId('msg'),
        sessionId: sid,
        role: 'user',
        createdAt: now,
        completedAt: now,
        model: input.model,
        steered: true,
        parts: [
          ...(input.text ? [{ id: newId('prt'), type: 'text' as const, text: input.text }] : []),
          ...input.attachments.map((a) => ({ id: newId('prt'), type: 'file' as const, filename: a.name, mime: a.mime, url: a.path })),
        ],
      };
      const next: ChatMessage = { id: newId('msg'), sessionId: sid, role: 'assistant', createdAt: now + 1, parts: [], model: before.model, agent: before.agent };
      turn.session.messages.push(user, next);
      this.emit({ type: 'message.updated', message: structuredClone(user) });
      this.emit({ type: 'message.updated', message: structuredClone(next) });
      turn.assistant.continueIn(next);
    }
    return taken;
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  async sessionActivity(sessionId: string): Promise<SessionActivity> {
    return this.running.has(sessionId) ? 'busy' : 'idle';
  }

  /* ------------------------------------------------------------ permissions */

  /** Ask the user before running a tool. Resolves to 'reject' when the turn is aborted. */
  protected askPermission(sessionId: string, request: Omit<PermissionRequest, 'id' | 'sessionId'>, signal: AbortSignal): Promise<PermissionReply> {
    // Auto mode: proceed without asking, like the Claude app's auto mode.
    // A command the guard flags is asked about in Auto mode too (see `src/shared/commandGuard.ts`).
    if (approvalMode(this.ctx.config<string>('approvals', 'ask')) === 'auto' && !this.ctx.safety?.requestDanger(request)) {
      this.ctx.log.info(`Auto-approved: ${request.title}`);
      return Promise.resolve(signal.aborted ? 'reject' : 'once');
    }
    const id = newId('per');
    return new Promise<PermissionReply>((resolve) => {
      const done = (reply: PermissionReply) => {
        if (!this.pendingPermissions.delete(id)) return;
        signal.removeEventListener('abort', onAbort);
        this.emit({ type: 'permission.resolved', sessionId, requestId: id });
        resolve(reply);
      };
      const onAbort = () => done('reject');
      this.pendingPermissions.set(id, { sessionId, resolve: done });
      signal.addEventListener('abort', onAbort, { once: true });
      this.emit({ type: 'permission.asked', request: { ...request, id, sessionId } });
    });
  }

  async replyPermission(_sessionId: string, requestId: string, reply: PermissionReply): Promise<void> {
    this.pendingPermissions.get(requestId)?.resolve(reply);
  }

  private cancelPermissions(sessionId: string): void {
    for (const p of [...this.pendingPermissions.values()]) if (p.sessionId === sessionId) p.resolve('reject');
  }

  /* -------------------------------------------------------------- questions */

  private pendingQuestions = new Map<string, { sessionId: string; resolve: (answers: string[][] | null) => void }>();

  /**
   * Show the model's questions in the chat and wait for the answers, one list of chosen or
   * typed answers per question. Resolves to `null` when the user skips them or the turn stops.
   * Unlike a permission this is never answered automatically, in Auto mode either.
   */
  protected askQuestions(sessionId: string, questions: QuestionItem[], signal: AbortSignal): Promise<string[][] | null> {
    if (signal.aborted || questions.length === 0) return Promise.resolve(null);
    const id = newId('que');
    return new Promise<string[][] | null>((resolve) => {
      const done = (answers: string[][] | null) => {
        if (!this.pendingQuestions.delete(id)) return;
        signal.removeEventListener('abort', onAbort);
        this.emit({ type: 'question.resolved', sessionId, requestId: id });
        resolve(answers);
      };
      const onAbort = () => done(null);
      this.pendingQuestions.set(id, { sessionId, resolve: done });
      signal.addEventListener('abort', onAbort, { once: true });
      this.emit({ type: 'question.asked', request: { id, sessionId, questions } });
    });
  }

  async replyQuestion(_sessionId: string, requestId: string, answers: string[][] | null): Promise<void> {
    this.pendingQuestions.get(requestId)?.resolve(answers);
  }

  /* ---------------------------------------------------- forms and plans */

  private pendingForms = new Map<string, (reply: FormReply) => void>();

  /**
   * An MCP server asks for input: show its form in the chat and wait. The request stays until
   * the user answers or the turn stops; stopping answers `cancel`. Never answered automatically.
   */
  protected askForm(sessionId: string, form: FormRequest, signal: AbortSignal): Promise<FormReply> {
    if (signal.aborted) return Promise.resolve({ action: 'cancel' });
    const id = newId('frm');
    return new Promise<FormReply>((resolve) => {
      const done = (reply: FormReply) => {
        if (!this.pendingForms.delete(id)) return;
        signal.removeEventListener('abort', onAbort);
        this.emit({ type: 'question.resolved', sessionId, requestId: id });
        resolve(reply);
      };
      const onAbort = () => done({ action: 'cancel' });
      this.pendingForms.set(id, done);
      signal.addEventListener('abort', onAbort, { once: true });
      this.emit({ type: 'question.asked', request: { id, sessionId, questions: [], form } });
    });
  }

  async replyForm(_sessionId: string, requestId: string, reply: FormReply): Promise<void> {
    this.pendingForms.get(requestId)?.(reply);
  }

  private pendingPlans = new Map<string, (reply: PlanReply | null) => void>();

  /**
   * The agent proposes a plan and waits for the user's decision. Resolves to `null` when the
   * turn stops first. Never answered automatically, in Auto mode either.
   */
  protected askPlan(sessionId: string, plan: { text: string; callId?: string }, signal: AbortSignal): Promise<PlanReply | null> {
    if (signal.aborted) return Promise.resolve(null);
    const id = newId('pln');
    return new Promise<PlanReply | null>((resolve) => {
      const done = (reply: PlanReply | null) => {
        if (!this.pendingPlans.delete(id)) return;
        signal.removeEventListener('abort', onAbort);
        this.emit({ type: 'question.resolved', sessionId, requestId: id });
        resolve(reply);
      };
      const onAbort = () => done(null);
      this.pendingPlans.set(id, done);
      signal.addEventListener('abort', onAbort, { once: true });
      this.emit({ type: 'question.asked', request: { id, sessionId, questions: [], plan } });
    });
  }

  async replyPlan(_sessionId: string, requestId: string, reply: PlanReply): Promise<void> {
    this.pendingPlans.get(requestId)?.(reply);
  }

  /** Whether models on engines without a question tool of their own are offered `ask_user`. */
  protected offersAskUser(): boolean {
    return this.ctx.config<boolean>('chat.askQuestions', true) !== false;
  }

  /** Run a call of the built-in `ask_user` tool: what the model reads back as the tool's result. */
  protected async runAskUser(sessionId: string, input: unknown, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
    const questions = parseQuestions(input);
    if (questions.length === 0) return { text: 'ask_user needs "questions": a list with at least one { "question": "..." }.', isError: true };
    const answers = await this.askQuestions(sessionId, questions, signal);
    return { text: answers ? answersAsText(questions, answers) : QUESTIONS_SKIPPED, isError: false };
  }
}

/** A conversation as the engine's CLI keeps it in its own store. */
export interface CliSession {
  /** The CLI's own id of the conversation (what its `resume` takes). */
  cliId: string;
  file: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Size of the file in bytes when it was listed. */
  size: number;
  /** The project folder the conversation was held in. */
  directory?: string;
}

export interface CliTranscript {
  messages: ChatMessage[];
  /** How far the file was read, in bytes: the next read starts here. */
  size: number;
}

/** How long a listing of the CLI's own sessions is reused (0 in tests that need every change at once). */
export let CLI_LIST_TTL_MS = 3000;
export function setCliListTtl(ms: number): void {
  CLI_LIST_TTL_MS = ms;
}

/** Ids of conversations that are listed from the CLI's own store start with this. */
export const CLI_PREFIX = 'cli_';

function keepDays(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30;
}
