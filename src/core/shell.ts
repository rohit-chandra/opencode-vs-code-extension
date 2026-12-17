import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { logFileName } from '../shared/shell';

/** Logs of `!` commands live in this folder of the project, which ignores itself in git. */
export const SHELL_LOG_DIR = path.join('.openhub', 'shell');
/** Logs older than this are removed when the next command runs. */
export const SHELL_LOG_DAYS = 7;
/** Output kept in memory per command; the log on disk has all of it. */
const MAX_KEPT_CHARS = 4_000_000;

export interface ShellHandle {
  /** Resolves when the command has ended. */
  done: Promise<{ code: number | null; stopped: boolean; output: string; logPath?: string }>;
  stop(): void;
}

export interface ShellOptions {
  command: string;
  cwd: string;
  /** The user's shell (VS Code's default terminal shell); the platform's own when undefined. */
  shell?: string;
  env?: NodeJS.ProcessEnv;
  /** Called with the output so far, at most every `everyMs`. */
  onOutput(output: string): void;
  everyMs?: number;
  /** Where to save the full output; the project folder when undefined. */
  logDir?: string;
}

/**
 * Run a command the user typed after `!`, in their shell, in the project folder. Its output
 * (stdout and stderr, interleaved as they come) goes to a log file in `.openhub/shell/` and to
 * `onOutput`. Nothing is sent anywhere else.
 */
export function runShell(options: ShellOptions): ShellHandle {
  const windows = process.platform === 'win32';
  const logDir = options.logDir ?? path.join(options.cwd, SHELL_LOG_DIR);
  let output = '';
  let cut = false;
  let stopped = false;
  let pending: NodeJS.Timeout | undefined;
  const every = options.everyMs ?? 150;
  const tell = () => {
    pending = undefined;
    options.onOutput(output);
  };
  const logReady = prepareLogDir(logDir).then(
    () => path.join(logDir, logFileName(options.command, new Date())),
    () => undefined,
  );
  let log: Promise<fs.FileHandle | undefined> = logReady.then((p) => (p ? fs.open(p, 'w').catch(() => undefined) : undefined));
  const write = (text: string) => {
    log = log.then(async (h) => {
      await h?.write(text).catch(() => undefined);
      return h;
    });
  };

  const child: ChildProcess = spawn(options.command, {
    cwd: options.cwd,
    env: { ...(options.env ?? process.env), FORCE_COLOR: '0', NO_COLOR: '1' },
    shell: options.shell || true,
    windowsHide: true,
    // Its own process group, so Stop ends what the command started too (test runners, servers).
    detached: !windows,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const take = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    write(text);
    if (output.length < MAX_KEPT_CHARS) output += text;
    else if (!cut) {
      cut = true;
      output += '\n… (the rest is in the log file)\n';
    }
    if (!pending) pending = setTimeout(tell, every);
  };
  child.stdout?.on('data', take);
  child.stderr?.on('data', take);

  const done = new Promise<{ code: number | null; stopped: boolean; output: string; logPath?: string }>((resolve) => {
    const finish = async (code: number | null, error?: Error) => {
      if (pending) clearTimeout(pending);
      if (error) {
        const text = `${error.message}\n`;
        write(text);
        output += text;
      }
      const handle = await log;
      await handle?.close().catch(() => undefined);
      const logPath = handle ? await logReady : undefined;
      resolve({ code, stopped, output, logPath });
    };
    child.once('error', (err) => void finish(null, err));
    child.once('close', (code) => void finish(code));
  });

  return {
    done,
    stop: () => {
      if (child.exitCode !== null || child.pid === undefined) return;
      stopped = true;
      if (windows) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => child.kill());
        return;
      }
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      setTimeout(() => {
        if (child.exitCode !== null || child.pid === undefined) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }, 2000).unref();
    },
  };
}

/** Make the log folder, keep it out of git, and take away logs older than `SHELL_LOG_DAYS`. */
async function prepareLogDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  const root = path.dirname(dir);
  // `.openhub/.gitignore` with `*` ignores the folder itself, without touching the project's own .gitignore.
  await fs.writeFile(path.join(root, '.gitignore'), '# Written by OpenHub: logs of commands run from the chat.\n*\n', { flag: 'wx' }).catch(() => undefined);
  const cutoff = Date.now() - SHELL_LOG_DAYS * 24 * 3600_000;
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith('.log')) continue;
    const file = path.join(dir, name);
    const st = await fs.stat(file).catch(() => undefined);
    if (st && st.mtimeMs < cutoff) await fs.unlink(file).catch(() => undefined);
  }
}
