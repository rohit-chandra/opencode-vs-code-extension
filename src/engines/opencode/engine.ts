import * as path from 'node:path';
import * as os from 'node:os';
import { promises as fs } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Emitter } from '../../core/emitter';
import type { Disposable } from '../../core/emitter';
import type { AsideAnswer, Engine, EngineContext, TitleSuggestion } from '../../core/engine';
import { EngineError, errorMessage } from '../../core/engine';
import { newId } from '../../core/ids';
import { readSse } from '../../core/sse';
import { fileUrlFor, hostOs, inlineAttachment, osOfExe, osOfPath } from './fileRef';
import type { ServerOs } from './fileRef';
import type {
  AgentInfo,
  Attachment,
  ChatMessage,
  EngineCapabilities,
  EngineEvent,
  EngineStatus,
  McpServerInfo,
  ModelRef,
  PermissionReply,
  PromptInput,
  ProviderInfo,
  RewindResult,
  SessionActivity,
  SessionInfo,
  SignInAttempt,
  SlashCommand,
} from '../../shared/types';
import { OpencodeClient } from './client';
import { mapCommand, mapMcp, mapMessage, mapPart, mapPermission, mapProvider, mapQuestion, mergeProviderLists, mapSession, mapUsage, savedLoginKinds, signInLabel } from './mapping';
import type { OcApiModel, OcMessageInfo, OcPart, OcProvider, OcSession } from './mapping';
import { SubAgentTracker, hydrateAgents } from './subagents';
import { OpencodeV2 } from './v2';
import { startOpencodeServer } from './server';
import type { RunningServer } from './server';

interface OcEvent {
  type: string;
  properties?: Record<string, unknown>;
}

/**
 * Primary engine: talks to `opencode serve` over HTTP and its SSE event bus.
 * opencode owns sessions, tools, permissions, MCP and provider credentials; this class
 * only translates between its API and the normalized model in `shared/types`.
 */
/** How often the credentials file is checked for a sign-in made outside the extension. */
const CREDENTIAL_POLL_MS = 1500;

const CAPABILITIES: EngineCapabilities = { agents: true, fork: true, forkAt: true, rewind: true, checkpointed: false, share: true, undo: true, compact: true, images: true, mcpToggle: true, permissions: true, providerAuth: true, remoteSessions: true, steer: false };
/** OpenCode 2 has no share links in its API. */
// OpenCode 2 takes a message while it works (its inbox) and hands it to the model after the current step.
const CAPABILITIES_V2: EngineCapabilities = { ...CAPABILITIES, share: false, steer: true };

export class OpencodeEngine implements Engine {
  readonly id = 'opencode' as const;
  get capabilities(): EngineCapabilities {
    return this.v2 ? CAPABILITIES_V2 : CAPABILITIES;
  }

  private emitter = new Emitter<EngineEvent>();
  private state: EngineStatus = { engine: 'opencode', state: 'idle' };
  private server: RunningServer | undefined;
  private client: OpencodeClient | undefined;
  /** Set when the server is OpenCode 2: every call below goes through its API instead. */
  private v2: OpencodeV2 | undefined;
  private starting: Promise<EngineStatus> | undefined;
  private sseAbort: AbortController | undefined;
  private disposed = false;
  /** Role of each message we have seen, so part events can be attributed. */
  private roles = new Map<string, 'user' | 'assistant'>();
  private lastUserMessage = new Map<string, string>();
  /** Watches opencode's credentials file, so a sign-in made in a terminal shows up here. */
  private credentialWatch: ReturnType<typeof setInterval> | undefined;
  /** Follows the child sessions sub-agents run in (OpenCode 1; `OpencodeV2` has its own). */
  private subagents = new SubAgentTracker((event) => this.emitter.fire(event));
  /** Throw-away sessions a title request runs in (`suggestTitle`): by the title they are created with, then by id. Nothing about them is passed on. */
  private scratchTitles = new Set<string>();
  private scratchSessions = new Set<string>();

  /** How long the server gets to start, and after how long the chat says it is slow (the tests shorten both). */
  startTimeoutMs: number | undefined;
  slowStartAfterMs: number | undefined;

  constructor(private readonly ctx: EngineContext) {}

  onEvent(listener: (event: EngineEvent) => void): Disposable {
    return this.emitter.event(listener);
  }

  status(): EngineStatus {
    return this.state;
  }

  private setStatus(state: EngineStatus['state'], detail?: string): EngineStatus {
    this.state = { engine: 'opencode', state, detail, version: this.server?.version };
    this.emitter.fire({ type: 'engine.status', status: this.state });
    return this.state;
  }

  start(): Promise<EngineStatus> {
    if (this.state.state === 'ready') return Promise.resolve(this.state);
    this.starting ??= this.doStart().finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async doStart(): Promise<EngineStatus> {
    this.setStatus('starting', 'Starting opencode…');
    try {
      const directory = this.ctx.cwd() ?? this.ctx.storageDir;
      this.server = await startOpencodeServer(this.ctx, directory, {
        timeoutMs: this.startTimeoutMs,
        slowAfterMs: this.slowStartAfterMs,
        onSlow: () => {
          if (this.state.state === 'starting') this.setStatus('starting', 'opencode is taking longer than usual to start. Still waiting for it…');
        },
      });
      this.client = new OpencodeClient(this.server.connection);
      if (osOfExe(this.server.exe)) {
        this.ctx.log.warn(`${this.server.exe} is the Windows opencode, started from Linux (WSL). Attached files are sent as their content, but its tools see this folder through Windows. Install opencode inside WSL (npm i -g opencode-ai) for it to work on this folder properly.`);
      }
      if (this.server.api === 'v2') {
        this.v2 = new OpencodeV2(this.server.connection, this.server.owned, (event) => this.emitter.fire(event), this.ctx.log);
        this.v2.serverOs = osOfExe(this.server.exe);
        await this.v2.init();
      }
      // Only this server's exit counts: after a restart the old one exits late, and must not take the new one down.
      const started = this.server;
      started.onExit((reason) => {
        if (this.disposed || !this.client || (process.env.HANG_VARIANT !== 'noexit' && this.server !== started)) return;
        this.ctx.log.warn(reason);
        this.teardown();
        this.setStatus('unavailable', reason);
      });
      this.listen();
      if (this.server.owned) await this.watchCredentials();
      return this.setStatus('ready');
    } catch (err) {
      this.teardown();
      const hint = err instanceof EngineError && err.hint ? ` ${err.hint}` : '';
      this.ctx.log.error(`opencode engine failed to start: ${errorMessage(err)}${hint}`);
      return this.setStatus('unavailable', errorMessage(err) + hint);
    }
  }

  /** The saved-secrets tool can be given only to a server OpenHub starts itself. */
  vaultSupport(): { ok: boolean; why?: string } {
    if (this.ctx.config<string>('opencode.serverUrl', '').trim()) return { ok: false, why: 'OpenHub connects to an opencode server it did not start (opencodeHub.opencode.serverUrl), so it cannot give that server the tool that uses saved secrets.' };
    return { ok: true };
  }

  /**
   * opencode reads its MCP servers when it starts: when the first secret is saved, the server
   * OpenHub started is started again (with the tool), keeping every session. Removing the last
   * secret leaves the tool until the next start; it then lists nothing.
   */
  async vaultChanged(): Promise<void> {
    if (!this.server?.owned || this.server.vault || this.state.state !== 'ready') return;
    if (!this.ctx.vaultServer?.('opencode')) return;
    this.ctx.log.info('Saved secrets: starting opencode again so its agent gets the openhub_request tool.');
    await this.restart();
  }

  async restart(): Promise<EngineStatus> {
    this.teardown();
    this.state = { engine: 'opencode', state: 'idle' };
    return this.start();
  }

  /** opencode's data folder: `$XDG_DATA_HOME/opencode`, or `~/.local/share/opencode`, on every platform (Windows included). */
  dataDir(): string {
    const env = this.ctx.env ?? process.env;
    const data = env.XDG_DATA_HOME || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.local', 'share');
    return path.join(data, 'opencode');
  }

  /** Where keys saved the older way (`opencode auth login` before integrations, `PUT /auth`) live. */
  credentialsFile(): string {
    return path.join(this.dataDir(), 'auth.json');
  }

  /**
   * Sign-ins happen in a terminal, as their own process: `opencode auth login` (ChatGPT,
   * Copilot, the OpenCode Console account, API keys) and `opencode console login`. Older
   * CLIs write `auth.json`; newer ones store "integrations" in opencode's database. The server
   * we started does not notice either: keys in `auth.json` need a reload, and the chat has
   * to list the models again in both cases.
   *
   * So: a cheap check of the files every couple of seconds; when one changed, ask the server
   * which providers are connected now, and only if that changed, reload and list again. The
   * database also changes with every chat message, which is why the second step is needed.
   */
  private async watchCredentials(): Promise<void> {
    this.stopCredentialWatch();
    const dir = this.dataDir();
    const files = async () => {
      try {
        const names = (await fs.readdir(dir)).filter((n) => n === 'auth.json' || /^opencode.*\.db(-wal)?$/.test(n)).sort();
        const stats = await Promise.all(names.map(async (n) => [n, await fs.stat(path.join(dir, n)).then((st) => `${st.mtimeMs}:${st.size}`).catch(() => '-')]));
        return Object.fromEntries(stats) as Record<string, string>;
      } catch {
        return {} as Record<string, string>;
      }
    };
    const authKey = (f: Record<string, string>) => f['auth.json'] ?? 'missing';
    let lastFiles = await files();
    let lastConnections = await this.connections();
    let busy = false;
    let ticks = 0;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        const now = await files();
        // Where the data folder is not the one we watch (it differs between opencode versions
        // and platforms), there is nothing to compare: ask the server now and then instead.
        const blind = Object.keys(now).length === 0 && ++ticks % 6 === 0;
        if ((JSON.stringify(now) === JSON.stringify(lastFiles) && !blind) || timer !== this.credentialWatch) return;
        const authChanged = !this.v2 && authKey(now) !== authKey(lastFiles);
        lastFiles = now;
        const connections = await this.connections();
        const integrationsChanged = connections !== lastConnections;
        lastConnections = connections;
        if (!authChanged && !integrationsChanged) return;
        this.ctx.log.info(`opencode sign-in changed (${authChanged ? 'auth.json' : 'integrations'}); listing models again`);
        // Keys in auth.json are read when the instance starts; integrations are read live.
        if (authChanged) await this.reloadProviders();
        else this.emitter.fire({ type: 'catalog.changed' });
      })().finally(() => (busy = false));
    }, CREDENTIAL_POLL_MS);
    timer.unref?.();
    this.credentialWatch = timer;
  }

  /** Connected integrations, as a comparable string. Empty on opencode versions without integrations. */
  private async connections(): Promise<string> {
    if (!this.client) return '';
    if (this.v2) return this.v2.connections();
    const res = await this.client.get<{ data?: { id: string; connections?: unknown[] }[] }>('api/integration').catch(() => undefined);
    return (res?.data ?? [])
      .filter((i) => Array.isArray(i.connections) && i.connections.length > 0)
      .map((i) => `${i.id}:${JSON.stringify(i.connections)}`)
      .sort()
      .join('|');
  }

  private stopCredentialWatch(): void {
    if (this.credentialWatch) clearInterval(this.credentialWatch);
    this.credentialWatch = undefined;
  }

  /** Make the running server read its credentials again, then have the chat list models again. */
  async reloadProviders(): Promise<void> {
    if (!this.client) return;
    // OpenCode 2 reads credentials live.
    if (this.v2) return this.emitter.fire({ type: 'catalog.changed' });
    await this.api()
      .post('instance/dispose')
      .catch((err) => this.ctx.log.warn(`opencode could not reload its providers: ${errorMessage(err)}`));
    this.emitter.fire({ type: 'catalog.changed' });
  }

  private teardown(): void {
    this.stopCredentialWatch();
    this.sseAbort?.abort();
    this.sseAbort = undefined;
    for (const a of this.dirStreams.values()) a.abort();
    this.dirStreams.clear();
    this.server?.stop();
    this.server = undefined;
    this.serverOsAsked = undefined;
    this.client = undefined;
    this.v2 = undefined;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.teardown();
    this.emitter.dispose();
  }

  /** A client for the project folder, or, with a session of a worktree (OpenCode 1), for that session's folder. */
  private api(sessionId?: string): OpencodeClient {
    if (!this.client) throw new EngineError(this.state.detail ?? 'opencode is not running.');
    const dir = sessionId ? this.sessionDirs.get(sessionId) : undefined;
    return dir ? new OpencodeClient({ ...this.client.conn, directory: dir }) : this.client;
  }

  /* ------------------------------------------------------- worktree folders */

  /**
   * OpenCode 1 serves each folder as an instance of its own: a session made in a worktree is
   * listed, prompted and streamed only with that folder as `directory`. So the folder of each
   * such session is kept here (`sessionDirs`), and each worktree folder gets an event stream
   * of its own (`dirStreams`). OpenCode 2 keeps the folder with the session (`location`).
   */
  private sessionDirs = new Map<string, string>();
  private extraDirs: string[] = [];
  private dirStreams = new Map<string, AbortController>();

  useDirectories(directories: string[]): void {
    this.extraDirs = [...new Set(directories)];
    if (this.v2) return this.v2.useDirectories(this.extraDirs);
    this.syncDirStreams();
  }

  private syncDirStreams(): void {
    if (!this.client || this.v2) return;
    for (const [dir, abort] of this.dirStreams) {
      if (!this.extraDirs.includes(dir)) {
        abort.abort();
        this.dirStreams.delete(dir);
      }
    }
    for (const dir of this.extraDirs) if (!this.dirStreams.has(dir)) this.dirStreams.set(dir, this.stream(new OpencodeClient({ ...this.client.conn, directory: dir }).url('event'), false));
  }

  private remember(session: OcSession): OcSession {
    const main = this.client?.conn.directory;
    if (session.id && session.directory && main && session.directory !== main && this.extraDirs.includes(session.directory)) this.sessionDirs.set(session.id, session.directory);
    return session;
  }

  /* ------------------------------------------------------------------ events */

  private listen(): void {
    const client = this.api();
    this.sseAbort = this.stream(this.v2 ? this.v2.eventsUrl() : client.url('event'), true);
    this.syncDirStreams();
  }

  /** Read one event stream until it is aborted, reconnecting with a growing delay. `main`: the project's own, whose reconnect re-syncs the chat. */
  private stream(url: string, main: boolean): AbortController {
    const client = this.api();
    const abort = new AbortController();
    void (async () => {
      let delay = 500;
      let first = true;
      while (!abort.signal.aborted) {
        try {
          const res = await fetch(url, { headers: client.headers({ accept: 'text/event-stream' }), signal: abort.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          delay = 500;
          if (!first && main) this.setStatus('ready'); // tells the controller to re-sync after a reconnect
          first = false;
          for await (const msg of readSse(res, abort.signal)) {
            if (!msg.data) continue;
            let event: OcEvent;
            try {
              event = JSON.parse(msg.data) as OcEvent;
            } catch {
              continue;
            }
            // `/global/event` style envelopes wrap the event in `payload`.
            const payload = (event as unknown as { payload?: OcEvent }).payload;
            try {
              if (this.v2) this.v2.handleEvent(event);
              else this.handleEvent(payload?.type ? payload : event);
            } catch (err) {
              this.ctx.log.warn(`Failed to handle opencode event ${event.type}: ${errorMessage(err)}`);
            }
          }
        } catch (err) {
          if (abort.signal.aborted) return;
          this.ctx.log.debug(`opencode event stream interrupted: ${errorMessage(err)}`);
        }
        if (abort.signal.aborted) return;
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 10_000);
      }
    })();
    return abort;
  }

  private handleEvent(event: OcEvent): void {
    const p = event.properties ?? {};
    if (this.scratchTitles.size > 0 || this.scratchSessions.size > 0) {
      const info = p.info as { id?: string; sessionID?: string; title?: string } | undefined;
      const isSession = event.type.startsWith('session.') && !!info?.id;
      // The event that announces a throw-away session carries the title it was created with.
      if (isSession && info!.title && this.scratchTitles.has(info!.title)) this.scratchSessions.add(info!.id!);
      const sessionId = (isSession ? info!.id : undefined) ?? info?.sessionID ?? (p.part as { sessionID?: string } | undefined)?.sessionID ?? (p.sessionID as string | undefined);
      if (sessionId && this.scratchSessions.has(sessionId)) return;
    }
    switch (event.type) {
      case 'session.created':
      case 'session.updated': {
        const info = p.info as OcSession | undefined;
        if (info?.id && info.parentID) this.subagents.child(info.id);
        if (info?.id) this.emitter.fire({ type: 'session.updated', session: mapSession(this.remember(info)) });
        break;
      }
      case 'session.deleted': {
        const id = (p.info as OcSession | undefined)?.id ?? (p.sessionID as string | undefined);
        if (id) this.emitter.fire({ type: 'session.deleted', sessionId: id });
        break;
      }
      case 'message.updated': {
        const info = p.info as OcMessageInfo | undefined;
        if (!info?.id) break;
        this.roles.set(info.id, info.role);
        if (info.role === 'user') this.lastUserMessage.set(info.sessionID, info.id);
        const message = mapMessage(info);
        // A sub-agent's model call: its tokens are the agent's context so far.
        if (message.contextTokens && this.subagents.isChild(info.sessionID)) this.subagents.tokens(info.sessionID, message.contextTokens);
        this.emitter.fire({ type: 'message.updated', message, infoOnly: true });
        if (message.usage && message.model) {
          this.emitter.fire({ type: 'usage', sessionId: message.sessionId, messageId: message.id, model: message.model, usage: message.usage });
        }
        break;
      }
      case 'message.removed':
        if (p.sessionID && p.messageID) this.emitter.fire({ type: 'message.removed', sessionId: p.sessionID as string, messageId: p.messageID as string });
        break;
      case 'message.part.updated': {
        const part = p.part as OcPart | undefined;
        if (!part?.id) break;
        const mapped = mapPart(part);
        if (!mapped) break;
        if (mapped.type !== 'tool') {
          this.emitter.fire({ type: 'part.updated', sessionId: part.sessionID, messageId: part.messageID, part: mapped });
          break;
        }
        // A call made by a sub-agent is also shown on the call that started the agent.
        if (this.subagents.isChild(part.sessionID)) this.subagents.tool(part.sessionID, { callId: mapped.id, tool: mapped.tool, title: mapped.title, status: mapped.status });
        this.emitter.fire({ type: 'part.updated', sessionId: part.sessionID, messageId: part.messageID, part: this.subagents.parent(part.sessionID, part.messageID, mapped) });
        break;
      }
      case 'message.part.delta':
        if (p.field === 'text' && typeof p.delta === 'string') {
          this.emitter.fire({ type: 'part.delta', sessionId: p.sessionID as string, messageId: p.messageID as string, partId: p.partID as string, delta: p.delta });
        }
        break;
      case 'message.part.removed':
        if (p.sessionID && p.messageID && p.partID) this.emitter.fire({ type: 'part.removed', sessionId: p.sessionID as string, messageId: p.messageID as string, partId: p.partID as string });
        break;
      case 'session.status': {
        const st = p.status as { type?: string; message?: string; attempt?: number } | undefined;
        const activity = st?.type === 'busy' ? 'busy' : st?.type === 'retry' ? 'retry' : 'idle';
        this.emitter.fire({ type: 'session.status', sessionId: p.sessionID as string, activity, detail: st?.type === 'retry' ? `Retrying (attempt ${st.attempt ?? '?'}): ${st.message ?? ''}` : undefined });
        break;
      }
      case 'session.idle':
        this.emitter.fire({ type: 'session.status', sessionId: p.sessionID as string, activity: 'idle' });
        break;
      case 'session.error': {
        const err = p.error as { name?: string; data?: { message?: string } } | undefined;
        if (err?.name === 'MessageAbortedError') break;
        this.emitter.fire({ type: 'error', sessionId: p.sessionID as string | undefined, message: err?.data?.message ?? err?.name ?? 'opencode reported an error' });
        break;
      }
      case 'permission.asked':
      case 'permission.updated':
        if (p.id && p.sessionID) this.emitter.fire({ type: 'permission.asked', request: mapPermission(p as never) });
        break;
      case 'permission.replied':
        this.emitter.fire({ type: 'permission.resolved', sessionId: p.sessionID as string, requestId: (p.requestID ?? p.permissionID) as string });
        break;
      case 'question.asked':
        if (p.id && p.sessionID) this.emitter.fire({ type: 'question.asked', request: mapQuestion(p as never) });
        break;
      case 'question.replied':
      case 'question.rejected':
        this.emitter.fire({ type: 'question.resolved', sessionId: p.sessionID as string, requestId: p.requestID as string });
        break;
      case 'mcp.tools.changed':
        this.emitter.fire({ type: 'mcp.changed' });
        break;
      case 'catalog.updated':
      case 'integration.updated':
      case 'integration.connection.updated':
        this.emitter.fire({ type: 'catalog.changed' });
        break;
      case 'server.instance.disposed':
      case 'global.disposed':
        this.emitter.fire({ type: 'catalog.changed' });
        this.emitter.fire({ type: 'mcp.changed' });
        break;
      default:
        break;
    }
  }

  /* ---------------------------------------------------------------- sessions */

  async listSessions(): Promise<SessionInfo[]> {
    if (this.v2) return this.v2.listSessions();
    // Without a limit the server answers with the 100 most recent sessions only: older ones would
    // be missing from the history although the terminal still has them.
    const sessions = await this.api().get<OcSession[]>('session', { roots: true, limit: SESSION_LIMIT });
    // Sessions of the worktrees of this project are listed per folder.
    for (const dir of this.extraDirs) {
      const more = await this.api()
        .get<OcSession[]>('session', { roots: true, limit: SESSION_LIMIT, directory: dir })
        .catch(() => [] as OcSession[]);
      for (const m of more) if (!sessions.some((x) => x.id === m.id)) sessions.push(this.remember(m));
    }
    return sessions
      .filter((s) => !s.parentID)
      .map(mapSession)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async listAllSessions(): Promise<SessionInfo[]> {
    if (this.v2) return this.v2.listAllSessions();
    const sessions = await this.api().get<OcSession[]>('experimental/session', { directory: false, roots: true, limit: SESSION_LIMIT });
    return sessions
      .filter((s) => !s.parentID && s.directory)
      .map((s) => ({ ...mapSession(s), directory: s.directory }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async peekMessages(session: SessionInfo): Promise<ChatMessage[]> {
    if (this.v2) return this.v2.peekMessages(session);
    const raw = await this.api().get<{ info: OcMessageInfo; parts: OcPart[] }[]>(`session/${session.id}/message`, { directory: session.directory });
    return raw.map((m) => mapMessage(m.info, m.parts));
  }

  async createSession(title?: string, options?: { directory?: string }): Promise<SessionInfo> {
    if (this.v2) return this.v2.createSession(title, options);
    const dir = options?.directory;
    if (dir && !this.extraDirs.includes(dir)) this.useDirectories([...this.extraDirs, dir]);
    const created = await this.api().post<OcSession>('session', title ? { title } : {}, dir ? { query: { directory: dir } } : {});
    if (dir && created?.id) this.sessionDirs.set(created.id, dir);
    return mapSession(created);
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (this.v2) return this.v2.deleteSession(sessionId);
    await this.api(sessionId).request('DELETE', `session/${sessionId}`);
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    if (this.v2) return this.v2.renameSession(sessionId, title);
    await this.api(sessionId).request('PATCH', `session/${sessionId}`, { body: { title } });
  }

  /**
   * A name for a session, from the session's model. OpenCode 2 has a call for exactly this
   * (`OpencodeV2.suggestTitle`). OpenCode 1 can only answer inside a session, so the request runs
   * in a throw-away child session with opencode's own `title` agent (its naming prompt, no tools):
   * a child is in no history list and is not named by opencode itself, its events are dropped
   * here, and it is deleted as soon as the answer is read. The session being named is not touched.
   */
  async suggestTitle(sessionId: string, request: { model?: ModelRef; text: string; system?: string }, signal?: AbortSignal): Promise<TitleSuggestion | undefined> {
    if (this.v2) return this.v2.suggestTitle(sessionId, request, signal);
    // Not a name: the read-only plan agent answers, with the instruction in front of the request.
    if (request.system) return this.askInScratch(sessionId, `${request.system}\n\n${request.text}`, 'plan', request.model, 5 * 60_000, signal);
    return this.askInScratch(sessionId, request.text, 'title', request.model, 60_000, signal);
  }

  /**
   * A side question. OpenCode 2 answers it from the session itself (`session.generate`).
   * OpenCode 1 cannot answer inside a session without adding to it, so the question goes, with a
   * copy of the conversation, to a throw-away child session (as a title request does) with the
   * read-only `plan` agent.
   */
  async askAside(sessionId: string, request: { model?: ModelRef; text: string; transcript?: string }, signal?: AbortSignal): Promise<AsideAnswer | undefined> {
    if (this.v2) return this.v2.askAside(sessionId, request, signal);
    if (request.transcript === undefined) return undefined;
    const answer = await this.askInScratch(sessionId, request.transcript, 'plan', request.model, 5 * 60_000, signal);
    return answer && { ...answer, branched: false };
  }

  /**
   * One prompt in a throw-away child session: a child is in no history list and is not named by
   * opencode itself, its events are dropped here, and it is deleted as soon as the answer is read.
   * The session it hangs under is not touched.
   */
  private async askInScratch(sessionId: string, text: string, agent: string, model: ModelRef | undefined, timeoutMs: number, signal?: AbortSignal): Promise<TitleSuggestion | undefined> {
    const api = this.api(sessionId);
    if (signal?.aborted) return undefined;
    const marker = `OpenHub title request ${newId('tmp')}`;
    this.scratchTitles.add(marker);
    let scratch: string | undefined;
    try {
      scratch = (await api.post<OcSession>('session', { parentID: sessionId, title: marker })).id;
      this.scratchSessions.add(scratch);
      const reply = await api.post<{ info?: OcMessageInfo; parts?: OcPart[] }>(
        `session/${scratch}/message`,
        { parts: [{ type: 'text', text }], agent, model: model ? { providerID: model.providerId, modelID: model.modelId } : undefined },
        { timeoutMs, signal },
      );
      const answer = (reply?.parts ?? []).map((part) => (part.type === 'text' && !part.synthetic && typeof part.text === 'string' ? part.text : '')).join('');
      const info = reply?.info;
      return { text: answer, usage: mapUsage(info?.tokens, info?.cost), model: info?.providerID && info.modelID ? { providerId: info.providerID, modelId: info.modelID } : undefined };
    } finally {
      // Whatever happened, the throw-away session goes: found by its title when the call that made it never answered.
      try {
        const leftovers = scratch ? [scratch] : (await api.get<OcSession[]>(`session/${sessionId}/children`).catch(() => [] as OcSession[])).filter((c) => c.title === marker).map((c) => c.id);
        for (const id of leftovers) {
          this.scratchSessions.add(id);
          if (signal?.aborted) await api.post(`session/${id}/abort`).catch(() => undefined);
          await api.request('DELETE', `session/${id}`);
        }
      } catch (err) {
        this.ctx.log.warn(`Could not remove the throw-away session: ${errorMessage(err)}`);
      }
      this.scratchTitles.delete(marker);
    }
  }

  async getMessages(sessionId: string): Promise<ChatMessage[]> {
    if (this.v2) return this.v2.getMessages(sessionId);
    const raw = await this.api(sessionId).get<{ info: OcMessageInfo; parts: OcPart[] }[]>(`session/${sessionId}/message`);
    const messages = raw.map((m) => mapMessage(m.info, m.parts));
    // What the sub-agents of this conversation did is in their own sessions.
    await hydrateAgents(messages, async (child) => ({ messages: (await this.api(sessionId).get<{ info: OcMessageInfo; parts: OcPart[] }[]>(`session/${child}/message`)).map((m) => mapMessage(m.info, m.parts)) }));
    this.subagents.adopt(sessionId, messages);
    for (const m of raw) {
      this.roles.set(m.info.id, m.info.role);
      if (m.info.role === 'user') this.lastUserMessage.set(sessionId, m.info.id);
    }
    // Surface requests that were raised before we connected (or while another session was open).
    void this.replayPending(sessionId);
    return messages;
  }

  /** A sub-agent's own session, as it stands. Nothing else is touched: it is only read. */
  async agentTranscript(childSessionId: string): Promise<ChatMessage[]> {
    if (this.v2) return this.v2.agentTranscript(childSessionId);
    const raw = await this.api().get<{ info: OcMessageInfo; parts: OcPart[] }[]>(`session/${encodeURIComponent(childSessionId)}/message`);
    return raw.map((m) => mapMessage(m.info, m.parts));
  }

  private async replayPending(sessionId: string): Promise<void> {
    try {
      const perms = await this.api(sessionId).get<{ id: string; sessionID: string }[]>('permission');
      for (const p of perms ?? []) if (p.sessionID === sessionId) this.emitter.fire({ type: 'permission.asked', request: mapPermission(p as never) });
    } catch {
      /* endpoint missing on older servers */
    }
    try {
      const questions = await this.api(sessionId).get<{ id: string; sessionID: string }[]>('question');
      for (const q of questions ?? []) if (q.sessionID === sessionId) this.emitter.fire({ type: 'question.asked', request: mapQuestion(q as never) });
    } catch {
      /* endpoint missing on older servers */
    }
  }

  /* ------------------------------------------------------------- catalog */

  async listProviders(): Promise<ProviderInfo[]> {
    if (this.v2) return this.v2.listProviders();
    const api = this.api();
    const [{ providers }, models, names] = await Promise.all([
      api.get<{ providers: OcProvider[] }>('config/providers'),
      // Newer opencode only: providers connected through integrations (OpenCode Console and
      // other sign-ins from recent CLIs) are listed here and not in config/providers.
      api.get<{ data?: OcApiModel[] }>('api/model').then((r) => (Array.isArray(r?.data) ? r.data : undefined)).catch(() => undefined),
      api
        .get<{ data?: { id: string; name?: string }[] }>('api/provider')
        .then((r) => Object.fromEntries((r?.data ?? []).filter((p) => p?.id).map((p) => [p.id, p.name || p.id])))
        .catch(() => ({}) as Record<string, string>),
    ]);
    // How each provider is signed in, for the model button's card: the kinds of saved logins only.
    const saved = savedLoginKinds(await fs.readFile(this.credentialsFile(), 'utf8').catch(() => '{}'));
    return mergeProviderLists(
      providers.map((p) => ({
        ...mapProvider(p, true),
        // opencode's own provider runs its free models with no login at all.
        signIn: p.id === 'opencode' && !saved[p.id] && p.source !== 'env' && p.source !== 'config' ? 'Free models, no sign-in' : signInLabel(saved[p.id], p.source),
      })),
      models,
      names,
    );
  }

  /** Every provider opencode knows (connected or not) with the ways to sign in. Used by the connect flow. */
  async listConnectableProviders(): Promise<ProviderInfo[]> {
    if (this.v2) return this.v2.listConnectableProviders();
    const [all, auth] = await Promise.all([
      this.api().get<{ all: OcProvider[]; connected: string[] }>('provider'),
      this.api()
        .get<Record<string, { type: 'api' | 'oauth'; label: string }[]>>('provider/auth')
        .catch(() => ({}) as Record<string, { type: 'api' | 'oauth'; label: string }[]>),
    ]);
    const connected = new Set(all.connected ?? []);
    return (all.all ?? []).map((p) => mapProvider(p, connected.has(p.id), auth[p.id] ?? [{ type: 'api', label: 'API key' }])).sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
  }

  async setProviderApiKey(providerId: string, apiKey: string, answers?: Record<string, unknown>): Promise<void> {
    if (this.v2) return this.v2.setProviderApiKey(providerId, apiKey, answers);
    await this.api().request('PUT', `auth/${encodeURIComponent(providerId)}`, { body: { type: 'api', key: apiKey } });
    // Make the running instance pick up the new credential.
    await this.reloadProviders();
  }

  /* --------------------------------------------------------------- sign-in */

  /** OpenCode 2 signs in through its server, so the browser opens from here and no terminal is needed. */
  get directSignIn(): boolean {
    return !!this.v2;
  }

  private needV2(): OpencodeV2 {
    if (!this.v2) throw new EngineError('This opencode version signs in from a terminal.', 'Run `opencode auth login`, or update opencode.');
    return this.v2;
  }

  beginProviderSignIn(providerId: string, methodId: string, answers?: Record<string, unknown>): Promise<SignInAttempt> {
    return this.needV2().beginSignIn(providerId, methodId, answers);
  }

  finishProviderSignIn(providerId: string, attempt: SignInAttempt, code?: string, signal?: AbortSignal): Promise<void> {
    return this.needV2().finishSignIn(providerId, attempt, code, signal);
  }

  async cancelProviderSignIn(providerId: string, attemptId: string): Promise<void> {
    await this.v2?.cancelSignIn(providerId, attemptId);
  }

  connectProviderExternal(providerId: string, methodId: string, answers?: Record<string, unknown>): Promise<void> {
    return this.needV2().connectExternal(providerId, methodId, answers);
  }

  /**
   * `opencode auth login ...` for a terminal. The two major versions take different
   * arguments: 1.x `-p <provider> -m "<method label>"`, 2.x `<provider> --method <id>`.
   */
  terminalLoginArgs(target?: { provider: string; methodId?: string; methodLabel?: string; answers?: Record<string, unknown> }): string[] {
    const args = ['auth', 'login'];
    if (!target) return args;
    if (this.v2) {
      args.push(target.provider);
      if (target.methodId) args.push('--method', target.methodId);
      for (const [key, value] of Object.entries(target.answers ?? {})) args.push('--answer', `${key}=${String(value)}`);
    } else {
      args.push('-p', target.provider);
      if (target.methodLabel) args.push('-m', target.methodLabel);
    }
    return args;
  }

  async defaultModel(): Promise<ModelRef | undefined> {
    if (this.v2) return this.v2.defaultModel();
    const api = this.api();
    const [config, catalog] = await Promise.all([api.get<{ model?: string }>('config').catch(() => ({}) as { model?: string }), api.get<{ providers: OcProvider[]; default: Record<string, string> }>('config/providers')]);
    if (config.model?.includes('/')) {
      const [providerId, ...rest] = config.model.split('/');
      return { providerId, modelId: rest.join('/') };
    }
    for (const p of catalog.providers) {
      const modelId = catalog.default?.[p.id] ?? Object.keys(p.models ?? {})[0];
      if (modelId) return { providerId: p.id, modelId };
    }
    return undefined;
  }

  async listAgents(): Promise<AgentInfo[]> {
    if (this.v2) return this.v2.listAgents();
    const agents = await this.api().get<{ name: string; description?: string; mode?: string; hidden?: boolean }[]>('agent');
    return agents.filter((a) => a.mode !== 'subagent' && !a.hidden).map((a) => ({ name: a.name, description: a.description }));
  }

  async listCommands(): Promise<SlashCommand[]> {
    if (this.v2) return this.v2.listCommands();
    try {
      return (await this.api().get<{ name: string; description?: string; source?: string; hints?: string[] }[]>('command')).map(mapCommand);
    } catch {
      return [];
    }
  }

  /* ------------------------------------------------------------- prompting */

  /** The system the server runs on, from a path it reports: it decides which `file:` links the server can open. */
  private async serverOs(): Promise<ServerOs> {
    // `home` and `state` are the server's own; `directory` can be our spelling of the project handed back.
    const hint = osOfExe(this.server?.exe);
    this.serverOsAsked ??= hint
      ? Promise.resolve(hint)
      : this.api()
          .get<{ directory?: string; home?: string; state?: string }>('path')
          .then((p) => osOfPath(p?.home) ?? osOfPath(p?.state) ?? osOfPath(p?.directory) ?? hostOs())
          .catch(() => hostOs());
    return this.serverOsAsked;
  }
  private serverOsAsked: Promise<ServerOs> | undefined;

  private async fileParts(attachments: Attachment[]): Promise<FilePart[]> {
    if (attachments.length === 0) return [];
    const os = await this.serverOs();
    return Promise.all(attachments.map((a) => toFilePartFor(a, os)));
  }

  async sendPrompt(sessionId: string, input: PromptInput): Promise<void> {
    if (this.v2) return this.v2.sendPrompt(sessionId, input);
    const parts: unknown[] = [];
    if (input.text) parts.push({ type: 'text', text: input.text });
    parts.push(...(await this.fileParts(input.attachments)));
    if (parts.length === 0) return;
    await this.api(sessionId).post(`session/${sessionId}/prompt_async`, {
      parts,
      model: input.model ? { providerID: input.model.providerId, modelID: input.model.modelId } : undefined,
      agent: input.agent,
      // opencode's name for a model's thinking level.
      variant: input.effort,
    });
  }

  async runCommand(sessionId: string, name: string, args: string, input: PromptInput): Promise<void> {
    if (this.v2) return this.v2.runCommand(sessionId, name, args, input);
    const files = await this.fileParts(input.attachments);
    this.emitter.fire({ type: 'session.status', sessionId, activity: 'busy' });
    // This call only returns once the command's turn has finished, so do not block on it;
    // progress arrives through the event stream.
    this.api(sessionId)
      .post(
        `session/${sessionId}/command`,
        {
          command: name,
          arguments: args,
          agent: input.agent,
          model: input.model ? `${input.model.providerId}/${input.model.modelId}` : undefined,
          variant: input.effort,
          parts: files.length ? files : undefined,
        },
        { timeoutMs: 0 },
      )
      .catch((err) => {
        this.emitter.fire({ type: 'error', sessionId, message: errorMessage(err) });
        this.emitter.fire({ type: 'session.status', sessionId, activity: 'idle' });
      });
  }

  /** OpenCode 2 only (`capabilities.steer`); OpenCode 1 cannot take a message during a reply. */
  async steer(sessionId: string, input: PromptInput & { id: string }): Promise<boolean> {
    return this.v2 ? this.v2.steer(sessionId, input) : false;
  }

  async abort(sessionId: string): Promise<void> {
    if (this.v2) return this.v2.abort(sessionId);
    await this.api(sessionId).post(`session/${sessionId}/abort`);
  }

  async sessionActivity(sessionId: string): Promise<SessionActivity> {
    if (this.v2) return this.v2.sessionActivity(sessionId);
    // A failed request is not "idle": the caller decides what an unknown state means.
    const all = await this.api(sessionId).get<Record<string, { type?: string }>>('session/status');
    const type = all[sessionId]?.type;
    return type === 'busy' ? 'busy' : type === 'retry' ? 'retry' : 'idle';
  }

  async replyPermission(sessionId: string, requestId: string, reply: PermissionReply): Promise<void> {
    if (this.v2) return this.v2.replyPermission(sessionId, requestId, reply);
    try {
      await this.api(sessionId).post(`permission/${requestId}/reply`, { reply });
    } catch (err) {
      // opencode < 1.1 used a session-scoped endpoint.
      await this.api(sessionId)
        .post(`session/${sessionId}/permissions/${requestId}`, { response: reply })
        .catch(() => {
          throw err;
        });
    }
    this.emitter.fire({ type: 'permission.resolved', sessionId, requestId });
  }

  async replyQuestion(sessionId: string, requestId: string, answers: string[][] | null): Promise<void> {
    if (this.v2) return this.v2.replyQuestion(sessionId, requestId, answers);
    if (answers === null) await this.api(sessionId).post(`question/${requestId}/reject`);
    else await this.api(sessionId).post(`question/${requestId}/reply`, { answers });
    this.emitter.fire({ type: 'question.resolved', sessionId, requestId });
  }

  async forkSession(sessionId: string, messageId?: string): Promise<SessionInfo> {
    if (this.v2) return this.v2.forkSession(sessionId, messageId);
    return mapSession(this.remember(await this.api(sessionId).post<OcSession>(`session/${sessionId}/fork`, messageId ? { messageID: messageId } : {})));
  }

  async shareSession(sessionId: string, share: boolean): Promise<SessionInfo> {
    if (this.v2) throw new EngineError('This opencode version has no share links.');
    const s = share ? await this.api(sessionId).post<OcSession>(`session/${sessionId}/share`) : await this.api(sessionId).request<OcSession>('DELETE', `session/${sessionId}/share`);
    return mapSession(s);
  }

  async compactSession(sessionId: string, model?: ModelRef): Promise<void> {
    if (this.v2) return this.v2.compactSession(sessionId);
    const m = model ?? (await this.defaultModel());
    if (!m) throw new EngineError('Pick a model before compacting.');
    this.emitter.fire({ type: 'session.status', sessionId, activity: 'busy' });
    this.api(sessionId)
      .post(`session/${sessionId}/summarize`, { providerID: m.providerId, modelID: m.modelId }, { timeoutMs: 0 })
      .catch((err) => this.emitter.fire({ type: 'error', sessionId, message: errorMessage(err) }))
      .finally(() => this.emitter.fire({ type: 'session.status', sessionId, activity: 'idle' }));
  }

  async undo(sessionId: string): Promise<void> {
    if (this.v2) return this.v2.undo(sessionId);
    let messageId = this.lastUserMessage.get(sessionId);
    if (!messageId) {
      await this.getMessages(sessionId);
      messageId = this.lastUserMessage.get(sessionId);
    }
    if (!messageId) throw new EngineError('Nothing to undo.');
    await this.api(sessionId).post(`session/${sessionId}/revert`, { messageID: messageId });
  }

  /**
   * opencode can only take files back together with the messages (`revert`). To keep the
   * conversation, the revert runs in a throw-away copy of the session: the copy carries the
   * same file snapshots, the files go back, and the copy is deleted with its hidden messages.
   */
  async rewindFiles(sessionId: string, messageId: string): Promise<RewindResult> {
    if (this.v2) return this.v2.rewindFiles(sessionId, messageId);
    type Raw = { info: OcMessageInfo; parts: OcPart[] }[];
    const raw = await this.api(sessionId).get<Raw>(`session/${sessionId}/message`);
    const at = raw.findIndex((m) => m.info.id === messageId);
    if (at < 0) throw new EngineError('That message is no longer in this session.');
    const copy = await this.api(sessionId).post<OcSession>(`session/${sessionId}/fork`, {});
    try {
      const target = (await this.api(sessionId).get<Raw>(`session/${copy.id}/message`))[at];
      if (!target || target.info.role !== 'user') throw new EngineError('opencode could not find that message in its copy of the session.');
      await this.api(sessionId).post(`session/${copy.id}/revert`, { messageID: target.info.id });
    } finally {
      await this.api(sessionId).request('DELETE', `session/${copy.id}`).catch((err) => this.ctx.log.warn(`Could not remove the copy used for rewinding: ${errorMessage(err)}`));
    }
    return {};
  }

  async redo(sessionId: string): Promise<void> {
    if (this.v2) return this.v2.redo(sessionId);
    await this.api(sessionId).post(`session/${sessionId}/unrevert`);
  }

  /* ------------------------------------------------------------------- mcp */

  async listMcp(): Promise<McpServerInfo[]> {
    if (this.v2) return this.v2.listMcp();
    // opencode reports connection status per server; it does not expose per-server tool lists.
    return mapMcp((await this.api().get<Record<string, { status?: string; error?: string }>>('mcp')) ?? {});
  }

  async setMcpEnabled(name: string, enabled: boolean): Promise<void> {
    if (this.v2) return this.v2.setMcpEnabled(name, enabled);
    await this.api().post(`mcp/${encodeURIComponent(name)}/${enabled ? 'connect' : 'disconnect'}`);
    this.emitter.fire({ type: 'mcp.changed' });
  }
}

export type FilePart = { type: 'file'; mime: string; filename: string; url: string };

/**
 * An attachment as an opencode file part the server can read. A file the server cannot open by
 * its path (a network share or WSL folder on Windows, a path from another system) is sent as its content.
 */
export async function toFilePartFor(a: Attachment, os: ServerOs = hostOs(), platform: NodeJS.Platform = process.platform): Promise<FilePart> {
  if (a.dataUrl || (a.text !== undefined && (!a.path || a.mime === 'application/pdf'))) return toFilePart(a);
  const link = fileUrlFor(a.path, os, platform);
  if (link) return toFilePart(a, link);
  const inline = await inlineAttachment(a);
  return { type: 'file', mime: inline.mime, filename: a.name, url: inline.url };
}

/** Sessions of one project asked for at once: all of them, for any history a person can build up. */
const SESSION_LIMIT = 100_000;

/** Convert an attachment into an opencode `FilePartInput`. */
export function toFilePart(a: Attachment, link?: URL): FilePart {
  if (a.dataUrl) return { type: 'file', mime: a.mime, filename: a.name, url: a.dataUrl };
  // Text that has no file on disk: an unsaved selection, a file dropped from outside the editor, a session digest.
  // A PDF from the + menu carries its text, which every model can read.
  if (a.text !== undefined && (!a.path || a.mime === 'application/pdf')) {
    return { type: 'file', mime: 'text/plain', filename: a.name, url: `data:text/plain;base64,${Buffer.from(a.text, 'utf8').toString('base64')}` };
  }
  const url = link ?? pathToFileURL(a.path ?? a.name);
  if (a.range) {
    url.searchParams.set('start', String(a.range.startLine));
    url.searchParams.set('end', String(a.range.endLine));
  }
  // opencode reads text files itself; it expects text/plain (or application/x-directory) for file:// URLs.
  const mime = a.mime === 'application/x-directory' || a.mime.startsWith('image/') || a.mime === 'application/pdf' ? a.mime : 'text/plain';
  return { type: 'file', mime, filename: a.name, url: url.toString() };
}

export { mapUsage };
