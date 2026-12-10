import DOMPurify from 'dompurify';

let loading: Promise<void> | undefined;

/** The Mermaid bundle is fetched from the extension's own files the first time a diagram is drawn. */
function loadBundle(): Promise<void> {
  if (window.OhMermaid) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const src = document.getElementById('root')?.dataset.mermaidSrc;
    if (!src) return reject(new Error('diagram bundle location missing'));
    const script = document.createElement('script');
    script.src = src;
    script.nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce ?? '';
    script.onload = () => resolve();
    script.onerror = () => {
      loading = undefined;
      reject(new Error('diagram bundle failed to load'));
    };
    document.head.appendChild(script);
  });
  return loading;
}

const isDark = (): boolean => /vscode-(dark|high-contrast)(?!-light)/.test(document.body.className);

/**
 * Draw a Mermaid diagram into `host`. Resolves false when the source does not parse (the
 * caller then shows the code instead). The SVG is sanitized here as well: it is built from
 * model output.
 */
export async function mountDiagram(host: HTMLElement, source: string): Promise<boolean> {
  host.classList.add('diagram-host');
  if (host.dataset.source === source && host.querySelector('svg')) return true;
  try {
    await loadBundle();
    const svg = await window.OhMermaid!.render(source, isDark());
    host.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, ADD_TAGS: ['style'], FORBID_TAGS: ['foreignObject', 'script', 'a'], FORBID_ATTR: ['onclick', 'onload', 'onerror', 'href', 'xlink:href'] });
    host.dataset.source = source;
    return !!host.querySelector('svg');
  } catch {
    host.textContent = '';
    return false;
  }
}
