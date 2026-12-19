import { NewTag } from './NewTag';
import type { NewFeature } from '../../../src/shared/newFeatures';
import { openAgentSetup } from './AgentSetup';
import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { filterCommands } from '../../../src/core/slashCommands';
import type { FileLinkMode, ViewState } from '../../../src/shared/protocol';
import { FILE_LINK_MODES } from '../../../src/shared/protocol';
import '../styles/sessions.css';
import { AWAKE_HOURS, AWAKE_MODES } from '../../../src/shared/keepAwake';
import { goalUnsupportedReason } from '../../../src/shared/goal';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { ModelInfo, SlashCommand } from '../../../src/shared/types';
import { billedInCredits, compact, costText, money, tokensAll, tokensCached, usageDetail } from '../format';
import { IconChevron } from '../icons';
import { useFitAbove } from '../hooks';
import { send } from '../store';
import { MOVES_LABELS, movesSetting, nextMovesSetting } from '../../../src/shared/avatarMoves';
import type { NewFeature } from '../../../src/shared/newFeatures';
import { NewTag, seenFeature } from './NewTag';
import type { PanelName } from './Panels';
import { AgentRows, EffortSlider, EngineRows, stepEffort } from './Pickers';

type View = 'root' | 'engine' | 'agent' | 'commands' | 'awake';

interface Row {
  id: string;
  label: string;
  /** A "NEW" tag after the label until the row is clicked once (`src/shared/newFeatures.ts`). */
  tag?: NewFeature;
  hint?: string;
  value?: string;
  /** Said when the row is pointed at. */
  title?: string;
  /** Opens something further (a list, a panel). */
  more?: boolean;
  /** Something here needs the user: shown as a red dot, and on the `/` button too. */
  alert?: boolean;
  /** A switch instead of an action. */
  on?: boolean;
  /** Stays open after it ran. */
  keep?: boolean;
  /** A "NEW" tag after the label until the user first clicks the row. */
  tag?: NewFeature;
  /** Greyed out, with the reason as its hint. */
  disabled?: boolean;
  run: () => void;
}

/** What the open session has cost so far (or its tokens, when no cost is known), for the "Usage and cost" row; `title` says it in full. */
export function sessionCost(s: ViewState): { text: string; title: string } | undefined {
  const u = s.sessionUsage?.usage;
  if (!u || !s.sessionId) return undefined;
  const total = tokensAll(u);
  if (!total) return undefined;
  const replies = s.sessionUsage!.messages;
  // A Copilot session is shown in AI credits, as Copilot bills it; "≈" when a reply's tokens had to be estimated.
  const answered = s.messages.filter((m) => m.role === 'assistant' && m.usage);
  const model = s.engine === 'vscode-lm' && answered.length > 0 && answered.every((m) => billedInCredits(m.model)) ? answered[0]!.model : undefined;
  const cost = { cost: u.cost, estimated: answered.some((m) => m.usage!.estimated) };
  const shown = costText(cost, model);
  const title = `This session used ${total.toLocaleString()} tokens${u.cost ? ` (${shown}${model ? `, ${money(u.cost)}` : ''})` : ''} over ${replies} ${replies === 1 ? 'reply' : 'replies'}: ${usageDetail(u)}.${tokensCached(u) > 0 ? ' Cache reads are not part of the token count.' : ''}${u.cost ? (model ? ' Cost is from the tokens Copilot reported; "≈" means some were estimated.' : ' Cost is what the engine reported, or an estimate from list prices.') : ''}`;
  return { text: u.cost > 0 ? (model ? costText(cost, model, true) : shown) : `${compact(total)} tokens`, title };
}

const FILE_LINK_LABELS: Record<FileLinkMode, { label: string; title: string }> = {
  here: { label: 'Here', title: 'In the editor in front, in a tab of its own' },
  side: { label: 'To the side', title: 'To the side of the editor in front' },
  preview: { label: 'Preview', title: 'In the editor in front, in the preview tab the next file replaces' },
};

/** "Open file links  Here · To the side · Preview" (`opencodeHub.fileLinks.open`). */
function FileLinksRow({ mode }: { mode: FileLinkMode }) {
  const pick = (next: FileLinkMode) => send({ type: 'setFileLinks', mode: next });
  return (
    <div class="cmd-filelinks" data-row="fileLinks" role="group" aria-label="Open file links">
      <div class="cmd-filelinks-line">
        <span class="cmd-label">Open file links</span>
        <span class="filelinks-seg" role="radiogroup" aria-label="Where file links open">
          {FILE_LINK_MODES.map((m) => (
            <button type="button" role="radio" tabIndex={-1} key={m} data-mode={m} aria-checked={mode === m} class={mode === m ? 'on' : ''} title={FILE_LINK_LABELS[m].title} onClick={() => pick(m)}>
              {FILE_LINK_LABELS[m].label}
            </button>
          ))}
        </span>
      </div>
      <p class="cmd-filelinks-note">Ctrl/Cmd-click always opens to the side.</p>
    </div>
  );
}

/** Whether something behind the `/` button needs the user now (an MCP server that failed or wants a sign-in). */
export function menuNeedsAttention(s: ViewState): boolean {
  return s.mcp.some((m) => m.status === 'failed' || m.status === 'needs_auth');
}

/**
 * Everything that is not the message itself, in one small menu: context, the session, the
 * model, tools, the view and support. The filter also finds slash commands.
 */
export function CommandMenu({ s, model, onClose, onMention, onPanel, onModels, onCommand }: { s: ViewState; model: ModelInfo | undefined; onClose: (refocus?: boolean) => void; onMention: () => void; onPanel: (p: PanelName) => void; onModels: () => void; onCommand: (c: SlashCommand) => void }) {
  const [query, setQuery] = useState('');
  const [view, setView] = useState<View>('root');
  const [index, setIndex] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  useFitAbove(root);
  const input = useRef<HTMLInputElement>(null);
  // Before the browser paints: a key pressed right after a list opened must find the filter focused.
  useLayoutEffect(() => input.current?.focus(), [view]);

  const q = query.trim().toLowerCase().replace(/^\//, '');
  const done = (fn: () => void) => () => (onClose(), fn());
  const slash = (text: string) => done(() => send({ type: 'send', text }));
  const mcpOn = s.mcp.filter((m) => m.status === 'connected').length;
  const mcpBad = menuNeedsAttention(s);
  const cost = sessionCost(s);
  const sections: { title: string; rows: (Row | 'effort' | 'fileLinks')[] }[] = [
    {
      // First in the menu: the switch people look for most is one click from the message box.
      title: 'Companion',
      rows: [
        { id: 'avatar', label: 'Agent Smith', hint: 'Show or hide the mascot', on: s.avatar.enabled, keep: true, run: () => send({ type: 'setAvatar', enabled: !s.avatar.enabled }) },
        ...(s.avatar.enabled
          ? [
              {
                id: 'avatar-moves',
                label: 'Agent Smith moves',
                title: 'All: power-ups, dances, copies of him for sub-agents and the rest. Subtle: the short moves only. Off: his moods only. Double-click him for a dance.',
                value: MOVES_LABELS[movesSetting(s.avatar.moves)],
                keep: true,
                tag: 'avatarMoves' as const,
                run: () => {
                  seenFeature('avatarMoves', s.newFeatures);
                  send({ type: 'setAvatar', moves: nextMovesSetting(s.avatar.moves) });
                },
              },
            ]
          : []),
        ...(s.avatar.enabled ? [{ id: 'avatar-style', label: 'Companion style', value: s.avatar.style === 'buddy' ? 'Agent Smith' : 'Dots', keep: true, run: () => send({ type: 'setAvatar', style: s.avatar.style === 'buddy' ? 'dots' : 'buddy' }) }] : []),
      ],
    },
    {
      title: 'Context',
      rows: [
        { id: 'attach', label: 'Attach file', hint: 'From your computer', run: done(() => send({ type: 'pickFiles' })) },
        { id: 'mention', label: 'Mention file', hint: 'From this project', run: done(onMention) },
      ],
    },
    {
      title: 'Session',
      rows: [
        { id: 'history', label: 'History', hint: 'Open another session', more: true, run: done(() => onPanel('sessions')) },
        { id: 'changes', label: 'Review session changes', hint: 'Files the agent changed', value: s.changes.session.length ? String(s.changes.session.length) : undefined, more: true, run: done(() => onPanel('changes')) },
        { id: 'bookmarks', label: 'Bookmarks', hint: 'Saved replies', value: s.bookmarks.length ? String(s.bookmarks.length) : undefined, more: true, run: slash('/bookmarks') },
        { id: 'export', label: 'Export session', hint: 'Save as Markdown', run: slash('/export') },
        { id: 'new', label: 'New session', run: done(() => (onPanel('none'), send({ type: 'newSession' }))) },
      ],
    },
    {
      title: 'Model',
      rows: [
        { id: 'engine', label: 'Engine', value: ENGINE_LABELS[s.engine], more: true, keep: true, run: () => (setQuery(''), setView('engine')) },
        { id: 'model', label: 'Switch model', value: model?.name ?? s.model?.modelId ?? 'Choose model', more: true, run: done(onModels) },
        ...(model?.efforts?.length ? (['effort'] as const) : []),
        ...(s.agents.length ? [{ id: 'agent', label: 'Agent', value: s.agent ?? 'agent', more: true, keep: true, run: () => (setQuery(''), setView('agent')) }] : []),
      ],
    },
    {
      title: 'Customize',
      rows: [
        { id: 'agentSetup', label: 'Skills and MCP', tag: 'agentSetup', hint: 'Set up your agents', value: s.agentSetup.installed.length ? String(s.agentSetup.installed.length) : undefined, more: true, run: done(() => openAgentSetup(s)) },
        { id: 'mcp', label: 'MCP servers', hint: mcpBad ? 'Some need attention' : 'Connected tools', value: s.mcp.length ? `${mcpOn} of ${s.mcp.length}` : undefined, alert: mcpBad, more: true, run: done(() => (send({ type: 'mcpRefresh' }), onPanel('mcp'))) },
        { id: 'providers', label: 'Providers', hint: 'Sign in, API keys', more: true, run: done(() => send({ type: 'manageProviders' })) },
        { id: 'notifications', label: 'Notifications', hint: 'When a session needs you', more: true, run: done(() => onPanel('notifications')) },
        { id: 'dictation', label: 'Dictation', hint: s.dictation.addon === 'present' ? 'Talk instead of typing' : 'Talk instead of typing · optional add-on', value: s.dictation.addon === 'present' ? (s.dictation.settings.source === 'byok' ? 'Your key' : 'On this computer') : undefined, more: true, run: done(() => onPanel('dictation')) },
        { id: 'secrets', label: 'Saved secrets', hint: 'Tokens agents use without seeing', value: s.secrets.saved.length ? String(s.secrets.saved.length) : undefined, more: true, run: done(() => onPanel('secrets')) },
        { id: 'commands', label: 'Slash commands', hint: 'Everything you can type', more: true, keep: true, run: () => (setQuery(''), setView('commands')) },
      ],
    },
    {
      title: 'While agents work',
      rows: [
        {
          id: 'goal',
          label: 'Goal…',
          hint: goalUnsupportedReason(s.engine) ?? 'Work toward a goal: rerun a check until it passes',
          disabled: !!goalUnsupportedReason(s.engine),
          run: () => {
            if (goalUnsupportedReason(s.engine)) return;
            onClose();
            onCommand({ name: 'goal', description: 'Work toward a goal', source: 'builtin', argumentHint: '<what should be done>' });
          },
        },
        { id: 'awake', label: 'Keep computer awake', hint: s.keepAwake.holding ? 'Holding now' : undefined, value: AWAKE_MODES.find((m) => m.id === s.keepAwake.mode)?.label, more: true, keep: true, run: () => (setQuery(''), setView('awake')) },
      ],
    },
    {
      title: 'Options',
      rows: [
        {
          id: 'git-attribution',
          label: 'AI co-author',
          tag: 'gitAttribution',
          hint: 'On commits and pull requests',
          value: s.git.mode === 'off' ? 'Off' : 'On',
          title: s.git.mode === 'off' ? 'Commits and pull requests an agent makes from OpenHub carry no AI co-author or "Generated with" line' : 'Each engine adds its own AI attribution, as it does without OpenHub',
          more: true,
          run: done(() => {
            seenFeature('gitAttribution', s.newFeatures);
            onPanel('git');
          }),
        },
        { id: 'protected', label: 'Protected files', hint: s.guard.protectedOn ? 'Files agents can\'t open' : 'Switched off', value: s.guard.protectedOn ? String(s.guard.patterns.length) : 'Off', more: true, run: done(() => onPanel('protected')) },
        { id: 'environment', label: 'Environment…', hint: s.guard.envClean ? 'Secrets kept from the agent' : 'Not cleaned (setting off)', run: done(() => send({ type: 'guard', guard: { action: 'showNotice' } })) },
        ...(s.engine === 'codex' && s.guard.codexSandbox === 'danger-full-access'
          ? [{ id: 'codex-sandbox', label: 'Codex sandbox: full access', hint: 'Codex can change any file. Set it to workspace-write', title: 'Codex runs commands without asking OpenHub; with "danger-full-access" its sandbox is off, so it can change files outside the project.', alert: true, more: true, run: done(() => send({ type: 'guard', guard: { action: 'openSettings', query: 'opencodeHub.codex.sandbox' } })) }]
          : []),
      ],
    },
    {
      title: 'View',
      rows: [
        { id: 'usage', label: 'Usage and cost', hint: cost ? 'This session' : 'Tokens and cost', value: cost?.text, title: cost?.title, more: true, run: slash('/usage') },
        'fileLinks',
      ],
    },
    {
      title: 'Support',
      rows: [
        { id: 'doctor', label: 'Doctor', hint: 'Check engines and versions', run: slash('/doctor') },
        { id: 'feedback', label: 'Feedback', hint: 'Report a bug or share an idea', more: true, run: done(() => send({ type: 'openFeedback' })) },
      ],
    },
  ];
  const matches = (title: string, r: Row | 'effort' | 'fileLinks') => !q || (r === 'effort' ? 'effort' : r === 'fileLinks' ? 'open file links editor tab side' : `${r.label} ${r.hint ?? ''} ${r.value ?? ''}`).toLowerCase().includes(q) || title.toLowerCase().includes(q);
  const shown = view === 'root' ? sections.map((sec) => ({ ...sec, rows: sec.rows.filter((r) => matches(sec.title, r)) })).filter((sec) => sec.rows.length) : [];
  // Typing also looks through the slash commands; "Slash commands" lists them all.
  const commands = view === 'commands' ? filterCommands(s.commands, q, 200) : view === 'root' && q ? filterCommands(s.commands, q, 12) : [];

  // The rows as they are on screen, top to bottom: the arrow keys walk them.
  const rows = () => [...(root.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])];
  useLayoutEffect(() => setIndex(0), [q, view]);
  // Marks the cursor's row after every render (a running turn re-renders the menu many times a second)...
  useLayoutEffect(() => {
    const all = rows();
    const at = Math.min(index, all.length - 1);
    all.forEach((el, i) => {
      el.classList.toggle('cursor', i === at);
      el.id = `oh-cmd-${i}`;
    });
    input.current?.setAttribute('aria-activedescendant', at >= 0 ? `oh-cmd-${at}` : '');
  });
  // ...but scrolls to it only when the cursor moves, so scrolling the list by hand is not undone.
  useLayoutEffect(() => {
    const all = rows();
    const at = Math.min(index, all.length - 1);
    if (at >= 0) all[at]?.scrollIntoView({ block: 'nearest' });
  }, [index, q, view]);

  const onKeyDown = (e: KeyboardEvent) => {
    const all = rows();
    const at = Math.min(index, all.length - 1);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      return onClose(true);
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (all.length) setIndex((at + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length);
      return;
    }
    const onEffort = all[at]?.dataset.row === 'effort';
    if (all[at]?.dataset.row === 'fileLinks' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const i = FILE_LINK_MODES.indexOf(s.fileLinks);
      send({ type: 'setFileLinks', mode: FILE_LINK_MODES[(i + (e.key === 'ArrowRight' ? 1 : FILE_LINK_MODES.length - 1)) % FILE_LINK_MODES.length] });
      return;
    }
    if (onEffort && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      stepEffort(s, model, e.key === 'ArrowRight' ? 1 : -1);
      return;
    }
    if (e.key === 'ArrowLeft' && view !== 'root' && !query) {
      e.preventDefault();
      return setView('root');
    }
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (!onEffort && all[at]?.dataset.row !== 'fileLinks') all[at]?.click();
    }
  };

  const row = (r: Row): ComponentChildren => (
    <button type="button" role={r.on === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={r.on} aria-haspopup={r.more && r.keep ? 'menu' : undefined} tabIndex={-1} class={`cmd-row ${r.disabled ? 'wf-greyed' : ''}`} aria-disabled={r.disabled} key={r.id} data-row={r.id} title={r.title} onClick={r.run}>
      <span class="cmd-label">
        {r.label}
        {r.tag && <NewTag id={r.tag} />}
      </span>
      {r.hint && <span class="cmd-hint">{r.hint}</span>}
      {(r.value || r.more || r.alert || r.on !== undefined) && (
        <span class="cmd-value">
          {r.alert && <span class="alert-mark" role="img" aria-label="Needs attention" />}
          {r.value && <span class="cmd-value-text">{r.value}</span>}
          {r.on !== undefined && <span class={`switch-mark ${r.on ? 'on' : ''}`} aria-hidden="true" />}
          {r.more && <IconChevron size={11} class="chev-right" />}
        </span>
      )}
    </button>
  );
  const back = (title: string) => (
    <button type="button" role="menuitem" tabIndex={-1} class="cmd-row cmd-back" data-row="back" onClick={() => setView('root')}>
      <IconChevron size={11} class="chev-left" />
      <span class="cmd-label">{title}</span>
    </button>
  );
  const commandRows = commands.map((c) => (
    <button type="button" role="menuitem" tabIndex={-1} class="cmd-row cmd-slash" key={c.name} data-row={`/${c.name}`} title={c.description} onClick={() => (onClose(), onCommand(c))}>
      <span class="cmd-name">
        /{c.name}
        {c.argumentHint && <span class="popup-hint"> {c.argumentHint}</span>}
      </span>
      <span class="cmd-hint">{c.description}</span>
      {c.source !== 'builtin' && <span class="tag">{c.source === 'engine' ? ENGINE_LABELS[s.engine] : c.source}</span>}
    </button>
  ));

  return (
    <div class="oh-pop cmd-menu" ref={root} role="dialog" aria-label="Commands and settings" onKeyDown={onKeyDown}>
      <input ref={input} type="text" class="cmd-filter" role="combobox" aria-expanded="true" aria-controls="oh-cmd-list" aria-label="Filter commands" placeholder={view === 'commands' ? 'Filter slash commands…' : 'Filter commands…'} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
      <div class="cmd-list" id="oh-cmd-list" role="menu" aria-label="Commands and settings">
        {view === 'engine' && (
          <div class="cmd-sub">
            {back('Engine')}
            <EngineRows s={s} onDone={onClose} />
          </div>
        )}
        {view === 'agent' && (
          <div class="cmd-sub">
            {back('Agent')}
            <AgentRows s={s} onDone={onClose} />
          </div>
        )}
        {view === 'awake' && (
          <div class="cmd-sub" role="group" aria-label="Keep computer awake">
            {back('Keep computer awake')}
            <p class="cmd-note">Stop the computer sleeping…</p>
            {AWAKE_MODES.map((m) => (
              <button type="button" role="menuitemradio" aria-checked={s.keepAwake.mode === m.id} tabIndex={-1} class="cmd-row" key={m.id} data-row={`awake-${m.id}`} onClick={() => send({ type: 'setKeepAwake', mode: m.id })}>
                <span class="cmd-label">{m.label}</span>
                {m.hint && <span class="cmd-hint">{m.hint}</span>}
                <span class="cmd-value">{s.keepAwake.mode === m.id && <span class="radio-mark" aria-hidden="true" />}</span>
              </button>
            ))}
            {s.keepAwake.mode !== 'never' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  class="cmd-row"
                  data-row="awake-hours"
                  title="Click to change"
                  onClick={() => send({ type: 'setKeepAwake', hours: AWAKE_HOURS[(AWAKE_HOURS.indexOf(s.keepAwake.hours as (typeof AWAKE_HOURS)[number]) + 1) % AWAKE_HOURS.length] })}
                >
                  <span class="cmd-label">Give up after</span>
                  <span class="cmd-value">
                    <span class="cmd-value-text">{`${s.keepAwake.hours} ${s.keepAwake.hours === 1 ? 'hour' : 'hours'}`}</span>
                  </span>
                </button>
                <button type="button" role="menuitemcheckbox" aria-checked={s.keepAwake.screen} tabIndex={-1} class="cmd-row" data-row="awake-screen" onClick={() => send({ type: 'setKeepAwake', screen: !s.keepAwake.screen })}>
                  <span class="cmd-label">Also keep the screen on</span>
                  <span class="cmd-value">
                    <span class={`switch-mark ${s.keepAwake.screen ? 'on' : ''}`} aria-hidden="true" />
                  </span>
                </button>
                <p class="cmd-note">Only on mains power: on battery the computer may sleep as usual.{s.keepAwake.note ? ` ${s.keepAwake.note}` : ''}</p>
              </>
            )}
          </div>
        )}
        {view === 'commands' && (
          <div class="cmd-sub">
            {back('Slash commands')}
            {commandRows}
            {commands.length === 0 && <p class="cmd-empty">No command matches.</p>}
          </div>
        )}
        {shown.map((sec) => (
          <section class="cmd-section" key={sec.title} role="group" aria-label={sec.title}>
            <h3>{sec.title}</h3>
            {sec.rows.map((r) =>
              r === 'effort' ? (
                <div class="cmd-effort" key="effort" data-row="effort">
                  <EffortSlider s={s} model={model} />
                </div>
              ) : r === 'fileLinks' ? (
                <FileLinksRow key="fileLinks" mode={s.fileLinks} />
              ) : (
                row(r)
              ),
            )}
          </section>
        ))}
        {view === 'root' && commands.length > 0 && (
          <section class="cmd-section" role="group" aria-label="Slash commands">
            <h3>Slash commands</h3>
            {commandRows}
          </section>
        )}
        {view === 'root' && shown.length === 0 && commands.length === 0 && <p class="cmd-empty">Nothing matches.</p>}
      </div>
    </div>
  );
}
