import type { HostToWebview, ViewState, WebviewToHost } from '../../src/shared/protocol';
import { applyMessageEvent } from '../../src/shared/reducer';
import { NO_WORKFLOW } from '../../src/shared/workflow';
import { GUARD_DEFAULT } from '../../src/shared/guard';
import type { ChatMessage } from '../../src/shared/types';
import { NO_SECRETS } from '../../src/shared/vault';
import { NO_DICTATION } from '../../src/shared/voice';
import { GIT_ATTRIBUTION_DEFAULT } from '../../src/shared/gitAttribution';
import { NO_AGENT_SETUP } from '../../src/shared/agentSetup';

interface VsCodeApi {
  postMessage(message: WebviewToHost): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

export const vscode: VsCodeApi = acquireVsCodeApi();
export const send = (message: WebviewToHost): void => vscode.postMessage(message);

const EMPTY: ViewState = {
  engine: 'opencode',
  engines: [],
  capabilities: { agents: false, fork: false, forkAt: false, rewind: false, checkpointed: false, share: false, undo: false, compact: false, images: false, mcpToggle: false, permissions: false, providerAuth: false, remoteSessions: false, steer: false },
  sessions: [],
  folder: undefined,
  otherSessions: [],
  allSessions: undefined,
  peek: undefined,
  suggestion: undefined,
  sessionId: undefined,
  bookmarks: [],
  messages: [],
  activity: 'idle',
  activityDetail: undefined,
  background: { tasks: [] },
  agentsWaitingSince: undefined,
  providers: [],
  model: undefined,
  effort: undefined,
  agents: [],
  agent: undefined,
  commands: [],
  mcp: [],
  attachments: [],
  permissions: [],
  questions: [],
  scheduled: [],
  sessionUsage: undefined,
  usage: undefined,
  // Off until the host says otherwise: a user who turned the companion off must not have its bundle loaded at start-up.
  avatar: { enabled: false, style: 'buddy', moves: 'all' },
  companionCue: undefined,
  zoom: 1,
  htmlPreview: true,
  providerColors: true,
  activeFile: undefined,
  trusted: true,
  canRetry: false,
  recentModels: [],
  auth: undefined,
  approvals: 'ask',
  panel: { name: 'none', nonce: 0 },
  diagnostics: '',
  feedbackDraft: undefined,
  notice: undefined,
  loading: true,
  modelList: { state: 'loading' },
  attention: [],
  notify: { levels: { approval: 'desktop', question: 'desktop', finished: 'vscode', failed: 'vscode' }, sound: false, badgeUnseen: true },
  keepAwake: { mode: 'agents', hours: 3, screen: false, holding: false },
  steering: [],
  steered: [],
  steerNoAsk: [],
  changes: { turns: [], session: [] },
  worktrees: { available: false, list: [] },
  compare: { runs: [] },
  plan: undefined,
  workflow: NO_WORKFLOW,
  sessionMarks: {},
  fileLinks: 'side',
  changesCardOpen: false,
  secrets: NO_SECRETS,
  guard: GUARD_DEFAULT,
  dictation: NO_DICTATION,
  newFeatures: [],
  git: GIT_ATTRIBUTION_DEFAULT,
  agentSetup: NO_AGENT_SETUP,
};

/** A side question as the sheet shows it. */
export interface Aside {
  requestId: number;
  question: string;
  quote?: string;
  status: 'asking' | 'done' | 'error';
  text?: string;
  error?: string;
  model?: string;
  cost?: number;
  tokens?: number;
  branched?: boolean;
}

type Listener = () => void;

/** Mirror of the host's view state plus a few webview-only signals. */
class Store {
  state: ViewState = EMPTY;
  /** Timestamp of the last streamed text chunk; drives the avatar's "speaking" mood. */
  lastDelta = 0;
  /** When anything was last heard of the open session (an event, or a change of its activity): "No word from … for 40s" counts from here. */
  lastEvent = Date.now();
  /**
   * Whether the latest change to the messages came from the stream (an engine event) rather than
   * from a whole state or a patch. Text that shows up with the stream is revealed at an even
   * pace; a conversation that is opened, even in the middle of a reply, is shown as it is.
   */
  streamed = false;
  /** Last keystroke in the message box; drives the "listening" mood. */
  typingAt = 0;
  /** Last pointer or keyboard activity anywhere in the view; Agent Smith dozes off without any. */
  lastInteraction = Date.now();
  /** Reply text quoted into the next message (Quote); shown as a chip over the message box. */
  quote: string | undefined;
  /** The side question sheet: open when set, with the questions asked since it opened, oldest first. */
  asides: Aside[] | undefined;
  /** The text the sheet was opened about (a selection, or a whole reply), quoted with its first question. */
  asideQuote: string | undefined;
  private listeners = new Set<Listener>();
  private fileWaiters = new Map<number, (files: { path: string; relative: string }[]) => void>();
  private transcriptWaiters = new Map<number, (answer: { messages?: ChatMessage[]; error?: string }) => void>();
  private requestId = 0;
  private hostListeners = new Set<(m: HostToWebview) => void>();

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  onHostMessage(l: (m: HostToWebview) => void): () => void {
    this.hostListeners.add(l);
    return () => this.hostListeners.delete(l);
  }

  private scheduled = false;
  /**
   * Notify subscribers at most once per animation frame. A fast model can deliver dozens of
   * chunks between two frames; rendering each one separately would only burn CPU.
   */
  private emit(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    const flush = () => {
      this.scheduled = false;
      for (const l of [...this.listeners]) l();
    };
    if (document.hidden) setTimeout(flush, 0);
    else requestAnimationFrame(flush);
  }

  /** Mark the user as typing (throttled re-render so the companion can react). */
  typing(): void {
    const now = Date.now();
    const wasTyping = now - this.typingAt < 1600;
    this.typingAt = now;
    this.lastInteraction = now;
    if (!wasTyping) this.emit();
  }

  receive(msg: HostToWebview): void {
    switch (msg.type) {
      case 'state':
        this.state = msg.state;
        this.streamed = false;
        this.lastEvent = Date.now();
        break;
      case 'patch': {
        // The host sends cleared fields as null (JSON drops undefined): clear them here.
        const patch: Record<string, unknown> = { ...msg.patch };
        for (const k of Object.keys(patch)) if (patch[k] === null) patch[k] = undefined;
        this.state = { ...this.state, ...(patch as Partial<ViewState>) };
        if ('messages' in patch) this.streamed = false;
        // Signs of life of the open session; other patches (another session's badge, a setting) are not.
        if ('messages' in patch || 'activity' in patch || 'background' in patch || 'sessionId' in patch || 'permissions' in patch || 'questions' in patch) this.lastEvent = Date.now();
        break;
      }
      case 'event':
      case 'events': {
        if (!this.state.sessionId) return;
        this.lastEvent = Date.now();
        let messages = this.state.messages;
        for (const event of msg.type === 'event' ? [msg.event] : msg.events) {
          if (event.type === 'part.delta' || event.type === 'part.updated') this.lastDelta = Date.now();
          messages = applyMessageEvent(messages, event, this.state.sessionId);
        }
        if (messages === this.state.messages) return;
        this.state = { ...this.state, messages };
        this.streamed = true;
        break;
      }
      case 'fileResults': {
        this.fileWaiters.get(msg.requestId)?.(msg.files);
        this.fileWaiters.delete(msg.requestId);
        return;
      }
      case 'agentTranscript': {
        this.transcriptWaiters.get(msg.requestId)?.({ messages: msg.messages, error: msg.error });
        this.transcriptWaiters.delete(msg.requestId);
        return;
      }
      case 'asideAnswer': {
        const list = this.asides;
        if (!list?.some((a) => a.requestId === msg.requestId)) return;
        this.asides = list.map((a) => (a.requestId === msg.requestId ? { ...a, status: msg.error ? 'error' : 'done', text: msg.text, error: msg.error, model: msg.model, cost: msg.cost, tokens: msg.tokens, branched: msg.branched } : a));
        break;
      }
      case 'visible':
        window.dispatchEvent(new CustomEvent('ochub-visible', { detail: msg.visible }));
        return;
      default:
        for (const l of [...this.hostListeners]) l(msg);
        return;
    }
    this.emit();
  }

  setQuote(text: string | undefined): void {
    this.quote = text?.trim() || undefined;
    this.emit();
  }

  /** Open the side question sheet, about `quote` when given. */
  openAside(quote?: string): void {
    this.asides = this.asides ?? [];
    this.asideQuote = quote?.trim() || undefined;
    this.emit();
  }

  closeAside(): void {
    for (const a of this.asides ?? []) if (a.status === 'asking') send({ type: 'asideStop', requestId: a.requestId });
    this.asides = undefined;
    this.asideQuote = undefined;
    this.emit();
  }

  /** Ask a side question; the first one asked in the sheet carries the quoted text. */
  ask(question: string): void {
    const requestId = ++this.requestId;
    const quote = this.asides && this.asides.length === 0 ? this.asideQuote : undefined;
    this.asides = [...(this.asides ?? []), { requestId, question, quote, status: 'asking' }];
    send({ type: 'aside', requestId, text: question, quote });
    this.emit();
  }

  /** What a sub-agent did, read from the session it ran in. No `messages`: the engine keeps none for its agents. */
  agentTranscript(childSessionId: string): Promise<{ messages?: ChatMessage[]; error?: string }> {
    const requestId = ++this.requestId;
    return new Promise((resolve) => {
      this.transcriptWaiters.set(requestId, resolve);
      send({ type: 'agentTranscript', requestId, childSessionId });
      setTimeout(() => {
        if (this.transcriptWaiters.delete(requestId)) resolve({ error: 'The engine did not answer in time.' });
      }, 20_000);
    });
  }

  searchFiles(query: string): Promise<{ path: string; relative: string }[]> {
    const requestId = ++this.requestId;
    return new Promise((resolve) => {
      this.fileWaiters.set(requestId, resolve);
      send({ type: 'searchFiles', requestId, query });
      setTimeout(() => {
        if (this.fileWaiters.delete(requestId)) resolve([]);
      }, 4000);
    });
  }
}

export const store = new Store();
window.addEventListener('message', (e: MessageEvent<HostToWebview>) => store.receive(e.data));
for (const type of ['pointerdown', 'keydown', 'wheel'] as const) window.addEventListener(type, () => (store.lastInteraction = Date.now()), { passive: true });
