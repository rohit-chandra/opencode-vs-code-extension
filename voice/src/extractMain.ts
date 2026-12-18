// Child process: unpacks a model's .tar.bz2 into a folder. Run with
//   <node or Electron-as-node> extract.js <archive> <destFolder>
// Decompressing 460 MB of bzip2 takes a minute or two, so it never runs on the extension host's
// thread. The system `tar` is tried first (fast, native); when it is missing or cannot do bzip2,
// a JavaScript bzip2 decoder does the job. Exit code 0 = done; the last stderr line says why not.

import { spawn } from 'node:child_process';
import { createReadStream, rmSync, mkdirSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { TarExtractor } from './tar';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const unbzip2 = require('unbzip2-stream') as () => NodeJS.ReadWriteStream;

function systemTar(archive: string, dest: string): Promise<boolean> {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn('tar', ['-xjf', archive, '-C', dest, '--strip-components=1'], { stdio: 'ignore', windowsHide: true });
    } catch {
      return resolve(false);
    }
    p.on('error', () => resolve(false));
    p.on('exit', (code) => resolve(code === 0));
  });
}

async function main(): Promise<void> {
  const [archive, dest] = process.argv.slice(2);
  if (!archive || !dest) throw new Error('usage: extract <archive> <dest>');
  mkdirSync(dest, { recursive: true });
  // Not on Windows: the `tar` found there may be Git's GNU tar, which reads "C:\..." as a remote host.
  if (process.platform !== 'win32' && process.env.OPENHUB_VOICE_EXTRACT !== 'js' && (await systemTar(archive, dest))) return;
  rmSync(dest, { recursive: true, force: true });
  await pipeline(createReadStream(archive, { highWaterMark: 1 << 20 }), unbzip2(), new TarExtractor(dest, 1));
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
