import { Component, Fragment, createContext, h } from 'preact';
import type { ComponentChildren, FunctionComponent } from 'preact';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ChatMessage, ModelRef, Part, SteerMessage } from '../../../src/shared/types';
import { steeredLabel, steeredSteps } from '../../../src/shared/steer';
import { compact, costSource, costText, tokensCached, tokensIn, tokensOut, usageDetail } from '../format';
import { ShellCard } from './Shell';
import { SelectionBar } from './Aside';
import { IconAgent, IconAside, IconQuote, IconBookmark, IconBrain, IconCheck, IconChevron, IconClock, IconClose, IconCopy, IconFile, IconFork, IconGlobe, IconImage, IconInfo, IconList, IconPencil, IconPlug, IconRefresh, IconRewind, IconSearch, IconSteer, IconTerminal, IconTool, IconWarn } from '../icons';
import { splitPreviewPrompt } from '../../../src/shared/htmlPreview';
import { foldsTogether, formatStepMs, groupPhrase, previewLines, stepCommand, stepDuration, stepKind, stepLabel, stepPhrase, stepTarget } from '../../../src/shared/steps';
import { agentTurn } from '../../../src/shared/subagents';
import { dayBreaks, lastModel, modelSwitches } from '../../../src/shared/days';
import { TurnChangesCard } from './Changes';
import { GitTurnNotes } from './GitAttribution';
import { SuggestedNextCard } from './FollowUp';
import { WorkflowCards } from './Workflow';
import { BlockedStep, EnvHintCard, EnvNoticeCard, GuardStopCards, blockedOf } from './Guard';
import { CompareCards, OpenWorktreeCard } from './Compare';
import { isStepPart, messageRows, splitTurn, turnDuration, turnReply, workFailed, workSummary } from '../../../src/shared/turns';
import type { StepKind, StepState } from '../../../src/shared/steps';
import { renderBlocks, streamRenderer } from '../markdown';
import { mountPreviews, showPreview, standaloneHtml } from '../preview';
import { mountMath } from '../math';
import '../styles/math.css';
import { still, useReveal } from '../reveal';
import { messageActions } from '../../../src/shared/rewind';
import { send, store } from '../store';
import { FindBar } from './FindBar';
import { openAgentTranscript } from '../agentOpen';
import { AskedPill, ResumeCard, openStopped } from './Resume';

/** Skip re-rendering a component whose props are shallowly equal (a tiny `memo`, without preact/compat). */
function memo<P extends object>(render: FunctionComponent<P>, same?: (prev: P, next: P) => boolean): FunctionComponent<P> {
  class Memo extends Component<P> {
    override shouldComponentUpdate(next: P): boolean {
      if (same) return !same(this.props as P, next);
      const prev = this.props as Record<string, unknown>;
      for (const k in next) if ((next as Record<string, unknown>)[k] !== prev[k]) return true;
      return false;
    }
    render(): ComponentChildren {
      return h(render as FunctionComponent<object>, this.props);
    }
  }
  return Memo as unknown as FunctionComponent<P>;
}

const MdBlock = memo(function MdBlock({ html }: { html: string }) {
  const el = useRef<HTMLDivElement>(null);
  // A finished `html-preview` block is drawn in place of its source (see preview.ts).
  useLayoutEffect(() => {
    if (el.current && html.includes('data-preview="auto"')) mountPreviews(el.current);
    // LaTeX: drawn once the math bundle is there (see math.ts).
    if (el.current && html.includes('data-tex=')) void mountMath(el.current);
  }, [html]);
  return <div class="mdb" ref={el} dangerouslySetInnerHTML={{ __html: html }} />;
});

/**
 * Markdown rendered block by block, so a streaming reply only touches the DOM of its last block.
 * While it streams, the text is revealed at an even pace (`useReveal`) and only its unsettled
 * tail is parsed each frame (`streamRenderer`).
 */
function Markdown({ text, streaming }: { text: string; streaming: boolean }) {
  const shown = useReveal(text, streaming);
  const renderer = useRef<ReturnType<typeof streamRenderer> | undefined>(undefined);
  const blocks = useMemo(() => {
    if (!shown.partial) {
      renderer.current = undefined;
      return renderBlocks(shown.text);
    }
    return (renderer.current ??= streamRenderer())(shown.text);
  }, [shown.text, shown.partial]);
  return (
    <div class="md">
      {blocks.map((b, i) => (
        <MdBlock key={i} html={b.html} />
      ))}
    </div>
  );
}

const STEP_ICONS: Record<StepKind, FunctionComponent<{ size?: number }>> = {
  think: IconBrain,
  read: IconFile,
  search: IconSearch,
  run: IconTerminal,
  edit: IconPencil,
  web: IconGlobe,
  agent: IconAgent,
  todo: IconList,
  mcp: IconPlug,
  tool: IconTool,
};

const STATE_WORD: Record<StepState, string> = { running: 'Running', done: 'Done', failed: 'Failed' };

/**
 * One quiet line of the timeline: the action's icon, what it did in plain words, what it was
 * about, and how long it took. Clicking the line opens the step's details below it.
 */
function Step({ kind, state, part, parts, extra, label, title, tip, mono, meta, children }: { kind: StepKind; state: StepState; part?: string; parts?: string; extra?: string; label?: ComponentChildren; title?: string; tip?: string; mono?: boolean; meta?: string; children: () => ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const Icon = STEP_ICONS[kind];
  return (
    <div class={`step k-${kind} ${state} ${open ? 'open' : ''} ${extra ?? ''}`} data-part={part} data-parts={parts}>
      <span class="step-icon" role="img" aria-label={STATE_WORD[state]}>
        <Icon size={13} />
      </span>
      <div class="step-main">
        <button type="button" class="step-head" onClick={() => setOpen(!open)} aria-expanded={open}>
          {label && <span class="step-label">{label}</span>}
          {title && (
            <span class={`step-title ${mono ? 'mono' : ''}`} title={tip}>
              {title}
            </span>
          )}
          {meta && <span class="step-meta">{meta}</span>}
          <span class="step-chev" aria-hidden="true" />
        </button>
        {open && <div class="step-body">{children()}</div>}
      </div>
    </div>
  );
}

function Reasoning({ part, live }: { part: Extract<Part, { type: 'reasoning' }>; live: boolean }) {
  if (!part.text.trim()) return null;
  return (
    <Step kind="think" state={live ? 'running' : 'done'} part={part.id} label={live ? 'Thinking' : 'Thought'} extra="reasoning">
      {() => <div class="reasoning-text">{part.text}</div>}
    </Step>
  );
}

function pretty(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/**
 * A step's input or output, complete. A very long text draws its first lines and offers the
 * rest, so opening a step never stalls the chat; nothing is left out for good.
 */
function StepText({ text, error }: { text: string; error?: boolean }) {
  const [all, setAll] = useState(false);
  const [copied, setCopied] = useState(false);
  const preview = useMemo(() => previewLines(text), [text]);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return (
    <div class="step-text">
      <pre class={`tool-io ${error ? 'error' : ''}`}>{all ? text : preview.head}</pre>
      <button
        type="button"
        class="icon-btn step-copy"
        title={copied ? 'Copied' : 'Copy'}
        aria-label={copied ? 'Copied' : 'Copy this text'}
        onClick={() => {
          send({ type: 'copy', text });
          setCopied(true);
        }}
      >
        {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
      </button>
      {preview.hidden > 0 && !all && (
        <div class="step-more-row">
          <button type="button" class="step-more" onClick={() => setAll(true)}>
            {preview.hidden.toLocaleString()} more {preview.hidden === 1 ? 'line' : 'lines'}
          </button>
          <button type="button" class="step-more open-editor" title="Open the complete text in an editor tab" onClick={() => send({ type: 'openText', text })}>
            Open in editor
          </button>
        </div>
      )}
    </div>
  );
}

type ToolPartT = Extract<Part, { type: 'tool' }>;

/** Kinds whose verb already says what the line is about, so a step inside a folded group needs no label. */
const VERB_KINDS = new Set<StepKind>(['read', 'search', 'run', 'edit', 'web']);

function toolState(part: ToolPartT, live: boolean): StepState {
  // A sub-agent can outlive the call that started it; once the reply is over nothing runs any more.
  const running = part.status === 'running' || part.status === 'pending' || (part.sub?.status === 'running' && live);
  const failed = part.status === 'error' || part.sub?.status === 'error';
  return failed ? 'failed' : running ? 'running' : 'done';
}

function ToolCard({ part, live, inGroup }: { part: ToolPartT; live: boolean; inGroup?: boolean }) {
  // A protected file the agent was refused: a calm line and a card instead of a failure.
  const blocked = blockedOf(part);
  if (blocked) return <BlockedStep part={part} short={blocked.short} path={blocked.path} />;
  const kind = stepKind(part.tool, !!part.sub);
  const state = toolState(part, live);
  const target = stepTarget(part, kind, store.state.folder);
  const phrase = stepPhrase(kind, part.tool, state);
  // A verb ("Reading", "Command failed") says how the step stands; a bare tool name needs the word.
  const named = phrase === stepLabel(part.tool);
  const meta = state === 'done' ? stepDuration(part) : named ? state : undefined;
  if (part.sub) {
    // An agent is known by what it was sent to do, not by the name of the tool that started it.
    const task = agentTask(part);
    return (
      <Step kind="agent" state={state} part={part.id} extra={`tool agent-step ${part.parentCallId ? 'by-agent' : ''}`} label={state === 'failed' ? 'Agent failed' : 'Agent'} title={task} tip={part.sub.type ? `${part.sub.type} agent` : undefined} meta={meta ?? (state === 'done' ? undefined : state)}>
        {() => <AgentStepDetails part={part} running={state === 'running'} />}
      </Step>
    );
  }
  return (
    <Step kind={kind} state={state} part={part.id} extra={`tool ${part.parentCallId ? 'by-agent' : ''}`} label={inGroup && VERB_KINDS.has(kind) && target.text ? undefined : phrase} title={target.text} tip={target.full !== target.text ? target.full : undefined} mono={target.mono} meta={meta}>
      {() => <ToolDetails part={part} kind={kind} running={state === 'running'} />}
    </Step>
  );
}

/** What an agent was sent to do, in a few words: the label its caller gave it, else the start of its prompt. */
function agentTask(part: ToolPartT): string {
  const sub = part.sub!;
  const text = (sub.description || part.title || sub.prompt || sub.type || '').trim().split('\n')[0];
  return text.length > 80 ? `${text.slice(0, 79).trimEnd()}…` : text;
}

/** Lines of an agent's report shown before "more lines". */
const AGENT_RESULT_LINES = 8;

/**
 * An opened agent: what it reported, as readable text. Its prompt and its whole transcript are
 * one click further, so the line stays short to read.
 */
function AgentStepDetails({ part, running }: { part: ToolPartT; running: boolean }) {
  const sub = part.sub!;
  const [all, setAll] = useState(false);
  const [prompt, setPrompt] = useState(false);
  const result = (sub.result ?? part.output ?? '').trim();
  const preview = useMemo(() => previewLines(result, AGENT_RESULT_LINES), [result]);
  // The agent map holds the agents of the latest turn; only those have a transcript to open.
  const s = store.state;
  const onMap = agentTurn(s.messages, s.activity !== 'idle').agents.some((a) => a.id === part.id);
  return (
    <div class="agent-report">
      {result ? (
        <div class="agent-result">
          <Markdown text={all ? result : preview.head} streaming={false} />
        </div>
      ) : running ? (
        <div class="step-note">{sub.activity ? sub.activity : 'Still working…'}</div>
      ) : (
        !part.error && <div class="step-note">This agent reported nothing back.</div>
      )}
      {part.error && <StepText text={part.error} error />}
      {prompt && sub.prompt && (
        <>
          <div class="fold-label">Prompt</div>
          <StepText text={sub.prompt} />
        </>
      )}
      <div class="agent-step-links">
        {sub.prompt && (
          <button type="button" class="link-btn" aria-expanded={prompt} onClick={() => setPrompt(!prompt)}>
            {prompt ? 'Hide prompt' : 'Show prompt'}
          </button>
        )}
        {onMap && (
          <button type="button" class="link-btn" onClick={() => openAgentTranscript(part.id)}>
            Open transcript
          </button>
        )}
        {preview.hidden > 0 && !all && (
          <button type="button" class="link-btn more" onClick={() => setAll(true)}>
            {preview.hidden.toLocaleString()} more {preview.hidden === 1 ? 'line' : 'lines'}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Several finished steps of one kind, as one line: "Wrote 3 files  a.py, b.py, c.py".
 * Opening it shows the single steps on a rail; each still opens its complete output.
 */
const StepGroup = memo(
  function StepGroup({ parts, live }: { parts: ToolPartT[]; live: boolean }) {
    const kind = stepKind(parts[0].tool);
    const folder = store.state.folder;
    const targets = parts.map((p) => stepTarget(p, kind, folder));
    const named = kind === 'mcp' || kind === 'tool' || kind === 'todo';
    const names = [...new Set(parts.map((p, i) => (named ? [stepLabel(p.tool), targets[i].name].filter(Boolean).join(' ') : targets[i].name)).filter(Boolean))];
    let ms = 0;
    for (const p of parts) if (p.startedAt && p.endedAt && p.endedAt > p.startedAt) ms += p.endedAt - p.startedAt;
    return (
      <Step kind={kind} state="done" parts={parts.map((p) => p.id).join(' ')} extra="step-group" label={groupPhrase(kind, parts.map((p) => p.tool), targets.map((t) => t.full))} title={names.join(', ')} tip={targets.map((t) => t.full).join('\n')} mono={targets[0].mono} meta={formatStepMs(ms)}>
        {() => (
          <div class="group-steps">
            {parts.map((p) => (
              <ToolCard key={p.id} part={p} live={live} inGroup />
            ))}
          </div>
        )}
      </Step>
    );
  },
  (a, b) => a.live === b.live && a.parts.length === b.parts.length && a.parts.every((p, i) => p === b.parts[i]),
);

function ToolDetails({ part, kind, running }: { part: Extract<Part, { type: 'tool' }>; kind: StepKind; running: boolean }) {
  const input = pretty(part.input);
  const hasInput = input !== '' && input !== '{}';
  const hasOutput = part.output !== undefined && part.output !== '';
  // A command keeps the look of a terminal: what went in, what came out.
  if (kind === 'run') {
    const command = stepCommand(part.input) ?? (hasInput ? input : part.title);
    return (
      <div class="io-box">
        {command && (
          <div class="io-row">
            <span class="io-label">IN</span>
            <StepText text={command} />
          </div>
        )}
        {(hasOutput || part.error || running) && (
          <div class="io-row">
            <span class="io-label">OUT</span>
            <div class="io-out">
              {hasOutput && <StepText text={part.output!} />}
              {part.error && <StepText text={part.error} error />}
              {running && !hasOutput && <div class="step-note">Still running…</div>}
            </div>
          </div>
        )}
      </div>
    );
  }
  return (
    <>
      {hasInput && (
        <>
          <div class="fold-label">Input</div>
          <StepText text={input} />
        </>
      )}
      {hasOutput && (
        <>
          <div class="fold-label">Output</div>
          <StepText text={part.output!} />
        </>
      )}
      {part.error && (
        <>
          <div class="fold-label">Error</div>
          <StepText text={part.error} error />
        </>
      )}
      {running && !hasOutput && <div class="step-note">Still running…</div>}
      {!hasInput && !hasOutput && !part.error && !running && <div class="step-note">This step had no input or output to show.</div>}
    </>
  );
}

function FileChip({ part }: { part: Extract<Part, { type: 'file' }> }) {
  const isImage = part.mime.startsWith('image/');
  const path = part.url?.startsWith('file://') ? decodeURIComponent(new URL(part.url).pathname) : part.url && !part.url.includes('://') ? part.url : undefined;
  return (
    <button type="button" class="chip file" disabled={!path} title={path ?? part.filename} onClick={() => path && send({ type: 'openFile', path })}>
      {isImage ? <IconImage size={13} /> : <IconFile size={13} />}
      <span>{part.filename}</span>
    </button>
  );
}

/**
 * Memoized: an update to one part of a reply (a tool finishing, a sub-agent reporting
 * progress) leaves the other parts' objects as they were, so only that one is drawn again.
 */
const PartView = memo(function PartView({ part, live, last }: { part: Part; live: boolean; last: boolean }) {
  switch (part.type) {
    case 'text':
      // Only the text a reply is writing right now is paced; everything else is shown as it is.
      return part.text ? <Markdown text={part.text} streaming={live && last} /> : null;
    case 'reasoning':
      // Thinking is under way only while it is the latest thing in a reply that is still being written.
      return <Reasoning part={part} live={live && last} />;
    case 'tool':
      return <ToolCard part={part} live={live} />;
    case 'file':
      return <FileChip part={part} />;
    case 'notice':
      return (
        <div class={`notice ${part.level}`}>
          {part.level !== 'info' && <IconWarn size={13} />}
          <span>{part.text}</span>
        </div>
      );
    default:
      return null;
  }
});

const isStep = isStepPart;

/**
 * Steps that follow one another (thinking, tool calls) are drawn as one timeline; text, files
 * and notices stand between timelines as they are.
 */
function groupSteps(parts: Part[]): (Part | Part[])[] {
  const out: (Part | Part[])[] = [];
  let run: Part[] | undefined;
  for (const p of parts) {
    if (isStep(p)) {
      if (!run) out.push((run = []));
      run.push(p);
    } else {
      run = undefined;
      out.push(p);
    }
  }
  return out;
}

/** What folds with what: finished tool calls of one kind, made by the same caller. Everything else stands alone. */
function foldKey(p: Part): string | undefined {
  if (p.type !== 'tool' || p.sub || p.status === 'error' || p.status === 'running' || p.status === 'pending') return undefined;
  const kind = stepKind(p.tool);
  return foldsTogether(kind) ? `${kind}|${p.parentCallId ?? ''}` : undefined;
}

/**
 * Within one timeline, two or more finished steps of the same kind in a row become one
 * line. A failed step and a running one always keep a line of their own.
 */
function foldSteps(run: Part[]): (Part | ToolPartT[])[] {
  const out: (Part | ToolPartT[])[] = [];
  for (let i = 0; i < run.length; ) {
    const key = foldKey(run[i]);
    let j = i + 1;
    while (key !== undefined && j < run.length && foldKey(run[j]) === key) j++;
    if (j - i >= 2) out.push(run.slice(i, j) as ToolPartT[]);
    else out.push(run[i]);
    i = j > i + 1 ? j : i + 1;
  }
  return out;
}

/** The parts of a reply in order: prose, and between it the timelines of steps. `lastId`: the part being written. */
function Parts({ parts, live, lastId }: { parts: Part[]; live: boolean; lastId?: string }) {
  return (
    <>
      {groupSteps(parts).map((g) =>
        Array.isArray(g) ? (
          <div class="steps" key={g[0].id}>
            {foldSteps(g).map((p) => (Array.isArray(p) ? <StepGroup key={p[0].id} parts={p} live={live} /> : <PartView key={p.id} part={p} live={live} last={p.id === lastId} />))}
          </div>
        ) : (
          <PartView key={g.id} part={g} live={live} last={g.id === lastId} />
        ),
      )}
    </>
  );
}

/**
 * Parts drawn as they are in a reply, outside the conversation: a sub-agent's transcript.
 * Nothing here is paced: the text is already written.
 */
export function PartList({ parts, live }: { parts: Part[]; live: boolean }) {
  return <Parts parts={parts} live={live} />;
}

/** The reply as Markdown: its text parts, without thinking or tool calls. */
export function replyText(message: ChatMessage): string {
  return message.parts
    .filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

function CopyReply({ message }: { message: ChatMessage }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return (
    <button
      type="button"
      class={`msg-action copy-reply ${copied ? 'done' : ''}`}
      data-tip={copied ? 'Copied' : 'Copy'}
      aria-label={copied ? 'Copied' : 'Copy response'}
      onClick={(e) => {
        e.stopPropagation();
        send({ type: 'copy', text: replyText(message) });
        setCopied(true);
      }}
    >
      {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
    </button>
  );
}

/** Re-render when the open session's bookmarks change, and only then. */
function useBookmarked(id: string): boolean {
  const [on, setOn] = useState(() => store.state.bookmarks.includes(id));
  useEffect(() => {
    let seen = store.state.bookmarks;
    setOn(seen.includes(id));
    return store.subscribe(() => {
      if (store.state.bookmarks === seen) return;
      seen = store.state.bookmarks;
      setOn(seen.includes(id));
    });
  }, [id]);
  return on;
}

function BookmarkReply({ message }: { message: ChatMessage }) {
  const on = useBookmarked(message.id);
  return (
    <button
      type="button"
      class={`msg-action bookmark ${on ? 'on' : ''}`}
      data-tip={on ? 'Remove the bookmark' : 'Bookmark'}
      aria-label={on ? 'Remove the bookmark' : 'Bookmark response'}
      aria-pressed={on}
      onClick={() => send({ type: 'bookmark', messageId: message.id, on: !on })}
    >
      <IconBookmark size={14} />
    </button>
  );
}

/**
 * The "i" under a reply: which model answered, the tokens and the cost, shown while the button
 * is hovered or focused. The footer itself stays three icons wide.
 */
function ReplyInfo({ message }: { message: ChatMessage }) {
  const u = message.usage!;
  const [below, setBelow] = useState(false);
  // The card opens over the reply; under a reply at the very top of the list there is no room, so it opens downwards.
  const place = (e: { currentTarget: EventTarget | null }) => {
    const el = e.currentTarget as HTMLElement;
    const top = el.closest('.messages')?.getBoundingClientRect().top ?? 0;
    setBelow(el.getBoundingClientRect().top - top < 150);
  };
  const calls = message.calls ?? 1;
  const notes = [
    calls > 1 ? `This reply took ${calls} model calls, and each one reads the conversation again.` : '',
    message.contextTokens ? `Context after this reply: ${message.contextTokens.toLocaleString()} tokens.` : '',
    u.estimated ? 'Token counts are estimates.' : '',
    u.cost > 0 ? costSource(u, message.model) : '',
  ].filter(Boolean);
  return (
    <span class={`reply-info ${below ? 'below' : ''}`} onMouseEnter={place} onFocusIn={place}>
      <button type="button" class="msg-action" aria-label="Reply details: model, tokens and cost" aria-describedby={`info-${message.id}`}>
        <IconInfo size={14} />
      </button>
      <div class="reply-info-card" role="tooltip" id={`info-${message.id}`}>
        {/* The model that answered, as the provider names it: a model's own idea of its name can be out of date. */}
        {message.model && <div class="meta-model">{message.model.modelId}</div>}
        <div class="meta" title={usageDetail(u)}>
          <span>{compact(tokensIn(u))} in</span>
          {tokensCached(u) > 0 && <span class="meta-cached">{compact(tokensCached(u))} cached</span>}
          <span>{compact(tokensOut(u))} out</span>
          {calls > 1 && <span>{calls} calls</span>}
          {u.cost > 0 && <span>{costText(u, message.model)}</span>}
        </div>
        {notes.length > 0 && <div class="meta-note">{notes.join(' ')}</div>}
      </div>
    </span>
  );
}

/**
 * The curved arrow on one of the user's messages: fork the session from there, put the files
 * back to that point, both, or take this session back to that point. What is possible is read when the menu opens, so the button
 * itself costs nothing while a reply streams.
 */
function RewindMenu({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (!anchor.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', away);
    // Captured: the chat has its own Escape handling further down.
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  const s = store.state;
  const can = open ? messageActions(s.capabilities, message, s.activity !== 'idle') : undefined;
  const pick = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  return (
    <span
      class={`menu-anchor rewind-anchor ${open ? 'open' : ''}`}
      ref={anchor}
      // Escape closes the menu from the first moment it is open (the document listener is added a frame later).
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        class="icon-btn rewind-btn"
        // Its own label instead of `title`: it shows at once, and not on top of the open menu.
        data-tip="Message actions"
        aria-label="Message actions: fork or rewind from this message"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        onContextMenu={(e) => (e.preventDefault(), setOpen(true))}
      >
        <IconRewind size={14} />
      </button>
      {can && (
        <div class="menu rewind-menu align-right" role="menu" aria-label="Message actions">
          <div class="menu-title">Message actions</div>
          <button type="button" role="menuitem" class="menu-item two-line" disabled={!can.fork} onClick={pick(() => send({ type: 'forkFrom', messageId: message.id, rewind: false }))}>
            <IconFork size={14} />
            <span class="menu-text">
              <span class="menu-label">Fork session from here</span>
              <span class="menu-sub">A new session from before this message. Files stay as they are.</span>
            </span>
          </button>
          <button type="button" role="menuitem" class="menu-item two-line" disabled={!can.rewind} onClick={pick(() => send({ type: 'rewindCode', messageId: message.id }))}>
            <IconRewind size={14} />
            <span class="menu-text">
              <span class="menu-label">Rewind code to here</span>
              <span class="menu-sub">Files go back to before this message. The conversation stays.</span>
            </span>
          </button>
          <button type="button" role="menuitem" class="menu-item two-line" disabled={!can.fork || !can.rewind} onClick={pick(() => send({ type: 'forkFrom', messageId: message.id, rewind: true }))}>
            <IconFork size={14} />
            <span class="menu-text">
              <span class="menu-label">Fork session and rewind code</span>
              <span class="menu-sub">A new session from before this message, with the files put back.</span>
            </span>
          </button>
          <button type="button" role="menuitem" class="menu-item two-line" disabled={!can.fork} onClick={pick(() => send({ type: 'rewindSession', messageId: message.id }))}>
            <IconClock size={14} />
            <span class="menu-text">
              <span class="menu-label">Rewind session to here</span>
              <span class="menu-sub">This session goes back to before this message. Files stay; the full conversation is kept in the history.</span>
            </span>
          </button>
          {can.why && <p class="menu-note">{can.why}</p>}
          {!can.why && !can.rewind && <p class="menu-note">This engine keeps no restore points for files, so only forking is offered.</p>}
        </div>
      )}
    </span>
  );
}

/** The steering messages of the open conversation, with the steps taken before each was read. */
const SteeredContext = createContext<Map<string, number>>(new Map());

/** A message of the user's; a steering message is labelled with when the agent read it. */
function UserMessage({ message }: { message: ChatMessage }) {
  const steered = useContext(SteeredContext);
  const isSteer = steered.has(message.id) || !!message.steered;
  const files = message.parts.filter((p) => p.type === 'file');
  // `/preview` adds instructions for the model after a marker; the bubble shows what the user typed.
  const { text, preview } = splitPreviewPrompt(
    message.parts
      .filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text')
      .map((p) => p.text)
      .join('\n\n'),
  );
  return (
    <div class={`msg user ${isSteer ? 'steered' : ''}`} data-message-id={message.id}>
      {isSteer && (
        <div class="steer-label">
          <IconSteer size={11} /> {steeredLabel(steered.get(message.id))}
        </div>
      )}
      {text && (
        <div class="bubble-row">
          <div class="bubble">
            {text}
            {preview && (
              <span class="bubble-tag" title="Sent with /preview: the model is asked to answer with a visual that is drawn in the chat">
                HTML preview
              </span>
            )}
          </div>
          {/* After the bubble: the button sits on the message's top right corner. */}
          {!message.id.startsWith('local_') && <RewindMenu message={message} />}
        </div>
      )}
      {files.length > 0 && <div class="chips">{files.map((p) => <FileChip key={p.id} part={p as Extract<Part, { type: 'file' }>} />)}</div>}
    </div>
  );
}

/** Messages handed to the agent that it has not read yet: they wait at the end of the reply. */
function SteeringPending({ steering }: { steering: SteerMessage[] }) {
  return (
    <>
      {steering.map((m) => (
        <div key={m.id} class="msg user steered pending" aria-live="polite">
          <div class="steer-label">
            <span class="spinner small" /> Reaches the agent after its current step
          </div>
          <div class="bubble-row">
            <div class="bubble">{m.text}</div>
          </div>
        </div>
      ))}
    </>
  );
}

/**
 * One message. A reply is drawn by its turn (see `Turn`), which says which parts to show here
 * (`parts`) and whether the turn's footer goes under it (`foot`: the turn's replies as one).
 */
const Message = memo(function Message({ message, live, parts, foot }: { message: ChatMessage; live: boolean; parts?: Part[]; foot?: ChatMessage }) {
  if (message.shell) {
    return (
      <div class="msg assistant local shell-msg" data-message-id={message.id}>
        {message.shell.status !== 'running' && (
          <button type="button" class="icon-btn msg-close" title="Close" aria-label="Close this command" onClick={() => send({ type: 'dismissMessage', id: message.id })}>
            <IconClose size={12} />
          </button>
        )}
        <ShellCard run={message.shell} />
      </div>
    );
  }
  if (message.role === 'user') return <UserMessage message={message} />;
  const shown = parts ?? message.parts;
  const u = foot?.usage;
  const empty = message.parts.length === 0 && !message.error;
  // Offered once the turn is over, so the copy is the whole answer.
  const canCopy = !!foot && foot.parts.some((p) => p.type === 'text' && p.text.trim() !== '');
  // Written by the extension itself (/help, /doctor, a share link), not by a model: it can be closed.
  const local = message.id.startsWith('local_');
  const lastId = shown[shown.length - 1]?.id;
  return (
    <div class={`msg assistant ${local ? 'local' : ''}`} data-message-id={message.id}>
      {local && (
        <button type="button" class="icon-btn msg-close" title="Close" aria-label="Close this message" onClick={() => send({ type: 'dismissMessage', id: message.id })}>
          <IconClose size={12} />
        </button>
      )}
      <Parts parts={shown} live={live} lastId={lastId} />
      {empty && live && (
        <div class="typing" aria-label="Working">
          <span />
          <span />
          <span />
        </div>
      )}
      {message.error && (
        <div class="notice error">
          <IconWarn size={13} />
          <span>{message.error}</span>
        </div>
      )}
      {foot && (canCopy || (u && foot.completedAt)) && (
        <div class="msg-foot">
          {canCopy && <CopyReply message={foot} />}
          {canCopy && !local && <BookmarkReply message={foot} />}
          {canCopy && !local && (
            <button type="button" class="msg-action quote-reply" data-tip="Quote" aria-label="Quote this response in your next message" onClick={() => store.setQuote(replyText(foot))}>
              <IconQuote size={14} />
            </button>
          )}
          {canCopy && !local && (
            <button type="button" class="msg-action aside-reply" data-tip="Side question" aria-label="Ask a side question about this response" onClick={() => store.openAside(replyText(foot))}>
              <IconAside size={14} />
            </button>
          )}
          {u && foot.completedAt && <ReplyInfo message={foot} />}
          {!local && <AskedPill replyId={foot.id} />}
        </div>
      )}
    </div>
  );
});

/** Messages per group in the list. */
const CHUNK = 40;

/**
 * The messages in groups of `CHUNK`, each group the same array as last time unless one of its
 * messages changed.
 *
 * A reply that is being written changes size many times a second. In one flat list every
 * such change makes the browser walk all the messages before it; in groups it walks the
 * reply's own group and the handful of groups. The groups are also memoized, so a streamed
 * chunk does not visit the messages of a long conversation at all.
 */
/**
 * The conversation in rows (see `messageRows`), each row the same array as last time unless
 * one of its messages changed, so the memoized rows of a long conversation are left alone.
 */
function useRows(messages: ChatMessage[]): ChatMessage[][] {
  const previous = useRef(new Map<string, ChatMessage[]>());
  const next = new Map<string, ChatMessage[]>();
  const rows = messageRows(messages).map((row) => {
    const old = previous.current.get(row[0].id);
    const kept = old && old.length === row.length && old.every((m, i) => m === row[i]) ? old : row;
    next.set(row[0].id, kept);
    return kept;
  });
  previous.current = next;
  return rows;
}

function useChunks<T>(messages: T[]): T[][] {
  const previous = useRef<T[][]>([]);
  const chunks: T[][] = [];
  for (let start = 0; start < messages.length; start += CHUNK) {
    const end = Math.min(messages.length, start + CHUNK);
    const old = previous.current[chunks.length];
    let same = !!old && old.length === end - start;
    for (let i = start; same && i < end; i++) same = old[i - start] === messages[i];
    chunks.push(same ? old : messages.slice(start, end));
  }
  previous.current = chunks;
  return chunks;
}

/**
 * The line a finished turn's work folds into: "Worked for 3m 42s · 4 agents, 3 commands".
 * Opening it shows every step and what the model wrote on the way, as they were while it ran.
 */
function WorkLine({ replies, work, startOpen }: { replies: ChatMessage[]; work: Part[]; startOpen?: boolean }) {
  const [open, setOpen] = useState(!!startOpen);
  const failed = workFailed(work);
  const time = turnDuration(replies);
  const summary = workSummary(work);
  // Find-in-chat reads these to know what a closed line holds, and opens the line to go on into it.
  const ids = work.map((p) => p.id).join(' ');
  return (
    <div class={`step work-line step-group ${failed ? 'failed' : 'done'} ${open ? 'open' : ''}`} data-parts={ids}>
      <span class="step-icon" role="img" aria-label={failed ? 'A step failed' : 'Done'}>
        {failed ? <IconWarn size={13} /> : <IconCheck size={13} />}
      </span>
      <div class="step-main">
        <button type="button" class="step-head" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span class="step-label">{time ? `Worked for ${time}` : 'Worked'}</span>
          {summary && <span class="step-title">· {summary}</span>}
          <span class="step-chev" aria-hidden="true" />
        </button>
        {open && (
          <div class="step-body work-body">
            <Parts parts={work} live={false} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The replies of one turn. While the turn runs every step shows as it happens. Once it is
 * over, a turn with enough work folds it into one line above the answer, and the footer
 * (copy, bookmark, details) stands once, under the last reply, for the whole turn.
 */
const Turn = memo(function Turn({ replies, liveId }: { replies: ChatMessage[]; liveId: string | undefined }) {
  const live = liveId !== undefined && replies.some((m) => m.id === liveId);
  const split = useMemo(() => (live ? undefined : splitTurn(replies)), [replies, live]);
  const foot = useMemo(() => (live ? undefined : turnReply(replies, split?.fold ? split.answer : undefined)), [replies, live, split]);
  const last = replies[replies.length - 1];
  const ids = replies.length > 1 ? replies.map((m) => m.id).join(' ') : undefined;
  // One shape in every state, keyed by reply: when the turn ends and its work folds, the answer
  // keeps its elements, so the text being read does not blink.
  return (
    <div class={`turn ${live ? 'live' : ''} ${split?.fold ? 'folded' : ''}`} data-turn={ids}>
      {split?.fold ? (
        <div class="steps" key="work">
          <WorkLine replies={replies} work={split.work} />
        </div>
      ) : (
        replies.slice(0, -1).map((m) => <Message key={m.id} message={m} live={m.id === liveId} />)
      )}
      <Message key={last.id} message={last} live={last.id === liveId} parts={split?.fold ? split.answer : undefined} foot={foot} />
    </div>
  );
});

/** The wavy line with a note: the date over the first message of a session and of each new day, or a model switch. */
function DayLine({ label }: { label: string }) {
  return (
    <div class="day-line" role="separator" aria-label={label}>
      <span class="day-wave" aria-hidden="true" />
      <span class="day-text">{label}</span>
      <span class="day-wave" aria-hidden="true" />
    </div>
  );
}

/** A model as the model list names it ("Opus 5.5"), else its id. */
function modelLabel(ref: ModelRef): { name: string; provider: string } {
  const provider = store.state.providers.find((p) => p.id === ref.providerId);
  return { name: provider?.models.find((m) => m.modelId === ref.modelId)?.name ?? ref.modelId, provider: provider?.name ?? ref.providerId };
}

/** "Switched to Opus 5.5" where the session's model changed; with the provider when only the provider did. */
function switchLabel(to: ModelRef, from: ModelRef): string {
  const next = modelLabel(to);
  return to.modelId === from.modelId || next.name === modelLabel(from).name ? `Switched to ${next.name} · ${next.provider}` : `Switched to ${next.name}`;
}

/**
 * `before`: when the message ahead of this group was written, so its first row knows its day;
 * `beforeModel`: the model of the last reply ahead of it, so a switch at its first row shows.
 */
const MessageChunk = memo(function MessageChunk({ rows, liveId, before, beforeModel }: { rows: ChatMessage[][]; liveId: string | undefined; before: number | undefined; beforeModel: ModelRef | undefined }) {
  const days = dayBreaks(rows, before);
  const switches = modelSwitches(rows, beforeModel);
  const steered = useContext(SteeredContext);
  const isSteer = (m: ChatMessage | undefined) => !!m && m.role === 'user' && (steered.has(m.id) || !!m.steered);
  return (
    <div class="messages-chunk">
      {rows.map((row, i) => {
        const day = days.get(row[0].id);
        const sw = switches.get(row[0].id);
        const turn = !(row[0].role === 'user' || row[0].id.startsWith('local_'));
        // The files the turn changed, under its answer (see `Changes.tsx`): under its last group of
        // replies when steering messages split it, keyed by the user's message that started it.
        let start: ChatMessage | undefined;
        for (let j = i - 1; j >= 0 && !start; j--) if (rows[j][0].role === 'user' && !rows[j][0].shell && !isSteer(rows[j][0])) start = rows[j][0];
        const endOfTurn = !isSteer(rows[i + 1]?.[0]);
        const item = !turn ? (
          <Message key={row[0].id} message={row[0]} live={false} foot={row[0].role === 'user' ? undefined : row[0]} />
        ) : (
          <Fragment key={row[0].id}>
            <Turn replies={row} liveId={liveId} />
            {endOfTurn && !row.some((m) => m.id === liveId) && <TurnChangesCard replyId={row[0].id} userId={start?.id} />}
            {endOfTurn && !row.some((m) => m.id === liveId) && <GitTurnNotes replyIds={row.map((m) => m.id)} />}
            {endOfTurn && !row.some((m) => m.id === liveId) && <SuggestedNextCard replyIds={row.map((m) => m.id)} />}
            {endOfTurn && start && <CompareCards userId={start.id} />}
          </Fragment>
        );
        return day || sw ? (
          <Fragment key={row[0].id}>
            {day && <DayLine label={day} />}
            {sw && <DayLine label={switchLabel(sw.to, sw.from)} />}
            {item}
          </Fragment>
        ) : (
          item
        );
      })}
    </div>
  );
});

/** How far from the end the reader has to be before the "Latest" button is offered. */
const JUMP_AFTER_PX = 160;
/** Growth up to this much is followed with a short glide; anything larger (another conversation, a long block at once) goes straight to the end. */
const GLIDE_MAX_PX = 140;
/** Each frame of the glide leaves this share of the way: e^(-16.7 / 20), a little under half. */
const GLIDE_MS = 20;
/** The glide ends when less than this is left: a line of text takes three frames. */
const GLIDE_REST_PX = 5;
/** While gliding the view is at most this far from the end, about one line of text. */
const GLIDE_BEHIND_PX = 22;
/** A scroll counts as the reader's own for this long after their last wheel, key or touch. */
const USER_SCROLL_MS = 900;

/**
 * Keeps the newest text in view while a reply streams, without ever fighting the reader.
 *
 * The list follows the end until the reader scrolls up, and follows again once they are back
 * at the end. Three things make that smooth:
 *
 *  - Whether to follow is decided from what the reader did (wheel, keys, touch, dragging the
 *    scroll bar), not from how close to the end the view happens to be. A distance check
 *    snaps the view back during the first pixels of a scroll up, because a new chunk of the
 *    reply arrives before the scroll has got anywhere.
 *  - The view is moved when the content changes size (a ResizeObserver), not on every render.
 *  - Nothing in the scrolled content appears or disappears with the scroll position: the
 *    "Latest" button floats over the list instead of sitting in it.
 */
function useFollowEnd(sessionId: string | undefined) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastTop = useRef(0);
  const userAt = useRef(0);
  const dragging = useRef(false);
  const [jump, setJump] = useState(false);

  const glide = useRef(0);
  const glideAt = useRef(0);

  /** One frame of the glide: most of what is left, and all of it once that is only a few pixels. */
  const glideStep = (t: number) => {
    glide.current = 0;
    const el = scroller.current;
    if (!el || !follow.current) return;
    const top = el.scrollHeight - el.clientHeight;
    const left = top - el.scrollTop;
    if (left > GLIDE_MAX_PX) return pin();
    if (left > 0.5) {
      const dt = Math.min(50, Math.max(1, t - glideAt.current));
      const rest = left * Math.exp(-dt / GLIDE_MS);
      el.scrollTop = rest < GLIDE_REST_PX ? top : top - rest;
      if (top - el.scrollTop > 0.5) glide.current = requestAnimationFrame(glideStep);
    }
    glideAt.current = t;
    lastTop.current = el.scrollTop;
  };

  /**
   * Go to the end if the reader is following. `smooth`: the content grew by a line or two
   * (a reply being written), so the view eases there over two or three frames instead of
   * stepping a whole line at once, and is never more than about a line behind. Every frame
   * that scrolls redraws the list, so the ease is short; one frame callback runs while the
   * view is on its way and none once it is there.
   */
  const pin = (smooth = false) => {
    const el = scroller.current;
    if (!el || !follow.current) return;
    const top = el.scrollHeight - el.clientHeight;
    const left = top - el.scrollTop;
    if (smooth && left > 0.5 && left <= GLIDE_MAX_PX && !still()) {
      // What is further away than a line is covered at once; the last line is eased in.
      if (left > GLIDE_BEHIND_PX) el.scrollTop = top - GLIDE_BEHIND_PX;
      if (!glide.current) {
        // Start moving in this frame: the new line is on its way in before it is painted.
        glideAt.current = performance.now() - 16;
        glideStep(performance.now());
      } else {
        lastTop.current = el.scrollTop;
      }
      return;
    }
    if (glide.current) cancelAnimationFrame(glide.current);
    glide.current = 0;
    if (Math.abs(left) > 0.5) el.scrollTop = top;
    lastTop.current = el.scrollTop;
  };

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const top = el.scrollTop;
    // The view's own move (to the end, or a step of the glide there): nothing to decide.
    if (top === lastTop.current) return;
    const distance = el.scrollHeight - top - el.clientHeight;
    const byUser = dragging.current || Date.now() - userAt.current < USER_SCROLL_MS;
    if (distance <= 2) follow.current = true;
    else if (byUser && top < lastTop.current - 1) follow.current = false;
    lastTop.current = top;
    setJump(!follow.current && distance > JUMP_AFTER_PX);
  };

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const touched = () => (userAt.current = Date.now());
    const onWheel = (e: WheelEvent) => {
      touched();
      // Let go at once: the scroll this wheel turn causes arrives a frame later, and a chunk
      // of the reply that lands in between must not pull the view back down.
      if (e.deltaY < 0 && el.scrollTop > 0) follow.current = false;
    };
    const onKey = (e: KeyboardEvent) => {
      touched();
      const typing = e.target instanceof Element && !!e.target.closest('textarea, input, select');
      if ((e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') && el.scrollTop > 0 && !typing) follow.current = false;
    };
    // A press on the scroller itself is a press on its scroll bar.
    const onDown = (e: PointerEvent) => {
      touched();
      if (e.target === el) dragging.current = true;
    };
    const onUp = () => {
      if (dragging.current) touched();
      dragging.current = false;
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchmove', touched, { passive: true });
    el.addEventListener('pointerdown', onDown, { passive: true });
    window.addEventListener('keydown', onKey, { passive: true });
    window.addEventListener('pointerup', onUp, { passive: true });
    window.addEventListener('pointercancel', onUp, { passive: true });
    // The content grew (a chunk, an opened tool card) or the view changed height (the message
    // box grew, the panel was resized): stay at the end if that is where the reader is.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => pin(true));
    observer?.observe(el);
    if (content.current) observer?.observe(content.current);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchmove', touched);
      el.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      observer?.disconnect();
      if (glide.current) cancelAnimationFrame(glide.current);
      glide.current = 0;
    };
  }, []);

  // Another conversation starts at its end.
  useLayoutEffect(() => {
    follow.current = true;
    setJump(false);
    pin();
  }, [sessionId]);

  const toEnd = () => {
    const el = scroller.current;
    if (!el) return;
    follow.current = true;
    setJump(false);
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    // A long way: go there. Close by: glide, so the eye can keep its place.
    if (distance > el.clientHeight * 3) pin();
    else el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  return { scroller, content, jump, onScroll, pin, toEnd };
}

export function MessageList({ messages, busy, canRetry, steered = [], steering = [] }: { messages: ChatMessage[]; busy: boolean; canRetry: boolean; steered?: string[]; steering?: SteerMessage[] }) {
  const steeredMap = useMemo(() => steeredSteps(messages, new Set(steered)), [messages, steered]);
  const { scroller, content, jump, onScroll, pin, toEnd } = useFollowEnd(messages[0]?.sessionId);
  const lastId = messages[messages.length - 1]?.id;
  // The reply being written: a command card run in the middle of a reply does not take its place.
  let liveId: string | undefined;
  for (let i = messages.length - 1; i >= 0 && !liveId; i--) if (!messages[i].id.startsWith('local_')) liveId = messages[i].id;
  const chunks = useChunks(useRows(messages));
  // The model each group starts from, filled in while the groups are drawn.
  let model: ModelRef | undefined;
  // Before the first paint of a new message, so a sent message never shows a frame out of place.
  // Text added to the reply being written is followed when its size changes (see `useFollowEnd`).
  useLayoutEffect(() => pin(), [messages.length, lastId]);

  const onClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const action = target.closest<HTMLElement>('[data-action]');
    if (action) {
      if (action.dataset.action === 'copy-tex') {
        const tex = action.closest<HTMLElement>('.math-block')?.dataset.tex ?? '';
        send({ type: 'copy', text: tex });
        const label = action.querySelector('span');
        if (label) {
          label.textContent = 'Copied';
          setTimeout(() => (label.textContent = 'LaTeX'), 1200);
        }
        return;
      }
      const code = action.closest('.code')?.querySelector('code')?.textContent ?? '';
      const block = action.closest<HTMLElement>('.code');
      if (action.dataset.action === 'preview' && block) {
        showPreview(block, !block.classList.contains('previewing'));
      } else if (action.dataset.action === 'expand' && block) {
        action.textContent = block.classList.toggle('expanded') ? 'Fit' : 'Expand';
      } else if (action.dataset.action === 'save-html') {
        send({ type: 'saveHtml', html: standaloneHtml(code) });
      } else if (action.dataset.action === 'copy') {
        send({ type: 'copy', text: code });
        const label = action.textContent;
        action.textContent = 'Copied';
        setTimeout(() => (action.textContent = label), 1200);
      } else if (action.dataset.action === 'insert') {
        send({ type: 'insertCode', text: code });
      }
      return;
    }
    const link = target.closest<HTMLElement>('[data-href]');
    if (link) {
      e.preventDefault();
      const href = link.dataset.href ?? '';
      if (/^https?:\/\//i.test(href)) send({ type: 'openExternal', url: href });
      // A file link keeps its "#L12" (the host opens that line); Ctrl/Cmd-click opens it to the side whatever the setting.
      else if (href && !href.startsWith('#')) send({ type: 'openFile', path: decodeURIComponent(href.replace(/^file:\/\//, '').replace(/#(?!L\d)[\s\S]*$/i, '')), ...(e.ctrlKey || e.metaKey ? { to: 'side' as const } : {}) });
    }
  };

  return (
    <div class="messages-wrap">
      <FindBar />
      <div class="messages" ref={scroller} onScroll={onScroll} onClick={onClick}>
        <SteeredContext.Provider value={steeredMap}>
          <div class="messages-list" ref={content}>
          <EnvNoticeCard />
          {chunks.map((c, i) => {
            const beforeModel = model;
            model = lastModel(c) ?? model;
            return <MessageChunk key={i} rows={c} liveId={busy && chunks.length - i <= 2 ? liveId : undefined} before={i > 0 ? chunks[i - 1].at(-1)?.at(-1)?.createdAt : undefined} beforeModel={beforeModel} />;
          })}
          <ResumeCard busy={busy} />
          {canRetry && !busy && messages.length > 0 && !openStopped() && (
            <div class="retry-row">
              <button type="button" class="btn small retry" title="Send your last message again" onClick={() => send({ type: 'retry' })}>
                <IconRefresh size={12} /> Retry
              </button>
              <button type="button" class="btn small quiet report" title="Tell the maintainers about this (opens a pre-filled GitHub issue)" onClick={() => send({ type: 'openFeedback', kind: 'bug' })}>
                Report a problem
              </button>
            </div>
          )}
          {steering.length > 0 && <SteeringPending steering={steering} />}
          <CompareCards unplaced />
          <OpenWorktreeCard busy={busy} />
          <WorkflowCards />
          <GuardStopCards />
          <EnvHintCard />
          </div>
        </SteeredContext.Provider>
      </div>
      <SelectionBar scroller={scroller} />
      {jump && (
        <button type="button" class="jump" onClick={toEnd}>
          <IconChevron size={12} /> Latest
        </button>
      )}
    </div>
  );
}
