import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { MAX_IMAGE_BYTES, isImageMime, mimeForPath } from '../core/attachments';
import { droppedName, droppedPath, wslMountRoot } from '../core/dropPaths';
import type { DropHost } from '../core/dropPaths';
import { CatalogCache } from '../core/catalogCache';
import { retryDelay } from '../shared/modelList';
import type { Disposable } from '../core/emitter';
import type { Engine, Logger } from '../core/engine';
import { errorMessage, withoutStack } from '../core/engine';
import { newestFirst } from '../shared/modelOrder';
import { newId } from '../core/ids';
import { sessionDigest } from '../core/sessionDigest';
import { SessionNamer } from '../core/sessionNamer';
import { NextTasks } from './nextTask';
import { MoreContext } from './moreContext';
import { Workflow } from './workflow';
import { Dictation } from './dictation';
import { AgentSetup } from './agentSetup';
import type { AgentSystem } from './agentSetup';
import type { VoiceBridge } from './dictation';
import type { DebugSnapshot } from '../core/debugContext';
import { handoffMessage, lastTurn, messageText as followUpText } from '../shared/followUp';
import { cleanMessageText } from '../shared/sessionTitle';
import { BUILTIN_COMMANDS, helpMarkdown, isBuiltin, mergeCommands, parseSlash } from '../core/slashCommands';
import { SEEN_FEATURES_KEY, isNewFeature, unseenFeatures } from '../shared/newFeatures';
import { GitAttribution } from './gitAttribution';
import { movesSetting } from '../shared/avatarMoves';
import type { MovesSetting } from '../shared/avatarMoves';
import type { KeyValueStore, UsageLedger } from '../core/usageLedger';
import { PROVIDER_PRESETS, presetById, resolveProvider, secretKeyFor } from '../engines/direct/presets';
import type { ProviderConfig } from '../engines/direct/presets';
import { deviceCode } from '../engines/opencode/mappingV2';
import { TurnTimer, doctorTimingLine, timingLine } from '../core/turnTiming';
import type { TurnTiming } from '../core/turnTiming';
import { buildIssueUrl, diagnosticsMarkdown, feedbackKind, osLabel } from '../shared/feedback';
import { effortLabel, isCostlyEffort, matchEffort, resolveEffort } from '../shared/effort';
import type { EnvironmentInfo, FeedbackKind } from '../shared/feedback';
import type { AvatarStyle, FileLinkMode, HostToWebview, ViewState, WebviewToHost } from '../shared/protocol';
import { FILE_LINK_MODES } from '../shared/protocol';
import { CONTINUE_TEXT, endsWithQuestion, finalAnswer, keepsPartialTurn, notHeld, withMarks } from '../shared/sessionStates';
import { SessionMarks } from './sessionMarks';
import { previewPrompt } from '../shared/htmlPreview';
import { applyMessageEvent, messageText } from '../shared/reducer';
import { ATTENTION_EVENTS, AttentionTracker, DEFAULT_NOTIFY, atLeast, counted, notifyLevel, quickCommand } from '../shared/attention';
import type { AttentionAlert, AttentionItem, AttentionSignal, NotifySettings, UnseenRecord } from '../shared/attention';
import { agentsAtWork, agentsRunning } from '../shared/subagents';
import { NO_BACKGROUND } from '../shared/turnStatus';
import type { BackgroundState } from '../shared/turnStatus';
import { runShell } from '../core/shell';
import type { ShellHandle } from '../core/shell';
import { KeepAwake, awakePlatform, onBattery } from '../core/keepAwake';
import type { AwakePlatform } from '../core/keepAwake';
import { PREVIEW_LINES, cleanOutput, previewLines, roughTokens, shellCommand, shellSummary, unescapeBang } from '../shared/shell';
import type { ShellRun } from '../shared/shell';
import type { TerminalRun } from '../shared/context';
import { asideRequest, asideWithTranscript } from '../shared/aside';
import { awakeHours, awakeLabel, awakeMode, awakeWanted } from '../shared/keepAwake';
import type { AwakeMode, AwakeState } from '../shared/keepAwake';
import { MAX_AHEAD, MINUTE, parseWhen, untilLabel, whenLabel } from '../shared/sendLater';
import { ENGINE_LABELS } from '../shared/types';
import { approvalMessage, looksLikePlan, planText, quoteLines, revisionMessage } from '../shared/plan';
import type { PlanDoc } from '../shared/plan';
import type { FormReply } from '../shared/elicitation';
import { splitTurn } from '../shared/turns';
import { approvalMode } from '../shared/types';
import { clipOutput } from '../shared/steps';
import { filesChangedFrom, messageActions, promptText } from '../shared/rewind';
import { NO_CHANGES } from '../shared/changes';
import { ChangeTracker } from './changeTracker';
import { CompareRunner } from './compareRunner';
import { WorktreeSessions } from './worktreeSessions';
import { NO_WORKTREES } from '../shared/worktree';
import { NO_COMPARE } from '../shared/compare';
import type { CompareRun } from '../shared/compare';
import { Vault } from '../core/vault';
import type { VaultCaller, VaultTool } from '../core/vaultBridge';
import { SecretGate, VaultBroker } from './secrets';
import { DRAFT_MASK, maskSecrets, scanSecrets } from '../shared/secretScan';

import type { ScanOptions } from '../shared/secretScan';
import { NAME_RE } from '../shared/secretScan';
import type { SecretDecision, SecretsView, VaultAsk } from '../shared/vault';
import { NO_SECRETS } from '../shared/vault';
import type { DiffSide } from './changeTracker';
import { Safety } from '../core/safety';
import { GuardKeeper } from './guardKeeper';
import { GUARD_DEFAULT } from '../shared/guard';
import type { AgentInfo, ApprovalMode, Attachment, AuthMethod, AuthStatus, ChatMessage, EngineEvent, EngineId, ModelInfo, ModelRef, PromptInput, ProviderInfo, QuestionRequest, ScheduledMessage, SessionInfo, SlashCommand } from '../shared/types';

export interface PickItem<T> {
  label: string;
  description?: string;
  detail?: string;
  value: T;
}

/** UI and workspace services the controller needs. VS Code in production, fakes in tests. */
export interface ControllerHost {
  log: Logger;
  post(message: HostToWebview): void;
  /** Per-workspace persistence (active engine, session, model). */
  state: KeyValueStore;
  /** A folder for the extension's own files (the saved model lists). */
  storageDir: string | undefined;
  secrets: { get(key: string): Promise<string | undefined>; set(key: string, value: string): Promise<void>; delete(key: string): Promise<void> };
  config<T>(key: string, fallback: T): T;
  updateConfig(key: string, value: unknown): Promise<void>;
  workspaceTrusted(): boolean;
  cwd(): string | undefined;
  info(message: string): void;
  error(message: string): void;
  pick<T>(items: PickItem<T>[], options: { title: string; placeholder?: string }): Promise<T | undefined>;
  input(options: { title: string; prompt?: string; value?: string; password?: boolean; placeholder?: string }): Promise<string | undefined>;
  confirm(message: string, action: string): Promise<boolean>;
  /** Choose files; `filters` like `{ PDF: ['pdf'] }`, `many: false` for one. */
  pickFiles(options?: { title?: string; filters?: Record<string, string[]>; many?: boolean }): Promise<string[]>;
  findFiles(query: string, limit: number): Promise<{ path: string; relative: string }[]>;
  /** Open a file of a reply's link or a chip. `how`: where (default: the editor in front, as a preview tab). A `:line` or `#L12` after the path goes to that line. */
  openFile(file: string, how?: FileLinkMode): Promise<void>;
  /**
   * Open another project folder in this window. `then` is a session to open once the chat has
   * started there; the host keeps it until `takePendingSession` is called in that folder.
   */
  openFolder(directory: string, then?: { engine: EngineId; sessionId: string }): Promise<void>;
  /** The session `openFolder` asked for, if this folder was opened for one. Returned once. */
  takePendingSession(): { engine: EngineId; sessionId: string } | undefined;
  openExternal(url: string): Promise<void>;
  copy(text: string): Promise<void>;
  /** What the clipboard holds now (to clear a copied secret only if it is still there). */
  readClipboard(): Promise<string>;
  /** Storage shared by every window (saved secrets' names and sites); the workspace's `state` when absent. */
  globalState?: KeyValueStore;
  insertIntoEditor(text: string): Promise<void>;
  saveText(defaultName: string, content: string): Promise<void>;
  /** Show a text in a new, unsaved editor tab. */
  openText(content: string): Promise<void>;
  /** Open the Settings editor filtered by `query`; `workspace`: on the Workspace tab, to set it for this workspace only. */
  openSettings(query: string, scope?: 'workspace'): Promise<void>;
  /** A setting of VS Code or another extension (`git.addAICoAuthor`), read only. */
  editorSetting(key: string): unknown;
  /** Where an `opencodeHub.*` setting's value comes from: this workspace (or folder) or the user's settings. */
  settingScope(key: string): 'workspace' | 'global';
  runInTerminal(name: string, command: string): void;
  /** The shell VS Code's terminal uses by default, for `!` commands; undefined for the platform's own. */
  shellPath(): string | undefined;
  /** Show (or with undefined, hide) the status bar item that says the computer is kept awake. */
  awakeStatus(text: string | undefined, tooltip?: string): void;
  /** Which system's tool keeps the computer awake; undefined where none can (the tests). Defaults to this machine's. */
  awakePlatform?(): AwakePlatform | undefined;
  focusView(): Promise<void>;
  /** Dock the chat in the left side bar, the right (secondary) side bar, or open it as an editor tab. */
  moveView(to: 'left' | 'right' | 'editor'): Promise<void>;
  /** Versions and platform, for `/doctor` and the diagnostics a feedback report can include. */
  environment(): EnvironmentInfo;
  /** The editor's file, or its selected lines when there is a selection, as an attachment. */
  activeFileAttachment(): Attachment | undefined;
  /** `owner/repo` on GitHub where feedback is filed, from the extension's package.json. */
  repository(): string | undefined;
  /** Whether the chat can be seen (side bar or editor tab) and the VS Code window has the focus. */
  presence(): { visible: boolean; focused: boolean };
  /**
   * Sessions that need the user: the badges, the editor tab's title and the status bar follow them.
   * `waiting`: sessions whose turn is open only for background work. They are never counted or
   * told; the editor tab's title says "· waiting" while nothing needs the user.
   */
  showAttention(items: AttentionItem[], waiting: AttentionItem[]): void;
  /** Tell the user outside the chat: a VS Code notification, or a desktop one while VS Code is in the background. */
  alert(alert: AttentionAlert): void;
  /** Review changes: open two sides as a diff editor (the left one read-only). */
  openDiff(left: DiffSide, right: DiffSide, title: string): Promise<void>;
  /** Remove a file the agent created, to the system's bin where there is one. */
  deleteFile(absolute: string): Promise<void>;
  /** The status bar item and the diff editor's Keep / Undo buttons while a review is open; undefined ends it. */
  reviewStatus(text: string | undefined): void;
  /** The last command of the active terminal with its output (VS Code's shell integration), or why there is none. */
  terminalOutput(): { run?: TerminalRun; problem?: string };
  /** What is selected in the active terminal, or why there is nothing. */
  terminalSelection(): Promise<{ text?: string; terminal?: string; problem?: string }>;
  /** VS Code's GitHub sign-in, as a token; `create` lets VS Code ask the user to sign in. Undefined when there is none. */
  githubToken(create: boolean): Promise<string | undefined>;
  /** Open a folder (a worktree) in a new VS Code window. */
  openWindow(directory: string): Promise<void>;
  /** Several diffs in one editor (VS Code's multi-file diff), each left side read-only. */
  openChanges(title: string, files: { left: DiffSide; right: DiffSide; label: string }[]): Promise<void>;
  /** Open, or update when it is open, the editor tab that shows a comparison side by side. */
  showCompare(run: CompareRun, reveal: boolean): void;
  /** An explicit git and gh for the tests (`null`: act as if gh is not installed). */
  gitPaths?(): { git?: string; gh?: string | null };
  /** Open (or bring forward) the editor tab that shows the open session's plan ("plan.md · <session>"). */
  openPlan(title: string): Promise<void>;
  /** What the paused debugger shows (stack, variables, exception, source), or why there is nothing to read. */
  debugSnapshot(): Promise<{ snapshot?: DebugSnapshot; problem?: string }>;
  /** A budget warning while the chat is out of sight: a VS Code notification with "Open usage". */
  budgetAlert(text: string): void;
  /** The clean environment, protected files and the command guard, shared with the engines (`src/core/safety.ts`). */
  safety?: Safety;
  /** The OpenHub Voice add-on, through its commands (see `src/ui/dictation.ts`). */
  voice: VoiceBridge;
  /** The machine agent setup installs on (home, archive download, file manager); absent where it cannot run (see `src/ui/agentSetup.ts`). */
  agentSystem?: AgentSystem;
}

/** Where the scheduled messages of a workspace are kept (VS Code's own storage, on this machine). */
const SCHEDULE_KEY = 'sendLater';
/** Engines for which "Stop and send" goes ahead without asking (the user ticked "Don't ask again"). */
const STEER_NO_ASK_KEY = 'steer.stopWithoutAsking';
/** Unsent drafts of the message box, by `engine:session`, so a reload or restart does not lose them. */
const DRAFTS_KEY = 'drafts';
const MAX_DRAFTS = 30;
const MAX_DRAFT_CHARS = 20_000;
interface Draft {
  text: string;
  at: number;
  /** A secret was taken out when it was kept. */
  masked?: boolean;
}
/** Ids of the user's messages that were steering messages, per conversation, so the label stays. */
const STEERED_KEY = 'steer.steered';
/** How many steering messages are remembered per conversation. */
const STEERED_KEEP = 100;
const MAX_SCHEDULED = 50;
const MAX_SCHEDULED_INLINE = 1024 * 1024;

const MAX_BOOKMARKS = 200;
const MAX_BOOKMARKED_SESSIONS = 300;
const EMPTY_CAPS = { agents: false, fork: false, forkAt: false, rewind: false, checkpointed: false, share: false, undo: false, compact: false, images: false, mcpToggle: false, permissions: false, providerAuth: false, remoteSessions: false, steer: false };

/**
 * Glue between engines, the usage ledger and the chat view. Owns the view state, reduces
 * engine events into it and executes everything the webview or a VS Code command asks for.
 */
export class ChatController {
  private state: ViewState;
  private subscriptions: Disposable[] = [];
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private nonce = 0;
  private activation = 0;
  private webviewReady = false;
  /** The user pressed stop during the running turn. */
  private stopRequested = false;
  /** Engine whose sign-in was started in a terminal and is being waited for. */
  private signInPending: EngineId | undefined;
  /** The browser sign-in of an opencode provider that is being waited for. */
  private providerSignIn: { engine: Engine; provider: string; attempt: string; abort: AbortController } | undefined;
  private signInTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last pre-filled issue link, so it can be opened where another GitHub account is signed in. */
  private lastFeedbackUrl: string | undefined;
  /** Who each account engine was signed in as when last checked, to notice a change. */
  private authIdentities = new Map<EngineId, string>();
  private lastAuthCheck = 0;
  /** How long after a sign-in the models are listed a second time (the tests shorten it). */
  relistAgainMs = 20_000;
  /** How long an engine's model list may go unchecked before the chat coming into view, or a finished reply, asks again. */
  catalogMaxAgeMs = 10 * 60_000;
  /** Opening the model picker asks again, at most this often. */
  modelCheckIntervalMs = 15_000;
  private lastModelCheck = Date.now();
  /** Engine whose providers `state.providers` holds, to tell a new connection from an engine switch. */
  private catalogEngine: EngineId | undefined;
  /** The last model list of each engine, shown at once while the fresh one is fetched. */
  private readonly catalog: CatalogCache;
  /** How often the model list has been asked for again since it last failed to arrive, or came back empty. */
  private catalogRetries = { failed: 0, empty: 0 };
  /** Scales the waits between those tries (the tests shorten them). */
  catalogRetryScale = 1;
  /** Renderer the webview's companion is using, once it has mounted. */
  avatarRenderer: 'webgl' | '2d' | undefined;
  /** Which sessions need the user, of every engine (see `src/shared/attention.ts`). */
  readonly attention = new AttentionTracker();
  private pendingAlerts: AttentionSignal[] = [];
  /** How long a finished session must be on screen to count as seen (the tests shorten it). */
  seenAfterMs = 1500;
  /** Notifications that come this close together are told as one (the tests shorten it). */
  alertGroupMs = 1200;
  /** Names a new session once, after a reply (see `SessionNamer`; the tests shorten its waits). */
  readonly namer: SessionNamer;
  /** "Suggested next" after a turn (see `nextTask.ts`; the tests shorten its waits). */
  readonly nextTasks: NextTasks;
  /** The + menu's terminal, GitHub and PDF items (see `moreContext.ts`). */
  readonly moreContext: MoreContext;
  /** Monthly spend and budget, debugger and test context, goal mode (see `workflow.ts`). */
  readonly workflow: Workflow;
  /** Dictation through the OpenHub Voice add-on (see `dictation.ts`). */
  readonly dictation: Dictation;
  /** No AI co-author on commits and pull requests (see `src/ui/gitAttribution.ts`). */
  readonly git: GitAttribution;
  /** Optional agent setup: skills and MCP servers from the pinned catalog (see `agentSetup.ts`). */
  readonly agentSetup: AgentSetup;
  /** Star, hold, done, "asked you a question" and turns a reload cut off (see `sessionMarks.ts`). */
  readonly marks: SessionMarks;
  /** Saved secrets: names and sites in the global state, values in Secret Storage (see `src/core/vault.ts`). */
  readonly vault: Vault;
  /** The check every model-bound text goes through (see `src/ui/secrets.ts`). */
  readonly gate: SecretGate;
  /** Runs agents' `openhub_request` calls (see `src/ui/secrets.ts`). */
  readonly vaultBroker: VaultBroker;
  private readonly engines: Map<EngineId, Engine>;
  /** Approval cards of saved-secret requests that wait for the user. */
  private vaultWaits = new Map<string, { ask: VaultAsk; before?: string; body?: string; done: (a: 'once' | 'deny') => void }>();
  /** Secrets saved with "This session" from a message whose session did not exist yet. */
  private pendingBind: string[] = [];

  constructor(rawEngines: Map<EngineId, Engine>, private readonly ledger: UsageLedger, private readonly host: ControllerHost) {
    this.vault = new Vault(host.secrets, host.globalState ?? host.state, newId('win'));
    this.gate = new SecretGate({ log: host.log, secrets: host.secrets, vault: this.vault, options: () => this.secretOptions(), isLocal: (e, m) => this.isLocalModel(e, m) });
    // Every engine is used through the gate: no text reaches a model without the last check.
    this.engines = new Map([...rawEngines].map(([id, e]) => [id, this.gate.guard(e)]));
    const engines = this.engines;
    this.vaultBroker = new VaultBroker({
      log: host.log,
      vault: this.vault,
      sessionOf: (caller) => (caller.sessionId ? `${caller.engine}:${caller.sessionId}` : caller.engine === this.state.engine && this.state.sessionId ? `${this.state.engine}:${this.state.sessionId}` : undefined),
      ask: (ask, detail, signal) => this.askVault(ask, detail, signal),
      used: (name) => void this.vault.touch(name).catch(() => undefined),
    });
    this.awake = new KeepAwake(host.log, host.awakePlatform ? host.awakePlatform() : awakePlatform());
    this.catalog = new CatalogCache(host.storageDir ? path.join(host.storageDir, 'catalog') : undefined, host.log);
    this.nextTasks = new NextTasks({
      log: host.log,
      enabled: () => host.config<boolean>('suggestNext', true) !== false,
      engine: (id) => engines.get(id),
      view: () => ({ engine: this.state.engine, sessionId: this.state.sessionId, activity: this.state.activity, messages: this.state.messages, model: this.state.model }),
      show: (suggestion) => this.set({ suggestion }),
      recordUsage: (id, sessionId, model, usage) => this.ledger.record({ engine: id, sessionId, messageId: `next_${newId('n')}`, model, usage, sessionTitle: id === this.state.engine ? this.state.sessions.find((s) => s.id === sessionId)?.title : undefined }),
    });
    this.moreContext = new MoreContext({
      host,
      attachments: () => this.state.attachments,
      add: (a) => this.addAttachment(a),
      notify: (level, text) => this.notify(level, text),
      insertText: (text) => this.host.post({ type: 'insertText', text }),
    });
    this.namer = new SessionNamer({
      log: host.log,
      enabled: () => host.config<boolean>('sessions.autoName', true) !== false,
      store: host.state,
      engine: (id) => engines.get(id),
      messages: async (id, sessionId) => (id === this.state.engine && sessionId === this.state.sessionId ? this.state.messages.filter((m) => !m.id.startsWith('local_')) : ((await engines.get(id)?.getMessages(sessionId)) ?? [])),
      title: (id, sessionId) => (id === this.state.engine ? this.state.sessions.find((s) => s.id === sessionId)?.title : undefined),
      // One entry per session in the ledger, whatever the request used: it is asked for once.
      recordUsage: (id, sessionId, model, usage) => this.ledger.record({ engine: id, sessionId, messageId: `title_${sessionId}`, model, usage, sessionTitle: id === this.state.engine ? this.state.sessions.find((s) => s.id === sessionId)?.title : undefined }),
    });
    this.workflow = new Workflow({
      host,
      ledger,
      state: () => this.state,
      set: (patch) => this.set({ workflow: { ...this.state.workflow, ...patch } }),
      addAttachment: (a) => this.addAttachment(a),
      notify: (level, text) => this.notify(level, text),
      insertText: (text) => this.host.post({ type: 'insertText', text }),
      focusInput: () => this.host.post({ type: 'focusInput' }),
      send: (text) => this.trySend(text),
      abort: () => this.abort(),
      openUsage: () => this.showPanel('usage'),
      folderOf: (engine, sessionId) => (sessionId ? this.worktrees.dirOf(engine, sessionId) : undefined) ?? host.cwd(),
    });
    this.dictation = new Dictation({
      host,
      state: () => this.state,
      set: (dictation) => this.set({ dictation: { ...this.state.dictation, ...dictation } }),
      notify: (level, text) => this.notify(level, text),
      openSheet: () => this.openPanel('dictation'),
    });
    this.git = new GitAttribution({
      host,
      view: () => this.state.git,
      set: (git) => this.set({ git: { ...this.state.git, ...git } }),
      notify: (level, text) => this.notify(level, text),
    });
    this.agentSetup = new AgentSetup({
      host,
      state: () => this.state,
      set: (agentSetup) => this.set({ agentSetup: { ...this.state.agentSetup, ...agentSetup } }),
      openSheet: () => this.openPanel('agentSetup'),
      notify: (level, text) => this.notify(level, text),
    });
    this.marks = new SessionMarks({
      log: host.log,
      state: host.state,
      changed: (sessionMarks) => {
        this.set({ sessionMarks });
        this.attentionChanged();
      },
    });
    const configured = host.config<EngineId>('defaultEngine', 'opencode');
    const saved = host.state.get<EngineId>('engine');
    const engine = saved && engines.has(saved) ? saved : engines.has(configured) ? configured : 'opencode';
    this.state = {
      engine,
      engines: [...engines.values()].map((e) => e.status()),
      capabilities: engines.get(engine)?.capabilities ?? EMPTY_CAPS,
      sessions: [],
      folder: host.cwd(),
      otherSessions: [],
      allSessions: undefined,
      peek: undefined,
      suggestion: undefined,
      sessionId: undefined,
      bookmarks: [],
      messages: [],
      activity: 'idle',
      activityDetail: undefined,
      background: NO_BACKGROUND,
      agentsWaitingSince: undefined,
      providers: [],
      model: undefined,
      effort: undefined,
      agents: [],
      agent: undefined,
      commands: BUILTIN_COMMANDS,
      mcp: [],
      attachments: [],
      permissions: [],
      questions: [],
      scheduled: [],
      sessionUsage: undefined,
      usage: undefined,
      avatar: this.avatarSetting(),
      companionCue: undefined,
      zoom: clampZoom(host.config<number>('chat.zoom', 1)),
      htmlPreview: host.config<boolean>('chat.htmlPreview', true) !== false,
      providerColors: host.config<boolean>('chat.providerColors', true) !== false,
      activeFile: undefined,
      trusted: host.workspaceTrusted(),
      canRetry: false,
      recentModels: [],
      auth: undefined,
      approvals: approvalMode(host.config<string>('approvals', 'ask')),
      panel: { name: 'none', nonce: 0 },
      diagnostics: '',
      feedbackDraft: undefined,
      notice: undefined,
      loading: true,
      modelList: { state: 'loading' },
      attention: [],
      notify: readNotify(host),
      keepAwake: this.awakeSetting(),
      steering: [],
      steered: [],
      steerNoAsk: (host.state.get<EngineId[]>(STEER_NO_ASK_KEY) ?? []).filter((e) => engines.has(e)),
      changes: NO_CHANGES,
      worktrees: NO_WORKTREES,
      compare: NO_COMPARE,
      plan: undefined,
      workflow: this.workflow.initial(),
      sessionMarks: this.marks.marks,
      fileLinks: fileLinkMode(host.config<string>('fileLinks.open', 'side')),
      changesCardOpen: host.config<boolean>('changes.cardStartsOpen', false) === true,
      secrets: NO_SECRETS,
      guard: GUARD_DEFAULT,
      dictation: this.dictation.initial(),
      agentSetup: this.agentSetup.initial(),
      newFeatures: unseenFeatures((host.globalState ?? host.state).get<string[]>(SEEN_FEATURES_KEY)),
      git: this.git.initial(),
    };
    this.state.secrets = this.secretsView();
    this.gitModeStarted = this.state.git.mode;
    let had = this.vault.size > 0;
    this.subscriptions.push(
      this.vault.onDidChange(() => {
        this.set({ secrets: this.secretsView() });
        // The first secret saved, or the last removed: engines that start their tools once start again.
        const has = this.vault.size > 0;
        if (has !== had) for (const e of this.engines.values()) void e.vaultChanged?.().catch((err) => host.log.warn(`Saved secrets: ${errorMessage(err)}`));
        had = has;
      }),
    );
    // "This session" secrets of an earlier window go now.
    void this.vault.sweep().then((gone) => gone.length && host.log.info(`Saved secrets: removed ${gone.length} kept for an earlier window's session.`), () => undefined);
    this.makeWorktreesAndCompare(host);
    this.makeGuard(host);
    for (const [id, e] of engines) this.subscriptions.push(e.onEvent((ev) => this.onEngineEvent(id, ev)));
    this.subscriptions.push(this.ledger.onDidChange(() => this.debounce('usage', 250, () => this.pushUsage())));
    this.subscriptions.push(this.ledger.onDidChange(() => this.workflow.usageChanged()));
    this.state.scheduled = this.loadScheduled();
    this.armScheduler();
    this.changeTracker = new ChangeTracker({
      log: host.log,
      storageDir: host.storageDir,
      cwd: () => host.cwd(),
      cwdFor: (engine, sessionId) => this.worktrees.dirOf(engine, sessionId),
      openDiff: (l, r, t) => host.openDiff(l, r, t),
      deleteFile: (f) => host.deleteFile(f),
      reviewStatus: (t) => host.reviewStatus(t),
      notify: (level, text) => this.notify(level, text),
      changed: (engine, sessionId, changes) => {
        if (engine === this.state.engine && sessionId === this.state.sessionId) this.set({ changes });
      },
      turnNumber: (turnId) => {
        const users = this.state.messages.filter((m) => m.role === 'user' && !m.id.startsWith('local_'));
        const i = users.findIndex((m) => m.id === turnId);
        return i >= 0 ? i + 1 : undefined;
      },
    });
  }

  /* ------------------------------------------------------------ the guard */

  /** The clean environment, protected files and the command guard (see `guardKeeper.ts`). */
  readonly guardKeeper!: GuardKeeper;

  private makeGuard(host: ControllerHost): void {
    const safety = host.safety ?? new Safety({ log: host.log, config: (k, f) => host.config(k, f), state: host.state, cwd: () => host.cwd() });
    (this as { guardKeeper: GuardKeeper }).guardKeeper = new GuardKeeper({
      log: host.log,
      safety,
      engines: this.engines,
      config: (k, f) => host.config(k, f),
      updateConfig: (k, v) => host.updateConfig(k, v),
      input: (o) => host.input(o),
      openSettings: (q) => host.openSettings(q),
      current: () => ({ engine: this.state.engine, sessionId: this.state.sessionId, busy: this.state.activity !== 'idle' }),
      send: (text) => this.send(text),
      restart: async (engine) => (engine === this.state.engine ? this.restartEngine() : void (await this.engines.get(engine)?.restart())),
      notify: (level, text) => this.notify(level, text),
      publish: (guard) => this.set({ guard }),
    });
    this.state.guard = this.guardKeeper.view;
  }

  /** Settings of the guard changed (environment, protected files, command guard, Codex's sandbox). */
  onGuardConfigChanged(): void {
    this.guardKeeper.refresh();
  }

  /**
   * `opencodeHub.git.*` or VS Code's `git.addAICoAuthor` changed. The opencode server read the AI
   * co-author setting when it started (its environment and config), so a change of it restarts
   * the server when it is the engine in use and no reply is running; the other engines read it
   * with every message.
   */
  /** The AI co-author setting the running engines were started with. */
  private gitModeStarted: string | undefined;
  onGitConfigChanged(): void {
    const before = this.gitModeStarted;
    this.git.refresh();
    this.gitModeStarted = this.git.mode();
    if (this.gitModeStarted !== before && this.engine.id === 'opencode' && this.engine.status().state === 'ready' && this.state.activity === 'idle') void this.restartEngine();
  }

  /* ---------------------------------------------- worktrees and comparisons */

  /** Sessions in git worktrees of their own (see `worktreeSessions.ts`). */
  readonly worktrees!: WorktreeSessions;
  /** "Compare with…" (see `compareRunner.ts`). */
  readonly comparer!: CompareRunner;

  private makeWorktreesAndCompare(host: ControllerHost): void {
    const paths = host.gitPaths?.() ?? {};
    (this as { worktrees: WorktreeSessions }).worktrees = new WorktreeSessions({
      log: host.log,
      state: host.state,
      cwd: () => host.cwd(),
      config: (k, f) => host.config(k, f),
      engines: this.engines,
      notify: (level, text) => this.notify(level, text),
      confirm: (m, a) => host.confirm(m, a),
      openWindow: (d) => host.openWindow(d),
      openExternal: (u) => host.openExternal(u),
      openChanges: (t, f) => host.openChanges(t, f),
      changed: (worktrees) => this.set({ worktrees }),
      title: (engine, sessionId) => [...this.state.sessions, ...this.state.otherSessions].find((s) => s.engine === engine && s.id === sessionId)?.title,
      git: paths.git,
      gh: paths.gh,
    });
    (this as { comparer: CompareRunner }).comparer = new CompareRunner({
      log: host.log,
      state: host.state,
      engines: this.engines,
      view: () => this.state,
      changed: (compare) => this.set({ compare }),
      notify: (level, text) => this.notify(level, text),
      confirm: (m, a) => host.confirm(m, a),
      pick: (items, options) => host.pick(items, options),
      copy: (t) => host.copy(t),
      showCompare: (run, reveal) => host.showCompare(run, reveal),
      recordUsage: (engine, sessionId, messageId, model, usage) => this.ledger.record({ engine, sessionId, messageId, model, usage, sessionTitle: this.state.sessions.find((x) => x.id === sessionId)?.title }),
      worktrees: this.worktrees,
      startEngine: async (id) => {
        const e = this.engines.get(id);
        return !!e && (await e.start()).state === 'ready';
      },
      send: (text) => this.send(text),
      setModel: (model) => this.setModel(model),
      continueElsewhere: async (engine, model, from) => {
        await this.setEngine(engine);
        await this.newSession();
        await this.setModel(model);
        await this.attachSession(from.sessionId, from.engine);
      },
    });
  }

  /** Whether the engine is set to change nothing (Claude Code plan mode, Codex read-only): compare then asks for answers. */
  private readOnlyMode(engine: EngineId): boolean {
    if (engine === 'claude-code') return this.host.config<string>('claudeCode.permissionMode', 'acceptEdits') === 'plan';
    if (engine === 'codex') return this.host.config<string>('codex.sandbox', 'workspace-write') === 'read-only';
    return false;
  }

  /* ------------------------------------------------- what the agent changed */

  /** Workspace snapshots per turn and the review of what changed (see `changeTracker.ts`). */
  private changeTracker!: ChangeTracker;

  /** Show the changes of the session that is open now. */
  private refreshChanges(): void {
    const engine = this.state.engine;
    const sessionId = this.state.sessionId;
    void this.changeTracker
      .show(engine, sessionId)
      .then((changes) => {
        if (engine === this.state.engine && sessionId === this.state.sessionId) this.set({ changes });
      })
      .catch((err) => this.host.log.warn(`Could not read the changes of the session: ${errorMessage(err)}`));
  }

  /** The editor's title bar buttons and the status bar item of a review. */
  async reviewAction(action: 'keep' | 'undo' | 'next' | 'previous' | 'open'): Promise<void> {
    if (action === 'keep' || action === 'undo') return this.changeTracker.decideCurrent(action === 'keep' ? 'kept' : 'undone');
    if (action === 'next' || action === 'previous') return this.changeTracker.step(action === 'next' ? 1 : -1);
    const r = this.state.changes.reviewing;
    if (r) return this.changeTracker.review(r.turnId, r.path);
    this.openPanel('changes');
  }

  /* ------------------------------------------------------------- lifecycle */

  get viewState(): Readonly<ViewState> {
    return this.state;
  }

  /**
   * A sub-agent's own session for the transcript view. It is read and sent as it is: nothing
   * in the view state changes, and a failure is the view's to show, not a notice in the chat.
   */
  private async sendAgentTranscript(requestId: number, childSessionId: string): Promise<void> {
    const engine = this.engine;
    if (!engine.agentTranscript || typeof childSessionId !== 'string' || !childSessionId) return this.host.post({ type: 'agentTranscript', requestId });
    try {
      const messages = await engine.agentTranscript(childSessionId);
      this.host.post({ type: 'agentTranscript', requestId, messages: clipTranscript(messages) });
    } catch (e) {
      this.host.post({ type: 'agentTranscript', requestId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  private get engine(): Engine {
    return this.engines.get(this.state.engine)!;
  }

  /** Start the active engine and load its catalog and sessions. Safe to call repeatedly. */
  async activate(): Promise<void> {
    const run = ++this.activation;
    if (run === 1) this.attention.restore(this.host.state.get<UnseenRecord[]>(UNSEEN_KEY) ?? []);
    // Is the OpenHub Voice add-on there? Asks VS Code only; nothing is installed.
    if (run === 1) void this.dictation.check().then(() => this.dictation.configChanged());
    // Whether the welcome screen offers agent setup: reads OpenHub's own manifest, installs nothing.
    if (run === 1) void this.agentSetup.check().catch(() => undefined);
    // Turns a reload cut off and replies that asked something need the user from the start.
    if (run === 1 && Object.keys(this.marks.marks).length) this.attentionChanged();
    const engine = this.engine;
    if (!this.host.workspaceTrusted()) {
      // Starting an engine runs executables and loads project configuration (MCP servers,
      // plugins), so nothing is started until the user trusts the workspace.
      this.set({ loading: false, trusted: false, capabilities: engine.capabilities, sessions: [], sessionId: undefined, messages: [], providers: [], agents: [], mcp: [], commands: mergeCommands([]), modelList: { state: 'ready' } });
      return;
    }
    this.resetCatalogRetries();
    if (run === 1) void this.worktrees.refresh();
    this.set({ loading: true, trusted: true, capabilities: engine.capabilities, modelList: this.hasModels() ? { state: 'ready' } : { state: 'loading' } });
    // Show what this engine listed last time straight away, so the model can be picked while the
    // engine starts and its account is asked; the fresh list replaces it below.
    if (this.state.providers.length === 0) {
      const cached = await this.catalog.get(engine.id, this.host.cwd());
      if (run !== this.activation) return;
      if (cached && this.state.providers.length === 0) {
        this.applyCatalog(engine.id, cached.providers, cached.agents, cached.commands, cached.model);
        if (this.hasModels()) this.set({ modelList: { state: 'ready' } });
      }
    }
    const status = await engine.start();
    if (run !== this.activation) return;
    // What an engine can do may depend on the version that turned out to be installed.
    if (this.state.capabilities !== engine.capabilities) this.set({ capabilities: engine.capabilities });
    if (status.state !== 'ready') {
      this.set({ loading: false, sessions: [], sessionId: undefined, messages: [], providers: [], agents: [], mcp: [], commands: mergeCommands([]), model: undefined, agent: undefined, auth: undefined, modelList: { state: 'failed', detail: status.detail ?? `${ENGINE_LABELS[engine.id]} is not available.` } });
      return;
    }
    this.lastModelCheck = Date.now();
    await Promise.all([this.refreshCatalog(), this.refreshMcp(), this.refreshSessions(), this.refreshAuth(), this.refreshOtherSessions()]);
    if (run !== this.activation) return;
    const last = this.host.state.get<string>(`session.${engine.id}`);
    if (last && this.state.sessions.some((s) => s.id === last)) await this.openSession(last);
    else this.set({ sessionId: undefined, messages: [], permissions: [], questions: [], activity: 'idle' });
    this.set({ loading: false });
    if (run === 1) void this.recoverCutTurns();
    this.pushUsage();
    // This folder may have been opened from another project's history, for one of its sessions.
    await this.openPendingSession();
    // Messages whose time came while the chat was not running.
    this.debounce('sendLater', 800, () => void this.deliverDue());
  }

  /** Resolves once what the controller saves in the background (the model lists) is on disk. */
  async flush(): Promise<void> {
    await this.catalog.flush();
  }

  dispose(): void {
    for (const s of this.subscriptions) s.dispose();
    for (const t of this.timers.values()) clearTimeout(t);
    if (this.eventTimer) clearTimeout(this.eventTimer);
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = undefined;
    this.disposed = true;
    this.marks.dispose();
    this.namer.dispose();
    this.nextTasks.dispose();
    this.changeTracker.endReview();
    for (const run of this.shells.values()) run.handle.stop();
    for (const a of this.asides.values()) a.abort();
    this.comparer.dispose();
    this.workflow.dispose();
    this.dictation.dispose();
    this.agentSetup.dispose();
    this.awake.release();
    if (this.awakeTimer) clearTimeout(this.awakeTimer);
    this.host.awakeStatus(undefined);
    this.stopSignInWait();
    this.cancelProviderSignIn();
  }

  /** Keeps (or, with empty text, forgets) a draft; the newest 30 are kept, each up to 20,000 characters. */
  private saveDraft(key: string, text: string): void {
    const kept = { ...(this.host.state.get<Record<string, Draft>>(DRAFTS_KEY) ?? {}) };
    // A secret in an unsent draft is never written to disk: it is kept as [SECRET].
    const o = this.secretOptions();
    const clean = o.check ? maskSecrets(text, o, () => DRAFT_MASK) : { text, matches: [] };
    if (text.trim()) kept[key] = { text: clean.text.slice(0, MAX_DRAFT_CHARS), at: Date.now(), ...(clean.matches.length || (kept[key]?.masked && clean.text.includes(DRAFT_MASK)) ? { masked: true } : {}) };
    else if (kept[key]) delete kept[key];
    else return;
    const newest = Object.entries(kept)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_DRAFTS);
    void Promise.resolve(this.host.state.update(DRAFTS_KEY, Object.fromEntries(newest))).catch(() => undefined);
  }

  private debounce(key: string, ms: number, fn: () => void): void {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        fn();
      }, ms),
    );
  }

  private cancel(key: string): void {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    this.timers.delete(key);
  }

  private set(patch: Partial<ViewState>): void {
    // The retry offer belongs to one conversation; it does not follow you to another.
    if ('sessionId' in patch && patch.sessionId !== this.state.sessionId && this.state.sessionId !== undefined && this.state.canRetry && patch.canRetry === undefined) patch = { ...patch, canRetry: false };
    // Bookmarks belong to a session: another session shows its own.
    if ('sessionId' in patch && patch.sessionId !== this.state.sessionId && patch.bookmarks === undefined) patch = { ...patch, bookmarks: this.savedBookmarks(patch.sessionId) };
    // So do the labels on its steering messages.
    if ('sessionId' in patch && patch.sessionId !== this.state.sessionId && patch.steered === undefined) patch = { ...patch, steered: this.steeredOf(patch.sessionId) };
    const wasIdle = this.state.activity === 'idle';
    const otherSession = ('sessionId' in patch && patch.sessionId !== this.state.sessionId) || ('engine' in patch && patch.engine !== this.state.engine);
    if (otherSession && !('changes' in patch)) patch = { ...patch, changes: NO_CHANGES };
    // What runs in the background belongs to one session's open turn: another session shows its own, and a turn that is over has none.
    if (otherSession && !('background' in patch)) patch = { ...patch, background: this.backgroundOf(patch.engine ?? this.state.engine, 'sessionId' in patch ? patch.sessionId : this.state.sessionId) };
    if ('activity' in patch && patch.activity === 'idle' && !('background' in patch) && this.state.background.tasks.length) patch = { ...patch, background: NO_BACKGROUND };
    if ((otherSession || ('activity' in patch && patch.activity === 'idle')) && !('agentsWaitingSince' in patch) && this.state.agentsWaitingSince !== undefined) patch = { ...patch, agentsWaitingSince: undefined };
    // "Suggested next" belongs under the turn it came from; a turn that starts drops it too.
    if ((otherSession || ('activity' in patch && patch.activity !== 'idle')) && this.state.suggestion && !('suggestion' in patch)) patch = { ...patch, suggestion: undefined };
    if (otherSession || ('activity' in patch && patch.activity !== 'idle')) this.nextTasks?.cancel();
    if (otherSession && !('plan' in patch)) patch = { ...patch, plan: this.planOf(patch.engine ?? this.state.engine, 'sessionId' in patch ? patch.sessionId : this.state.sessionId) };
    if (('engine' in patch || 'model' in patch || 'providers' in patch) && !('secrets' in patch) && this.gate) patch = { ...patch, secrets: this.secretsView({ ...this.state, ...patch }) };
    this.state = { ...this.state, ...patch };
    // Comparisons belong to a conversation too.
    if (otherSession && this.comparer && !('compare' in patch)) {
      const compare = this.comparer.current();
      this.state = { ...this.state, compare };
      patch = { ...patch, compare };
    }
    if (otherSession && this.changeTracker) this.refreshChanges();
    if (otherSession && this.workflow) this.workflow.viewChanged();
    if ('activity' in patch && (patch.activity === 'idle') !== wasIdle) {
      this.busySince = patch.activity === 'idle' ? undefined : Date.now();
      this.debounce('awake', 50, () => void this.awakeTick());
    }
    if (!this.webviewReady) return;
    this.flushEvents(); // keep ordering: streamed events first, then the patch that follows them
    this.host.post({ type: 'patch', patch });
  }

  private pendingEvents: EngineEvent[] = [];
  private eventTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Streaming events are sent to the webview in small batches (about one per frame). A fast
   * model emits far more tokens per second than the screen can show, and one postMessage
   * per token keeps both sides busy for nothing.
   */
  private queueEvent(event: EngineEvent): void {
    this.pendingEvents.push(event);
    this.eventTimer ??= setTimeout(() => this.flushEvents(), 16);
  }

  private flushEvents(): void {
    if (this.eventTimer) {
      clearTimeout(this.eventTimer);
      this.eventTimer = undefined;
    }
    if (this.pendingEvents.length === 0) return;
    const events = this.pendingEvents;
    this.pendingEvents = [];
    if (this.webviewReady) this.host.post(events.length === 1 ? { type: 'event', event: events[0] } : { type: 'events', events });
  }

  private notify(level: 'info' | 'warn' | 'error', text: string): void {
    if (level === 'error') this.host.log.error(text);
    this.set({ notice: { level, text, nonce: ++this.nonce } });
  }

  private openPanel(name: ViewState['panel']['name']): void {
    this.set({ panel: { name, nonce: ++this.nonce } });
  }

  private async guard<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (err) {
      this.notify('error', `${what}: ${errorMessage(err)}`);
      return undefined;
    }
  }

  /* ------------------------------------------------------------- bookmarks */

  private bookmarkKey(sessionId: string): string {
    return `${this.state.engine}:${sessionId}`;
  }

  /** Bookmarks are kept with the extension's own state, on this machine, per session. */
  private savedBookmarks(sessionId: string | undefined): string[] {
    if (!sessionId) return [];
    const all = this.host.state.get<Record<string, string[]>>('bookmarks') ?? {};
    return all[this.bookmarkKey(sessionId)] ?? [];
  }

  private async setBookmark(messageId: string, on: boolean): Promise<void> {
    const id = this.state.sessionId;
    const message = this.state.messages.find((m) => m.id === messageId);
    if (!id || !message || message.role !== 'assistant' || messageId.startsWith('local_')) return;
    const present = new Set(this.state.messages.map((m) => m.id));
    // Replies that are no longer in the session (undone, compacted away) lose their bookmark here.
    const kept = this.state.bookmarks.filter((b) => b !== messageId && present.has(b));
    const bookmarks = on ? [...kept, messageId].slice(-MAX_BOOKMARKS) : kept;
    this.set({ bookmarks });
    const all = { ...(this.host.state.get<Record<string, string[]>>('bookmarks') ?? {}) };
    const key = this.bookmarkKey(id);
    if (bookmarks.length) {
      delete all[key];
      all[key] = bookmarks;
    } else delete all[key];
    // Sessions bookmarked longest ago go first when there are very many.
    for (const old of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - MAX_BOOKMARKED_SESSIONS))) delete all[old];
    await this.host.state.update('bookmarks', all);
  }

  /* ------------------------------------------------------- fork and rewind */

  /**
   * Put the files back to how they were before one of the user's messages. Asks first, naming
   * the files, because edits made by hand since then are lost with the agent's.
   */
  private async rewindCode(messageId: string, andFork = false): Promise<boolean> {
    const engine = this.engine;
    const id = this.state.sessionId;
    const message = this.state.messages.find((m) => m.id === messageId);
    if (!id || !message) return false;
    const can = messageActions(this.state.capabilities, message, this.state.activity !== 'idle');
    if (!can.rewind || !engine.rewindFiles) {
      this.notify('warn', can.why ?? `${ENGINE_LABELS[engine.id]} cannot rewind files.`);
      return false;
    }
    const files = filesChangedFrom(this.state.messages, messageId);
    const names = files.slice(0, 8).map((f) => f.split(/[\\/]/).pop()).join(', ');
    const which = files.length === 0 ? 'No file edits are recorded after this message, so there may be nothing to put back.' : `Files to put back (${files.length}): ${names}${files.length > 8 ? ', …' : ''}.`;
    const ok = await this.host.confirm(
      `Rewind code to before this message? ${which} Changes you made to those files by hand since then are lost too. Files changed only by shell commands are not restored.`,
      andFork ? 'Fork and Rewind' : 'Rewind Code',
    );
    if (!ok) return false;
    const done = await this.guard('Could not rewind the files', () => engine.rewindFiles!(id, messageId));
    if (!done) return false;
    if (engine.capabilities.remoteSessions) void this.refreshSessions();
    if (!andFork) this.cue('rewind');
    if (!andFork) this.notify('info', `Files are back to how they were before that message.${done.note ? ' ' + done.note : ''}`);
    return true;
  }

  /** A new session that ends just before one of the user's messages, with that message back in the prompt box. */
  private async forkFrom(messageId: string, rewind: boolean): Promise<void> {
    const engine = this.engine;
    const id = this.state.sessionId;
    const message = this.state.messages.find((m) => m.id === messageId);
    if (!id || !message) return;
    const can = messageActions(this.state.capabilities, message, this.state.activity !== 'idle');
    if (!can.fork || !engine.forkSession || (rewind && !can.rewind)) return this.notify('warn', can.why ?? `${ENGINE_LABELS[engine.id]} cannot fork from a message.`);
    if (rewind && !(await this.rewindCode(messageId, true))) return;
    const forked = await this.guard('Could not fork', () => engine.forkSession!(id, messageId));
    if (!forked || engine !== this.engine) return;
    await this.refreshSessions();
    await this.openSession(forked.id);
    const text = promptText(message);
    if (text) this.host.post({ type: 'insertText', text });
    this.cue('rewind');
    this.notify('info', rewind ? 'Forked: this is a new session from before that message, and the files are back to that point.' : 'Forked: this is a new session from before that message. Your files were not changed.');
  }

  /**
   * Take the session back to before one of the user's messages, with the files left alone.
   * Nothing is thrown away: the session carries on as a copy that ends before the message
   * (under the same title), and the full conversation stays in the history, marked as such.
   */
  private async rewindSession(messageId: string): Promise<void> {
    const engine = this.engine;
    const id = this.state.sessionId;
    const message = this.state.messages.find((m) => m.id === messageId);
    if (!id || !message) return;
    const can = messageActions(this.state.capabilities, message, this.state.activity !== 'idle');
    if (!can.fork || !engine.forkSession) return this.notify('warn', can.why ?? `${ENGINE_LABELS[engine.id]} cannot rewind a session to a message.`);
    const title = this.state.sessions.find((s) => s.id === id)?.title ?? 'Session';
    const copy = await this.guard('Could not rewind the session', () => engine.forkSession!(id, messageId));
    if (!copy || engine !== this.engine) return;
    const kept = `${title} (before rewind)`;
    // The original is now the kept copy of a rewind, with a name that says so: it is not named again.
    this.namer.userRenamed(engine.id, id);
    // The titles are a convenience: the rewind has happened even if a rename fails.
    await engine.renameSession(id, kept).catch((err) => this.host.log.warn(`Could not rename the original session: ${errorMessage(err)}`));
    await engine.renameSession(copy.id, title).catch((err) => this.host.log.warn(`Could not rename the rewound session: ${errorMessage(err)}`));
    await this.refreshSessions();
    await this.openSession(copy.id);
    const text = promptText(message);
    if (text) this.host.post({ type: 'insertText', text });
    this.cue('rewind');
    this.notify('info', `Session rewound to before that message. Your files were not changed. The full conversation is in the history as "${kept}".`);
  }

  /* ----------------------------------------------------------- refreshers */

  private hasModels(): boolean {
    return this.state.providers.some((p) => p.models.length > 0);
  }

  private resetCatalogRetries(): void {
    this.catalogRetries = { failed: 0, empty: 0 };
    this.cancel('catalog-retry');
  }

  /**
   * Ask the active engine for its models, agents and commands and put them on screen.
   *
   * A list that could not be fetched is not a list: what is on screen stays, nothing is saved,
   * and the engine is asked again after a growing wait (a server that has only just started can
   * be too busy to answer in time). The same goes, more briefly, for an engine that answers
   * with no models at all, because a server may answer before it has read its providers.
   */
  private async refreshCatalog(): Promise<void> {
    const engine = this.engine;
    if (engine.status().state !== 'ready') return;
    const saved = this.host.state.get<ModelRef>(`model.${engine.id}`);
    // Whether a list of this engine was already settled: only then is a provider that appears news.
    const settled = this.state.modelList.state === 'ready';
    let failure: string | undefined;
    const [providers, agents, commands, early] = await Promise.all([
      engine.listProviders().catch((e) => {
        failure = errorMessage(e);
        this.host.log.warn(`listProviders: ${failure}`);
        return [] as ProviderInfo[];
      }),
      engine.listAgents().catch(() => undefined),
      engine.listCommands().catch(() => undefined),
      // Without a saved choice the engine's default is needed anyway, so it is not asked for afterwards.
      saved ? undefined : engine.defaultModel().catch(() => undefined),
    ]);
    if (engine !== this.engine) return;
    if (failure !== undefined) {
      // Agents and commands that did arrive are shown; the models on screen (last time's, if any) stay.
      if (agents || commands) this.set({ ...(agents ? { agents, agent: this.state.agent && agents.some((a) => a.name === this.state.agent) ? this.state.agent : agents[0]?.name } : {}), ...(commands ? { commands: mergeCommands(commands) } : {}) });
      this.retryCatalog('failed', failure);
      return;
    }
    // A provider that became usable since the last listing (a sign-in in a terminal, a key): say so.
    // Not while the first list of this start is still being waited for: that is not news.
    if (this.catalogEngine === engine.id && settled) {
      const before = new Set(this.state.providers.filter((p) => p.models.length > 0).map((p) => p.id));
      const added = providers.filter((p) => p.models.length > 0 && !before.has(p.id));
      if (added.length) this.notify('info', `Connected: ${added.map((p) => `${p.name} (${p.models.length} model${p.models.length === 1 ? '' : 's'})`).join(', ')}. Pick one with the model button.`);
    }
    this.catalogEngine = engine.id;
    const known = !!saved && providers.some((p) => p.id === saved.providerId && p.models.some((m) => m.modelId === saved.modelId));
    const fallback = known ? undefined : saved ? await engine.defaultModel().catch(() => undefined) : early;
    if (engine !== this.engine) return;
    this.applyCatalog(engine.id, providers, agents ?? [], commands ?? [], fallback);
    this.catalog.set(engine.id, this.host.cwd(), { at: Date.now(), providers, agents: agents ?? [], commands: commands ?? [], model: this.state.model });
    if (this.hasModels()) {
      this.resetCatalogRetries();
      if (this.state.modelList.state !== 'ready') this.set({ modelList: { state: 'ready' } });
    } else {
      this.retryCatalog('empty');
    }
  }

  /** The list did not arrive, or arrived empty: ask again after a wait that grows, and say so in the picker. */
  private retryCatalog(kind: 'failed' | 'empty', failure?: string): void {
    const delay = retryDelay(kind, this.catalogRetries[kind]);
    if (delay === undefined) {
      // Given up for now. Opening the picker, "Try again" there, or a change the engine reports asks again.
      this.cancel('catalog-retry');
      if (kind === 'empty') this.set({ modelList: { state: 'ready' } });
      else if (!this.hasModels()) this.set({ modelList: { state: 'failed', detail: failure ?? '' } });
      return;
    }
    this.catalogRetries[kind]++;
    if (!this.hasModels()) {
      const state = kind === 'empty' ? 'checking' : 'loading';
      if (this.state.modelList.state !== state) this.set({ modelList: { state } });
    }
    this.debounce('catalog-retry', delay * this.catalogRetryScale, () => void this.refreshCatalog());
  }

  /** "Try again" in the model picker: start the engine if it is not running, then list its models from scratch. */
  async retryModels(): Promise<void> {
    if (!this.host.workspaceTrusted()) return;
    if (this.engine.status().state !== 'ready') return this.restartEngine();
    this.resetCatalogRetries();
    this.set({ modelList: this.hasModels() ? { state: 'ready' } : { state: 'loading' } });
    this.lastModelCheck = Date.now();
    this.engine.refreshModels?.();
    await this.refreshCatalog();
  }

  /** Put an engine's models, agents and commands on screen, and settle which model and agent are selected. */
  private applyCatalog(engineId: EngineId, providers: ProviderInfo[], agents: AgentInfo[], commands: SlashCommand[], fallback: ModelRef | undefined): void {
    let model = this.host.state.get<ModelRef>(`model.${engineId}`);
    const exists = (m: ModelRef | undefined) => !!m && providers.some((p) => p.id === m.providerId && p.models.some((x) => x.modelId === m.modelId));
    if (!exists(model)) model = exists(fallback) ? fallback : providers.flatMap((p) => p.models)[0];
    let agent = this.host.state.get<string>(`agent.${engineId}`);
    if (!agent || !agents.some((a) => a.name === agent)) agent = agents[0]?.name;
    const recentModels = (this.host.state.get<ModelRef[]>(`recentModels.${engineId}`) ?? []).filter(exists).slice(0, MAX_RECENT_MODELS);
    // Lists are shown newest model first (the model picked by default above does not depend on this order).
    // Claude Code's list is already in that order and means more than a sort can know: the account's
    // current models as the CLI names them, then the earlier versions, newest first.
    if (engineId !== 'claude-code') providers = providers.map((p) => ({ ...p, models: newestFirst(p.models) }));
    this.set({ providers, agents, commands: mergeCommands(commands), model, effort: resolveEffort(this.host.state.get<string>(`effort.${engineId}`), findModel(providers, model)), agent, recentModels });
  }

  private async refreshMcp(): Promise<void> {
    const engine = this.engine;
    if (engine.status().state !== 'ready') return;
    const mcp = await engine.listMcp().catch((e) => (this.host.log.warn(`listMcp: ${errorMessage(e)}`), []));
    if (engine === this.engine) this.set({ mcp });
  }

  private async refreshSessions(): Promise<void> {
    const engine = this.engine;
    if (engine.status().state !== 'ready') return;
    const sessions = await engine.listSessions().catch((e) => (this.host.log.warn(`listSessions: ${errorMessage(e)}`), []));
    if (engine === this.engine) this.set({ sessions });
  }

  /**
   * Sessions of the other engines, for the one history list. Engines that keep sessions in
   * the extension's storage are read from disk without starting; opencode only while it runs.
   */
  private async refreshOtherSessions(): Promise<void> {
    if (!this.host.workspaceTrusted()) return;
    const active = this.state.engine;
    const lists = await Promise.all(
      [...this.engines.values()]
        .filter((e) => e.id !== active && (!e.capabilities.remoteSessions || e.status().state === 'ready'))
        .map((e) => e.listSessions().catch(() => [] as SessionInfo[])),
    );
    if (active !== this.state.engine) return;
    this.set({ otherSessions: lists.flat().filter((s) => !s.parentId).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 300) });
  }

  /* ---------------------------------------------- sessions of other projects */

  /**
   * Every engine's sessions of the user's other project folders, for the history's "All projects".
   * Read from the same stores as the history itself: this computer, this user account.
   */
  async refreshAllSessions(): Promise<void> {
    if (!this.host.workspaceTrusted()) return;
    const here = this.host.cwd();
    const lists = await Promise.all(
      [...this.engines.values()]
        .filter((e) => e.listAllSessions && (!e.capabilities.remoteSessions || e.status().state === 'ready'))
        .map((e) => e.listAllSessions!().catch((err) => (this.host.log.warn(`[${e.id}] sessions of other projects: ${errorMessage(err)}`), [] as SessionInfo[]))),
    );
    // This project's sessions are in the history already. They are told by their ids as well as by the
    // folder: an engine may spell the open folder differently (a link resolved, a Windows short name).
    const mine = new Set([...this.state.sessions, ...this.state.otherSessions].map((s) => `${s.engine}|${s.id}`));
    const others = lists
      .flat()
      .filter((s) => !s.parentId && s.directory && !mine.has(`${s.engine}|${s.id}`) && !(here && sameFolder(s.directory, here)))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 2000);
    this.set({ allSessions: others });
  }

  private otherProjectSession(engineId: EngineId, sessionId: string): SessionInfo | undefined {
    return this.state.allSessions?.find((x) => x.id === sessionId && x.engine === engineId);
  }

  /** Show a session of another project, to read. The open session is left as it is. */
  async peekSession(engineId: EngineId, sessionId: string): Promise<void> {
    const engine = this.engines.get(engineId);
    const session = this.otherProjectSession(engineId, sessionId);
    if (!engine?.peekMessages || !session) return this.notify('warn', 'That session is no longer in the list.');
    const messages = await this.guard('Could not read that session', () => engine.peekMessages!(session));
    if (messages) this.set({ peek: { session, messages } });
  }

  /** Open the folder a session belongs to, and the session in it once the chat has started there. */
  async openSessionFolder(engineId: EngineId, sessionId: string): Promise<void> {
    const session = this.otherProjectSession(engineId, sessionId);
    if (!session?.directory) return this.notify('warn', 'That session is no longer in the list.');
    await this.guard(`Could not open ${session.directory}`, () => this.host.openFolder(session.directory!, { engine: engineId, sessionId }));
  }

  /** In a folder that was opened for a session: open it. */
  private async openPendingSession(): Promise<void> {
    const pending = this.host.takePendingSession();
    if (!pending || !this.engines.has(pending.engine)) return;
    await this.openAnySession(pending.sessionId, pending.engine).catch((err) => this.notify('warn', `Could not open the session this folder was opened for: ${errorMessage(err)}`));
  }

  /** Open a session of any engine: switch to its engine first when needed. */
  async openAnySession(sessionId: string, engine?: EngineId): Promise<void> {
    if (engine && engine !== this.state.engine && this.engines.has(engine)) {
      await this.host.state.update(`session.${engine}`, sessionId);
      await this.setEngine(engine);
      if (this.state.sessionId !== sessionId) await this.openSession(sessionId);
      return;
    }
    await this.openSession(sessionId);
  }

  /** Ask the active engine's CLI whether it is signed in (Claude Code, Codex). */
  private async refreshAuth(): Promise<AuthStatus | undefined> {
    const engine = this.engine;
    const account = engine.account;
    if (!account || engine.status().state !== 'ready') {
      if (this.state.auth) this.set({ auth: undefined });
      return undefined;
    }
    const status = await account.status().catch((e): AuthStatus => (this.host.log.warn(`auth status: ${errorMessage(e)}`), { engine: engine.id, mode: account.mode(), signedIn: undefined }));
    if (engine !== this.engine) return undefined;
    this.set({ auth: { ...status, pending: this.signInPending === engine.id || undefined } });
    // Another account, plan or way of paying means another list of models. This also catches a
    // sign-in or sign-out done outside the chat (in a terminal, or in the CLI itself).
    if (status.signedIn !== undefined) {
      const identity = authIdentity(status);
      const before = this.authIdentities.get(engine.id);
      this.authIdentities.set(engine.id, identity);
      if (before !== undefined && before !== identity) {
        this.host.log.info(`${ENGINE_LABELS[engine.id]}: sign-in changed (${status.signedIn ? status.label ?? 'signed in' : 'signed out'}); listing models again`);
        this.relistModels();
      }
    }
    return status;
  }

  /**
   * Fetch the account's models again, now and once more a little later: right after a sign-in
   * the CLI may not know the plan yet, and would report the generic list.
   */
  private relistModels(): void {
    this.invalidateModels();
    this.debounce('catalog', 300, () => void this.refreshCatalog());
    this.debounce('catalog-again', this.relistAgainMs, () => {
      this.invalidateModels();
      void this.refreshCatalog();
    });
  }

  /* ---------------------------------------------------------------- plans */

  /** Plans waiting for a decision (or being revised, or approved), per engine and session. */
  private plans = new Map<string, PlanDoc>();
  /** The version a plan sent back for revision had reached, when the reply ended before the new one came. */
  private planRevisions = new Map<string, number>();
  private planOf(engine: EngineId, sessionId: string | undefined): PlanDoc | undefined {
    return sessionId ? this.plans.get(`${engine}|${sessionId}`) : undefined;
  }

  /** Keep a plan (or forget it, with undefined) and show it when it belongs to the open session. */
  private storePlan(engine: EngineId, sessionId: string, doc: PlanDoc | undefined): void {
    const key = `${engine}|${sessionId}`;
    if (doc) this.plans.set(key, doc);
    else this.plans.delete(key);
    if (engine === this.state.engine && sessionId === this.state.sessionId) this.set({ plan: doc });
  }

  /** Who wrote the plan, for the line under its title: "Claude Code · claude-sonnet-5-5". */
  private planSource(engine: EngineId, sessionId: string): string {
    const replies = engine === this.state.engine && sessionId === this.state.sessionId ? this.state.messages : [];
    const model = [...replies].reverse().find((m) => m.role === 'assistant' && m.model)?.model;
    const provider = model ? this.state.providers.find((p) => p.id === model.providerId) : undefined;
    const name = model ? (provider?.models.find((m) => m.modelId === model.modelId)?.name ?? model.modelId) : undefined;
    return [ENGINE_LABELS[engine], name].filter(Boolean).join(' · ');
  }

  /** A new plan, or a new version of the one that was sent back with comments. */
  private newPlan(engine: EngineId, sessionId: string, text: string, requestId: string | undefined): void {
    const before = this.planOf(engine, sessionId);
    const earlier = this.planRevisions.get(`${engine}|${sessionId}`);
    this.planRevisions.delete(`${engine}|${sessionId}`);
    const doc: PlanDoc = {
      engine,
      sessionId,
      sessionTitle: this.titleOf(engine, sessionId) ?? 'this session',
      source: this.planSource(engine, sessionId),
      text,
      status: 'waiting',
      requestId,
      comments: [],
      revision: before && before.status !== 'approved' ? before.revision + 1 : earlier !== undefined ? earlier + 1 : 1,
    };
    this.storePlan(engine, sessionId, doc);
    const open = engine === this.state.engine && sessionId === this.state.sessionId;
    // A new plan opens as its own tab; a revision updates the tab that is open already.
    if (open && !before && earlier === undefined && this.host.config<boolean>('plan.openAsDocument', true) !== false) void this.openPlanTab();
  }

  /** An engine asks for approval of a plan (Claude Code's `ExitPlanMode`). */
  private planProposed(engine: EngineId, request: QuestionRequest): void {
    if (!request.plan?.text.trim()) return;
    this.newPlan(engine, request.sessionId, request.plan.text, request.id);
  }

  /** The engine's request went away: answered from here, or the turn stopped (then the plan is gone too). */
  private planResolved(engine: EngineId, sessionId: string, requestId: string): void {
    const doc = this.planOf(engine, sessionId);
    if (!doc || doc.requestId !== requestId) return;
    if (doc.status === 'waiting') this.storePlan(engine, sessionId, undefined);
    else this.storePlan(engine, sessionId, { ...doc, requestId: undefined });
  }

  /**
   * An engine whose plan agent only answers (opencode's `plan`): a turn of that agent that
   * ended with an answer is the plan. Approving it switches to the build agent.
   */
  private planFromAnswer(engine: EngineId, sessionId: string): void {
    if (!this.state.capabilities.agents || sessionId !== this.state.sessionId) return;
    const messages = this.state.messages;
    let start = messages.length;
    while (start > 0 && messages[start - 1].role === 'assistant') start--;
    const replies = messages.slice(start);
    if (replies.length === 0 || replies.some((m) => m.error) || replies.at(-1)?.agent !== 'plan') return;
    const text = splitTurn(replies)
      .answer.map((p) => (p.type === 'text' ? p.text : ''))
      .join('')
      .trim();
    // Asked to revise the plan, the agent's next answer is the new version, whatever its shape.
    if (text && (looksLikePlan(text) || this.planOf(engine, sessionId)?.status === 'revising')) this.newPlan(engine, sessionId, text, undefined);
  }

  private async openPlanTab(): Promise<void> {
    const doc = this.state.plan;
    await this.host.openPlan(doc ? `plan.md · ${doc.sessionTitle}` : 'plan.md');
  }

  /** Change the open session's plan; `undefined` from `change` closes it. */
  private updatePlan(change: (doc: PlanDoc) => PlanDoc | undefined): void {
    const doc = this.state.plan;
    if (!doc) return;
    this.storePlan(doc.engine, doc.sessionId, change(doc));
  }

  private planComment(line: number, endLine: number | undefined, text: string): void {
    if (!text.trim()) return;
    this.updatePlan((d) => {
      const last = endLine && endLine > line ? endLine : undefined;
      return { ...d, comments: [...d.comments, { id: newId('pcm'), line, endLine: last, quote: quoteLines(planText(d), line, last), text: text.trim() }] };
    });
  }

  /**
   * Approve the plan, or send it back with the comments. With an engine that asked
   * (`replyPlan`) this answers that request; otherwise it is a message of the user's, and
   * approving switches to the build agent first.
   */
  private async planDecide(action: 'approve' | 'revise'): Promise<void> {
    const doc = this.state.plan;
    if (!doc || doc.status !== 'waiting') return;
    if (action === 'revise' && doc.comments.length === 0 && doc.edited === undefined) return this.notify('info', 'Add a comment to a line of the plan first (click its number).');
    const engine = this.engines.get(doc.engine);
    const message = action === 'approve' ? approvalMessage(doc) : revisionMessage(doc);
    this.storePlan(doc.engine, doc.sessionId, { ...doc, status: action === 'approve' ? 'approved' : 'revising' });
    if (doc.requestId && engine?.replyPlan) {
      this.attention.resolve(doc.requestId);
      this.attentionChanged();
      this.set({ questions: this.state.questions.filter((x) => x.id !== doc.requestId) });
      await this.guard('Could not answer the plan', () => engine.replyPlan!(doc.sessionId, doc.requestId!, action === 'approve' ? { action: 'approve', plan: doc.edited } : { action: 'revise', message }));
      return;
    }
    if (action === 'approve') {
      const build = this.state.agents.find((a) => a.name === 'build')?.name;
      if (build && this.state.agent !== build) await this.setAgent(build);
    }
    await this.send(message);
  }

  /* ------------------------------------------------------------ attention */

  /** Follow an event of any engine and session in the attention tracker. */
  private trackAttention(engineId: EngineId, event: EngineEvent): void {
    const relevant = event.type === 'background.changed' || event.type === 'session.status' || event.type === 'session.updated' || event.type === 'session.deleted' || event.type.startsWith('permission.') || event.type.startsWith('question.') || event.type === 'error' || (event.type === 'message.updated' && event.message.role === 'assistant') || (event.type === 'part.updated' && event.part.type === 'tool' && !!event.part.sub);
    if (!relevant) return;
    const signal = this.attention.apply(engineId, event, Date.now(), (sessionId) => this.ownerOf(engineId, sessionId));
    // A turn that ends while the user is looking at it needs no reminder.
    if (signal && (signal.event === 'finished' || signal.event === 'failed') && this.onScreen(signal.engine, signal.sessionId)) this.attention.markSeen(signal.engine, signal.sessionId);
    // However it ended, the turn is no longer in flight; one that went idle without the tracker seeing it run is over too.
    if (signal && (signal.event === 'finished' || signal.event === 'failed')) this.marks.turnEnded(signal.engine, signal.sessionId);
    else if (event.type === 'session.status' && event.activity === 'idle' && !this.attention.isBusy(engineId, event.sessionId)) this.marks.turnEnded(engineId, event.sessionId);
    if (event.type === 'session.status' && event.activity !== 'idle' && this.marks.of(engineId, event.sessionId)?.stopped) this.marks.clearStopped(engineId, event.sessionId);
    // A finished reply that ends by asking the user something needs them like a question does.
    if (signal?.event === 'finished') return void this.checkAsked(signal);
    if (signal) this.attentionChanged(signal);
    else this.debounce('attention', 60, () => this.attentionChanged());
  }

  /**
   * A request from a session the chat has never heard of: a sub-agent's session that started
   * without announcing itself. While the open session is running, it is taken to be one of its
   * agents, as the chat always did.
   */
  private ownerOf(engineId: EngineId, sessionId: string): string | undefined {
    if (engineId !== this.state.engine || !this.state.sessionId || sessionId === this.state.sessionId) return undefined;
    if (this.state.sessions.some((x) => x.id === sessionId)) return undefined;
    return this.state.activity !== 'idle' || this.waitingForAgents === this.state.sessionId ? this.state.sessionId : undefined;
  }

  /** The open session's requests as cards; everything else waits in the attention list. */
  private syncRequests(): void {
    const { permissions, questions } = this.attention.requests(this.state.engine, this.state.sessionId);
    const same = (a: { id: string }[], b: { id: string }[]) => a.length === b.length && a.every((x, i) => x.id === b[i].id);
    if (same(permissions, this.state.permissions) && same(questions, this.state.questions)) return;
    this.set({ permissions, questions });
  }

  private titleOf(engine: EngineId, sessionId: string): string | undefined {
    const pools = engine === this.state.engine ? [this.state.sessions] : [this.state.otherSessions, this.state.allSessions ?? []];
    for (const pool of pools) {
      const hit = pool.find((x) => x.id === sessionId && x.engine === engine);
      if (hit) return hit.title;
    }
    return undefined;
  }

  private lastAttention = '';

  /**
   * Whether the turn that just finished ended by asking the user something (`endsWithQuestion`,
   * no model call). If so the session is marked `asked` and the signal is told as a question.
   */
  private async checkAsked(signal: AttentionSignal): Promise<void> {
    const { engine, sessionId } = signal;
    let asked = false;
    try {
      const open = engine === this.state.engine && sessionId === this.state.sessionId;
      const messages = open ? this.state.messages : await this.engines.get(engine)?.getMessages(sessionId);
      const answer = messages ? finalAnswer(messages) : undefined;
      if (answer && endsWithQuestion(answer.text) && !this.attention.isBusy(engine, sessionId)) {
        asked = true;
        this.marks.setAsked(engine, sessionId, { at: Date.now(), messageId: answer.messageId });
      } else if (this.marks.of(engine, sessionId)?.asked) this.marks.setAsked(engine, sessionId, undefined);
    } catch (e) {
      this.host.log.debug(`Could not read the last reply of ${sessionId}: ${errorMessage(e)}`);
    }
    if (this.disposed) return;
    this.attentionChanged(asked ? { ...signal, event: 'question' } : signal);
  }

  /**
   * Turns the last window left running (see `SessionMarks`): count what they changed, and let go of
   * one that its engine is still running (an opencode server OpenHub did not start): that one is
   * simply followed again, with no card.
   */
  private async recoverCutTurns(): Promise<void> {
    for (const t of this.marks.leftovers) {
      const engine = this.engines.get(t.engine);
      if (!engine || !this.marks.of(t.engine, t.sessionId)?.stopped) continue;
      if (engine.status().state === 'ready' && engine.sessionActivity) {
        const activity = await engine.sessionActivity(t.sessionId).catch(() => 'idle' as const);
        if (activity !== 'idle') {
          this.host.log.info(`${ENGINE_LABELS[t.engine]} is still running the reply of ${t.sessionId}: following it again.`);
          this.marks.clearStopped(t.engine, t.sessionId);
          continue;
        }
      }
      if (!t.before) continue;
      const files = await this.changeTracker.resume(t.engine, t.sessionId, t.before, t.startedAt, t.messageId, () => engine.getMessages(t.sessionId)).catch(() => undefined);
      if (files) this.marks.setStoppedFiles(t.engine, t.sessionId, files);
      if (t.engine === this.state.engine && t.sessionId === this.state.sessionId) this.refreshChanges();
    }
  }

  /** VS Code is closing or reloading: turns still running are remembered as cut off (see `SessionMarks.windowClosing`). */
  windowClosing(): void {
    this.marks.windowClosing();
  }

  /** The buttons of the card under a turn a reload cut off. */
  private async resumeTurn(action: 'continue' | 'retry' | 'dismiss'): Promise<void> {
    const engine = this.state.engine;
    const sessionId = this.state.sessionId;
    if (!sessionId || !this.marks.of(engine, sessionId)?.stopped) return;
    if (action === 'dismiss') return this.marks.act(engine, sessionId, 'dismissStopped');
    if (action === 'continue' && !keepsPartialTurn(engine)) {
      this.notify('warn', `${ENGINE_LABELS[engine]} did not keep the half-finished reply, so it cannot continue it. Try again from the start instead.`);
      return;
    }
    // Sending clears the card (`turnStarted`); it stays when the message could not be sent.
    if (action === 'continue') return this.send(CONTINUE_TEXT);
    return this.retry();
  }

  private async setFileLinks(mode: FileLinkMode): Promise<void> {
    if (!FILE_LINK_MODES.includes(mode)) return;
    this.set({ fileLinks: mode });
    await this.host.updateConfig('fileLinks.open', mode);
  }

  /** `opencodeHub.fileLinks.open` changed in VS Code's settings. */
  onFileLinksConfigChanged(): void {
    this.set({ fileLinks: fileLinkMode(this.host.config<string>('fileLinks.open', 'side')) });
  }

  /** Recompute the attention list and everything that shows it. */
  private attentionChanged(signal?: AttentionSignal): void {
    this.cancel('attention');
    const titleOf = (engine: EngineId, sessionId: string) => this.titleOf(engine, sessionId);
    const items = withMarks(this.attention.items(titleOf), this.marks.marks, titleOf);
    // A session on hold is out of the badges until it is taken back: holding one changes what is shown too.
    const shown = counted(notHeld(items, this.marks.marks), this.state.notify);
    const wire = JSON.stringify([items, shown.length]);
    if (wire !== this.lastAttention) {
      this.lastAttention = wire;
      this.set({ attention: items });
      this.host.showAttention(shown, items.filter((i) => i.kind === 'waiting'));
      this.debounce('attentionSave', 1000, () => void this.host.state.update(UNSEEN_KEY, this.attention.unseen()));
    }
    if (signal) this.queueAlert(signal);
    this.checkSeen();
  }

  /** The session is in front of the user: chat visible, window focused, that session open. */
  private onScreen(engine: EngineId, sessionId: string): boolean {
    const p = this.host.presence();
    return p.visible && p.focused && engine === this.state.engine && sessionId === this.state.sessionId;
  }

  /** The chat was shown or hidden, or the window gained or lost the focus. */
  presenceChanged(): void {
    this.checkSeen();
    this.dictation.presenceChanged(this.host.presence().visible);
  }

  /** A finished session that stays on screen for a moment counts as seen. */
  private checkSeen(): void {
    const sessionId = this.state.sessionId;
    const engine = this.state.engine;
    if (!sessionId || !this.attention.endedUnseen(engine, sessionId) || !this.onScreen(engine, sessionId)) return this.cancel('seen');
    if (this.timers.has('seen')) return;
    this.debounce('seen', this.seenAfterMs, () => {
      if (this.onScreen(engine, sessionId) && this.attention.markSeen(engine, sessionId)) this.attentionChanged();
    });
  }

  private queueAlert(signal: AttentionSignal): void {
    const level = this.state.notify.levels[signal.event];
    if (!atLeast(level, 'vscode')) return;
    if (this.onScreen(signal.engine, signal.sessionId)) return;
    this.pendingAlerts = [...this.pendingAlerts.filter((a) => a.engine !== signal.engine || a.sessionId !== signal.sessionId), signal];
    if (!this.timers.has('alerts')) this.debounce('alerts', this.alertGroupMs, () => this.flushAlerts());
  }

  /** Signals that came close together are told as one notification. */
  private flushAlerts(): void {
    const items = this.state.attention;
    const due = this.pendingAlerts.filter((a) => items.some((i) => i.engine === a.engine && i.sessionId === a.sessionId && i.kind !== 'working' && i.kind !== 'waiting') && !this.onScreen(a.engine, a.sessionId));
    this.pendingAlerts = [];
    if (!due.length) return;
    const level = due.some((a) => this.state.notify.levels[a.event] === 'desktop') ? 'desktop' : 'vscode';
    const first = due[0];
    const item = items.find((i) => i.engine === first.engine && i.sessionId === first.sessionId);
    const waiting = due.filter((a) => a.event === 'approval' || a.event === 'question').length;
    const alert: AttentionAlert =
      due.length === 1 && item
        ? { level, event: first.event, engine: first.engine, sessionId: first.sessionId, title: first.event === 'finished' ? `${item.title} finished` : first.event === 'failed' ? `${item.title} stopped` : `${item.title} needs you`, text: item.text }
        : { level, event: first.event, engine: first.engine, sessionId: first.sessionId, title: waiting ? `${due.length} sessions need you` : `${due.length} sessions finished`, text: due.map((a) => items.find((i) => i.engine === a.engine && i.sessionId === a.sessionId)?.title ?? 'A session').join(', ') };
    this.host.alert(alert);
    if (this.state.notify.sound) this.host.post({ type: 'chime' });
  }

  /** Deny or allow once a short command of another session, from the banner. */
  private async attentionReply(requestId: string, reply: 'once' | 'reject'): Promise<void> {
    if (reply !== 'once' && reply !== 'reject') return;
    const found = this.attention.permission(requestId);
    if (!found) return this.notify('info', 'That request was already answered.');
    // Only what the banner offered may be approved from it; anything else needs the full card.
    if (reply === 'once' && !quickCommand(found.request)) return this.notify('warn', 'Open the session to answer this request.');
    const engine = this.engines.get(found.engine);
    if (!engine?.replyPermission) return;
    this.attention.resolve(requestId);
    this.attentionChanged();
    this.syncRequests();
    await this.guard('Could not answer the permission request', () => engine.replyPermission!(found.request.sessionId, requestId, reply));
  }

  /** Open the next session that needs the user (the status bar item, the command). */
  async nextAttention(): Promise<void> {
    const list = counted(this.state.attention, this.state.notify);
    const next = list.find((i) => !(i.engine === this.state.engine && i.sessionId === this.state.sessionId)) ?? list[0];
    if (!next) return this.notify('info', 'No session needs you right now.');
    await this.host.focusView();
    if (!(next.engine === this.state.engine && next.sessionId === this.state.sessionId)) await this.openAnySession(next.sessionId, next.engine);
  }

  private async setNotify(msg: { levels?: Partial<NotifySettings['levels']>; sound?: boolean; badgeUnseen?: boolean }): Promise<void> {
    for (const event of ATTENTION_EVENTS) {
      const level = msg.levels?.[event];
      if (level !== undefined) await this.host.updateConfig(`notifications.${event}`, notifyLevel(level, DEFAULT_NOTIFY.levels[event]));
    }
    if (typeof msg.sound === 'boolean') await this.host.updateConfig('notifications.sound', msg.sound);
    if (typeof msg.badgeUnseen === 'boolean') await this.host.updateConfig('notifications.badgeUnseen', msg.badgeUnseen);
    this.onNotifyConfigChanged();
  }

  /** "Send a test notification": shows how each enabled kind of notification looks here. */
  private testNotification(): void {
    const sessionId = this.state.sessionId ?? '';
    this.host.alert({ level: 'desktop', event: 'approval', engine: this.state.engine, sessionId, title: 'OpenHub test notification', text: 'This is how OpenHub tells you a session needs you.', test: true });
    if (this.state.notify.sound) this.host.post({ type: 'chime' });
  }

  /**
   * The chat came into view, or the window got the focus back (for example after signing in
   * in the browser or a terminal): check the sign-in again, at most every few seconds.
   */
  onShown(): void {
    this.recheckModels(this.catalogMaxAgeMs);
    if (!this.engine.account || this.engine.status().state !== 'ready' || this.signInPending) return;
    if (Date.now() - this.lastAuthCheck < 10_000) return;
    this.lastAuthCheck = Date.now();
    void this.refreshAuth();
  }

  /** The model picker was opened: make sure what it shows is current. */
  modelsShown(): void {
    this.recheckModels(this.modelCheckIntervalMs);
  }

  /**
   * New models appear without an update of the extension, because every list comes from the
   * engine: the CLI's list for the account, opencode's catalogue, a provider's `/models`,
   * VS Code's model API. This asks the engine again (unless it was asked within `minAgeMs`)
   * so that a window left open for days does not keep showing last week's list.
   */
  private recheckModels(minAgeMs: number): void {
    const engine = this.engine;
    if (!this.host.workspaceTrusted() || engine.status().state !== 'ready') return;
    // A list that is missing is asked for whenever somebody looks, not only when it has aged.
    const missing = !this.hasModels() && !this.state.loading && !this.timers.has('catalog-retry');
    if (Date.now() - this.lastModelCheck < minAgeMs && !missing) return;
    if (missing) this.catalogRetries.failed = 0;
    this.lastModelCheck = Date.now();
    // Engines that keep their own copy re-ask in the background and report a change; the others answer live.
    engine.refreshModels?.();
    this.debounce('catalog', 100, () => void this.refreshCatalog());
  }

  /** The list of extra models in settings changed. */
  onModelsConfigChanged(): void {
    this.debounce('catalog', 200, () => void this.refreshCatalog());
  }

  private pushUsage(): void {
    this.set({
      usage: this.ledger.summary(40),
      sessionUsage: this.state.sessionId ? this.ledger.sessionUsage(this.state.engine, this.state.sessionId) : undefined,
    });
  }

  /* --------------------------------------------------------------- events */

  private onEngineEvent(engineId: EngineId, event: EngineEvent): void {
    // Comparisons and worktree sessions follow their sessions whichever one is on screen.
    if (event.type === 'session.status' && event.activity === 'idle') {
      this.comparer.onEvent(engineId, event);
      if (this.worktrees.of(engineId, event.sessionId)) void this.worktrees.turnEnded(engineId, event.sessionId);
    }
    if (event.type === 'steer.returned') {
      this.unsteer(event.ids, 'front');
      return;
    }
    if (event.type === 'usage') {
      const title = engineId === this.state.engine ? this.state.sessions.find((s) => s.id === event.sessionId)?.title : undefined;
      this.ledger.record({ engine: engineId, sessionId: event.sessionId, messageId: event.messageId, model: event.model, usage: event.usage, sessionTitle: title });
      return;
    }
    if (event.type === 'engine.status') {
      const before = this.state.engines.find((s) => s.engine === engineId);
      this.set({ engines: this.state.engines.map((s) => (s.engine === engineId ? event.status : s)) });
      // A reconnect of the active engine: reload what may have changed while we were away.
      if (engineId === this.state.engine && event.status.state === 'ready' && before?.state === 'ready' && !this.state.loading) {
        this.debounce('resync', 300, () => void this.resync());
      }
      if (event.status.state === 'unavailable' && before?.state === 'ready') {
        this.attention.engineStopped(engineId);
        this.marks.engineStopped(engineId);
        this.attentionChanged();
      }
      if (engineId === this.state.engine && event.status.state === 'unavailable' && before?.state === 'ready') {
        this.set({ activity: 'idle', activityDetail: undefined });
        this.notify('error', event.status.detail ?? `${ENGINE_LABELS[engineId]} stopped.`);
      }
      return;
    }
    if (event.type === 'session.updated') this.ledger.setSessionTitle(engineId, event.session.id, event.session.title);
    // Naming a new session follows its engine's events whichever session is on screen.
    if (event.type === 'session.updated') this.namer.sessionUpdated(engineId, event.session);
    else if (event.type === 'session.deleted') this.namer.sessionDeleted(engineId, event.sessionId);
    else if (event.type === 'session.status') this.namer.sessionStatus(engineId, event.sessionId, event.activity);
    if ((event.type === 'session.updated' || event.type === 'session.deleted') && engineId !== this.state.engine) this.debounce('otherSessions', 500, () => void this.refreshOtherSessions());
    if (event.type === 'question.asked' && event.request.plan) this.planProposed(engineId, event.request);
    else if (event.type === 'question.resolved') this.planResolved(engineId, event.sessionId, event.requestId);
    // Protected files are answered by OpenHub itself; a dangerous command gets `danger` and is always asked about.
    if (event.type === 'permission.asked') {
      const answer = this.guardKeeper.permission(engineId, event.request);
      if (answer) {
        void this.engines.get(engineId)?.replyPermission?.(event.request.sessionId, event.request.id, answer).catch((e) => this.host.log.warn(`protected files: ${errorMessage(e)}`));
        return;
      }
    }
    this.guardKeeper.event(engineId, event);
    // Auto mode: approve right away, for any engine and session (engines that ask in-process do this themselves).
    if (event.type === 'permission.asked' && this.state.approvals === 'auto' && !event.request.danger) {
      const engine = this.engines.get(engineId);
      this.host.log.info(`Auto-approved: ${event.request.title}`);
      void engine?.replyPermission?.(event.request.sessionId, event.request.id, 'once').catch((e) => this.host.log.warn(`auto-approve: ${errorMessage(e)}`));
      return;
    }
    this.trackAttention(engineId, event);
    if (engineId !== this.state.engine) return;
    // Only what the open session says counts as a sign of life: other sessions may be busy too.
    if ('sessionId' in event && event.sessionId === this.state.sessionId) {
      this.lastEngineEvent = Date.now();
      if (event.type === 'session.status') this.lastStatusEvent = this.lastEngineEvent;
    }

    if (this.turnTimer.watching(engineId, 'sessionId' in event ? event.sessionId : event.type === 'message.updated' ? event.message.sessionId : undefined)) this.timeEvent(engineId, event);

    switch (event.type) {
      case 'session.updated': {
        if (event.session.parentId) return;
        const others = this.state.sessions.filter((s) => s.id !== event.session.id);
        this.set({ sessions: [event.session, ...others].sort((a, b) => b.updatedAt - a.updatedAt) });
        return;
      }
      case 'session.deleted': {
        const patch: Partial<ViewState> = { sessions: this.state.sessions.filter((s) => s.id !== event.sessionId) };
        if (this.state.sessionId === event.sessionId) Object.assign(patch, { sessionId: undefined, messages: [], permissions: [], questions: [], activity: 'idle', sessionUsage: undefined });
        this.set(patch);
        return;
      }
      case 'session.status': {
        // A turn of a session that is not on screen ended: keep what it changed all the same.
        if (event.activity === 'idle' && (event.sessionId !== this.state.sessionId || engineId !== this.state.engine)) void this.changeTracker.end(engineId, event.sessionId, () => this.engines.get(engineId)!.getMessages(event.sessionId));
        if (event.sessionId !== this.state.sessionId) return;
        // Idle with agents of the turn still at work: the turn goes on until they have reported
        // (see `waitingForAgents`). Stop always ends it.
        if (event.activity === 'idle' && this.state.activity !== 'idle' && !this.stopRequested && !event.final && agentsAtWork(this.state.messages)) {
          this.waitingForAgents = event.sessionId;
          if (this.state.agentsWaitingSince === undefined) this.set({ agentsWaitingSince: Date.now() });
          return;
        }
        this.waitingForAgents = undefined;
        // The model answers again (an agent's report woke it): the turn no longer only waits.
        if (this.state.agentsWaitingSince !== undefined && event.activity !== 'idle') this.set({ agentsWaitingSince: undefined });
        const ended = this.state.activity !== 'idle' && event.activity === 'idle';
        const last = this.state.messages[this.state.messages.length - 1];
        // A turn that was stopped, or ended in an error, can be sent again with one click.
        const canRetry = ended ? this.stopRequested || (last?.role === 'assistant' && !!last.error) : event.activity === 'idle' ? this.state.canRetry : false;
        // Messages queued behind a reply the user stopped wait for the user: stop means stop.
        // Unless the reply was stopped to send one of them ("Stop and send"): then the queue goes on.
        if (ended && this.stopRequested && !this.state.scheduled.some((m) => m.afterStop)) this.holdDue('You stopped the reply it was waiting for.');
        if (ended) this.nextTasks.turnEnded(engineId, event.sessionId, this.stopRequested);
        if (ended) this.workflow.turnEnded(engineId, event.sessionId, { stopped: this.stopRequested, error: last?.role === 'assistant' ? last.error : undefined });
        if (ended) this.stopRequested = false;
        this.set({ activity: event.activity, activityDetail: event.detail, canRetry });
        if (event.activity !== 'idle' && !this.timers.has('activity')) this.watchActivity();
        if (ended) this.debounce('sendLater', 500, () => void this.deliverDue());
        // A steering message the engine took but has not shown yet is still the engine's: it is not sent twice.
        if (ended && this.state.steering.some((m) => m.sessionId === event.sessionId)) {
          const sid = event.sessionId;
          this.debounce('steerLeft', 3000, () => this.unsteer(this.state.steering.filter((m) => m.sessionId === sid).map((m) => m.id), 'drop'));
        }
        if (ended) void this.changeTracker.end(engineId, event.sessionId, async () => this.state.messages);
        if (ended) void this.git.turnEnded(engineId, event.sessionId, this.state.messages).catch((err) => this.host.log.warn(`AI co-author check: ${err instanceof Error ? err.message : String(err)}`));
        if (ended && !canRetry) this.planFromAnswer(engineId, event.sessionId);
        // Sent back for revision, and the turn ended without a new version: there is nothing left to decide.
        // (Its next plan still counts on from this one's version.)
        const revising = this.planOf(engineId, event.sessionId);
        if (ended && revising?.status === 'revising') {
          this.planRevisions.set(`${engineId}|${event.sessionId}`, revising.revision);
          this.storePlan(engineId, event.sessionId, undefined);
        }
        // A failed reply may mean the login expired: show the sign-in prompt if so.
        if (ended && last?.role === 'assistant' && last.error && this.engine.account) void this.refreshAuth();
        // A long-lived window: look for new models now and then, when a reply has just finished.
        if (ended) this.recheckModels(this.catalogMaxAgeMs);
        return;
      }
      case 'message.updated':
      case 'message.removed':
      case 'part.updated':
      case 'part.delta':
      case 'part.removed': {
        if (!this.state.sessionId) return;
        const next = applyMessageEvent(this.state.messages, event, this.state.sessionId);
        if (next === this.state.messages) return;
        // Streaming updates go to the webview as events (cheap); it runs the same reducer.
        this.state = { ...this.state, messages: next };
        if (this.webviewReady) this.queueEvent(event);
        if (event.type === 'message.updated' || event.type === 'part.updated') {
          const id = event.type === 'message.updated' ? event.message.id : event.messageId;
          const message = (event.type === 'message.updated' && event.message.steered) || this.state.steering.length ? next.find((m) => m.id === id) : undefined;
          if (message) this.noteSteered(message);
        }
        if (this.waitingForAgents === this.state.sessionId && !agentsAtWork(next)) this.debounce('agentsDone', this.agentReportMs, () => this.endWaitingForAgents());
        // The user's message that started the running turn: what a reload would key the turn's changes by.
        if (event.type === 'message.updated' && event.message.role === 'user' && !event.message.id.startsWith('local_')) this.marks.noteTurn(engineId, event.message.sessionId, { messageId: event.message.id });
        return;
      }
      case 'permission.asked':
      case 'permission.resolved':
      case 'question.asked':
      case 'question.resolved':
        // Only the open session's requests are shown as cards; the others wait in the banner.
        this.syncRequests();
        return;
      case 'background.changed':
        // Only the open session's background work is shown in the chat; the others have their row in History.
        if (event.sessionId === this.state.sessionId) this.set({ background: { tasks: event.tasks, ...(event.replyEndedAt !== undefined ? { replyEndedAt: event.replyEndedAt } : {}) } });
        return;
      case 'mcp.changed':
        this.debounce('mcp', 300, () => void this.refreshMcp());
        return;
      case 'catalog.changed':
        this.debounce('catalog', 500, () => void this.refreshCatalog());
        return;
      case 'error':
        if (!event.sessionId || event.sessionId === this.state.sessionId) {
          // The whole message, stack and all, goes to the log; the chat shows what went wrong.
          this.host.log.debug(event.message);
          this.notify('error', withoutStack(event.message));
          // An error can be the last thing an engine says about a message it refused: check that the reply is really still running.
          if (this.state.activity !== 'idle') this.debounce('activityError', this.errorCheckMs, () => void this.reconcileActivity());
        }
        return;
      default:
        return;
    }
  }

  private async resync(): Promise<void> {
    await Promise.all([this.refreshCatalog(), this.refreshMcp(), this.refreshSessions()]);
    if (this.state.sessionId) await this.openSession(this.state.sessionId);
  }

  /* ------------------------------------------------------------- sessions */

  async openSession(sessionId: string): Promise<void> {
    const engine = this.engine;
    const messages = await this.guard('Could not load the session', () => engine.getMessages(sessionId));
    if (!messages || engine !== this.engine) return;
    const title = this.state.sessions.find((s) => s.id === sessionId)?.title;
    for (const m of messages) {
      if (m.role === 'assistant' && m.usage && m.model) {
        this.ledger.record({ engine: engine.id, sessionId, messageId: m.id, model: m.model, usage: m.usage, at: m.completedAt ?? m.createdAt, sessionTitle: title });
      }
    }
    const activity = (await engine.sessionActivity?.(sessionId).catch(() => 'idle' as const)) ?? 'idle';
    if (engine !== this.engine) return;
    // A turn a reload was thought to have cut off is still running (opencode's own server): no card.
    if (activity !== 'idle' && this.marks.of(engine.id, sessionId)?.stopped && !this.marks.hasTurn(engine.id, sessionId)) this.marks.clearStopped(engine.id, sessionId);
    this.set({
      sessionId,
      messages: this.withShellCards(messages, sessionId),
      activity,
      activityDetail: undefined,
      ...this.attention.requests(engine.id, sessionId),
      sessionUsage: this.ledger.sessionUsage(engine.id, sessionId),
    });
    this.lastEngineEvent = Date.now();
    this.watchActivity();
    this.checkSeen();
    this.comparer.publish();
    await this.host.state.update(`session.${engine.id}`, sessionId);
  }

  async newSession(): Promise<void> {
    // Sessions are created lazily on the first message, so "new" just clears the view.
    this.set({ sessionId: undefined, messages: [], permissions: [], questions: [], activity: 'idle', activityDetail: undefined, sessionUsage: undefined, attachments: [] });
    this.comparer.publish();
    await this.host.state.update(`session.${this.state.engine}`, undefined);
    this.host.post({ type: 'focusInput' });
  }

  private async ensureSession(firstMessage?: string): Promise<string | undefined> {
    if (this.state.sessionId) return this.state.sessionId;
    // "New session in a worktree": the worktree is named after the first message.
    const inWorktree = this.state.worktrees.next && this.state.worktrees.available;
    const session = inWorktree
      ? await this.guard('Could not start the session in a worktree', async () => {
          const made = await this.worktrees.createSession(this.engine, firstMessage);
          this.worktrees.setNext(false);
          return made.session;
        })
      : await this.guard('Could not create a session', () => this.engine.createSession());
    if (!session) return undefined;
    this.set({ sessionId: session.id, sessions: [session, ...this.state.sessions.filter((s) => s.id !== session.id)], messages: this.state.messages.filter((m) => m.id.startsWith('local_')) });
    await this.host.state.update(`session.${this.state.engine}`, session.id);
    return session.id;
  }

  async deleteSession(sessionId: string): Promise<void> {
    const s = this.state.sessions.find((x) => x.id === sessionId);
    if (!(await this.host.confirm(`Delete session "${s?.title ?? sessionId}"? This cannot be undone.`, 'Delete'))) return;
    await this.guard('Could not delete the session', () => this.engine.deleteSession(sessionId));
    void this.vault.sessionDeleted(`${this.state.engine}:${sessionId}`).catch(() => undefined);
    await this.refreshSessions();
    if (this.state.sessionId === sessionId) await this.newSession();
  }

  private async deleteOtherSession(engineId: EngineId, sessionId: string): Promise<void> {
    const engine = this.engines.get(engineId);
    const s = this.state.otherSessions.find((x) => x.id === sessionId);
    if (!engine || !(await this.host.confirm(`Delete session "${s?.title ?? sessionId}"? This cannot be undone.`, 'Delete'))) return;
    await this.guard('Could not delete the session', () => engine.deleteSession(sessionId));
    void this.vault.sessionDeleted(`${engineId}:${sessionId}`).catch(() => undefined);
    await this.refreshOtherSessions();
  }

  async pickSession(): Promise<void> {
    await this.host.focusView();
    this.openPanel('sessions');
  }

  /* -------------------------------------------------------------- engines */

  async setEngine(engine: EngineId): Promise<void> {
    if (!this.engines.has(engine) || engine === this.state.engine) return;
    this.resetCatalogRetries();
    this.set({ engine, capabilities: this.engines.get(engine)!.capabilities, sessions: [], sessionId: undefined, messages: [], permissions: [], questions: [], providers: [], agents: [], mcp: [], modelList: { state: 'loading' }, model: undefined, effort: undefined, agent: undefined, activity: 'idle', sessionUsage: undefined, commands: mergeCommands([]), canRetry: false, recentModels: [], auth: undefined });
    this.stopSignInWait();
    await this.host.state.update('engine', engine);
    await this.activate();
  }

  async pickEngine(): Promise<void> {
    const picked = await this.host.pick<EngineId>(
      // Engines that sign in with a subscription first; API keys (Direct BYOK) last.
      [...this.state.engines].sort((a, b) => ENGINE_ORDER.indexOf(a.engine) - ENGINE_ORDER.indexOf(b.engine)).map((s) => ({
        label: `${s.engine === this.state.engine ? '$(check) ' : ''}${ENGINE_LABELS[s.engine]}`,
        description: s.state === 'ready' ? `ready${s.version ? ` · v${s.version}` : ''}` : s.state === 'unavailable' ? 'not available' : '',
        detail: s.state === 'unavailable' ? s.detail : ENGINE_DETAILS[s.engine],
        value: s.engine,
      })),
      { title: 'OpenHub: Select Engine', placeholder: 'Which backend should answer in this workspace?' },
    );
    if (picked) await this.setEngine(picked);
  }

  async restartEngine(): Promise<void> {
    if (!this.host.workspaceTrusted()) return;
    const engine = this.engine;
    if ('invalidateModels' in engine && typeof engine.invalidateModels === 'function') (engine.invalidateModels as () => void)();
    this.set({ loading: true });
    this.cancelProviderSignIn();
    await engine.restart();
    await this.activate();
  }

  async setModel(model: ModelRef): Promise<void> {
    const same = (m: ModelRef) => m.providerId === model.providerId && m.modelId === model.modelId;
    const recentModels = [model, ...this.state.recentModels.filter((m) => !same(m))].slice(0, MAX_RECENT_MODELS);
    // The effort level is kept per engine; a model without that level falls back to its own default.
    this.set({ model, recentModels, effort: resolveEffort(this.host.state.get<string>(`effort.${this.state.engine}`), findModel(this.state.providers, model)) });
    await this.host.state.update(`model.${this.state.engine}`, model);
    await this.host.state.update(`recentModels.${this.state.engine}`, recentModels);
  }

  /** The model the chat is set to, with what its engine reports about it. */
  private currentModel(): ModelInfo | undefined {
    return findModel(this.state.providers, this.state.model);
  }

  /** Choose how hard the model thinks; `undefined` goes back to the model's own default. */
  async setEffort(effort: string | undefined): Promise<void> {
    const model = this.currentModel();
    if (effort !== undefined && !model?.efforts?.some((e) => e.id === effort)) {
      this.notify('warn', model?.efforts?.length ? `${model.name} has no "${effort}" effort level. It has: ${model.efforts.map((e) => effortLabel(e.id)).join(', ')}.` : NO_EFFORT);
      return;
    }
    this.set({ effort });
    await this.host.state.update(`effort.${this.state.engine}`, effort);
  }

  async pickModel(): Promise<void> {
    const items = this.state.providers.flatMap((p) => p.models.map((m) => ({ label: m.name, description: p.name, detail: m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k context` : undefined, value: { providerId: m.providerId, modelId: m.modelId } as ModelRef })));
    if (items.length === 0) {
      const waiting = this.state.loading || this.state.modelList.state === 'loading' || this.state.modelList.state === 'checking';
      this.notify('warn', waiting ? `The models of ${ENGINE_LABELS[this.state.engine]} are still loading. Try again in a moment.` : 'No models available for this engine yet. Use /providers to connect one.');
      return;
    }
    const picked = await this.host.pick(items, { title: 'OpenHub: Select Model', placeholder: 'Model for this workspace' });
    if (picked) await this.setModel(picked);
  }

  async setAgent(agent: string): Promise<void> {
    this.set({ agent });
    await this.host.state.update(`agent.${this.state.engine}`, agent);
  }

  /* ---------------------------------------------------------- attachments */

  /** Where this runs, for reading what a drop names (see `droppedPath`). Read once. */
  private dropHost: Promise<DropHost> | undefined;
  private hostForDrops(): Promise<DropHost> {
    return (this.dropHost ??= (async () => {
      const wslDistro = process.platform === 'linux' ? process.env.WSL_DISTRO_NAME || undefined : undefined;
      const conf = wslDistro ? await fs.readFile('/etc/wsl.conf', 'utf8').catch(() => undefined) : undefined;
      return { platform: process.platform, wslDistro, wslRoot: wslDistro ? wslMountRoot(conf) : undefined };
    })());
  }

  /**
   * Attach files and folders by path. Commands give paths of this machine. A drop on the chat
   * gives whatever the machine with the window calls them (URIs, Windows paths in a WSL
   * window), and may carry the files' content too (`dropped`), which is used for a file that
   * cannot be read from here.
   */
  async addPaths(paths: string[], dropped: Attachment[] = []): Promise<void> {
    const cwd = this.host.cwd();
    const host = await this.hostForDrops();
    const added: Attachment[] = [];
    const unread: string[] = [];
    const seen = new Set<string>();
    for (const raw of paths) {
      const p = droppedPath(raw, host);
      // A drop from VS Code names each file twice, as a path and as a URI.
      if (p && (seen.has(p) || this.state.attachments.some((a) => a.path === p && !a.range))) continue;
      if (p) seen.add(p);
      try {
        if (!p) throw new Error('not a path of this machine');
        const st = await fs.stat(p);
        const rel = cwd ? path.relative(cwd, p) : '';
        const name = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : path.basename(p);
        if (st.isDirectory()) {
          added.push({ id: newId('att'), kind: 'file', name: name + '/', mime: 'application/x-directory', path: p });
          continue;
        }
        const mime = mimeForPath(p);
        const att: Attachment = { id: newId('att'), kind: isImageMime(mime) ? 'image' : 'file', name, mime, path: p, size: st.size };
        if (att.kind === 'image') {
          if (st.size > MAX_IMAGE_BYTES) {
            this.notify('warn', `${name} is larger than 5 MB and was not attached.`);
            continue;
          }
          att.dataUrl = `data:${mime};base64,${(await fs.readFile(p)).toString('base64')}`;
        }
        added.push(att);
      } catch (err) {
        // Not readable from where the extension runs: the content the drop carried will do.
        const name = droppedName(raw);
        const i = dropped.findIndex((a) => a.name === name);
        if (i !== -1) added.push({ ...dropped.splice(i, 1)[0], id: newId('att') });
        else if (!seen.has(`name:${name}`)) unread.push(p ? `${name}: ${errorMessage(err)}` : name);
        seen.add(`name:${name}`);
      }
    }
    // A file named twice by the drop, once readable and once not, was attached.
    const names = new Set(added.map((a) => (a.path ? path.basename(a.path) : a.name)));
    const failed = unread.filter((u) => !names.has(u.split(': ')[0]));
    if (failed.length) this.notify('warn', `Could not attach ${failed.join(', ')}. ${host.wslDistro ? 'This window runs in WSL and the file could not be read from there. ' : ''}Use + and "Attach file" instead.`);
    // Content the drop carried is held to the same rule as a pasted image.
    const keep = this.state.capabilities.images ? added : added.filter((a) => a.path || !isImageMime(a.mime));
    if (keep.length < added.length) this.notify('warn', `${ENGINE_LABELS[this.state.engine]} does not accept images.`);
    if (keep.length) this.set({ attachments: [...this.state.attachments, ...keep] });
  }

  /** The editor's active file changed (or its selection did). Shown as a one-click chip. */
  setActiveFile(file: ViewState['activeFile']): void {
    const a = this.state.activeFile;
    if (a?.path === file?.path && a?.selection?.startLine === file?.selection?.startLine && a?.selection?.endLine === file?.selection?.endLine) return;
    this.set({ activeFile: file });
  }

  /** Attach the file open in the editor, or just its selected lines. */
  async addActiveFile(): Promise<void> {
    const att = this.host.activeFileAttachment();
    if (!att) return this.notify('info', 'Open a file in the editor first.');
    if (att.kind === 'selection') return this.addAttachment(att);
    if (att.path) return this.addPaths([att.path]);
  }

  addAttachment(attachment: Attachment): void {
    if (isImageMime(attachment.mime) && !this.state.capabilities.images) {
      this.notify('warn', `${ENGINE_LABELS[this.state.engine]} does not accept images.`);
      return;
    }
    this.set({ attachments: [...this.state.attachments, { ...attachment, id: attachment.id || newId('att') }] });
  }

  /**
   * Add a condensed copy of another session to the next message, so a new chat can build on
   * an old one. Nothing is carried over unless the user asks for it here.
   */
  async attachSession(sessionId: string, engineId: EngineId = this.state.engine): Promise<void> {
    const engine = this.engines.get(engineId);
    if (!engine) return;
    if (engineId === this.state.engine && sessionId === this.state.sessionId) return this.notify('info', 'That is the session you are in: the model already has it.');
    // A session of another project is read where it is; it is not opened in this one.
    const elsewhere = this.otherProjectSession(engineId, sessionId);
    const info = elsewhere ?? [...this.state.sessions, ...this.state.otherSessions].find((x) => x.id === sessionId && x.engine === engineId);
    const messages = await this.guard('Could not read that session', () => (elsewhere && engine.peekMessages ? engine.peekMessages(elsewhere) : engine.getMessages(sessionId)));
    if (!messages) return;
    const title = info?.title ?? 'Earlier session';
    const digest = sessionDigest(title, ENGINE_LABELS[engineId], messages);
    if (digest.total === 0) return this.notify('warn', `"${title}" has no messages to carry over.`);
    this.addAttachment({ id: '', kind: 'file', name: `Session: ${title}`, mime: 'text/markdown', text: digest.text, size: digest.text.length });
    this.notify('info', `Added "${title}" as context for your next message${digest.included < digest.total ? ` (condensed: ${digest.included} of ${digest.total} messages)` : ''}.`);
  }

  /**
   * The buttons of the "Suggested next" card: start the task in a new session (same engine and
   * model, with a few lines about where it came from), send it here as the next message, or dismiss.
   */
  private async onSuggestion(id: string, action: 'new' | 'here' | 'dismiss'): Promise<void> {
    const task = this.state.suggestion;
    if (!task || task.id !== id) return;
    this.set({ suggestion: undefined });
    if (action === 'dismiss') return;
    if (action === 'here') return this.send(task.text);
    const turn = lastTurn(this.state.messages);
    const answer = turn ? ([...turn.replies].reverse().map(followUpText).find((t) => t.trim()) ?? '') : '';
    const title = this.state.sessions.find((s) => s.id === task.sessionId)?.title;
    const text = turn ? handoffMessage(task.text, { title, user: cleanMessageText(followUpText(turn.user)), answer }) : task.text;
    // Same engine and model; attachments waiting in the box are not carried over.
    await this.newSession();
    await this.send(text);
  }

  /** `/context`: choose a saved session, from any engine, to carry into this chat. */
  async pickSessionContext(query = ''): Promise<void> {
    await this.refreshOtherSessions().catch(() => undefined);
    const all = [...this.state.sessions, ...this.state.otherSessions].filter((x) => !(x.engine === this.state.engine && x.id === this.state.sessionId)).sort((a, b) => b.updatedAt - a.updatedAt);
    if (all.length === 0) return this.notify('info', 'There is no other saved session to bring in yet.');
    const q = query.toLowerCase();
    const matches = q ? all.filter((x) => x.title.toLowerCase().includes(q)) : [];
    const chosen = matches.length === 1 ? matches[0] : await this.host.pick(all.map((x) => ({ label: x.title, description: ENGINE_LABELS[x.engine], detail: new Date(x.updatedAt).toLocaleString(), value: x })), { title: 'OpenHub: Add a session as context', placeholder: 'A condensed copy is attached to your next message' });
    if (chosen) await this.attachSession(chosen.id, chosen.engine);
  }

  async pickFiles(): Promise<void> {
    const files = await this.host.pickFiles();
    if (files.length) await this.addPaths(files);
  }

  /* ---------------------------------------------------------------- send */

  async send(rawText: string, decisions?: SecretDecision[]): Promise<void> {
    // `!command` runs in the user's shell, at once, whatever the engine is doing; `\!` sends a plain "!".
    const command = shellCommand(rawText);
    if (command !== undefined) {
      void this.runShellCommand(command, rawText);
      return;
    }
    rawText = unescapeBang(rawText);
    // A message sent while a reply is being written (or while another one is on its way to the
    // engine) is not refused: it waits its turn and goes out when the chat is free.
    const slash = parseSlash(rawText.trim());
    if ((this.state.activity !== 'idle' || this.handing) && !(slash && isBuiltin(slash.name)) && this.host.workspaceTrusted()) {
      // The engine may have finished without saying so: ask before making the message wait.
      if (!this.handing) await this.reconcileActivity();
      if (this.state.activity !== 'idle' || this.handing) return this.schedule(rawText, Date.now(), decisions);
    }
    // The secret check: what the user chose on the card is applied; anything else found is masked.
    if (!(slash && isBuiltin(slash.name)) && this.host.workspaceTrusted()) rawText = await this.checkOutbound(rawText, decisions);
    const failed = await this.trySend(rawText);
    if (!failed) return;
    this.notify(failed.level, failed.text);
    // The message box was emptied when the message left it: give the text back instead of losing it.
    if (rawText.trim()) this.host.post({ type: 'insertText', text: rawText });
  }

  /* ------------------------------------------------------ secrets and vault */

  /** `opencodeHub.secrets.*` now. */
  private secretOptions(): ScanOptions & { check: boolean } {
    const list = (k: string) => (this.host.config<unknown>(k, []) as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0);
    return { check: this.host.config<boolean>('secrets.check', true) !== false, extraPatterns: Array.isArray(this.host.config<unknown>('secrets.extraPatterns', [])) ? list('secrets.extraPatterns') : [], ignore: Array.isArray(this.host.config<unknown>('secrets.ignore', [])) ? list('secrets.ignore') : [] };
  }

  /** A model of a provider that runs on this computer (a localhost address): its messages are not checked. */
  private isLocalModel(engine: EngineId, model: ModelRef | undefined, state: ViewState = this.state): boolean {
    if (!model || !state || engine !== state.engine) return false;
    return state.providers.find((p) => p.id === model.providerId)?.local === true;
  }

  private secretsView(state: ViewState = this.state): SecretsView {
    const o = this.secretOptions();
    const engine = this.engines.get(state.engine);
    return {
      check: o.check,
      extraPatterns: [...(o.extraPatterns ?? [])],
      ignore: [...(o.ignore ?? [])],
      local: this.isLocalModel(state.engine, state.model, state),
      save: engine?.vaultSupport?.() ?? { ok: true },
      saved: this.vault.view(),
      asks: [...this.vaultWaits.values()].map((w) => w.ask),
    };
  }

  /** The secret settings changed. */
  onSecretsConfigChanged(): void {
    this.set({ secrets: this.secretsView() });
  }

  /** The check of a message that is sent now: the card's choices applied, the rest masked, saved secrets made ready. */
  private async checkOutbound(text: string, decisions: SecretDecision[] | undefined): Promise<string> {
    const prepared = await this.checkPrepared(await this.gate.prepare(this.state.engine, this.state.model, text, this.state.attachments, decisions, { session: this.state.sessionId ? `${this.state.engine}:${this.state.sessionId}` : undefined }));
    if (prepared.attachments !== this.state.attachments) this.set({ attachments: prepared.attachments });
    return prepared.text;
  }

  /** Tell what the check did that the user did not choose; get the engine ready for a secret just saved. */
  private async checkPrepared<T extends { text: string; attachments: Attachment[]; saved: string[]; masked: { kind: string }[]; problems: string[] }>(p: T): Promise<T> {
    if (p.masked.length) {
      const kinds = [...new Set(p.masked.map((m) => m.kind))];
      this.notify('info', `Took ${p.masked.length === 1 ? `a ${kinds[0]}` : `${p.masked.length} secrets (${kinds.join(', ')})`} out of the message before it was sent. To let the agent use one, save it in Saved secrets (/ → Options).`);
    }
    if (p.problems.length) this.notify('warn', `Could not save: ${p.problems.join(' ')} It was masked instead.`);
    if (p.saved.length) {
      if (!this.state.sessionId) this.pendingBind.push(...p.saved);
      // opencode starts its tools with its server: it starts again (idle) so the agent has the tool.
      await this.engine.vaultChanged?.().catch((err) => this.host.log.warn(`Saved secrets: ${errorMessage(err)}`));
    }
    return p;
  }

  /** A call of the saved-secrets tool from any engine (through the local channel, or Direct BYOK and Copilot directly). */
  vaultCall(caller: VaultCaller, tool: VaultTool, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
    return this.vaultBroker.call(caller, tool, args, signal);
  }

  /** Show an approval card for an agent's request with a saved secret, and wait for the answer. */
  private askVault(ask: VaultAsk, detail: { before?: string; body?: string }, signal: AbortSignal): Promise<'once' | 'deny'> {
    return new Promise((resolve) => {
      const done = (a: 'once' | 'deny') => {
        if (!this.vaultWaits.delete(ask.id)) return;
        signal.removeEventListener('abort', onAbort);
        this.set({ secrets: this.secretsView() });
        resolve(a);
      };
      const onAbort = () => done('deny');
      if (signal.aborted) return resolve('deny');
      signal.addEventListener('abort', onAbort);
      this.vaultWaits.set(ask.id, { ask, ...detail, done });
      this.set({ secrets: this.secretsView() });
      void this.host.focusView?.().catch?.(() => undefined);
    });
  }

  private async answerVault(id: string, answer: 'once' | 'deny' | 'see'): Promise<void> {
    const wait = this.vaultWaits.get(id);
    if (!wait) return;
    if (answer !== 'see') return wait.done(answer === 'once' ? 'once' : 'deny');
    const { ask, before, body } = wait;
    if (!body) return this.notify('info', 'This request has no body to show.');
    const pretty = (t: string) => {
      try {
        return JSON.stringify(JSON.parse(t), null, 2);
      } catch {
        return t;
      }
    };
    if (before !== undefined) await this.host.openDiff({ content: pretty(before), label: `${ask.site}${ask.path} (now)` }, { content: pretty(body), label: `${ask.site}${ask.path} (after the ${ask.method})` }, `${ask.method} ${ask.site}${ask.path}`);
    else await this.host.openText(pretty(body));
  }

  /** The Saved secrets panel's buttons. Values are typed into VS Code's password boxes, never into the chat. */
  private async vaultAction(action: 'copy' | 'replace' | 'remove' | 'add', name: string | undefined): Promise<void> {
    if (action === 'add') return this.addSecret();
    const entry = name ? this.vault.get(name) : undefined;
    if (!entry) return this.notify('warn', `There is no saved secret called ${name ?? '(none)'}.`);
    if (action === 'remove') {
      await this.vault.remove(entry.name);
      this.vaultBroker.forget(entry.name);
      return this.notify('info', `Removed ${entry.name}. No agent can use it any more.`);
    }
    if (action === 'replace') {
      const value = await this.host.input({ title: `OpenHub: Replace ${entry.name}`, prompt: `The new value for ${entry.name} (only for ${entry.site}). It is stored encrypted by VS Code on this computer.`, password: true });
      if (!value) return;
      await this.vault.replace(entry.name, value);
      return this.notify('info', `Replaced the value of ${entry.name}.`);
    }
    // Copy: the webview asked first (board 2b). The clipboard is cleared after 30 s if it still holds the value.
    const value = await this.vault.value(entry.name);
    if (!value) return this.notify('warn', `The value of ${entry.name} could not be read.`);
    await this.host.copy(value);
    this.notify('info', `Copied ${entry.name}. The clipboard is cleared in 30 seconds.`);
    const timer = setTimeout(() => {
      void this.host
        .readClipboard()
        .then((now) => (now === value ? this.host.copy('') : undefined))
        .catch(() => undefined);
    }, this.clipboardClearMs);
    (timer as { unref?: () => void }).unref?.();
  }

  /** How long a copied secret stays on the clipboard (the tests shorten it). */
  clipboardClearMs = 30_000;

  /** Add secret…: name, site and value in VS Code's input boxes. */
  async addSecret(): Promise<void> {
    const name = await this.host.input({ title: 'OpenHub: Add a saved secret (1 of 3)', prompt: 'A name the agent uses for it: lowercase letters, digits and dashes (wiki-pat).', placeholder: 'wiki-pat' });
    if (!name) return;
    if (!NAME_RE.test(name) || this.vault.get(name)) return this.notify('warn', this.vault.get(name) ? `A secret called ${name} is saved already. Use Replace… on it.` : 'Use lowercase letters, digits and dashes for the name (up to 40).');
    const site = await this.host.input({ title: 'OpenHub: Add a saved secret (2 of 3)', prompt: 'The one https site it may be sent to (wiki.example.com). Agents cannot use it anywhere else.', placeholder: 'wiki.example.com' });
    if (!site) return;
    const problem = Vault.problem(name, site);
    if (problem) return this.notify('warn', problem);
    const value = await this.host.input({ title: `OpenHub: Add a saved secret (3 of 3)`, prompt: `The value of ${name}. It is stored encrypted by VS Code on this computer and never shown to agents.`, password: true });
    if (!value) return;
    const keep = await this.host.pick<'forever' | 'session'>([
      { label: 'Until I remove it', value: 'forever' },
      { label: 'This session', description: 'Removed when this window closes', value: 'session' },
    ], { title: `OpenHub: Keep ${name}` });
    if (!keep) return;
    try {
      await this.vault.save({ name, site, keep, session: this.state.sessionId ? `${this.state.engine}:${this.state.sessionId}` : undefined }, value);
      this.notify('info', `Saved ${name}. Agents can use it on ${site} with the openhub_request tool, without seeing it.`);
    } catch (err) {
      this.notify('warn', errorMessage(err));
    }
  }

  /** True while a message is on its way to the engine (starting it, creating the session) and the chat is not marked busy yet. */
  private handing = false;

  /** Send a message. Returns why it could not be handed to the engine, or undefined when it was. */
  private async trySend(rawText: string): Promise<{ level: 'warn' | 'error'; text: string } | undefined> {
    const text = rawText.trim();
    if (!text && this.state.attachments.length === 0) return undefined;
    const slash = parseSlash(text);
    if (slash && isBuiltin(slash.name)) {
      await this.runBuiltin(slash.name, slash.args);
      return undefined;
    }
    if (!this.host.workspaceTrusted()) return { level: 'warn', text: 'Chat is disabled in untrusted workspaces because agents can run tools here. Trust the workspace to continue.' };
    if (this.handing) return { level: 'warn', text: 'The previous message is still being sent. Try again in a moment.' };
    // Over the month's budget: the user says whether this one goes anyway.
    if (!(await this.workflow.budgetGate())) return { level: 'warn', text: 'Not sent: this month\'s budget is used up. Change the budget in Usage, or send anyway when asked.' };
    this.handing = true;
    try {
      return await this.handOver(text, slash);
    } finally {
      this.handing = false;
      // A message that was queued behind this one does not have to wait for a reply that never started.
      if (this.state.activity === 'idle' && this.state.scheduled.some((m) => m.sendAt <= Date.now() && !m.held && !m.problem)) this.debounce('sendLater', 500, () => void this.deliverDue());
    }
  }

  private async handOver(text: string, slash: ReturnType<typeof parseSlash>): Promise<{ level: 'warn' | 'error'; text: string } | undefined> {
    const engine = this.engine;
    if (engine.status().state !== 'ready') {
      const status = await engine.start();
      if (status.state !== 'ready') return { level: 'error', text: status.detail ?? `${ENGINE_LABELS[engine.id]} is not available.` };
      await this.activate();
    }
    if (this.state.activity !== 'idle') return { level: 'warn', text: 'Still working on the previous message. Stop it first (/stop), wait, or send this one later (the clock next to Send).' };
    if (engine.account && this.state.auth?.signedIn === false) {
      const account = engine.account;
      return { level: 'warn', text: account.mode() === 'apiKey' ? `Add an API key for ${ENGINE_LABELS[engine.id]} first, or sign in with your ${account.accountName} account (/login).` : `Sign in with your ${account.accountName} account first (/login).` };
    }
    if (!this.state.model) await this.refreshCatalog();
    if (!this.state.model) {
      return { level: 'warn', text: engine.id === 'direct' || engine.id === 'opencode' ? 'No model available. Use /providers to sign in with a subscription (or add an API key), then pick a model.' : 'No model available for this engine.' };
    }
    const fresh = !this.state.sessionId;
    const sessionId = await this.ensureSession(text);
    if (!sessionId) return { level: 'error', text: 'Could not create a session.' };
    if (this.pendingBind.length) void this.vault.bind(this.pendingBind.splice(0), `${engine.id}:${sessionId}`).catch(() => undefined);
    // Only a session that starts here, with this message, may be named automatically (once).
    const created = fresh ? this.state.sessions.find((s) => s.id === sessionId) : undefined;
    if (created) this.namer.watch(engine.id, created);
    const input: PromptInput = { text, attachments: this.state.attachments, model: this.state.model, agent: this.state.agent, effort: resolveEffort(this.state.effort, this.currentModel()) };
    // "Keep B's" of a comparison: the model reads the kept answer with this message.
    const kept = this.comparer.takeNote(engine.id, sessionId);
    if (kept) input.attachments = [...input.attachments, kept];
    // "Compare once": this message goes to a second model too, and the compare mode ends here.
    const compareWith = slash ? undefined : this.comparer.take();
    if (compareWith && this.comparer.kindFor(engine.id, this.state.agent, this.readOnlyMode(engine.id)) === 'agents') {
      // Both models work as agents, each in a worktree of its own; this conversation only shows the card.
      this.set({ attachments: [] });
      void this.comparer.startAgents(engine.id, sessionId, text, input, compareWith, this.state.messages);
      return undefined;
    }
    if (compareWith) this.comparer.startAnswers(engine.id, sessionId, text, input, compareWith, this.state.messages);
    this.stopRequested = false;
    this.set({ attachments: [], activity: 'busy', activityDetail: undefined, canRetry: false });
    // In flight until it ends: a reload in between leaves the mark behind (see `SessionMarks`).
    this.marks.turnStarted(engine.id, sessionId);
    this.git.turnStarted(engine.id, sessionId);
    this.lastEngineEvent = Date.now();
    this.watchActivity();
    // The workspace as it is before the agent starts: what this turn changes is compared with it.
    // When the user changed the agent's files since its last turn, the engine is told with the message.
    const edits = await this.changeTracker.begin(engine.id, sessionId, this.state.messages).catch(() => undefined);
    void this.changeTracker
      .beforeOf(engine.id, sessionId)
      ?.then((before) => before && this.marks.noteTurn(engine.id, sessionId, { before }))
      .catch(() => undefined);
    const sent: PromptInput = edits ? { ...input, attachments: [...input.attachments, edits] } : input;
    this.turnTimer.begin(engine.id, sessionId);
    try {
      const engineCommand = slash && this.state.commands.find((c) => c.name === slash.name && c.source !== 'builtin');
      if (slash && engineCommand) await engine.runCommand(sessionId, slash.name, slash.args, sent);
      else await engine.sendPrompt(sessionId, sent);
      this.workflow.noteSend(engine.id, sessionId);
      return undefined;
    } catch (err) {
      this.turnTimer.cancel();
      this.marks.turnEnded(engine.id, sessionId);
      this.set({ activity: 'idle', attachments: input.attachments });
      return { level: 'error', text: errorMessage(err) };
    }
  }

  /* ------------------------------------------------- how soon a reply starts */

  /** Measures every reply from handing the message over to its first text (see `turnTiming.ts`). */
  private turnTimer = new TurnTimer<EngineId>();

  /** Called for every event of the open session's engine while a reply is being measured. */
  private timeEvent(engineId: EngineId, event: EngineEvent): void {
    const timer = this.turnTimer;
    timer.event();
    let done: TurnTiming | undefined;
    if (event.type === 'session.status' && event.activity === 'idle') {
      done = timer.end(() => this.engines.get(engineId)?.turnNote?.(event.sessionId));
    } else if (event.type === 'part.updated' || event.type === 'part.delta') {
      // The user's own message arrives as parts too on some engines: only the reply counts.
      const messages = this.state.messages;
      let message: ChatMessage | undefined;
      for (let i = messages.length - 1; i >= 0 && !message; i--) if (messages[i].id === event.messageId) message = messages[i];
      if (message?.role !== 'assistant') return;
      const part = event.type === 'part.updated' ? event.part : message.parts.find((p) => p.id === event.partId);
      const text = part?.type === 'text' && (event.type === 'part.delta' ? !!event.delta : !!part.text);
      if (!text && part?.type !== 'reasoning' && part?.type !== 'tool') return;
      done = timer.output(text ? 'text' : 'other', () => this.engines.get(engineId)?.turnNote?.(event.sessionId));
    }
    if (done) this.host.log.info(timingLine(ENGINE_LABELS[engineId], done));
  }

  /* ------------------------------------------------- is it really still busy? */

  /** When the engine last said anything about the open session, and when it last reported its state. */
  private lastEngineEvent = 0;
  private lastStatusEvent = 0;
  /** After this much silence from the engine during a reply, it is asked whether it is still working (the tests shorten it). */
  activityCheckMs = 15_000;
  /** How soon after an error the engine is asked whether the reply is over (the tests shorten it). */
  errorCheckMs = 1_500;

  /**
   * "Working" on screen comes from the engine's events. When the event that ends a reply never
   * arrives (the engine refused the message outright, or the event stream dropped it), the chat
   * would stay busy for good: Enter would do nothing and Send would be a Stop button. So while
   * busy, an engine that has gone quiet is asked directly.
   */
  private watchActivity(): void {
    if (this.disposed || this.state.activity === 'idle') return;
    this.debounce('activity', this.activityCheckMs, () => {
      const quiet = Date.now() - this.lastEngineEvent >= this.activityCheckMs;
      void (quiet ? this.reconcileActivity() : Promise.resolve()).finally(() => this.watchActivity());
    });
  }

  /**
   * The session the engine has called idle while agents of its latest turn were still at work.
   *
   * An engine that runs agents in the background ends the reply that launched them and wakes
   * the model again when they report. Taken at its word, the chat would show a finished turn
   * ("Worked for 36s", with its footer) above agents that are still running, and open it up
   * again on every report. So the turn stays in progress until no agent of it runs and the
   * engine has had a moment to start the next reply, the user stops it, or nothing at all
   * has been heard from the session for `agentQuietMs`.
   */
  private waitingForAgents: string | undefined;
  agentReportMs = 1_500;
  agentQuietMs = 10 * MINUTE;

  /** @param force End the turn even if an agent still shows as running (stopped, or not heard from). */
  private endWaitingForAgents(force = false): void {
    const sessionId = this.waitingForAgents;
    if (!sessionId || sessionId !== this.state.sessionId || this.state.activity === 'idle') {
      this.waitingForAgents = undefined;
      if (this.state.agentsWaitingSince !== undefined) this.set({ agentsWaitingSince: undefined });
      return;
    }
    // Another agent was started in the meantime: the wait goes on.
    if (!force && agentsAtWork(this.state.messages)) return;
    this.onEngineEvent(this.state.engine, { type: 'session.status', sessionId, activity: 'idle', final: true });
  }

  /** What a session's turn has running in the background, as its engine knows it now (for a session that is opened in the middle of a wait). */
  private backgroundOf(engineId: EngineId, sessionId: string | undefined): BackgroundState {
    if (!sessionId) return NO_BACKGROUND;
    try {
      return this.engines.get(engineId)?.background?.(sessionId) ?? NO_BACKGROUND;
    } catch {
      return NO_BACKGROUND;
    }
  }

  /** "Stop this task" in the waiting strip's Details: the one task ends, the turn and its other tasks go on. */
  private async stopBackgroundTask(taskId: string): Promise<void> {
    const sessionId = this.state.sessionId;
    const task = this.state.background.tasks.find((t) => t.id === taskId);
    if (!sessionId || !task) return this.notify('info', 'That task has already finished.');
    const engine = this.engine;
    if (!task.canStop || !engine.stopBackgroundTask) return this.notify('warn', `${ENGINE_LABELS[engine.id]} cannot stop one background task by itself. Stop ends the turn and everything it runs.`);
    const stopped = await this.guard('Could not stop the task', () => engine.stopBackgroundTask!(sessionId, taskId));
    if (stopped === false) this.notify('warn', 'The task could not be stopped. It may have finished already.');
  }

  /** "Open full output": the file the engine writes the task's output to, else what it has of it. */
  private async openBackgroundOutput(taskId: string): Promise<void> {
    const sessionId = this.state.sessionId;
    const task = this.state.background.tasks.find((t) => t.id === taskId);
    if (!sessionId || !task) return this.notify('info', 'That task has already finished.');
    if (task.outputPath) return this.host.openFile(task.outputPath).catch((e) => this.notify('warn', errorMessage(e)));
    const engine = this.engine;
    const text = (await engine.backgroundOutput?.(sessionId, taskId).catch(() => undefined)) ?? task.output;
    if (!text?.trim()) return this.notify('info', 'The task has not printed anything yet.');
    await this.guard('Could not open the output', () => this.host.openText(text));
  }

  /** The activity as it is now (a property read the compiler does not narrow across an await). */
  private currentActivity(): ViewState['activity'] {
    return this.state.activity;
  }

  /** Ask the engine whether the open session is still working, and end the reply here if it is not. */
  private async reconcileActivity(): Promise<void> {
    const engine = this.engine;
    const sessionId = this.state.sessionId;
    if (!sessionId || this.state.activity === 'idle' || !engine.sessionActivity || engine.status().state !== 'ready') return;
    if (this.waitingForAgents === sessionId) {
      // The engine has said idle already. The agents are what is waited for: as long as they are heard from.
      if (Date.now() - this.lastEngineEvent >= this.agentQuietMs) this.endWaitingForAgents(true);
      return;
    }
    const asked = Date.now();
    const idle = async () => (await engine.sessionActivity!(sessionId).catch(() => undefined)) === 'idle';
    if (!(await idle())) return;
    // Twice, a moment apart: a reply that is just starting may not be on the engine's list yet.
    await new Promise((r) => setTimeout(r, Math.min(400, this.errorCheckMs)));
    if (this.disposed || !(await idle())) return;
    if (this.state.sessionId !== sessionId || this.engine !== engine || this.currentActivity() === 'idle' || this.lastStatusEvent > asked || this.handing) return;
    this.host.log.warn(`${ENGINE_LABELS[engine.id]} finished without saying so; the chat is free again.`);
    this.onEngineEvent(engine.id, { type: 'session.status', sessionId, activity: 'idle' });
  }

  /* ----------------------------------------------------------- send later */

  private scheduleTimer: ReturnType<typeof setTimeout> | undefined;
  private delivering = false;
  private disposed = false;
  /** How often a message whose time has come is tried again while the chat is not free (the tests shorten it). */
  scheduleRetryMs = 20_000;

  /** Scheduled messages of this workspace, from the last time VS Code ran. */
  private loadScheduled(): ScheduledMessage[] {
    const saved = this.host.state.get<ScheduledMessage[]>(SCHEDULE_KEY);
    if (!Array.isArray(saved)) return [];
    const now = Date.now();
    const sendMissed = this.host.config<boolean>('chat.sendLater.sendMissed', true) !== false;
    return saved
      .filter((m) => m && typeof m.id === 'string' && typeof m.text === 'string' && Number.isFinite(m.sendAt) && this.engines.has(m.engine))
      .map((m) => ({ ...m, attachments: Array.isArray(m.attachments) ? m.attachments : [], held: m.held || (!sendMissed && m.sendAt < now - 2 * MINUTE) || undefined }))
      .sort((a, b) => a.sendAt - b.sendAt);
  }

  private saveScheduled(list: ScheduledMessage[]): void {
    const scheduled = [...list].sort((a, b) => a.sendAt - b.sendAt || a.createdAt - b.createdAt);
    this.set({ scheduled });
    void Promise.resolve(this.host.state.update(SCHEDULE_KEY, scheduled)).catch((e) => this.host.log.warn(`Could not save scheduled messages: ${errorMessage(e)}`));
    this.armScheduler();
  }

  /** Wake up when the next message is due, or soon again while one is waiting for the chat to be free. */
  private armScheduler(): void {
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = undefined;
    if (this.disposed) return;
    const now = Date.now();
    const waiting = this.state.scheduled.filter((m) => !m.held && !m.problem);
    if (waiting.length === 0) return;
    const next = Math.min(...waiting.map((m) => m.sendAt));
    // setTimeout cannot wait longer than about 24 days; it simply arms itself again.
    const wait = next <= now ? this.scheduleRetryMs : Math.min(next - now, 2_000_000_000);
    this.scheduleTimer = setTimeout(() => void this.deliverDue(), wait);
  }

  /**
   * Schedule the message in the box (with its attachments, model, agent and effort) for `at`.
   * A time that is not in the future means "as soon as the chat is free": while a reply is
   * being written, that queues the message behind it.
   */
  async schedule(rawText: string, at: number, decisions?: SecretDecision[]): Promise<void> {
    let text = rawText.trim();
    if (!text && this.state.attachments.length === 0) return;
    if (!this.host.workspaceTrusted()) return this.notify('warn', 'Chat is disabled in untrusted workspaces. Trust the workspace to schedule messages.');
    const now = Date.now();
    if (!Number.isFinite(at)) return this.notify('warn', 'Pick a time to send the message.');
    if (at - now > MAX_AHEAD) return this.notify('warn', 'That is more than 60 days away. Pick a time closer to now.');
    if (this.state.scheduled.length >= MAX_SCHEDULED) return this.notify('warn', `There are already ${MAX_SCHEDULED} scheduled messages. Send or cancel some first.`);
    let attachments = this.state.attachments;
    const id = newId('later');
    // Checked now, when it is kept: no raw secret is written to disk ("send anyway" values wait in Secret Storage).
    ({ text, attachments } = await this.checkPrepared(await this.gate.prepare(this.state.engine, this.state.model, text, attachments, decisions, { store: id, session: this.state.sessionId ? `${this.state.engine}:${this.state.sessionId}` : undefined })));
    // Pasted content travels with the message; large pastes would bloat VS Code's own storage.
    const inline = attachments.reduce((n, a) => n + (a.dataUrl?.length ?? 0) + (a.path ? 0 : (a.text?.length ?? 0)), 0);
    if (inline > MAX_SCHEDULED_INLINE) return this.notify('warn', 'The pasted content is too large to keep for later (over 1 MB). Save it as a file and attach the file instead.');
    const session = this.state.sessions.find((s) => s.id === this.state.sessionId);
    const item: ScheduledMessage = {
      id,
      engine: this.state.engine,
      sessionId: this.state.sessionId,
      sessionTitle: session?.title,
      text,
      attachments,
      model: this.state.model,
      agent: this.state.agent,
      effort: this.state.effort,
      sendAt: Math.max(at, now),
      createdAt: now,
      ...(at <= now ? { queued: true } : {}),
    };
    const soon = at <= now;
    this.set({ attachments: [] });
    this.saveScheduled([...this.state.scheduled, item]);
    // A queued message shows up under Queued, over the message box: that says enough.
    if (!soon) this.notify('info', `Scheduled for ${whenLabel(item.sendAt, now)} (${untilLabel(item.sendAt, now)}). VS Code has to be open then.`);
    else if (this.state.activity === 'idle') this.notify('info', 'Sending it now.');
    if (soon) await this.deliverDue();
  }

  cancelScheduled(id: string): void {
    if (this.state.scheduled.some((m) => m.id === id)) this.saveScheduled(this.state.scheduled.filter((m) => m.id !== id));
    void this.gate.drop(id);
  }

  rescheduleScheduled(id: string, at: number): void {
    const now = Date.now();
    if (!Number.isFinite(at) || at - now > MAX_AHEAD) return this.notify('warn', 'Pick a time within the next 60 days.');
    if (!this.state.scheduled.some((m) => m.id === id)) return;
    this.saveScheduled(this.state.scheduled.map((m) => (m.id === id ? { ...m, sendAt: Math.max(at, now), held: undefined, problem: undefined, queued: at <= now || undefined, afterStop: undefined } : m)));
    if (at <= now) void this.deliverDue();
  }

  /** Send a scheduled message without waiting for its time (it still waits for a reply in progress). */
  async sendScheduledNow(id: string): Promise<void> {
    if (!this.state.scheduled.some((m) => m.id === id)) return;
    this.saveScheduled(this.state.scheduled.map((m) => (m.id === id ? { ...m, sendAt: Date.now(), held: undefined, problem: undefined, queued: true } : m)));
    await this.deliverDue();
  }

  /* ------------------------------------------------- the queue, and steering */

  /** Change a queued message's text in place. An empty text with nothing attached takes it off the queue. */
  async updateQueued(id: string, rawText: string): Promise<void> {
    const item = this.state.scheduled.find((m) => m.id === id);
    if (!item) return;
    // An edit has no card: a secret typed into it is masked.
    const text = (await this.checkPrepared(await this.gate.prepare(item.engine, item.model, rawText.trim(), [], undefined))).text;
    if (!text && item.attachments.length === 0) return this.cancelScheduled(id);
    this.saveScheduled(this.state.scheduled.map((m) => (m.id === id ? { ...m, text, problem: undefined } : m)));
  }

  /**
   * Put a queued message at `index` among the queued messages of its conversation. The order is
   * kept in their times (all in the past, so all due): the same times are handed out again in the new order.
   */
  moveQueued(id: string, index: number): void {
    const item = this.state.scheduled.find((m) => m.id === id);
    if (!item?.queued || !Number.isFinite(index)) return;
    const group = this.state.scheduled.filter((m) => m.queued && m.engine === item.engine && m.sessionId === item.sessionId).sort((a, b) => a.sendAt - b.sendAt || a.createdAt - b.createdAt);
    const from = group.findIndex((m) => m.id === id);
    const to = Math.max(0, Math.min(group.length - 1, Math.round(index)));
    if (from < 0 || from === to) return;
    const times = group.map((m) => m.sendAt);
    const order = [...group];
    order.splice(to, 0, ...order.splice(from, 1));
    // Equal times would leave the order to `createdAt`: make them distinct first.
    for (let i = 1; i < times.length; i++) if (times[i] <= times[i - 1]) times[i] = times[i - 1] + 1;
    const at = new Map(order.map((m, i) => [m.id, times[i]]));
    this.saveScheduled(this.state.scheduled.map((m) => (at.has(m.id) ? { ...m, sendAt: at.get(m.id)! } : m)));
  }

  /** Undo of Remove: the message comes back where it was. */
  restoreScheduled(raw: ScheduledMessage): void {
    if (!raw || typeof raw.id !== 'string' || typeof raw.text !== 'string' || !this.engines.has(raw.engine) || !Number.isFinite(raw.sendAt)) return;
    if (this.state.scheduled.some((m) => m.id === raw.id)) return;
    const item: ScheduledMessage = { ...raw, attachments: Array.isArray(raw.attachments) ? raw.attachments : [], afterStop: undefined };
    this.saveScheduled([...this.state.scheduled, item]);
    if (item.sendAt <= Date.now()) void this.deliverDue();
  }

  /** Engines for which "Stop and send" goes ahead without asking first. */
  setSteerNoAsk(engine: EngineId, on: boolean): void {
    const list = new Set(this.state.steerNoAsk);
    if (on) list.add(engine);
    else list.delete(engine);
    const steerNoAsk = [...list];
    this.set({ steerNoAsk });
    void Promise.resolve(this.host.state.update(STEER_NO_ASK_KEY, steerNoAsk)).catch(() => undefined);
  }

  /** Steering messages handed over and not read yet, with everything needed to queue them again. */
  private steerItems = new Map<string, ScheduledMessage>();

  /**
   * "Steer now" for the text in the message box (Ctrl+Enter during a reply). With `stop`, for
   * engines that cannot take a message mid-reply: the reply is stopped and the message goes first.
   */
  async steer(rawText: string, stop = false, decisions?: SecretDecision[]): Promise<void> {
    let text = unescapeBang(rawText).trim();
    if (!text && this.state.attachments.length === 0) return;
    if (this.state.activity === 'idle' && !this.handing) return this.send(rawText, decisions);
    const session = this.state.sessions.find((x) => x.id === this.state.sessionId);
    const now = Date.now();
    const id = newId('later');
    let attachments = this.state.attachments;
    ({ text, attachments } = await this.checkPrepared(await this.gate.prepare(this.state.engine, this.state.model, text, attachments, decisions, { store: id, session: this.state.sessionId ? `${this.state.engine}:${this.state.sessionId}` : undefined })));
    const item: ScheduledMessage = { id, engine: this.state.engine, sessionId: this.state.sessionId, sessionTitle: session?.title, text, attachments, model: this.state.model, agent: this.state.agent, effort: this.state.effort, sendAt: now, createdAt: now, queued: true };
    this.set({ attachments: [] });
    await this.steerItem(item, stop);
  }

  /** "Steer now" (or "Stop and send") on a queued message. */
  async steerQueued(id: string, stop = false): Promise<void> {
    const item = this.state.scheduled.find((m) => m.id === id);
    if (!item) return;
    await this.steerItem(item, stop);
  }

  private async steerItem(item: ScheduledMessage, stop: boolean): Promise<void> {
    const here = item.engine === this.state.engine && item.sessionId === this.state.sessionId;
    const sid = this.state.sessionId;
    const others = this.state.scheduled.filter((m) => m.id !== item.id);
    // Not this conversation's, or nothing to steer any more: it simply goes next.
    if (!here || !sid || this.state.activity === 'idle') {
      this.saveScheduled([...others, { ...item, queued: true, sendAt: this.frontOfQueue(item), held: undefined, problem: undefined }]);
      return void this.deliverDue();
    }
    if (!stop && this.engine.capabilities.steer && this.engine.steer) {
      const back = await this.gate.restore(item.id, item.text, item.attachments, true);
      const input = { id: item.id, text: back.text, attachments: back.attachments, model: this.state.model, agent: this.state.agent, effort: resolveEffort(this.state.effort, this.currentModel()) };
      this.saveScheduled(others);
      this.steerItems.set(item.id, item);
      this.set({ steering: [...this.state.steering, { id: item.id, sessionId: sid, text: item.text }] });
      let taken = false;
      try {
        taken = await this.engine.steer(sid, input);
      } catch (err) {
        this.host.log.warn(`Steer failed: ${errorMessage(err)}`);
      }
      if (taken) return;
      // The reply ended meanwhile (or the engine refused): the message goes first in the queue.
      this.unsteer([item.id], 'front');
      return;
    }
    // Stop and send: first in the queue, held for nothing, and the reply is stopped.
    this.saveScheduled([...others, { ...item, queued: true, afterStop: true, sendAt: this.frontOfQueue(item), held: undefined, problem: undefined }]);
    await this.abort();
  }

  /** A time that puts a queued message before every other queued one of its conversation. */
  private frontOfQueue(item: ScheduledMessage): number {
    const group = this.state.scheduled.filter((m) => m.id !== item.id && m.queued && m.engine === item.engine && m.sessionId === item.sessionId);
    const first = Math.min(Date.now(), ...group.map((m) => m.sendAt));
    return first - 1;
  }

  /** Steering messages that were not read go back to the queue (first) or are forgotten. */
  private unsteer(ids: string[], back: 'front' | 'drop'): void {
    const gone = new Set(ids);
    if (!this.state.steering.some((m) => gone.has(m.id))) return;
    this.set({ steering: this.state.steering.filter((m) => !gone.has(m.id)) });
    const items = ids.map((id) => this.steerItems.get(id)).filter((m): m is ScheduledMessage => !!m);
    for (const id of ids) this.steerItems.delete(id);
    if (back === 'drop' || items.length === 0) return;
    const first = Math.min(Date.now(), ...this.state.scheduled.filter((m) => m.queued).map((m) => m.sendAt)) - items.length;
    this.saveScheduled([...this.state.scheduled, ...items.map((m, i) => ({ ...m, queued: true, sendAt: first + i, held: undefined, problem: undefined }))]);
    this.notify('info', items.length === 1 ? 'The reply ended before the agent read your message, so it goes next.' : 'The reply ended before the agent read your messages, so they go next.');
    this.debounce('sendLater', 300, () => void this.deliverDue());
  }

  /**
   * A user message arrived in the open conversation: when it is a steering message (the engine
   * marked it, or it matches one handed over), it is labelled, and no longer waits.
   */
  private noteSteered(message: ChatMessage): void {
    if (message.role !== 'user' || message.sessionId !== this.state.sessionId) return;
    const text = message.parts.map((p) => (p.type === 'text' ? p.text : '')).join('').trim();
    const pending = this.state.steering.find((m) => m.sessionId === message.sessionId && (m.text === text || (!!m.text && text.startsWith(m.text))));
    if (!message.steered && !pending) return;
    if (pending) {
      this.steerItems.delete(pending.id);
      this.set({ steering: this.state.steering.filter((m) => m.id !== pending.id) });
    }
    if (this.state.steered.includes(message.id)) return;
    const steered = [...this.state.steered, message.id].slice(-STEERED_KEEP);
    this.set({ steered });
    const key = `${this.state.engine}|${message.sessionId}`;
    const all = { ...(this.host.state.get<Record<string, string[]>>(STEERED_KEY) ?? {}), [key]: steered };
    void Promise.resolve(this.host.state.update(STEERED_KEY, all)).catch(() => undefined);
  }

  /** The steering messages of a conversation, for the label on them. */
  private steeredOf(sessionId: string | undefined): string[] {
    if (!sessionId) return [];
    return this.host.state.get<Record<string, string[]>>(STEERED_KEY)?.[`${this.state.engine}|${sessionId}`] ?? [];
  }

  /** Put a scheduled message back into the message box, with its attachments, to change it. */
  editScheduled(id: string): void {
    const item = this.state.scheduled.find((m) => m.id === id);
    if (!item) return;
    this.saveScheduled(this.state.scheduled.filter((m) => m.id !== id));
    if (item.attachments.length) this.set({ attachments: [...this.state.attachments, ...item.attachments.filter((a) => !this.state.attachments.some((x) => x.id === a.id))] });
    this.host.post({ type: 'insertText', text: item.text });
  }

  /** Messages that are due right now stop waiting for the chat and wait for the user instead. */
  private holdDue(problem: string): void {
    const now = Date.now();
    // "Stop and send" stopped it so that this one goes: that one is not held.
    const hold = (m: ScheduledMessage) => m.sendAt <= now && !m.held && !m.problem && !m.afterStop;
    if (!this.state.scheduled.some(hold)) return;
    this.saveScheduled(this.state.scheduled.map((m) => (hold(m) ? { ...m, problem } : m)));
  }

  /**
   * Send what is due, one message at a time: each one opens its conversation and is sent
   * as if the user had pressed Send, so approvals and questions work as usual. While a
   * reply is being written nothing is sent; the end of that reply calls this again.
   */
  private async deliverDue(): Promise<void> {
    if (this.delivering || this.disposed) return;
    this.delivering = true;
    try {
      for (;;) {
        const now = Date.now();
        const next = this.state.scheduled.find((m) => m.sendAt <= now && !m.held && !m.problem);
        if (!next) return;
        const outcome = await this.deliver(next);
        // Sent: the chat is busy now, and the rest follows when it is free again.
        if (outcome !== 'failed') return;
      }
    } catch (err) {
      this.host.log.error(`Send later failed: ${errorMessage(err)}`);
    } finally {
      this.delivering = false;
      this.armScheduler();
    }
  }

  private async deliver(item: ScheduledMessage): Promise<'sent' | 'wait' | 'failed'> {
    if (!this.host.workspaceTrusted() || this.state.loading || this.state.activity !== 'idle' || this.handing) return 'wait';
    const fail = (problem: string): 'failed' => {
      this.saveScheduled(this.state.scheduled.some((m) => m.id === item.id) ? this.state.scheduled.map((m) => (m.id === item.id ? { ...m, problem } : m)) : [...this.state.scheduled, { ...item, problem }]);
      this.notify('warn', `A scheduled message could not be sent: ${problem} It is kept under Scheduled.`);
      return 'failed';
    };
    // What the user has in the message box right now stays theirs.
    const composing = this.state.attachments;
    if (item.engine !== this.state.engine) await this.setEngine(item.engine);
    const status = this.engine.status();
    if (this.state.engine !== item.engine || status.state !== 'ready') return fail(status.detail ?? `${ENGINE_LABELS[item.engine]} is not available.`);
    let note = '';
    if (item.sessionId && this.state.sessionId !== item.sessionId) {
      if (this.state.sessions.some((s) => s.id === item.sessionId)) await this.openSession(item.sessionId);
      else {
        await this.newSession();
        note = ' Its conversation no longer exists, so it started a new one.';
      }
    } else if (!item.sessionId && this.state.sessionId) {
      await this.newSession();
    }
    // The conversation it belongs to is still replying (it was started from another window, or by the engine).
    if (this.state.activity !== 'idle') return 'wait';
    if (item.model && findModel(this.state.providers, item.model) && (this.state.model?.providerId !== item.model.providerId || this.state.model?.modelId !== item.model.modelId)) await this.setModel(item.model);
    if (item.agent && item.agent !== this.state.agent && this.state.agents.some((a) => a.name === item.agent)) await this.setAgent(item.agent);
    if (item.effort !== this.state.effort && (!item.effort || this.currentModel()?.efforts?.some((e) => e.id === item.effort))) await this.setEffort(item.effort);
    // Off the list before it is sent, so nothing can send it twice.
    this.saveScheduled(this.state.scheduled.filter((m) => m.id !== item.id));
    // "Send anyway" values come back from Secret Storage only now.
    const back = await this.gate.restore(item.id, item.text, item.attachments);
    this.set({ attachments: back.attachments });
    const failed = await this.trySend(back.text);
    if (failed) {
      this.set({ attachments: composing });
      return fail(failed.text);
    }
    if (composing.length) this.set({ attachments: composing });
    this.notify('info', `Sent your scheduled message${item.sessionTitle && !note ? ` in "${item.sessionTitle}"` : ''}.${note}`);
    return 'sent';
  }

  async abort(): Promise<void> {
    if (!this.state.sessionId) return;
    if (this.state.activity !== 'idle') this.stopRequested = true;
    const waiting = this.waitingForAgents === this.state.sessionId;
    await this.guard('Could not stop', () => this.engine.abort(this.state.sessionId!));
    // Only agents were left of the turn, and the engine said idle long ago: it will not say it again.
    if (waiting) this.endWaitingForAgents(true);
  }

  /** Send the last user message again, after a reply that failed or was stopped. */
  async retry(): Promise<void> {
    if (this.state.activity !== 'idle') return;
    const lastUser = [...this.state.messages].reverse().find((m) => m.role === 'user');
    const text = lastUser?.parts.map((p) => (p.type === 'text' ? p.text : '')).join('').trim();
    if (!text) {
      this.notify('warn', 'There is no message to send again.');
      return;
    }
    await this.send(text);
  }

  /* ---------------------------------------------------------- ! commands */

  /** `!` commands still running, by card id. */
  private shells = new Map<string, { handle: ShellHandle; startedAt: number }>();
  /** What "Send to agent" adds for each finished command, by card id. */
  private shellSummaries = new Map<string, string>();
  /** Every command card of this window, so a session shows its cards again when it is opened again. */
  private shellCards = new Map<string, ChatMessage>();

  private shellCard(id: string): ChatMessage | undefined {
    return this.state.messages.find((m) => m.id === id && m.shell) ?? this.shellCards.get(id);
  }

  /** A session's messages with the command cards that were run in it, each where it was run. */
  private withShellCards(messages: ChatMessage[], sessionId: string): ChatMessage[] {
    const cards = [...this.shellCards.values()].filter((c) => c.sessionId === sessionId);
    if (cards.length === 0) return messages;
    const out = [...messages];
    for (const card of cards.sort((a, b) => a.createdAt - b.createdAt)) {
      const at = out.findIndex((m) => m.createdAt > card.createdAt);
      out.splice(at === -1 ? out.length : at, 0, card);
    }
    return out;
  }

  private updateShell(id: string, patch: Partial<ShellRun>): void {
    const old = this.shellCard(id);
    if (!old?.shell) return;
    const card: ChatMessage = { ...old, shell: { ...old.shell, ...patch }, completedAt: patch.endedAt ?? old.completedAt };
    this.shellCards.set(id, card);
    if (this.state.messages.some((m) => m.id === id)) this.set({ messages: this.state.messages.map((m) => (m.id === id ? card : m)) });
  }

  /**
   * Run what the user typed after `!` in their shell, in the project folder. It is not sent to
   * the model: a card in the chat shows it, and "Send to agent" hands the output over with the
   * next message.
   */
  private async runShellCommand(command: string, rawText: string): Promise<void> {
    if (!this.host.workspaceTrusted()) {
      this.notify('warn', '! commands are off in untrusted workspaces. Trust the workspace to run them.');
      this.host.post({ type: 'insertText', text: rawText });
      return;
    }
    const cwd = this.host.cwd();
    if (!cwd) {
      this.notify('warn', 'Open a folder first: ! commands run in the project folder.');
      this.host.post({ type: 'insertText', text: rawText });
      return;
    }
    const now = Date.now();
    const id = newId('local_shell');
    const run: ShellRun = { id, command, cwd, status: 'running', startedAt: now, lines: 0, preview: [], tokens: 0 };
    const card: ChatMessage = { id, sessionId: this.state.sessionId ?? 'local', role: 'assistant', createdAt: now, parts: [], shell: run };
    this.shellCards.set(id, card);
    this.set({ messages: [...this.state.messages, card] });
    const handle = runShell({
      command,
      cwd,
      shell: this.host.shellPath(),
      everyMs: 200,
      onOutput: (output) => {
        // While it runs, the card shows the latest lines: cleaning all of a long output every tick would cost too much.
        const tail = cleanOutput(output.slice(-20_000));
        this.updateShell(id, { lines: (output.match(/\n/g)?.length ?? 0) + (output.endsWith('\n') ? 0 : 1), preview: tail.slice(-PREVIEW_LINES).map((text) => ({ text, kind: 'line' as const })) });
      },
    });
    this.shells.set(id, { handle, startedAt: now });
    void this.awakeTick();
    const res = await handle.done;
    this.shells.delete(id);
    const ended = Date.now();
    const lines = cleanOutput(res.output);
    const status: ShellRun['status'] = res.stopped ? 'stopped' : res.code === 0 ? 'done' : 'failed';
    const summary = shellSummary({ command, cwd, exitCode: res.code ?? undefined, status, ms: ended - now, lines, logPath: res.logPath });
    this.shellSummaries.set(id, summary);
    this.updateShell(id, { status, exitCode: res.code ?? undefined, endedAt: ended, lines: lines.length, preview: previewLines(lines), logPath: res.logPath, tokens: roughTokens(summary) });
    void this.awakeTick();
  }

  /** "Send to agent": the command's output (shortened when long) goes with the next message, as an attachment. */
  private shellToAgent(id: string): void {
    const run = this.shellCard(id)?.shell;
    const summary = this.shellSummaries.get(id);
    if (!run || !summary) return this.notify('warn', run?.status === 'running' ? 'The command is still running. Send its output once it has finished.' : 'That command\'s output is no longer here. Run it again.');
    const name = `! ${run.command.length > 40 ? `${run.command.slice(0, 39)}…` : run.command} (output)`;
    if (!this.state.attachments.some((a) => a.name === name && a.text === summary)) {
      this.set({ attachments: [...this.state.attachments, { id: newId('att'), kind: 'selection', name, mime: 'text/plain', text: summary, size: summary.length }] });
    }
    this.updateShell(id, { sent: true });
    this.host.post({ type: 'focusInput' });
  }

  /* -------------------------------------------------------- side questions */

  private asides = new Map<number, AbortController>();

  /**
   * A side question: answered from the conversation without becoming part of it. Engines that
   * can branch the session (`askAside`) answer from it; the others get a copy of the
   * conversation with the question, as a request of its own (`suggestTitle` with room to answer).
   */
  private async askAside(requestId: number, text: string, quote: string | undefined): Promise<void> {
    const engine = this.engine;
    const sessionId = this.state.sessionId;
    const reply = (answer: Omit<Extract<HostToWebview, { type: 'asideAnswer' }>, 'type' | 'requestId'>) => this.host.post({ type: 'asideAnswer', requestId, ...answer });
    if (!text.trim()) return reply({ error: 'Type a question first.', branched: false });
    if (!sessionId || !this.state.messages.some((m) => !m.id.startsWith('local_'))) return reply({ error: 'There is no conversation to ask about yet. Send a message first.', branched: false });
    if (!this.host.workspaceTrusted()) return reply({ error: 'Chat is disabled in untrusted workspaces. Trust the workspace to continue.', branched: false });
    // The question goes through the same last check as everything else (the engine is guarded); say so here.
    const o = this.secretOptions();
    if (o.check && !this.isLocalModel(this.state.engine, this.state.model) && scanSecrets(`${text}\n${quote ?? ''}`, o).length) this.notify('info', 'A secret in your side question was masked before it was asked.');
    const abort = new AbortController();
    this.asides.set(requestId, abort);
    const model = this.state.model;
    const transcript = asideWithTranscript(this.state.messages, text, quote);
    try {
      let answer = engine.askAside ? await engine.askAside(sessionId, { model, text: asideRequest(text, quote), transcript }, abort.signal) : undefined;
      if (!answer && !abort.signal.aborted) {
        if (!engine.suggestTitle) throw new Error(`${ENGINE_LABELS[engine.id]} cannot answer side questions.`);
        const t = await engine.suggestTitle(sessionId, { model, text: transcript, maxTokens: 2048 }, abort.signal);
        answer = t && { ...t, branched: false };
      }
      if (abort.signal.aborted) return;
      if (!answer?.text.trim()) throw new Error('The model sent no answer. Try again, or ask it in the chat.');
      const used = answer.model ?? model;
      if (answer.usage && used) this.ledger.record({ engine: engine.id, sessionId, messageId: `aside_${newId('q')}`, model: used, usage: answer.usage, sessionTitle: this.state.sessions.find((x) => x.id === sessionId)?.title });
      const u = answer.usage;
      const name = used ? (this.state.providers.flatMap((p) => p.models).find((m) => m.providerId === used.providerId && m.modelId === used.modelId)?.name ?? used.modelId) : undefined;
      reply({ text: answer.text.trim(), model: name, cost: u?.cost || undefined, tokens: u ? u.input + u.output + u.cacheRead + u.cacheWrite : undefined, branched: answer.branched });
    } catch (err) {
      if (!abort.signal.aborted) reply({ error: withoutStack(errorMessage(err)), branched: false });
    } finally {
      this.asides.delete(requestId);
    }
  }

  /* ------------------------------------------------------------ keep awake */

  private readonly awake: KeepAwake;
  /** Checks run one after another, so two never start the system's tool twice. */
  private awakeChain: Promise<void> = Promise.resolve();
  private awakeTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the open session's reply started, while it runs. */
  private busySince: number | undefined;
  /** When the current stretch of holding began. */
  private awakeFrom: number | undefined;
  /** The time limit ended this stretch; nothing is held again until the work is over. */
  private awakeGaveUp = false;
  private battery: { at: number; on: boolean | undefined } | undefined;
  /** How often the work is looked at again while something runs (the tests shorten it). */
  awakeCheckMs = 15_000;

  private awakeSetting(): AwakeState {
    return { mode: awakeMode(this.host.config<string>('keepAwake.mode', 'agents')), hours: awakeHours(this.host.config<number>('keepAwake.hours', 3)), screen: this.host.config<boolean>('keepAwake.screen', false) === true, holding: false };
  }

  private async setKeepAwake(msg: { mode?: AwakeMode; hours?: number; screen?: boolean }): Promise<void> {
    const next = { ...this.state.keepAwake };
    if (msg.mode !== undefined) next.mode = awakeMode(msg.mode);
    if (msg.hours !== undefined) next.hours = awakeHours(msg.hours);
    if (msg.screen !== undefined) next.screen = msg.screen === true;
    this.set({ keepAwake: next });
    await Promise.all([
      msg.mode !== undefined ? this.host.updateConfig('keepAwake.mode', next.mode) : undefined,
      msg.hours !== undefined ? this.host.updateConfig('keepAwake.hours', next.hours) : undefined,
      msg.screen !== undefined ? this.host.updateConfig('keepAwake.screen', next.screen) : undefined,
    ]).catch((err) => this.host.log.warn(`Could not save the keep-awake setting: ${errorMessage(err)}`));
    await this.awakeTick();
  }

  /**
   * Hold the computer awake while the work going on calls for it (see `awakeWanted`), and let
   * go as soon as it does not, when the time limit is reached, or when it runs on battery.
   */
  private awakeTick(): Promise<void> {
    this.awakeChain = this.awakeChain.then(() => this.awakeCheck()).catch((err) => this.host.log.warn(`Keep awake: ${errorMessage(err)}`));
    return this.awakeChain;
  }

  private async awakeCheck(): Promise<void> {
    if (this.disposed) return;
    if (this.awakeTimer) clearTimeout(this.awakeTimer);
    this.awakeTimer = undefined;
    const now = Date.now();
    const commandSince = [...this.shells.values()].reduce<number | undefined>((min, r) => (min === undefined || r.startedAt < min ? r.startedAt : min), undefined);
    const work = { busySince: this.busySince, agents: this.state.activity === 'idle' ? 0 : agentsRunning(this.state.messages), commands: this.shells.size, commandSince, now };
    const setting = this.state.keepAwake;
    const running = work.busySince !== undefined || work.commands > 0;
    let holding = false;
    let note: string | undefined;
    if (!running) this.awakeGaveUp = false;
    if (awakeWanted(setting.mode, work)) {
      this.awakeFrom ??= now;
      if (this.awakeGaveUp || now - this.awakeFrom >= setting.hours * 3600_000) {
        this.awakeGaveUp = true;
        note = `Stopped keeping the computer awake after ${setting.hours} ${setting.hours === 1 ? 'hour' : 'hours'} (the limit in the "/" menu).`;
      } else if (!this.awake.supported) {
        note = 'Keeping the computer awake is not possible on this system.';
      } else {
        if (!this.battery || now - this.battery.at > 5 * 60_000) this.battery = { at: now, on: await onBattery(this.awake.platformId) };
        if (this.battery.on) note = 'On battery, so the computer may sleep. Plug it in to keep it awake.';
        else {
          holding = await this.awake.hold(setting.screen);
          if (!holding) note = 'Could not keep the computer awake: the system tool for it did not start. See the OpenHub output for details.';
        }
      }
    }
    if (!holding) {
      this.awake.release();
      if (!awakeWanted(setting.mode, work)) this.awakeFrom = undefined;
    }
    if (this.disposed) return this.awake.release();
    if (holding !== this.state.keepAwake.holding || note !== this.state.keepAwake.note) this.set({ keepAwake: { ...this.state.keepAwake, holding, note } });
    this.host.awakeStatus(holding ? awakeLabel(work) : undefined, holding ? `OpenHub is keeping this computer from sleeping while ${work.agents > 0 ? 'agents work' : work.commands > 0 && work.busySince === undefined ? 'a command runs' : 'a reply runs'}${setting.screen ? ', with the screen on' : ''}. Change it in the "/" menu, Keep computer awake.` : undefined);
    if (running) this.awakeTimer = setTimeout(() => void this.awakeTick(), this.awakeCheckMs);
  }

  private localMessage(markdown: string): void {
    const now = Date.now();
    const message: ChatMessage = { id: newId('local_msg'), sessionId: this.state.sessionId ?? 'local', role: 'assistant', createdAt: now, completedAt: now, parts: [{ id: newId('prt'), type: 'text', text: markdown }] };
    this.set({ messages: [...this.state.messages, message] });
  }

  private async runBuiltin(name: string, args: string): Promise<void> {
    const engine = this.engine;
    const caps = engine.capabilities;
    const unsupported = () => this.notify('warn', `/${name} is not supported by the ${ENGINE_LABELS[engine.id]} engine.`);
    const needSession = (): string | undefined => {
      if (!this.state.sessionId) this.notify('warn', `/${name} needs an active session.`);
      return this.state.sessionId;
    };
    switch (name) {
      case 'new':
      case 'clear':
        return this.newSession();
      case 'sessions':
        return this.openPanel('sessions');
      case 'mcp':
        void this.refreshMcp();
        return this.openPanel('mcp');
      case 'usage':
        this.pushUsage();
        return this.openPanel('usage');
      case 'goal':
        return this.workflow.goalCommand(args);
      case 'bookmarks':
        return this.openPanel('bookmarks');
      case 'help':
        return this.localMessage(helpMarkdown(this.state.commands));
      case 'doctor':
        return this.doctor();
      case 'feedback': {
        const first = args.split(/\s+/, 1)[0]?.toLowerCase() ?? '';
        if (first === 'link' && args.trim().toLowerCase() === 'link') return this.copyFeedbackLink();
        const kind = first === 'bug' || first === 'idea' || first === 'other' ? first : undefined;
        return this.openFeedback(kind, kind ? args.slice(first.length).trim() : args);
      }
      case 'stop':
        return this.abort();
      case 'later': {
        if (!args) {
          const n = this.state.scheduled.length;
          return this.notify('info', `${n ? `${n} scheduled ${n === 1 ? 'message' : 'messages'}, listed above the message box. ` : ''}Send a message later with /later <when> <message>, for example: /later 30m run the tests · /later 14:30 … · /later tomorrow 9am … · /later next … (after this reply).`);
        }
        const when = parseWhen(args, Date.now());
        if ('error' in when) return this.notify('warn', when.error);
        if (!when.text && this.state.attachments.length === 0) return this.notify('warn', 'Add the message after the time, for example: /later 30m run the tests');
        return this.schedule(when.text, when.at);
      }
      case 'preview':
        if (!args) return this.notify('info', 'Ask for a visual answer with /preview <request>, for example: /preview a chart of the test durations in this repo. The reply is drawn in the chat: HTML, CSS, tables and inline SVG, without scripts or anything from the network.');
        return this.send(previewPrompt(args));
      case 'attach':
        return this.pickFiles();
      case 'context':
        return this.pickSessionContext(args);
      case 'providers':
        return this.manageProviders();
      case 'login':
        return this.accountMenu();
      case 'auto':
        return this.setApprovals(args.toLowerCase() === 'off' ? 'ask' : 'auto');
      case 'ask':
        return this.setApprovals('ask');
      case 'model': {
        if (!args) return this.openPanel('models');
        const q = args.toLowerCase();
        const all = this.state.providers.flatMap((p) => p.models);
        const match = all.find((m) => m.modelId.toLowerCase() === q || `${m.providerId}/${m.modelId}`.toLowerCase() === q) ?? all.find((m) => m.modelId.toLowerCase().includes(q) || m.name.toLowerCase().includes(q));
        if (!match) return this.notify('warn', `No model matches "${args}".`);
        await this.setModel({ providerId: match.providerId, modelId: match.modelId });
        return this.notify('info', `Model: ${match.name}`);
      }
      case 'effort': {
        const model = this.currentModel();
        const levels = model?.efforts ?? [];
        if (levels.length === 0) return this.notify('info', model?.effortNote ?? NO_EFFORT);
        const names = levels.map((e) => effortLabel(e.id).toLowerCase()).join(', ');
        const current = this.state.effort ? effortLabel(this.state.effort) : `default${model?.defaultEffort ? ` (${effortLabel(model.defaultEffort)})` : ''}`;
        if (!args) return this.notify('info', `Effort for ${model!.name}: ${current}. Levels: ${names}. Set one with /effort <level>; /effort default goes back to the model's own.`);
        if (/^(default|auto|reset)$/i.test(args)) {
          await this.setEffort(undefined);
          return this.notify('info', `Effort: the model's default${model?.defaultEffort ? ` (${effortLabel(model.defaultEffort)})` : ''}.`);
        }
        const match = matchEffort(args, levels);
        if (!match) return this.notify('warn', `${model!.name} has no "${args}" effort level. It has: ${names}.`);
        await this.setEffort(match.id);
        return this.notify('info', `Effort: ${effortLabel(match.id)}${isCostlyEffort(match.id) ? '. This level uses your limits much faster.' : ''}`);
      }
      case 'agent': {
        if (!caps.agents || this.state.agents.length === 0) return unsupported();
        const match = args ? this.state.agents.find((a) => a.name.toLowerCase() === args.toLowerCase()) : await this.host.pick(this.state.agents.map((a) => ({ label: a.name, detail: a.description, value: a })), { title: 'OpenHub: Select Agent' });
        if (!match) return args ? this.notify('warn', `No agent named "${args}".`) : undefined;
        await this.setAgent(match.name);
        return this.notify('info', `Agent: ${match.name}`);
      }
      case 'engine': {
        if (!args) return this.pickEngine();
        const q = args.toLowerCase();
        const id = (Object.keys(ENGINE_LABELS) as EngineId[]).find((e) => e === q || ENGINE_LABELS[e].toLowerCase().includes(q) || (q === 'byok' && e === 'direct') || (q === 'copilot' && e === 'vscode-lm') || (q === 'claude' && e === 'claude-code') || (q === 'chatgpt' && e === 'codex'));
        return id ? this.setEngine(id) : this.notify('warn', `Unknown engine "${args}".`);
      }
      case 'avatar': {
        const a = args.toLowerCase();
        if (a === 'buddy' || a === 'dots' || a === 'bot' || a === 'orb') return this.setAvatar({ enabled: true, style: avatarStyle(a) });
        return this.setAvatar({ enabled: a === 'on' ? true : a === 'off' ? false : !this.state.avatar.enabled });
      }
      case 'move': {
        const a = args.toLowerCase();
        const to = a === 'left' || a === 'right' || a === 'editor' ? a : await this.host.pick([{ label: 'Right side bar', detail: 'Next to the editor, like other chat views', value: 'right' as const }, { label: 'Left side bar', value: 'left' as const }, { label: 'Editor tab', detail: 'A full-size chat you can split or move to its own window', value: 'editor' as const }], { title: 'OpenHub: Where should the chat live?' });
        if (to) await this.guard('Could not move the chat', () => this.host.moveView(to));
        return;
      }
      case 'zoom': {
        const a = args.toLowerCase().replace('%', '');
        if (a === 'in' || a === '+') return this.zoom(0.1);
        if (a === 'out' || a === '-') return this.zoom(-0.1);
        const n = Number(a);
        // 10 and above is a percentage ("/zoom 125"); smaller numbers are a multiplier ("/zoom 1.25").
        return this.setZoom(a === '' || a === 'reset' || !Number.isFinite(n) ? 1 : n >= 10 ? n / 100 : n);
      }
      case 'rename': {
        const id = needSession();
        if (!id) return;
        const title = args || (await this.host.input({ title: 'Rename session', value: this.state.sessions.find((s) => s.id === id)?.title }));
        if (title) {
          // The user's name stands: the session is never named automatically after this.
          this.namer.userRenamed(engine.id, id);
          await this.guard('Could not rename', () => engine.renameSession(id, title));
        }
        return;
      }
      case 'export':
        return this.exportSession();
      case 'compact': {
        const id = needSession();
        if (!id) return;
        if (!caps.compact || !engine.compactSession) return unsupported();
        const compacted = await this.guard('Could not compact', () => engine.compactSession!(id, this.state.model).then(() => true));
        if (compacted) this.cue('compact');
        return;
      }
      case 'undo':
      case 'redo': {
        const id = needSession();
        if (!id) return;
        const fn = name === 'undo' ? engine.undo : engine.redo;
        if (!caps.undo || !fn) return unsupported();
        await this.guard(`Could not ${name}`, () => fn.call(engine, id));
        await this.openSession(id);
        return;
      }
      case 'share':
      case 'unshare': {
        const id = needSession();
        if (!id) return;
        if (!caps.share || !engine.shareSession) return unsupported();
        const session = await this.guard(`Could not ${name}`, () => engine.shareSession!(id, name === 'share'));
        if (session?.shareUrl) {
          await this.host.copy(session.shareUrl);
          this.localMessage(`Share link copied to the clipboard: ${session.shareUrl}`);
        } else if (session) this.notify('info', 'Share link removed.');
        return;
      }
      case 'fork': {
        const id = needSession();
        if (!id) return;
        if (!caps.fork || !engine.forkSession) return unsupported();
        const forked = await this.guard('Could not fork', () => engine.forkSession!(id));
        if (forked) {
          await this.refreshSessions();
          await this.openSession(forked.id);
        }
        return;
      }
      default:
        return;
    }
  }

  private async exportSession(): Promise<void> {
    const session = this.state.sessions.find((s) => s.id === this.state.sessionId);
    if (!session) return this.notify('warn', '/export needs an active session.');
    const lines = [`# ${session.title}`, '', `_${ENGINE_LABELS[session.engine]} · ${new Date(session.createdAt).toISOString()}_`, ''];
    for (const m of this.state.messages) {
      if (m.id.startsWith('local_')) continue;
      lines.push(`## ${m.role === 'user' ? 'User' : `Assistant${m.model ? ` (${m.model.providerId}/${m.model.modelId})` : ''}`}`, '');
      for (const p of m.parts) {
        if (p.type === 'text') lines.push(p.text, '');
        else if (p.type === 'tool') lines.push(`> **${p.tool}**${p.title ? ` — ${p.title}` : ''} _(${p.status})_`, '');
        else if (p.type === 'file') lines.push(`> Attached: ${p.filename}`, '');
      }
      if (m.usage) lines.push(`_Tokens: ${m.usage.input} in · ${m.usage.output} out${m.usage.cost ? ` · $${m.usage.cost.toFixed(4)}` : ''}_`, '');
    }
    await this.host.saveText(`${session.title.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'session'}.md`, lines.join('\n'));
  }

  /** Change the chat's text size by a step (0.1 = 10 %). */
  zoom(delta: number): Promise<void> {
    return this.setZoom(this.state.zoom + delta);
  }

  async setZoom(value: number): Promise<void> {
    const zoom = clampZoom(value);
    this.set({ zoom });
    await this.host.updateConfig('chat.zoom', zoom);
  }

  async setAvatar(patch: { enabled?: boolean; style?: AvatarStyle; moves?: MovesSetting }): Promise<void> {
    const clean = { enabled: patch.enabled, style: patch.style, moves: patch.moves === undefined ? undefined : movesSetting(patch.moves) };
    const avatar = { ...this.state.avatar, ...Object.fromEntries(Object.entries(clean).filter(([, v]) => v !== undefined)) };
    this.set({ avatar });
    if (clean.enabled !== undefined) await this.host.updateConfig('avatar.enabled', avatar.enabled);
    if (clean.style !== undefined) await this.host.updateConfig('avatar.style', avatar.style);
    if (clean.moves !== undefined) await this.host.updateConfig('avatar.moves', avatar.moves);
  }

  /** The companion's settings: on or off, its style, and which of Agent Smith's moves he plays. */
  private avatarSetting(): ViewState['avatar'] {
    return { enabled: this.host.config<boolean>('avatar.enabled', true), style: avatarStyle(this.host.config<string>('avatar.style', 'buddy')), moves: movesSetting(this.host.config<string>('avatar.moves', 'all')) };
  }

  /** Tells the companion about something the rest of the state does not show (a rewind or fork, a compaction). */
  private cue(kind: 'rewind' | 'compact'): void {
    this.set({ companionCue: { kind, nonce: (this.state.companionCue?.nonce ?? 0) + 1 } });
  }

  /** The user trusted the workspace: engines may start now. */
  async onTrustChanged(): Promise<void> {
    this.set({ trusted: this.host.workspaceTrusted() });
    await this.activate();
  }

  /** Settings changed outside the chat view. */
  /** The notification settings changed (in the chat's panel or in VS Code's settings). */
  onNotifyConfigChanged(): void {
    this.set({ notify: readNotify(this.host) });
    this.attentionChanged();
  }

  onConfigChanged(providersChanged = true): void {
    this.set({ avatar: this.avatarSetting(), zoom: clampZoom(this.host.config<number>('chat.zoom', 1)), htmlPreview: this.host.config<boolean>('chat.htmlPreview', true) !== false, providerColors: this.host.config<boolean>('chat.providerColors', true) !== false, changesCardOpen: this.host.config<boolean>('changes.cardStartsOpen', false) === true, trusted: this.host.workspaceTrusted(), approvals: approvalMode(this.host.config<string>('approvals', 'ask')), keepAwake: { ...this.state.keepAwake, ...this.awakeSetting() } });
    void this.awakeTick();
    if (providersChanged && (this.state.engine === 'direct' || this.state.engine === 'vscode-lm')) this.debounce('config', 400, () => void this.restartEngine());
  }

  /** The dictation shortcut from VS Code's keybinding (or the command palette): the webview decides tap or hold. */
  dictateKey(): void {
    this.host.post({ type: 'dictateKey' });
  }

  showPanel(name: 'mcp' | 'usage' | 'sessions' | 'models' | 'feedback' | 'notifications' | 'changes' | 'secrets' | 'protected' | 'dictation'): void {
    if (name === 'dictation') void this.dictation.check();
    if (name === 'feedback') return this.openFeedback();
    if (name === 'mcp') void this.refreshMcp();
    if (name === 'usage') this.pushUsage();
    this.openPanel(name);
  }

  /* ------------------------------------------------- feedback & diagnostics */

  /** Versions, platform and engine states: what a report needs, with nothing personal in it. */
  diagnostics(): string {
    const s = this.state;
    return diagnosticsMarkdown({
      env: this.host.environment(),
      engine: s.engine,
      engines: [...this.engines.values()].map((e) => e.status()),
      model: s.model,
      approvals: s.approvals,
      avatar: { ...s.avatar, renderer: this.avatarRenderer },
      trusted: s.trusted,
    });
  }

  /** Show the feedback form, optionally started with a kind and some text. */
  openFeedback(kind?: FeedbackKind, text?: string): void {
    this.set({ diagnostics: this.diagnostics(), feedbackDraft: kind || text ? { kind: kind ?? 'bug', text: text ?? '' } : undefined });
    this.openPanel('feedback');
  }

  /**
   * Open a pre-filled issue on GitHub in the user's browser. They review it there and press
   * Submit themselves; the extension sends nothing on its own.
   */
  async submitFeedback(input: { kind: FeedbackKind; title: string; description: string; includeDiagnostics: boolean; copyLink?: boolean }): Promise<void> {
    const slug = this.host.repository();
    if (!slug) return this.notify('error', 'This build does not say where its GitHub repository is, so feedback cannot be opened.');
    const description = input.description.trim();
    if (!description && !input.title.trim()) return this.notify('warn', 'Write a few words first.');
    const url = buildIssueUrl(slug, { kind: feedbackKind(input.kind), title: input.title, description, diagnostics: input.includeDiagnostics ? this.diagnostics() : '' });
    this.lastFeedbackUrl = url;
    this.set({ feedbackDraft: undefined });
    if (input.copyLink) return this.copyFeedbackLink();
    if ((await this.guard('Could not open GitHub', () => this.host.openExternal(url).then(() => true))) !== true) return;
    // A card that stays in the chat: GitHub's own error says nothing about why it refused.
    this.localMessage(
      [
        '**Your feedback is open on GitHub.** Review it there and press **Create**.',
        '',
        `If GitHub answers *Unable to create issue*, that browser is signed in with a company-managed GitHub account (the page says "Users managed by …"). GitHub does not let those accounts post outside their company. Use a personal GitHub account instead: \`/feedback link\` copies the pre-filled link, to paste into a private window or another browser. Or [open it again](${url}).`,
      ].join('\n'),
    );
  }

  /** Copy the link of the last feedback, to open where another GitHub account is signed in. */
  private async copyFeedbackLink(): Promise<void> {
    if (!this.lastFeedbackUrl) return this.notify('info', 'There is no feedback link yet. Type /feedback and fill in the form first.');
    await this.host.copy(this.lastFeedbackUrl);
    this.notify('info', 'Link copied. Paste it into a browser or private window where you are signed in to GitHub with a personal account.');
  }


  /** How soon the latest replies started, per engine that has answered in this window. */
  private replyStartLines(): string[] {
    const lines: string[] = [];
    for (const [engine, turns] of this.turnTimer.recent()) {
      const line = doctorTimingLine(ENGINE_LABELS[engine], turns);
      if (line) lines.push(`- Reply start, ${line}`);
    }
    return lines.length ? lines : ['- Reply start: no message answered in this window yet'];
  }

  /** `/doctor`: what is installed and working, shown in the chat. Nothing leaves the machine. */
  private doctor(): void {
    const env = this.host.environment();
    const statuses = [...this.engines.values()].map((e) => e.status());
    const mark = (state: string) => (state === 'ready' ? 'ready' : state === 'idle' ? 'not started' : state);
    const rows = statuses.map((st) => `| ${ENGINE_LABELS[st.engine]}${st.engine === this.state.engine ? ' (active)' : ''} | ${mark(st.state)} | ${st.version ?? ''} | ${(st.detail ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ')} |`);
    const mcpOn = this.state.mcp.filter((m) => m.status === 'connected').length;
    this.localMessage(
      [
        '**OpenHub doctor**',
        '',
        `- Version: ${env.extensionVersion}`,
        `- Editor: ${env.editor} (${env.ui}${env.remote ? `, remote: ${env.remote}` : ''})`,
        `- OS: ${osLabel(env)}`,
        `- Workspace: ${this.host.cwd() ? (this.state.trusted ? 'trusted' : 'not trusted, so engines stay off') : 'no folder open'}`,
        `- Model: ${this.state.model ? `${this.state.model.providerId}/${this.state.model.modelId}` : 'none selected'}`,
        `- MCP servers: ${mcpOn} of ${this.state.mcp.length} connected`,
        ...this.replyStartLines(),
        `- Companion: ${this.state.avatar.enabled ? `${this.state.avatar.style}${this.avatarRenderer ? ` (${this.avatarRenderer})` : ''}` : 'off'}`,
        '',
        '| Engine | State | Version | Detail |',
        '|---|---|---|---|',
        ...rows,
        '',
        'Engines that are "not started" are checked when you switch to them (`/engine`). If a CLI is installed but not found, set its path in settings, then run *OpenHub: Restart Active Engine*. `/feedback` reports a problem with these details attached.',
      ].join('\n'),
    );
  }

  /* ------------------------------------------------------------ providers */

  async manageProviders(): Promise<void> {
    if (this.engine.account) return this.accountMenu();
    if (this.state.engine === 'opencode' && this.engine.status().state === 'ready') {
      // What is signed in already (a login made with `opencode auth login` counts) is said first.
      const usable = this.state.providers.filter((p) => p.models.length > 0).map((p) => p.name);
      const placeholder = usable.length ? `Ready to use: ${listNames(usable)}` : 'opencode has no model provider yet';
      // A subscription first; an API key (billed per token) only as the fallback.
      const choice = await this.host.pick(
        [
          { label: '$(sign-in) Sign in with a subscription…', description: 'recommended', detail: 'ChatGPT Plus/Pro, GitHub Copilot, GitLab Duo and other plans opencode supports. No per-token charges.', value: 'login' as const },
          { label: '$(key) Use an API key instead…', description: 'billed per token', detail: 'For providers without a subscription sign-in. Stored by opencode on this computer.', value: 'key' as const },
          { label: '$(settings-gear) Manage Direct BYOK providers (no opencode needed)…', value: 'direct' as const },
        ],
        { title: 'OpenHub: Connect opencode to a model provider', placeholder },
      );
      if (choice === 'login') return this.signInOpencode();
      if (choice === 'key') return this.connectOpencodeProvider();
      if (choice !== 'direct') return;
    }
    await this.manageDirectProviders();
  }

  /** Providers opencode can connect, with their sign-in methods (subscriptions are `oauth`). */
  private async opencodeProviders(): Promise<ProviderInfo[] | undefined> {
    const engine = this.engine;
    if (!engine.listConnectableProviders) return undefined;
    return this.guard('Could not list providers', () => engine.listConnectableProviders!());
  }

  /** Run `opencode auth login` in a terminal, straight to one provider's sign-in when chosen. */
  private runOpencodeLogin(target?: { provider: string; methodId?: string; methodLabel?: string; answers?: Record<string, unknown> }): void {
    const exe = quoteIfNeeded(this.host.config<string>('opencode.path', '') || 'opencode');
    const args = this.engine.terminalLoginArgs?.(target) ?? ['auth', 'login'];
    this.host.runInTerminal('opencode auth', [exe, ...args.map(shellArg)].join(' '));
    this.notify('info', 'Finish signing in in the terminal. The new models show up here by themselves.');
  }

  /** Pick a subscription sign-in (ChatGPT, Copilot, …) and run it: in the browser where opencode can, else in a terminal. */
  private async signInOpencode(): Promise<void> {
    const providers = (await this.opencodeProviders()) ?? [];
    type Target = { provider: ProviderInfo; method: AuthMethod } | 'other';
    const order = ['openai', 'github-copilot', 'opencode', 'anthropic', 'claude-agent', 'google', 'gitlab', 'xai'];
    const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
    const items: PickItem<Target>[] = providers
      .flatMap((p) => (p.authMethods ?? []).filter((m) => m.type !== 'api').map((m) => ({ p, m })))
      .sort((x, y) => rank(x.p.id) - rank(y.p.id) || x.p.name.localeCompare(y.p.name))
      .map(({ p, m }) => ({
        label: `${p.connected ? '$(check)' : '$(sign-in)'} ${p.name}`,
        description: [m.label, p.connected ? `signed in${p.account && p.account !== p.name ? ` as ${p.account}` : ''}` : '', p.problem ? 'needs a new sign-in' : ''].filter(Boolean).join(' · '),
        detail: p.problem,
        value: { provider: p, method: m },
      }));
    items.push({ label: '$(terminal) Another provider…', detail: 'Choose in the terminal from everything opencode supports.', value: 'other' });
    const target = await this.host.pick(items, { title: 'Sign in to opencode with a subscription', placeholder: 'Your plan is used: no API key, no per-token charges' });
    if (!target) return;
    if (target === 'other') return this.runOpencodeLogin();
    await this.connectWith(target.provider, target.method);
  }

  /** Connect one provider the chosen way. OpenCode 2 does it from here; OpenCode 1 needs its CLI in a terminal. */
  private async connectWith(provider: ProviderInfo, method: AuthMethod): Promise<void> {
    const engine = this.engine;
    if (!engine.directSignIn || !method.id || !engine.beginProviderSignIn || !engine.finishProviderSignIn) {
      return this.runOpencodeLogin({ provider: provider.id, methodId: method.id, methodLabel: method.label });
    }
    const answers = await this.askAuthFields(provider, method);
    if (!answers) return;
    if (method.type === 'external') {
      if (!engine.connectProviderExternal) return;
      const ok = await this.guard(`Could not connect ${provider.name}`, () => engine.connectProviderExternal!(provider.id, method.id!, answers).then(() => true));
      if (ok) this.signedIn(provider);
      return;
    }
    this.cancelProviderSignIn();
    const attempt = await engine.beginProviderSignIn(provider.id, method.id, answers).catch((err) => {
      this.notify('error', `Could not start the ${provider.name} sign-in: ${errorMessage(err)} You can also sign in from a terminal: /providers, "Sign in with a subscription", "Another provider".`);
      return undefined;
    });
    if (!attempt) return;
    const abort = new AbortController();
    this.providerSignIn = { engine, provider: provider.id, attempt: attempt.id, abort };
    // A device code ("enter ABCD-1234 on that page") goes to the clipboard, so it only has to be pasted.
    const code = deviceCode(attempt.instructions);
    if (code) await this.host.copy(code).catch(() => undefined);
    const opened = await this.host.openExternal(attempt.url).then(
      () => true,
      () => false,
    );
    const steps = [opened ? `Finish signing in to ${provider.name} in your browser.` : `Open ${attempt.url} to sign in to ${provider.name}.`];
    if (code) steps.push(`Enter the code ${code} there (it is on the clipboard).`);
    else if (attempt.instructions) steps.push(attempt.instructions);
    if (attempt.mode === 'auto') steps.push('The models show up here when it is done.');
    this.notify('info', steps.join(' '));
    let pasted: string | undefined;
    if (attempt.mode === 'code') {
      pasted = (await this.host.input({ title: `${provider.name}: paste the code the page shows after signing in`, placeholder: 'Authorization code', password: true }))?.trim();
      if (!pasted) {
        if (this.providerSignIn?.attempt === attempt.id) this.cancelProviderSignIn();
        return;
      }
    }
    // The browser part takes as long as the person takes; do not hold up the chat for it.
    void engine.finishProviderSignIn(provider.id, attempt, pasted, abort.signal).then(
      () => {
        if (this.providerSignIn?.attempt === attempt.id) this.providerSignIn = undefined;
        this.signedIn(provider);
      },
      (err) => {
        const current = this.providerSignIn?.attempt === attempt.id;
        if (current) this.providerSignIn = undefined;
        if (!abort.signal.aborted && current) this.notify('error', `${provider.name} sign-in did not finish: ${errorMessage(err)}`);
      },
    );
  }

  private signedIn(provider: ProviderInfo): void {
    this.notify('info', `Signed in to ${provider.name}. Pick one of its models with the model button.`);
    this.debounce('catalog', 300, () => void this.refreshCatalog());
  }

  /** Stop waiting for a browser sign-in (a new one was started, or the engine went away). */
  private cancelProviderSignIn(): void {
    const pending = this.providerSignIn;
    if (!pending) return;
    this.providerSignIn = undefined;
    pending.abort.abort();
    void pending.engine.cancelProviderSignIn?.(pending.provider, pending.attempt).catch(() => undefined);
  }

  /** Ask what a sign-in needs first (which GitHub, an Azure resource name). `undefined`: cancelled. */
  private async askAuthFields(provider: ProviderInfo, method: AuthMethod): Promise<Record<string, unknown> | undefined> {
    const answers: Record<string, unknown> = {};
    for (const field of method.fields ?? []) {
      if (field.hidden) {
        if (field.default !== undefined) answers[field.key] = field.default;
        continue;
      }
      if (!(field.when ?? []).every((w) => (w.op === 'neq' ? answers[w.key] !== w.value : answers[w.key] === w.value))) continue;
      const title = `${provider.name}: ${field.title}`;
      let value: unknown;
      if (field.type === 'boolean') {
        value = await this.host.pick([{ label: 'Yes', value: true }, { label: 'No', value: false }], { title, placeholder: field.description });
      } else if (field.options?.length) {
        // One choice that is the usual one needs no question.
        value = field.options.length === 1 ? field.options[0].value : await this.host.pick(field.options.map((o) => ({ label: o.label, description: o.description, value: o.value })), { title, placeholder: field.description });
      } else {
        const text = await this.host.input({ title, prompt: field.description, placeholder: field.placeholder, value: field.default === undefined ? undefined : String(field.default) });
        value = text === undefined ? undefined : field.type === 'number' ? Number(text) : text.trim();
      }
      if (value === undefined) return undefined;
      if (value === '' || (typeof value === 'number' && Number.isNaN(value))) {
        if (field.required) {
          this.notify('warn', `${field.title} is needed to sign in to ${provider.name}.`);
          return undefined;
        }
        continue;
      }
      answers[field.key] = value;
    }
    return answers;
  }


  /* -------------------------------------------------------------- account */

  /** Sign-in options of the active engine; engines without their own account show the provider options. */
  async accountMenu(): Promise<void> {
    const engine = this.engine;
    const account = engine.account;
    if (!account) {
      if (engine.id === 'opencode' && engine.status().state === 'ready') return this.manageProviders();
      if (engine.id === 'direct') return this.manageDirectProviders();
      return this.notify('info', `${ENGINE_LABELS[engine.id]} signs in through VS Code. Use /engine to pick another engine.`);
    }
    const status = (await this.refreshAuth()) ?? this.state.auth;
    const mode = account.mode();
    const hasKey = !!(await this.host.secrets.get(account.secretKey));
    const plan = engine.id === 'claude-code' ? 'Claude Pro or Max plan' : 'ChatGPT Plus, Pro or Team plan';
    type Action = 'signIn' | 'device' | 'apiKey' | 'useAccount' | 'removeKey' | 'signOut';
    const items: PickItem<Action>[] = [
      { label: `$(sign-in) Sign in with your ${account.accountName} account`, description: mode === 'subscription' && status?.signedIn && status.billing !== 'apiKey' ? 'signed in' : 'recommended', detail: `Uses your ${plan}. No per-token API charges. Opens the browser.`, value: 'signIn' },
    ];
    if (engine.id === 'codex') items.push({ label: '$(device-mobile) Sign in with a device code', detail: 'For remote, SSH, WSL or container setups where the browser cannot reach this machine.', value: 'device' });
    if (mode === 'apiKey') items.push({ label: `$(account) Use my ${account.accountName} account again`, detail: 'Stop using the API key and bill your subscription.', value: 'useAccount' });
    items.push({ label: `$(key) ${hasKey ? 'Replace the API key' : 'Use an API key instead'}`, description: mode === 'apiKey' ? 'in use' : undefined, detail: `Billed per token by ${engine.id === 'claude-code' ? 'Anthropic' : 'OpenAI'}, usually far more than a subscription. Stored in VS Code Secret Storage.`, value: 'apiKey' });
    if (hasKey) items.push({ label: '$(trash) Remove the stored API key', value: 'removeKey' });
    if (mode === 'subscription' && status?.signedIn) items.push({ label: `$(sign-out) Sign out of ${account.accountName}`, detail: 'Signs the CLI out on this computer (also outside VS Code).', value: 'signOut' });
    const now = status?.signedIn ? status.label ?? 'signed in' : status?.signedIn === false ? 'not signed in' : 'sign-in status unknown';
    const action = await this.host.pick(items, { title: `${ENGINE_LABELS[engine.id]}: ${now}` });
    switch (action) {
      case 'signIn':
        return this.signIn(false);
      case 'device':
        return this.signIn(true);
      case 'apiKey':
        return this.useApiKey();
      case 'useAccount':
        await this.host.updateConfig(account.modeSetting, 'subscription');
        await this.refreshAuth();
        if (this.state.auth?.signedIn === false) return this.signIn(false);
        return this.notify('info', `${ENGINE_LABELS[engine.id]} now uses your ${account.accountName} account.`);
      case 'removeKey':
        await this.host.secrets.delete(account.secretKey);
        if (mode === 'apiKey') await this.host.updateConfig(account.modeSetting, 'subscription');
        await this.refreshAuth();
        return this.notify('info', 'API key removed.');
      case 'signOut':
        this.host.runInTerminal(`${ENGINE_LABELS[engine.id]} sign-out`, account.logoutCommand());
        this.debounce('auth', 4000, () => void this.refreshAuth());
        return;
      default:
        return;
    }
  }

  /** Sign in with the engine's own account (Claude / ChatGPT) in a terminal, then wait for it to finish. */
  async signIn(deviceCode = false): Promise<void> {
    const engine = this.engine;
    const account = engine.account;
    if (!account) return this.accountMenu();
    if (engine.status().state !== 'ready') return this.notify('warn', engine.status().detail ?? `${ENGINE_LABELS[engine.id]} is not available.`);
    if (account.mode() !== 'subscription') await this.host.updateConfig(account.modeSetting, 'subscription');
    this.host.runInTerminal(`${ENGINE_LABELS[engine.id]} sign-in`, account.loginCommand({ deviceCode }));
    this.notify('info', `Finish signing in with your ${account.accountName} account in the browser. The chat picks it up by itself.`);
    this.waitForSignIn(engine.id);
  }

  /** Store an API key for the active engine and switch it to API-key mode. */
  async useApiKey(): Promise<void> {
    const engine = this.engine;
    const account = engine.account;
    if (!account) return this.manageProviders();
    const key = await this.host.input({
      title: `${ENGINE_LABELS[engine.id]}: API key`,
      prompt: `Billed per token by ${engine.id === 'claude-code' ? 'Anthropic' : 'OpenAI'}. Stored in VS Code Secret Storage, never in settings. You can switch back to your ${account.accountName} account with /login.`,
      password: true,
      placeholder: engine.id === 'claude-code' ? 'sk-ant-…' : 'sk-…',
    });
    if (!key?.trim()) return;
    await this.host.secrets.set(account.secretKey, key.trim());
    await this.host.updateConfig(account.modeSetting, 'apiKey');
    this.stopSignInWait();
    await this.refreshAuth();
    this.invalidateModels();
    void this.refreshCatalog();
    this.notify('info', `${ENGINE_LABELS[engine.id]} now uses your API key.`);
  }

  private waitForSignIn(engineId: EngineId): void {
    this.stopSignInWait();
    this.signInPending = engineId;
    // Signing in again while signed in (another account, an upgraded plan): the first check
    // would still see the old account, so wait for a change instead of stopping at once.
    const startedAs = this.state.auth?.signedIn && this.state.auth.billing !== 'apiKey' ? authIdentity(this.state.auth) : undefined;
    if (this.state.auth) this.set({ auth: { ...this.state.auth, pending: true } });
    const started = Date.now();
    const tick = async () => {
      this.signInTimer = undefined;
      if (this.signInPending !== engineId || this.state.engine !== engineId) return;
      const status = await this.refreshAuth();
      if (this.signInPending !== engineId) return;
      const signedIn = !!status?.signedIn && status.billing !== 'apiKey';
      const sameAsBefore = signedIn && startedAs !== undefined && authIdentity(status!) === startedAs;
      // The same account after two minutes: the user signed in again as themselves. Done, quietly.
      if (signedIn && (!sameAsBefore || Date.now() - started > 120_000)) {
        this.stopSignInWait();
        this.set({ auth: { ...status!, pending: undefined } });
        if (!sameAsBefore) this.notify('info', `Signed in${status!.label ? `: ${status!.label}` : ''}.`);
        this.relistModels();
        return;
      }
      if (Date.now() - started > 10 * 60_000) {
        this.stopSignInWait();
        if (this.state.auth) this.set({ auth: { ...this.state.auth, pending: undefined } });
        return;
      }
      this.signInTimer = setTimeout(() => void tick(), 2500);
    };
    this.signInTimer = setTimeout(() => void tick(), 2500);
  }


  private stopSignInWait(): void {
    if (this.signInTimer) clearTimeout(this.signInTimer);
    this.signInTimer = undefined;
    this.signInPending = undefined;
  }

  /** Ask before tools run, or proceed without asking. Switching to auto also approves what is waiting. */
  async setApprovals(mode: ApprovalMode): Promise<void> {
    const changed = mode !== this.state.approvals;
    this.set({ approvals: mode });
    await this.host.updateConfig('approvals', mode);
    if (mode === 'auto') {
      const waiting = this.state.permissions;
      for (const p of waiting) this.attention.resolve(p.id);
      if (waiting.length) {
        this.set({ permissions: [] });
        this.attentionChanged();
      }
      for (const p of waiting) await this.guard('Could not approve', async () => this.engine.replyPermission?.(p.sessionId, p.id, 'once'));
    }
    if (changed) this.notify('info', mode === 'auto' ? 'Auto mode: the agent proceeds without asking. /ask switches back.' : 'Ask mode: the agent asks before running tools and changing files.');
  }

  /** The sign-in setting of an engine changed outside the chat. */
  onAuthConfigChanged(): void {
    if (!this.engine.account) return;
    this.invalidateModels();
    this.debounce('auth', 200, () => void Promise.all([this.refreshAuth(), this.refreshCatalog()]));
  }

  /**
   * Add a model by its name for an engine whose CLI takes any model id (Claude Code, Codex):
   * an older version, a preview, anything the CLI's own list leaves out.
   */
  async addCustomModel(): Promise<void> {
    const engine = this.engine;
    const setting = engine.id === 'claude-code' ? 'claudeCode.models' : engine.id === 'codex' ? 'codex.models' : undefined;
    if (!setting) return this.manageProviders();
    const example = engine.id === 'claude-code' ? 'for example claude-opus-5 or claude-sonnet-4-6' : 'for example gpt-5.1-codex';
    const typed = await this.host.input({ title: `${ENGINE_LABELS[engine.id]}: add a model by name`, placeholder: `The model id or alias, ${example}`, prompt: `Passed to the ${engine.id === 'claude-code' ? 'claude' : 'codex'} CLI as --model. If your plan does not include it, the reply will say so.` });
    const id = typed?.trim();
    if (!id) return;
    if (!/^[\w.:[\]/@-]{1,120}$/.test(id)) return this.notify('warn', 'A model name has no spaces: letters, digits, and - . _ : / [ ] only.');
    const current = this.host.config<string[]>(setting, []);
    const list = Array.isArray(current) ? current.filter((x) => typeof x === 'string') : [];
    if (!list.includes(id)) await this.host.updateConfig(setting, [...list, id]);
    await this.refreshCatalog();
    const found = this.state.providers.flatMap((p) => p.models).find((m) => m.modelId === id || m.resolvedId === id);
    if (found) await this.setModel({ providerId: found.providerId, modelId: found.modelId });
    this.notify('info', `${id} added. Remove it under "opencodeHub.${setting}" in settings.`);
  }

  /** Models depend on the account (plan) the engine is signed in with. */
  private invalidateModels(): void {
    const engine = this.engine as Engine & { invalidateModels?: () => void };
    if (engine.account) engine.invalidateModels?.();
  }

  private async connectOpencodeProvider(): Promise<void> {
    const engine = this.engine;
    if (!engine.setProviderApiKey) return;
    const providers = await this.opencodeProviders();
    if (!providers) return;
    const planOf = (p: ProviderInfo) => (p.authMethods ?? []).find((m) => m.type === 'oauth');
    const provider = await this.host.pick(providers.map((p) => ({ label: p.name, description: [p.connected ? 'connected' : p.id, planOf(p) ? 'subscription sign-in available' : ''].filter(Boolean).join(' · '), value: p })), { title: 'Connect provider', placeholder: `Search ${providers.length > 80 ? `${Math.floor(providers.length / 10) * 10}+` : providers.length} providers…` });
    if (!provider) return;
    // The provider has a subscription sign-in: offer it before the key.
    const plan = planOf(provider);
    const keyMethod = (provider.authMethods ?? []).find((m) => m.type === 'api');
    if (plan) {
      const how = await this.host.pick(
        [
          { label: `$(sign-in) ${plan.label}`, description: 'recommended', detail: engine.directSignIn ? 'Uses your plan. No per-token charges. Opens the browser.' : 'Uses your plan. No per-token charges. Opens a terminal and the browser.', value: 'plan' as const },
          ...(keyMethod || !engine.directSignIn ? [{ label: '$(key) Paste an API key', description: 'billed per token', value: 'key' as const }] : []),
        ],
        { title: `Connect ${provider.name}` },
      );
      if (!how) return;
      if (how === 'plan') return this.connectWith(provider, plan);
    }
    const key = await this.host.input({ title: `API key for ${provider.name}`, password: true, placeholder: 'Paste the API key' });
    if (!key) return;
    const answers = keyMethod?.fields?.length ? await this.askAuthFields(provider, keyMethod) : {};
    if (!answers) return;
    if ((await this.guard('Could not store the key', () => engine.setProviderApiKey!(provider.id, key.trim(), answers).then(() => true))) !== true) return;
    this.notify('info', `${provider.name} connected.`);
    this.debounce('catalog', 800, () => void this.refreshCatalog());
  }


  private directProviders(): ProviderConfig[] {
    const list = this.host.config<ProviderConfig[]>('providers', []);
    return Array.isArray(list) ? list.filter((p) => p && typeof p.id === 'string') : [];
  }

  private async manageDirectProviders(): Promise<void> {
    const configured = this.directProviders();
    type Choice = { kind: 'subscription' } | { kind: 'existing'; id: string } | { kind: 'preset'; id: string } | { kind: 'custom'; type: 'openai-compatible' | 'anthropic' };
    const items: PickItem<Choice>[] = [{ label: '$(sign-in) Use a subscription instead…', description: 'recommended', detail: 'Claude Code (Claude plan), Codex (ChatGPT plan), opencode (ChatGPT, Copilot and more) or Copilot sign in with your plan. No per-token charges.', value: { kind: 'subscription' } }];
    for (const p of configured) {
      const r = resolveProvider(p);
      const hasKey = !!(await this.host.secrets.get(secretKeyFor(p.id)));
      items.push({ label: `$(check) ${r.name}`, description: r.keyless ? 'local · no key needed' : hasKey ? 'API key stored' : 'no API key', detail: r.baseUrl, value: { kind: 'existing', id: p.id } });
    }
    for (const preset of PROVIDER_PRESETS) {
      if (configured.some((p) => p.id === preset.id)) continue;
      items.push({ label: `$(add) ${preset.name}`, description: preset.description, detail: preset.baseUrl, value: { kind: 'preset', id: preset.id } });
    }
    items.push({ label: '$(add) Custom OpenAI-compatible endpoint…', description: 'vLLM, llama.cpp, LiteLLM, Azure, any /chat/completions server', value: { kind: 'custom', type: 'openai-compatible' } });
    items.push({ label: '$(add) Custom Anthropic-compatible endpoint…', description: 'Any /v1/messages server', value: { kind: 'custom', type: 'anthropic' } });
    const choice = await this.host.pick(items, { title: 'OpenHub: BYOK Providers', placeholder: 'Add a provider or manage an existing one' });
    if (!choice) return;
    if (choice.kind === 'subscription') return this.pickEngine();

    if (choice.kind === 'existing') {
      const action = await this.host.pick(
        [
          { label: '$(key) Set API key', value: 'set' as const },
          { label: '$(trash) Remove API key', value: 'unset' as const },
          { label: '$(close) Remove provider', value: 'remove' as const },
          { label: '$(settings-gear) Edit in settings.json', value: 'edit' as const },
        ],
        { title: `Provider: ${choice.id}` },
      );
      if (action === 'set') await this.promptKey(choice.id, resolveProvider(configured.find((p) => p.id === choice.id)!).name);
      else if (action === 'unset') await this.host.secrets.delete(secretKeyFor(choice.id));
      else if (action === 'remove') {
        await this.host.secrets.delete(secretKeyFor(choice.id));
        await this.host.updateConfig('providers', configured.filter((p) => p.id !== choice.id));
      } else if (action === 'edit') return this.host.openSettings('opencodeHub.providers');
      else return;
    } else if (choice.kind === 'preset') {
      const preset = presetById(choice.id)!;
      let baseUrl = preset.baseUrl;
      if (preset.askBaseUrl) {
        const url = await this.host.input({ title: `${preset.name}: URL`, prompt: `The endpoint's OpenAI-compatible base URL, e.g. ${preset.baseUrl}`, placeholder: preset.baseUrl });
        if (!url?.trim() || url.includes('<')) return;
        baseUrl = url.trim().replace(/\/+$/, '');
        if (!/\/v1$/.test(baseUrl)) baseUrl += '/v1';
      }
      await this.host.updateConfig('providers', [...configured, { id: preset.id, name: preset.name, type: preset.type, baseUrl }]);
      if (!preset.keyless) await this.promptKey(preset.id, preset.name, preset.keyHint);
    } else {
      const baseUrl = await this.host.input({ title: 'Base URL', prompt: choice.type === 'anthropic' ? 'e.g. https://my-gateway.example.com' : 'e.g. http://localhost:8000/v1', placeholder: 'https://…' });
      if (!baseUrl) return;
      const id = await this.host.input({ title: 'Provider id', prompt: 'Short unique name, e.g. "my-vllm"', value: safeId(baseUrl) });
      if (!id) return;
      if (configured.some((p) => p.id === id)) return this.notify('warn', `A provider named "${id}" already exists.`);
      const models = await this.host.input({ title: 'Model ids (optional)', prompt: 'Comma-separated. Leave empty to discover them from the /models endpoint.' });
      await this.host.updateConfig('providers', [...configured, { id, type: choice.type, baseUrl: baseUrl.trim(), ...(models?.trim() ? { models: models.split(',').map((m) => m.trim()).filter(Boolean) } : {}) }]);
      if (!resolveProvider({ id, type: choice.type, baseUrl }).keyless) await this.promptKey(id, id);
    }
    if (this.state.engine === 'direct') await this.restartEngine();
    else this.notify('info', 'Provider saved. Switch to the Direct BYOK engine with /engine byok to use it.');
  }

  private async promptKey(id: string, name: string, hint?: string): Promise<void> {
    const key = await this.host.input({ title: `API key for ${name}`, prompt: `${hint ? `${hint}. ` : ''}Stored in VS Code Secret Storage (your OS keychain), never in settings.`, password: true, placeholder: 'Paste the API key' });
    if (key?.trim()) await this.host.secrets.set(secretKeyFor(id), key.trim());
  }

  /** A "NEW" tag was clicked: remember it for every window and drop it from the view. */
  private async seeFeature(id: unknown): Promise<void> {
    if (!isNewFeature(id)) return;
    const store = this.host.globalState ?? this.host.state;
    const seen = store.get<string[]>(SEEN_FEATURES_KEY) ?? [];
    if (!seen.includes(id)) await store.update(SEEN_FEATURES_KEY, [...seen, id]);
    this.set({ newFeatures: unseenFeatures([...seen, id]) });
  }

  /* -------------------------------------------------------------- webview */

  async handleMessage(msg: WebviewToHost): Promise<void> {
    switch (msg.type) {
      case 'workflow':
        return this.workflow.handle(msg.action);
      case 'dictation':
        return this.dictation.handle(msg.action);
      case 'seenFeature':
        return this.seeFeature(msg.id);
      case 'git':
        return this.git.handle(msg.action);
      case 'agentSetup':
        return this.agentSetup.handle(msg.action);
      case 'reviewChanges':
        return this.changeTracker.review(msg.turnId, msg.path);
      case 'keepChanges':
        return this.changeTracker.keep(msg.turnId, msg.paths);
      case 'undoChanges':
        return this.changeTracker.undo(msg.turnId, msg.paths);
      case 'worktreeNext':
        return this.worktrees.setNext(msg.on === true);
      case 'worktreeAction':
        return this.worktrees.act(msg.engine, msg.sessionId, msg.action);
      case 'compareWith':
        return this.comparer.arm();
      case 'compareClear':
        return this.comparer.clear();
      case 'compareAction':
        return this.comparer.act(msg.runId, msg.action, msg.side);
      case 'ready':
        this.pendingEvents = [];
        this.webviewReady = true;
        this.host.post({ type: 'state', state: this.state });
        return;
      case 'composing':
        // Lets an engine that starts a process per conversation start it before the message is sent.
        if (this.state.activity === 'idle' && this.host.workspaceTrusted())
          void this.engine.prepare?.(this.state.sessionId, { model: this.state.model, effort: resolveEffort(this.state.effort, this.currentModel()) })?.catch(() => undefined);
        break;
      case 'draftSave':
        this.saveDraft(msg.key, msg.text);
        return;
      case 'draftLoad': {
        const kept = this.host.state.get<Record<string, Draft>>(DRAFTS_KEY) ?? {};
        this.host.post({ type: 'draft', key: msg.key, text: kept[msg.key]?.text ?? '', ...(kept[msg.key]?.masked ? { masked: true } : {}) });
        return;
      }
      case 'send':
        return this.send(msg.text, decisionsOf(msg.secrets));
      case 'schedule':
        return this.schedule(String(msg.text ?? ''), Number(msg.at), decisionsOf(msg.secrets));
      case 'scheduledSendNow':
        return this.sendScheduledNow(msg.id);
      case 'scheduledReschedule':
        return this.rescheduleScheduled(msg.id, Number(msg.at));
      case 'scheduledCancel':
        return this.cancelScheduled(msg.id);
      case 'scheduledEdit':
        return this.editScheduled(msg.id);
      case 'scheduledUpdate':
        return this.updateQueued(String(msg.id), String(msg.text ?? ''));
      case 'scheduledMove':
        return this.moveQueued(String(msg.id), Number(msg.index));
      case 'scheduledRestore':
        return this.restoreScheduled(msg.item);
      case 'steer':
        return this.steer(String(msg.text ?? ''), msg.stop === true, decisionsOf(msg.secrets));
      case 'steerQueued':
        return this.steerQueued(String(msg.id), msg.stop === true);
      case 'steerNoAsk':
        return this.engines.has(msg.engine) ? this.setSteerNoAsk(msg.engine, msg.on === true) : undefined;
      case 'abort':
        return this.abort();
      case 'backgroundStop':
        return this.stopBackgroundTask(String(msg.taskId));
      case 'backgroundOutput':
        return this.openBackgroundOutput(String(msg.taskId));
      case 'shellStop':
        return this.shells.get(String(msg.id))?.handle.stop();
      case 'shellSend':
        return this.shellToAgent(String(msg.id));
      case 'shellLog': {
        const run = this.shellCard(String(msg.id))?.shell;
        if (run?.logPath) return this.host.openFile(run.logPath);
        return this.notify('warn', 'The output of that command was not saved to a file.');
      }
      case 'vaultAction':
        return this.vaultAction(msg.action, typeof msg.name === 'string' ? msg.name : undefined);
      case 'vaultAnswer':
        return this.answerVault(String(msg.id), msg.answer);
      case 'aside':
        return this.askAside(Number(msg.requestId), String(msg.text ?? ''), typeof msg.quote === 'string' ? msg.quote : undefined);
      case 'asideStop':
        this.asides.get(Number(msg.requestId))?.abort();
        return;
      case 'setKeepAwake':
        return this.setKeepAwake(msg);
      case 'retry':
        return this.retry();
      case 'forkFrom':
        return this.forkFrom(msg.messageId, msg.rewind === true);
      case 'rewindCode':
        return this.rewindCode(msg.messageId).then(() => undefined);
      case 'rewindSession':
        return this.rewindSession(msg.messageId);
      case 'bookmark':
        return this.setBookmark(msg.messageId, msg.on === true);
      case 'newSession':
        return this.newSession();
      case 'switchSession':
        return this.openAnySession(msg.sessionId, msg.engine);
      case 'deleteSession':
        if (msg.engine && msg.engine !== this.state.engine) return this.deleteOtherSession(msg.engine, msg.sessionId);
        return this.deleteSession(msg.sessionId);
      case 'sessionsRefresh':
        return this.refreshOtherSessions();
      case 'sessionsAll':
        return this.refreshAllSessions();
      case 'peekSession':
        return this.peekSession(msg.engine, msg.sessionId);
      case 'peekClose':
        return this.set({ peek: undefined });
      case 'openSessionFolder':
        return this.openSessionFolder(msg.engine, msg.sessionId);
      case 'renameSession':
        this.namer.userRenamed(this.state.engine, msg.sessionId);
        await this.guard('Could not rename', () => this.engine.renameSession(msg.sessionId, msg.title));
        return this.refreshSessions();
      case 'setEngine':
        return this.setEngine(msg.engine);
      case 'setModel':
        return this.setModel(msg.model);
      case 'setEffort':
        return this.setEffort(msg.effort ?? undefined);
      case 'modelsShown':
        return this.modelsShown();
      case 'setAgent':
        return this.setAgent(msg.agent);
      case 'pickFiles':
        return this.pickFiles();
      case 'addAttachment':
        return this.addAttachment(msg.attachment);
      case 'addPaths':
        return this.addPaths(msg.paths, msg.files);
      case 'addContext':
        return this.moreContext.add(msg.kind, typeof msg.url === 'string' ? msg.url : undefined);
      case 'suggestion':
        return this.onSuggestion(String(msg.id), msg.action);
      case 'removeAttachment':
        return this.set({ attachments: this.state.attachments.filter((a) => a.id !== msg.id) });
      case 'searchFiles':
        this.host.post({ type: 'fileResults', requestId: msg.requestId, files: await this.host.findFiles(msg.query, 30).catch(() => []) });
        return;
      case 'agentTranscript':
        return this.sendAgentTranscript(msg.requestId, msg.childSessionId);
      case 'mcpToggle':
        // Optimistic: flip the switch now, the refresh that follows shows the real status.
        this.set({ mcp: this.state.mcp.map((s) => (s.name === msg.name ? { ...s, enabled: msg.enabled, status: msg.enabled ? 'connecting' : 'disabled' } : s)) });
        await this.guard(`Could not ${msg.enabled ? 'enable' : 'disable'} ${msg.name}`, () => this.engine.setMcpEnabled(msg.name, msg.enabled));
        return this.refreshMcp();
      case 'mcpRefresh':
        return this.refreshMcp();
      case 'permissionReply': {
        const req = this.state.permissions.find((p) => p.id === msg.requestId);
        if (!req || !this.engine.replyPermission) return;
        // A dangerous command has no "Always allow": a stray Alt+2 allows it this once at most.
        if (req.danger && msg.reply === 'always') return;
        this.attention.resolve(req.id);
        this.attentionChanged();
        this.set({ permissions: this.state.permissions.filter((p) => p.id !== msg.requestId) });
        await this.guard('Could not answer the permission request', () => this.engine.replyPermission!(req.sessionId, req.id, msg.reply));
        return;
      }
      case 'questionReply': {
        const q = this.state.questions.find((x) => x.id === msg.requestId);
        if (!q || !this.engine.replyQuestion) return;
        this.attention.resolve(q.id);
        this.attentionChanged();
        this.set({ questions: this.state.questions.filter((x) => x.id !== msg.requestId) });
        await this.guard('Could not answer', () => this.engine.replyQuestion!(q.sessionId, q.id, msg.answers));
        return;
      }
      case 'formReply': {
        const q = this.state.questions.find((x) => x.id === msg.requestId && x.form);
        if (!q || !this.engine.replyForm) return;
        this.attention.resolve(q.id);
        this.attentionChanged();
        this.set({ questions: this.state.questions.filter((x) => x.id !== msg.requestId) });
        await this.guard('Could not answer the MCP server', () => this.engine.replyForm!(q.sessionId, q.id, { action: msg.action, content: msg.action === 'accept' ? msg.content : undefined } satisfies FormReply));
        return;
      }
      case 'planOpen':
        return this.openPlanTab();
      case 'planComment':
        return this.planComment(msg.line, msg.endLine, msg.text);
      case 'planCommentRemove':
        return this.updatePlan((d) => ({ ...d, comments: d.comments.filter((c) => c.id !== msg.id) }));
      case 'planCommentEdit':
        return this.updatePlan((d) => ({ ...d, comments: d.comments.map((c) => (c.id === msg.id ? { ...c, text: msg.text } : c)) }));
      case 'planEdit':
        return this.updatePlan((d) => ({ ...d, edited: msg.text === null || msg.text === d.text ? undefined : msg.text }));
      case 'planApprove':
        return this.planDecide('approve');
      case 'planSendComments':
        return this.planDecide('revise');
      case 'planDismiss':
        return this.updatePlan(() => undefined);
      case 'attentionReply':
        return this.attentionReply(msg.requestId, msg.reply);
      case 'nextAttention':
        return this.nextAttention();
      case 'setNotify':
        return this.setNotify(msg);
      case 'testNotification':
        return this.testNotification();
      case 'usageRefresh':
        return this.pushUsage();
      case 'usageReset':
        return this.resetUsage();
      case 'openFile':
        return this.host.openFile(msg.path, msg.to === 'side' ? 'side' : this.state.fileLinks).catch((e) => this.notify('warn', errorMessage(e)));
      case 'sessionMark':
        if (typeof msg.sessionId !== 'string' || !this.engines.has(msg.engine)) return;
        return this.marks.act(msg.engine, msg.sessionId, msg.action);
      case 'resumeTurn':
        return this.resumeTurn(msg.action);
      case 'setFileLinks':
        return this.setFileLinks(msg.mode);
      case 'openExternal':
        if (/^https?:\/\//i.test(msg.url)) await this.host.openExternal(msg.url);
        return;
      case 'copy':
        return this.host.copy(msg.text);
      case 'openText':
        if (typeof msg.text === 'string' && msg.text.length <= 5_000_000) await this.guard('Could not open the text', () => this.host.openText(msg.text));
        return;
      case 'insertCode':
        return this.host.insertIntoEditor(msg.text);
      case 'saveHtml':
        if (typeof msg.html === 'string' && msg.html.length < 5_000_000) await this.guard('Could not save the preview', () => this.host.saveText('preview.html', msg.html));
        return;
      case 'setAvatar':
        return this.setAvatar(msg);
      case 'moveView':
        await this.guard('Could not move the chat', () => this.host.moveView(msg.to));
        return;
      case 'zoom':
        return msg.delta === 0 ? this.setZoom(1) : this.zoom(msg.delta);
      case 'manageProviders':
        return this.manageProviders();
      case 'signIn':
        return this.signIn(!!msg.deviceCode);
      case 'useApiKey':
        return this.useApiKey();
      case 'accountMenu':
        return this.accountMenu();
      case 'setApprovals':
        return this.setApprovals(msg.mode === 'auto' ? 'auto' : 'ask');
      case 'restartEngine':
        return this.restartEngine();
      case 'guard':
        return this.guardKeeper.handle(msg.guard);
      case 'retryModels':
        return this.retryModels();
      case 'attachSession':
        return this.attachSession(msg.sessionId, msg.engine);
      case 'addModel':
        return this.addCustomModel();
      case 'dismissMessage':
        // Only the extension's own messages; replies from a model belong to the session.
        if (typeof msg.id === 'string' && msg.id.startsWith('local_')) {
          this.shellCards.delete(msg.id);
          this.shellSummaries.delete(msg.id);
          this.set({ messages: this.state.messages.filter((m) => m.id !== msg.id) });
        }
        return;
      case 'addActiveFile':
        return this.addActiveFile();
      case 'openFeedback':
        return this.openFeedback(msg.kind ? feedbackKind(msg.kind) : undefined);
      case 'feedback':
        return this.submitFeedback({ kind: feedbackKind(msg.kind), title: String(msg.title ?? ''), description: String(msg.description ?? ''), includeDiagnostics: msg.includeDiagnostics !== false, copyLink: msg.copyLink === true });
      case 'openSettings':
        return this.host.openSettings('opencodeHub');
      case 'avatarReady':
        this.avatarRenderer = msg.renderer;
        this.host.log.debug(`Companion renderer: ${msg.renderer}`);
        return;
      case 'log':
        this.host.log[msg.level](`[webview] ${msg.message}`);
        return;
      default:
        return;
    }
  }

  webviewDisposed(): void {
    this.webviewReady = false;
    this.dictation.presenceChanged(false);
    this.avatarRenderer = undefined;
  }

  get isWebviewReady(): boolean {
    return this.webviewReady;
  }

  async resetUsage(): Promise<void> {
    if (!(await this.host.confirm('Reset all token usage statistics?', 'Reset'))) return;
    await this.ledger.reset();
    this.pushUsage();
  }

  /** Current session's messages as text; used by tests and the export command. */
  transcript(): string {
    return this.state.messages.map((m) => `${m.role}: ${messageText(m)}`).join('\n');
  }

  activeSession(): SessionInfo | undefined {
    return this.state.sessions.find((s) => s.id === this.state.sessionId);
  }
}

/** Who is signed in and how it is paid for: a change means another list of models. */
function authIdentity(status: AuthStatus): string {
  return `${status.signedIn ? 'in' : 'out'}|${status.billing ?? ''}|${status.label ?? ''}`;
}

const ENGINE_ORDER: EngineId[] = ['opencode', 'claude-code', 'codex', 'vscode-lm', 'direct'];

const ENGINE_DETAILS: Record<EngineId, string> = {
  opencode: 'Sign in with ChatGPT, GitHub Copilot or another plan, or use any opencode provider. Agents, commands, MCP, undo, share',
  'claude-code': 'Your Claude Code CLI, signed in with your Claude plan (Pro / Max). API key optional.',
  codex: 'Your Codex CLI, signed in with your ChatGPT plan (Plus / Pro). API key optional.',
  'vscode-lm': 'GitHub Copilot (your Copilot plan) and other models exposed through VS Code',
  direct: 'API keys only, billed per token: OpenAI, Anthropic, OpenRouter, or a local model (Ollama, LM Studio)',
};

/** Accepts the pre-release style names too. */
function avatarStyle(value: string): AvatarStyle {
  return value === 'dots' || value === 'orb' ? 'dots' : 'buddy';
}

const MAX_RECENT_MODELS = 5;

const NO_EFFORT = 'This model has no effort setting. For a model that has one, an effort button appears next to the model name.';

function findModel(providers: ProviderInfo[], ref: ModelRef | undefined): ModelInfo | undefined {
  if (!ref) return undefined;
  return providers.find((p) => p.id === ref.providerId)?.models.find((m) => m.modelId === ref.modelId);
}

function clampZoom(value: number): number {
  const n = Number.isFinite(value) ? value : 1;
  return Math.round(Math.min(1.6, Math.max(0.8, n)) * 100) / 100;
}

function safeId(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\.|^api\./, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'custom';
  } catch {
    return 'custom';
  }
}

function quoteIfNeeded(p: string): string {
  return /\s/.test(p) ? `"${p}"` : p;
}

/** One argument of a command typed into a terminal; double quotes work in PowerShell, cmd and POSIX shells. */
function shellArg(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '')}"`;
}

function listNames(names: string[], max = 4): string {
  return names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

/** Messages of an agent's session shown in its transcript: the latest ones, with long outputs cut. */
const MAX_TRANSCRIPT_MESSAGES = 300;
/** A whole session is sent at once, so each output is kept shorter than in the conversation. */
const MAX_TRANSCRIPT_OUTPUT = 60_000;

export function clipTranscript(messages: ChatMessage[]): ChatMessage[] {
  return messages.slice(-MAX_TRANSCRIPT_MESSAGES).map((m) => ({
    ...m,
    parts: m.parts.map((p) => (p.type === 'tool' && p.output ? { ...p, output: clipOutput(p.output, MAX_TRANSCRIPT_OUTPUT) } : p)),
  }));
}

/** Two spellings of one folder (Windows ignores case and takes either slash). */
function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => {
    const s = p.replace(/[\\/]+$/, '');
    return /^[A-Za-z]:[\\/]|^\\\\/.test(s) ? s.replace(/\\/g, '/').toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/** Where finished-but-unseen sessions are kept between reloads (this workspace, this machine). */
const UNSEEN_KEY = 'attention.unseen';

function fileLinkMode(value: string): FileLinkMode {
  return FILE_LINK_MODES.includes(value as FileLinkMode) ? (value as FileLinkMode) : 'side';
}

function readNotify(host: Pick<ControllerHost, 'config'>): NotifySettings {
  const levels = { ...DEFAULT_NOTIFY.levels };
  for (const event of ATTENTION_EVENTS) levels[event] = notifyLevel(host.config<string>(`notifications.${event}`, DEFAULT_NOTIFY.levels[event]), DEFAULT_NOTIFY.levels[event]);
  return { levels, sound: host.config<boolean>('notifications.sound', DEFAULT_NOTIFY.sound) === true, badgeUnseen: host.config<boolean>('notifications.badgeUnseen', DEFAULT_NOTIFY.badgeUnseen) !== false };
}

/** The card's choices as the webview sent them, checked. */
function decisionsOf(raw: unknown): SecretDecision[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((d): d is SecretDecision => !!d && typeof d === 'object' && typeof (d as SecretDecision).value === 'string' && ['save', 'mask', 'send'].includes((d as SecretDecision).action))
    .map((d) => ({ value: d.value, action: d.action, name: typeof d.name === 'string' ? d.name : undefined, site: typeof d.site === 'string' ? d.site : undefined, keep: d.keep === 'forever' ? 'forever' : d.keep === 'session' ? 'session' : undefined }));
}
