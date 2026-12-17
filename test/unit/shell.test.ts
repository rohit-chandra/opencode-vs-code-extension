import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runShell } from '../../src/core/shell';
import { SEND_WHOLE_LINES, cleanOutput, isErrorLine, logFileName, previewLines, roughTokens, shellCommand, shellSummary, unescapeBang } from '../../src/shared/shell';

describe('shellCommand', () => {
  it('takes what follows a leading !', () => {
    expect(shellCommand('!npm test')).toBe('npm test');
    expect(shellCommand('  ! git status ')).toBe('git status');
  });
  it('leaves messages, a bare ! and the \\! escape alone', () => {
    expect(shellCommand('run npm test!')).toBeUndefined();
    expect(shellCommand('!')).toBeUndefined();
    expect(shellCommand('\\!important')).toBeUndefined();
    expect(unescapeBang('\\!important note')).toBe('!important note');
    expect(unescapeBang('plain \\! stays')).toBe('plain \\! stays');
  });
});

describe('cleanOutput', () => {
  it('drops colour codes, keeps the last drawing of a redrawn line and folds repeats', () => {
    const raw = '\x1b[32m✓ ok\x1b[0m\nprogress 10%\rprogress 50%\rprogress 100%\nsame\nsame\nsame\nend\n\n';
    expect(cleanOutput(raw)).toEqual(['✓ ok', 'progress 100%', 'same', '… same line ×3', 'end']);
  });
});

describe('isErrorLine', () => {
  it('spots failures and warnings, not passes', () => {
    expect(isErrorLine('✗ refunds/partial.test.ts › rounds to cents')).toBe(true);
    expect(isErrorLine('npm ERR! code ELIFECYCLE')).toBe(true);
    expect(isErrorLine('Tests  1 failed | 40 passed (41)')).toBe(true);
    expect(isErrorLine('✓ invoices/vat.test.ts (17)')).toBe(false);
  });
});

describe('previewLines', () => {
  it('shows short output whole', () => {
    expect(previewLines(['a', 'b']).map((l) => l.text)).toEqual(['a', 'b']);
  });
  it('folds the middle of long output and keeps the errors', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `ok ${i}`);
    lines[250] = 'Error: boom';
    const shown = previewLines(lines);
    expect(shown.length).toBeLessThanOrEqual(12);
    expect(shown.some((l) => l.kind === 'error' && l.text === 'Error: boom')).toBe(true);
    expect(shown.some((l) => l.kind === 'fold')).toBe(true);
    expect(shown[shown.length - 1].text).toBe('ok 499');
  });
});

describe('shellSummary', () => {
  const base = { command: 'npm test', cwd: '/work', exitCode: 1, status: 'failed' as const, ms: 38_000 };
  it('sends short output whole', () => {
    const text = shellSummary({ ...base, lines: ['a', 'b'] });
    expect(text).toContain('exit code 1');
    expect(text).toContain('```\na\nb\n```');
  });
  it('shortens long output to head, errors with context, tail, and the log path', () => {
    const lines = Array.from({ length: 4812 }, (_, i) => `line ${i}`);
    lines[2000] = '✗ refunds rounds to cents';
    const text = shellSummary({ ...base, lines, logPath: '/work/.openhub/shell/npm-test.log' });
    expect(lines.length).toBeGreaterThan(SEND_WHOLE_LINES);
    expect(text).toContain('line 0');
    expect(text).toContain('line 19');
    expect(text).not.toContain('line 20\n');
    expect(text).toContain('line 1997');
    expect(text).toContain('✗ refunds rounds to cents');
    expect(text).toContain('line 2003');
    expect(text).toContain('line 4811');
    expect(text).toContain('/work/.openhub/shell/npm-test.log');
    expect(text).toMatch(/lines left out/);
    // About 900 tokens, not 60k.
    expect(roughTokens(text)).toBeLessThan(2000);
  });
});

describe('logFileName', () => {
  it('is made of the first words and the time', () => {
    expect(logFileName('npm test -- invoices', new Date(2026, 11, 16, 21, 9, 5))).toBe('npm-test-invoices-20261216-210905.log');
    expect(logFileName('&&', new Date(2026, 0, 1, 0, 0, 0))).toBe('command-20260101-000000.log');
  });
});

describe('runShell', () => {
  it('runs in the folder, captures stdout and stderr, saves a log that git ignores', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oh-shell-'));
    const outputs: string[] = [];
    const cmd = process.platform === 'win32' ? 'echo hello && echo oops 1>&2 && exit /b 3' : 'echo hello; echo oops >&2; pwd; exit 3';
    const res = await runShell({ command: cmd, cwd: dir, onOutput: (o) => outputs.push(o), everyMs: 10 }).done;
    expect(res.code).toBe(3);
    expect(res.stopped).toBe(false);
    expect(res.output).toContain('hello');
    expect(res.output).toContain('oops');
    expect(res.logPath).toBeDefined();
    expect(await fs.readFile(res.logPath!, 'utf8')).toContain('hello');
    expect(await fs.readFile(path.join(dir, '.openhub', '.gitignore'), 'utf8')).toContain('*');
  });

  it('stops a command and what it started', async () => {
    if (process.platform === 'win32') return;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oh-shell-'));
    const run = runShell({ command: 'sleep 30 & wait', cwd: dir, onOutput: () => undefined });
    setTimeout(() => run.stop(), 200);
    const res = await run.done;
    expect(res.stopped).toBe(true);
  }, 10_000);
});
