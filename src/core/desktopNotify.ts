/**
 * Desktop notifications (the operating system's own, shown while VS Code is in the background).
 *
 * VS Code gives extensions no API for these, so they are sent with what each system has:
 * Windows: a toast through Windows PowerShell; macOS: `osascript`; Linux: `notify-send`.
 * In WSL the extension runs in Linux but the desktop is Windows, so it goes through
 * `powershell.exe` (WSL starts Windows programs). Over SSH, in a container or in the browser the
 * extension is on another machine than the screen: no desktop notification there.
 *
 * The title and text never become part of a command line: they travel in environment variables
 * (PowerShell) or as arguments (osascript, notify-send), and no shell is involved.
 */

export interface DesktopNotifyCommand {
  file: string;
  args: string[];
  env?: Record<string, string>;
}

export interface DesktopWhere {
  platform: string;
  /** `vscode.env.remoteName`: undefined on the user's own machine, `wsl`, `ssh-remote`, `dev-container`, … */
  remote: string | undefined;
  /** Desktop VS Code, not VS Code in the browser. */
  desktop: boolean;
}

/** Why desktop notifications cannot be sent here, or undefined when they can. */
export function desktopUnavailable(where: DesktopWhere): string | undefined {
  if (!where.desktop) return 'VS Code runs in the browser here';
  if (where.remote && where.remote !== 'wsl') return 'the extension runs on another machine (remote window)';
  if (!where.remote && !['win32', 'darwin', 'linux'].includes(where.platform)) return `${where.platform} is not supported`;
  return undefined;
}

/** Plain text, one line each, no control characters, of a sensible length. */
export function cleanNotifyText(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is taken out
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Shows a toast as Windows PowerShell (the app id Windows already knows), text from $env. */
export const WINDOWS_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
  '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
  "$x.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text></text><text></text></binding></visual></toast>')",
  "$t = $x.GetElementsByTagName('text')",
  '[void]$t.Item(0).AppendChild($x.CreateTextNode($env:OPENHUB_NOTIFY_TITLE))',
  '[void]$t.Item(1).AppendChild($x.CreateTextNode($env:OPENHUB_NOTIFY_BODY))',
  "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))',
].join('\n');

/** PowerShell's -EncodedCommand: the script as base64 of UTF-16LE. */
export function encodePowerShell(script: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < script.length; i++) {
    const c = script.charCodeAt(i);
    bytes.push(c & 0xff, c >> 8);
  }
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** The command that shows a desktop notification here, or undefined where there is none. */
export function desktopNotifyCommand(where: DesktopWhere, title: string, body: string): DesktopNotifyCommand | undefined {
  if (desktopUnavailable(where)) return undefined;
  const t = cleanNotifyText(title, 120);
  const b = cleanNotifyText(body, 240);
  if (where.platform === 'win32' || where.remote === 'wsl') {
    const env: Record<string, string> = { OPENHUB_NOTIFY_TITLE: t, OPENHUB_NOTIFY_BODY: b };
    // WSL passes only the variables WSLENV names on to Windows programs.
    if (where.remote === 'wsl') env.WSLENV = ['OPENHUB_NOTIFY_TITLE/u', 'OPENHUB_NOTIFY_BODY/u', process.env.WSLENV].filter(Boolean).join(':');
    return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encodePowerShell(WINDOWS_TOAST_SCRIPT)], env };
  }
  if (where.platform === 'darwin') {
    return { file: 'osascript', args: ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', t, b] };
  }
  return { file: 'notify-send', args: ['--app-name=OpenHub', t, b] };
}
