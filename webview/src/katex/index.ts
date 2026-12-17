import katex from 'katex';
import 'katex/dist/katex.min.css';

/**
 * The math bundle: loaded only when a reply holds LaTeX, like the diagram bundle. Formulas are
 * model output and untrusted: `trust: false` turns off `\href`, `\url`, `\includegraphics` and
 * `\htmlClass` and the like, expansion and sizes are capped, and the caller sanitizes the HTML
 * again. A formula that does not parse throws, and the caller shows its source as code.
 */
function render(tex: string, display: boolean): string {
  return katex.renderToString(tex, {
    displayMode: display,
    throwOnError: true,
    trust: false,
    strict: 'ignore',
    output: 'htmlAndMathml',
    maxSize: 20,
    maxExpand: 500,
  });
}

declare global {
  interface Window {
    OhKatex?: { render(tex: string, display: boolean): string };
  }
}
window.OhKatex = { render };
