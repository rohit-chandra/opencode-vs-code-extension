#!/usr/bin/env node
// Builds one platform-specific VSIX of OpenHub Voice:
//
//   node voice/scripts/package.mjs --target linux-x64 [--out voice/out]
//
// Targets: win32-x64 win32-arm64 darwin-x64 darwin-arm64 linux-x64 linux-arm64.
// Each VSIX carries only its own platform's native libraries:
//   native/sherpa-onnx-node            the JavaScript wrapper (no binaries)
//   native/sherpa-onnx-<plat>-<arch>   sherpa-onnx.node + onnxruntime for that platform
//   native/node-cpal                   microphone capture, with only that platform's binary
//                                      (none for win32-arm64: capture uses Windows' waveIn there)
// The packages come from the npm registry with `npm pack` at the exact versions in
// voice/package.json, so one Linux runner can build all six. VOICE_NPM_CACHE may point at a
// folder of already downloaded .tgz files (named as `npm pack` names them).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const voice = path.resolve(here, '..');
const repo = path.resolve(voice, '..');
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const TARGETS = {
  'win32-x64': { sherpa: 'win-x64', cpal: 'win32-x64' },
  'win32-arm64': { sherpa: 'win-arm64', cpal: null },
  'darwin-x64': { sherpa: 'darwin-x64', cpal: 'darwin-x64' },
  'darwin-arm64': { sherpa: 'darwin-arm64', cpal: 'darwin-arm64' },
  'linux-x64': { sherpa: 'linux-x64', cpal: 'linux-x64' },
  'linux-arm64': { sherpa: 'linux-arm64', cpal: 'linux-arm64' },
};
const target = arg('target');
if (!TARGETS[target]) {
  console.error(`--target must be one of ${Object.keys(TARGETS).join(', ')}`);
  process.exit(2);
}
const out = path.resolve(arg('out', path.join(voice, 'out')));
const pkg = JSON.parse(readFileSync(path.join(voice, 'package.json'), 'utf8'));
const deps = pkg.dependencies;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const cache = path.resolve(process.env.VOICE_NPM_CACHE ?? path.join(voice, '.stage', 'npm'));
mkdirSync(cache, { recursive: true });
/** The .tgz of name@version, from the cache or `npm pack`. */
function tarball(name, version) {
  const file = path.join(cache, `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`);
  if (!existsSync(file)) execFileSync(npm, ['pack', `${name}@${version}`, '--pack-destination', cache, '--silent'], { stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  if (!existsSync(file)) throw new Error(`npm pack did not produce ${file}`);
  return file;
}
function unpack(tgz, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', dest, '--strip-components=1']);
}

// 1. Bundle.
execFileSync(process.execPath, [path.join(here, 'build.mjs'), '--production'], { stdio: 'inherit' });

// 2. Stage.
const stage = path.join(voice, '.stage', target);
rmSync(stage, { recursive: true, force: true });
mkdirSync(path.join(stage, 'native'), { recursive: true });
for (const f of ['README.md', 'CHANGELOG.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt']) cpSync(path.join(voice, f), path.join(stage, f));
cpSync(path.join(voice, 'media', 'icon.png'), path.join(stage, 'media', 'icon.png'));
cpSync(path.join(voice, 'dist'), path.join(stage, 'dist'), { recursive: true, filter: (s) => !s.endsWith('.map') });
const manifest = { ...pkg };
delete manifest.dependencies;
writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(path.join(stage, '.vscodeignore'), '.vscodeignore\n');

const t = TARGETS[target];
const sherpaJs = path.join(stage, 'native', 'sherpa-onnx-node');
unpack(tarball('sherpa-onnx-node', deps['sherpa-onnx-node']), sherpaJs);
const sherpaBin = path.join(stage, 'native', `sherpa-onnx-${t.sherpa}`);
unpack(tarball(`sherpa-onnx-${t.sherpa}`, deps['sherpa-onnx-node']), sherpaBin);
if (t.cpal) {
  const cpal = path.join(stage, 'native', 'node-cpal');
  unpack(tarball('node-cpal', deps['node-cpal']), cpal);
  // Only this platform's default (ALSA / CoreAudio / WASAPI) binary; no JACK, PipeWire, PulseAudio or ASIO variants.
  for (const d of readdirSync(path.join(cpal, 'bin'))) if (d !== t.cpal) rmSync(path.join(cpal, 'bin', d), { recursive: true, force: true });
  for (const d of ['examples', 'docs']) rmSync(path.join(cpal, d), { recursive: true, force: true });
  for (const f of readdirSync(cpal)) if (/^backend-|\.d\.ts$/.test(f)) rmSync(path.join(cpal, f));
}
for (const d of readdirSync(path.join(stage, 'native'))) for (const f of readdirSync(path.join(stage, 'native', d))) if (f.endsWith('.d.ts') || f === 'README.md') rmSync(path.join(stage, 'native', d, f), { force: true });

// 3. Package.
mkdirSync(out, { recursive: true });
const vsix = path.join(out, `openhub-voice-${target}-${pkg.version}.vsix`);
const vsce = path.join(repo, 'node_modules', '@vscode', 'vsce', 'vsce');
execFileSync(process.execPath, [vsce, 'package', '--no-dependencies', '--target', target, '-o', vsix], { cwd: stage, stdio: 'inherit' });
console.log(`${path.relative(process.cwd(), vsix)}  ${(statSync(vsix).size / 1e6).toFixed(1)} MB`);
