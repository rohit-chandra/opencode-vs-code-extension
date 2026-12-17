/**
 * LaTeX math in Markdown, as marked extensions: `$$…$$` and `\[…\]` blocks, `$…$` and `\(…\)`
 * inline. Each becomes a placeholder that shows its source until KaTeX draws it (`math.ts`).
 * Pure (no DOM), so it is tested in Node.
 */
const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/* ------------------------------------------------------------------ math */

const COPY_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"></rect><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"></path></svg>';

/** The placeholder a formula is drawn into; it shows its source until KaTeX has drawn it. */
export function mathHtml(tex: string, raw: string, kind: 'inline' | 'display' | 'block'): string {
  const t = escapeHtml(tex);
  if (kind === 'block') {
    return `<div class="math-block" data-tex="${t}"><button type="button" class="math-copy" data-action="copy-tex" title="Copy LaTeX" aria-label="Copy LaTeX">${COPY_ICON}<span>LaTeX</span></button><div class="math" data-math="b" data-tex="${t}">${escapeHtml(raw.trim())}</div></div>`;
  }
  return `<span class="math${kind === 'display' ? ' display' : ''}" data-math="${kind === 'display' ? 'd' : 'i'}" data-tex="${t}">${escapeHtml(raw)}</span>`;
}

interface MathToken {
  type: 'mathBlock' | 'mathInline';
  raw: string;
  text: string;
  display: boolean;
}

/** `$$…$$` and `\[…\]` on lines of their own. */
export function mathBlockExtension() {
  return {
    name: 'mathBlock',
    level: 'block' as const,
    start(src: string) {
      return /^ {0,3}(?:\$\$|\\\[)/m.exec(src)?.index;
    },
    tokenizer(src: string): MathToken | undefined {
      const m = /^ {0,3}\$\$([\s\S]+?)\$\$[ \t]*(?:\n+|$)/.exec(src) ?? /^ {0,3}\\\[([\s\S]+?)\\\][ \t]*(?:\n+|$)/.exec(src);
      if (!m || !m[1].trim()) return undefined;
      return { type: 'mathBlock', raw: m[0], text: m[1].trim(), display: true };
    },
    renderer(token: { raw: string; text: string }) {
      return mathHtml(token.text, token.raw, 'block');
    },
  };
}

/**
 * Whether `$…$` holds math rather than two prices: no space just inside either `$`, no digit
 * right after the closing one ("$5-$10"), and not an amount followed by words ("$5 and $").
 */
export function isInlineMath(inner: string): boolean {
  if (!inner || /^\s|\s$/.test(inner)) return false;
  if (/^\d[\d,.]*(?:\s|$)/.test(inner)) return false;
  return true;
}

/** `$…$` and `\(…\)` inline; `$$…$$` and `\[…\]` inside a paragraph are drawn as display math there. */
export function mathInlineExtension() {
  return {
    name: 'mathInline',
    level: 'inline' as const,
    start(src: string) {
      return /\$|\\[([]/.exec(src)?.index;
    },
    tokenizer(src: string): MathToken | undefined {
      let m = /^\$\$([^$]+?)\$\$/.exec(src);
      if (m && m[1].trim()) return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: true };
      m = /^\\\[([\s\S]+?)\\\]/.exec(src);
      if (m && m[1].trim()) return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: true };
      m = /^\\\(([\s\S]+?)\\\)/.exec(src);
      if (m && m[1].trim() && !/\n\s*\n/.test(m[1])) return { type: 'mathInline', raw: m[0], text: m[1].trim(), display: false };
      m = /^\$((?:\\.|[^\\$\n])+?)\$(?!\d)/.exec(src);
      if (m && isInlineMath(m[1])) return { type: 'mathInline', raw: m[0], text: m[1], display: false };
      return undefined;
    },
    renderer(token: { raw: string; text: string; display?: boolean }) {
      return mathHtml(token.text, token.raw, token.display ? 'display' : 'inline');
    },
  };
}
