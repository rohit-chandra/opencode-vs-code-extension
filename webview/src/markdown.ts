import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdownLang from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Marked } from 'marked';
import { settledLength } from './blocks';
import { mathBlockExtension, mathInlineExtension } from './mathMarkdown';
import { PREVIEW_LANG, isPreviewLang, isPreviewable } from '../../src/shared/htmlPreview';

const LANGS = { bash, cpp, csharp, css, diff, go, java, javascript, json, markdown: markdownLang, python, rust, sql, typescript, xml, yaml };
for (const [name, lang] of Object.entries(LANGS)) hljs.registerLanguage(name, lang);
hljs.registerAliases(['sh', 'shell', 'zsh', 'console'], { languageName: 'bash' });
hljs.registerAliases(['js', 'jsx', 'mjs', 'cjs'], { languageName: 'javascript' });
hljs.registerAliases(['ts', 'tsx'], { languageName: 'typescript' });
hljs.registerAliases(['py'], { languageName: 'python' });
hljs.registerAliases(['html', 'svg', 'vue', PREVIEW_LANG], { languageName: 'xml' });
hljs.registerAliases(['yml'], { languageName: 'yaml' });
hljs.registerAliases(['c', 'h', 'hpp', 'cc'], { languageName: 'cpp' });
hljs.registerAliases(['cs'], { languageName: 'csharp' });
hljs.registerAliases(['rs'], { languageName: 'rust' });
hljs.registerAliases(['md'], { languageName: 'markdown' });
hljs.registerAliases(['patch'], { languageName: 'diff' });
hljs.registerAliases(['jsonc', 'json5'], { languageName: 'json' });

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function highlight(code: string, lang: string | undefined): string {
  const name = (lang ?? '').trim().split(/\s+/)[0].toLowerCase();
  if (name && hljs.getLanguage(name)) {
    try {
      return hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
    } catch {
      /* fall through to plain text */
    }
  }
  return escapeHtml(code);
}

/** Set while the last block of a streaming reply is a code fence that has not been closed yet. */
let openFence = false;
/** Whether `html-preview` blocks are drawn (the `opencodeHub.chat.htmlPreview` setting). */
let previews = true;

export function setPreviews(on: boolean): void {
  if (previews === on) return;
  previews = on;
  cache.clear();
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    code({ text, lang }) {
      const name = (lang ?? '').trim().split(/\s+/)[0];
      // `auto`: drawn in place of the code once the block is complete. `manual`: a Preview button.
      // A `mermaid` block is drawn as a diagram, whatever the HTML preview setting says.
      const diagram = name.toLowerCase() === 'mermaid';
      const preview = diagram ? 'auto' : !previews ? '' : isPreviewLang(name) ? 'auto' : isPreviewable(name, text) ? 'manual' : '';
      const attrs = `${diagram ? ' data-mermaid="1"' : ''}${preview ? ` data-preview="${preview}"` : ''}${openFence ? ' data-open="1"' : ''}`;
      const label = diagram ? 'diagram' : preview === 'auto' ? 'preview' : name || 'text';
      const toggle = diagram
        ? '<button type="button" data-action="preview" title="Switch between the diagram and its code">Code</button><button type="button" data-action="expand" title="Show the diagram at its full size, or fit it to the chat again">Expand</button>'
        : preview
          ? `<button type="button" data-action="preview" title="Switch between the rendered preview and its source">${preview === 'auto' ? 'Source' : 'Preview'}</button>${preview === 'auto' ? '<button type="button" data-action="expand" title="Show the whole preview, or fit it to the chat again">Expand</button><button type="button" data-action="save-html" title="Save as a self-contained HTML file">Save HTML</button>' : ''}`
          : '';
      // The toolbar buttons are wired up by event delegation in MessageList (data-action).
      return `<div class="code"${attrs}><div class="code-bar"><span class="code-lang">${escapeHtml(label)}</span><span class="code-actions">${toggle}<button type="button" data-action="insert" title="Insert at cursor">Insert</button><button type="button" data-action="copy" title="Copy code">Copy</button></span></div><pre><code class="hljs">${highlight(text, name)}</code></pre></div>`;
    },
  },
});

// LaTeX math: drawn by KaTeX once its bundle is loaded (see `math.ts`); until then, and when it
// cannot be drawn, the source shows. Only clear math counts: see `mathInline`.
marked.use({ extensions: [mathBlockExtension(), mathInlineExtension()] });

// Links never navigate the webview: clicks are intercepted and routed through the host.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('data-href', node.getAttribute('href') ?? '');
    node.removeAttribute('href');
    node.setAttribute('role', 'link');
    node.setAttribute('tabindex', '0');
  }
  // Remote images are blocked by the CSP anyway; drop them so no broken placeholders show.
  if (node.tagName === 'IMG') {
    const src = node.getAttribute('src') ?? '';
    if (!src.startsWith('data:image/')) node.remove();
  }
});

const SANITIZE = {
  ADD_ATTR: ['data-action', 'data-href', 'data-preview', 'data-open', 'data-mermaid', 'data-tex', 'data-math'],
  FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed', 'video', 'audio', 'link', 'meta', 'base'],
  FORBID_ATTR: ['style', 'onerror', 'onclick'],
};

const cache = new Map<string, string>();
const remember = (key: string, html: string): string => {
  if (cache.size > 1500) cache.clear();
  if (key.length < 20_000) cache.set(key, html);
  return html;
};

export interface MarkdownBlock {
  /** Source text of this top-level block; identical text means identical HTML. */
  raw: string;
  html: string;
}

/**
 * Render model output (untrusted) to sanitized HTML, one entry per top-level block
 * (paragraph, list, code fence, table…).
 *
 * Splitting matters while a reply streams in: only the last block changes, so only its
 * DOM is replaced. Everything above it keeps its nodes, its scroll position and its text
 * selection, and a long answer costs the same per chunk as a short one.
 */
export function renderBlocks(text: string): MarkdownBlock[] {
  let tokens: Tokens;
  const closed = closeOpenFence(text);
  try {
    tokens = marked.lexer(closed);
  } catch {
    return [{ raw: text, html: `<p>${escapeHtml(text)}</p>` }];
  }
  return renderTokens(tokens, 0, closed !== text, true);
}

type Tokens = ReturnType<typeof marked.lexer>;

/**
 * The blocks of `tokens[from…]`. `open`: a fence had to be closed for the lexer, so the last
 * code block is still being written. `keep`: remember the HTML of each block for next time.
 */
function renderTokens(tokens: Tokens, from: number, open: boolean, keep: boolean, until = tokens.length): MarkdownBlock[] {
  let lastCode = -1;
  if (open) for (let i = tokens.length - 1; i >= 0 && lastCode < 0; i--) if (tokens[i].type === 'code') lastCode = i;
  // Reference-style link definitions live on the token list, so they are part of the cache key.
  const refs = Object.keys(tokens.links).length ? JSON.stringify(tokens.links) : '';
  const blocks: MarkdownBlock[] = [];
  for (let index = from; index < until; index++) {
    const token = tokens[index];
    if (token.type === 'space') continue;
    const isOpen = index === lastCode;
    const key = (isOpen ? '\u0000open' : '') + refs + token.raw;
    let html = keep ? cache.get(key) : undefined;
    if (html === undefined) {
      try {
        const one = Object.assign([token], { links: tokens.links });
        openFence = isOpen;
        html = DOMPurify.sanitize(marked.parser(one), SANITIZE);
      } catch {
        html = `<p>${escapeHtml(token.raw)}</p>`;
      } finally {
        openFence = false;
      }
      if (keep) remember(key, html);
    }
    if (html) blocks.push({ raw: token.raw, html });
  }
  return blocks;
}

/**
 * `renderBlocks` for a text that grows at its end, one call per frame while a reply streams.
 *
 * It keeps the blocks that can no longer change (see `settledLength`) and lexes only the
 * text after them, so a frame costs the same at the end of a long reply as at its start.
 * The block being written is rendered afresh each time and not put in the cache: its
 * intermediate forms are never asked for again.
 */
export function streamRenderer(): (text: string) => MarkdownBlock[] {
  let settledText = '';
  let settled: MarkdownBlock[] = [];
  // Reference-style links can change blocks far above their definition: no shortcut then.
  let whole = false;
  return (text) => {
    if (whole) return renderBlocks(text);
    if (!text.startsWith(settledText)) {
      settledText = '';
      settled = [];
    }
    const tail = settledText ? text.slice(settledText.length) : text;
    const closed = closeOpenFence(tail);
    let tokens: Tokens;
    try {
      tokens = marked.lexer(closed);
    } catch {
      return renderBlocks(text);
    }
    if (Object.keys(tokens.links).length) {
      whole = true;
      return renderBlocks(text);
    }
    const open = closed !== tail;
    // The fence added for the lexer belongs to the last block, which is never settled.
    const offset = settledLength(tokens, closed.length);
    let count = 0;
    for (let length = 0; length < offset; count++) length += tokens[count].raw.length;
    if (count > 0) {
      settled = settled.concat(renderTokens(tokens, 0, open, true, count));
      settledText += tail.slice(0, offset);
    }
    return settled.concat(renderTokens(tokens, count, open, false));
  };
}

/** Render a whole document at once. */
export function renderMarkdown(text: string): string {
  return renderBlocks(text)
    .map((b) => b.html)
    .join('');
}

/** While a reply is streaming, a code fence may still be open; close it so the layout does not jump. */
function closeOpenFence(text: string): string {
  const fences = text.match(/^(```|~~~)/gm);
  return fences && fences.length % 2 === 1 ? `${text}\n${fences[fences.length - 1]}` : text;
}

