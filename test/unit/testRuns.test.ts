import { describe, expect, it } from 'vitest';
import { failedCount, failedFile, fixPrompt, rerunNote, summarizeTestRun, testItemsContext, testRunner } from '../../src/shared/testRuns';
import type { TerminalRun } from '../../src/shared/context';

const run = (command: string, output: string, exitCode = 1): TerminalRun => ({ terminal: 'zsh', command, output, exitCode, startedAt: 0, endedAt: 1200, cwd: '/p' });

describe('test runs', () => {
  it('tells a test command from others', () => {
    expect(testRunner('npx vitest run')).toBe('vitest');
    expect(testRunner('vitest')).toBe('vitest');
    expect(testRunner('./node_modules/.bin/jest --ci')).toBe('jest');
    expect(testRunner('python -m pytest -q')).toBe('pytest');
    expect(testRunner('pytest tests/')).toBe('pytest');
    expect(testRunner('go test ./...')).toBe('go test');
    expect(testRunner('cargo test --all')).toBe('cargo test');
    expect(testRunner('dotnet test')).toBe('dotnet test');
    expect(testRunner('./gradlew test')).toBe('gradle test');
    expect(testRunner('mvn -q test')).toBe('mvn test');
    expect(testRunner('npm test')).toBe('npm test');
    expect(testRunner('pnpm run test:unit')).toBe('npm test');
    expect(testRunner('yarn test')).toBe('npm test');
    expect(testRunner('npx mocha')).toBe('mocha');
    expect(testRunner('npm run build')).toBeUndefined();
    expect(testRunner('git status')).toBeUndefined();
    expect(testRunner('cat test.txt')).toBeUndefined();
  });

  it('counts failures per runner', () => {
    expect(failedCount('\x1b[31m FAIL \x1b[39m src/refund.test.ts > applies VAT\n Test Files  1 failed (1)\n      Tests  2 failed | 5 passed (7)\n')).toBe(2);
    expect(failedCount('Test Suites: 1 failed, 1 total\nTests:       3 failed, 4 passed, 7 total\n')).toBe(3);
    expect(failedCount('  5 passing (20ms)\n  1 failing\n')).toBe(1);
    expect(failedCount('FAILED tests/test_vat.py::test_rate - assert 1 == 2\n==== 2 failed, 5 passed in 0.12s ====\n')).toBe(2);
    expect(failedCount('=== 1 failed, 2 passed, 1 error in 1.02s ===')).toBe(2);
    expect(failedCount('--- FAIL: TestRefund (0.00s)\n--- FAIL: TestVat (0.00s)\nFAIL\nFAIL\texample.com/x\t0.01s\n')).toBe(2);
    expect(failedCount('test result: FAILED. 5 passed; 2 failed; 0 ignored\n')).toBe(2);
    expect(failedCount('Failed!  - Failed:     4, Passed:     5, Skipped:     0, Total:     9\n')).toBe(4);
    expect(failedCount('7 tests completed, 2 failed\n')).toBe(2);
    expect(failedCount('Tests run: 3, Failures: 1, Errors: 0, Skipped: 0\nTests run: 7, Failures: 2, Errors: 1, Skipped: 0\n')).toBe(3);
    expect(failedCount('Error: something broke\n')).toBeUndefined();
  });

  it('finds the failing file and builds the chip', () => {
    const out = ' FAIL  src/refund.test.ts > applies VAT\n Test Files  1 failed (1)\n      Tests  2 failed | 1 passed (3)\n RUN  v3.2.0 /p\n';
    expect(failedFile(out)).toBe('refund.test.ts');
    expect(failedFile('FAILED tests/test_vat.py::test_rate')).toBe('test_vat.py');
    const s = summarizeTestRun(run('npm test', out));
    expect(s).toMatchObject({ runner: 'vitest', failed: 2, file: 'refund.test.ts', headline: '2 tests failed in the terminal run', chip: '2 failed · refund.test.ts · vitest' });
    expect(summarizeTestRun(run('go test ./...', 'panic: boom')).chip).toBe('Tests failed · go test');
  });

  it('asks engines without a shell to say what to rerun', () => {
    expect(fixPrompt('codex')).toBe('Fix these failing tests, then rerun them.');
    expect(fixPrompt('vscode-lm')).toBe('Fix these failing tests, then tell me what to rerun.');
    expect(fixPrompt('direct', true)).toBe('Fix this failing test, then tell me what to rerun.');
    expect(rerunNote('vscode-lm')).toMatch(/Copilot \/ VS Code models can't run tests/);
    expect(rerunNote('opencode')).toBeUndefined();
  });

  it('describes tests from the Testing view, with the last run', () => {
    const one = testItemsContext([{ label: 'applies VAT', file: 'src/refund.test.ts', line: 31, parents: ['refund.test.ts', 'VAT'] }], run('npx vitest', 'Tests  1 failed'));
    expect(one.label).toBe('Test: applies VAT · refund.test.ts:31');
    expect(one.text).toContain('refund.test.ts › VAT › applies VAT — src/refund.test.ts:31');
    expect(one.text).toContain("does not let extensions read the Testing view's failure messages");
    expect(one.text).toContain('The last test run');
    const two = testItemsContext([{ label: 'a', file: 'x.test.ts', parents: [] }, { label: 'b', parents: [] }], undefined);
    expect(two.label).toBe('2 tests · x.test.ts');
    expect(two.text).not.toContain('The last test run');
  });
});
