import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { filterCommands } from '../../../src/core/slashCommands';
import { effortHint, effortLabel, effortShortLabel, isCostlyEffort } from '../../../src/shared/effort';
import { providerBrand } from '../../../src/shared/providerColors';
import type { ViewState } from '../../../src/shared/protocol';
import type { AgentTurn } from '../../../src/shared/subagents';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { Attachment, EngineId, SlashCommand } from '../../../src/shared/types';
import { IconBrain, IconChart, IconCheck, IconChevron, IconClip, IconClock, IconClose, IconFile, IconImage, IconSend, IconShield, IconStop, IconWarn, IconZap, IconPlus } from '../icons';
import { AgentsPill } from './AgentMap';
import { WhenMenu } from './Scheduled';
import { billedInCredits, compact, contextAfter, costText, money, tokensAll, tokensCached, usageDetail } from '../format';
import { send, store } from '../store';

type Popup = { kind: 'slash'; items: SlashCommand[]; index: number } | { kind: 'file'; items: { path: string; relative: string }[]; index: number; start: number; query: string } | undefined;

// Subscription sign-ins first; API keys (Direct BYOK) last.
const ENGINE_ORDER: EngineId[] = ['opencode', 'claude-code', 'codex', 'vscode-lm', 'direct'];

function fileToAttachment(file: File): Promise<Attachment | undefined> {
  return new Promise((resolve) => {
    if (file.size > 5 * 1024 * 1024) return resolve(undefined);
    const reader = new FileReader();
    const image = file.type.startsWith('image/');
    reader.onerror = () => resolve(undefined);
    reader.onload = () => {
      const name = file.name || (image ? `pasted-${Date.now()}.${file.type.split('/')[1] ?? 'png'}` : 'pasted.txt');
      if (image) resolve({ id: '', kind: 'image', name, mime: file.type, dataUrl: String(reader.result), size: file.size });
      else resolve({ id: '', kind: 'file', name, mime: 'text/plain', text: String(reader.result), size: file.size });
    };
    if (image) reader.readAsDataURL(file);
    else reader.readAsText(file);
  });
}

/** Paths or file:// URIs carried by a drag from the VS Code explorer or editor tabs. */
export function droppedPaths(dt: DataTransfer): string[] {
  const out = new Set<string>();
  for (const type of ['resourceurls', 'codefiles']) {
    try {
      for (const v of JSON.parse(dt.getData(type) || '[]') as string[]) out.add(v);
    } catch {
      /* not JSON */
    }
  }
  for (const line of (dt.getData('text/uri-list') || '').split(/\r?\n/)) if (line.startsWith('file://')) out.add(line.trim());
  // VS Code reports the same file both as a path and as a URI.
  const uris = [...out].filter((v) => v.startsWith('file://'));
  return uris.length ? uris : [...out];
}

export function Composer({ s, agents, onOpenPanel }: { s: ViewState; agents: AgentTurn; onOpenPanel: (p: 'models' | 'agents') => void }) {
  const brand = s.providerColors ? providerBrand(s.engine, s.model) : undefined;
  // The file open in the editor, one click away (like Copilot's "current file"), unless it is already attached.
  const af = s.activeFile;
  const activeLabel = af ? `${af.name.split('/').pop()}${af.selection ? `:${af.selection.startLine}-${af.selection.endLine}` : ''}` : '';
  const suggestFile = !!af && s.trusted && !s.attachments.some((a) => a.path === af.path && (af.selection ? a.range?.startLine === af.selection.startLine && a.range?.endLine === af.selection.endLine : !a.range));
  const [text, setText] = useState('');
  const [popup, setPopup] = useState<Popup>();
  const [menu, setMenu] = useState<'engine' | 'effort' | 'agent' | 'approvals' | 'later' | undefined>();
  const input = useRef<HTMLTextAreaElement>(null);
  const searchSeq = useRef(0);
  const busy = s.activity !== 'idle';

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  useEffect(
    () =>
      store.onHostMessage((m) => {
        if (m.type === 'focusInput') input.current?.focus();
        if (m.type === 'insertText') {
          setText((t) => (t ? `${t}\n${m.text}` : m.text));
          input.current?.focus();
        }
      }),
    [],
  );
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest('.menu-anchor')) setMenu(undefined);
    };
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, []);

  const refreshPopup = (value: string, caret: number) => {
    const slash = /^\/([\w:.-]*)$/.exec(value.slice(0, caret));
    if (slash && !value.slice(caret).trim()) {
      const items = filterCommands(s.commands, slash[1], 40);
      setPopup(items.length ? { kind: 'slash', items, index: 0 } : undefined);
      return;
    }
    const at = /(^|\s)@([^\s@]*)$/.exec(value.slice(0, caret));
    if (at) {
      const query = at[2];
      const start = caret - query.length - 1;
      const seq = ++searchSeq.current;
      void store.searchFiles(query).then((items) => {
        if (seq !== searchSeq.current) return;
        setPopup(items.length ? { kind: 'file', items, index: 0, start, query } : undefined);
      });
      return;
    }
    searchSeq.current++;
    setPopup(undefined);
  };

  const submit = (value = text) => {
    if (!value.trim() && s.attachments.length === 0) return;
    // While a reply is being written the message waits its turn (the host queues it); it is never dropped.
    send({ type: 'send', text: value });
    setText('');
    // A file search still on its way must not open its list over the emptied box and swallow the next Enter.
    searchSeq.current++;
    setPopup(undefined);
  };

  /** Send later: at `at`, or (a time that has passed) as soon as the reply in progress is done. */
  const later = (at: number) => {
    setMenu(undefined);
    if (!text.trim() && s.attachments.length === 0) return;
    send({ type: 'schedule', text, at });
    setText('');
    setPopup(undefined);
    input.current?.focus();
  };
  const nothingToSend = !text.trim() && s.attachments.length === 0;

  const accept = (p: NonNullable<Popup>, index = p.index) => {
    if (p.kind === 'slash') {
      const cmd = p.items[index];
      if (!cmd) return;
      // Commands without arguments run right away; the others wait for their argument.
      if (!cmd.argumentHint) submit(`/${cmd.name}`);
      else {
        setText(`/${cmd.name} `);
        setPopup(undefined);
        input.current?.focus();
      }
    } else {
      const file = p.items[index];
      if (!file) return;
      const before = text.slice(0, p.start);
      const after = text.slice(p.start + 1 + p.query.length);
      setText(`${before}@${file.relative} ${after.replace(/^\s/, '')}`);
      send({ type: 'addPaths', paths: [file.path] });
      setPopup(undefined);
      input.current?.focus();
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (popup) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = popup.items.length;
        setPopup({ ...popup, index: (popup.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n });
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        accept(popup);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setPopup(undefined);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      // The box itself is the source of truth: a key pressed right after typing must not see an older text.
      submit(input.current?.value ?? text);
    }
    if (e.key === 'Escape' && busy) send({ type: 'abort' });
  };

  const onPaste = (e: ClipboardEvent) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length === 0) return;
    e.preventDefault();
    for (const f of files) void fileToAttachment(f).then((a) => a && send({ type: 'addAttachment', attachment: a }));
  };

  const engineStatus = s.engines.find((e) => e.engine === s.engine);
  // Nothing to choose from yet: say that the list is on its way instead of asking for a choice.
  const modelsPending = !s.model && s.trusted && !s.providers.some((p) => p.models.length > 0) && (s.loading || s.modelList.state === 'loading' || s.modelList.state === 'checking');
  const modelInfo = s.model && s.providers.flatMap((p) => p.models).find((m) => m.providerId === s.model!.providerId && m.modelId === s.model!.modelId);
  // Thinking effort: shown only for models whose engine has such a setting.
  const efforts = modelInfo?.efforts ?? [];
  const effortId = s.effort ?? modelInfo?.defaultEffort;
  const effortName = effortId ? effortLabel(effortId) : 'Effort';
  // In a narrow side bar the short form leaves the room to the model's name.
  const effortShort = effortId ? effortShortLabel(effortId) : '';

  return (
    <div class="composer">
      {popup && (
        <div class="popup" role="listbox" aria-label={popup.kind === 'slash' ? 'Commands' : 'Files'}>
          {popup.kind === 'slash'
            ? popup.items.map((c, i) => (
                <button type="button" role="option" aria-selected={i === popup.index} key={c.name} class={`popup-item ${i === popup.index ? 'active' : ''}`} onMouseDown={(e) => (e.preventDefault(), accept(popup, i))} ref={(el) => {
                    if (i === popup.index) el?.scrollIntoView({ block: 'nearest' });
                  }}>
                  <span class="popup-name">
                    /{c.name}
                    {c.argumentHint && <span class="popup-hint"> {c.argumentHint}</span>}
                  </span>
                  <span class="popup-desc">{c.description}</span>
                  {c.source !== 'builtin' && <span class="tag">{c.source === 'engine' ? ENGINE_LABELS[s.engine] : c.source}</span>}
                </button>
              ))
            : popup.items.map((f, i) => (
                <button type="button" role="option" aria-selected={i === popup.index} key={f.path} class={`popup-item ${i === popup.index ? 'active' : ''}`} onMouseDown={(e) => (e.preventDefault(), accept(popup, i))} ref={(el) => {
                    if (i === popup.index) el?.scrollIntoView({ block: 'nearest' });
                  }}>
                  <IconFile size={13} />
                  <span class="popup-name">{f.relative.split('/').pop()}</span>
                  <span class="popup-desc">{f.relative}</span>
                </button>
              ))}
        </div>
      )}

      {(s.attachments.length > 0 || suggestFile) && (
        <div class="chips attachments">
          {suggestFile && (
            <button
              type="button"
              class="chip suggest"
              title={`Add ${s.activeFile!.selection ? 'the selected lines of ' : ''}${s.activeFile!.path} as context`}
              aria-label={`Add ${activeLabel} as context`}
              onClick={() => send({ type: 'addActiveFile' })}
            >
              <IconPlus size={11} />
              <IconFile size={13} />
              <span>{activeLabel}</span>
            </button>
          )}
          {s.attachments.map((a) => (
            <span class="chip" key={a.id} title={a.path ?? a.name}>
              {a.kind === 'image' && a.dataUrl ? <img class="thumb" src={a.dataUrl} alt="" /> : a.kind === 'image' ? <IconImage size={13} /> : <IconFile size={13} />}
              <span>{a.name}</span>
              <button type="button" class="chip-x" aria-label={`Remove ${a.name}`} onClick={() => send({ type: 'removeAttachment', id: a.id })}>
                <IconClose size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      <div class="input-box">
        <textarea
          ref={input}
          rows={1}
          value={text}
          placeholder={s.trusted ? 'Ask anything. / for commands, @ for files' : 'Trust this workspace to chat'}
          aria-label="Message"
          onInput={(e) => {
            const el = e.currentTarget;
            store.typing();
            setText(el.value);
            refreshPopup(el.value, el.selectionStart ?? el.value.length);
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={() => setTimeout(() => setPopup(undefined), 120)}
        />
        <div class="input-actions">
          <button type="button" class="icon-btn" title="Attach files" aria-label="Attach files" onClick={() => send({ type: 'pickFiles' })}>
            <IconClip />
          </button>
          <span class="menu-anchor later-anchor">
            <button
              type="button"
              class={`icon-btn later-btn ${menu === 'later' ? 'on' : ''}`}
              title={nothingToSend ? 'Send later: type a message first' : busy ? 'Send later, or when this reply is done' : 'Send later'}
              aria-label="Send later"
              aria-haspopup="menu"
              aria-expanded={menu === 'later'}
              disabled={nothingToSend || !s.trusted}
              onClick={() => setMenu(menu === 'later' ? undefined : 'later')}
            >
              <IconClock />
            </button>
            {menu === 'later' && <WhenMenu busy={busy} onPick={later} />}
          </span>
          {busy && (
            <button type="button" class={`send stop ${nothingToSend ? '' : 'beside'}`} title="Stop (Esc)" aria-label="Stop" onClick={() => send({ type: 'abort' })}>
              <IconStop />
            </button>
          )}
          {(!busy || !nothingToSend) && (
            <button type="button" class="send" title={busy ? 'Send when this reply is done (Enter)' : 'Send (Enter)'} aria-label={busy ? 'Send when this reply is done' : 'Send'} disabled={nothingToSend} onClick={() => submit(input.current?.value ?? text)}>
              <IconSend />
            </button>
          )}
        </div>
      </div>

      <div class="controls">
        <span class="menu-anchor">
          <button type="button" class="pill" aria-haspopup="menu" aria-expanded={menu === 'engine'} title={engineStatus?.detail ?? `Engine: ${ENGINE_LABELS[s.engine]}`} onClick={() => setMenu(menu === 'engine' ? undefined : 'engine')}>
            <span class={`dot ${engineStatus?.state ?? 'idle'}`} />
            <span class="pill-text">{ENGINE_LABELS[s.engine]}</span>
            <IconChevron size={11} />
          </button>
          {menu === 'engine' && (
            <div class="menu" role="menu">
              {ENGINE_ORDER.filter((id) => s.engines.some((e) => e.engine === id)).map((id) => {
                const st = s.engines.find((e) => e.engine === id)!;
                return (
                  <button type="button" role="menuitemradio" aria-checked={id === s.engine} class={`menu-item ${id === s.engine ? 'active' : ''}`} key={id} onClick={() => (setMenu(undefined), send({ type: 'setEngine', engine: id }))}>
                    <span class={`dot ${st.state}`} />
                    <span class="menu-label">{ENGINE_LABELS[id]}</span>
                    <span class="menu-sub">{st.state === 'ready' ? (st.version ? `v${st.version}` : 'ready') : st.state === 'unavailable' ? 'not available' : ''}</span>
                  </button>
                );
              })}
              <div class="menu-sep" />
              <button type="button" role="menuitem" class="menu-item" onClick={() => (setMenu(undefined), send({ type: 'manageProviders' }))}>
                <span class="menu-label">Sign in, providers and API keys…</span>
              </button>
            </div>
          )}
        </span>

        <button type="button" class="pill model" title={s.model ? `${s.model.providerId}/${s.model.modelId}${brand ? ` · ${brand.label}` : ''}` : modelsPending ? `Loading the models of ${ENGINE_LABELS[s.engine]}…` : 'Choose a model'} onClick={() => onOpenPanel('models')}>
          <span class="pill-text">{modelInfo?.name ?? s.model?.modelId ?? (modelsPending ? 'Loading models…' : 'Choose model')}</span>
          <IconChevron size={11} />
        </button>

        {efforts.length > 0 && (
          <span class="menu-anchor effort-anchor">
            <button
              type="button"
              class={`pill effort ${s.effort && isCostlyEffort(s.effort) ? 'costly' : ''}`}
              aria-haspopup="menu"
              aria-expanded={menu === 'effort'}
              title={`Effort: ${effortName}. How hard the model thinks before it answers`}
              aria-label={`Effort: ${effortName}`}
              onClick={() => setMenu(menu === 'effort' ? undefined : 'effort')}
            >
              <IconBrain size={12} />
              <span class="pill-text effort-full">{effortName}</span>
              <span class="pill-text effort-short">{effortShort}</span>
            </button>
            {menu === 'effort' && (
              <div class="menu effort-menu" role="menu" aria-label="Effort">
                <div class="menu-note">How hard the model thinks. Higher levels are more thorough, but slower, and use up your plan's limits (or tokens) faster.</div>
                <button type="button" role="menuitemradio" aria-checked={!s.effort} class={`menu-item two-line ${!s.effort ? 'active' : ''}`} onClick={() => (setMenu(undefined), send({ type: 'setEffort', effort: null }))}>
                  <span class="menu-check">{!s.effort && <IconCheck size={12} />}</span>
                  <span class="menu-text">
                    <span class="menu-label">Default</span>
                    <span class="menu-desc">{modelInfo?.defaultEffort ? `${effortLabel(modelInfo.defaultEffort)}, the model's own setting` : "The model's own setting"}</span>
                  </span>
                </button>
                {efforts.map((e) => (
                  <button type="button" role="menuitemradio" aria-checked={s.effort === e.id} class={`menu-item two-line ${s.effort === e.id ? 'active' : ''}`} key={e.id} onClick={() => (setMenu(undefined), send({ type: 'setEffort', effort: e.id }))}>
                    <span class="menu-check">{s.effort === e.id && <IconCheck size={12} />}</span>
                    <span class="menu-text">
                      <span class="menu-label">
                        {effortLabel(e.id)}
                        {e.id === modelInfo?.defaultEffort && <span class="menu-tag">default</span>}
                      </span>
                      {effortHint(e) && <span class="menu-desc">{effortHint(e)}</span>}
                      {isCostlyEffort(e.id) && (
                        <span class="menu-desc menu-warn">
                          <IconWarn size={11} /> Uses your limits much faster
                        </span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </span>
        )}

        {s.agents.length > 0 && (
          <span class="menu-anchor">
            <button type="button" class="pill" aria-haspopup="menu" aria-expanded={menu === 'agent'} title="Agent" onClick={() => setMenu(menu === 'agent' ? undefined : 'agent')}>
              <span class="pill-text">{s.agent ?? 'agent'}</span>
              <IconChevron size={11} />
            </button>
            {menu === 'agent' && (
              <div class="menu" role="menu">
                {s.agents.map((a) => (
                  <button type="button" role="menuitemradio" aria-checked={a.name === s.agent} class={`menu-item ${a.name === s.agent ? 'active' : ''}`} key={a.name} title={a.description} onClick={() => (setMenu(undefined), send({ type: 'setAgent', agent: a.name }))}>
                    <span class="menu-label">{a.name}</span>
                  </button>
                ))}
              </div>
            )}
          </span>
        )}

        <span class="menu-anchor approvals-anchor">
          <button
            type="button"
            class={`pill approvals ${s.approvals}`}
            aria-haspopup="menu"
            aria-expanded={menu === 'approvals'}
            title={s.approvals === 'auto' ? 'Auto mode: the agent proceeds without asking' : 'Ask mode: the agent asks before it acts'}
            onClick={() => setMenu(menu === 'approvals' ? undefined : 'approvals')}
          >
            {s.approvals === 'auto' ? <IconZap size={12} /> : <IconShield size={12} />}
            <span class="pill-text">{s.approvals === 'auto' ? 'Auto' : 'Ask'}</span>
          </button>
          {menu === 'approvals' && (
            <div class="menu approvals-menu" role="menu">
              <button type="button" role="menuitemradio" aria-checked={s.approvals === 'ask'} class={`menu-item two-line ${s.approvals === 'ask' ? 'active' : ''}`} onClick={() => (setMenu(undefined), send({ type: 'setApprovals', mode: 'ask' }))}>
                <IconShield size={13} />
                <span class="menu-text">
                  <span class="menu-label">Ask before acting</span>
                  <span class="menu-desc">You approve commands, file edits and tool calls</span>
                </span>
              </button>
              <button type="button" role="menuitemradio" aria-checked={s.approvals === 'auto'} class={`menu-item two-line ${s.approvals === 'auto' ? 'active' : ''}`} onClick={() => (setMenu(undefined), send({ type: 'setApprovals', mode: 'auto' }))}>
                <IconZap size={13} />
                <span class="menu-text">
                  <span class="menu-label">Auto</span>
                  <span class="menu-desc">Proceeds without asking for permission</span>
                </span>
              </button>
              {s.engine === 'codex' && <div class="menu-note">Codex never stops to ask here; its sandbox setting limits what it can do.</div>}
            </div>
          )}
        </span>

        <AgentsPill turn={agents} onOpen={() => onOpenPanel('agents')} />
        <SessionTokens s={s} />
        <ContextMeter s={s} limit={modelInfo?.contextWindow} onOpen={() => send({ type: 'send', text: '/usage' })} />
      </div>
    </div>
  );
}

/** Tokens used by the open session so far, always in view; opens the usage panel. */
function SessionTokens({ s }: { s: ViewState }) {
  const u = s.sessionUsage?.usage;
  if (!u || !s.sessionId) return null;
  const total = tokensAll(u);
  if (!total) return null;
  const replies = s.sessionUsage!.messages;
  // A Copilot session is shown in AI credits, as Copilot bills it; "≈" when a reply's tokens had to be estimated.
  const answered = s.messages.filter((m) => m.role === 'assistant' && m.usage);
  const model = s.engine === 'vscode-lm' && answered.length > 0 && answered.every((m) => billedInCredits(m.model)) ? answered[0]!.model : undefined;
  const shown = costText({ cost: u.cost, estimated: answered.some((m) => m.usage!.estimated) }, model);
  const label = `This session used ${total.toLocaleString()} tokens${u.cost ? ` (${shown}${model ? `, ${money(u.cost)}` : ''})` : ''} over ${replies} ${replies === 1 ? 'reply' : 'replies'}: ${usageDetail(u)}.${tokensCached(u) > 0 ? ' Cache reads are not part of the number shown.' : ''}${u.cost ? (model ? ' Cost is from the tokens Copilot reported; "≈" means some were estimated.' : ' Cost is what the engine reported, or an estimate from list prices.') : ''} Click for details.`;
  return (
    <button type="button" class={`pill session-tokens ${u.cost > 0 ? 'has-cost' : ''}`} title={label} aria-label={label} onClick={() => send({ type: 'send', text: '/usage' })}>
      <IconChart size={12} />
      <span class="pill-text">
        <span class="session-count">{compact(total)}</span>
        {u.cost > 0 && <span class="session-sep"> · </span>}
        {u.cost > 0 && <span class="session-cost">{model ? costText({ cost: u.cost, estimated: answered.some((m) => m.usage!.estimated) }, model, true) : shown}</span>}
      </span>
    </button>
  );
}

/**
 * How full the model's context window is, judged by the last reply: its input already
 * contains the whole conversation so far. A ring, plus the percentage once it matters.
 */
function ContextMeter({ s, limit, onOpen }: { s: ViewState; limit: number | undefined; onOpen: () => void }) {
  if (!limit) return null;
  let used = 0;
  for (let i = s.messages.length - 1; i >= 0 && !used; i--) {
    const m = s.messages[i];
    if (m.role === 'assistant' && m.usage) used = contextAfter(m, s.engine) ?? 0;
    // A reply whose context size is unknown says nothing about the ones before it either.
    if (m.role === 'assistant' && m.usage && !used) break;
  }
  if (!used) return null;
  const ratio = Math.min(1, used / limit);
  const pct = Math.round(ratio * 100);
  const level = ratio >= 0.9 ? 'full' : ratio >= 0.75 ? 'high' : 'ok';
  const r = 6;
  const c = 2 * Math.PI * r;
  const advice = level === 'ok' ? '' : s.capabilities.compact ? ' Run /compact to make room.' : ' Start a new session soon.';
  const label = `Context: about ${compact(used)} of ${compact(limit)} tokens (${pct}%).${advice}`;
  return (
    <button type="button" class={`context-meter ${level}`} title={label} aria-label={label} onClick={onOpen}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle class="track" cx="8" cy="8" r={r} fill="none" stroke-width="2" />
        <circle class="fill" cx="8" cy="8" r={r} fill="none" stroke-width="2" stroke-linecap="round" stroke-dasharray={`${(ratio * c).toFixed(2)} ${c.toFixed(2)}`} transform="rotate(-90 8 8)" />
      </svg>
      {level !== 'ok' && <span class="context-pct">{pct}%</span>}
    </button>
  );
}
