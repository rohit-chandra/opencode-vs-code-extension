import { execFile } from 'node:child_process';
import * as vscode from 'vscode';
import { desktopNotifyCommand, desktopUnavailable } from '../core/desktopNotify';
import type { DesktopWhere } from '../core/desktopNotify';
import type { AttentionAlert, AttentionItem } from '../shared/attention';
import type { ChatViewProvider } from './chatView';

/**
 * Where VS Code shows that a session needs the user, outside the chat itself: the badge on the
 * chat's icon, the editor tab's title, a status bar item, and notifications (VS Code's own, or
 * the desktop's while VS Code is in the background).
 */
export class AttentionSurfaces implements vscode.Disposable {
  private readonly status = vscode.window.createStatusBarItem('opencodeHub.attention', vscode.StatusBarAlignment.Right, 91);

  constructor(
    private readonly view: ChatViewProvider,
    private readonly log: vscode.LogOutputChannel,
    private readonly open: (engine: AttentionAlert['engine'], sessionId: string) => Promise<void>,
  ) {
    this.status.name = 'OpenHub: sessions that need you';
    this.status.command = 'opencodeHub.nextAttention';
    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  }

  private get where(): DesktopWhere {
    return { platform: process.platform, remote: vscode.env.remoteName, desktop: vscode.env.uiKind === vscode.UIKind.Desktop };
  }

  /**
   * `items`: what the settings let count, most urgent first. `waiting`: sessions whose turn is
   * open only for a background task or agents. Those get no badge, no status bar item and no
   * notification; the editor tab's title says "· waiting" while no session needs the user.
   */
  show(items: AttentionItem[], waiting: AttentionItem[] = []): void {
    const needs = items.filter((i) => i.kind === 'needs');
    const tooltip = items.length ? items.map((i) => `${i.title}: ${i.text}`).join('\n') : undefined;
    this.view.setAttention(items.length, needs.length, tooltip, waiting.length);
    if (!needs.length) return this.status.hide();
    this.status.text = `$(bell-dot) ${needs.length === 1 ? '1 needs you' : `${needs.length} need you`}`;
    const md = new vscode.MarkdownString(`**OpenHub**\n\n${needs.map((i) => `- **${escapeMd(i.title)}**: ${escapeMd(i.text)}`).join('\n')}\n\nClick to open the next one.`);
    this.status.tooltip = md;
    this.status.show();
  }

  alert(a: AttentionAlert): void {
    const focused = vscode.window.state.focused;
    const desktop = a.level === 'desktop' && (!focused || a.test);
    if (desktop) {
      void this.desktop(a.title, a.text).then((problem) => {
        if (!problem) return;
        if (a.test) void vscode.window.showWarningMessage(`OpenHub: desktop notifications are not available here (${problem}). You will get VS Code notifications instead.`);
        else this.log.info(`Desktop notification not shown: ${problem}`);
        // The VS Code notification still waits for the user when they come back.
        if (focused || !a.test) this.vscode(a);
      });
      if (!a.test) return;
    }
    this.vscode(a);
  }

  private vscode(a: AttentionAlert): void {
    const text = `${a.title}: ${a.text}`;
    const show = a.test ? [] : ['Show'];
    const shown = a.event === 'approval' || a.event === 'failed' ? vscode.window.showWarningMessage(text, ...show) : vscode.window.showInformationMessage(text, ...show);
    void shown.then((picked) => {
      if (picked === 'Show') void this.open(a.engine, a.sessionId);
    });
  }

  /** Resolves with why it was not shown, or undefined once it was. */
  private desktop(title: string, body: string): Promise<string | undefined> {
    const where = this.where;
    const why = desktopUnavailable(where);
    const cmd = desktopNotifyCommand(where, `OpenHub · ${title}`, body);
    if (why || !cmd) return Promise.resolve(why ?? 'not supported here');
    return new Promise((resolve) => {
      execFile(cmd.file, cmd.args, { env: { ...process.env, ...cmd.env }, timeout: 15_000, windowsHide: true }, (err) => {
        if (!err) return resolve(undefined);
        const code = (err as NodeJS.ErrnoException).code;
        resolve(code === 'ENOENT' ? `${cmd.file} was not found` : (err.message.split('\n')[0] ?? 'it failed'));
      });
    });
  }

  dispose(): void {
    this.status.dispose();
  }
}

function escapeMd(text: string): string {
  return text.replace(/[\\`*_[\]<>]/g, (c) => `\\${c}`);
}
