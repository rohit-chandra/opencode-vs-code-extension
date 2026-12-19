import { useEffect, useState } from 'preact/hooks';
import { providerBrand } from '../../src/shared/providerColors';
import { ENGINE_LABELS } from '../../src/shared/types';
import { AgentMapPanel } from './components/AgentMap';
import { OPEN_AGENTS } from './agentOpen';
import { Composer, droppedPaths, fileToAttachment } from './components/Composer';
import type { Attachment } from '../../src/shared/types';
import { MessageList } from './components/Messages';
import { AsideSheet } from './components/Aside';
import { ChangesPanel } from './components/Changes';
import { PeekView } from './components/Peek';
import { FeedbackPanel, McpPanel, ModelDetailsSheet, SessionsPanel, UsagePanel, BookmarksPanel } from './components/Panels';
import type { PanelName } from './components/Panels';
import { AttentionBanner, AttentionMark, NotificationsPanel, historyCount, useChime } from './components/Attention';
import { Requests } from './components/Requests';
import { SavedSecretsPanel, VaultAsks } from './components/Secrets';
import { EnvNoticeCard, OPEN_PROTECTED, ProtectedPanel } from './components/Guard';
import { Roamer } from './components/Roamer';
import { DictationOffer, DictationSheet } from './components/Dictation';
import { GitSheet } from './components/GitAttribution';
import { AgentSetupOffer, AgentSetupSheet } from './components/AgentSetup';
import { BackgroundPanel, WaitingStrip } from './components/Waiting';
import { isWaitingKind, statusElapsed } from '../../src/shared/turnStatus';
import { Scheduled } from './components/Scheduled';
import { Queue } from './components/Queue';
import { BudgetPopupHost, WorkflowCards } from './components/Workflow';
import { shortAge } from './format';
import { WAITING_GAZE, deriveMood, moodDeadline, statusLine, useAgents, useFileDrag, useFitMenus, useStore, useTick } from './hooks';
import { IconAgent, IconAwake, IconBranch, IconChevron, IconClock, IconClose, IconHistory, IconHourglass, IconKey, IconPlus, IconUser, IconWarn } from './icons';
import type { ViewState } from '../../src/shared/protocol';
import type { ModelRef } from '../../src/shared/types';
import { setPreviews } from './markdown';
import { send } from './store';

/** How many sessions the welcome screen lists. */
const RECENT_SESSIONS = 5;

/** The welcome screen's way back in: the latest sessions of this project, whichever engine they ran on. */
function Recent({ s }: { s: ViewState }) {
  const recent = [...s.sessions, ...(s.otherSessions ?? [])].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_SESSIONS);
  const marks = new Map(s.attention.map((i) => [`${i.engine}|${i.sessionId}`, i]));
  return (
    <>
      {recent.length > 0 ? (
        <nav class="recent" aria-label="Recent sessions">
          <h2>Recent sessions</h2>
          <ul>
            {recent.map((x) => (
              <li key={`${x.engine}|${x.id}`}>
                <button type="button" class="recent-row" title={x.engine === s.engine ? x.title : `${x.title} (opens in ${ENGINE_LABELS[x.engine]})`} onClick={() => send(x.engine === s.engine ? { type: 'switchSession', sessionId: x.id } : { type: 'switchSession', sessionId: x.id, engine: x.engine })}>
                  <AttentionMark item={marks.get(`${x.engine}|${x.id}`)} />
                  <span class="recent-title">{x.title}</span>
                  <span class="recent-time">{shortAge(x.updatedAt)}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
      ) : (
        <p class="welcome-line">
          Type <kbd>/</kbd> for commands or <kbd>@</kbd> to attach a file.
        </p>
      )}
      {s.auth?.signedIn && (
        <button type="button" class="account-chip" title="Sign-in options" onClick={() => send({ type: 'accountMenu' })}>
          {s.auth.billing === 'apiKey' ? <IconKey size={12} /> : <IconUser size={12} />}
          <span>{s.auth.label ?? 'Signed in'}</span>
          <span class="account-change">Change</span>
        </button>
      )}
    </>
  );
}

const ACCOUNT: Partial<Record<ViewState['engine'], { name: string; plan: string; vendor: string }>> = {
  'claude-code': { name: 'Claude', plan: 'Claude Pro or Max plan', vendor: 'Anthropic' },
  codex: { name: 'ChatGPT', plan: 'ChatGPT Plus or Pro plan', vendor: 'OpenAI' },
};

/** Whether the active engine needs the user to sign in (or fix how it is billed) before chatting. */
function needsAccount(s: ViewState): boolean {
  const a = s.auth;
  if (!a || !ACCOUNT[s.engine]) return false;
  if (a.pending) return true;
  if (a.signedIn === false) return true;
  return a.mode === 'subscription' && a.signedIn === true && a.billing === 'apiKey';
}

/** Sign-in prompt for Claude Code and Codex: the account (subscription) first, an API key as the alternative. */
function AccountPrompt({ s, bar }: { s: ViewState; bar?: boolean }) {
  const a = s.auth!;
  const acc = ACCOUNT[s.engine]!;
  const label = ENGINE_LABELS[s.engine];
  const apiKeyMode = a.mode === 'apiKey';
  const billingKey = a.mode === 'subscription' && a.signedIn === true && a.billing === 'apiKey';
  const title = a.pending ? `Waiting for your ${acc.name} sign-in…` : apiKeyMode ? `Add an API key for ${label}` : billingKey ? `${label} is using an API key` : `Sign in to ${label} with your ${acc.name} account`;
  const text = a.pending
    ? 'Finish signing in in the browser window that opened (the terminal shows the link if it did not). This updates by itself.'
    : apiKeyMode
      ? `${label} is set to use an API key, billed per token by ${acc.vendor}. Signing in with your ${acc.name} account uses your ${acc.plan} instead.`
      : billingKey
        ? `${a.label ? `${a.label}. ` : ''}That is billed per token. Sign in with your ${acc.name} account to use your ${acc.plan} instead.`
        : `Uses your ${acc.plan}: no API key and no per-token charges.`;
  return (
    <div class={`callout account ${bar ? 'auth-bar' : ''} ${a.pending ? 'pending' : ''}`} role="region" aria-label="Account">
      {a.pending ? <span class="spinner" /> : <IconUser size={15} />}
      <div>
        <p class="callout-title">{title}</p>
        <p>{text}</p>
        <div class="callout-actions">
          {apiKeyMode ? (
            <>
              <button type="button" class="btn primary" onClick={() => send({ type: 'useApiKey' })}>
                <IconKey size={12} /> Add API key
              </button>
              <button type="button" class="btn" onClick={() => send({ type: 'signIn' })}>
                Sign in with {acc.name} instead
              </button>
            </>
          ) : (
            <>
              <button type="button" class={`btn ${a.pending ? '' : 'primary'}`} onClick={() => send({ type: 'signIn' })}>
                {a.pending ? 'Open sign-in again' : `Sign in with ${acc.name}`}
              </button>
              {s.engine === 'codex' && (
                <button type="button" class="btn quiet" title="For remote, SSH, WSL or container setups" onClick={() => send({ type: 'signIn', deviceCode: true })}>
                  Use a device code
                </button>
              )}
              <button type="button" class="btn quiet" onClick={() => send({ type: 'useApiKey' })}>
                Use an API key instead
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function App() {
  const s = useStore();
  useFitMenus();
  const [panel, setPanel] = useState<PanelName>('none');
  // The "+" menu of the header (New session, New session in a worktree), where worktrees can be made.
  const [newMenu, setNewMenu] = useState(false);
  useEffect(() => {
    if (!newMenu) return;
    const close = (e: MouseEvent) => {
      if (!e.composedPath().some((el) => el instanceof HTMLElement && el.classList.contains('new-anchor'))) setNewMenu(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setNewMenu(false);
    window.addEventListener('click', close);
    window.addEventListener('keydown', esc);
    return () => (window.removeEventListener('click', close), window.removeEventListener('keydown', esc));
  }, [newMenu]);
  const [toast, setToast] = useState<typeof s.notice>();
  const [openModels, setOpenModels] = useState(0);
  const [detail, setDetail] = useState<ModelRef>();
  const busy = s.activity !== 'idle';
  // Moods such as "speaking" depend on elapsed time, so re-evaluate while they can change.
  useTick(busy || s.loading, 300);
  const [, settle] = useState(0);
  const info = deriveMood(s);
  const { mood, work } = info;
  // What is going on, said in one line above the message box, and only while there is something to say.
  const status = statusLine(info, s);
  const now = Date.now();
  // The turn only waits for a background command or its agents: a strip says so in place of the bare line.
  const waitingFor = info.status && isWaitingKind(info.status.kind) ? info.status : undefined;
  // Timed moods (celebrating, listening, dozing off) end on their own: re-render exactly then.
  useEffect(() => {
    const wait = moodDeadline();
    if (wait === undefined) return;
    const id = setTimeout(() => settle((n) => n + 1), wait + 30);
    return () => clearTimeout(id);
  });
  useEffect(() => {
    document.documentElement.style.setProperty('--oh-zoom', String(s.zoom || 1));
  }, [s.zoom]);
  // Applies to replies drawn from now on; what is on screen keeps its form.
  setPreviews(s.htmlPreview !== false);
  // The frame takes the colour of the model's maker, so the provider is visible at a glance.
  const brand = s.providerColors ? providerBrand(s.engine, s.model) : undefined;
  useEffect(() => {
    const root = document.documentElement;
    if (brand) root.style.setProperty('--oh-provider', brand.color);
    else root.style.removeProperty('--oh-provider');
  }, [brand?.color]);

  useEffect(() => {
    if (!s.panel.nonce) return;
    // The model picker is a popup of the message box now, not a panel.
    if (s.panel.name === 'models') return setOpenModels((n) => n + 1);
    setDetail(undefined);
    setPanel(s.panel.name);
  }, [s.panel.nonce]);
  // "Protected files…" on a Blocked card.
  useEffect(() => {
    const on = () => (setDetail(undefined), setPanel('protected'));
    window.addEventListener(OPEN_PROTECTED, on);
    return () => window.removeEventListener(OPEN_PROTECTED, on);
  }, []);
  // An agent's line in a reply asks for its transcript: the map opens on it.
  useEffect(() => {
    const on = () => (setDetail(undefined), setPanel('agents'));
    window.addEventListener(OPEN_AGENTS, on);
    return () => window.removeEventListener(OPEN_AGENTS, on);
  }, []);
  useEffect(() => {
    if (!s.notice) return;
    setToast(s.notice);
    const id = setTimeout(() => setToast(undefined), s.notice.level === 'error' ? 9000 : 4000);
    return () => clearTimeout(id);
  }, [s.notice?.nonce]);

  const engine = s.engines.find((e) => e.engine === s.engine);
  const session = s.sessions.find((x) => x.id === s.sessionId);
  const worktree = s.sessionId ? s.worktrees.list.find((w) => w.engine === s.engine && w.sessionId === s.sessionId) : undefined;
  const agentWorktrees = s.compare.runs.filter((r) => r.kind === 'agents' && !r.kept && !r.discarded).reduce((n, r) => n + r.sides.filter((x) => x.worktree).length, 0);
  const empty = s.messages.length === 0 && s.compare.runs.length === 0;
  const drag = useFileDrag(s.sessionId);
  const agents = useAgents(s);
  const waiting = historyCount(s);
  useChime();
  const toggle = (name: PanelName) => setPanel((p) => (p === name ? 'none' : name));

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    drag.end();
    const dt = e.dataTransfer;
    if (!dt) return;
    const paths = droppedPaths(dt);
    // A drop from outside VS Code carries the files themselves. Their content goes along: the
    // extension may run on another machine (WSL, SSH, a container) that cannot read their paths.
    void Promise.all([...dt.files].map(fileToAttachment)).then((read) => {
      const files = read.filter((a): a is Attachment => !!a);
      if (paths.length) send({ type: 'addPaths', paths, ...(files.length ? { files } : {}) });
      else for (const attachment of files) send({ type: 'addAttachment', attachment });
    });
  };

  // A session of another project is open to read: it takes the whole view, and the chat is untouched underneath.
  if (s.peek) return <PeekView s={s} brand={brand?.id} />;

  return (
    <div
      class={`app ${empty ? 'is-empty' : 'has-messages'} ${s.avatar.enabled ? 'with-avatar' : 'no-avatar'} ${brand ? 'branded' : ''} ${s.capabilities.forkAt || s.capabilities.rewind ? '' : 'no-rewind'}`}
      data-provider={brand?.id}
      onDragOver={drag.over}
      onDragLeave={drag.leave}
      onDrop={onDrop}
    >
      <header class="topbar">
        <button type="button" class="session-btn" title="Switch or rename the session" aria-haspopup="dialog" onClick={() => toggle('sessions')}>
          <span class="session-title">{session?.title ?? 'New session'}</span>
          <IconChevron size={12} />
        </button>
        {worktree ? (
          <span class="branch-chip" tabIndex={0} title={`This session works in its own git worktree: ${worktree.path}, branch ${worktree.branch} (from ${worktree.base}). Your project folder is not touched.`}>
            <IconBranch size={12} />
            <span class="branch-name">{worktree.branch.replace(/^openhub\//, '')}</span>
          </span>
        ) : (
          !s.sessionId &&
          s.worktrees.next && (
            <span class="branch-chip next" title="The first message makes a git worktree on a new branch for this session.">
              <IconBranch size={12} />
              <span class="branch-name">new worktree</span>
              <button type="button" class="icon-btn" aria-label="Start in the project folder instead" title="Start in the project folder instead" onClick={() => send({ type: 'worktreeNext', on: false })}>
                <IconClose size={10} />
              </button>
            </span>
          )
        )}
        {agentWorktrees > 0 && (
          <span class="branch-chip" title={`${agentWorktrees} agents of a comparison are working in worktrees of their own.`}>
            <IconBranch size={12} />
            <span class="branch-name">{agentWorktrees} worktrees</span>
          </span>
        )}
        <span class="spacer" />
        {(s.keepAwake.holding || s.keepAwake.note) && (
          <span
            class={`awake-chip ${s.keepAwake.holding ? '' : 'off'}`}
            role="status"
            tabIndex={0}
            title={s.keepAwake.holding ? `Keeping this computer from sleeping while the work runs${s.keepAwake.screen ? ', with the screen on' : ''}. The screen ${s.keepAwake.screen ? 'stays on' : 'can still turn off'}. Change it in the "/" menu, Keep computer awake.` : s.keepAwake.note}
          >
            <IconAwake size={12} />
            <span>{s.keepAwake.holding ? 'Awake' : 'May sleep'}</span>
          </span>
        )}
        <button type="button" class={`icon-btn history-btn ${panel === 'sessions' ? 'on' : ''} ${waiting ? 'has-count' : ''}`} title={waiting ? `History: ${waiting === 1 ? '1 session' : `${waiting} sessions`} to look at` : 'History'} aria-label={waiting ? `History, ${waiting} to look at` : 'History'} onClick={() => toggle('sessions')}>
          <IconHistory />
          {waiting > 0 && <span class="count-badge">{waiting}</span>}
        </button>
        <span class="menu-anchor new-anchor">
          <button
            type="button"
            class={`icon-btn ${newMenu ? 'on' : ''}`}
            title="New session"
            aria-label="New session"
            aria-haspopup={s.worktrees.available ? 'menu' : undefined}
            aria-expanded={s.worktrees.available ? newMenu : undefined}
            onClick={() => {
              setPanel('none');
              if (s.worktrees.available) return setNewMenu(!newMenu);
              send({ type: 'newSession' });
            }}
          >
            <IconPlus />
          </button>
          {newMenu && (
            <div class="menu new-menu" role="menu" aria-label="New session">
              <button type="button" role="menuitem" class="menu-item" onClick={() => (setNewMenu(false), send({ type: 'worktreeNext', on: false }), send({ type: 'newSession' }))}>
                <IconPlus size={13} />
                <span class="menu-text">
                  <span class="menu-label">New session</span>
                </span>
              </button>
              <button type="button" role="menuitem" class="menu-item two-line new-worktree" onClick={() => (setNewMenu(false), send({ type: 'newSession' }), send({ type: 'worktreeNext', on: true }))}>
                <IconBranch size={13} />
                <span class="menu-text">
                  <span class="menu-label">New session in a worktree</span>
                  <span class="menu-desc">Its own branch and folder, so two agents can edit at once</span>
                </span>
              </button>
            </div>
          )}
        </span>
      </header>

      <div class="body">
        {empty ? (
          <div class="welcome">
            <div class="brand-mark">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke-width="3" stroke-linecap="round" aria-hidden="true">
                <path d="M12 3a9 9 0 0 1 9 9" stroke="#D97757" />
                <path d="M21 12a9 9 0 0 1-9 9" stroke="#E8C547" />
                <path d="M12 21a9 9 0 0 1-8-13" stroke="#22d3ee" />
              </svg>
              <h1>OpenHub</h1>
            </div>
            {engine?.state === 'unavailable' ? (
              <div class="callout" role="alert">
                <IconWarn size={15} />
                <div>
                  <p class="callout-title">{ENGINE_LABELS[s.engine]} is not available</p>
                  <p>{engine.detail}</p>
                  <div class="callout-actions">
                    <button type="button" class="btn primary" onClick={() => send({ type: 'restartEngine' })}>
                      Try again
                    </button>
                    {(s.engine === 'direct' || s.engine === 'opencode') && (
                      <button type="button" class="btn" onClick={() => send({ type: 'manageProviders' })}>
                        Sign in or add a provider
                      </button>
                    )}
                    <button type="button" class="btn quiet" onClick={() => send({ type: 'send', text: '/engine' })}>
                      Switch engine
                    </button>
                  </div>
                </div>
              </div>
            ) : !s.trusted ? (
              <div class="callout" role="alert">
                <IconWarn size={15} />
                <div>
                  <p class="callout-title">Workspace not trusted</p>
                  <p>Agents can read files and run tools here, so chat stays off until you trust this workspace.</p>
                </div>
              </div>
            ) : needsAccount(s) ? (
              <AccountPrompt s={s} />
            ) : (
              <>
                <EnvNoticeCard />
                <Recent s={s} />
                <DictationOffer s={s} />
                <AgentSetupOffer s={s} />
              </>
            )}
          </div>
        ) : (
          <MessageList messages={s.messages} busy={busy} canRetry={s.canRetry} steered={s.steered} steering={s.steering.filter((m) => m.sessionId === s.sessionId)} />
        )}

        {empty && (s.workflow.testCard || s.workflow.budgetCard) && (
          <div class="wf-empty-cards">
            <WorkflowCards />
          </div>
        )}
        {!empty && needsAccount(s) && <AccountPrompt s={s} bar />}

        {waitingFor ? (
          <WaitingStrip s={s} status={waitingFor} agents={agents} now={now} onDetails={() => (setDetail(undefined), setPanel('background'))} />
        ) : (
          status && (
            <div class={`status-line ${mood === 'sad' ? 'bad' : ''}`} data-kind={info.status?.kind}>
              {/* One icon per state: only what is being computed spins. */}
              {info.status ? (
                info.status.icon === 'spinner' ? (
                  <span class="spinner status-icon" />
                ) : info.status.icon === 'clock' ? (
                  <IconClock size={13} class="status-icon" />
                ) : info.status.icon === 'agents' ? (
                  <IconAgent size={13} class="status-icon" />
                ) : (
                  <IconHourglass size={13} class="status-icon" />
                )
              ) : (
                busy && mood !== 'waiting' && <span class="spinner" />
              )}
              <span class="status-text" aria-live="polite">
                {info.status ? info.status.text : status}
              </span>
              {info.status?.code && <code class="status-code">{info.status.code}</code>}
              {/* Counts from when this state began. It changes every second, so it is not read out. */}
              {info.status && statusElapsed(info.status, now) && (
                <span class="status-time" aria-hidden="true">
                  · {statusElapsed(info.status, now)}
                </span>
              )}
            </div>
          )
        )}

        {panel === 'background' && <BackgroundPanel s={s} agents={agents} now={now} onClose={() => setPanel('none')} />}

        {panel === 'sessions' && <SessionsPanel s={s} onClose={() => setPanel('none')} />}
        {detail && <ModelDetailsSheet s={s} model={detail} onClose={() => setDetail(undefined)} onBack={() => (setDetail(undefined), setOpenModels((n) => n + 1))} />}
        {panel === 'mcp' && <McpPanel s={s} onClose={() => setPanel('none')} />}
        {panel === 'usage' && <UsagePanel s={s} onClose={() => setPanel('none')} />}
        {panel === 'feedback' && <FeedbackPanel key={s.panel.nonce} s={s} onClose={() => setPanel('none')} />}
        {panel === 'bookmarks' && <BookmarksPanel s={s} onClose={() => setPanel('none')} />}
        {panel === 'agents' && <AgentMapPanel s={s} turn={agents} onClose={() => setPanel('none')} />}
        {panel === 'notifications' && <NotificationsPanel s={s} onClose={() => setPanel('none')} />}
        {panel === 'changes' && <ChangesPanel s={s} onClose={() => setPanel('none')} />}
        {panel === 'secrets' && <SavedSecretsPanel s={s} onClose={() => setPanel('none')} />}
        {panel === 'protected' && <ProtectedPanel s={s} onClose={() => setPanel('none')} />}
        {panel === 'dictation' && <DictationSheet s={s} onClose={() => setPanel('none')} />}
        {panel === 'git' && <GitSheet s={s} onClose={() => setPanel('none')} />}
        {panel === 'agentSetup' && <AgentSetupSheet s={s} onClose={() => setPanel('none')} />}
        <AsideSheet s={s} />
        <BudgetPopupHost s={s} />

        {toast && (
          <div class={`toast ${toast.level}`} role={toast.level === 'error' ? 'alert' : 'status'}>
            <span>{toast.text}</span>
            <button type="button" class="icon-btn" aria-label="Dismiss" onClick={() => setToast(undefined)}>
              <IconClose size={12} />
            </button>
          </div>
        )}
        {drag.dragging && <div class="drop-hint">Drop to attach (hold Shift when dragging from the Explorer)</div>}
      </div>

      {s.avatar.enabled && <Roamer mood={mood} work={work} style={s.avatar.style} accent={brand?.color} hidden={panel !== 'none' || !!detail} gaze={info.gazeHeld ? WAITING_GAZE : undefined} moves={s.avatar.moves} />}
      <Requests permissions={s.permissions} questions={s.questions} plan={s.plan} />
      <VaultAsks s={s} />
      {panel === 'none' && !detail && <AttentionBanner s={s} />}
      <Scheduled s={s} />
      <Queue s={s} />
      <Composer s={s} agents={agents} waiting={waitingFor?.kind} openModels={openModels} onOpenPanel={(p) => (setDetail(undefined), setPanel((now) => (p === 'agents' && now === 'agents' ? 'none' : p)))} onModelDetails={(ref) => (setPanel('none'), setDetail(ref))} />
    </div>
  );
}
