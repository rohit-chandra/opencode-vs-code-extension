import * as vscode from 'vscode';
import type { DiffSide } from './changeTracker';

/** Read-only documents for the left side of a review diff (a file as it was before a turn). */
export const SNAPSHOT_SCHEME = 'openhub-snapshot';

/**
 * The editor side of a review: VS Code's own diff editor with the file as it was on the left
 * (read-only) and the file on disk on the right, Keep / Undo / Previous / Next in the editor's
 * title bar (contributed in package.json, shown while `openhub.reviewing` holds for that file),
 * and a status bar item "OpenHub · reviewing 1 of 3".
 */
export class ReviewSurfaces implements vscode.Disposable {
  private readonly docs = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  private readonly item: vscode.StatusBarItem;
  private readonly subs: vscode.Disposable[] = [];
  private counter = 0;
  /** `resourcePath` of the right side of the diff under review, for the title bar buttons' `when`. */
  private reviewPaths: string[] = [];

  constructor() {
    this.subs.push(
      vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, {
        onDidChange: this.changed.event,
        provideTextDocumentContent: (uri) => this.docs.get(uri.toString()) ?? '',
      }),
    );
    this.item = vscode.window.createStatusBarItem('openhub.review', vscode.StatusBarAlignment.Left, 50);
    this.item.name = 'OpenHub: review changes';
    this.item.command = 'opencodeHub.review.open';
    this.item.tooltip = 'Open the file under review again';
  }

  async openDiff(left: DiffSide, right: DiffSide, title: string): Promise<void> {
    const leftUri = this.uriOf(left);
    const rightUri = this.uriOf(right);
    this.reviewPaths = [rightUri.path];
    await vscode.commands.executeCommand('setContext', 'openhub.reviewPaths', this.reviewPaths);
    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title, { preview: true });
  }

  async deleteFile(absolute: string): Promise<void> {
    await vscode.workspace.fs.delete(vscode.Uri.file(absolute), { useTrash: true });
  }

  reviewStatus(text: string | undefined): void {
    void vscode.commands.executeCommand('setContext', 'openhub.reviewing', !!text);
    if (!text) {
      this.reviewPaths = [];
      void vscode.commands.executeCommand('setContext', 'openhub.reviewPaths', []);
      this.item.hide();
      return;
    }
    this.item.text = `$(diff) ${text}`;
    this.item.show();
  }

  private uriOf(side: DiffSide): vscode.Uri {
    if ('file' in side) return vscode.Uri.file(side.file);
    // A new path for every document, ending in the file's name so the editor picks its language.
    const name = side.label.split(' (')[0].replace(/[\\/]/g, '_') || 'file';
    const uri = vscode.Uri.from({ scheme: SNAPSHOT_SCHEME, path: `/${++this.counter}/${name}` });
    this.docs.set(uri.toString(), side.content);
    // Only the last few are kept: a review opens one or two at a time.
    if (this.docs.size > 40) this.docs.delete(this.docs.keys().next().value as string);
    return uri;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.item.dispose();
    this.changed.dispose();
  }
}
