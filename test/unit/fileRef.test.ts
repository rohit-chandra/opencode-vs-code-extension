import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withoutStack } from '../../src/core/engine';
import { toFilePartFor } from '../../src/engines/opencode/engine';
import { fileUrlFor, osOfExe, osOfPath } from '../../src/engines/opencode/fileRef';
import { toV2File } from '../../src/engines/opencode/v2';

const text = (url: string) => Buffer.from(url.split(',')[1], 'base64').toString('utf8');

describe('file links the opencode server can open', () => {
  it('links drive-letter files on Windows, whatever is in their names', () => {
    expect(fileUrlFor('D:\\Courses\\Projects\\repo\\docs\\xoe-etl-architecture.html', 'windows', 'win32')?.href).toBe('file:///D:/Courses/Projects/repo/docs/xoe-etl-architecture.html');
    expect(fileUrlFor('d:\\my repo\\a#b\\ü 100%.html', 'windows', 'win32')?.href).toBe('file:///d:/my%20repo/a%23b/%C3%BC%20100%25.html');
    expect(fileUrlFor('\\\\?\\D:\\long\\a.html', 'windows', 'win32')?.href).toBe('file:///D:/long/a.html');
  });

  it('has no link for what a Windows server refuses: shares, WSL folders, POSIX and relative paths', () => {
    expect(fileUrlFor('\\\\wsl.localhost\\Ubuntu\\home\\me\\repo\\a.html', 'windows', 'win32')).toBeUndefined();
    expect(fileUrlFor('\\\\fileserver\\team\\a.html', 'windows', 'win32')).toBeUndefined();
    expect(fileUrlFor('docs\\a.html', 'windows', 'win32')).toBeUndefined();
    expect(fileUrlFor('a.html', 'windows', 'win32')).toBeUndefined();
    // The editor runs in WSL or over SSH, the server is a Windows program (or the other way round).
    expect(fileUrlFor('/home/me/repo/a.html', 'windows', 'linux')).toBeUndefined();
    expect(fileUrlFor('/mnt/wsl/shared/a.html', 'windows', 'linux')).toBeUndefined();
    expect(fileUrlFor('D:\\repo\\a.html', 'posix', 'win32')).toBeUndefined();
    expect(fileUrlFor(undefined, 'windows', 'win32')).toBeUndefined();
    expect(fileUrlFor('', 'posix', 'linux')).toBeUndefined();
  });

  it('links absolute POSIX files on macOS and Linux', () => {
    expect(fileUrlFor('/home/me/my repo/a.html', 'posix', 'linux')?.href).toBe('file:///home/me/my%20repo/a.html');
    expect(fileUrlFor('/Users/me/a.html', 'posix', 'darwin')?.href).toBe('file:///Users/me/a.html');
    expect(fileUrlFor('repo/a.html', 'posix', 'linux')).toBeUndefined();
  });

  it('VS Code in WSL with the Windows opencode: files on a Windows drive are linked by their Windows path, WSL\'s own files are not linked', () => {
    expect(fileUrlFor('/mnt/d/Courses/my repo/docs/xoe-etl-architecture.html', 'windows', 'linux')?.href).toBe('file:///D:/Courses/my%20repo/docs/xoe-etl-architecture.html');
    expect(fileUrlFor('/mnt/c/Users/me/a.html', 'windows', 'linux')?.href).toBe('file:///C:/Users/me/a.html');
    expect(fileUrlFor('/home/me/repo/docs/xoe-etl-architecture.html', 'windows', 'linux')).toBeUndefined();
    // A Linux opencode in WSL opens both by the path it was given.
    expect(fileUrlFor('/mnt/d/Courses/a.html', 'posix', 'linux')?.href).toBe('file:///mnt/d/Courses/a.html');
    expect(fileUrlFor('/home/me/repo/a.html', 'posix', 'linux')?.href).toBe('file:///home/me/repo/a.html');
  });

  it('recognises the Windows opencode started from Linux by the program\'s path', () => {
    expect(osOfExe('/mnt/c/Users/me/AppData/Roaming/npm/opencode', 'linux')).toBe('windows');
    expect(osOfExe('/mnt/c/Users/me/.bun/bin/opencode.exe', 'linux')).toBe('windows');
    expect(osOfExe('/home/me/tools/opencode.cmd', 'linux')).toBe('windows');
    expect(osOfExe('/home/me/.npm-global/bin/opencode', 'linux')).toBeUndefined();
    expect(osOfExe('/usr/local/bin/opencode', 'darwin')).toBeUndefined();
    // On Windows itself the program's path says nothing new.
    expect(osOfExe('C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd', 'win32')).toBeUndefined();
    expect(osOfExe(undefined, 'linux')).toBeUndefined();
  });

  it('tells the server\'s system from a path it reports', () => {
    expect(osOfPath('C:\\Users\\me')).toBe('windows');
    expect(osOfPath('d:/repo')).toBe('windows');
    expect(osOfPath('\\\\server\\share')).toBe('windows');
    expect(osOfPath('/home/me')).toBe('posix');
    expect(osOfPath('')).toBeUndefined();
    expect(osOfPath(undefined)).toBeUndefined();
  });
});

describe('attachments the server cannot open by path are sent as their content', () => {
  let dir: string;
  let file: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oh-fileref-'));
    file = path.join(dir, 'xoe-etl-architecture.html');
    await fs.writeFile(file, '<h1>one</h1>\n<p>two</p>\n<p>three</p>\n');
    await fs.writeFile(path.join(dir, 'p.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });
  afterAll(() => fs.rm(dir, { recursive: true, force: true }));

  // "A Windows server, a file it cannot link" on any CI system: the server's system is the opposite of this one.
  const other = process.platform === 'win32' ? 'posix' : 'windows';
  const mine = process.platform === 'win32' ? 'windows' : 'posix';

  it('OpenCode 1: a link when the server can open it, the content when it cannot', async () => {
    const att = { id: '1', kind: 'file' as const, name: 'docs/xoe-etl-architecture.html', mime: 'text/plain', path: file };
    expect((await toFilePartFor(att, mine)).url).toMatch(/^file:\/\/\/.*xoe-etl-architecture\.html$/);
    const sent = await toFilePartFor(att, other);
    expect(sent).toMatchObject({ type: 'file', mime: 'text/plain', filename: 'docs/xoe-etl-architecture.html' });
    expect(sent.url.startsWith('data:text/plain;base64,')).toBe(true);
    expect(text(sent.url)).toBe('<h1>one</h1>\n<p>two</p>\n<p>three</p>\n');
  });

  it('VS Code in WSL, Windows opencode: a file in the WSL folder goes out as its content, on both APIs', async () => {
    const att = { id: '1', kind: 'file' as const, name: 'docs/xoe-etl-architecture.html', mime: 'text/plain', path: file };
    const v1 = await toFilePartFor(att, 'windows', 'linux');
    expect(v1.url.startsWith('data:text/plain;base64,')).toBe(true);
    expect(text(v1.url)).toContain('<h1>one</h1>');
    expect(text((await toV2File(att, 'windows', 'linux')).uri)).toContain('<h1>one</h1>');
    // …and one on a Windows drive as a link the Windows server can open (nothing is read here).
    const onDrive = { ...att, path: '/mnt/d/work/docs/xoe-etl-architecture.html' };
    expect((await toFilePartFor(onDrive, 'windows', 'linux')).url).toBe('file:///D:/work/docs/xoe-etl-architecture.html');
    expect((await toV2File(onDrive, 'windows', 'linux')).uri).toBe('file:///D:/work/docs/xoe-etl-architecture.html');
  });

  it('OpenCode 1: selections, folders, images and missing files never become a broken link', async () => {
    const sel = await toFilePartFor({ id: '2', kind: 'selection', name: 'a.html:2-2', mime: 'text/plain', path: file, text: '<p>two</p>', range: { startLine: 2, endLine: 2 } }, other);
    expect(text(sel.url)).toBe('<p>two</p>');
    const folder = await toFilePartFor({ id: '3', kind: 'file', name: 'docs/', mime: 'application/x-directory', path: dir }, other);
    expect(folder.mime).toBe('text/plain');
    expect(text(folder.url).split('\n').sort()).toEqual(['p.png', 'xoe-etl-architecture.html']);
    const image = await toFilePartFor({ id: '4', kind: 'image', name: 'p.png', mime: 'image/png', path: path.join(dir, 'p.png') }, other);
    expect(image).toMatchObject({ mime: 'image/png', url: `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}` });
    const gone = await toFilePartFor({ id: '5', kind: 'file', name: 'gone.txt', mime: 'text/plain', path: path.join(dir, 'gone.txt') }, other);
    expect(text(gone.url)).toMatch(/could not read gone\.txt/);
    const nameOnly = await toFilePartFor({ id: '6', kind: 'file', name: 'loose.txt', mime: 'text/plain' }, mine);
    expect(nameOnly.url.startsWith('data:')).toBe(true);
    // Links never point at the extension's own working directory because a path was relative.
    const relative = await toFilePartFor({ id: '7', kind: 'file', name: 'rel.txt', mime: 'text/plain', path: 'rel.txt' }, mine);
    expect(relative.url.startsWith('data:')).toBe(true);
  });

  it('OpenCode 2: the same rule', async () => {
    const att = { id: '1', kind: 'file' as const, name: 'a.html', mime: 'text/plain', path: file };
    expect((await toV2File(att, mine)).uri).toMatch(/^file:\/\/\//);
    const sent = await toV2File(att, other);
    expect(sent.name).toBe('a.html');
    expect(text(sent.uri)).toContain('<h1>one</h1>');
    expect((await toV2File({ id: '2', kind: 'file', name: 'x', mime: 'text/plain' }, mine)).uri.startsWith('data:')).toBe(true);
  });
});

describe('withoutStack', () => {
  it('keeps what went wrong and drops the frames', () => {
    const raw =
      'TypeError: File URL path must be an absolute path at fileURLToPath (unknown) at <anonymous> (B:/~BUN/root/chunk-ds79dp30.js:1096:5453) at SessionPrompt.resolveUserPart (B:/~BUN/root/chunk-bkxknq2j.js:25:21757) at SessionPrompt.resolveUserPart (definition) (B:/~BUN/root/chunk-ds79dp30.js:1096:3236) at Server.listen (definition) (B:/~BUN/root/chunk-a07caw66.js:6:15579)';
    expect(withoutStack(raw)).toBe('TypeError: File URL path must be an absolute path');
    expect(withoutStack('Error: boom\n    at run (/srv/app.js:10:3)\n    at async main (/srv/app.js:2:1)')).toBe('Error: boom');
  });

  it('leaves ordinary sentences alone', () => {
    for (const m of ['The model is busy. Try again at 5 pm (UTC).', 'Look at the docs (see README)', 'Rate limit reached', 'The run failed at step (deploy)', '']) expect(withoutStack(m)).toBe(m);
  });
});
