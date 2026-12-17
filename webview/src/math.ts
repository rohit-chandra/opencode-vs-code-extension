import DOMPurify from 'dompurify';

/**
 * Draws the math placeholders of a reply (`mathMarkdown.ts`) with KaTeX. The KaTeX bundle and its
 * stylesheet are fetched from the extension's own files the first time a reply has math.
 */

let loading: Promise<void> | undefined;

function bundleUrl(): string | undefined {
  const root = document.getElementById('root')?.dataset;
  return root?.katexSrc ?? root?.mermaidSrc?.replace(/mermaid\.js(\?.*)?$/, 'katex.js$1');
}

function loadBundle(): Promise<void> {
  if (window.OhKatex) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const src = bundleUrl();
    if (!src) return reject(new Error('math bundle location missing'));
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = src.replace(/katex\.js(\?.*)?$/, 'katex.css$1');
    document.head.appendChild(css);
    const script = document.createElement('script');
    script.src = src;
    script.nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce ?? '';
    script.onload = () => resolve();
    script.onerror = () => {
      loading = undefined;
      reject(new Error('math bundle failed to load'));
    };
    document.head.appendChild(script);
  });
  return loading;
}

/** KaTeX's markup: spans with inline sizes, MathML for screen readers, SVG for stretchy marks. Nothing that links or runs. */
const KATEX_SANITIZE = {
  USE_PROFILES: { html: true, mathMl: true, svg: true },
  FORBID_TAGS: ['a', 'script', 'style', 'form', 'input', 'iframe', 'object', 'embed', 'img', 'image', 'foreignObject', 'use'],
  FORBID_ATTR: ['href', 'xlink:href', 'src', 'onerror', 'onload', 'onclick'],
};

const drawn = new Map<string, string>();

function draw(tex: string, display: boolean): string {
  const key = `${display ? 'd' : 'i'}${tex}`;
  let html = drawn.get(key);
  if (html === undefined) {
    html = DOMPurify.sanitize(window.OhKatex!.render(tex, display), KATEX_SANITIZE) as string;
    if (drawn.size > 500) drawn.clear();
    drawn.set(key, html);
  }
  return html;
}

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Draw every formula inside `container` that is not drawn yet. Never throws: a formula that cannot be drawn shows its source as code. */
export async function mountMath(container: HTMLElement): Promise<void> {
  const pending = () => [...container.querySelectorAll<HTMLElement>('.math[data-tex]:not([data-drawn])')];
  if (pending().length === 0) return;
  try {
    await loadBundle();
  } catch {
    for (const el of pending()) el.title = 'The math renderer could not be loaded, so the formula shows as written.';
    return;
  }
  for (const el of pending()) {
    const tex = el.dataset.tex ?? '';
    const source = el.textContent ?? tex;
    el.dataset.drawn = '1';
    try {
      el.innerHTML = draw(tex, el.dataset.math !== 'i');
    } catch (e) {
      el.classList.add('math-error');
      el.innerHTML = `<code>${escapeHtml(source)}</code>`;
      el.title = `Could not draw this formula: ${e instanceof Error ? e.message.replace(/^KaTeX parse error:\s*/, '') : String(e)}`;
    }
  }
}
