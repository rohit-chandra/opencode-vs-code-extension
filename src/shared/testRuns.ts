/**
 * Failing tests: telling a test command from others, counting the failures in what it printed,
 * and the chips and text the agent gets for a failing run or a test picked in the Testing view.
 * Pure; no `vscode`, no Node.
 */
import { clipLabel, terminalContext } from './context';
import type { TerminalRun } from './context';
import { cleanOutput } from './shell';
import type { EngineId } from './types';

/** The runners the terminal card names, as its small line says. */
export const RUNNER_NAMES = ['vitest', 'jest', 'mocha', 'pytest', 'go test', 'cargo test', 'dotnet test', 'npm test', 'gradle test', 'mvn test'] as const;

const RUNNERS: { name: string; re: RegExp }[] = [
  { name: 'vitest', re: /(^|[\s/])vitest(\s|$)/ },
  { name: 'jest', re: /(^|[\s/])jest(\s|$)/ },
  { name: 'mocha', re: /(^|[\s/])mocha(\s|$)/ },
  { name: 'pytest', re: /(^|[\s/])(py\.test|pytest)(\s|$)|-m\s+pytest\b/ },
  { name: 'go test', re: /(^|\s)go\s+test(\s|$)/ },
  { name: 'cargo test', re: /(^|\s)cargo\s+(test|nextest)(\s|$)/ },
  { name: 'dotnet test', re: /(^|\s)dotnet\s+test(\s|$)/ },
  { name: 'gradle test', re: /(^|[\s/])(gradlew?|gradlew\.bat)\s+(\S+\s+)*(test|check)(\s|$)/ },
  { name: 'mvn test', re: /(^|[\s/])(mvnw?)\s+(\S+\s+)*(test|verify)(\s|$)/ },
  { name: 'npm test', re: /(^|\s)(npm|pnpm|yarn|bun)\s+(run\s+)?test(:\S+)?(\s|$)|(^|\s)npm\s+t(\s|$)|(^|\s)(npx|pnpx|bunx)\s+(vitest|jest|mocha)(\s|$)/ },
];

/** Which test runner a command line starts, or undefined when it is not a test run. */
export function testRunner(command: string): string | undefined {
  const c = ` ${command.trim().toLowerCase()} `;
  for (const r of RUNNERS) {
    if (r.name === 'npm test') continue;
    if (r.re.test(c)) return r.name;
  }
  return RUNNERS.find((r) => r.name === 'npm test')!.re.test(c) ? 'npm test' : undefined;
}

/** The runner as the output shows it, for a wrapper like `npm test`. */
export function runnerFromOutput(output: string): string | undefined {
  if (/\bvitest\b|\bRUN\s+v\d|Test Files\s+\d/.test(output)) return 'vitest';
  if (/^Tests:\s+\d/m.test(output) && /Test Suites:/.test(output)) return 'jest';
  if (/^\s*\d+ (passing|failing)\b/m.test(output)) return 'mocha';
  if (/=+ .*(passed|failed).* in [\d.]+s/.test(output) || /^FAILED \S+::/m.test(output)) return 'pytest';
  if (/^--- FAIL: /m.test(output) || /^(ok|FAIL)\s+\S+\s+[\d.]+s/m.test(output)) return 'go test';
  if (/test result: (ok|FAILED)\./.test(output)) return 'cargo test';
  if (/Failed!\s+-\s+Failed:/.test(output) || /Total tests: \d+/.test(output)) return 'dotnet test';
  if (/tests completed, \d+ failed/.test(output)) return 'gradle test';
  if (/Tests run: \d+, Failures: \d+/.test(output)) return 'mvn test';
  return undefined;
}

const lastMatch = (text: string, re: RegExp): RegExpExecArray | undefined => {
  let m: RegExpExecArray | null;
  let last: RegExpExecArray | undefined;
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  while ((m = g.exec(text))) {
    last = m;
    if (m.index === g.lastIndex) g.lastIndex++;
  }
  return last;
};

/**
 * How many tests failed, from a run's output (colour codes and all), for any of the runners;
 * undefined when the output does not say.
 */
export function failedCount(rawOutput: string): number | undefined {
  const out = cleanOutput(rawOutput).join('\n');
  // vitest: "Tests  2 failed | 5 passed (7)"
  let m = lastMatch(out, /^\s*Tests\s+(\d+) failed\b/m);
  if (m) return Number(m[1]);
  // jest: "Tests:       2 failed, 5 passed, 7 total"
  m = lastMatch(out, /^Tests:\s+(?:\d+ \w+, )*?(\d+) failed/m);
  if (m) return Number(m[1]);
  // mocha: "  2 failing"
  m = lastMatch(out, /^\s*(\d+) failing\b/m);
  if (m) return Number(m[1]);
  // cargo: "test result: FAILED. 5 passed; 2 failed;"
  m = lastMatch(out, /test result: FAILED\. \d+ passed; (\d+) failed/);
  if (m) {
    let n = 0;
    for (const x of out.matchAll(/test result: FAILED\. \d+ passed; (\d+) failed/g)) n += Number(x[1]);
    return n || Number(m[1]);
  }
  // dotnet: "Failed!  - Failed:     2, Passed:     5"
  m = lastMatch(out, /Failed!\s+-\s+Failed:\s+(\d+)/);
  if (m) return Number(m[1]);
  // gradle: "7 tests completed, 2 failed"
  m = lastMatch(out, /\d+ tests? completed, (\d+) failed/);
  if (m) return Number(m[1]);
  // maven: "Tests run: 7, Failures: 2, Errors: 1, Skipped: 0" (the summary is the last such line)
  m = lastMatch(out, /Tests run: \d+, Failures: (\d+), Errors: (\d+)/);
  if (m) return Number(m[1]) + Number(m[2]);
  // pytest: "==== 2 failed, 5 passed in 0.12s ====" (also "1 failed, 1 error")
  m = lastMatch(out, /^=+ (.*?\bin [\d.]+s(?:\s*\([^)]*\))?) =+$/m);
  if (m && /\d+ (failed|errors?)\b/.test(m[1])) {
    let n = 0;
    for (const x of m[1].matchAll(/(\d+) (failed|errors?)\b/g)) n += Number(x[1]);
    return n;
  }
  // go: one "--- FAIL:" line per failed test
  const go = out.match(/^\s*--- FAIL: /gm);
  if (go) return go.length;
  return undefined;
}

/** The first test file the output names as failing ("refund.test.ts"), when it names one. */
export function failedFile(rawOutput: string): string | undefined {
  const out = cleanOutput(rawOutput).join('\n');
  const patterns = [
    /^\s*(?:FAIL|×|✗|❯)\s+(\S+?\.(?:test|spec)\.[cm]?[jt]sx?)\b/m,
    /^FAILED (\S+?\.py)::/m,
    /^\s*(?:FAIL|×)\s+(\S+\.[cm]?[jt]sx?)\b/m,
    /^\s*(\S+_test\.go):\d+:/m,
  ];
  for (const re of patterns) {
    const m = re.exec(out);
    if (m) return m[1].split(/[\\/]/).pop();
  }
  return undefined;
}

/** What the terminal card and the chip say about a failing run. */
export interface TestRunSummary {
  runner: string;
  failed: number | undefined;
  file: string | undefined;
  /** "2 tests failed in the terminal run" / "Tests failed in the terminal run". */
  headline: string;
  /** "2 failed · refund.test.ts · vitest" */
  chip: string;
}

export function summarizeTestRun(run: Pick<TerminalRun, 'command' | 'output'>): TestRunSummary {
  const byCommand = testRunner(run.command) ?? 'tests';
  const runner = byCommand === 'npm test' ? (runnerFromOutput(cleanOutput(run.output).join('\n')) ?? clipLabel(run.command, 20)) : byCommand;
  const failed = failedCount(run.output);
  const file = failedFile(run.output);
  const headline = failed ? `${failed} ${failed === 1 ? 'test' : 'tests'} failed in the terminal run` : 'Tests failed in the terminal run';
  const chip = [failed ? `${failed} failed` : 'Tests failed', file, runner].filter(Boolean).join(' · ');
  return { runner, failed, file, headline, chip };
}

/** Engines that cannot run anything themselves: the user reruns the tests. */
export const cannotRunTests = (engine: EngineId): boolean => engine === 'vscode-lm' || engine === 'direct';

/** What goes into the message box with a failing-tests chip. */
export function fixPrompt(engine: EngineId, one = false): string {
  const these = one ? 'this failing test' : 'these failing tests';
  return cannotRunTests(engine) ? `Fix ${these}, then tell me what to rerun.` : `Fix ${these}, then rerun ${one ? 'it' : 'them'}.`;
}

/** Said on the terminal card for an engine that cannot run tests. */
export function rerunNote(engine: EngineId): string | undefined {
  if (engine === 'vscode-lm') return "Copilot / VS Code models can't run tests: you'll rerun them yourself.";
  if (engine === 'direct') return "Direct BYOK can't run tests: you'll rerun them yourself.";
  return undefined;
}

/** The text the agent gets for a failing terminal run. */
export function testRunContext(run: TerminalRun): { label: string; text: string } {
  const s = summarizeTestRun(run);
  const ctx = terminalContext(run);
  const head = `A test run failed in VS Code's terminal (${s.runner}${s.failed ? `, ${s.failed} failed` : ''}).`;
  return { label: s.chip, text: `${head}\n\n${ctx.text}` };
}

/** A test picked in VS Code's Testing view. */
export interface TestItemInfo {
  label: string;
  /** Relative path of its file, when it has one. */
  file?: string;
  /** 1-based line of the test, when known. */
  line?: number;
  /** The suites around it, outermost first. */
  parents: string[];
}

/** Chip and text for one or more tests from the Testing view, with the last test run's output when there is one. */
export function testItemsContext(items: TestItemInfo[], run: TerminalRun | undefined): { label: string; text: string } {
  const first = items[0];
  const where = (i: TestItemInfo) => (i.file ? `${i.file.split(/[\\/]/).pop()}${i.line ? `:${i.line}` : ''}` : undefined);
  const label = items.length === 1 ? [`Test: ${clipLabel(first.label, 30)}`, where(first)].filter(Boolean).join(' · ') : `${items.length} tests · ${where(first) ?? clipLabel(first.label, 30)}`;
  const lines = items.map((i) => `- ${[...i.parents, i.label].join(' › ')}${i.file ? ` — ${i.file}${i.line ? `:${i.line}` : ''}` : ''}`);
  const parts = [
    `${items.length === 1 ? 'A test' : 'Tests'} picked in VS Code's Testing view:`,
    lines.join('\n'),
    "VS Code does not let extensions read the Testing view's failure messages, so the failure itself is not included. Run the test to see it.",
  ];
  if (run) parts.push(`The last test run in VS Code's terminal:\n\n${terminalContext(run).text}`);
  return { label, text: parts.join('\n\n') };
}
