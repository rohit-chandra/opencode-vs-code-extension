import { describe, expect, it } from 'vitest';
import { droppedName, droppedPath, wslMountRoot } from '../../src/core/dropPaths';

const wsl = { platform: 'linux', wslDistro: 'Ubuntu', wslRoot: '/mnt/' };
const linux = { platform: 'linux' };
const mac = { platform: 'darwin' };
const windows = { platform: 'win32' };

describe('droppedPath: what a drop on the chat names, as a path the extension can read', () => {
  it('a window in WSL: files of VS Code\'s Explorer arrive as vscode-remote URIs and as paths', () => {
    expect(droppedPath('vscode-remote://wsl%2Bubuntu/home/me/app/src/a%20b.ts', wsl)).toBe('/home/me/app/src/a b.ts');
    expect(droppedPath('vscode-remote://wsl+Ubuntu/home/me/app/a.ts', wsl)).toBe('/home/me/app/a.ts');
    expect(droppedPath('/home/me/app/a.ts', wsl)).toBe('/home/me/app/a.ts');
    expect(droppedPath('file:///home/me/app/a%23b.ts', wsl)).toBe('/home/me/app/a#b.ts');
  });

  it('a window in WSL: a file of the Windows side is read through the drive mount', () => {
    expect(droppedPath('C:\\Users\\me\\Pictures\\shot 1.png', wsl)).toBe('/mnt/c/Users/me/Pictures/shot 1.png');
    expect(droppedPath('file:///C:/Users/me/Pictures/shot%201.png', wsl)).toBe('/mnt/c/Users/me/Pictures/shot 1.png');
    expect(droppedPath('file:///d%3A/data/x.csv', wsl)).toBe('/mnt/d/data/x.csv');
    expect(droppedPath('D:/data/x.csv', { ...wsl, wslRoot: '/win/' })).toBe('/win/d/data/x.csv');
    expect(droppedPath('C:\\', wsl)).toBe('/mnt/c/');
  });

  it('a window in WSL: a WSL file named the way Windows sees it', () => {
    expect(droppedPath('\\\\wsl.localhost\\Ubuntu\\home\\me\\a.ts', wsl)).toBe('/home/me/a.ts');
    expect(droppedPath('\\\\wsl$\\ubuntu\\home\\me\\a.ts', wsl)).toBe('/home/me/a.ts');
    expect(droppedPath('file://wsl.localhost/Ubuntu/home/me/a%20b.ts', wsl)).toBe('/home/me/a b.ts');
    expect(droppedPath('file://wsl%24/Ubuntu/home/me/a.ts', wsl)).toBe('/home/me/a.ts');
    // Another distribution's files are not this one's.
    expect(droppedPath('\\\\wsl.localhost\\Debian\\home\\me\\a.ts', wsl)).toBeUndefined();
  });

  it('Linux that is not WSL, and macOS: a Windows path cannot be read, so the content has to do', () => {
    for (const host of [linux, mac]) {
      expect(droppedPath('C:\\Users\\me\\a.png', host)).toBeUndefined();
      expect(droppedPath('file:///C:/Users/me/a.png', host)).toBeUndefined();
      expect(droppedPath('\\\\wsl.localhost\\Ubuntu\\home\\me\\a.ts', host)).toBeUndefined();
      expect(droppedPath('\\\\server\\share\\a.ts', host)).toBeUndefined();
      expect(droppedPath('file:///home/me/a.ts', host)).toBe('/home/me/a.ts');
      expect(droppedPath('vscode-remote://ssh-remote%2Bbox/srv/app/a.ts', host)).toBe('/srv/app/a.ts');
    }
    // A file name with a colon is a file name.
    expect(droppedPath('/home/me/c:/notes.txt', linux)).toBe('/home/me/c:/notes.txt');
  });

  it('Windows: drives, shares and WSL files are all paths Windows reads itself', () => {
    expect(droppedPath('file:///c%3A/Users/me/a%20b.ts', windows)).toBe('c:\\Users\\me\\a b.ts');
    expect(droppedPath('C:\\Users\\me\\a.ts', windows)).toBe('C:\\Users\\me\\a.ts');
    expect(droppedPath('file://wsl.localhost/Ubuntu/home/me/a.ts', windows)).toBe('\\\\wsl.localhost\\Ubuntu\\home\\me\\a.ts');
    expect(droppedPath('\\\\wsl$\\Ubuntu\\home\\me\\a.ts', windows)).toBe('\\\\wsl$\\Ubuntu\\home\\me\\a.ts');
    expect(droppedPath('file://server/share/a.ts', windows)).toBe('\\\\server\\share\\a.ts');
    expect(droppedPath('vscode-remote://ssh-remote%2Bwinbox/c%3A/work/a.ts', windows)).toBe('c:\\work\\a.ts');
    expect(droppedPath('vscode-remote://wsl%2Bubuntu/C%3A/a/proj%20dir/hello.txt', windows)).toBe('C:\\a\\proj dir\\hello.txt');
  });

  it('what is not a file is not a path', () => {
    expect(droppedPath('https://example.com/a.png', wsl)).toBeUndefined();
    expect(droppedPath('untitled://Untitled-1', wsl)).toBeUndefined();
    expect(droppedPath('  ', wsl)).toBeUndefined();
  });
});

describe('droppedName', () => {
  it('is the last part, whoever wrote the path', () => {
    expect(droppedName('C:\\Users\\me\\shot 1.png')).toBe('shot 1.png');
    expect(droppedName('file:///C:/Users/me/shot%201.png')).toBe('shot 1.png');
    expect(droppedName('vscode-remote://wsl%2Bubuntu/home/me/app/')).toBe('app');
    expect(droppedName('/home/me/a.ts')).toBe('a.ts');
  });
});

describe('wslMountRoot', () => {
  it('is /mnt/ unless /etc/wsl.conf moves it', () => {
    expect(wslMountRoot(undefined)).toBe('/mnt/');
    expect(wslMountRoot('[boot]\nsystemd=true\n')).toBe('/mnt/');
    expect(wslMountRoot('[automount]\nenabled = true\nroot = /win\noptions = "metadata"\n[network]\nroot = /no\n')).toBe('/win/');
    expect(wslMountRoot('[automount]\r\nroot="/"\r\n')).toBe('/');
  });
});
