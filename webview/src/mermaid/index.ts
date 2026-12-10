import mermaid from 'mermaid';

/**
 * The diagram bundle: loaded only when a reply holds a `mermaid` code block, so the chat
 * does not carry it otherwise. Diagram source is model output and is treated as untrusted:
 * `strict` keeps HTML and click handlers out of labels, and the caller sanitizes the SVG again.
 */
let theme: 'dark' | 'default' | undefined;
let count = 0;

async function render(source: string, dark: boolean): Promise<string> {
  const wanted = dark ? 'dark' : 'default';
  if (theme !== wanted) {
    theme = wanted;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: wanted,
      htmlLabels: false,
      flowchart: { htmlLabels: false, useMaxWidth: true },
      fontFamily: getComputedStyle(document.body).fontFamily,
      suppressErrorRendering: true,
    });
  }
  const { svg } = await mermaid.render(`oh-mermaid-${++count}`, source);
  return svg;
}

declare global {
  interface Window {
    OhMermaid?: { render(source: string, dark: boolean): Promise<string> };
  }
}
window.OhMermaid = { render };
