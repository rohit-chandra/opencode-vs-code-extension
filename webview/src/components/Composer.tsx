import { compareKind, compareLabel } from '../../../src/shared/compare';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { shellCommand } from '../../../src/shared/shell';
import { filterCommands } from '../../../src/core/slashCommands';
import { effortLabel, effortShortLabel, isCostlyEffort } from '../../../src/shared/effort';
import { modelSource, shortModelName } from '../../../src/shared/modelSource';
import type { ViewState } from '../../../src/shared/protocol';
import type { AgentTurn } from '../../../src/shared/subagents';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { Attachment, ModelRef, SlashCommand } from '../../../src/shared/types';
import { IconAgent, IconClip, IconClock, IconClose, IconCompare, IconDocument, IconFile, IconGithub, IconImage, IconPlus, IconQuote, IconRewind, IconSend, IconShield, IconSlash, IconStop, IconTerminal, IconZap } from '../icons';
import { pastedGithubLink } from '../../../src/shared/context';
import { linkPaste } from '../../../src/shared/sessionStates';
import { AgentsPill } from './AgentMap';
import { GoalChip, GoalSetup, IconBeaker, IconBug, act, goalText } from './Workflow';
import { goalUnsupportedReason } from '../../../src/shared/goal';
import { CommandMenu, menuNeedsAttention } from './CommandMenu';
import { ModelPopup } from './ModelPopup';
import type { PanelName } from './Panels';
import { AgentRows, moveFocus } from './Pickers';
import { WhenMenu } from './Scheduled';
import { askStopAndSend } from './Queue';
import { SecretCard, SecretMirror, findSecrets } from './Secrets';
import { DictationCard, DictationLineView, DictationMirror, DictationPill, DownloadBar, MicButton, useDictation, useNarrow } from './Dictation';
import type { OutboundMatch } from '../../../src/shared/secretScan';
import type { SecretDecision } from '../../../src/shared/vault';
import { compact, contextAfter } from '../format';
import { send, store } from '../store';

type Popup = { kind: 'slash'; items: SlashCommand[]; index: number } | { kind: 'file'; items: { path: string; relative: string }[]; index: number; start: number; query: string } | undefined;


/** A pasted or dropped file as an attachment that carries its content. Over 5 MB: none. */
export function fileToAttachment(file: File): Promise<Attachment | undefined> {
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

/**
 * What a drag from VS Code's Explorer or editor tabs names: paths, `file://` URIs, and in a
 * window connected to WSL, SSH or a container `vscode-remote://` URIs. The host works out
 * which of them it can read (`droppedPath`), so nothing is filtered here.
 */
export function droppedPaths(dt: DataTransfer): string[] {
  const out = new Set<string>();
  for (const type of ['resourceurls', 'codefiles']) {
    try {
      for (const v of JSON.parse(dt.getData(type) || '[]') as unknown[]) if (typeof v === 'string' && v) out.add(v);
    } catch {
      /* not JSON */
    }
  }
  for (const line of (dt.getData('text/uri-list') || '').split(/\r?\n/)) if (/^(file|vscode-remote):\/\//i.test(line.trim())) out.add(line.trim());
  return [...out];
}

type Menu = 'plus' | 'commands' | 'model' | 'agent' | 'approvals' | 'later' | undefined;

/**
 * The message box. Everything else lives on its bottom row: context (+), commands and settings
 * (/), the model, the agent, and on the right the context ring, approvals, Send later and Send.
 * `openModels` is bumped by the host's `/model`.
 */
export function Composer({ s, agents, waiting, openModels, onOpenPanel, onModelDetails }: { s: ViewState; agents: AgentTurn; /** The open turn only waits: for a background task (`background`) or for its agents (`agents`). */ waiting?: string; openModels: number; onOpenPanel: (p: PanelName) => void; onModelDetails: (ref: ModelRef) => void }) {
  // The file open in the editor, one click away (like Copilot's "current file"), unless it is already attached.
  const af = s.activeFile;
  const activeLabel = af ? `${af.name.split('/').pop()}${af.selection ? `:${af.selection.startLine}-${af.selection.endLine}` : ''}` : '';
  const suggestFile = !!af && s.trusted && !s.attachments.some((a) => a.path === af.path && (af.selection ? a.range?.startLine === af.selection.startLine && a.range?.endLine === af.selection.endLine : !a.range));
  const [text, setText] = useState('');
  /** Whether the host has been told that this message is being written. */
  const composing = useRef(false);
  // Reset while rendering, not in an effect: an effect of the empty box can run after the next message's first key.
  if (!text) composing.current = false;
  const [popup, setPopup] = useState<Popup>();
  /** The goal popup was closed for this text with Cancel (it opens again once the text changes). */
  const [goalClosed, setGoalClosed] = useState<string | undefined>();
  const [goalOpen, setGoalOpen] = useState(false);
  /** Start of the goal popup that is open, so Enter in the message box starts it too. */
  const goalStart = useRef<(() => void) | undefined>(undefined);
  const [menu, setMenu] = useState<Menu>();
  // The unsent text is kept by the host per engine and session, so a reload or a restart of VS Code does not lose it.
  const draftKey = `${s.engine}:${s.sessionId ?? 'new'}`;
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const [restored, setRestored] = useState(false);
  /** The restored draft had a secret taken out when it was kept. */
  const [draftMasked, setDraftMasked] = useState(false);
  /** Send found secrets: the card asks what to do with each before anything leaves (boards 2, A4). */
  const [secretCheck, setSecretCheck] = useState<{ matches: OutboundMatch[]; go: (d: SecretDecision[]) => void }>();
  const draftAsked = useRef(false);
  const draftSaved = useRef('');
  useEffect(() => {
    if (s.loading || draftAsked.current) return;
    draftAsked.current = true;
    send({ type: 'draftLoad', key: draftKey });
  }, [s.loading, draftKey]);
  useEffect(() => {
    if (!draftAsked.current || text === draftSaved.current) return;
    const t = setTimeout(() => {
      draftSaved.current = text;
      send({ type: 'draftSave', key: draftKeyRef.current, text });
    }, 400);
    return () => clearTimeout(t);
  }, [text]);
  useEffect(() => {
    if (!text) setRestored(false);
  }, [text]);
  const [modelLeft, setModelLeft] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const searchSeq = useRef(0);
  // The lists of the message box close a moment after it loses the focus; coming back to it calls that off.
  const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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
        if (m.type === 'draft' && m.text && m.key === draftKeyRef.current) {
          draftSaved.current = m.text;
          setText((t) => {
            if (t) return t;
            setRestored(true);
            setDraftMasked(m.masked === true);
            return m.text;
          });
        }
        if (m.type === 'insertText') {
          setText((t) => (t ? `${t}\n${m.text}` : m.text));
          input.current?.focus();
        }
      }),
    [],
  );
  useEffect(() => {
    // The path is the one the click took: a row that its own click has since removed still counts as inside.
    const close = (e: MouseEvent) => {
      if (!e.composedPath().some((el) => el instanceof HTMLElement && (el.classList.contains('menu-anchor') || el.classList.contains('oh-pop') || el.classList.contains('slash-btn') || el.classList.contains('model-chip')))) setMenu(undefined);
    };
    // Esc closes whichever menu is open, wherever the focus is, and the message box has the keyboard again.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setMenu((open) => {
        if (open) input.current?.focus();
        return undefined;
      });
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', esc);
    };
  }, []);

  const openMenu = (m: NonNullable<Menu>) => {
    // The model popup hangs over the chip that opened it, as far as the box has room for it.
    if (m === 'model' && box.current && chip.current) {
      const room = box.current.clientWidth - Math.min(296, box.current.clientWidth);
      setModelLeft(Math.max(0, Math.min(chip.current.offsetLeft - 8, room)));
    }
    setPopup(undefined);
    setMenu(m);
  };
  const toggleMenu = (m: NonNullable<Menu>) => (menu === m ? setMenu(undefined) : openMenu(m));
  /** Close whatever is open; `refocus` hands the keyboard back to the message box. */
  const closeMenu = (refocus?: boolean) => {
    setMenu(undefined);
    if (refocus) input.current?.focus();
  };
  const menuKeys = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      return closeMenu(true);
    }
    moveFocus(e.currentTarget as HTMLElement, e);
  };
  // `/model` and the menu's "Switch model" open the picker from outside.
  useEffect(() => {
    if (openModels) openMenu('model');
  }, [openModels]);
  // A small menu that has just opened takes the keyboard, so the arrow keys work at once.
  // (Before the browser paints, so no key can arrive between the menu showing and it having the focus.)
  useLayoutEffect(() => {
    if (menu === 'plus' || menu === 'agent' || menu === 'approvals') box.current?.querySelector<HTMLElement>('.menu [aria-checked="true"], .menu [data-nav]')?.focus();
  }, [menu]);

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

  /** The message as it is sent: a quoted text (Quote) goes first, as a "> " block. */
  const withQuote = (value: string): string => {
    const quote = store.quote;
    if (!quote || shellCommand(value) !== undefined) return value;
    store.setQuote(undefined);
    return `${quote.split('\n').map((l) => `> ${l}`).join('\n')}\n\n${value}`;
  };
  /** Run `go` now, or once the user has decided on the card what happens to each secret in the message. */
  const checked = (value: string, go: (secrets?: SecretDecision[]) => void) => {
    const found = findSecrets(s, value, store.quote);
    if (!found.length) return go();
    setMenu(undefined);
    setPopup(undefined);
    setSecretCheck({ matches: found, go: (d) => (setSecretCheck(undefined), go(d)) });
  };
  const submit = (value = text, steer = false) => {
    if (!value.trim() && s.attachments.length === 0) return;
    // `/goal …` is not sent as it is: the popup above the box takes it (Start, or Enter in it).
    if (goalText(value) !== undefined && !goalUnsupportedReason(s.engine) && s.workflow.goal?.status !== 'running') {
      if (goalStart.current) goalStart.current();
      else setGoalOpen(true);
      return;
    }
    checked(value, (secrets) => submitChecked(value, steer, secrets));
  };
  const submitChecked = (value: string, steer: boolean, secrets?: SecretDecision[]) => {
    // While a reply is being written the message waits its turn (the host queues it); it is never dropped.
    // Ctrl+Enter hands it to the agent now instead ("Steer now"); an engine that cannot take it mid-reply asks first.
    if (steer && busy && shellCommand(value) === undefined) {
      const text = withQuote(value);
      if (s.capabilities.steer || s.steerNoAsk.includes(s.engine)) send({ type: 'steer', text, stop: !s.capabilities.steer, secrets });
      else askStopAndSend({ text, secrets });
    } else send({ type: 'send', text: withQuote(value), secrets });
    history.current = -1;
    setText('');
    // A file search still on its way must not open its list over the emptied box and swallow the next Enter.
    searchSeq.current++;
    setPopup(undefined);
  };

  /** Send later: at `at`, or (a time that has passed) as soon as the reply in progress is done. */
  const later = (at: number) => {
    setMenu(undefined);
    if (!text.trim() && s.attachments.length === 0) return;
    checked(text, (secrets) => {
      send({ type: 'schedule', text: withQuote(text), at, secrets });
      setText('');
      setPopup(undefined);
      input.current?.focus();
    });
  };
  // Dictation: what the add-on hears goes into the box at the cursor; "Send it" sends through `submit`, like Send.
  const autoSend = useRef<((t: string) => void) | undefined>(undefined);
  autoSend.current = (t: string) => submit(t);
  const dict = useDictation(s, input, text, setText, autoSend);
  // In a narrow panel, with Stop and Send both on the row, the mic gives way (the shortcut still works).
  const narrow = useNarrow();
  const nothingToSend = !text.trim() && s.attachments.length === 0;
  const shellMode = shellCommand(text) !== undefined || /^\s*!$/.test(text);
  // The ! commands run in this chat, newest first, each once.
  const commands = useMemo(() => [...new Set(s.messages.filter((m) => m.shell).map((m) => m.shell!.command).reverse())], [s.messages]);
  const history = useRef(-1);
  const quote = store.quote;

  /** "Mention file": an @ at the end of the message, with the file list open as if it had been typed. */
  const mention = () => {
    const el = input.current;
    clearTimeout(blurTimer.current);
    const value = `${text}${text && !/\s$/.test(text) ? ' ' : ''}@`;
    setText(value);
    el?.focus();
    refreshPopup(value, value.length);
  };
  /** A command picked in the menu: run it, or put it in the box when it wants an argument. */
  const runCommand = (cmd: SlashCommand) => {
    if (!cmd.argumentHint) return submit(`/${cmd.name}`);
    setText(`/${cmd.name} `);
    input.current?.focus();
  };

  const accept = (p: NonNullable<Popup>, index = p.index) => {
    if (p.kind === 'slash') {
      const cmd = p.items[index];
      if (!cmd) return;
      // Greyed out for an engine that cannot work toward a goal: the row says why.
      if (cmd.name === 'goal' && goalUnsupportedReason(s.engine)) return;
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
    if (popup && !(goalShown && popup.kind === 'slash')) {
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
    if (e.key === 'Escape' && menu) {
      e.preventDefault();
      return setMenu(undefined);
    }
    // Up and Down walk the ! commands run in this chat, while the box is empty or holds one of them.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && commands.length > 0 && (!text || (history.current >= 0 && text === `!${commands[history.current]}`))) {
      const next = e.key === 'ArrowUp' ? Math.min(history.current + 1, commands.length - 1) : history.current - 1;
      e.preventDefault();
      history.current = next;
      setText(next >= 0 ? `!${commands[next]}` : '');
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      // The box itself is the source of truth: a key pressed right after typing must not see an older text.
      submit(input.current?.value ?? text, e.ctrlKey || e.metaKey);
    }
    if (e.key === 'Escape' && busy) send({ type: 'abort' });
  };

  const onPaste = (e: ClipboardEvent) => {
    const files = [...(e.clipboardData?.files ?? [])];
    // A web address pasted over selected words links them: [words](address). Without a selection, a paste is a paste.
    const box = input.current;
    const linked = box && files.length === 0 && !shellMode ? linkPaste(box.value, box.selectionStart, box.selectionEnd, e.clipboardData?.getData('text/plain') ?? '') : undefined;
    if (box && linked) {
      e.preventDefault();
      box.focus();
      // As typing, so Undo takes the link back; where the editor has no such command, set the text directly.
      if (!document.execCommand('insertText', false, linked)) {
        box.setRangeText(linked, box.selectionStart, box.selectionEnd, 'end');
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    // A link to a GitHub issue or pull request becomes a chip with its text and comments.
    const link = files.length === 0 && !shellMode ? pastedGithubLink(e.clipboardData?.getData('text/plain') ?? '') : undefined;
    if (link) {
      e.preventDefault();
      send({ type: 'addContext', kind: 'github', url: link });
      return;
    }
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
  const providerInfo = s.model ? s.providers.find((p) => p.id === s.model!.providerId) : undefined;
  // Which engine, and which provider for engines that reach several, the model runs through.
  const source = s.model ? modelSource(s.engine, providerInfo?.name ?? s.model.providerId) : undefined;
  // Claude Code and Codex list themselves as the provider; the card names the company behind them.
  const providerLabel = s.engine === 'claude-code' ? 'Anthropic' : s.engine === 'codex' ? 'OpenAI' : providerInfo?.name ?? s.model?.providerId ?? '';
  // The account the requests go to: the CLI's own sign-in (Claude Code, Codex), else the provider's stored login.
  const ownAuth = s.auth?.engine === s.engine ? s.auth : undefined;
  const billedBy = ownAuth ? ((ownAuth.billing ?? ownAuth.mode) === 'apiKey' ? 'API key' : 'Subscription sign-in') : undefined;
  const account = ownAuth
    ? [billedBy, ownAuth.label].filter(Boolean).join(' · ')
    : [providerInfo?.signIn, providerInfo?.account].filter(Boolean).join(' · ') || (providerInfo?.connected ? 'Connected (the engine does not say how)' : undefined);
  const modelName = modelInfo?.name ?? s.model?.modelId ?? (modelsPending ? 'Loading models…' : 'Choose model');
  const attention = menuNeedsAttention(s);
  // `/goal` in the box opens the goal popup (board 4b); the text after it is the goal.
  const goalGiven = goalText(text);
  const goalShown = !menu && goalGiven !== undefined && !goalUnsupportedReason(s.engine) && s.workflow.goal?.status !== 'running' && (goalOpen || goalClosed !== text);
  const goalRunning = s.workflow.goal?.status === 'running';

  return (
    <div class="composer">
      {popup && !(goalShown && popup.kind === 'slash') && (
        <div class="popup" role="listbox" aria-label={popup.kind === 'slash' ? 'Commands' : 'Files'}>
          {popup.kind === 'slash'
            ? popup.items.map((c, i) => (
                <button type="button" role="option" aria-selected={i === popup.index} aria-disabled={c.name === 'goal' && !!goalUnsupportedReason(s.engine)} key={c.name} class={`popup-item ${i === popup.index ? 'active' : ''} ${c.name === 'goal' && goalUnsupportedReason(s.engine) ? 'wf-greyed' : ''}`} onMouseDown={(e) => (e.preventDefault(), accept(popup, i))} ref={(el) => {
                    if (i === popup.index) el?.scrollIntoView({ block: 'nearest' });
                  }}>
                  <span class="popup-name">
                    /{c.name}
                    {c.argumentHint && <span class="popup-hint"> {c.argumentHint}</span>}
                  </span>
                  <span class={`popup-desc ${c.name === 'goal' && goalUnsupportedReason(s.engine) ? 'wf-greyed-desc' : ''}`}>{c.name === 'goal' ? (goalUnsupportedReason(s.engine) ?? 'Work toward a goal') : c.description}</span>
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

      {quote && !shellMode && (
        <div class="chips quote-chips">
          <span class="chip quote-chip" title={quote}>
            <IconQuote size={12} />
            <span>{quote.length > 140 ? `${quote.slice(0, 139)}…` : quote}</span>
            <button type="button" class="chip-x" aria-label="Remove the quote" onClick={() => store.setQuote(undefined)}>
              <IconClose size={11} />
            </button>
          </span>
        </div>
      )}
      {goalRunning && (
        <div class="chips wf-goal-chips">
          <GoalChip s={s} />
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
            <span class={`chip ${a.context ? `context-chip ${a.context}` : ''}`} key={a.id} title={a.path ?? a.name}>
              {a.kind === 'image' && a.dataUrl ? <img class="thumb" src={a.dataUrl} alt="" /> : a.kind === 'image' ? <IconImage size={13} /> : <ChipIcon a={a} />}
              <span>{a.label ?? a.name}</span>
              <button type="button" class="chip-x" aria-label={`Remove ${a.name}`} onClick={() => send({ type: 'removeAttachment', id: a.id })}>
                <IconClose size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      {restored && (
        <div class="draft-restored" role="status">
          <IconRewind size={12} />
          <span>Draft restored from before the reload</span>
          {draftMasked && <span class="draft-masked">A token was removed from this draft</span>}
          <button
            type="button"
            class="link-btn"
            onClick={() => {
              setText('');
              setRestored(false);
              input.current?.focus();
            }}
          >
            Clear
          </button>
        </div>
      )}
      {secretCheck && (
        <SecretCard
          key={secretCheck.matches.map((m) => m.value).join('|')}
          s={s}
          matches={secretCheck.matches}
          onSend={secretCheck.go}
          onEdit={() => {
            setSecretCheck(undefined);
            const el = input.current;
            const first = secretCheck.matches.find((m) => m.where === 'text' && text.includes(m.value));
            el?.focus();
            if (el && first) {
              const at = text.indexOf(first.value);
              el.setSelectionRange(at, at + first.value.length);
            }
          }}
        />
      )}
      <DictationCard s={s} />
      <div class={`input-box ${menu === 'commands' || menu === 'model' ? 'pop-open' : ''} ${shellMode ? 'shell-mode' : ''} ${secretCheck || dict.interim ? 'has-mirror' : ''} ${dict.recording ? 'dictating' : ''}`} ref={box}>
        {dict.recording && <span class="dict-edge" aria-hidden="true" />}
        {secretCheck && <SecretMirror input={input} text={text} s={s} />}
        {!secretCheck && dict.interim && <DictationMirror input={input} text={text} range={dict.interim} />}
        {shellMode && (
          <div class="shell-hint">
            <span class="shell-tag">Shell</span>
            <span>Runs in {s.folder ? (s.folder.split(/[\\/]/).filter(Boolean).pop() ?? s.folder) : 'the project folder'} · not sent to the model · Enter to run</span>
          </div>
        )}
        {goalShown && (
          <GoalSetup
            s={s}
            goal={goalGiven ?? ''}
            startRef={goalStart}
            onCancel={() => {
              setGoalClosed(text);
              setGoalOpen(false);
              input.current?.focus();
            }}
            onStart={() => {
              setText('');
              setGoalOpen(false);
              input.current?.focus();
            }}
          />
        )}
        {menu === 'commands' && <CommandMenu s={s} model={modelInfo} onClose={closeMenu} onMention={mention} onPanel={onOpenPanel} onModels={() => openMenu('model')} onCommand={runCommand} />}
        {menu === 'model' && <ModelPopup s={s} model={modelInfo} left={modelLeft} onClose={closeMenu} onDetails={onModelDetails} />}
        <textarea
          ref={input}
          rows={1}
          value={text}
          readOnly={dict.recording}
          placeholder={dict.recording ? 'Listening… speak now' : !s.trusted ? 'Trust this workspace to chat' : goalRunning ? 'Steer the goal, or wait for it to finish' : waiting ? 'Queue a message for when it’s done…' : 'Ask OpenHub'}
          aria-label="Message"
          onInput={(e) => {
            const el = e.currentTarget;
            store.typing();
            // Once per message: an engine may start its process now, so the reply starts sooner. Not for a command.
            if (!composing.current && el.value.trim() && !el.value.startsWith('/') && shellCommand(el.value) === undefined) {
              composing.current = true;
              send({ type: 'composing' });
            }
            setText(el.value);
            refreshPopup(el.value, el.selectionStart ?? el.value.length);
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onFocus={() => clearTimeout(blurTimer.current)}
          onBlur={() => (blurTimer.current = setTimeout(() => setPopup(undefined), 120))}
        />
        {waiting && (
          <div class="stop-hint" id="stop-hint">
            Stop ends the turn and its {waiting === 'agents' ? 'agents' : 'background task'}
          </div>
        )}
        {s.dictation.download && <DownloadBar d={s.dictation} />}
        {s.dictation.line && !dict.recording && <DictationLineView line={s.dictation.line} />}
        {s.dictation.line?.level === 'info' && dict.recording && <DictationLineView line={s.dictation.line} />}
        <div class={`input-row ${dict.recording ? 'dictating' : ''}`}>
          <span class="menu-anchor">
            <button type="button" class={`icon-btn plus-btn ${menu === 'plus' ? 'on' : ''}`} title="Add context" aria-label="Add context" aria-haspopup="menu" aria-expanded={menu === 'plus'} onClick={() => toggleMenu('plus')}>
              <IconPlus />
            </button>
            {menu === 'plus' && (
              <div class="menu plus-menu" role="menu" aria-label="Add context" onKeyDown={menuKeys}>
                <button type="button" role="menuitem" data-nav class="menu-item two-line" onClick={() => (closeMenu(), send({ type: 'pickFiles' }))}>
                  <IconClip size={13} />
                  <span class="menu-text">
                    <span class="menu-label">Attach file</span>
                    <span class="menu-desc">Or hold Shift and drop files on the chat</span>
                  </span>
                </button>
                <button type="button" role="menuitem" data-nav class="menu-item two-line" onClick={() => (closeMenu(), mention())}>
                  <IconFile size={13} />
                  <span class="menu-text">
                    <span class="menu-label">Mention file</span>
                    <span class="menu-desc">From this project</span>
                  </span>
                </button>
                {suggestFile && (
                  <button type="button" role="menuitem" data-nav class="menu-item two-line" onClick={() => (closeMenu(true), send({ type: 'addActiveFile' }))}>
                    <IconPlus size={13} />
                    <span class="menu-text">
                      <span class="menu-label">{af!.selection ? 'Add the selected lines' : 'Add the current file'}</span>
                      <span class="menu-desc">{activeLabel}</span>
                    </span>
                  </button>
                )}
                <div class="menu-sep" />
                <button type="button" role="menuitem" data-nav class="menu-item two-line" onClick={() => (closeMenu(true), send({ type: 'addContext', kind: 'terminalOutput' }))}>
                  <IconTerminal size={13} />
                  <span class="menu-text">
                    <span class="menu-label">Terminal output</span>
                    <span class="menu-desc">Last command in the active terminal</span>
                  </span>
                </button>
                <button type="button" role="menuitem" data-nav class="menu-item two-line" onClick={() => (closeMenu(true), send({ type: 'addContext', kind: 'terminalSelection' }))}>
                  <IconTerminal size={13} />
                  <span class="menu-text">
                    <span class="menu-label">Terminal selection</span>
                    <span class="menu-desc">What you selected there</span>
                  </span>
                </button>
                <div class="menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  data-nav
                  class={`menu-item two-line ${s.workflow.debug ? 'wf-debug-item' : 'wf-greyed'}`}
                  aria-disabled={!s.workflow.debug}
                  title={s.workflow.debug ? 'The call stack, local variables, the exception and the lines around the paused line, as text every engine reads' : 'Start debugging and pause first'}
                  onClick={() => (closeMenu(true), act({ kind: 'addDebug' }))}
                >
                  <IconBug size={13} />
                  <span class="menu-text">
                    <span class="menu-label">Debug session</span>
                    <span class="menu-desc">{s.workflow.debug ? `Paused at ${s.workflow.debug.file}:${s.workflow.debug.line} · call stack, variables, exception` : 'Start debugging and pause first'}</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-nav
                  class={`menu-item two-line ${s.workflow.lastTests ? '' : 'wf-greyed'}`}
                  aria-disabled={!s.workflow.lastTests}
                  onClick={() => (closeMenu(true), act({ kind: 'addTests' }))}
                >
                  <IconBeaker size={13} />
                  <span class="menu-text">
                    <span class="menu-label">Failed tests</span>
                    <span class="menu-desc">{s.workflow.lastTests ? `From the last test run · ${s.workflow.lastTests.label}` : 'None yet: run your tests in the terminal'}</span>
                  </span>
                </button>
                <div class="menu-sep" />
                <button type="button" role="menuitem" data-nav class="menu-item two-line" onClick={() => (closeMenu(), send({ type: 'addContext', kind: 'github' }))}>
                  <IconGithub size={13} />
                  <span class="menu-text">
                    <span class="menu-label">GitHub issue or PR</span>
                    <span class="menu-desc">Paste a link, or pick from this repo</span>
                  </span>
                </button>
                <button type="button" role="menuitem" data-nav class="menu-item two-line" onClick={() => (closeMenu(), send({ type: 'addContext', kind: 'pdf' }))}>
                  <IconDocument size={13} />
                  <span class="menu-text">
                    <span class="menu-label">PDF</span>
                    <span class="menu-desc">Text and pages, up to 100 pages</span>
                  </span>
                </button>
              </div>
            )}
          </span>
          <button
            type="button"
            class={`icon-btn slash-btn ${menu === 'commands' ? 'on' : ''}`}
            title={attention ? 'Commands and settings. An MCP server needs attention.' : 'Commands and settings'}
            aria-label={attention ? 'Commands and settings, an MCP server needs attention' : 'Commands and settings'}
            aria-haspopup="dialog"
            aria-expanded={menu === 'commands'}
            onClick={() => toggleMenu('commands')}
          >
            <IconSlash />
            {attention && <span class="alert-dot" aria-hidden="true" />}
          </button>
          <button
            type="button"
            ref={chip}
            class={`model-chip ${menu === 'model' ? 'on' : ''} ${s.effort && isCostlyEffort(s.effort) ? 'costly' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={menu === 'model'}
            aria-label={`Model: ${modelName}${source?.provider ? ` from ${providerLabel || source.provider}` : ''}${effortId ? `, effort ${effortLabel(effortId)}` : ''}. Engine: ${ENGINE_LABELS[s.engine]}${engineStatus ? `, ${engineStatus.state}` : ''}`}
            aria-describedby={source ? 'model-card' : undefined}
            title={s.model ? undefined : modelsPending ? `Loading the models of ${ENGINE_LABELS[s.engine]}…` : 'Choose a model'}
            onClick={() => toggleMenu('model')}
          >
            <span class={`dot ${engineStatus?.state ?? 'idle'}`} />
            <span class="chip-name">{s.model ? (s.compare.next ? compareLabel(shortModelName(modelName), shortModelName(s.compare.next.name)) : shortModelName(modelName)) : modelName}</span>
            {source?.provider && (
              <span class="chip-source">
                <span class="chip-sep"> · </span>
                {source.provider}
                {source.engine && <span class="chip-engine"> ({source.engine})</span>}
              </span>
            )}
            {efforts.length > 0 && effortId && <span class="chip-effort">{effortShortLabel(effortId)}</span>}
            {source && s.model && (
              <span class="model-card" id="model-card" role="tooltip">
                <span class="card-row">
                  <span>Engine</span>
                  <span>
                    {ENGINE_LABELS[s.engine]}
                    {engineStatus?.version ? ` ${engineStatus.version}` : ''}
                  </span>
                </span>
                <span class="card-row">
                  <span>Provider</span>
                  <span>{providerLabel}</span>
                </span>
                {account && (
                  <span class="card-row">
                    <span>Signed in with</span>
                    <span>{account}</span>
                  </span>
                )}
                <span class="card-row">
                  <span>Model</span>
                  <span>
                    {modelName}
                    {effortId ? ` · ${effortLabel(effortId)}` : ''}
                  </span>
                </span>
                {engineStatus?.detail && <span class="card-note">{engineStatus.detail}</span>}
                <span class="card-hint">Click to change the model or provider</span>
              </span>
            )}
          </button>
          {s.compare.next && (
            <span class="pill compare-tag" title={`The next message also goes to ${s.compare.next.name} (${ENGINE_LABELS[s.compare.next.engine]}), then Compare turns itself off. ${compareKind({ engine: s.engine, agent: s.agent, worktrees: s.worktrees.available }) === 'agents' ? 'In this mode both work as agents, each in a worktree of its own: your folder stays as it is until you keep one.' : 'It answers read-only.'}`}>
              <IconCompare size={12} />
              <span class="pill-text">Compare once</span>
              <button type="button" class="icon-btn" aria-label="Do not compare" title="Do not compare" onClick={() => send({ type: 'compareClear' })}>
                <IconClose size={10} />
              </button>
            </span>
          )}
          {s.agents.length > 0 && (
            <span class="menu-anchor agent-anchor">
              <button type="button" class={`pill agent-btn ${menu === 'agent' ? 'on' : ''}`} aria-haspopup="menu" aria-expanded={menu === 'agent'} title={`Agent: ${s.agent ?? 'none chosen'}`} aria-label={`Agent: ${s.agent ?? 'none chosen'}`} onClick={() => toggleMenu('agent')}>
                <IconAgent size={13} />
                <span class="pill-text">{s.agent ?? 'agent'}</span>
              </button>
              {menu === 'agent' && (
                <div class="menu agent-menu" role="menu" aria-label="Agent" onKeyDown={menuKeys}>
                  <AgentRows s={s} onDone={() => closeMenu(true)} />
                </div>
              )}
            </span>
          )}

          <span class="spacer" />

          <AgentsPill turn={agents} onOpen={() => onOpenPanel('agents')} />
          <ContextMeter s={s} limit={modelInfo?.contextWindow} onOpen={() => send({ type: 'send', text: '/usage' })} />
          <span class="menu-anchor approvals-anchor">
            <button
              type="button"
              class={`pill approvals ${s.approvals}`}
              aria-haspopup="menu"
              aria-expanded={menu === 'approvals'}
              title={s.approvals === 'auto' ? 'Auto mode: the agent proceeds without asking' : 'Ask mode: the agent asks before it acts'}
              aria-label={s.approvals === 'auto' ? 'Approvals: Auto' : 'Approvals: Ask'}
              onClick={() => toggleMenu('approvals')}
            >
              {s.approvals === 'auto' ? <IconZap size={13} /> : <IconShield size={13} />}
              <span class="pill-text">{s.approvals === 'auto' ? 'Auto' : 'Ask'}</span>
            </button>
            {menu === 'approvals' && (
              <div class="menu approvals-menu" role="menu" onKeyDown={menuKeys}>
                <button type="button" role="menuitemradio" data-nav aria-checked={s.approvals === 'ask'} class={`menu-item two-line ${s.approvals === 'ask' ? 'active' : ''}`} onClick={() => (closeMenu(true), send({ type: 'setApprovals', mode: 'ask' }))}>
                  <IconShield size={13} />
                  <span class="menu-text">
                    <span class="menu-label">Ask before acting</span>
                    <span class="menu-desc">You approve commands, file edits and tool calls</span>
                  </span>
                </button>
                <button type="button" role="menuitemradio" data-nav aria-checked={s.approvals === 'auto'} class={`menu-item two-line ${s.approvals === 'auto' ? 'active' : ''}`} onClick={() => (closeMenu(true), send({ type: 'setApprovals', mode: 'auto' }))}>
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
          <span class="menu-anchor later-anchor">
            <button
              type="button"
              class={`icon-btn later-btn ${menu === 'later' ? 'on' : ''}`}
              title={nothingToSend ? 'Send later: type a message first' : busy ? 'Send later, or when this reply is done' : 'Send later'}
              aria-label="Send later"
              aria-haspopup="menu"
              aria-expanded={menu === 'later'}
              disabled={nothingToSend || !s.trusted}
              onClick={() => toggleMenu('later')}
            >
              <IconClock />
            </button>
            {menu === 'later' && <WhenMenu busy={busy} onPick={later} />}
          </span>
          {dict.recording ? <DictationPill d={s.dictation} /> : s.dictation.settings.showButton && s.trusted && !(narrow && busy && !nothingToSend) && <MicButton d={s.dictation} />}
          {busy && (
            <button type="button" class={`send stop ${nothingToSend ? '' : 'beside'}`} title={waiting ? `Stop (Esc): ends the turn and its ${waiting === 'agents' ? 'agents' : 'background task'}` : 'Stop (Esc)'} aria-label="Stop" aria-describedby={waiting ? 'stop-hint' : undefined} onClick={() => send({ type: 'abort' })}>
              <IconStop />
            </button>
          )}
          {(!busy || !nothingToSend) && (
            <button
              type="button"
              class="send"
              title={busy ? `Queue: send when this reply is done (Enter). ${s.capabilities.steer ? 'Steer now: the agent reads it after its current step' : 'Stop and send'} (Ctrl+Enter)` : 'Send (Enter)'}
              aria-label={busy ? 'Queue, send when this reply is done' : 'Send'}
              disabled={nothingToSend}
              onClick={(e) => submit(input.current?.value ?? text, e.ctrlKey || e.metaKey)}
            >
              <IconSend />
            </button>
          )}
        </div>
      </div>
    </div>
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

/** The icon of an attachment chip: where its content came from. */
function ChipIcon({ a }: { a: Attachment }) {
  if (a.context === 'terminal') return <IconTerminal size={13} />;
  if (a.context === 'github') return <IconGithub size={13} />;
  if (a.context === 'pdf') return <IconDocument size={13} />;
  if (a.context === 'debug') return <IconBug size={13} />;
  if (a.context === 'tests') return <IconBeaker size={13} />;
  return <IconFile size={13} />;
}
