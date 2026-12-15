/**
 * What a drop on the chat names, as a path this machine can read.
 *
 * The chat runs where VS Code's window is; the extension, and so the reading of files, runs
 * where the workspace is. In a window connected to WSL (or to a container, or over SSH) these
 * are two machines, and a dropped file is named the way the one it came from names it:
 *
 *  - VS Code's Explorer and editor tabs: `vscode-remote://wsl+ubuntu/home/me/app/a.ts`
 *  - a file of the Windows side:          `C:\Users\me\a.png`, `file:///C:/Users/me/a.png`
 *  - a WSL file seen from Windows:        `\\wsl.localhost\Ubuntu\home\me\a.ts`, `file://wsl.localhost/Ubuntu/home/me/a.ts`
 *
 * No Node imports, so the rules can be tested for every host on any machine.
 */

export interface DropHost {
  platform: string;
  /** Name of the WSL distribution this runs in (`WSL_DISTRO_NAME`), when it runs in one. */
  wslDistro?: string;
  /** Where WSL mounts the Windows drives: `/mnt/` unless `/etc/wsl.conf` says otherwise. */
  wslRoot?: string;
}

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** `root = /win/` under `[automount]` in `/etc/wsl.conf`; `/mnt/` when it says nothing. */
export function wslMountRoot(conf: string | undefined): string {
  let section = '';
  for (const raw of (conf ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^\[(.+)\]$/.exec(line);
    if (head) section = head[1].trim().toLowerCase();
    const root = section === 'automount' ? /^root\s*=\s*"?([^"#]+?)"?\s*(#.*)?$/i.exec(line) : null;
    if (root) return root[1].endsWith('/') ? root[1] : `${root[1]}/`;
  }
  return '/mnt/';
}

/** `\\wsl.localhost\Ubuntu\home\me` or `//wsl$/Ubuntu/home/me`: the distribution and the path inside it. */
function wslShare(p: string): { distro: string; path: string } | undefined {
  const m = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(.*)$/i.exec(p);
  return m ? { distro: m[1], path: m[2].replace(/\\/g, '/') || '/' } : undefined;
}

/**
 * The path to read for one dropped item, or undefined when it names a file this machine
 * cannot reach (a Windows path on a Linux machine that is not WSL, a file of another WSL
 * distribution). The caller then uses the file's content, if the drop carried it.
 */
export function droppedPath(raw: string, host: DropHost): string | undefined {
  const win = host.platform === 'win32';
  let p = raw.trim();
  if (!p) return undefined;

  const uri = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/i.exec(p);
  if (uri && uri[1].length > 1) {
    const scheme = uri[1].toLowerCase();
    const authority = decode(uri[2]);
    const pathname = decode(uri[3]);
    // A file of the machine the window is connected to: this one. Its path is the URI's path.
    if (scheme === 'vscode-remote') p = pathname;
    else if (scheme !== 'file') return undefined;
    // file://server/share/x is \\server\share\x.
    else p = authority && authority.toLowerCase() !== 'localhost' ? `//${authority}${pathname}` : pathname;
    // /C:/Users/me -> C:/Users/me
    if (/^\/[a-z]:([\\/]|$)/i.test(p)) p = p.slice(1);
  }

  if (win) return p.replace(/\//g, '\\');

  const share = wslShare(p);
  if (share) {
    if (host.wslDistro && share.distro.toLowerCase() !== host.wslDistro.toLowerCase()) return undefined;
    return host.wslDistro ? share.path : undefined;
  }
  const drive = /^([a-z]):(?:[\\/](.*))?$/i.exec(p);
  if (drive) {
    if (!host.wslDistro) return undefined;
    return `${host.wslRoot ?? '/mnt/'}${drive[1].toLowerCase()}/${(drive[2] ?? '').replace(/\\/g, '/')}`;
  }
  // Any other \\server\share cannot be read from here.
  if (/^\\\\/.test(p)) return undefined;
  return p;
}

/** The name of a dropped item, however its machine writes paths. */
export function droppedName(raw: string): string {
  const path = decode(raw.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/, ''));
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
}
