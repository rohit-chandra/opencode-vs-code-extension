import type { AgentSetupAction, AgentSetupView } from './agentSetup';
import type { NewFeature } from './newFeatures';
import type { GitAction, GitAttributionView } from './gitAttribution';
import type { MovesSetting } from './avatarMoves';
import type { AttentionEvent, AttentionItem, NotifyLevel, NotifySettings } from './attention';
import type { ChangesState } from './changes';
import type { CompareAction, CompareRun, CompareState } from './compare';
import type { WorktreeAction, WorktreeState } from './worktree';
import type { FeedbackKind } from './feedback';
import type { GuardAction, GuardState } from './guard';
import type { NextTask } from './followUp';
import type { AwakeMode, AwakeState } from './keepAwake';
import type { ModelListState } from './modelList';
import type { PlanDoc } from './plan';
import type { WorkflowAction, WorkflowState } from './workflow';
import type { MarkAction, SessionMark } from './sessionStates';
import type { SecretDecision, SecretsView } from './vault';
import type { BackgroundState } from './turnStatus';
import type { DictationAction, DictationView, VoiceEvent } from './voice';
import type {
  AgentInfo,
  ApprovalMode,
  Attachment,
  AuthStatus,
  ChatMessage,
  EngineCapabilities,
  EngineEvent,
  EngineId,
  EngineStatus,
  McpServerInfo,
  ModelRef,
  ScheduledMessage,
  SteerMessage,
  PermissionReply,
  PermissionRequest,
  ProviderInfo,
  QuestionRequest,
  SessionActivity,
  SessionInfo,
  SessionUsage,
  SlashCommand,
  UsageSummary,
} from './types';

export type AvatarStyle = 'buddy' | 'dots';

/** Where a file link in a reply opens (`opencodeHub.fileLinks.open`): the editor in front, to the side, or a preview tab. */
export type FileLinkMode = 'here' | 'side' | 'preview';
export const FILE_LINK_MODES: FileLinkMode[] = ['here', 'side', 'preview'];

/** Everything the chat view renders. The host owns it; the webview holds a mirror. */
export interface ViewState {
  engine: EngineId;
  engines: EngineStatus[];
  capabilities: EngineCapabilities;
  sessions: SessionInfo[];
  /** Saved sessions of the other engines in this workspace, so the history shows everything. */
  /** The project folder that is open (the first workspace folder), when there is one. */
  folder: string | undefined;
  otherSessions: SessionInfo[];
  /**
   * Sessions of the user's other projects, from every engine's store, each with its `directory`.
   * `undefined` until the history asks for them (`sessionsAll`): it is only needed for "All projects".
   */
  allSessions: SessionInfo[] | undefined;
  /** A session of another project that is open to read. Continuing it happens in its own folder. */
  peek: { session: SessionInfo; messages: ChatMessage[] } | undefined;
  /** "Suggested next": one task the agent left alone in the latest turn of the open session (see `followUp.ts`). */
  suggestion: NextTask | undefined;
  sessionId: string | undefined;
  messages: ChatMessage[];
  activity: SessionActivity;
  activityDetail: string | undefined;
  /** What the open session's turn left running in the background, where the engine reports it (see `src/shared/turnStatus.ts`). */
  background: BackgroundState;
  /** Since when the open turn has been kept open only for its agents (the engine called it idle already). */
  agentsWaitingSince: number | undefined;
  providers: ProviderInfo[];
  model: ModelRef | undefined;
  /** Thinking effort chosen for the model (one of its `efforts`); undefined means the model's default. */
  effort: string | undefined;
  agents: AgentInfo[];
  agent: string | undefined;
  commands: SlashCommand[];
  mcp: McpServerInfo[];
  attachments: Attachment[];
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
  /** Messages waiting to be sent later, in this workspace, soonest first. */
  scheduled: ScheduledMessage[];
  sessionUsage: SessionUsage | undefined;
  usage: UsageSummary | undefined;
  /** `moves`: `opencodeHub.avatar.moves` (see `src/shared/avatarMoves.ts`); absent means all. */
  avatar: { enabled: boolean; style: AvatarStyle; moves?: MovesSetting };
  /** Something the companion shows that the rest of the state does not say: a rewind or fork, a compaction. Its `nonce` goes up each time. */
  companionCue: { kind: 'rewind' | 'compact'; nonce: number } | undefined;
  /** Tint the chat's frame with the colour of the model's provider (Claude orange, OpenAI green, …). */
  providerColors: boolean;
  /** The file open in the editor (and its selected lines), offered as context with one click. */
  activeFile: { path: string; name: string; selection?: { startLine: number; endLine: number } } | undefined;
  /** Text scale of the chat (1 = VS Code's font size). */
  zoom: number;
  /** Draw `html-preview` blocks of a reply in the chat, and offer Preview on HTML and SVG code blocks. */
  htmlPreview: boolean;
  trusted: boolean;
  /** Bumped when the host wants the webview to open a panel (e.g. from a command). */
  /** The last turn failed or was stopped, so the chat offers to send the message again. */
  canRetry: boolean;
  /** Models picked lately for the active engine, newest first. */
  recentModels: ModelRef[];
  /** Account sign-in of the active engine (Claude Code, Codex); undefined for engines without one. */
  auth: AuthStatus | undefined;
  /** Ask before tools run (default), or proceed without asking. */
  approvals: ApprovalMode;
  panel: { name: 'none' | 'sessions' | 'mcp' | 'usage' | 'models' | 'feedback' | 'bookmarks' | 'notifications' | 'changes' | 'secrets' | 'protected' | 'dictation' | 'git' | 'agentSetup'; nonce: number };
  /** Ids of the replies bookmarked in the open session, oldest bookmark first. Kept on this machine. */
  bookmarks: string[];
  /** What the feedback form would attach: versions, OS and engine states. Filled when the form opens. */
  diagnostics: string;
  /** Kind and text the feedback form starts with (from `/feedback <text>` or "Report a problem"). */
  feedbackDraft: { kind: FeedbackKind; text: string } | undefined;
  notice: { level: 'info' | 'warn' | 'error'; text: string; nonce: number } | undefined;
  loading: boolean;
  /** Whether the model list of the active engine is there, still being fetched, or could not be fetched. */
  modelList: ModelListState;
  /** Sessions of every engine that need the user, are working, or finished unseen; most urgent first. */
  attention: AttentionItem[];
  /** Which events are told, and how far (see `src/shared/attention.ts`). */
  notify: NotifySettings;
  /** Keeping the computer from sleeping while agents work: the setting, and whether it is held now. */
  keepAwake: AwakeState;
  /** Messages handed to the agent while it works ("Steer now") that it has not read yet. */
  steering: SteerMessage[];
  /** Ids of the open conversation's user messages that were steering messages (labelled as such). */
  steered: string[];
  /** Engines for which "Stop and send" goes ahead without asking (`capabilities.steer` false). */
  steerNoAsk: EngineId[];
  /** What the agent changed in the workspace in the open session, turn by turn, and the review of it. */
  changes: ChangesState;
  /** Whether this folder can have worktree sessions, and the ones it has (see `src/shared/worktree.ts`). */
  worktrees: WorktreeState;
  /** "Compare with…": the model the next message is compared with, and the comparisons of the open session. */
  compare: CompareState;
  /** The open session's plan that waits for the user (or is being revised), shown as a document. */
  plan: PlanDoc | undefined;
  /** Monthly spend and budget, the paused debugger, failing tests and the goal (see `src/shared/workflow.ts`). */
  workflow: WorkflowState;
  /** OpenHub's own states of this folder's sessions, by `engine|sessionId` (see `src/shared/sessionStates.ts`). */
  sessionMarks: Record<string, SessionMark>;
  /** Where file links in replies open. Ctrl/Cmd-click always opens to the side. */
  fileLinks: FileLinkMode;
  /** The changed-files card under a turn starts open (`opencodeHub.changes.cardStartsOpen`); otherwise it starts folded to one line. */
  changesCardOpen: boolean;
  /** The secret check, saved secrets and the agent's requests with them that wait for the user (see `src/shared/vault.ts`). */
  secrets: SecretsView;
  /** The clean environment, protected files and the command guard (see `src/shared/guard.ts`). */
  guard: GuardState;
  /** Dictation through the OpenHub Voice add-on: whether it is there, the settings, a recording (see `src/shared/voice.ts`). */
  dictation: DictationView;
  /** Features whose "NEW" tag still shows: the user has not clicked them yet (`src/shared/newFeatures.ts`). */
  newFeatures: NewFeature[];
  /** No AI co-author on commits and pull requests: the setting, what the hook removed, notes under turns (`src/shared/gitAttribution.ts`). */
  git: GitAttributionView;
  /** Optional agent setup: skills and MCP servers from OpenHub's pinned catalog (see `src/shared/agentSetup.ts`). */
  agentSetup: AgentSetupView;
}

export type HostToWebview =
  | { type: 'state'; state: ViewState }
  | { type: 'patch'; patch: Partial<ViewState> }
  | { type: 'event'; event: EngineEvent }
  /** Streaming events coalesced by the host (one message per ~frame instead of one per token). */
  | { type: 'events'; events: EngineEvent[] }
  | { type: 'fileResults'; requestId: number; files: { path: string; relative: string }[] }
  /** `messages` is left out when the engine keeps no session for its agents; `error` when reading it failed. */
  | { type: 'agentTranscript'; requestId: number; messages?: ChatMessage[]; error?: string }
  | { type: 'insertText'; text: string }
  /** The answer to a side question (`aside`); `error` when it could not be answered. */
  | { type: 'asideAnswer'; requestId: number; text?: string; error?: string; model?: string; cost?: number; tokens?: number; branched: boolean }
  | { type: 'focusInput' }
  /** The unsent text kept for `key` (engine and session), in answer to `draftLoad`; empty when there is none. */
  | { type: 'draft'; key: string; text: string; /** A secret was taken out of this draft when it was kept. */ masked?: boolean }
  /** The view was shown or hidden; lets the webview pause animation while nobody can see it. */
  | { type: 'visible'; visible: boolean }
  /** A short sound with a notification, when the user turned it on. */
  | { type: 'chime' }
  /** The side-by-side tab of a comparison (only that tab gets it). */
  | { type: 'compareTab'; run: CompareRun }
  /** What the OpenHub Voice add-on heard of the recording in progress: levels, partial and final text, how it stopped. */
  | { type: 'voice'; event: VoiceEvent }
  /** The dictation shortcut, from VS Code's keybinding (the webview also sees the key itself while it has the focus). */
  | { type: 'dictateKey' };

export type WebviewToHost =
  | { type: 'ready' }
  /** Dictation: the mic, the add-on offer, the speech model, the settings sheet. */
  | { type: 'dictation'; action: DictationAction }
  /** The user clicked a place that carried a "NEW" tag: the tag goes away for good. */
  | { type: 'seenFeature'; id: NewFeature }
  /** The "Commits and pull requests" sheet and the chat's notes about commits and pull requests. */
  | { type: 'git'; action: GitAction }
  /** Agent setup: open the sheet, install, remove, link, ask for a catalog entry (see `src/ui/agentSetup.ts`). */
  | { type: 'agentSetup'; action: AgentSetupAction }
  /** Spend and budget, debugger and test context, goal mode. */
  | { type: 'workflow'; action: WorkflowAction }
  /** Start the next session in a git worktree of its own (made when its first message is sent); `false` takes it back. */
  | { type: 'worktreeNext'; on: boolean }
  | { type: 'worktreeAction'; engine: EngineId; sessionId: string; action: WorktreeAction }
  /** "Compare with…" in the model popup: pick the second model for the next message. */
  | { type: 'compareWith' }
  | { type: 'compareClear' }
  | { type: 'compareAction'; runId: string; action: CompareAction; side?: 'a' | 'b' | 'c' }
  /** Open a changed file as a diff and review from there: of a turn, or of the whole session without `turnId`. */
  | { type: 'reviewChanges'; turnId?: string; path?: string }
  /** Mark changed files as kept (all of the turn's or session's without `paths`). Nothing is committed. */
  | { type: 'keepChanges'; turnId?: string; paths?: string[] }
  /** Put changed files back to how they were before the turn (or the session); the user's later edits stay. */
  | { type: 'undoChanges'; turnId?: string; paths?: string[] }
  /** `secrets`: what the user chose on the secret card for each secret the message has. */
  | { type: 'send'; text: string; secrets?: SecretDecision[] }
  /** Send the message later: at `at`, or as soon as the chat is free when that time has passed. */
  | { type: 'schedule'; text: string; at: number; secrets?: SecretDecision[] }
  | { type: 'scheduledSendNow'; id: string }
  | { type: 'scheduledReschedule'; id: string; at: number }
  | { type: 'scheduledCancel'; id: string }
  /** Take a scheduled message back into the message box to change it. */
  | { type: 'scheduledEdit'; id: string }
  /** Change a queued message's text where it is. */
  | { type: 'scheduledUpdate'; id: string; text: string }
  /** Move a queued message to `index` in its conversation's queue. */
  | { type: 'scheduledMove'; id: string; index: number }
  /** Undo of Remove: put the message back. */
  | { type: 'scheduledRestore'; item: ScheduledMessage }
  /** Hand the message box's text to the agent while it works; `stop`: stop the reply first and send it next. */
  | { type: 'steer'; text: string; stop?: boolean; secrets?: SecretDecision[] }
  | { type: 'steerQueued'; id: string; stop?: boolean }
  /** "Don't ask again" on the Stop and send card. */
  | { type: 'steerNoAsk'; engine: EngineId; on: boolean }
  /** The user has started writing a message (sent once per message, not per key). */
  | { type: 'composing' }
  /** The message box's unsent text for `key` (`engine:session`), kept so it survives a reload; empty forgets it. */
  | { type: 'draftSave'; key: string; text: string }
  /** Ask for the unsent text kept for `key`, after the view (re)loads. */
  | { type: 'draftLoad'; key: string }
  | { type: 'abort' }
  /** The waiting strip's Details: stop one background task (engines that can), or open everything it has printed. */
  | { type: 'backgroundStop'; taskId: string }
  | { type: 'backgroundOutput'; taskId: string }
  /** A `!` command's card: stop it, hand its output to the agent with the next message, or open its full log. */
  | { type: 'shellStop'; id: string }
  | { type: 'shellSend'; id: string }
  | { type: 'shellLog'; id: string }
  /** A side question: answered apart from the conversation and not added to it. Answered with `asideAnswer`. */
  | { type: 'aside'; requestId: number; text: string; quote?: string }
  | { type: 'asideStop'; requestId: number }
  /** "Keep computer awake" in the "/" menu. */
  | { type: 'setKeepAwake'; mode?: AwakeMode; hours?: number; screen?: boolean }
  | { type: 'retry' }
  /** From a message of the user's: start a new session that ends before it, optionally with the files put back too. */
  | { type: 'forkFrom'; messageId: string; rewind: boolean }
  /** Put the files back to how they were before a message; the conversation stays. */
  | { type: 'rewindCode'; messageId: string }
  /** Take this session back to before a message; files stay, and the full conversation is kept in the history. */
  | { type: 'rewindSession'; messageId: string }
  /** Bookmark a reply of the open session, or take the bookmark off. */
  | { type: 'bookmark'; messageId: string; on: boolean }
  | { type: 'newSession' }
  /** `engine`: a session of another engine; the chat switches to that engine first. */
  | { type: 'switchSession'; sessionId: string; engine?: EngineId }
  | { type: 'deleteSession'; sessionId: string; engine?: EngineId }
  /** The history panel opened: reload the other engines' sessions. */
  | { type: 'sessionsRefresh' }
  /** List the sessions of the other projects too. */
  | { type: 'sessionsAll' }
  /** Read a session of another project (one of `allSessions`). */
  | { type: 'peekSession'; sessionId: string; engine: EngineId }
  | { type: 'peekClose' }
  /** Open the folder of a session of another project, and that session in it. */
  | { type: 'openSessionFolder'; sessionId: string; engine: EngineId }
  | { type: 'renameSession'; sessionId: string; title: string }
  | { type: 'setEngine'; engine: EngineId }
  | { type: 'setModel'; model: ModelRef }
  | { type: 'setEffort'; effort: string | null }
  /** The model picker was opened: a good moment to check the list is current. */
  | { type: 'modelsShown' }
  | { type: 'setAgent'; agent: string }
  | { type: 'pickFiles' }
  | { type: 'addAttachment'; attachment: Attachment }
  /** `files`: what a drop carried of the files themselves, for paths the extension's machine cannot read. */
  | { type: 'addPaths'; paths: string[]; files?: Attachment[] }
  | { type: 'removeAttachment'; id: string }
  /** The + menu's terminal, GitHub and PDF items; `url` is a pasted GitHub link. */
  | { type: 'addContext'; kind: 'terminalOutput' | 'terminalSelection' | 'github' | 'pdf'; url?: string }
  /** The buttons of the "Suggested next" card. */
  | { type: 'suggestion'; id: string; action: 'new' | 'here' | 'dismiss' }
  | { type: 'searchFiles'; requestId: number; query: string }
  | { type: 'mcpToggle'; name: string; enabled: boolean }
  | { type: 'mcpRefresh' }
  | { type: 'permissionReply'; requestId: string; reply: PermissionReply }
  | { type: 'questionReply'; requestId: string; answers: string[][] | null }
  /** An MCP server's form (a question with `form`): Send (`accept` with the content), Decline, or Cancel the call. */
  | { type: 'formReply'; requestId: string; action: 'accept' | 'decline' | 'cancel'; content?: Record<string, string | number | boolean> }
  /** The plan document: open its tab, comment on lines, edit it, approve it or send the comments back. */
  | { type: 'planOpen' }
  | { type: 'planComment'; line: number; endLine?: number; text: string }
  | { type: 'planCommentEdit'; id: string; text: string }
  | { type: 'planCommentRemove'; id: string }
  /** The user's own version of the plan; `null` goes back to the agent's. */
  | { type: 'planEdit'; text: string | null }
  | { type: 'planApprove' }
  | { type: 'planSendComments' }
  | { type: 'planDismiss' }
  /** From the banner: Deny, or Allow once a short command of another session. */
  | { type: 'attentionReply'; requestId: string; reply: 'once' | 'reject' }
  /** Open the next session that needs the user. */
  | { type: 'nextAttention' }
  | { type: 'setNotify'; levels?: Partial<Record<AttentionEvent, NotifyLevel>>; sound?: boolean; badgeUnseen?: boolean }
  | { type: 'testNotification' }
  | { type: 'usageRefresh' }
  | { type: 'usageReset' }
  /** `to: 'side'`: Ctrl/Cmd-click, which opens to the side whatever the setting says. */
  | { type: 'openFile'; path: string; to?: 'side' }
  /** A History row's star, hold and done (and back), or Dismiss on the card after a reload. */
  | { type: 'sessionMark'; engine: EngineId; sessionId: string; action: MarkAction }
  /** The card under a turn a reload cut off: Continue, Try again from the start, or Dismiss. */
  | { type: 'resumeTurn'; action: 'continue' | 'retry' | 'dismiss' }
  /** "Open file links" in the / menu. */
  | { type: 'setFileLinks'; mode: FileLinkMode }
  | { type: 'openExternal'; url: string }
  | { type: 'copy'; text: string }
  /** A step's complete output, to read in an editor tab. */
  | { type: 'openText'; text: string }
  /** Everything a sub-agent did, from the session it ran in. Answered with `agentTranscript`. */
  | { type: 'agentTranscript'; requestId: number; childSessionId: string }
  | { type: 'insertCode'; text: string }
  /** Save a rendered preview as a self-contained HTML file. */
  | { type: 'saveHtml'; html: string }
  | { type: 'setAvatar'; enabled?: boolean; style?: AvatarStyle; moves?: MovesSetting }
  | { type: 'moveView'; to: 'left' | 'right' | 'editor' }
  | { type: 'zoom'; delta: number }
  | { type: 'manageProviders' }
  /** Sign in with the engine's own account (Claude / ChatGPT), in a terminal. */
  | { type: 'signIn'; deviceCode?: boolean }
  /** Store an API key for the active engine and switch it to API-key mode. */
  | { type: 'useApiKey' }
  /** Account options: sign in, API key, sign out. */
  | { type: 'accountMenu' }
  | { type: 'setApprovals'; mode: ApprovalMode }
  | { type: 'restartEngine' }
  /** The guard's cards and the Protected files panel. */
  | { type: 'guard'; guard: GuardAction }
  /** "Try again" in the model picker, after the list could not be loaded. */
  | { type: 'retryModels' }
  /** Attach a condensed copy of a saved session to the next message. */
  | { type: 'attachSession'; sessionId: string; engine?: EngineId }
  /** Close a message the extension wrote itself (/help, /doctor). */
  | { type: 'dismissMessage'; id: string }
  /** Attach the file open in the editor, or its selected lines. */
  | { type: 'addActiveFile' }
  /** Add a model by name (Claude Code, Codex). */
  | { type: 'addModel' }
  /** Open the feedback form. */
  | { type: 'openFeedback'; kind?: FeedbackKind }
  /** Open a pre-filled GitHub issue in the browser. */
  | { type: 'feedback'; kind: FeedbackKind; title: string; description: string; includeDiagnostics: boolean; /** Copy the link instead of opening the browser. */ copyLink?: boolean }
  | { type: 'openSettings' }
  /** Sent once the companion is on screen; tells the host which renderer the webview ended up with. */
  | { type: 'avatarReady'; renderer: 'webgl' | '2d' }
  | { type: 'log'; level: 'info' | 'warn' | 'error'; message: string }
  /** Saved secrets panel: Copy (after the webview's confirm), Replace… and Add secret… (VS Code input boxes), Remove. */
  | { type: 'vaultAction'; action: 'copy' | 'replace' | 'remove' | 'add'; name?: string }
  /** An agent's request with a saved secret: Allow once, Deny, or See change (opens the body or a diff). */
  | { type: 'vaultAnswer'; id: string; answer: 'once' | 'deny' | 'see' };

/**
 * Webview messages travel as JSON, which drops keys whose value is `undefined`. A patch that
 * clears a field (no session, no open file, no notice) would then never arrive, and the chat
 * would keep showing the old value. Cleared fields are sent as `null`; the webview's store
 * turns them back into `undefined`.
 */
export function clearedAsNull<T extends object>(patch: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) out[k] = v === undefined ? null : v;
  return out as T;
}
