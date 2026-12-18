import type { CommandDanger } from './commandGuard';
/**
 * Normalized data model shared by the extension host and the webview.
 * Every engine (opencode, direct BYOK, Claude Code, Codex, VS Code LM) maps its own
 * wire format onto these types, so the UI and the usage ledger never care which
 * backend produced a message.
 *
 * This file must stay free of `vscode` and Node imports.
 */

import type { Pricing } from './pricing';
import type { ShellRun } from './shell';
import type { FormRequest } from './elicitation';
import type { BackgroundTask } from './turnStatus';

export type EngineId = 'opencode' | 'direct' | 'claude-code' | 'codex' | 'vscode-lm';

export const ENGINE_LABELS: Record<EngineId, string> = {
  opencode: 'opencode',
  direct: 'Direct BYOK',
  'claude-code': 'Claude Code',
  codex: 'Codex (ChatGPT)',
  'vscode-lm': 'Copilot / VS Code models',
};

export interface TokenUsage {
  /** Uncached input tokens. */
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  /** USD. 0 when the engine cannot tell. */
  cost: number;
  /** The engine reported no token counts for this reply: they were counted with the model's tokenizer, and a cost built on them is approximate. */
  estimated?: boolean;
}

export const emptyUsage = (): TokenUsage => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

export function addUsage(a: TokenUsage, b: Partial<TokenUsage>, sign = 1): TokenUsage {
  return {
    input: a.input + sign * (b.input ?? 0),
    output: a.output + sign * (b.output ?? 0),
    reasoning: a.reasoning + sign * (b.reasoning ?? 0),
    cacheRead: a.cacheRead + sign * (b.cacheRead ?? 0),
    cacheWrite: a.cacheWrite + sign * (b.cacheWrite ?? 0),
    cost: a.cost + sign * (b.cost ?? 0),
    ...(a.estimated || b.estimated ? { estimated: true } : {}),
  };
}

export const totalTokens = (u: TokenUsage): number => u.input + u.output + u.reasoning + u.cacheRead + u.cacheWrite;

/**
 * Tokens a reply or a session used, without what was only read back from the prompt cache.
 * Every model call reads the conversation again, mostly from the cache and at a fraction of
 * the price, so counting those reads makes one question look like hundreds of thousands of
 * tokens. They are shown on their own.
 */
export const usedTokens = (u: TokenUsage): number => u.input + u.cacheWrite + u.output + u.reasoning;

export interface ModelRef {
  providerId: string;
  modelId: string;
}

/** One thinking-effort level of a model, as its engine names it (`low`, `high`, `max`, ...). */
export interface EffortLevel {
  id: string;
  /** What the engine says about the level, when it does. */
  description?: string;
}

export interface ModelInfo extends ModelRef {
  name: string;
  /** One line about the model, e.g. "Best for everyday, complex tasks". */
  description?: string;
  /** Full model id behind an alias (e.g. `claude-opus-5-5` for `opus`), when known. */
  resolvedId?: string;
  contextWindow?: number;
  supportsImages?: boolean;
  supportsTools?: boolean;
  supportsReasoning?: boolean;
  /** Thinking effort levels this model accepts, lightest first. Absent when the engine has no such setting for it. */
  efforts?: EffortLevel[];
  /** The level the model uses when none is chosen, when the engine says. */
  defaultEffort?: string;
  /** USD per million tokens, when known. */
  pricing?: Pricing;
  /** Where `pricing` comes from, in a few words: "Reported by VS Code", "OpenAI's API list price of 19 Nov 2026". */
  pricingSource?: string;
  /** One line about how the prices relate to what the user pays, e.g. that a subscription is not billed per token. */
  pricingNote?: string;
  /** Billed in GitHub AI credits (Copilot): prices and costs are shown in credits instead of dollars. */
  credits?: boolean;
  /** The provider's own class for the model: "Lightweight", "Versatile", "Powerful". */
  category?: string;
  /** For a model whose effort is not ours to set: where it is set instead. */
  effortNote?: string;
}

/** Something a sign-in asks first, e.g. "GitHub.com or GitHub Enterprise?" or an Azure resource name. */
export interface AuthField {
  key: string;
  title: string;
  description?: string;
  type: 'string' | 'boolean' | 'number';
  required?: boolean;
  /** Not asked: its `default` is sent as it is. */
  hidden?: boolean;
  placeholder?: string;
  default?: string | number | boolean;
  options?: { value: string; label: string; description?: string }[];
  /** Asked only when these other answers hold. */
  when?: { key: string; op: string; value: unknown }[];
}

/**
 * One way to connect a provider: `oauth` signs in with an account or subscription in the
 * browser, `external` reuses a login another tool holds (AWS profile, gcloud, Claude Code),
 * `api` is an API key.
 */
export interface AuthMethod {
  type: 'api' | 'oauth' | 'external';
  label: string;
  /** The engine's id of the method (OpenCode 2). */
  id?: string;
  fields?: AuthField[];
}

export interface ProviderInfo {
  id: string;
  name: string;
  connected: boolean;
  models: ModelInfo[];
  /** How this provider can be connected from the UI (opencode engine). */
  authMethods?: AuthMethod[];
  /** Name of the stored login, when the engine tells. */
  account?: string;
  /** How the engine reaches this provider, in words for the model button's card ("Subscription sign-in", "API key"). Never the key itself. */
  signIn?: string;
  /** Why a stored login does not work right now (expired, revoked). */
  problem?: string;
  /** The provider runs on this computer (a localhost address): messages to it skip the secret check. */
  local?: boolean;
}

/** A browser sign-in the engine has started: open `url`, then wait or paste a code. */
export interface SignInAttempt {
  id: string;
  url: string;
  /** What to do on that page, in the provider's words (often a device code to type in). */
  instructions?: string;
  /** `auto`: the engine notices when the browser is done. `code`: the page shows a code to paste back. */
  mode: 'auto' | 'code';
  expiresAt?: number;
}

export interface AgentInfo {
  name: string;
  description?: string;
}

export interface SessionInfo {
  id: string;
  engine: EngineId;
  title: string;
  createdAt: number;
  updatedAt: number;
  parentId?: string;
  shareUrl?: string;
  /** The project folder the session belongs to, when it was listed across projects (`Engine.listAllSessions`). */
  directory?: string;
}

export type ToolStatus = 'pending' | 'running' | 'completed' | 'error';

/** One tool call a sub-agent made, as the agent map lists it. */
export interface SubAgentTool {
  tool: string;
  title?: string;
  status: ToolStatus;
}

/** Text a sub-agent wrote between its tool calls, for its transcript. */
export interface SubAgentNote {
  text: string;
  /** How many tool calls the agent had made before it wrote this. */
  after: number;
}

/** Characters of a sub-agent's own text kept on its part, over all its notes. */
export const MAX_SUBAGENT_NOTE_CHARS = 24_000;

/**
 * A sub-agent started by a tool call (Claude Code's `Task` / `Agent`, opencode's `task` /
 * `subagent`, Codex's `spawn_agent`). It sits on that tool call's part, so it streams and is
 * saved like any other part. Engines fill in what their backend reports.
 *
 * `status` is the agent's, not the tool call's: an agent launched in the background keeps
 * running after the call that started it has returned.
 */
export interface SubAgentRun {
  status: 'running' | 'completed' | 'error';
  /** The kind of agent, as the engine names it (`general`, `Explore`). */
  type?: string;
  /** Short label of the task, from the model that started it. */
  description?: string;
  /** What the agent was asked to do. */
  prompt?: string;
  /** Launched in the background: the call that started it returned while the agent worked on. */
  background?: boolean;
  /** Session or thread the agent runs in, when the engine gives it one of its own. */
  sessionId?: string;
  /** Model the agent runs on, when it is known. */
  model?: string;
  /** Tokens in the agent's context after its last model call. */
  tokens?: number;
  /** What it is doing right now, in the engine's words ("Reading hello.txt"). */
  activity?: string;
  /** Tool calls the agent has made so far. */
  toolCount?: number;
  /** Its latest tool calls (engines that keep the agent's calls outside the reply; at most `MAX_SUBAGENT_TOOLS`). */
  tools?: SubAgentTool[];
  /** What the agent reported back. */
  result?: string;
  /** What the agent wrote along the way (engines that keep the agent's calls in the reply). */
  notes?: SubAgentNote[];
}

/** How many of a sub-agent's tool calls are kept on its part. */
export const MAX_SUBAGENT_TOOLS = 30;

export interface ToolPart {
  id: string;
  type: 'tool';
  tool: string;
  callId: string;
  status: ToolStatus;
  title?: string;
  input?: unknown;
  output?: string;
  error?: string;
  /** When the call started and ended (epoch ms), when the engine can tell. */
  startedAt?: number;
  endedAt?: number;
  /** Set on a call made by a sub-agent: the `callId` of the call that started that agent. */
  parentCallId?: string;
  /** Set on a call that started a sub-agent. */
  sub?: SubAgentRun;
}

export type Part =
  | { id: string; type: 'text'; text: string }
  | { id: string; type: 'reasoning'; text: string }
  | ToolPart
  | { id: string; type: 'file'; filename: string; mime: string; url?: string }
  | { id: string; type: 'notice'; level: 'info' | 'warn' | 'error'; text: string };

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  createdAt: number;
  completedAt?: number;
  parts: Part[];
  model?: ModelRef;
  agent?: string;
  usage?: TokenUsage;
  /**
   * Tokens in the model's context after this reply: what the last model call read plus what
   * it wrote. A reply that took several calls (tool use) bills the context once per call, so
   * `usage` can be many times this. Absent when the engine cannot tell.
   */
  contextTokens?: number;
  /** Model calls this reply took, when the engine reports them. */
  calls?: number;
  error?: string;
  /** A user message the engine holds a restore point for (see `EngineCapabilities.checkpointed`). */
  checkpoint?: boolean;
  /** A command the user ran with `!` (a message of the extension's own, never sent to the model). */
  shell?: ShellRun;
  /** A user message handed to the agent while it was working ("Steer now"), read in the same turn. */
  steered?: boolean;
}

/** What putting the files back reported. */
export interface RewindResult {
  /** A line from the engine about what it did or left alone, when it says anything. */
  note?: string;
}

export interface Attachment {
  id: string;
  kind: 'file' | 'image' | 'selection';
  /** Display name, e.g. "src/app.ts" or "src/app.ts:10-24". */
  name: string;
  mime: string;
  /** Absolute file-system path, when the attachment is a workspace file. */
  path?: string;
  /** data: URL for pasted/dropped content that has no file on disk. */
  dataUrl?: string;
  /** Inline text (selections). */
  text?: string;
  range?: { startLine: number; endLine: number };
  size?: number;
  /** Terminal output, a GitHub issue or pull request, a PDF: the chip's icon (see `context.ts`). */
  context?: 'terminal' | 'github' | 'pdf' | 'debug' | 'tests';
  /** What the chip says, when it is not `name` ("npm run build · exit 2 · 38 lines"). */
  label?: string;
}

/** A message waiting to be sent later (see `sendLater.ts`). Kept on this machine only. */
export interface ScheduledMessage {
  id: string;
  engine: EngineId;
  /** The conversation it will be sent in; undefined means a new session. */
  sessionId?: string;
  sessionTitle?: string;
  text: string;
  attachments: Attachment[];
  /** Model, agent and effort chosen when it was scheduled. */
  model?: ModelRef;
  agent?: string;
  effort?: string;
  /** When to send it. A time that has passed means: as soon as the chat is free. */
  sendAt: number;
  createdAt: number;
  /** Its time came while VS Code was closed and sending late is turned off: it waits for the user. */
  held?: boolean;
  /** Why the last attempt to send it did not work. It then waits for the user as well. */
  problem?: string;
  /**
   * Sent while a reply was being written, to go out when it is done: shown under Queued, in
   * the order the user put them, apart from messages scheduled for a time.
   */
  queued?: boolean;
  /** The user chose "Stop and send": it goes first, as soon as the stopped reply has ended. */
  afterStop?: boolean;
}

/** A message handed to the agent while it works, until the agent has read it. */
export interface SteerMessage {
  id: string;
  sessionId: string;
  text: string;
}

export type PermissionReply = 'once' | 'always' | 'reject';

/** `ask` (default): tool calls wait for the user. `auto`: they are approved without asking. */
export type ApprovalMode = 'ask' | 'auto';
export function approvalMode(value: unknown): ApprovalMode {
  return value === 'auto' ? 'auto' : 'ask';
}

export interface PermissionRequest {
  id: string;
  sessionId: string;
  /** Short label, e.g. "bash" or "edit". */
  kind: string;
  title: string;
  detail?: string;
  /** Tool call this request belongs to, if known. */
  callId?: string;
  /** Files the request is about (opencode's read and edit requests), for the protected-files check. */
  paths?: string[];
  /** Set by the chat when the command guard flags the command: drawn as the red card, never auto-approved. */
  danger?: CommandDanger;
}

export interface QuestionItem {
  header?: string;
  question: string;
  options: { label: string; description?: string }[];
  /** More than one option may be chosen. */
  multiple?: boolean;
  /** `false` when the engine only accepts the listed options; otherwise the user may type an answer. */
  custom?: boolean;
}

export interface QuestionRequest {
  id: string;
  sessionId: string;
  questions: QuestionItem[];
  /** An MCP server asks for input (MCP elicitation): drawn as a form; `questions` is empty. */
  form?: FormRequest;
  /** The agent proposes a plan and waits for approval: shown as the plan document; `questions` is empty. */
  plan?: { text: string; callId?: string };
}

export type McpStatus = 'connected' | 'disabled' | 'failed' | 'needs_auth' | 'connecting';

export interface McpServerInfo {
  name: string;
  status: McpStatus;
  enabled: boolean;
  error?: string;
  toolCount?: number;
  transport?: 'stdio' | 'http' | 'unknown';
  /** Where the definition lives, e.g. "opencode.json", ".mcp.json", "settings". */
  source?: string;
  /** False when the engine cannot switch this server on/off. */
  canToggle: boolean;
}

export type CommandSource = 'builtin' | 'engine' | 'mcp' | 'skill';

export interface SlashCommand {
  name: string;
  description: string;
  source: CommandSource;
  argumentHint?: string;
}

export interface EngineCapabilities {
  agents: boolean;
  fork: boolean;
  /** A new session can be started from a message of this one: everything before that message is kept. */
  forkAt: boolean;
  /** Files can be put back to how they were before a message, with the conversation kept. */
  rewind: boolean;
  /**
   * True when fork-from and rewind work only from messages marked `checkpoint` (Claude Code:
   * messages sent before checkpoints were recorded have nothing to go back to).
   */
  checkpointed: boolean;
  share: boolean;
  undo: boolean;
  compact: boolean;
  images: boolean;
  mcpToggle: boolean;
  permissions: boolean;
  providerAuth: boolean;
  /** Engine keeps sessions itself (true) or the extension stores them locally (false). */
  remoteSessions: boolean;
  /**
   * A message can be handed to the agent while it works ("Steer now"): it reads it after its
   * current step, in the same turn. Without it, steering means stopping the reply first.
   */
  steer: boolean;
}

export type EngineState = 'idle' | 'starting' | 'ready' | 'unavailable' | 'error';

export interface EngineStatus {
  engine: EngineId;
  state: EngineState;
  detail?: string;
  version?: string;
}

/** How an engine that has its own account (Claude Code, Codex) is signed in. */
export type AuthMode = 'subscription' | 'apiKey';

export interface AuthStatus {
  engine: EngineId;
  /** What the user chose: their Claude / ChatGPT account (default) or an API key. */
  mode: AuthMode;
  /** `undefined` when the CLI could not tell (an older CLI, or an unusual setup). */
  signedIn: boolean | undefined;
  /** How requests are billed right now, when known. `apiKey` while `mode` is `subscription` is worth a warning. */
  billing?: AuthMode;
  /** Short description shown in the chat, e.g. "Claude account · you@example.com". */
  label?: string;
  /** Waiting for the sign-in that was started in a terminal. */
  pending?: boolean;
}

export type SessionActivity = 'idle' | 'busy' | 'retry';

export type EngineEvent =
  | { type: 'engine.status'; status: EngineStatus }
  | { type: 'session.updated'; session: SessionInfo }
  | { type: 'session.deleted'; sessionId: string }
  /** `final`: said by the chat itself to end a turn it kept open for agents; engines never set it. */
  | { type: 'session.status'; sessionId: string; activity: SessionActivity; detail?: string; final?: boolean }
  /** `infoOnly`: metadata changed; keep the parts already known for this message. */
  | { type: 'message.updated'; message: ChatMessage; infoOnly?: boolean }
  | { type: 'message.removed'; sessionId: string; messageId: string }
  | { type: 'part.updated'; sessionId: string; messageId: string; part: Part }
  | { type: 'part.delta'; sessionId: string; messageId: string; partId: string; delta: string }
  | { type: 'part.removed'; sessionId: string; messageId: string; partId: string }
  | { type: 'permission.asked'; request: PermissionRequest }
  | { type: 'permission.resolved'; sessionId: string; requestId: string }
  | { type: 'question.asked'; request: QuestionRequest }
  | { type: 'question.resolved'; sessionId: string; requestId: string }
  | { type: 'usage'; sessionId: string; messageId: string; model: ModelRef; usage: TokenUsage }
  | { type: 'mcp.changed' }
  | { type: 'catalog.changed' }
  | { type: 'error'; sessionId?: string; message: string }
  /** Messages handed over with `steer` that the turn ended before reading: the chat sends them next instead. */
  | { type: 'steer.returned'; sessionId: string; ids: string[] }
  /**
   * What the session's turn has left running in the background (the whole list each time), and
   * when the model's reply ended with it still running. Only from engines whose backend reports
   * this (Claude Code); an empty list when the last of it has finished.
   */
  | { type: 'background.changed'; sessionId: string; tasks: BackgroundTask[]; replyEndedAt?: number };

export interface PromptInput {
  text: string;
  attachments: Attachment[];
  model?: ModelRef;
  agent?: string;
  /** Thinking effort for this turn (one of the model's `efforts`); absent means the model's default. */
  effort?: string;
}

/** Per-model aggregate used by the usage dashboard. */
export interface UsageRow {
  engine: EngineId;
  providerId: string;
  modelId: string;
  usage: TokenUsage;
  messages: number;
}

export interface SessionUsage {
  engine: EngineId;
  sessionId: string;
  title: string;
  updatedAt: number;
  usage: TokenUsage;
  messages: number;
  byModel: UsageRow[];
}

export interface UsageSummary {
  since: number;
  total: TokenUsage;
  messages: number;
  byModel: UsageRow[];
  byDay: { day: string; usage: TokenUsage }[];
  sessions: SessionUsage[];
}
