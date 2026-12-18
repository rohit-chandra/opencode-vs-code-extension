#!/usr/bin/env node
// Bundles OpenHub Voice into voice/dist: the extension, the engine child process, its recogniser
// thread and the archive unpacker. The native modules (sherpa-onnx-node, node-cpal) stay outside
// the bundle: they are loaded from voice/native in a VSIX (scripts/package.mjs puts them there)
// or from voice/node_modules in development.
import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const voice = path.join(here, '..');
const production = process.argv.includes('--production');
rmSync(path.join(voice, 'dist'), { recursive: true, force: true });

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  // VS Code 1.98 runs extensions on Node 20.
  target: 'node20',
  minify: production,
  sourcemap: production ? false : 'linked',
  logLevel: 'info',
  legalComments: 'none',
  external: ['vscode', 'sherpa-onnx-node', 'node-cpal'],
  absWorkingDir: voice,
};

await Promise.all(
  [
    ['src/extension.ts', 'dist/extension.js'],
    ['src/engine/main.ts', 'dist/engine.js'],
    ['src/engine/recognizer.ts', 'dist/recognizer.js'],
    ['src/extractMain.ts', 'dist/extract.js'],
  ].map(([entry, outfile]) => build({ ...common, entryPoints: [entry], outfile })),
);
