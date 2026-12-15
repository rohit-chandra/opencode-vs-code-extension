import { useEffect, useRef, useState } from 'preact/hooks';
import { foldedMatches, noteMatches } from '../../../src/shared/find';
import { IconChevron, IconClose } from '../icons';
import { store } from '../store';

/** One place the search can go to: a match drawn on the page, or the matches inside a closed step. */
type Hit = { range: Range; step?: undefined; count: 1 } | { range?: undefined; step: HTMLElement; count: number };

const ALL = 'oh-find';
const CURRENT = 'oh-find-current';

type Highlights = { set(name: string, value: unknown): void; delete(name: string): void };
const highlights = (): Highlights | undefined => (CSS as unknown as { highlights?: Highlights }).highlights;
const HighlightCtor = (): (new (...ranges: Range[]) => unknown) | undefined => (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;

function clearMarks(): void {
  highlights()?.delete(ALL);
  highlights()?.delete(CURRENT);
}

/**
 * Every match in the conversation, top to bottom. Text on the page becomes a range each; a
 * closed step that holds matches (in its thinking, input or output) is one stop that opens it.
 */
function collect(root: HTMLElement, query: string): Hit[] {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const placed: { anchor: Node; hit: Hit }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      // Menus and buttons are not part of the conversation.
      return (node as HTMLElement).matches('.menu, .msg-foot, .retry-row, .rewind-anchor, .copy-code, .code-actions') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const hay = (node.nodeValue ?? '').toLowerCase();
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      placed.push({ anchor: node, hit: { range, count: 1 } });
    }
  }
  const folded = foldedMatches(store.state.messages, query);
  // A closed work line holds the turn's steps and the text written between them.
  const lines = root.querySelectorAll<HTMLElement>('.work-line[data-parts]:not(.open)');
  const notes = lines.length ? noteMatches(store.state.messages, query) : undefined;
  for (const line of lines) {
    let count = 0;
    for (const id of (line.dataset.parts ?? '').split(' ')) count += (folded.get(id) ?? 0) + (notes?.get(id) ?? 0);
    if (count) placed.push({ anchor: lastNode(line), hit: { step: line, count } });
  }
  if (folded.size) {
    for (const step of root.querySelectorAll<HTMLElement>('.step[data-part]:not(.open)')) {
      const count = folded.get(step.dataset.part ?? '');
      // Placed after the step's own line, which is on the page and may hold matches of its own.
      if (count) placed.push({ anchor: lastNode(step), hit: { step, count } });
    }
    // A folded group of steps is one stop too: opening it puts its steps on the page, and the search goes on into them.
    for (const group of root.querySelectorAll<HTMLElement>('.step-group[data-parts]:not(.open):not(.work-line)')) {
      let count = 0;
      for (const id of (group.dataset.parts ?? '').split(' ')) count += folded.get(id) ?? 0;
      if (count) placed.push({ anchor: lastNode(group), hit: { step: group, count } });
    }
  }
  placed.sort((a, b) => (a.anchor === b.anchor ? 0 : a.anchor.compareDocumentPosition(b.anchor) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  return placed.map((p) => p.hit);
}

function lastNode(el: Node): Node {
  let node = el;
  while (node.lastChild) node = node.lastChild;
  return node;
}

/**
 * Search in the conversation (Ctrl+F / Cmd+F while the chat has focus). Matches are marked with
 * the CSS highlight API, so the messages themselves are not touched while a reply streams.
 */
export function FindBar() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const [hits, setHits] = useState<Hit[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const list = (): HTMLElement | null => bar.current?.parentElement?.querySelector('.messages-list') ?? null;

  // Open with Ctrl+F / Cmd+F; the text selected in the chat becomes the query.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        e.stopPropagation();
        const picked = window.getSelection()?.toString().trim();
        if (picked && picked.length <= 80 && !picked.includes('\n')) setQuery(picked);
        setOpen(true);
        requestAnimationFrame(() => (input.current?.focus(), input.current?.select()));
      }
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, []);

  // Find again when the query changes, and while the conversation changes under an open search.
  useEffect(() => {
    const root = list();
    if (!open || !root) {
      clearMarks();
      setHits([]);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      timer = undefined;
      setHits(collect(root, query));
    };
    run();
    const observer = new MutationObserver(() => {
      timer ??= setTimeout(run, 150);
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [open, query]);

  const total = hits.reduce((n, h) => n + h.count, 0);
  const index = hits.length ? Math.min(at, hits.length - 1) : 0;
  const before = hits.slice(0, index).reduce((n, h) => n + h.count, 0);

  // Paint the marks, and bring the current match into view.
  useEffect(() => {
    const H = HighlightCtor();
    const hl = highlights();
    const ranges = hits.flatMap((h) => (h.range ? [h.range] : []));
    const current = hits[index];
    if (!hits.length) clearMarks();
    else if (H && hl) {
      hl.set(ALL, new H(...ranges));
      if (current?.range) hl.set(CURRENT, new H(current.range));
      else hl.delete(CURRENT);
    }
    for (const el of document.querySelectorAll('.step.find-inside')) el.classList.remove('find-inside');
    if (!current) return;
    if (current.step) {
      current.step.classList.add('find-inside');
      current.step.scrollIntoView({ block: 'center' });
    } else {
      const rect = current.range.getBoundingClientRect();
      const scroller = list()?.parentElement;
      if (scroller) {
        const box = scroller.getBoundingClientRect();
        if (rect.top < box.top + 40 || rect.bottom > box.bottom - 40) scroller.scrollTop += rect.top - box.top - box.height / 2;
      }
    }
  }, [hits, index]);

  useEffect(() => clearMarks, []);

  const go = (step: number) => {
    if (!hits.length) return;
    const current = hits[index];
    // Arriving at a closed step opens it; its matches are then on the page and the search goes on from its first.
    if (step > 0 && current?.step) {
      current.step.querySelector<HTMLButtonElement>('.step-head')?.click();
      return;
    }
    setAt((index + step + hits.length) % hits.length);
  };
  const close = () => {
    setOpen(false);
    clearMarks();
    for (const el of document.querySelectorAll('.step.find-inside')) el.classList.remove('find-inside');
  };

  if (!open) return <div ref={bar} hidden />;
  const current = hits[index];
  return (
    <div class="find-bar" ref={bar} role="search">
      <input
        ref={input}
        type="text"
        class="find-input"
        aria-label="Search in the conversation"
        placeholder="Search in the conversation"
        value={query}
        onInput={(e) => (setQuery((e.target as HTMLInputElement).value), setAt(0))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            go(e.shiftKey ? -1 : 1);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
      <span class="find-count" aria-live="polite">
        {!query ? '' : total === 0 ? 'No matches' : `${before + 1} of ${total}`}
      </span>
      {current?.step && (
        <button type="button" class="find-open" title="This match is inside a closed step. Enter opens it." onClick={() => go(1)}>
          {current.count > 1 ? `${current.count} inside: open step` : 'Inside: open step'}
        </button>
      )}
      <button type="button" class="icon-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled={!hits.length} onClick={() => go(-1)}>
        <IconChevron size={12} class="up" />
      </button>
      <button type="button" class="icon-btn" title="Next match (Enter)" aria-label="Next match" disabled={!hits.length} onClick={() => go(1)}>
        <IconChevron size={12} class="down" />
      </button>
      <button type="button" class="icon-btn" title="Close (Escape)" aria-label="Close search" onClick={close}>
        <IconClose size={12} />
      </button>
    </div>
  );
}
