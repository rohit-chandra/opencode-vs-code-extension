import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveAttachment } from '../../core/attachments';
import type { Attachment } from '../../shared/types';

/**
 * How the opencode server reads a `file:` link. On Windows it only takes a drive-letter path
 * (`file:///D:/work/a.ts`): a network share or a WSL folder (`\\server\share\a.ts`,
 * `\\wsl.localhost\Ubuntu\…`) or a POSIX path makes the whole message fail with
 * "File URL path must be an absolute path".
 */
export type ServerOs = 'windows' | 'posix';

export const hostOs = (): ServerOs => (process.platform === 'win32' ? 'windows' : 'posix');

/** Which kind of system wrote this path, when it says so. */
export function osOfPath(p: string | undefined): ServerOs | undefined {
  if (!p) return undefined;
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')) return 'windows';
  return p.startsWith('/') ? 'posix' : undefined;
}

/**
 * VS Code running in WSL (or another Linux) can end up starting the Windows opencode: Windows'
 * folders are on WSL's PATH. The program's own path gives that away.
 */
export function osOfExe(exe: string | undefined, platform: NodeJS.Platform = process.platform): ServerOs | undefined {
  if (!exe || platform === 'win32') return undefined;
  return /\.(exe|cmd|bat)$/i.test(exe) || /^\/mnt\/[a-z]\//i.test(exe) ? 'windows' : undefined;
}

/** A `file:` link the server can open, or undefined when the file's content has to be sent instead. */
export function fileUrlFor(file: string | undefined, os: ServerOs, platform: NodeJS.Platform = process.platform): URL | undefined {
  if (!file) return undefined;
  // From WSL, a Windows drive is /mnt/<letter>/…; the Windows server knows the same file as <letter>:\….
  const mounted = os === 'windows' && platform !== 'win32' ? /^\/mnt\/([a-z])\/(.+)$/i.exec(file) : null;
  if (mounted) {
    file = `${mounted[1].toUpperCase()}:\\${mounted[2].split('/').join('\\')}`;
    platform = 'win32';
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!p.isAbsolute(file)) return undefined;
  // Long-path and device prefixes (\\?\D:\…) name an ordinary file.
  const plain = platform === 'win32' ? file.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '') : file;
  let url: URL;
  try {
    url = pathToFileURL(plain, { windows: platform === 'win32' });
  } catch {
    return undefined;
  }
  if (url.host) return undefined;
  const drive = /^\/[A-Za-z]:\//.test(url.pathname);
  return (os === 'windows') === drive ? url : undefined;
}

/** The attachment's content as a `data:` link, for a file the server cannot open by its path. */
export async function inlineAttachment(a: Attachment): Promise<{ url: string; mime: string }> {
  const r = await resolveAttachment(a);
  if (r.image) return { url: `data:${r.image.mime};base64,${r.image.data}`, mime: r.image.mime };
  const text = r.text ?? r.note ?? `(attachment ${a.name} has no content)`;
  return { url: `data:text/plain;base64,${Buffer.from(text, 'utf8').toString('base64')}`, mime: 'text/plain' };
}
