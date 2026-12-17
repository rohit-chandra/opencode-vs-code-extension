import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { CompareRun } from '../shared/compare';
import type { HostToWebview, WebviewToHost } from '../shared/protocol';

/**
 * The side-by-side view of a comparison: an editor tab with the chat's own webview bundle,
 * started in its compare view (`data-view="compare"` on the root). It shows one comparison;
 * its buttons post the same `compareAction` messages as the card in the chat.
 */
export class CompareTab implements vscode.Disposable {
  static readonly panelType = 'opencodeHub.compare';
  private panel: vscode.WebviewPanel | undefined;
  private run: CompareRun | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly handle: (msg: WebviewToHost) => void,
  ) {}

  show(run: CompareRun, reveal: boolean): void {
    if (!this.panel) {
      if (!reveal) return;
      const panel = vscode.window.createWebviewPanel(CompareTab.panelType, 'Compare', { viewColumn: vscode.ViewColumn.Active, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')] });
      panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'icon.png');
      panel.webview.onDidReceiveMessage((msg: WebviewToHost) => {
        if (msg?.type === 'ready' && this.run) void panel.webview.postMessage({ type: 'compareTab', run: this.run } satisfies HostToWebview);
        else if (msg?.type !== 'ready') this.handle(msg);
      });
      panel.onDidDispose(() => {
        if (this.panel === panel) this.panel = undefined;
      });
      panel.webview.html = this.html(panel.webview);
      this.panel = panel;
    } else if (reveal) this.panel.reveal();
    if (!reveal && this.run?.id !== run.id) return;
    this.run = run;
    const q = run.question.replace(/\s+/g, ' ').trim();
    this.panel.title = `Compare · ${q.length > 30 ? `${q.slice(0, 30)}…` : q}`;
    void this.panel.webview.postMessage({ type: 'compareTab', run } satisfies HostToWebview);
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    const asset = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, ...p)).toString();
    const csp = [`default-src 'none'`, `img-src ${webview.cspSource} data: blob:`, `style-src ${webview.cspSource} 'unsafe-inline'`, `font-src ${webview.cspSource}`, `script-src 'nonce-${nonce}'`].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${asset('dist', 'webview.css')}" />
<title>Compare</title>
</head>
<body>
<div id="root" data-view="compare" data-mermaid-src="${asset('dist', 'mermaid.js')}"></div>
<script nonce="${nonce}" src="${asset('dist', 'webview.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
  }
}
