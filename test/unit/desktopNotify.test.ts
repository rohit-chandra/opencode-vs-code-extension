import { describe, expect, it } from 'vitest';
import { WINDOWS_TOAST_SCRIPT, cleanNotifyText, desktopNotifyCommand, desktopUnavailable, encodePowerShell } from '../../src/core/desktopNotify';

const local = (platform: string) => ({ platform, remote: undefined, desktop: true });

describe('desktop notifications', () => {
  it('uses what each system has, and never puts the text in a command line', () => {
    const title = 'Fix "login" `$(rm -rf ~)`';
    const win = desktopNotifyCommand(local('win32'), title, 'npm test');
    expect(win?.file).toBe('powershell.exe');
    expect(win?.args.join(' ')).not.toContain('login');
    expect(win?.env?.OPENHUB_NOTIFY_TITLE).toBe(title);
    expect(Buffer.from(win!.args[win!.args.length - 1], 'base64').toString('utf16le')).toBe(WINDOWS_TOAST_SCRIPT);

    const mac = desktopNotifyCommand(local('darwin'), title, 'npm test');
    expect(mac?.file).toBe('osascript');
    expect(mac?.args.slice(-2)).toEqual([title, 'npm test']);
    expect(mac?.args.slice(0, -2).join(' ')).not.toContain('login');

    expect(desktopNotifyCommand(local('linux'), 'a', 'b')).toEqual({ file: 'notify-send', args: ['--app-name=OpenHub', 'a', 'b'] });
  });

  it('goes through Windows from WSL, and is off where the screen is on another machine', () => {
    const wsl = desktopNotifyCommand({ platform: 'linux', remote: 'wsl', desktop: true }, 'a', 'b');
    expect(wsl?.file).toBe('powershell.exe');
    expect(wsl?.env?.WSLENV).toContain('OPENHUB_NOTIFY_TITLE/u');
    expect(desktopNotifyCommand({ platform: 'linux', remote: 'ssh-remote', desktop: true }, 'a', 'b')).toBeUndefined();
    expect(desktopUnavailable({ platform: 'linux', remote: 'ssh-remote', desktop: true })).toMatch(/another machine/);
    expect(desktopUnavailable({ platform: 'linux', remote: undefined, desktop: false })).toMatch(/browser/);
  });

  it('cleans the text', () => {
    expect(cleanNotifyText('a\n\tb\u0007c', 50)).toBe('a b c');
    expect(cleanNotifyText('x'.repeat(30), 10)).toBe('xxxxxxxxx…');
    expect(encodePowerShell('ab')).toBe(Buffer.from('ab', 'utf16le').toString('base64'));
  });
});
