#!/usr/bin/env node
// Runs the integration suite inside a real VS Code (or VSCodium) instance.
//   VSCODE_BIN      path to an existing VS Code/VSCodium executable (optional)
//   VSCODE_VERSION  version to download when VSCODE_BIN is not set, e.g. 1.98.2 (default: stable)
//   OPENCODE_BIN    path to the opencode CLI (optional; chat tests are skipped without it)
//   EXTENSION_PATH  folder of the extension to load (default: this repository). Point it at
//                   an unpacked .vsix to test the packaged artifact.
// On Linux without a display, run under xvfb:  xvfb-run -a npm run test:integration
import { runTests } from '@vscode/test-electron';
import { build } from 'esbuild';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockLlm } from '../fixtures/mock-llm.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const out = path.join(root, 'out', 'integration');

await build({
  entryPoints: [path.join(root, 'test/integration/suite/index.ts')],
  outfile: path.join(out, 'index.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode', 'mocha'],
  sourcemap: 'inline',
  logLevel: 'warning',
});

const findOnPath = (name) => {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const ext of process.platform === 'win32' ? ['.cmd', '.exe', ''] : ['']) {
      const p = path.join(dir, name + ext);
      if (dir && existsSync(p)) return p;
    }
  }
  return undefined;
};
const opencodeBin = process.env.OPENCODE_BIN || findOnPath('opencode');

const mock = createMockLlm();
const port = await mock.listen();

// A throw-away workspace wired to the mock model, plus isolated opencode data and VS Code profile.
// macOS keeps temp files under a long /var/folders/… path, and VS Code's IPC socket inside the
// profile folder must stay under about 100 characters.
const tmp = mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'ochub-vscode-'));
const workspace = path.join(tmp, 'workspace');
mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
writeFileSync(path.join(workspace, 'hello.txt'), 'the secret word is pineapple\nsecond line\n');
writeFileSync(
  path.join(workspace, 'opencode.json'),
  JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    model: 'mock/mock-small',
    small_model: 'mock/mock-small',
    autoupdate: false,
    share: 'disabled',
    // No snapshots (opencode's own undo history). At its first start opencode installs ~1,000 package
    // files into .opencode/node_modules in the background; a snapshot taken while that runs can keep
    // the next turn waiting for over a minute on a CI runner. These tests are about OpenHub inside VS
    // Code; opencode's snapshots and rewind are covered by the e2e suites.
    snapshot: false,
    provider: { mock: { npm: '@ai-sdk/openai-compatible', name: 'Mock Provider', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-mock' }, models: { 'mock-small': { name: 'Mock Small' }, 'mock-large': { name: 'Mock Large' } } } },
    // In the config, not as `.opencode/command/greet.md`: a `.opencode` folder makes opencode install
    // its packages into the workspace as well, at the same time as into its own config folder.
    command: { greet: { description: 'Greet someone', template: 'Say hello to $ARGUMENTS' } },
    mcp: { mockmcp: { type: 'local', command: [process.execPath, path.join(root, 'test/fixtures/mock-mcp.mjs')], enabled: true } },
  }),
);
writeFileSync(
  path.join(workspace, '.vscode', 'settings.json'),
  JSON.stringify({
    'opencodeHub.opencode.path': opencodeBin ?? '/nonexistent/opencode',
    'opencodeHub.claudeCode.path': '/nonexistent/claude',
    'opencodeHub.codex.path': '/nonexistent/codex',
    'security.workspace.trust.enabled': false,
  }),
);
try {
  execFileSync('git', ['init', '-q'], { cwd: workspace });
} catch {
  /* git is optional */
}

const env = {
  OCHUB_TEST_MOCK_PORT: String(port),
  OCHUB_TEST_HAS_OPENCODE: opencodeBin ? '1' : '',
  XDG_DATA_HOME: path.join(tmp, 'xdg', 'data'),
  XDG_CONFIG_HOME: path.join(tmp, 'xdg', 'config'),
  XDG_CACHE_HOME: path.join(tmp, 'xdg', 'cache'),
  XDG_STATE_HOME: path.join(tmp, 'xdg', 'state'),
  OPENCODE_DISABLE_AUTOUPDATE: '1',
};
await warmOpencode();

// Keep host credentials and agent-session variables away from the editor under test.
for (const k of Object.keys(process.env)) if (/^(AWS_|ANTHROPIC_|OPENAI_|GITHUB_TOKEN|GH_TOKEN|CLAUDE)/.test(k)) delete process.env[k];

const launchArgs = [workspace, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--user-data-dir', path.join(tmp, 'user-data'), '--extensions-dir', path.join(tmp, 'extensions')];
if (process.platform === 'linux') launchArgs.push('--no-sandbox', '--disable-gpu-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');

if (process.env.VSCODE_EXTRA_ARGS) launchArgs.push(...process.env.VSCODE_EXTRA_ARGS.split(' ').filter(Boolean));

let code = 0;
try {
  await runTests({
    vscodeExecutablePath: process.env.VSCODE_BIN || undefined,
    version: process.env.VSCODE_BIN ? undefined : process.env.VSCODE_VERSION || 'stable',
    // OpenHub, and a stand-in for the Voice add-on that starts only when its command runs.
    extensionDevelopmentPath: [process.env.EXTENSION_PATH ? path.resolve(process.env.EXTENSION_PATH) : root, path.join(root, 'test/fixtures/lazy-voice')],
    extensionTestsPath: process.env.OCHUB_TESTS_PATH || path.join(out, 'index.js'),
    extensionTestsEnv: env,
    launchArgs,
  });
} catch (err) {
  console.error(String(err?.message ?? err));
  code = 1;
  // Show what OpenHub and the mock model saw, so a failure on a CI runner can be understood.
  try {
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
    for (const f of walk(path.join(tmp, 'user-data', 'logs')).filter((f) => /OpenHub/i.test(path.basename(f)))) {
      console.error(`--- ${path.basename(f)} (last 150 lines)`);
      console.error(readFileSync(f, 'utf8').split('\n').slice(-150).join('\n'));
    }
    // opencode's own log (OpenCode 1 writes one file per start), to see what a stuck turn waits for.
    const ocLogs = path.join(env.XDG_DATA_HOME, 'opencode', 'log');
    if (existsSync(ocLogs)) {
      const newest = readdirSync(ocLogs).filter((n) => n.endsWith('.log')).sort().slice(-2);
      for (const n of newest) {
        console.error(`--- opencode ${n} (last 120 lines)`);
        console.error(readFileSync(path.join(ocLogs, n), 'utf8').split('\n').slice(-120).join('\n'));
      }
    }
    console.error(`--- mock model: last requests`);
    for (const r of (mock.log ?? []).slice(-8)) console.error(JSON.stringify(r).slice(0, 600));
  } catch (e) {
    console.error(`(could not read the logs: ${e?.message ?? e})`);
  }
} finally {
  await mock.close();
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* temp dir */
  }
}
process.exit(code);

/**
 * opencode installs its packages (some 3,600 files) into its config folder the first time it starts
 * with a fresh one, and while that runs it can stop answering for 30 s or more on a CI runner: the
 * test then times out on whatever it asked at that moment (a turn, an MCP switch). Start it once
 * here, in an empty folder with the test's own data folders, and wait for the install to finish,
 * so the opencode OpenHub starts finds everything in place. Best effort: the tests run either way.
 */
async function warmOpencode() {
  if (!opencodeBin) return;
  const dir = path.join(tmp, 'warm');
  mkdirSync(dir, { recursive: true });
  const configDir = path.join(env.XDG_CONFIG_HOME, 'opencode');
  const count = (d) => {
    try {
      return readdirSync(d, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).length;
    } catch {
      return 0;
    }
  };
  const started = Date.now();
  const child = spawn(opencodeBin, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: dir, env: { ...process.env, ...env }, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const url = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('no address after 60 s')), 60_000);
      const read = (b) => {
        out += b;
        const m = /listening on (http:\/\/[^\s]+)/.exec(out);
        if (!m) return;
        clearTimeout(timer);
        resolve(m[1]);
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.on('exit', () => reject(new Error('exited')));
    });
    await fetch(`${url}/config?directory=${encodeURIComponent(dir)}`, { signal: AbortSignal.timeout(60_000) }).catch(() => undefined);
    // Done when npm has written its lock file (it does that last) and opencode answers quickly again.
    const done = () => existsSync(path.join(configDir, 'package-lock.json')) && existsSync(path.join(configDir, 'node_modules', '@opencode-ai', 'plugin', 'package.json'));
    while (Date.now() - started < 240_000 && !done()) await new Promise((r) => setTimeout(r, 1000));
    let quick = 0;
    while (Date.now() - started < 300_000 && quick < 2) {
      const t = Date.now();
      const ok = await fetch(`${url}/mcp?directory=${encodeURIComponent(dir)}`, { signal: AbortSignal.timeout(60_000) }).then((r) => r.ok, () => false);
      quick = ok && Date.now() - t < 1000 ? quick + 1 : 0;
      if (quick < 2) await new Promise((r) => setTimeout(r, 1000));
    }
    const last = count(configDir);
    console.log(`opencode warmed up in ${Math.round((Date.now() - started) / 1000)} s (${last} files in its config folder, ${done() ? 'install finished' : 'install NOT finished'})`);
  } catch (err) {
    console.log(`opencode warm-up skipped: ${err?.message ?? err}`);
  } finally {
    child.kill();
  }
}
