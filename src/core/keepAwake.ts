import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCapture } from './process';

/**
 * Keeps the computer from going to sleep while agents work, with the operating system's own
 * tool: `caffeinate` on macOS, `systemd-inhibit` on Linux, `SetThreadExecutionState` through
 * PowerShell on Windows (and on Windows from WSL, where the Linux side cannot put Windows to
 * sleep or keep it awake). Each tool holds the computer awake for as long as a small process
 * runs; that process ends when its input closes, so it never outlives the extension.
 */
export type AwakePlatform = 'mac' | 'linux' | 'windows' | 'wsl';

export function awakePlatform(platform: NodeJS.Platform = process.platform, release: string = os.release(), env: NodeJS.ProcessEnv = process.env): AwakePlatform | undefined {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return /microsoft|wsl/i.test(release) || env.WSL_DISTRO_NAME ? 'wsl' : 'linux';
  return undefined;
}

/** PowerShell that holds the computer awake (and the screen on, with `screen`) until its input closes. */
export function windowsScript(screen: boolean): string {
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED (| ES_DISPLAY_REQUIRED)
  const flags = screen ? '0x80000003' : '0x80000001';
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Namespace OpenHub -Name Power -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
    `[void][OpenHub.Power]::SetThreadExecutionState([uint32]${flags})`,
    "Write-Output 'holding'",
    '[void][Console]::In.ReadToEnd()',
    '[void][OpenHub.Power]::SetThreadExecutionState([uint32]0x80000000)',
  ].join('; ');
}

/** The command that holds the computer awake on this platform. */
export function awakeCommand(p: AwakePlatform, screen: boolean): { file: string; args: string[] } {
  switch (p) {
    case 'mac':
      // `cat` ends when its input closes; caffeinate holds the computer awake while it runs.
      return { file: 'caffeinate', args: [screen ? '-di' : '-i', 'cat'] };
    case 'linux':
      return { file: 'systemd-inhibit', args: [`--what=${screen ? 'idle:sleep' : 'sleep'}`, '--who=OpenHub', '--why=Agents are working', '--mode=block', 'cat'] };
    case 'windows':
    case 'wsl':
      return { file: p === 'wsl' ? 'powershell.exe' : 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', windowsScript(screen)] };
  }
}

/** Whether the computer runs on battery now; undefined when that cannot be told (a desktop, a remote machine). */
export async function onBattery(p: AwakePlatform | undefined): Promise<boolean | undefined> {
  try {
    if (p === 'mac') {
      const { stdout } = await runCapture('pmset', ['-g', 'batt'], { timeoutMs: 5000 });
      if (/AC Power/i.test(stdout)) return false;
      if (/Battery Power/i.test(stdout)) return true;
      return undefined;
    }
    if (p === 'linux') {
      const dir = '/sys/class/power_supply';
      let mains: boolean | undefined;
      for (const name of await fs.readdir(dir)) {
        const type = (await fs.readFile(path.join(dir, name, 'type'), 'utf8').catch(() => '')).trim();
        if (type !== 'Mains') continue;
        const online = (await fs.readFile(path.join(dir, name, 'online'), 'utf8').catch(() => '')).trim();
        if (online === '1') return false;
        mains = false;
      }
      return mains === false ? true : undefined;
    }
    if (p === 'windows' || p === 'wsl') {
      const { stdout } = await runCapture(p === 'wsl' ? 'powershell.exe' : 'powershell', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_Battery | Select-Object -First 1).BatteryStatus'], { timeoutMs: 8000 });
      const status = Number(stdout.trim());
      if (!stdout.trim() || !Number.isFinite(status)) return undefined;
      // 2: on mains power. Others (1 discharging, 4/5 low/critical, …) are on battery.
      return status !== 2;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface AwakeLog {
  info(message: string): void;
  warn(message: string): void;
}

/** One hold at a time: `hold` starts the platform's tool, `release` ends it. */
export class KeepAwake {
  private child: ChildProcessWithoutNullStreams | undefined;
  private screen = false;
  constructor(
    private readonly log: AwakeLog,
    /** Passed explicitly: undefined means no tool (not "this machine's"). */
    private readonly platform: AwakePlatform | undefined,
    private readonly start: (file: string, args: string[]) => ChildProcessWithoutNullStreams = (file, args) => spawn(file, args, { windowsHide: true, stdio: 'pipe' }),
  ) {}

  get platformId(): AwakePlatform | undefined {
    return this.platform;
  }

  get supported(): boolean {
    return this.platform !== undefined;
  }

  get holding(): boolean {
    return !!this.child;
  }

  /** Hold the computer awake. Resolves false when the platform's tool could not be started. */
  async hold(screen: boolean): Promise<boolean> {
    if (this.child && this.screen === screen) return true;
    this.release();
    if (!this.platform) return false;
    const { file, args } = awakeCommand(this.platform, screen);
    return new Promise((resolve) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.start(file, args);
      } catch (err) {
        this.log.warn(`Keep awake: could not start ${file}: ${(err as Error).message}`);
        resolve(false);
        return;
      }
      this.child = child;
      this.screen = screen;
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      child.once('error', (err) => {
        this.log.warn(`Keep awake: ${file} did not start: ${err.message}`);
        if (this.child === child) this.child = undefined;
        settle(false);
      });
      child.once('exit', (code) => {
        if (this.child === child) this.child = undefined;
        if (!settled) this.log.warn(`Keep awake: ${file} ended at once (code ${code ?? '?'})${stderr.trim() ? `: ${stderr.trim().slice(-200)}` : ''}`);
        settle(false);
      });
      // A tool that is still running after a moment holds the computer awake.
      const check = setTimeout(() => {
        if (this.child === child) {
          this.log.info(`Keep awake: holding (${file}${screen ? ', screen on' : ''}).`);
          settle(true);
        }
      }, 400);
      check.unref?.();
    });
  }

  release(): void {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.log.info('Keep awake: released.');
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    const kill = setTimeout(() => {
      if (child.exitCode === null) child.kill();
    }, 1500);
    kill.unref?.();
  }
}
