import type { ComponentChildren } from 'preact';
import { MonthView, monthTitle } from './Workflow';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ViewState } from '../../../src/shared/protocol';
import { FEEDBACK_KINDS } from '../../../src/shared/feedback';
import type { FeedbackKind } from '../../../src/shared/feedback';
import { engineBrand } from '../../../src/shared/providerColors';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { McpServerInfo, TokenUsage, UsageRow } from '../../../src/shared/types';
import { compact, contextAfter, costText, dayLabel, money, relativeTime, tokensAll, tokensCached, tokensIn, tokensOut, usageDetail } from '../format';
import { IconChevron, IconClock, IconClose, IconFolder, IconLink, IconOpen, IconPencil, IconPlus, IconRefresh, IconSearch, IconTrash, IconWarn, IconBranch } from '../icons';
import { folderName, otherProjects } from '../../../src/shared/projects';
import { send } from '../store';
import { ModelDetails } from './ModelDetails';
import { AttentionMark, attentionKey } from './Attention';
import { HISTORY_TABS, markKey, rowFlag, tabCounts, tabRows } from '../../../src/shared/sessionStates';
import type { HistoryTab, MarkAction, RowFlag, SessionMark } from '../../../src/shared/sessionStates';
import type { EngineId, SessionInfo } from '../../../src/shared/types';
import { IconAsked, IconDone, IconHold, IconResume, IconStar, IconTriangle } from '../sessionIcons';
import '../styles/sessions.css';

export type PanelName = 'none' | 'background' | 'sessions' | 'mcp' | 'usage' | 'feedback' | 'agents' | 'bookmarks' | 'notifications' | 'changes' | 'secrets' | 'protected' | 'dictation' | 'git' | 'agentSetup';

export function Sheet({ title, onClose, onBack, actions, children }: { title: string; onClose: () => void; onBack?: () => void; actions?: ComponentChildren; children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null);
  // Before the browser paints, so Esc closes a sheet from the moment it can be seen.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    ref.current?.querySelector<HTMLElement>('input, button.sheet-focus')?.focus();
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div class="sheet" ref={ref} role="dialog" aria-label={title}>
      <div class={`sheet-head ${onBack ? 'with-back' : ''}`}>
        {onBack && (
          <button type="button" class="icon-btn sheet-back" aria-label="Back" title="Back" onClick={onBack}>
            <IconChevron />
          </button>
        )}
        <h2>{title}</h2>
        <span class="spacer" />
        {actions}
        <button type="button" class="icon-btn" aria-label="Close" title="Close (Esc)" onClick={onClose}>
          <IconClose />
        </button>
      </div>
      <div class="sheet-body">{children}</div>
    </div>
  );
}

/* ---------------------------------------------------------------- sessions */

export function SessionsPanel({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState('');
  const [scope, setScope] = useState<'all' | 'engine'>('all');
  // This project's sessions (the default), or every project's, grouped by folder.
  const [where, setWhere] = useState<'project' | 'all'>('project');
  const [more, setMore] = useState(false);
  useEffect(() => {
    send({ type: 'sessionsRefresh' });
    // The other projects' sessions are counted under the list, and shown under "All projects".
    send({ type: 'sessionsAll' });
  }, []);
  const usage = useMemo(() => new Map((s.usage?.sessions ?? []).map((u) => [`${u.engine}|${u.sessionId}`, u])), [s.usage]);
  const q = query.trim().toLowerCase();
  const all = scope === 'all' ? [...s.sessions, ...(s.otherSessions ?? [])].sort((a, b) => b.updatedAt - a.updatedAt) : s.sessions;
  // OpenHub's states: tabs (All, Needs you, Working, On hold, Done), stars on top of each.
  const [tab, setTab] = useState<HistoryTab>('all');
  const marks = new Map(s.attention.map((i) => [attentionKey(i), i]));
  const states = s.sessionMarks ?? {};
  // A session that needs you or works but is not listed (yet) still gets its row.
  const known = new Set(all.map((x) => `${x.engine}|${x.id}`));
  const unlisted: SessionInfo[] = s.attention
    .filter((i) => (i.kind === 'needs' || i.kind === 'working' || i.kind === 'waiting') && (scope === 'all' || i.engine === s.engine) && !known.has(attentionKey(i)))
    .map((i) => ({ id: i.sessionId, engine: i.engine, title: i.title, createdAt: i.since, updatedAt: i.since }));
  const pool = [...all, ...unlisted];
  const counts = tabCounts(pool, states, marks);
  const matching = tabRows(pool, tab, states, marks).filter((x) => !q || x.title.toLowerCase().includes(q) || (scope === 'all' && ENGINE_LABELS[x.engine].toLowerCase().includes(q)));
  // Under "All projects" this project is one group among several: its newest few, the rest on request.
  const folded = where === 'all' && !more && !q && matching.length > HERE_ROWS;
  const sessions = folded ? matching.slice(0, HERE_ROWS) : matching;
  const otherCount = s.otherSessions?.length ?? 0;
  const elsewhere = otherProjects((s.allSessions ?? []).filter((x) => scope === 'all' || x.engine === s.engine), q);
  const elsewhereAll = otherProjects(s.allSessions ?? [], '');
  const elsewhereCount = elsewhereAll.reduce((n, g) => n + g.sessions.length, 0);
  const committed = useRef(false);
  // Enter commits and unmounts the input, which then also fires blur: only send once.
  const commit = (id: string) => {
    if (committed.current) return;
    committed.current = true;
    const title = draft.trim();
    if (title && title !== s.sessions.find((x) => x.id === id)?.title) send({ type: 'renameSession', sessionId: id, title });
    setEditing(undefined);
  };
  return (
    <Sheet
      title="Sessions"
      onClose={onClose}
      actions={
        <button type="button" class="btn small" onClick={() => (send({ type: 'newSession' }), onClose())}>
          <IconPlus size={12} /> New
        </button>
      }
    >
      <div class="segmented" role="tablist" aria-label="Which projects">
        <button type="button" role="tab" aria-selected={where === 'project'} class={where === 'project' ? 'on' : ''} onClick={() => setWhere('project')}>
          This project
        </button>
        <button type="button" role="tab" aria-selected={where === 'all'} class={where === 'all' ? 'on' : ''} onClick={() => (setWhere('all'), send({ type: 'sessionsAll' }))}>
          All projects
        </button>
      </div>
      <div class="search with-filter">
        <IconSearch size={13} />
        <input type="text" aria-label="Search sessions" placeholder={where === 'all' ? 'Search sessions in every project' : scope === 'all' ? 'Search sessions' : `Search ${ENGINE_LABELS[s.engine]} sessions`} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
        <select class="engine-filter" aria-label="Which engines" value={scope} onChange={(e) => setScope(e.currentTarget.value === 'engine' ? 'engine' : 'all')}>
          <option value="all">All engines</option>
          <option value="engine">{ENGINE_LABELS[s.engine]}</option>
        </select>
      </div>
      <div class="history-tabs" role="tablist" aria-label="Which sessions">
        {HISTORY_TABS.map((t) => (
          <button type="button" role="tab" key={t.id} data-tab={t.id} aria-selected={tab === t.id} class={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>
            {t.label}
            {counts[t.id] > 0 && <span class="history-tab-count"> {counts[t.id]}</span>}
          </button>
        ))}
      </div>
      {where === 'all' && (
        <div class="project-head here">
          <IconFolder size={13} />
          <span class="project-name">{s.folder ? folderName(s.folder) : 'This project'}</span>
          <span class="project-now">open now</span>
          <span class="project-path">{matching.length === 1 ? '1 session' : `${matching.length} sessions`}</span>
        </div>
      )}
      {sessions.length === 0 && <p class="empty-note">{all.length || unlisted.length ? (q || tab === 'all' ? 'No session matches.' : EMPTY_TAB[tab]) : scope === 'engine' && otherCount ? `No ${ENGINE_LABELS[s.engine]} sessions yet. ${otherCount} from other engines under All engines.` : 'No sessions yet.'}</p>}
      <ul class="list">
        {sessions.map((x) => {
          const u = usage.get(`${x.engine}|${x.id}`);
          const here = x.engine === s.engine;
          const state = states[markKey(x.engine, x.id)];
          const flag = rowFlag(state, marks.get(`${x.engine}|${x.id}`));
          const listed = known.has(`${x.engine}|${x.id}`);
          return (
            <li key={`${x.engine}|${x.id}`} class={`row session ${x.id === s.sessionId ? 'active' : ''} ${state?.star ? 'starred' : ''}`} style={{ '--oh-row': engineBrand(x.engine).color }}>
              <span class="row-bar" aria-hidden="true" />
              {editing === x.id ? (
                <input
                  class="rename"
                  value={draft}
                  aria-label="Session title"
                  ref={(el) => {
                    el?.focus();
                  }}
                  onInput={(e) => setDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commit(x.id);
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      committed.current = true;
                      setEditing(undefined);
                    }
                  }}
                  onBlur={() => commit(x.id)}
                />
              ) : (
                <button type="button" class="row-main" title={here ? undefined : `Opens in ${ENGINE_LABELS[x.engine]}`} onClick={() => (send(here ? { type: 'switchSession', sessionId: x.id } : { type: 'switchSession', sessionId: x.id, engine: x.engine }), onClose())}>
                  <span class="row-title">
                    <AttentionMark item={marks.get(`${x.engine}|${x.id}`)} />
                    {state?.star && (
                      <span class="row-star" role="img" aria-label="High priority" title="High priority">
                        <IconStar size={12} filled />
                      </span>
                    )}
                    {x.title}
                    {s.scheduled.some((m) => m.engine === x.engine && m.sessionId === x.id) && (
                      <span class="row-clock" title="A message is scheduled in this session" aria-label="A message is scheduled in this session">
                        <IconClock size={11} />
                      </span>
                    )}
                  </span>
                  <span class="row-sub">
                    {flag && <FlagLine flag={flag} />}
                    {scope === 'all' && (
                      <span class={`engine-tag ${here ? 'here' : ''} ${s.providerColors ? 'tinted' : ''}`} style={s.providerColors ? { '--oh-tag': engineBrand(x.engine).color } : undefined}>
                        {ENGINE_LABELS[x.engine]}
                      </span>
                    )}
                    {(() => {
                      const wt = s.worktrees.list.find((w) => w.engine === x.engine && w.sessionId === x.id);
                      return wt ? (
                        <span class="branch-tag" title={`Works in the worktree ${wt.path}`}>
                          <IconBranch size={10} />
                          {wt.branch}
                        </span>
                      ) : null;
                    })()}
                    {relativeTime(x.updatedAt)}
                    {u ? `, ${compact(tokensAll(u.usage))} tokens${u.usage.cost ? `, ${money(u.usage.cost)}` : ''}` : ''}
                  </span>
                </button>
              )}
              <span class="row-actions">
                <StateActions engine={x.engine} sessionId={x.id} title={x.title} mark={state} />
                {!(here && x.id === s.sessionId) && listed && (
                  <button type="button" class="icon-btn" title="Use as context: attach a condensed copy to your next message" aria-label={`Use ${x.title} as context`} onClick={() => (send({ type: 'attachSession', sessionId: x.id, engine: x.engine }), onClose())}>
                    <IconLink size={13} />
                  </button>
                )}
                {here && listed && (
                  <button type="button" class="icon-btn" title="Rename" aria-label={`Rename ${x.title}`} onClick={() => {
                      committed.current = false;
                      setDraft(x.title);
                      setEditing(x.id);
                    }}>
                    <IconPencil size={13} />
                  </button>
                )}
                {listed && <button type="button" class="icon-btn" title="Delete" aria-label={`Delete ${x.title}`} onClick={() => send(here ? { type: 'deleteSession', sessionId: x.id } : { type: 'deleteSession', sessionId: x.id, engine: x.engine })}>
                  <IconTrash size={13} />
                </button>}
              </span>
            </li>
          );
        })}
      </ul>
      {folded && (
        <button type="button" class="more-here" onClick={() => setMore(true)}>
          {matching.length - HERE_ROWS} more in this project
        </button>
      )}
      {where === 'all' &&
        tab === 'all' &&
        elsewhere.map((g) => (
          <section key={g.directory} class="project-group" aria-label={`Sessions of ${g.name}`}>
            <div class="project-head">
              <IconFolder size={13} />
              <span class="project-name">{g.name}</span>
              <span class="project-path" title={g.directory}>
                {g.directory}
              </span>
            </div>
            <ul class="list">
              {g.sessions.map((x) => (
                <li key={`${x.engine}|${x.id}`} class="row session elsewhere">
                  <button type="button" class="row-main" title={`Read this session of ${g.name}. It continues in its own folder.`} onClick={() => (send({ type: 'peekSession', sessionId: x.id, engine: x.engine }), onClose())}>
                    <span class="row-title">{x.title}</span>
                    <span class="row-sub">
                      <span class={`engine-tag ${s.providerColors ? 'tinted' : ''}`} style={s.providerColors ? { '--oh-tag': engineBrand(x.engine).color } : undefined}>
                        {ENGINE_LABELS[x.engine]}
                      </span>
                      {relativeTime(x.updatedAt)}
                    </span>
                  </button>
                  <span class="row-actions">
                    <button type="button" class="icon-btn" title="Use as context: attach a condensed copy to your next message" aria-label={`Use ${x.title} as context`} onClick={() => (send({ type: 'attachSession', sessionId: x.id, engine: x.engine }), onClose())}>
                      <IconLink size={13} />
                    </button>
                    <button type="button" class="icon-btn" title={`Open ${g.name} and continue this session there`} aria-label={`Open ${g.name} for ${x.title}`} onClick={() => send({ type: 'openSessionFolder', sessionId: x.id, engine: x.engine })}>
                      <IconOpen size={13} />
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      {where === 'all' && s.allSessions === undefined && (
        <p class="empty-note" role="status">
          <span class="spinner" aria-hidden="true" /> Looking through your other projects…
        </p>
      )}
      {where === 'all' && s.allSessions !== undefined && elsewhere.length === 0 && <p class="empty-note">{q || scope === 'engine' ? 'No session of another project matches.' : 'No sessions in other projects.'}</p>}
      <p class="history-foot">
        States are kept by OpenHub on this computer. The CLI's own history doesn't show them.{where === 'all' ? ' Sessions of other projects show their states in their own folder.' : ''}
      </p>
      {where === 'project' && elsewhereCount > 0 && (
        <button type="button" class="elsewhere-hint" onClick={() => setWhere('all')}>
          <IconFolder size={13} />
          <span>
            {elsewhereCount} more {elsewhereCount === 1 ? 'session' : 'sessions'} in {elsewhereAll.length === 1 ? '1 other project' : `${elsewhereAll.length} other projects`}
          </span>
          <span class="elsewhere-go">Show all projects</span>
        </button>
      )}
    </Sheet>
  );
}

const EMPTY_TAB: Record<HistoryTab, string> = {
  all: 'No sessions yet.',
  needs: 'Nothing waits for you: no approvals, questions or replies cut off by a reload.',
  working: 'No session is working right now.',
  hold: 'No session is on hold. Hover a session and choose On hold to keep it out of Needs you.',
  done: 'No session is marked done.',
};

/** "Waiting for approval" (amber), "Asked you a question" (blue): what a session waits with, in colour. */
function FlagLine({ flag }: { flag: RowFlag }) {
  const icon = flag.kind === 'approval' ? <IconTriangle size={11} /> : flag.kind === 'stopped' ? <IconResume size={11} /> : flag.kind === 'asked' || flag.kind === 'question' ? <IconAsked size={11} /> : null;
  return (
    <span class={`row-flag ${flag.kind}`}>
      {icon}
      {flag.text}
    </span>
  );
}

/** A row's star, hold and done, shown when it is hovered or focused. */
function StateActions({ engine, sessionId, title, mark }: { engine: EngineId; sessionId: string; title: string; mark: SessionMark | undefined }) {
  const act = (action: MarkAction) => send({ type: 'sessionMark', engine, sessionId, action });
  return (
    <span class="state-actions">
      <button type="button" class={`icon-btn state-star ${mark?.star ? 'on' : ''}`} title={mark?.star ? 'Take off high priority' : 'High priority: stays at the top of every tab'} aria-label={mark?.star ? `Take ${title} off high priority` : `Mark ${title} high priority`} aria-pressed={!!mark?.star} onClick={() => act(mark?.star ? 'unstar' : 'star')}>
        <IconStar size={13} filled={mark?.star} />
      </button>
      <button type="button" class={`icon-btn state-hold ${mark?.hold ? 'on' : ''}`} title={mark?.hold ? 'Take back from hold' : 'On hold: out of Needs you until you take it back'} aria-label={mark?.hold ? `Take ${title} back from hold` : `Put ${title} on hold`} aria-pressed={!!mark?.hold} onClick={() => act(mark?.hold ? 'unhold' : 'hold')}>
        <IconHold size={13} />
      </button>
      <button type="button" class={`icon-btn state-done ${mark?.done ? 'on' : ''}`} title={mark?.done ? 'Not done: take it out of Done' : 'Done: moves it to Done; a new message brings it back'} aria-label={mark?.done ? `Mark ${title} not done` : `Mark ${title} done`} aria-pressed={!!mark?.done} onClick={() => act(mark?.done ? 'undone' : 'done')}>
        <IconDone size={13} />
      </button>
    </span>
  );
}

/** Sessions of the open project shown under "All projects" before "N more in this project". */
const HERE_ROWS = 5;

/* ------------------------------------------------------------------ models */

/** Everything known about one model (effort, context size, prices), opened from the model picker; Back returns to it. */
export function ModelDetailsSheet({ s, model, onClose, onBack }: { s: ViewState; model: { providerId: string; modelId: string }; onClose: () => void; onBack: () => void }) {
  const provider = s.providers.find((p) => p.id === model.providerId);
  const info = provider?.models.find((m) => m.modelId === model.modelId);
  // The model left the list (another engine, a refreshed catalogue): nothing to show any more.
  useEffect(() => {
    if (!info) onClose();
  }, [!info]);
  if (!provider || !info) return null;
  const active = s.model?.providerId === info.providerId && s.model?.modelId === info.modelId;
  return (
    <Sheet title={info.name} onClose={onClose} onBack={onBack}>
      <ModelDetails model={info} provider={provider.name} active={active} effort={s.effort} onUse={() => (send({ type: 'setModel', model: { providerId: info.providerId, modelId: info.modelId } }), onClose())} />
    </Sheet>
  );
}

/* --------------------------------------------------------------------- mcp */

const MCP_STATUS: Record<McpServerInfo['status'], string> = { connected: 'Connected', disabled: 'Off', failed: 'Failed', needs_auth: 'Needs sign-in', connecting: 'Connecting…' };

const MCP_HELP: Record<string, string> = {
  opencode: 'Add servers under "mcp" in opencode.json (project or ~/.config/opencode).',
  direct: 'Add servers under "opencodeHub.mcp.servers" in your VS Code settings.',
  'vscode-lm': 'Add servers under "opencodeHub.mcp.servers" in your VS Code settings.',
  'claude-code': 'Add servers to .mcp.json in the workspace, or run `claude mcp add`.',
  codex: 'Add servers under [mcp_servers] in ~/.codex/config.toml, or run `codex mcp add`.',
};

export function McpPanel({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const on = s.mcp.filter((m) => m.status === 'connected').length;
  return (
    <Sheet
      title="MCP servers"
      onClose={onClose}
      actions={
        <button type="button" class="icon-btn" title="Refresh" aria-label="Refresh" onClick={() => send({ type: 'mcpRefresh' })}>
          <IconRefresh size={14} />
        </button>
      }
    >
      <p class="sheet-lede">
        {s.mcp.length ? `${on} of ${s.mcp.length} connected for ${ENGINE_LABELS[s.engine]}.` : `No MCP servers configured for ${ENGINE_LABELS[s.engine]}.`} {s.mcp.length === 0 && MCP_HELP[s.engine]}
      </p>
      <ul class="list">
        {s.mcp.map((m) => (
          <li key={m.name} class="row mcp">
            <span class={`dot ${m.status}`} />
            <span class="row-main static">
              <span class="row-title">{m.name}</span>
              <span class={`row-sub ${m.status === 'failed' ? 'bad' : ''}`}>
                {m.status === 'failed' && m.error ? m.error : MCP_STATUS[m.status]}
                {m.status === 'connected' && m.toolCount !== undefined ? `, ${m.toolCount} tool${m.toolCount === 1 ? '' : 's'}` : ''}
                {m.source && m.status !== 'failed' ? `, ${m.source}` : ''}
              </span>
            </span>
            <button
              type="button"
              role="switch"
              class={`switch ${m.enabled ? 'on' : ''}`}
              aria-checked={m.enabled}
              aria-label={`${m.enabled ? 'Disable' : 'Enable'} ${m.name}`}
              disabled={!m.canToggle || !s.capabilities.mcpToggle}
              onClick={() => send({ type: 'mcpToggle', name: m.name, enabled: !m.enabled })}
            >
              <span class="knob" />
            </button>
          </li>
        ))}
      </ul>
      {s.mcp.length > 0 && <p class="sheet-foot">{MCP_HELP[s.engine]}</p>}
      <div class="mcp-actions">
        <button type="button" class="btn small" onClick={() => send({ type: 'agentSetup', action: { kind: 'open', view: 'setup' } })}>
          Add from OpenHub's catalog…
        </button>
        {(s.engine === 'direct' || s.engine === 'vscode-lm') && (
          <button type="button" class="btn small" onClick={() => send({ type: 'openSettings' })}>
            Open settings
          </button>
        )}
      </div>
    </Sheet>
  );
}

/* ------------------------------------------------------------------- usage */

function Stat({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div class="stat" title={title}>
      <div class="stat-value">{value}</div>
      <div class="stat-label">{label}</div>
    </div>
  );
}

function Stats({ u, messages }: { u: TokenUsage; messages: number }) {
  return (
    <div class="stats">
      <Stat label="input" value={compact(tokensIn(u))} title={`${u.input.toLocaleString()} new input tokens${u.cacheWrite ? `, and ${u.cacheWrite.toLocaleString()} stored in the prompt cache` : ''}`} />
      <Stat label="output" value={compact(u.output)} title={`${u.output.toLocaleString()} output tokens`} />
      <Stat label="thinking" value={compact(u.reasoning)} title={`${u.reasoning.toLocaleString()} thinking tokens`} />
      <Stat label="cache reads" value={compact(u.cacheRead)} title={`${u.cacheRead.toLocaleString()} tokens read back from the prompt cache: context the model had already seen, read again on every model call and charged at a fraction of the price. They are not part of the token totals below.`} />
      <Stat label="cost" value={money(u.cost)} title="Reported by the engine, or estimated from the pricing you configured" />
      <Stat label={messages === 1 ? 'reply' : 'replies'} value={String(messages)} />
    </div>
  );
}

/** A first request this large is worth a sentence: nothing has been said yet, so where do the tokens come from? */
const LARGE_FIRST_REQUEST = 50_000;

/**
 * Explains a session whose very first request was already large. Before your message a
 * request carries the engine's own instructions, the project's instruction files and the
 * definition of every tool, the tools of each connected MCP server included.
 */
function FirstRequestNote({ s }: { s: ViewState }) {
  const first = s.messages.find((m) => m.role === 'assistant' && m.usage && !m.id.startsWith('local_'));
  // Only a single model call tells the size of the request; several calls add the context up.
  const size = first && (first.calls ?? (s.engine === 'opencode' ? 1 : 0)) === 1 ? contextAfter(first, s.engine) : undefined;
  if (!size || size < LARGE_FIRST_REQUEST) return null;
  const mcpOn = s.mcp.filter((m) => m.status === 'connected').length;
  return (
    <p class="usage-note first-request">
      <IconWarn size={13} /> The first request of this session already carried {compact(size)} tokens. That is what {ENGINE_LABELS[s.engine]} sends before your message: its instructions, your project's instruction files (such as AGENTS.md or CLAUDE.md), the definition of every tool
      {mcpOn > 0 ? `, the tools of ${mcpOn} connected MCP ${mcpOn === 1 ? 'server' : 'servers'} included,` : ''} and anything you attached. It is sent again with every model call, mostly from the cache.
      {mcpOn > 0 && s.capabilities.mcpToggle ? ' Turning off MCP servers you do not need here (the plug icon) makes every request smaller.' : ''}
    </p>
  );
}

/** Tokens of each reply in the open session, newest first, so you can see what each turn cost. */
function ReplyRows({ s }: { s: ViewState }) {
  const replies = s.messages.filter((m) => m.role === 'assistant' && m.usage && !m.id.startsWith('local_'));
  if (replies.length < 2) return null;
  const max = Math.max(1, ...replies.map((m) => tokensAll(m.usage!)));
  const rows = replies.map((m, i) => ({ m, n: i + 1 })).reverse().slice(0, 30);
  return (
    <details class="reply-rows" open={replies.length <= 8}>
      <summary>Per reply ({replies.length})</summary>
      <table class="usage-table replies">
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Model</th>
            <th scope="col" class="num">In</th>
            <th scope="col" class="num" title="Read back from the prompt cache">Cache</th>
            <th scope="col" class="num">Out</th>
            <th scope="col" class="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ m, n }) => (
            <tr key={m.id} title={`${usageDetail(m.usage!)}${(m.calls ?? 1) > 1 ? `. ${m.calls} model calls` : ''}`}>
              <td class="num reply-n">{n}</td>
              <th scope="row" class="reply-model">
                <span class="reply-bar" style={{ width: `${Math.max(3, (tokensAll(m.usage!) / max) * 100)}%` }} />
                <span class="reply-model-name">{m.model?.modelId ?? ''}</span>
              </th>
              <td class="num">{compact(tokensIn(m.usage!))}</td>
              <td class="num cached">{tokensCached(m.usage!) > 0 ? compact(tokensCached(m.usage!)) : ''}</td>
              <td class="num">{compact(tokensOut(m.usage!))}</td>
              <td class="num">{m.usage!.cost > 0 ? costText(m.usage!, m.model) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

/** Ranked bars: one hue, length encodes total tokens; the numbers sit beside each bar. */
function ModelRows({ rows, providerNames }: { rows: UsageRow[]; providerNames: Map<string, string> }) {
  const max = Math.max(1, ...rows.map((r) => tokensAll(r.usage)));
  const groups = new Map<string, UsageRow[]>();
  for (const r of rows) {
    const key = `${r.engine}|${r.providerId}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return (
    <div class="usage-groups">
      {[...groups.entries()].map(([key, list]) => {
        const first = list[0];
        const total = list.reduce((n, r) => n + tokensAll(r.usage), 0);
        const cost = list.reduce((n, r) => n + r.usage.cost, 0);
        return (
          <section key={key} class="usage-group">
            <header>
              <span class="usage-provider">{providerNames.get(key) ?? first.providerId}</span>
              <span class="tag">{ENGINE_LABELS[first.engine]}</span>
              <span class="spacer" />
              <span class="usage-total">
                {compact(total)} tokens{cost > 0 ? `, ${money(cost)}` : ''}
              </span>
            </header>
            <table class="usage-table">
              <tbody>
                {list.map((r) => {
                  const all = tokensAll(r.usage);
                  return (
                    <tr key={r.modelId} title={`${r.modelId}: ${usageDetail(r.usage)}, ${r.messages} ${r.messages === 1 ? 'reply' : 'replies'}${r.usage.cost ? `, ${money(r.usage.cost)}` : ''}`} tabIndex={0}>
                      <th scope="row">{r.modelId}</th>
                      <td class="bar-cell">
                        <span class="bar" style={{ width: `${Math.max(2, (all / max) * 100)}%` }} />
                      </td>
                      <td class="num">{compact(tokensIn(r.usage))} in</td>
                      <td class="num">{compact(tokensOut(r.usage))} out</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        );
      })}
    </div>
  );
}

function Days({ days }: { days: { day: string; usage: TokenUsage }[] }) {
  const recent = days.slice(-14);
  const max = Math.max(1, ...recent.map((d) => tokensAll(d.usage)));
  if (recent.length < 2) return null;
  return (
    <section class="usage-section">
      <h3>Tokens per day</h3>
      <div class="days" role="img" aria-label={`Tokens per day for the last ${recent.length} active days`}>
        {recent.map((d) => {
          const all = tokensAll(d.usage);
          return (
            <div class="day" key={d.day} title={`${dayLabel(d.day)}: ${all.toLocaleString()} tokens${d.usage.cost ? `, ${money(d.usage.cost)}` : ''}`} tabIndex={0}>
              <span class="day-bar" style={{ height: `${Math.max(3, (all / max) * 100)}%` }} />
            </div>
          );
        })}
      </div>
      <div class="days-axis">
        <span>{dayLabel(recent[0].day)}</span>
        <span>peak {compact(max)}</span>
        <span>{dayLabel(recent[recent.length - 1].day)}</span>
      </div>
    </section>
  );
}

export function UsagePanel({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const usage = s.usage;
  const session = s.sessionUsage;
  const providerNames = useMemo(() => new Map(s.providers.map((p) => [`${s.engine}|${p.id}`, p.name])), [s.providers, s.engine]);
  const [tab, setTab] = useState<'month' | 'session' | 'all'>('month');
  useEffect(() => send({ type: 'usageRefresh' }), []);
  const month = monthTitle(s);
  return (
    <Sheet
      title="Usage"
      onClose={onClose}
      actions={
        tab === 'all' ? (
          <button type="button" class="btn small quiet" onClick={() => send({ type: 'usageReset' })}>
            Reset
          </button>
        ) : undefined
      }
    >
      <div class="wf-usage-tabs">
        {tab === 'month' && month ? (
          <span class="wf-month-name">
            <b>{month.name}</b> <span>resets {month.resets}</span>
          </span>
        ) : (
          <span class="wf-month-name">
            <b>{tab === 'session' ? 'This session' : 'All time'}</b>
          </span>
        )}
        <span class="wf-tabs" role="tablist" aria-label="Period">
          {(
            [
              ['month', 'Month'],
              ['session', 'Session'],
              ['all', 'All time'],
            ] as const
          ).map(([id, label]) => (
            <button type="button" role="tab" key={id} aria-selected={tab === id} class={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </span>
      </div>

      {tab === 'month' && <MonthView s={s} />}

      {tab === 'session' && (
        <section class="usage-section">
          <h3>This session{session?.title ? <span class="usage-session-title">: {session.title}</span> : null}</h3>
          {session ? (
            <>
              <Stats u={session.usage} messages={session.messages} />
              <FirstRequestNote s={s} />
              <ReplyRows s={s} />
              {session.byModel.length > 1 && <ModelRows rows={session.byModel} providerNames={providerNames} />}
              {session.byModel.length === 1 && (
                <p class="usage-note">
                  All on {session.byModel[0].modelId} through {ENGINE_LABELS[session.engine]}.
                </p>
              )}
            </>
          ) : (
            <p class="empty-note">No tokens used in this session yet.</p>
          )}
        </section>
      )}

      {tab === 'all' && (
        <>
          <section class="usage-section">
            <h3>All sessions{usage ? ` since ${new Date(usage.since).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}</h3>
            {usage && usage.messages > 0 ? <Stats u={usage.total} messages={usage.messages} /> : <p class="empty-note">Nothing recorded yet. Usage is counted from every reply, for every engine.</p>}
          </section>

          {usage && usage.byModel.length > 0 && (
            <section class="usage-section">
              <h3>By provider and model</h3>
              <ModelRows rows={usage.byModel} providerNames={providerNames} />
            </section>
          )}

          {usage && <Days days={usage.byDay} />}

          {usage && usage.sessions.length > 0 && (
            <section class="usage-section">
              <h3>Recent sessions</h3>
              <table class="usage-table sessions">
                <tbody>
                  {usage.sessions.slice(0, 8).map((x) => (
                    <tr key={`${x.engine}|${x.sessionId}`}>
                      <th scope="row">
                        {x.title || 'Untitled session'}
                        <span class="row-sub"> {ENGINE_LABELS[x.engine]}</span>
                      </th>
                      <td class="num">{compact(tokensAll(x.usage))}</td>
                      <td class="num">{x.usage.cost > 0 ? money(x.usage.cost) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      )}
      {tab !== 'month' && <p class="sheet-foot">Counts come from each provider's own usage report. Token totals leave out cache reads (context read again on every model call), which are shown on their own. Copilot does not report usage, so its numbers are estimates.</p>}
    </Sheet>
  );
}

/* ---------------------------------------------------------------- feedback */

const FEEDBACK_ORDER: FeedbackKind[] = ['bug', 'idea', 'other'];
const FEEDBACK_TABS: Record<FeedbackKind, string> = { bug: 'Bug', idea: 'Idea', other: 'Other' };
const FEEDBACK_HINTS: Record<FeedbackKind, string> = {
  bug: 'What did you do, what did you expect, and what happened instead?',
  idea: 'What would you like the chat to do, and what would that help you with?',
  other: 'Anything you want the maintainers to know.',
};

/**
 * Feedback form. It builds a pre-filled GitHub issue and opens it in the browser; the user
 * reviews and submits it there, so nothing leaves the machine from this form itself.
 */
export function FeedbackPanel({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const [kind, setKind] = useState<FeedbackKind>(s.feedbackDraft?.kind ?? 'bug');
  const [title, setTitle] = useState('');
  const [text, setText] = useState(s.feedbackDraft?.text ?? '');
  const [include, setInclude] = useState(true);
  const ready = text.trim().length > 0 || title.trim().length > 0;
  const submit = (copyLink = false) => {
    if (!ready) return;
    send({ type: 'feedback', kind, title, description: text, includeDiagnostics: include, ...(copyLink ? { copyLink: true } : {}) });
    onClose();
  };
  return (
    <Sheet title="Send feedback" onClose={onClose}>
      <p class="sheet-lede">Tell the maintainers what is broken or missing. This opens a pre-filled issue on GitHub in your browser; you review it there and press Submit.</p>
      <div class="segmented" role="tablist" aria-label="Kind of feedback">
        {FEEDBACK_ORDER.map((k) => (
          <button type="button" role="tab" key={k} aria-selected={kind === k} title={FEEDBACK_KINDS[k].label} class={kind === k ? 'on' : ''} onClick={() => setKind(k)}>
            {FEEDBACK_TABS[k]}
          </button>
        ))}
      </div>
      <label class="field">
        <span class="field-label">Title (optional)</span>
        <input type="text" class="field-input" maxLength={120} placeholder="A short summary" value={title} onInput={(e) => setTitle(e.currentTarget.value)} />
      </label>
      <label class="field">
        <span class="field-label">Details</span>
        <textarea
          class="field-input feedback-text"
          rows={7}
          placeholder={FEEDBACK_HINTS[kind]}
          value={text}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit();
          }}
        />
      </label>
      <label class="check">
        <input type="checkbox" checked={include} onChange={(e) => setInclude(e.currentTarget.checked)} />
        <span>Include diagnostics (versions, operating system, engine status)</span>
      </label>
      {include && (
        <details class="diagnostics">
          <summary>See exactly what is included</summary>
          <pre>{s.diagnostics || 'Collecting…'}</pre>
        </details>
      )}
      <p class="sheet-foot">Issues on GitHub are public and need a GitHub account. Your prompts, files, paths and keys are never added. Leave out anything private.</p>
      <p class="sheet-foot">
        Is your browser signed in to GitHub with a company-managed account? Those cannot post outside the company, and GitHub only says "Unable to create issue". Use <b>Copy link</b> and open it in a private window or another browser with a personal account.
      </p>
      <div class="sheet-actions">
        <button type="button" class="btn primary" disabled={!ready} title="Opens github.com in your browser (Ctrl+Enter)" onClick={() => submit()}>
          Continue on GitHub
        </button>
        <button type="button" class="btn" disabled={!ready} title="Copy the pre-filled link, to open it where a personal GitHub account is signed in" onClick={() => submit(true)}>
          Copy link
        </button>
        <button type="button" class="btn quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Sheet>
  );
}

/** The replies bookmarked in this session; picking one goes to it in the conversation. */
export function BookmarksPanel({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const byId = new Map(s.messages.map((m) => [m.id, m]));
  const items = s.bookmarks.flatMap((id) => {
    const m = byId.get(id);
    return m ? [m] : [];
  });
  const go = (id: string) => {
    onClose();
    requestAnimationFrame(() => {
      // A reply that its turn folded into the work line is found by the turn it belongs to.
      const el = document.querySelector<HTMLElement>(`.msg[data-message-id="${CSS.escape(id)}"]`) ?? [...document.querySelectorAll<HTMLElement>('.turn[data-turn]')].find((t) => (t.dataset.turn ?? '').split(' ').includes(id));
      if (!el) return;
      el.scrollIntoView({ block: 'start' });
      el.classList.add('bookmark-flash');
      setTimeout(() => el.classList.remove('bookmark-flash'), 1600);
    });
  };
  return (
    <Sheet title="Bookmarks in this session" onClose={onClose}>
      {items.length === 0 && <p class="empty-note">Nothing bookmarked in this session yet. Hover a reply and click Bookmark to keep it within reach.</p>}
      <ul class="list">
        {items.map((m) => {
          const text = m.parts
            .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
            .map((p) => p.text)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          return (
            <li key={m.id} class="row bookmark-row">
              <button type="button" class="row-main sheet-focus" title="Go to this reply" onClick={() => go(m.id)}>
                <span class="row-title">{text.slice(0, 140) || 'Reply without text'}</span>
                <span class="row-sub">{new Date(m.completedAt ?? m.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
              </button>
              <button type="button" class="icon-btn" title="Remove the bookmark" aria-label="Remove the bookmark" onClick={() => send({ type: 'bookmark', messageId: m.id, on: false })}>
                <IconClose size={12} />
              </button>
            </li>
          );
        })}
      </ul>
      <p class="sheet-foot">Bookmarks are kept on this machine with the session. Also: /bookmarks.</p>
    </Sheet>
  );
}
