// No AI co-author on commits and pull requests: the / menu row with its NEW tag, the
// "Commits and pull requests" sheet, "What counts as an AI line", and the line and card under a
// turn. Screenshots are prefixed `ga-`.
export default async function ({ test, open, sleep, slashMenu, assert, fixtures }) {
  const now = Date.now();
  const git = (patch = {}) => ({ ...fixtures.base.git, ...patch });
  const AI = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';
  const chat = (notes) => ({
    ...fixtures.base,
    sessionId: 'ses_g',
    sessions: [{ id: 'ses_g', engine: 'claude-code', title: 'Fix the token refresh race', createdAt: now - 600_000, updatedAt: now - 60_000 }, ...fixtures.base.sessions],
    messages: [
      { id: 'u1', sessionId: 'ses_g', role: 'user', createdAt: now - 120_000, parts: [{ id: 'u1p', type: 'text', text: 'Commit the fix and open a pull request.' }] },
      {
        id: 'a1',
        sessionId: 'ses_g',
        role: 'assistant',
        createdAt: now - 110_000,
        completedAt: now - 100_000,
        parts: [
          { id: 'a1t', type: 'tool', tool: 'Bash', callId: 'c1', status: 'completed', input: { command: 'git commit -m "Fix the token refresh race"', description: 'Commit' }, output: '[main 3f2a91c] Fix the token refresh race', startedAt: now - 109_000, endedAt: now - 108_000 },
          { id: 'a1u', type: 'tool', tool: 'Bash', callId: 'c2', status: 'completed', input: { command: 'gh pr create --title "Fix the token refresh race" --body "…"', description: 'Open a pull request' }, output: 'https://github.com/acme/app/pull/42', startedAt: now - 107_000, endedAt: now - 105_000 },
          { id: 'a1p', type: 'text', text: 'Committed the fix as 3f2a91c and opened pull request #42.' },
        ],
      },
    ],
    git: git({ removed: 3, notes }),
  });
  const commitNote = { id: 'git_1', sessionId: 'ses_g', replyId: 'a1', kind: 'commit', commit: '3f2a91c', lines: ['Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>'] };
  const prNote = (state = 'open', error) => ({ id: 'git_2', sessionId: 'ses_g', replyId: 'a1', kind: 'pr', lines: [AI], pr: { number: 42, url: 'https://github.com/acme/app/pull/42', title: 'Fix the token refresh race', state, error } });
  const actions = async (t) => (await t.posted('git')).map((m) => m.action);

  for (const [width, theme] of [[400, 'dark'], [400, 'light'], [300, 'dark'], [300, 'light']]) {
    await test(`ai co-author: the / menu row carries NEW until it is clicked (${width} px, ${theme})`, async () => {
      const t = await open(theme, width, 760);
      await t.host({ type: 'state', state: { ...fixtures.base, newFeatures: ['gitAttribution'] } });
      await slashMenu(t);
      const row = '.cmd-menu [data-row="git-attribution"]';
      await t.page.waitForSelector(row);
      assert.match(await t.text(`${row} .cmd-label`), /^AI co-author/);
      assert.equal(await t.text(`${row} .new-tag`), 'NEW');
      assert.equal(await t.text(`${row} .cmd-value-text`), 'Off');
      // It sits under Options, right above Protected files.
      assert.equal(await t.page.$eval(row, (el) => el.nextElementSibling?.dataset.row), 'protected');
      const fits = await t.page.$eval(row, (el) => el.scrollWidth <= el.clientWidth + 1);
      assert.ok(fits, `the row fits at ${width} px`);
      await t.page.$eval(row, (el) => el.scrollIntoView({ block: 'center' }));
      await sleep(550);
      await t.shot(`ga-01-menu-row-${width}-${theme}`);
      await t.clearPosted();
      await t.page.click(row);
      const seen = await t.posted('seenFeature');
      assert.deepEqual(seen.map((m) => m.id), ['gitAttribution']);
      await t.page.waitForSelector('.sheet[aria-label="Commits and pull requests"]');
      // The host drops it from newFeatures: the tag is gone, and stays gone.
      await t.host({ type: 'patch', patch: { newFeatures: [] } });
      await t.page.keyboard.press('Escape');
      await slashMenu(t);
      assert.equal(await t.page.$(`${row} .new-tag`), null);
      await t.clearPosted();
      await t.page.click(row);
      assert.deepEqual(await t.posted('seenFeature'), []);
      assert.deepEqual(t.consoleErrors, []);
      await t.page.close();
    });

    await test(`ai co-author: the sheet (${width} px, ${theme})`, async () => {
      const t = await open(theme, width, 1210);
      await t.host({ type: 'state', state: { ...fixtures.base, git: git({ removed: 3, vscodeCoAuthor: 'off' }) } });
      await t.host({ type: 'patch', patch: { panel: { name: 'git', nonce: 7100 + width } } });
      await t.page.waitForSelector('.sheet[aria-label="Commits and pull requests"]');
      await sleep(550);
      assert.deepEqual((await actions(t)).slice(0, 1), [{ kind: 'refresh' }]);
      assert.equal(await t.page.$eval('.git-choice[data-mode="off"]', (el) => el.getAttribute('aria-checked')), 'true');
      assert.deepEqual(await t.page.$$eval('.git-engines li', (els) => els.map((e) => e.dataset.engine)), ['opencode', 'claude-code', 'codex', 'vscode-lm', 'direct']);
      assert.match(await t.text('.git-engines li[data-engine="claude-code"]'), /Claude Code · Its own setting \+ hook/);
      assert.match(await t.text('[data-removed]'), /Removed in this workspace: 3 lines/);
      assert.match(await t.text('.git-vscode'), /VS Code’s Git · Add AI co-authorOffOpen setting/);
      assert.match(await t.text('.git-caveat'), /skips git hooks/);
      const overflow = await t.page.$eval('.sheet-body', (el) => (el.scrollWidth > el.clientWidth + 1 ? [...el.querySelectorAll('*')].filter((c) => c.getBoundingClientRect().right > el.getBoundingClientRect().right + 1).map((c) => c.className + ':' + c.tagName).slice(0, 8).join(' ') : false));
      assert.equal(overflow, false, `nothing runs off the side at ${width} px`);
      await t.shot(`ga-02-sheet-${width}-${theme}`);
      await t.clearPosted();
      await t.page.click('.git-choice[data-mode="on"]');
      await t.page.click('.git-scope .git-link');
      const checks = await t.page.$$('.git-check input');
      await checks[0].click();
      await checks[1].click();
      await t.page.click('.git-vscode .git-link');
      assert.deepEqual(await actions(t), [{ kind: 'setMode', mode: 'on' }, { kind: 'workspaceSettings' }, { kind: 'checkPullRequests', on: false }, { kind: 'outside', on: true }, { kind: 'openSetting', key: 'git.addAICoAuthor' }]);
      // On: the engines add their own line, and the scope line follows the setting.
      await t.host({ type: 'patch', patch: { git: git({ mode: 'on', workspaceScoped: true, vscodeCoAuthor: 'chatAndAgent' }) } });
      assert.match(await t.text('.git-engines li[data-engine="codex"]'), /Adds its own line/);
      assert.match(await t.text('.git-scope'), /Set for this workspace/);
      assert.match(await t.text('.git-vscode'), /Chat and agent/);
      // What counts as an AI line, and back.
      await t.page.click('.git-row:not(.git-scope):not(.git-vscode) .git-link');
      await t.page.waitForSelector('.sheet[aria-label="What counts as an AI line"]');
      await sleep(550);
      assert.match(await t.text('.sheet'), /Co-authored-by: Priya Raman <priya@example.com>/);
      assert.match(await t.text('.sheet'), /opencodeHub\.git\.attributionPatterns/);
      await t.shot(`ga-03-what-counts-${width}-${theme}`);
      await t.page.click('.sheet-back');
      await t.page.waitForSelector('.sheet[aria-label="Commits and pull requests"]');
      assert.deepEqual(t.consoleErrors, []);
      await t.page.close();
    });

    await test(`ai co-author: the commit line and the pull request card under the turn (${width} px, ${theme})`, async () => {
      const t = await open(theme, width, 900);
      await t.host({ type: 'state', state: chat([commitNote, prNote()]) });
      await t.page.waitForSelector('.git-card');
      await t.page.$eval('.git-card', (el) => el.scrollIntoView({ block: 'end' }));
      await sleep(550);
      assert.match(await t.text('[data-git-note="commit"]'), /Commit 3f2a91c · removed Co-Authored-By: Claude Sonnet 5\.5/);
      assert.equal(await t.text('.git-card-title'), 'Pull request #42 has an AI line');
      assert.equal(await t.text('.git-card .git-strike'), AI);
      const fits = await t.page.$eval('.git-card', (el) => el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll('button')].every((b) => b.getBoundingClientRect().right <= el.getBoundingClientRect().right + 0.5));
      assert.ok(fits, `the card fits at ${width} px`);
      await t.shot(`ga-04-chat-card-${width}-${theme}`);
      await t.clearPosted();
      await t.page.click('.git-actions .btn.primary');
      await t.page.click('.git-actions .btn:not(.primary)');
      await t.page.click('.git-actions .git-link');
      assert.deepEqual(await actions(t), [{ kind: 'prRemove', id: 'git_2' }, { kind: 'prKeep', id: 'git_2' }, { kind: 'checkPullRequests', on: false }]);
      // Working, failed (with the reason and what to do), then done: a quiet line.
      await t.host({ type: 'patch', patch: { git: git({ notes: [commitNote, prNote('working')] }) } });
      assert.equal(await t.text('.git-actions .btn.primary'), 'Removing…');
      await t.host({ type: 'patch', patch: { git: git({ notes: [commitNote, prNote('failed', 'gh pr edit failed: not signed in. Check that gh is signed in (gh auth status), then try again.')] }) } });
      assert.match(await t.text('.git-error'), /gh auth status/);
      await t.host({ type: 'patch', patch: { git: git({ notes: [commitNote, prNote('removed')] }) } });
      assert.equal(await t.page.$('.git-card'), null);
      assert.match(await t.text('[data-git-note="pr"]'), /Pull request #42: AI line removed/);
      // Another session's notes are not drawn here.
      await t.host({ type: 'patch', patch: { git: git({ notes: [{ ...commitNote, sessionId: 'other' }] }) } });
      assert.equal(await t.page.$('.git-notes'), null);
      assert.deepEqual(t.consoleErrors, []);
      await t.page.close();
    });
  }
}
