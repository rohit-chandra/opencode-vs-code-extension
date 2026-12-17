import { describe, expect, it } from 'vitest';
import { readGithubItem } from '../../src/core/github';
import { TERMINAL_KEEP_CHARS, TERMINAL_KEEP_RUNS, TerminalRuns } from '../../src/core/terminalRuns';
import { clipLabel, githubContext, githubLabel, parseGithubInput, parseGithubRemote, parseGithubUrl, pastedGithubLink, pdfContext, pdfLabel, terminalContext, terminalLabel, terminalSelectionContext } from '../../src/shared/context';
import type { GithubItem, TerminalRun } from '../../src/shared/context';

describe('chip labels', () => {
  it('names a terminal command with its exit code and lines', () => {
    expect(terminalLabel('npm run build', 2, 38)).toBe('npm run build · exit 2 · 38 lines');
    expect(terminalLabel('ls', undefined, 1)).toBe('ls · 1 line');
    expect(terminalLabel('npx vitest run --config vitest.e2e.config.mts test/e2e/followUp.test.ts', 0, 1200)).toBe('npx vitest run --config… · exit 0 · 1,200 lines');
  });

  it('names an issue by number and title, a PDF by name and pages', () => {
    expect(githubLabel({ ref: { owner: 'o', repo: 'r', number: 212 }, title: 'Refunds off by 1¢' })).toBe('#212 Refunds off by 1¢');
    expect(githubLabel({ ref: { owner: 'o', repo: 'r', number: 7 }, title: 'A very long title that goes on and on about refunds and VAT' })).toBe('#7 A very long title that goes on…');
    expect(pdfLabel('VAT-rules-2026.pdf', 14)).toBe('VAT-rules-2026.pdf · 14 pages');
    expect(pdfLabel('one.pdf', 1)).toBe('one.pdf · 1 page');
    expect(clipLabel('  short  ')).toBe('short');
  });
});

describe('terminal output', () => {
  const run = (output: string, exitCode?: number): TerminalRun => ({ terminal: 'zsh', command: 'npm run build', cwd: '/p', exitCode, output, startedAt: 1000, endedAt: 3500 });

  it('is cleaned and shortened like a ! command, and says where it ran', () => {
    const lines = Array.from({ length: 400 }, (_, i) => (i === 200 ? '\x1b[31merror TS2304: Cannot find name\x1b[0m' : `line ${i}`));
    const ctx = terminalContext(run(lines.join('\r\n'), 2));
    expect(ctx.label).toBe('npm run build · exit 2 · 400 lines');
    expect(ctx.text).toContain('The user ran `npm run build` in VS Code\'s terminal "zsh", in /p (exit code 2, 2.5 s, 400 lines of output).');
    expect(ctx.text).toContain('error TS2304: Cannot find name');
    expect(ctx.text).not.toContain('\x1b[');
    expect(ctx.text).toContain('lines left out');
    expect(ctx.text).not.toContain('line 100\n');
    expect(ctx.tokens).toBeGreaterThan(0);
  });

  it('says when the beginning of a long output is missing; a selection is quoted', () => {
    expect(terminalContext({ ...run('a\nb', 0), truncated: true }).text).toContain('the beginning of the output is missing');
    const sel = terminalSelectionContext('one\ntwo\n', 'bash');
    expect(sel.label).toBe('bash selection · 2 lines');
    expect(sel.text).toBe('Selected in VS Code\'s terminal "bash":\n\n```\none\ntwo\n```');
  });

  it('keeps the last few finished commands per terminal, and the end of a long output', () => {
    const runs = new TerminalRuns<string>();
    for (let i = 0; i < TERMINAL_KEEP_RUNS + 2; i++) {
      const exec = {};
      runs.start('t1', exec, { terminal: 'zsh', command: `cmd ${i}` }, 0);
      runs.data(exec, `out ${i}\n`);
      runs.end(exec, { exitCode: i }, 10);
    }
    expect(runs.of('t1').map((r) => r.command)).toEqual(['cmd 2', 'cmd 3', 'cmd 4', 'cmd 5', 'cmd 6']);
    expect(runs.of('t1').at(-1)).toMatchObject({ output: 'out 6\n', exitCode: 6, endedAt: 10 });
    const big = {};
    runs.start('t2', big, { terminal: 'bash', command: 'yes' });
    expect(runs.running('t2')?.command).toBe('yes');
    for (let i = 0; i < 20; i++) runs.data(big, 'x'.repeat(64 * 1024));
    runs.data(big, 'THE END');
    runs.end(big, {});
    const kept = runs.of('t2')[0];
    expect(kept.truncated).toBe(true);
    expect(kept.output.length).toBeLessThanOrEqual(TERMINAL_KEEP_CHARS);
    expect(kept.output.endsWith('THE END')).toBe(true);
    runs.closed('t1');
    expect(runs.of('t1')).toEqual([]);
  });
});

describe('GitHub links', () => {
  it('reads issue and pull request links and nothing else', () => {
    expect(parseGithubUrl('https://github.com/acme/shop/issues/212')).toEqual({ owner: 'acme', repo: 'shop', number: 212, kind: 'issue' });
    expect(parseGithubUrl(' https://github.com/acme/shop.js/pull/9/files#diff ')).toEqual({ owner: 'acme', repo: 'shop.js', number: 9, kind: 'pull' });
    expect(parseGithubUrl('https://github.com/acme/shop/issues/212#issuecomment-1')?.number).toBe(212);
    expect(parseGithubUrl('https://github.com/acme/shop/blob/main/a.ts')).toBeUndefined();
    expect(parseGithubUrl('https://gitlab.com/acme/shop/issues/1')).toBeUndefined();
    expect(parseGithubUrl('https://github.com.evil.io/acme/shop/issues/1')).toBeUndefined();
    expect(parseGithubUrl('see https://github.com/acme/shop/issues/1')).toBeUndefined();
  });

  it('turns only a pasted link on its own into a chip', () => {
    expect(pastedGithubLink('https://github.com/acme/shop/pull/3\n')).toBe('https://github.com/acme/shop/pull/3');
    expect(pastedGithubLink('fix https://github.com/acme/shop/pull/3')).toBeUndefined();
  });

  it('reads #12 and owner/repo#12 against the project remote', () => {
    const origin = parseGithubRemote('git@github.com:acme/shop.git');
    expect(origin).toEqual({ owner: 'acme', repo: 'shop' });
    expect(parseGithubRemote('https://github.com/acme/shop')).toEqual({ owner: 'acme', repo: 'shop' });
    expect(parseGithubRemote('ssh://git@github.com/acme/shop.git')).toEqual({ owner: 'acme', repo: 'shop' });
    expect(parseGithubRemote('https://gitlab.com/acme/shop.git')).toBeUndefined();
    expect(parseGithubInput('#12', origin)).toEqual({ owner: 'acme', repo: 'shop', number: 12 });
    expect(parseGithubInput('12', origin)).toEqual({ owner: 'acme', repo: 'shop', number: 12 });
    expect(parseGithubInput('#12', undefined)).toBeUndefined();
    expect(parseGithubInput('other/lib#4', origin)).toEqual({ owner: 'other', repo: 'lib', number: 4 });
    expect(parseGithubInput('hello', origin)).toBeUndefined();
  });

  it('formats an issue for the agent with labels and the latest comments, capped', () => {
    const item: GithubItem = {
      ref: { owner: 'acme', repo: 'shop', number: 212 },
      kind: 'issue',
      title: 'Refunds off by 1¢',
      state: 'open',
      url: 'https://github.com/acme/shop/issues/212',
      author: 'ana',
      labels: ['bug', 'billing'],
      body: 'x'.repeat(20_000),
      comments: [{ author: 'bo', at: '2026-12-01T10:00:00Z', body: 'Seen on CSV too.' }],
      commentCount: 14,
    };
    const text = githubContext(item);
    expect(text.split('\n').slice(0, 3)).toEqual(['Issue acme/shop#212: Refunds off by 1¢', 'https://github.com/acme/shop/issues/212', 'State: open · opened by ana · labels: bug, billing']);
    expect(text).toContain('more characters left out');
    expect(text).toContain('Comments (the last 1 of 14):');
    expect(text).toContain('bo on 2026-12-01:\nSeen on CSV too.');
  });

  it('reads through VS Code\'s GitHub sign-in when there is no gh, and asks before signing in', async () => {
    const asked: string[] = [];
    const calls: string[] = [];
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push(url);
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
      const body = url.includes('/comments')
        ? url.endsWith('page=1')
          ? [{ user: { login: 'bo' }, body: 'one', created_at: '2026-12-01T00:00:00Z' }]
          : []
        : url.includes('/pulls/')
          ? { head: { ref: 'fix' }, base: { ref: 'main' }, merged: false, draft: true, additions: 5, deletions: 1, changed_files: 2 }
          : { title: 'Round once', state: 'open', html_url: 'https://github.com/acme/shop/pull/9', user: { login: 'ana' }, labels: [{ name: 'bug' }], body: 'Body', comments: 1, pull_request: {} };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    let session: string | undefined;
    const item = await readGithubItem(
      { owner: 'acme', repo: 'shop', number: 9 },
      {
        gh: null,
        fetch: fake,
        token: async (create) => (create ? (session = 'tok') : session),
        confirm: async (m) => (asked.push(m), true),
      },
    );
    expect(asked).toHaveLength(1);
    expect(calls.every((u) => u.startsWith('https://api.github.com/repos/acme/shop/'))).toBe(true);
    expect(item).toMatchObject({ kind: 'pull', title: 'Round once', labels: ['bug'], commentCount: 1, comments: [{ author: 'bo', body: 'one' }], pull: { head: 'fix', base: 'main', draft: true, changedFiles: 2 } });
    expect(githubContext(item)).toContain('fix → main · 2 files changed, +5 −1');
  });

  it('says plainly when nobody is signed in, and when the issue does not exist', async () => {
    const noFetch = (async () => {
      throw new Error('no network expected');
    }) as typeof fetch;
    await expect(readGithubItem({ owner: 'a', repo: 'b', number: 1 }, { gh: null, fetch: noFetch, token: async () => undefined, confirm: async () => false })).rejects.toThrow(/Not signed in to GitHub/);
    const notFound = (async () => new Response('{}', { status: 404 })) as typeof fetch;
    await expect(readGithubItem({ owner: 'a', repo: 'b', number: 1 }, { gh: null, fetch: notFound, token: async () => 't', confirm: async () => true })).rejects.toThrow('GitHub has no issue or pull request #1 in a/b');
  });
});

describe('PDF text for the agent', () => {
  it('is split by page and says when pages were left out or there is no text', () => {
    expect(pdfContext('a.pdf', ['one', ''], 5)).toBe('Text of the PDF "a.pdf" (5 pages, the first 2 read).\n\n--- Page 1 ---\none\n\n--- Page 2 ---\n(no text on this page)');
    expect(pdfContext('scan.pdf', ['', ''], 2)).toContain('probably scanned images');
  });
});

describe('a PDF for agents that read files themselves', () => {
  it('goes by path to an agent that reads PDFs, and as its text to the others', async () => {
    const { promptForAgent } = await import('../../src/engines/cli/common');
    const input = { text: 'Read it', attachments: [{ id: 'a', kind: 'file' as const, context: 'pdf' as const, name: 'v.pdf', mime: 'application/pdf', path: '/w/v.pdf', text: 'Text of the PDF "v.pdf"' }] };
    expect(promptForAgent(input, { readsPdf: true }).text).toBe('Read it\n\nAttached files (read them as needed):\n- /w/v.pdf');
    expect(promptForAgent(input).text).toBe('Read it\n\n<attachment name="v.pdf" path="/w/v.pdf">\nText of the PDF "v.pdf"\n</attachment>');
  });
});
