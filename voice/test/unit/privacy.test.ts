import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const VOICE = path.resolve(__dirname, '..', '..');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.ts$/.test(n) ? [p] : [];
  });
const rel = (f: string) => path.relative(VOICE, f).split(path.sep).join('/');

/**
 * OpenHub Voice records sound. It makes exactly two kinds of network request: downloading a model
 * the user chose (from k2-fsa's GitHub release), and BYOK transcription to the endpoint the user
 * configured. This test fails when any other file starts making requests.
 */
describe('OpenHub Voice privacy: where it can make a network request', () => {
  const files = walk(path.join(VOICE, 'src'));
  const requesting = files.filter((f) => /from 'node:(https?|net|tls|http2|dgram)'|require\('(node:)?(https?|net|tls)'\)|\bfetch\(|new WebSocket\(|XMLHttpRequest/.test(readFileSync(f, 'utf8'))).map(rel);

  it('only the model download and the BYOK request', () => {
    expect(requesting.sort()).toEqual(['src/byok.ts', 'src/download.ts']);
  });

  it('the engine (microphone and recogniser) has no network code at all', () => {
    for (const f of files.filter((x) => rel(x).startsWith('src/engine/'))) expect(readFileSync(f, 'utf8'), rel(f)).not.toMatch(/node:https?|node:net|fetch\(/);
  });

  it('the API key is never logged or written to disk', () => {
    for (const f of files) {
      const code = readFileSync(f, 'utf8');
      expect(code, rel(f)).not.toMatch(/console\.(log|info|debug)\(/);
      expect(code, rel(f)).not.toMatch(/writeFile[^\n]*apiKey/);
    }
  });

  it('downloads come only from the pinned release, and are checked by SHA-256', () => {
    const models = readFileSync(path.join(VOICE, 'src', 'models.ts'), 'utf8');
    expect([...models.matchAll(/'(https:\/\/github\.com\/k2-fsa[^']+)'/g)].map((m) => m[1])).toEqual(['https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models']);
    expect(readFileSync(path.join(VOICE, 'src', 'download.ts'), 'utf8')).toMatch(/digest !== asset\.sha256/);
  });
});

describe('OpenHub Voice package.json', () => {
  const pkg = JSON.parse(readFileSync(path.join(VOICE, 'package.json'), 'utf8')) as Record<string, unknown>;
  const root = JSON.parse(readFileSync(path.join(VOICE, '..', 'package.json'), 'utf8')) as Record<string, unknown>;
  it('is a UI extension, started with VS Code or by its commands, by nothing else', () => {
    expect(pkg.name).toBe('openhub-voice');
    expect(pkg.publisher).toBe(root.publisher);
    expect(pkg.extensionKind).toEqual(['ui']);
    expect((pkg.engines as { vscode: string }).vscode).toBe((root.engines as { vscode: string }).vscode);
    // `onStartupFinished` (0.1.1): OpenHub 0.31.0 could not find a 0.1.0 that had not started. Starting registers
    // the commands and tells OpenHub; the microphone, the engine process and the network wait for a command.
    expect((pkg.activationEvents as string[]).every((e) => e === 'onStartupFinished' || e.startsWith('onCommand:openhubVoice.'))).toBe(true);
    expect(pkg.extensionDependencies).toBeUndefined();
    expect(pkg.extensionPack).toBeUndefined();
  });
  it('OpenHub never depends on it nor bundles it', () => {
    expect(root.extensionDependencies ?? []).not.toContain('rohit-chandra.openhub-voice');
    expect(root.extensionPack ?? []).not.toContain('rohit-chandra.openhub-voice');
    const ignore = readFileSync(path.join(VOICE, '..', '.vscodeignore'), 'utf8').split('\n').map((l) => l.trim());
    expect(ignore[0]).toBe('**');
    expect(ignore.filter((l) => l.startsWith('!') && l.includes('voice'))).toEqual([]);
  });
  it('the topmost changelog heading is this version, with a date', () => {
    const top = /^## v(\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})$/m.exec(readFileSync(path.join(VOICE, 'CHANGELOG.md'), 'utf8'));
    expect(top?.[1]).toBe(pkg.version);
    expect(Number.isNaN(Date.parse(top?.[2] ?? ''))).toBe(false);
  });
});
