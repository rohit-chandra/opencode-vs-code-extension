import { clipOutput } from '../../shared/steps';
import { totalTokens } from '../../shared/types';
import type { AuthField, AuthMethod, ChatMessage, McpServerInfo, McpStatus, ModelRef, Part, PermissionRequest, ProviderInfo, QuestionRequest, SessionInfo, SubAgentRun, TokenUsage, ToolPart, ToolStatus } from '../../shared/types';
import { mapUsage } from './mapping';
import type { OcTokens } from './mapping';

/*
 * Shapes of OpenCode 2's API (`/api/*`, see `GET /openapi.json` on a running server) and
 * how they map onto the normalized model. OpenCode 1 is mapped in `mapping.ts`.
 */

export interface V2ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}
export interface V2Error {
  type?: string;
  message?: string;
  status?: number;
}
export interface V2Session {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  model?: V2ModelRef;
  time?: { created?: number; updated?: number };
  revert?: { messageID?: string };
  location?: { directory?: string };
}
export interface V2ToolContent {
  type: string;
  text?: string;
  uri?: string;
  name?: string | null;
}
export interface V2ToolState {
  status: 'streaming' | 'running' | 'completed' | 'error';
  input?: unknown;
  content?: V2ToolContent[];
  error?: V2Error;
  metadata?: Record<string, unknown>;
}
export interface V2ToolTime {
  created?: number;
  ran?: number;
  completed?: number;
}
export type V2Content = { type: 'text'; text: string } | { type: 'reasoning'; text: string } | { type: 'tool'; id: string; name: string; state: V2ToolState; time?: V2ToolTime };
export interface V2File {
  mime?: string;
  name?: string;
  source?: { type: string; uri?: string };
}
export interface V2Message {
  id: string;
  type: string;
  time?: { created?: number; completed?: number };
  // user
  text?: string;
  files?: V2File[];
  // assistant
  agent?: string;
  model?: V2ModelRef;
  content?: V2Content[];
  finish?: string;
  cost?: number;
  tokens?: OcTokens;
  error?: V2Error;
  retry?: { attempt?: number; error?: V2Error };
  // compaction
  status?: string;
  reason?: string;
  // idle
  outcome?: string;
  // shell
  command?: string;
  exit?: number | string;
  output?: { output?: string };
  // skill
  name?: string;
}

/** Stopping a reply, or declining a tool call, is reported as an error of this type. It is not one. */
export const isAbort = (e: V2Error | undefined): boolean => e?.type === 'aborted';

export function v2ModelRef(m: V2ModelRef | undefined): ModelRef | undefined {
  return m?.id && m.providerID ? { providerId: m.providerID, modelId: m.id } : undefined;
}

export function mapV2Session(s: V2Session, fallbackTime = Date.now()): SessionInfo {
  const created = s.time?.created ?? fallbackTime;
  return { id: s.id, engine: 'opencode', title: s.title?.trim() || 'New session', createdAt: created, updatedAt: s.time?.updated ?? created, parentId: s.parentID };
}

/* Part ids are derived, so a part streamed live and the same part read from history match. */
export const textPartId = (messageId: string, ordinal: number) => `${messageId}:text:${ordinal}`;
export const reasoningPartId = (messageId: string, ordinal: number) => `${messageId}:reasoning:${ordinal}`;
export const toolPartId = (messageId: string, callId: string) => `${messageId}:tool:${callId}`;

/** Tool output is kept up to a generous limit; see `clipOutput`. */
const clip = clipOutput;

export function toolOutput(content: V2ToolContent[] | undefined): string | undefined {
  if (!content?.length) return undefined;
  return clip(content.map((c) => (c.type === 'text' ? (c.text ?? '') : `[file: ${c.name || c.uri || 'attachment'}]`)).join('\n'));
}

export function mapV2Tool(messageId: string, tool: { id: string; name: string; state: V2ToolState; time?: V2ToolTime }): ToolPart {
  const st = tool.state;
  const status = st.status === 'completed' ? 'completed' : st.status === 'error' ? 'error' : st.status === 'running' ? 'running' : 'pending';
  const part: ToolPart = {
    id: toolPartId(messageId, tool.id),
    type: 'tool',
    tool: tool.name,
    callId: tool.id,
    status,
    // While the arguments are still streaming, `input` is the partial JSON text.
    input: st.status === 'streaming' ? undefined : st.input,
    output: toolOutput(st.content),
    error: st.status === 'error' ? (st.error?.message ?? 'Tool failed') : undefined,
    startedAt: tool.time?.ran ?? tool.time?.created,
    endedAt: tool.time?.completed,
  };
  if (tool.name === 'subagent' && st.status !== 'streaming') {
    part.sub = subagentRun(st, status);
    // The call answers at once with a note for the model ("working in the background, do not poll").
    if (part.sub.sessionId && part.output && /^The subagent is working in the background/.test(part.output)) part.output = undefined;
  }
  return part;
}

/**
 * The sub-agent a `subagent` call starts. It runs in a child session (`metadata.sessionID`),
 * in the background: the call returns as soon as the agent is launched, so once there is a
 * child session only that session says when the agent is done (`SubAgentTracker`).
 */
function subagentRun(st: V2ToolState, status: ToolStatus): SubAgentRun {
  const i = (st.input && typeof st.input === 'object' ? st.input : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  const sessionId = text(st.metadata?.sessionID) ?? text(i.sessionID);
  return {
    status: status === 'error' ? 'error' : status === 'completed' && !sessionId ? 'completed' : 'running',
    type: text(i.agent),
    description: text(i.description),
    prompt: text(i.prompt),
    sessionId,
    model: text(i.model),
  };
}

function fileName(f: V2File): string {
  if (f.name) return f.name;
  try {
    if (f.source?.uri) return decodeURIComponent(new URL(f.source.uri).pathname.split('/').pop() || 'attachment');
  } catch {
    /* not a URL */
  }
  return 'attachment';
}

/**
 * One entry of a session's message list. OpenCode 2 keeps more than chat messages there
 * (model and agent switches, idle markers, instructions); those map to nothing.
 */
export function mapV2Message(sessionId: string, m: V2Message): ChatMessage | undefined {
  const createdAt = m.time?.created ?? Date.now();
  switch (m.type) {
    case 'user': {
      const parts: Part[] = [];
      if (m.text) parts.push({ id: textPartId(m.id, 0), type: 'text', text: m.text });
      (m.files ?? []).forEach((f, i) => parts.push({ id: `${m.id}:file:${i}`, type: 'file', filename: fileName(f), mime: f.mime ?? 'application/octet-stream', url: f.source?.type === 'uri' ? f.source.uri : undefined }));
      return { id: m.id, sessionId, role: 'user', createdAt, parts };
    }
    case 'assistant': {
      const parts: Part[] = [];
      let texts = 0;
      let reasonings = 0;
      for (const c of m.content ?? []) {
        if (c.type === 'text') parts.push({ id: textPartId(m.id, texts++), type: 'text', text: c.text ?? '' });
        else if (c.type === 'reasoning') parts.push({ id: reasoningPartId(m.id, reasonings++), type: 'reasoning', text: c.text ?? '' });
        else if (c.type === 'tool') parts.push(mapV2Tool(m.id, c));
      }
      const usage = mapUsage(m.tokens, m.cost);
      return {
        id: m.id,
        sessionId,
        role: 'assistant',
        createdAt,
        completedAt: m.time?.completed,
        parts,
        model: v2ModelRef(m.model),
        agent: m.agent,
        usage,
        // One message per model call, so its tokens are the context after it.
        ...(usage && totalTokens(usage) > 0 ? { contextTokens: totalTokens(usage), calls: 1 } : {}),
        error: m.error && !isAbort(m.error) ? (m.error.message ?? m.error.type ?? 'Error') : undefined,
      };
    }
    case 'compaction': {
      const failed = m.status === 'failed';
      const text = failed ? `Could not compact the conversation: ${m.error?.message ?? 'unknown error'}` : m.status === 'running' ? 'Compacting the conversation…' : 'Conversation compacted';
      return { id: m.id, sessionId, role: 'assistant', createdAt, completedAt: m.status === 'running' ? undefined : createdAt, parts: [{ id: `${m.id}:notice`, type: 'notice', level: failed ? 'error' : 'info', text }], model: v2ModelRef(m.model), usage: mapUsage(m.tokens, m.cost) };
    }
    case 'shell': {
      const done = m.status && m.status !== 'running';
      const failed = done && (m.status !== 'exited' || (typeof m.exit === 'number' && m.exit !== 0));
      return {
        id: m.id,
        sessionId,
        role: 'assistant',
        createdAt,
        completedAt: m.time?.completed,
        parts: [{ id: toolPartId(m.id, 'shell'), type: 'tool', tool: 'shell', callId: m.id, status: failed ? 'error' : done ? 'completed' : 'running', input: { command: m.command }, output: m.output?.output ? clip(m.output.output) : undefined, error: failed ? `Command ${m.status === 'exited' ? `exited with ${m.exit}` : m.status}` : undefined }],
      };
    }
    case 'idle':
      // A turn that failed before the model answered (no credentials, no such model) leaves only this.
      if (m.outcome !== 'failed' || !m.error || isAbort(m.error)) return undefined;
      return { id: m.id, sessionId, role: 'assistant', createdAt, completedAt: createdAt, parts: [], error: m.error.message ?? m.error.type ?? 'Error' };
    default:
      return undefined;
  }
}

/**
 * The messages to show. A turn that failed is reported twice (on the reply and on the idle
 * marker after it), and "undo" only stages a revert: the messages stay until the next prompt.
 */
export function mapV2Messages(sessionId: string, raw: V2Message[], revertMessageId?: string): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of raw) {
    if (revertMessageId && m.id === revertMessageId) break;
    const mapped = mapV2Message(sessionId, m);
    if (!mapped) continue;
    const prev = out[out.length - 1];
    if (m.type === 'idle' && prev?.role === 'assistant' && prev.error) continue;
    out.push(mapped);
  }
  return out;
}

export function mapV2Usage(tokens: OcTokens | undefined, cost: number | undefined): TokenUsage | undefined {
  return mapUsage(tokens, cost);
}

export function mapV2Mcp(servers: { name: string; status?: { status?: string; error?: string } }[]): McpServerInfo[] {
  const known: Record<string, McpStatus> = { connected: 'connected', disabled: 'disabled', failed: 'failed', needs_auth: 'needs_auth', pending: 'connecting' };
  return servers
    .map((s) => {
      const status = known[s.status?.status ?? ''] ?? 'failed';
      return { name: s.name, status, enabled: status !== 'disabled', error: s.status?.error, canToggle: true, source: 'opencode', transport: 'unknown' as const };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface V2Permission {
  id: string;
  sessionID: string;
  action?: string;
  resources?: string[];
  message?: string;
  metadata?: Record<string, unknown>;
  source?: { type?: string; id?: string };
}

export function mapV2Permission(p: V2Permission): PermissionRequest {
  const kind = p.action ?? 'tool';
  const resources = (p.resources ?? []).filter(Boolean);
  const meta = p.metadata ?? {};
  const detail = typeof meta.diff === 'string' ? meta.diff : resources.join('\n');
  const short = resources.length === 1 && resources[0].length < 60 && !resources[0].includes('\n');
  return {
    id: p.id,
    sessionId: p.sessionID,
    kind,
    title: p.message || `Allow ${kind}${short ? `: ${resources[0]}` : ''}?`,
    detail: detail ? (detail.length > 4000 ? detail.slice(0, 4000) + '\n…' : detail) : undefined,
    callId: p.source?.id,
    ...(kind === 'read' || kind === 'edit' ? { paths: resources } : {}),
  };
}

/* ------------------------------------------------------------------ forms */

export interface V2FormField {
  key: string;
  type: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  placeholder?: string;
  default?: unknown;
  options?: { value: string; label: string; description?: string }[];
  custom?: boolean;
  when?: { key: string; op?: string; value?: unknown }[];
  url?: string;
}
export interface V2Form {
  id: string;
  sessionID: string;
  title?: string;
  fields?: V2FormField[];
}

const YES_NO = [{ label: 'Yes' }, { label: 'No' }];

/** The fields a person answers: not the hidden ones, and not links to an external page. */
const askable = (f: V2FormField) => !f.hidden && f.type !== 'external';

/** A form the agent (or a tool) wants filled in, shown with the chat's question card. */
export function mapV2Form(form: V2Form): QuestionRequest {
  return {
    id: form.id,
    sessionId: form.sessionID,
    questions: (form.fields ?? []).filter(askable).map((f) => {
      const text = f.description || f.title || f.key;
      const header = f.description && f.title ? f.title : undefined;
      if (f.type === 'boolean') return { header, question: text, options: YES_NO, custom: false as const };
      const options = (f.options ?? []).map((o) => ({ label: o.label, description: o.description }));
      return { header, question: text, options, multiple: f.type === 'multiselect' || undefined, custom: options.length > 0 && f.custom === false ? (false as const) : undefined };
    }),
  };
}

/** Turn the chat's answers (one list of chosen labels per question) into the form's answer object. */
export function formAnswer(form: V2Form, answers: string[][]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let i = 0;
  for (const f of form.fields ?? []) {
    if (!askable(f)) {
      if (f.hidden && f.default !== undefined) out[f.key] = f.default;
      continue;
    }
    const given = (answers[i++] ?? []).filter((a) => typeof a === 'string');
    const value = (label: string) => f.options?.find((o) => o.label === label)?.value ?? label;
    if (f.type === 'multiselect') out[f.key] = given.map(value);
    else if (given.length === 0) continue;
    else if (f.type === 'boolean') out[f.key] = /^(yes|true|y)$/i.test(given[0].trim());
    else if (f.type === 'number' || f.type === 'integer') out[f.key] = Number(given[0]);
    else out[f.key] = given.map(value).join(', ');
  }
  return out;
}

/* ----------------------------------------------------------- integrations */

export interface V2IntegrationMethod {
  type: 'oauth' | 'key' | 'external' | 'env' | 'command' | string;
  id?: string;
  label?: string;
  form?: V2FormField[];
  names?: string[];
}
export interface V2Integration {
  id: string;
  name?: string;
  methods?: V2IntegrationMethod[];
  connections?: { type?: string; label?: string; method?: string; status?: { status?: string; message?: string } }[];
}

function authFields(form: V2FormField[] | undefined): AuthField[] | undefined {
  const fields = (form ?? [])
    .filter((f) => f.type !== 'external')
    .map((f): AuthField => ({
      key: f.key,
      title: f.title || f.description || f.key,
      description: f.title ? f.description : undefined,
      type: f.type === 'boolean' ? 'boolean' : f.type === 'number' || f.type === 'integer' ? 'number' : 'string',
      required: f.required,
      hidden: f.hidden,
      placeholder: f.placeholder,
      default: typeof f.default === 'string' || typeof f.default === 'number' || typeof f.default === 'boolean' ? f.default : undefined,
      options: f.options?.length ? f.options.map((o) => ({ value: o.value, label: o.label, description: o.description })) : undefined,
      when: f.when?.length ? f.when.map((w) => ({ key: w.key, op: w.op ?? 'eq', value: w.value })) : undefined,
    }));
  return fields.length ? fields : undefined;
}

/**
 * What OpenCode 2 can connect to ("integrations") and how: a browser sign-in (`oauth`), a
 * login another tool already holds (`external`), or an API key. A subscription comes first.
 */
export function mapV2Integration(i: V2Integration): ProviderInfo {
  const methods: AuthMethod[] = [];
  for (const m of i.methods ?? []) {
    if (m.type === 'oauth' && m.id) methods.push({ type: 'oauth', id: m.id, label: m.label || 'Sign in', fields: authFields(m.form) });
    else if (m.type === 'external' && m.id) methods.push({ type: 'external', id: m.id, label: m.label || 'Use an existing login', fields: authFields(m.form) });
    else if (m.type === 'key') methods.push({ type: 'api', label: m.label || 'API key', fields: authFields(m.form) });
  }
  const rank = { oauth: 0, external: 1, api: 2 };
  methods.sort((a, b) => rank[a.type] - rank[b.type]);
  const connections = i.connections ?? [];
  const needsAuth = connections.find((c) => c.status?.status === 'needs_auth');
  return { id: i.id, name: i.name || i.id, connected: connections.length > 0 && !needsAuth, models: [], authMethods: methods, account: connections.find((c) => c.type === 'credential')?.label, problem: needsAuth?.status?.message };
}

/**
 * How an integration is connected, in words: the method its connection was made with (a
 * subscription sign-in, another tool's login, an API key, an environment variable).
 */
export function v2SignIn(i: V2Integration | undefined): string | undefined {
  const conn = i?.connections?.find((c) => c.status?.status !== 'needs_auth') as { method?: string; type?: string } | undefined;
  if (!i || !conn) return undefined;
  const method = (i.methods ?? []).find((m) => (conn.method !== undefined && (m.id === conn.method || m.type === conn.method)) || m.type === conn.type);
  const kind = method?.type ?? conn.method ?? conn.type;
  if (kind === 'oauth') return method?.label ? `Subscription sign-in (${method.label})` : 'Subscription sign-in';
  if (kind === 'external') return method?.label || 'Existing login';
  if (kind === 'key') return 'API key';
  if (kind === 'env') return 'API key from an environment variable';
  return undefined;
}

/** The connected integrations as one comparable string, to notice a sign-in made somewhere else. */
export function connectionsKey(integrations: V2Integration[] | undefined): string {
  return (integrations ?? [])
    .filter((i) => Array.isArray(i.connections) && i.connections.length > 0)
    .map((i) => `${i.id}:${JSON.stringify(i.connections)}`)
    .sort()
    .join('|');
}

/** A device code inside sign-in instructions such as "Enter code: ABCD-1234". */
export function deviceCode(instructions: string | undefined): string | undefined {
  return /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(instructions ?? '')?.[1];
}
