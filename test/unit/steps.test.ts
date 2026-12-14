import { describe, expect, it } from 'vitest';
import { AssistantWriter } from '../../src/core/localEngine';
import { providerBrand } from '../../src/shared/providerColors';
import { MAX_TOOL_OUTPUT, OUTPUT_PREVIEW_LINES, clipOutput, foldsTogether, groupPhrase, previewLines, shortPath, stepCommand, stepDuration, stepKind, stepLabel, stepPhrase, stepTarget } from '../../src/shared/steps';
import type { ChatMessage, ToolPart } from '../../src/shared/types';

describe('stepKind', () => {
  it('recognises the same action under each engine\'s name for it', () => {
    const kinds = (names: string[]) => [...new Set(names.map((n) => stepKind(n)))];
    expect(kinds(['bash', 'Bash', 'shell', 'BashOutput', 'KillShell', 'local_shell', 'exec', 'powershell'])).toEqual(['run']);
    expect(kinds(['read', 'Read', 'view', 'list', 'LS', 'NotebookRead'])).toEqual(['read']);
    expect(kinds(['grep', 'Grep', 'glob', 'Glob', 'codesearch', 'ToolSearch', 'find'])).toEqual(['search']);
    expect(kinds(['edit', 'Edit', 'write', 'Write', 'MultiEdit', 'patch', 'apply_patch', 'NotebookEdit'])).toEqual(['edit']);
    expect(kinds(['webfetch', 'WebFetch', 'web_search', 'WebSearch', 'fetch'])).toEqual(['web']);
    expect(kinds(['task', 'Agent', 'Task', 'subagent', 'spawn_agent', 'wait'])).toEqual(['agent']);
    expect(kinds(['todowrite', 'TodoWrite', 'todo', 'update_plan', 'ExitPlanMode'])).toEqual(['todo']);
    expect(kinds(['mcp__mockmcp__add', 'docs › search', 'mcp__files__read'])).toEqual(['mcp']);
    expect(kinds(['question', 'skill', 'lsp', '', '<b>t</b>'])).toEqual(['tool']);
  });

  it('calls any tool that started a sub-agent an agent', () => {
    expect(stepKind('execute', true)).toBe('agent');
  });
});

describe('stepLabel', () => {
  it('writes a tool name the way a person would', () => {
    expect(['bash', 'web_search', 'apply_patch', 'TodoWrite', 'mcp__mockmcp__add', 'docs › search', '', '<b>t</b>'].map(stepLabel)).toEqual(['Bash', 'Web search', 'Apply patch', 'TodoWrite', 'mockmcp › add', 'docs › search', 'Tool', '<b>t</b>']);
  });
});

describe('stepCommand', () => {
  it('finds the command of a run step in whatever shape the engine gives it', () => {
    expect(stepCommand({ command: ' npm test ', description: 'Run the tests' })).toBe('npm test');
    expect(stepCommand({ cmd: 'ls -la' })).toBe('ls -la');
    expect(stepCommand({ command: ['git', 'status'] })).toBe('git status');
    expect(stepCommand('echo hi')).toBe('echo hi');
    expect(stepCommand({ bash_id: 'b1' })).toBeUndefined();
    expect(stepCommand(undefined)).toBeUndefined();
  });
});

describe('stepDuration', () => {
  it('says how long a step took, and nothing when that is not known or too short to matter', () => {
    const d = (ms: number) => stepDuration({ startedAt: 1000, endedAt: 1000 + ms });
    expect([40, 400, 4100, 38_000, 211_000, 3_725_000].map(d)).toEqual([undefined, '0.4s', '4.1s', '38s', '3m 31s', '1h 02m']);
    expect(stepDuration({ startedAt: 1000 })).toBeUndefined();
    expect(stepDuration({})).toBeUndefined();
    expect(stepDuration({ startedAt: 2000, endedAt: 1000 })).toBeUndefined();
  });
});

describe('previewLines', () => {
  it('returns a short text as it is', () => {
    expect(previewLines('one\ntwo')).toEqual({ head: 'one\ntwo', total: 2, hidden: 0 });
    expect(previewLines('')).toEqual({ head: '', total: 1, hidden: 0 });
    const exact = Array.from({ length: OUTPUT_PREVIEW_LINES }, (_, i) => `line ${i + 1}`).join('\n');
    expect(previewLines(exact)).toEqual({ head: exact, total: OUTPUT_PREVIEW_LINES, hidden: 0 });
  });

  it('cuts a long text at whole lines and counts the rest', () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`);
    const p = previewLines(lines.join('\n'));
    expect(p.total).toBe(5000);
    expect(p.hidden).toBe(5000 - OUTPUT_PREVIEW_LINES);
    expect(p.head.split('\n')).toEqual(lines.slice(0, OUTPUT_PREVIEW_LINES));
    expect(previewLines('a\nb\nc\nd', 2)).toEqual({ head: 'a\nb', total: 4, hidden: 2 });
  });
});

describe('clipOutput', () => {
  it('keeps everything up to the limit and says how much of more was left out', () => {
    expect(clipOutput('x'.repeat(MAX_TOOL_OUTPUT))).toHaveLength(MAX_TOOL_OUTPUT);
    const clipped = clipOutput('x'.repeat(MAX_TOOL_OUTPUT + 1234));
    expect(clipped.startsWith('x'.repeat(MAX_TOOL_OUTPUT))).toBe(true);
    expect(clipped.endsWith('\n… (1,234 more characters were not kept)')).toBe(true);
  });

  it('applies to the engines that keep their own sessions too', () => {
    const message: ChatMessage = { id: 'm', sessionId: 's', role: 'assistant', createdAt: 0, parts: [] };
    const w = new AssistantWriter(message, () => undefined);
    w.tool('c1', { tool: 'Bash', status: 'completed', output: 'y'.repeat(MAX_TOOL_OUTPUT + 10) });
    w.tool('c2', { tool: 'Bash', status: 'completed', output: 'whole' });
    const [big, small] = message.parts as ToolPart[];
    expect(big.output!.length).toBeLessThan(MAX_TOOL_OUTPUT + 100);
    expect(big.output).toMatch(/10 more characters were not kept\)$/);
    expect(small.output).toBe('whole');
  });
});

describe('provider colours of the engines people switch between', () => {
  it('are far apart: Claude orange, OpenAI green, opencode yellow', () => {
    const hue = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
      const max = Math.max(r, g, b);
      const d = max - Math.min(r, g, b);
      const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };
    const claude = providerBrand('claude-code', undefined)!.color;
    const openai = providerBrand('codex', undefined)!.color;
    const opencode = providerBrand('opencode', { providerId: 'opencode', modelId: 'big-pickle' })!.color;
    expect([claude, openai, opencode]).toEqual(['#d97757', '#10a37f', '#e8c547']);
    const apart = (a: string, b: string) => Math.min(Math.abs(hue(a) - hue(b)), 360 - Math.abs(hue(a) - hue(b)));
    expect(apart(opencode, openai)).toBeGreaterThan(90);
    expect(apart(opencode, claude)).toBeGreaterThan(25);
    expect(apart(claude, openai)).toBeGreaterThan(90);
  });
});

describe('quiet steps', () => {
  it('shows a path relative to the project, or the file with its folder, never the whole path', () => {
    expect(shortPath('/work/app/src/middleware/auth.ts', '/work/app')).toBe('src/middleware/auth.ts');
    expect(shortPath('/work/app/src/a.ts', '/work/app/')).toBe('src/a.ts');
    expect(shortPath('/home/me/Projects/other/pipelines/ingestion/classify.py', '/work/app')).toBe('ingestion/classify.py');
    expect(shortPath('/home/me/classify.py')).toBe('me/classify.py');
    expect(shortPath('C:\\Users\\me\\app\\src\\a.ts', 'c:\\Users\\me\\app')).toBe('src/a.ts');
    expect(shortPath('D:\\elsewhere\\deep\\a.ts', 'C:\\Users\\me\\app')).toBe('deep/a.ts');
    expect(shortPath('src/a.ts', '/work/app')).toBe('src/a.ts');
    expect(shortPath('./src/a.ts')).toBe('src/a.ts');
    expect(shortPath('/work/application/a.ts', '/work/app')).toBe('application/a.ts');
  });

  it('says what a step acted on', () => {
    expect(stepTarget({ title: 'whatever', input: { filePath: '/work/app/src/a.ts' } }, 'edit', '/work/app')).toEqual({ text: 'src/a.ts', full: '/work/app/src/a.ts', name: 'a.ts', mono: true });
    expect(stepTarget({ title: '/tmp/x/y/z.py', input: {} }, 'read', '/work/app')).toMatchObject({ text: 'y/z.py', full: '/tmp/x/y/z.py', name: 'z.py' });
    expect(stepTarget({ title: 'Measure latency', input: { command: 'npm run bench\n  --all' } }, 'run')).toMatchObject({ text: 'npm run bench', full: 'npm run bench\n  --all' });
    expect(stepTarget({ title: 'https://example.com/a', input: { url: 'https://example.com/a' } }, 'web')).toMatchObject({ text: 'example.com/a', full: 'https://example.com/a' });
    expect(stepTarget({ title: 'verify\\(', input: { pattern: 'verify\\(' } }, 'search')).toMatchObject({ text: 'verify\\(', mono: true });
    expect(stepTarget({ title: 'token caching', input: {} }, 'mcp')).toMatchObject({ text: 'token caching', mono: false });
  });

  it('uses a plain verb per kind of tool, and says when it is running or failed', () => {
    expect((['read', 'search', 'run', 'web', 'todo'] as const).map((k) => stepPhrase(k, k, 'done'))).toEqual(['Read', 'Searched', 'Ran a command', 'Fetched', 'Updated the to-do list']);
    expect(stepPhrase('edit', 'Write', 'done')).toBe('Wrote');
    expect(stepPhrase('edit', 'edit', 'done')).toBe('Edited');
    expect(stepPhrase('web', 'WebSearch', 'running')).toBe('Searching the web');
    expect(stepPhrase('run', 'bash', 'running')).toBe('Running a command');
    expect(stepPhrase('run', 'bash', 'failed')).toBe('Command failed');
    expect(stepPhrase('mcp', 'mcp__docs__search', 'done')).toBe('docs › search');
    expect(stepPhrase('mcp', 'mcp__docs__search', 'failed')).toBe('docs › search failed');
    expect(stepPhrase('agent', 'Agent', 'running')).toBe('Agent');
  });

  it('folds several steps of one kind into one line', () => {
    expect(groupPhrase('edit', ['Write', 'write', 'Write'], ['a.py', 'b.py', 'c.py'])).toBe('Wrote 3 files');
    expect(groupPhrase('edit', ['Write', 'Edit'], ['a.py', 'b.py'])).toBe('Edited 2 files');
    expect(groupPhrase('edit', ['Edit', 'Edit'], ['a.py', 'a.py'])).toBe('Made 2 edits');
    expect(groupPhrase('read', ['read', 'read', 'read', 'read'], ['a', 'b', 'c', 'd'])).toBe('Read 4 files');
    expect(groupPhrase('run', ['bash', 'bash'], ['ls', 'ls'])).toBe('Ran 2 commands');
    expect(groupPhrase('search', ['grep', 'glob', 'grep'], ['a', 'b', 'c'])).toBe('Searched 3 times');
    expect(groupPhrase('web', ['webfetch', 'webfetch'], ['a', 'b'])).toBe('Fetched 2 pages');
    expect(groupPhrase('mcp', ['mcp__a__b', 'mcp__a__c'], ['x', 'y'])).toBe('Made 2 MCP calls');
    expect(foldsTogether('think')).toBe(false);
    expect(foldsTogether('agent')).toBe(false);
    expect(foldsTogether('run')).toBe(true);
  });
});
