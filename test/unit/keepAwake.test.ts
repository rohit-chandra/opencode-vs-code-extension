import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { KeepAwake, awakeCommand, awakePlatform, windowsScript } from '../../src/core/keepAwake';
import { LONG_TURN_MS, awakeHours, awakeLabel, awakeMode, awakeWanted } from '../../src/shared/keepAwake';

describe('awakeWanted', () => {
  const now = 10 * LONG_TURN_MS;
  const idle = { busySince: undefined, agents: 0, commands: 0, now };
  it('never holds in the Never mode', () => {
    expect(awakeWanted('never', { ...idle, busySince: 0, agents: 3 })).toBe(false);
  });
  it('holds for agents, long replies and long commands in the default mode', () => {
    expect(awakeWanted('agents', idle)).toBe(false);
    expect(awakeWanted('agents', { ...idle, busySince: now - 1000 })).toBe(false);
    expect(awakeWanted('agents', { ...idle, busySince: now - 1000, agents: 2 })).toBe(true);
    expect(awakeWanted('agents', { ...idle, busySince: now - LONG_TURN_MS })).toBe(true);
    expect(awakeWanted('agents', { ...idle, commands: 1, commandSince: now - 1000 })).toBe(false);
    expect(awakeWanted('agents', { ...idle, commands: 1, commandSince: now - LONG_TURN_MS })).toBe(true);
  });
  it('holds for any reply or command in the Always mode', () => {
    expect(awakeWanted('always', { ...idle, busySince: now })).toBe(true);
    expect(awakeWanted('always', { ...idle, commands: 1, commandSince: now })).toBe(true);
    expect(awakeWanted('always', idle)).toBe(false);
  });
});

describe('settings', () => {
  it('fall back to the defaults', () => {
    expect(awakeMode('bogus')).toBe('agents');
    expect(awakeMode('never')).toBe('never');
    expect(awakeHours(undefined)).toBe(3);
    expect(awakeHours(8)).toBe(8);
    expect(awakeHours(-1)).toBe(3);
  });
  it('labels the work', () => {
    expect(awakeLabel({ agents: 3, commands: 0 })).toBe('Awake · 3 agents');
    expect(awakeLabel({ agents: 0, commands: 1 })).toBe('Awake · command running');
  });
});

describe('platform tools', () => {
  it('picks the platform, WSL included', () => {
    expect(awakePlatform('darwin', '25.0', {})).toBe('mac');
    expect(awakePlatform('win32', '10.0', {})).toBe('windows');
    expect(awakePlatform('linux', '6.6.87.2-microsoft-standard-WSL2', {})).toBe('wsl');
    expect(awakePlatform('linux', '6.8.0-generic', {})).toBe('linux');
    expect(awakePlatform('freebsd', '14', {})).toBeUndefined();
  });
  it('builds commands that end when their input closes', () => {
    expect(awakeCommand('mac', false)).toEqual({ file: 'caffeinate', args: ['-i', 'cat'] });
    expect(awakeCommand('mac', true).args[0]).toBe('-di');
    expect(awakeCommand('linux', false).args).toContain('cat');
    expect(awakeCommand('wsl', false).file).toBe('powershell.exe');
    expect(windowsScript(false)).toContain('0x80000001');
    expect(windowsScript(true)).toContain('0x80000003');
    expect(windowsScript(false)).toContain('ReadToEnd');
  });
});

function fakeChild(): ChildProcessWithoutNullStreams & { ended: boolean } {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams & { ended: boolean };
  const stdin = new PassThrough();
  Object.assign(child, { stdin, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, ended: false, kill: () => true });
  stdin.on('finish', () => (child.ended = true));
  return child;
}

describe('KeepAwake', () => {
  const log = { info: () => undefined, warn: () => undefined };
  it('starts the tool once, and ends it by closing its input', async () => {
    const started: string[][] = [];
    const children: ReturnType<typeof fakeChild>[] = [];
    const awake = new KeepAwake(log, 'linux', (file, args) => {
      started.push([file, ...args]);
      const c = fakeChild();
      children.push(c);
      return c;
    });
    expect(await awake.hold(false)).toBe(true);
    expect(await awake.hold(false)).toBe(true);
    expect(started).toHaveLength(1);
    expect(awake.holding).toBe(true);
    awake.release();
    await new Promise((r) => setTimeout(r, 10));
    expect(children[0].ended).toBe(true);
    expect(awake.holding).toBe(false);
  });
  it('reports a tool that is missing', async () => {
    const awake = new KeepAwake(log, 'mac', () => {
      const c = fakeChild();
      setTimeout(() => c.emit('error', new Error('spawn caffeinate ENOENT')), 5);
      return c;
    });
    expect(await awake.hold(false)).toBe(false);
    expect(awake.holding).toBe(false);
  });
  it('does nothing where no tool exists', async () => {
    const awake = new KeepAwake(log, undefined);
    expect(awake.supported).toBe(false);
    expect(await awake.hold(false)).toBe(false);
  });
});
