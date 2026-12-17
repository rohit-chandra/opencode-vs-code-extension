import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ViewState } from '../../../src/shared/protocol';
import { asideBranches } from '../../../src/shared/aside';
import { ENGINE_LABELS } from '../../../src/shared/types';
import { compact, money } from '../format';
import { IconAside, IconClose, IconQuote, IconWarn } from '../icons';
import { renderBlocks } from '../markdown';
import { send, store } from '../store';

/** Selected text of the conversation, when the selection lies inside one message of the list. */
function selectedText(scroller: HTMLElement | null): { text: string; rect: DOMRect } | undefined {
  const sel = window.getSelection();
  if (!scroller || !sel || sel.isCollapsed || sel.rangeCount === 0) return undefined;
  const range = sel.getRangeAt(0);
  const within = (n: Node | null) => !!n && scroller.contains(n) && !!(n instanceof Element ? n : n.parentElement)?.closest('.msg');
  if (!within(range.startContainer) || !within(range.endContainer)) return undefined;
  const text = sel.toString().trim();
  if (!text) return undefined;
  return { text, rect: range.getBoundingClientRect() };
}

/**
 * The small bar over text selected in the chat: quote it in the next message, or ask a side
 * question about it.
 */
export function SelectionBar({ scroller }: { scroller: { current: HTMLDivElement | null } }) {
  const [at, setAt] = useState<{ text: string; top: number; left: number } | undefined>();
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const found = selectedText(scroller.current);
        const wrap = scroller.current?.parentElement?.getBoundingClientRect();
        if (!found || !wrap) return setAt(undefined);
        const left = Math.max(8, Math.min(found.rect.left - wrap.left + found.rect.width / 2 - 100, wrap.width - 216));
        const top = found.rect.top - wrap.top - 38;
        setAt({ text: found.text, top: top < 4 ? found.rect.bottom - wrap.top + 6 : top, left });
      }, 120);
    };
    document.addEventListener('selectionchange', check);
    const el = scroller.current;
    el?.addEventListener('scroll', check, { passive: true });
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', check);
      el?.removeEventListener('scroll', check);
    };
  }, []);
  if (!at) return null;
  const done = () => {
    window.getSelection()?.removeAllRanges();
    setAt(undefined);
  };
  return (
    <div class="selection-bar" ref={bar} role="toolbar" aria-label="Selected text" style={{ top: `${at.top}px`, left: `${at.left}px` }} onMouseDown={(e) => e.preventDefault()}>
      <button type="button" onClick={() => (store.setQuote(at.text), done())}>
        <IconQuote size={12} /> Quote
      </button>
      <button type="button" onClick={() => (store.openAside(at.text), done())}>
        <IconAside size={12} /> Side question
      </button>
    </div>
  );
}

/**
 * Side questions, in a sheet over the chat. They are answered from the conversation but are not
 * added to it, and the answers are gone when the sheet closes, unless one is put in the chat.
 */
export function AsideSheet({ s }: { s: ViewState }) {
  const asides = store.asides;
  const [text, setText] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const open = !!asides;
  useLayoutEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  useLayoutEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [asides?.length, asides?.[asides.length - 1]?.status]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        store.closeAside();
      }
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open]);
  if (!asides) return null;
  const branches = asideBranches(s.engine);
  const asking = asides.some((a) => a.status === 'asking');
  const quote = asides.length === 0 ? store.asideQuote : undefined;
  const lastCost = [...asides].reverse().find((a) => a.cost)?.cost;
  const ask = () => {
    const q = (input.current?.value ?? text).trim();
    if (!q || asking) return;
    store.ask(q);
    setText('');
  };
  const toChat = (q: string, answer: string) => store.setQuote(`Side question: ${q}\n\n${answer}`);
  return (
    <div class="aside-sheet" role="dialog" aria-label="Side question" aria-modal="false">
      <div class="aside-head">
        <IconAside size={14} />
        <span class="aside-title">Side question</span>
        <span class="aside-tag">Not added to this session</span>
        <span class="spacer" />
        <button type="button" class="icon-btn" aria-label="Close side question" title="Close (Esc)" onClick={() => store.closeAside()}>
          <IconClose size={12} />
        </button>
      </div>
      <div
        class="aside-list"
        ref={list}
        onClick={(e) => {
          const link = (e.target as HTMLElement).closest<HTMLElement>('[data-href]');
          if (!link) return;
          e.preventDefault();
          const href = link.dataset.href ?? '';
          if (/^https?:\/\//i.test(href)) send({ type: 'openExternal', url: href });
          else if (href && !href.startsWith('#')) send({ type: 'openFile', path: decodeURIComponent(href.replace(/^file:\/\//, '').replace(/#.*$/, '')) });
        }}
      >
        {quote && (
          <div class="aside-quote">
            <IconQuote size={12} />
            <span>{quote}</span>
          </div>
        )}
        {asides.map((a) => (
          <div class="aside-item" key={a.requestId}>
            {a.quote && (
              <div class="aside-quote">
                <IconQuote size={12} />
                <span>{a.quote}</span>
              </div>
            )}
            <div class="aside-question">{a.question}</div>
            {a.status === 'asking' && (
              <div class="aside-wait" role="status">
                <span class="spinner" aria-hidden="true" /> Thinking…
              </div>
            )}
            {a.status === 'error' && (
              <div class="notice error">
                <IconWarn size={13} />
                <span>{a.error}</span>
              </div>
            )}
            {a.status === 'done' && a.text && (
              <>
                <div class="aside-answer md" dangerouslySetInnerHTML={{ __html: renderBlocks(a.text).map((b) => b.html).join('') }} />
                <div class="aside-meta">
                  {[a.model, 'read the session, changed nothing', a.cost ? money(a.cost) : a.tokens ? `${compact(a.tokens)} tokens` : undefined].filter(Boolean).join(' · ')}
                </div>
                {!a.branched && (
                  <div class="aside-cost" role="note">
                    <IconWarn size={12} />
                    <span>
                      {ENGINE_LABELS[s.engine]} can't branch a session, so each side question sends this chat again{a.tokens ? ` (~${compact(a.tokens)} tokens)` : ''}. On Claude Code or OpenCode 2 it reads the session itself, which costs less.
                    </span>
                  </div>
                )}
                <div class="aside-actions">
                  <button type="button" class="btn small quiet" title="Quote the question and answer in your next message" onClick={() => (toChat(a.question, a.text!), store.closeAside())}>
                    Add to chat
                  </button>
                  <button type="button" class="btn small quiet" title="Put this question in the message box, to ask it in the session" onClick={() => (store.closeAside(), window.postMessage({ type: 'insertText', text: a.question }, '*'))}>
                    Ask as a message
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
      <div class="aside-box">
        <textarea
          ref={input}
          rows={1}
          value={text}
          aria-label="Side question"
          placeholder={asides.length ? 'Ask another side question…' : quote ? 'Ask about the quoted text…' : 'Ask about this conversation…'}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
              e.preventDefault();
              ask();
            }
          }}
        />
        <div class="aside-hint">
          Enter to ask · Esc to close
          {!branches ? ` · resends the chat${lastCost ? ` (~${money(lastCost)} each)` : ''}` : ' · answers go when you close'}
        </div>
      </div>
    </div>
  );
}
