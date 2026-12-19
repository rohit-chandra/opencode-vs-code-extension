import type { FormReply } from '../shared/elicitation';
import type { PlanReply } from '../shared/plan';
import type { BackgroundState } from '../shared/turnStatus';
import type {
  AgentInfo,
  AuthMode,
  AuthStatus,
  ChatMessage,
  EngineCapabilities,
  EngineEvent,
  EngineId,
  EngineStatus,
  McpServerInfo,
  ModelRef,
  PermissionReply,
  PromptInput,
  ProviderInfo,
  RewindResult,
  SessionActivity,
  SignInAttempt,
  SessionInfo,
  SlashCommand,
  TokenUsage,
} from '../shared/types';
import type { Disposable } from './emitter';
import type { Safety } from './safety';

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SecretStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Everything an engine needs from its host. Implemented with VS Code APIs in production and plain objects in tests. */
export interface EngineContext {
  log: Logger;
  /** Workspace folder the agent should work in. */
  cwd(): string | undefined;
  /** Read an `opencodeHub.*` setting. */
  config<T>(key: string, fallback: T): T;
  secrets: SecretStore;
  /** Directory for extension-owned files (sessions of local engines). */
  storageDir: string;
  /** Environment for spawned processes and API-key fallbacks (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * The saved-secrets tool server (`dist/vaultServer.js`) to add to the agent's MCP servers, or
   * undefined when no secret is saved (then nothing changes). See `src/core/vaultBridge.ts`.
   */
  vaultServer?(engine: EngineId): { command: string; args: string[]; env: Record<string, string> } | undefined;
  /**
   * For engines without skills of their own (Direct BYOK, Copilot): the system prompt's list of
   * installed skills, or undefined when there are none. The `skill` tool that reads them is one of
   * McpManager's built-in tools. See `src/core/skillLoader.ts`.
   */
  skillsPrompt?(cwd: string | undefined): Promise<string | undefined>;
  /**
   * The clean environment, protected files and the command guard (`src/core/safety.ts`). Engines
   * start their processes through `safety.env` and check tool calls with it. Absent in tests that
   * do not exercise it: then nothing is removed or refused.
   */
  safety?: Safety;
}

/** A model's answer to a title request, as it came, with what the call used when the engine can tell. */
export interface TitleSuggestion {
  text: string;
  usage?: TokenUsage;
  /** The model that answered, when it is not the one that was asked for by name. */
  model?: ModelRef;
}

/** A side question's answer. `branched`: answered from the session itself, without sending the conversation again. */
export interface AsideAnswer extends TitleSuggestion {
  branched: boolean;
}

export interface Engine {
  readonly id: EngineId;
  readonly capabilities: EngineCapabilities;
  onEvent(listener: (event: EngineEvent) => void): Disposable;
  status(): EngineStatus;
  /** Idempotent. Resolves when the engine is usable or definitively unavailable. */
  start(): Promise<EngineStatus>;
  restart(): Promise<EngineStatus>;
  dispose(): Promise<void>;

  listSessions(): Promise<SessionInfo[]>;
  /**
   * `directory`: the folder the session's agent works in, when it is not the project folder (a
   * git worktree, see `src/core/worktrees.ts`). The engine keeps it with the session: every turn,
   * side question and rewind of that session runs there.
   */
  createSession(title?: string, options?: { directory?: string }): Promise<SessionInfo>;
  /**
   * Folders of worktree sessions of this project, so an engine whose server lists and streams
   * sessions per folder (opencode) lists theirs too and follows their events. Called whenever
   * the list changes; engines that keep their sessions themselves do not need it.
   */
  useDirectories?(directories: string[]): void;
  deleteSession(sessionId: string): Promise<void>;
  renameSession(sessionId: string, title: string): Promise<void>;
  getMessages(sessionId: string): Promise<ChatMessage[]>;
  /**
   * Ask the session's model for a name for the session: one small model call with `request.text`
   * (see `titleRequest` in `src/shared/sessionTitle.ts`). The call is not part of the
   * conversation: it adds no message to the session, shows up in no history list, emits no
   * events and leaves no session behind in the backend's own store. Returns the model's answer
   * as it came (the caller tidies it); rejects, or resolves to undefined, when it cannot be asked.
   * Engines that cannot do this cleanly leave the method out, and the session is named after
   * the user's own words instead. `system`: the call is not for a name (a comparison, a copy of
   * the conversation): engines that give the call a naming instruction of their own use this instead.
   */
  suggestTitle?(sessionId: string, request: { model?: ModelRef; text: string; maxTokens?: number; system?: string }, signal?: AbortSignal): Promise<TitleSuggestion | undefined>;
  /**
   * A side question: answered from the session as it stands (the model reads the conversation)
   * without adding anything to it, in this history or the backend's own, and without tools or
   * changes to files. `transcript` is the question with a copy of the conversation, for an engine
   * that cannot branch the session but can still answer apart from it (`branched: false`).
   * Resolves to undefined when it cannot answer: the chat then sends `transcript` through
   * `suggestTitle`, as it does for engines without this method.
   */
  askAside?(sessionId: string, request: { model?: ModelRef; text: string; transcript?: string }, signal?: AbortSignal): Promise<AsideAnswer | undefined>;
  /**
   * The sessions of every project in the engine's store, each with its `directory`. The history
   * is per project; this is for the "All projects" view, to find a conversation without knowing
   * which folder it was in.
   */
  listAllSessions?(): Promise<SessionInfo[]>;
  /**
   * What a session's open turn has running in the background right now, for engines whose
   * backend reports it (they also say every change with `background.changed`). Engines that
   * get no such signal leave these three out: the chat then never says a turn waits for a
   * background task, which is the truth as far as it can know.
   */
  background?(sessionId: string): BackgroundState;
  /** Stop one background task and leave the turn and its other tasks running. False when it could not be stopped. Only for a task reported with `canStop`. */
  stopBackgroundTask?(sessionId: string, taskId: string): Promise<boolean>;
  /** Everything the engine still has of what a background task printed, when there is no file to open (`BackgroundTask.outputPath`). */
  backgroundOutput?(sessionId: string, taskId: string): Promise<string | undefined>;
  /**
   * The messages of a session of another project (one that `listAllSessions` returned), to
   * read. Nothing is opened, resumed or changed: continuing it happens in its own folder.
   */
  peekMessages?(session: SessionInfo): Promise<ChatMessage[]>;
  /**
   * Everything a sub-agent did, for engines that run an agent in a session of its own
   * (`SubAgentRun.sessionId`). Engines that keep the agent's steps in the reply do not need it.
   */
  agentTranscript?(childSessionId: string): Promise<ChatMessage[]>;

  listProviders(): Promise<ProviderInfo[]>;
  /**
   * The user is looking at the model list, or it has not been checked for a while: ask the
   * backend again unless it was asked moments ago. Returns at once; `catalog.changed` follows
   * when the list turned out different (a model was released, retired, or the plan changed).
   * Engines whose `listProviders` asks the backend every time do not need it.
   */
  refreshModels?(): void;
  defaultModel(): Promise<ModelRef | undefined>;
  listAgents(): Promise<AgentInfo[]>;
  listCommands(): Promise<SlashCommand[]>;

  sendPrompt(sessionId: string, input: PromptInput): Promise<void>;
  /**
   * Whether this engine can give its agent the saved-secrets tool (`openhub_request`), and why
   * not. Engines without this method can. The engine reads `EngineContext.vaultServer` itself.
   */
  vaultSupport?(): { ok: boolean; why?: string };
  /** Saved secrets were added or all removed: an engine that starts its tools once (opencode) starts again when idle. */
  vaultChanged?(): Promise<void>;
  /** Run an engine-defined slash command. */
  runCommand(sessionId: string, name: string, args: string, input: PromptInput): Promise<void>;
  abort(sessionId: string): Promise<void>;
  /**
   * Hand a message to the agent while it works on a reply (`capabilities.steer`): it reads it
   * after its current step, in the same turn, and the message shows up in the conversation
   * where it was read (`steered: true` on engines that build the messages themselves). Resolves
   * to false when the session is not working any more, so the caller sends it as usual. A
   * message the turn ends without reading comes back as `steer.returned`.
   */
  steer?(sessionId: string, input: PromptInput & { id: string }): Promise<boolean>;
  /**
   * A few words on how the latest reply of a session started, for the timing line in the log
   * ("process reused; CLI ready after 3 ms"). Nothing sensitive.
   */
  turnNote?(sessionId: string): string | undefined;
  /**
   * A next prompt the engine's backend suggested itself at the end of the session's latest turn
   * (Claude Code's `prompt_suggestion` messages), returned once. The chat's "Suggested next"
   * card uses it instead of asking the model again.
   */
  takeSuggestion?(sessionId: string): string | undefined;
  /**
   * The user has started writing a message: get ready for it, so the reply starts sooner (an
   * engine that starts a process per conversation starts it now). Without a session id the
   * message will open a new conversation. Must not call the model, and must not fail loudly.
   */
  prepare?(sessionId: string | undefined, input: Pick<PromptInput, 'model' | 'effort'>): Promise<void>;

  listMcp(): Promise<McpServerInfo[]>;
  setMcpEnabled(name: string, enabled: boolean): Promise<void>;

  /** Whether a session is still working (it may have been started before this view opened it). */
  sessionActivity?(sessionId: string): Promise<SessionActivity>;
  replyPermission?(sessionId: string, requestId: string, reply: PermissionReply): Promise<void>;
  replyQuestion?(sessionId: string, requestId: string, answers: string[][] | null): Promise<void>;
  /** Answer an MCP server's request for input (a `QuestionRequest` with `form`). */
  replyForm?(sessionId: string, requestId: string, reply: FormReply): Promise<void>;
  /** Approve the plan the agent waits on, or send it back with comments (a `QuestionRequest` with `plan`). */
  replyPlan?(sessionId: string, requestId: string, reply: PlanReply): Promise<void>;
  /** A copy of the session. With `messageId`: a copy that ends just before that message. */
  forkSession?(sessionId: string, messageId?: string): Promise<SessionInfo>;
  /**
   * Put the files the agent changed back to how they were just before `messageId` was sent.
   * The conversation is left as it is.
   */
  rewindFiles?(sessionId: string, messageId: string): Promise<RewindResult>;
  shareSession?(sessionId: string, share: boolean): Promise<SessionInfo>;
  compactSession?(sessionId: string, model?: ModelRef): Promise<void>;
  undo?(sessionId: string): Promise<void>;
  redo?(sessionId: string): Promise<void>;
  /** opencode only: store an API key for one of its providers. `answers`: what the key method's fields asked. */
  setProviderApiKey?(providerId: string, apiKey: string, answers?: Record<string, unknown>): Promise<void>;
  /** opencode only: everything that can be connected, with the ways to sign in. */
  listConnectableProviders?(): Promise<ProviderInfo[]>;
  /**
   * opencode only: true when sign-ins run through the engine itself (`beginProviderSignIn`
   * and friends), so no terminal is needed. False on OpenCode 1, which signs in with its CLI.
   */
  readonly directSignIn?: boolean;
  /** Start a browser sign-in for one provider. */
  beginProviderSignIn?(providerId: string, methodId: string, answers?: Record<string, unknown>): Promise<SignInAttempt>;
  /** Resolves when the sign-in is done: at once with the pasted `code`, otherwise when the browser finished. Rejects when it failed, expired or `signal` fired. */
  finishProviderSignIn?(providerId: string, attempt: SignInAttempt, code?: string, signal?: AbortSignal): Promise<void>;
  cancelProviderSignIn?(providerId: string, attemptId: string): Promise<void>;
  /** Use a login another tool already holds (an AWS profile, gcloud, Claude Code). */
  connectProviderExternal?(providerId: string, methodId: string, answers?: Record<string, unknown>): Promise<void>;
  /** Arguments for the engine's CLI to sign in in a terminal, for what cannot be done in the editor. */
  terminalLoginArgs?(target?: { provider: string; methodId?: string; methodLabel?: string; answers?: Record<string, unknown> }): string[];
  /** Engines whose CLI has its own account (Claude Code, Codex). */
  account?: EngineAccount;
}

/** Sign-in for engines that drive a CLI with its own account (Claude Code, Codex). */
export interface EngineAccount {
  /** Display name of the account, e.g. "Claude" or "ChatGPT". */
  readonly accountName: string;
  /** Settings key (under `opencodeHub.`) that holds the chosen `AuthMode`. */
  readonly modeSetting: string;
  mode(): AuthMode;
  status(): Promise<AuthStatus>;
  /** Shell command that signs in with the account in a terminal (opens the browser). */
  loginCommand(options?: { deviceCode?: boolean }): string;
  logoutCommand(): string;
  /** Secret Storage key of the API key used in `apiKey` mode. */
  readonly secretKey: string;
}

export class EngineError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = 'EngineError';
  }
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/**
 * A server's error without its stack trace: engines pass on what their backend threw, and a list
 * of `at Function (file:line:col)` frames tells the reader nothing.
 */
export function withoutStack(message: string): string {
  const cut = message.search(/\s+at\s+(?:async\s+)?[^\s()]+(?:\s+\[as [^\]]+\])?\s+\((?:unknown|native|definition|[^()]*:\d+)\)/);
  const head = cut > 0 ? message.slice(0, cut).trim() : message;
  return head || message;
}
