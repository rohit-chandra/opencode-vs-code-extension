// The guard: clean environment notice and hint (A1), protected files panel and Blocked line (A2),
// the dangerous command card (board 3) and Codex's stop card (board 3b). Screenshots: g-*.
const now = Date.now();
const usage = { input: 900, output: 120, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.004 };

const claude = (fixtures) => ({
  ...fixtures.base,
  engine: 'claude-code',
  sessionId: 'ses_g1',
  model: { providerId: 'claude-code', modelId: 'claude-sonnet-5-5' },
  providers: [{ id: 'claude-code', name: 'Claude Code', connected: true, models: [{ providerId: 'claude-code', modelId: 'claude-sonnet-5-5', name: 'Sonnet 5.5', contextWindow: 1000000 }] }],
  sessions: [{ id: 'ses_g1', engine: 'claude-code', title: 'Open PRs', createdAt: now - 60_000, updatedAt: now }],
});

const user = (id, text, at) => ({ id, sessionId: 'ses_g1', role: 'user', createdAt: at, parts: [{ id: `${id}p`, type: 'text', text }] });
const reply = (id, parts, at, model = { providerId: 'claude-code', modelId: 'claude-sonnet-5-5' }) => ({ id, sessionId: 'ses_g1', role: 'assistant', createdAt: at, completedAt: at + 2000, model, usage, parts });

export default async function ({ test, open, sleep, slashMenu, assert, fixtures }) {
  await test('guard: the clean environment notice and the hint for a missing token (A1)', async () => {
    const t = await open('dark', 380, 760);
    const state = claude(fixtures);
    await t.host({
      type: 'state',
      state: {
        ...state,
        messages: [
          user('u1', 'List my open pull requests.', now - 30_000),
          reply('r1', [{ id: 'b1', type: 'tool', tool: 'Bash', callId: 'c1', status: 'error', title: 'gh pr list', input: { command: 'gh pr list' }, error: 'To get started with GitHub CLI, please run:  gh auth login\nnot logged in' }], now - 29_000),
        ],
        guard: {
          ...state.guard,
          notices: {
            'claude-code': {
              engine: 'claude-code',
              removed: [{ name: 'GITHUB_TOKEN', kind: 'token' }, { name: 'AWS_SECRET_ACCESS_KEY', kind: 'key' }, { name: 'NPM_TOKEN', kind: 'token' }],
              kept: [{ name: 'ANTHROPIC_API_KEY', reason: 'Claude Code signs in with it' }],
            },
          },
          hint: { engine: 'claude-code', sessionId: 'ses_g1', cli: 'gh', name: 'GITHUB_TOKEN' },
        },
      },
    });
    await t.page.waitForSelector('.env-notice');
    await sleep(550);
    assert.equal(await t.text('.env-notice .guard-title'), 'Started Claude Code without 3 secrets');
    assert.deepEqual(await t.page.$$eval('.env-list code', (els) => els.map((e) => e.textContent)), ['GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NPM_TOKEN']);
    assert.match(await t.text('.env-notice .guard-foot'), /Kept: ANTHROPIC_API_KEY \(Claude Code signs in with it\)\. Allowing applies to this project\./);
    assert.match(await t.text('.env-hint'), /gh needs GITHUB_TOKEN, which OpenHub kept from the agent\./);
    await t.shot('g-env-notice');
    // Allow from the notice, and from the hint; dismissing goes back to the host.
    await t.clearPosted();
    await t.page.click('.env-list li:nth-child(2) .env-allow');
    await t.page.click('.env-hint .btn.primary');
    await t.page.click('.env-notice .guard-close');
    assert.deepEqual((await t.posted('guard')).map((m) => m.guard), [{ action: 'allowEnv', name: 'AWS_SECRET_ACCESS_KEY' }, { action: 'allowEnv', name: 'GITHUB_TOKEN' }, { action: 'dismissNotice', engine: 'claude-code' }]);
    // A hint of another session is not shown here.
    await t.host({ type: 'patch', patch: { guard: { ...state.guard, hint: { engine: 'claude-code', sessionId: 'ses_other', cli: 'gh', name: 'GITHUB_TOKEN' } } } });
    assert.equal(await t.page.$('.env-hint'), null);
    // Options › Environment… asks the host for the notice again; Protected files opens the panel.
    await slashMenu(t);
    assert.ok(await t.page.$('.cmd-menu [data-row="environment"]'));
    await t.clearPosted();
    await t.page.click('.cmd-menu [data-row="environment"]');
    assert.deepEqual((await t.posted('guard')).map((m) => m.guard), [{ action: 'showNotice' }]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('guard: an opencode server OpenHub did not start says it cannot be cleaned', async () => {
    const t = await open('dark', 380, 760);
    await t.host({ type: 'state', state: { ...fixtures.base, guard: { ...fixtures.base.guard, notices: { opencode: { engine: 'opencode', removed: [], kept: [], external: true } } } } });
    await t.page.waitForSelector('.env-notice.warn');
    assert.match(await t.text('.env-notice'), /OpenHub didn't start this opencode server, so it can't remove variables from it\./);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('guard: the Protected files panel and the Blocked line with Allow once (A2)', async () => {
    const t = await open('dark', 400, 760);
    const state = {
      ...fixtures.base,
      sessionId: 'ses_g1',
      sessions: [{ id: 'ses_g1', engine: 'opencode', title: 'Wrong database', createdAt: now - 60_000, updatedAt: now }],
      messages: [
        user('u1', 'Why does the app use the wrong database?', now - 30_000),
        reply(
          'r1',
          [
            { id: 'rd1', type: 'tool', tool: 'read', callId: 'c1', status: 'completed', title: 'config.ts', input: { filePath: '/work/app/config.ts' }, output: 'export const db = process.env.DATABASE_URL;' },
            { id: 'rd2', type: 'tool', tool: 'read', callId: 'c2', status: 'error', title: '.env', input: { filePath: '/work/app/.env' }, error: 'The user rejected permission to use this specific tool call.' },
            { id: 'tx', type: 'text', text: "I can't open .env, but config.ts reads DATABASE_URL from it. Can you check which host that value points to?" },
          ],
          now - 29_000,
          { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
        ),
      ],
    };
    await t.host({ type: 'state', state });
    await t.page.waitForSelector('.blocked-step');
    assert.equal((await t.text('.blocked-step')).trim(), 'Blocked: read .env (protected file)');
    assert.equal(await t.text('.blocked-card .guard-title'), 'Kept .env from the agent');
    assert.deepEqual(await t.page.$$eval('.blocked-card .btn', (els) => els.map((b) => b.textContent)), ['Allow once', 'Protected files…']);
    await sleep(550);
    await t.shot('g-blocked');
    await t.clearPosted();
    await t.page.click('.blocked-card .btn');
    assert.deepEqual((await t.posted('guard')).map((m) => m.guard), [{ action: 'allowOnce', path: '/work/app/.env' }]);
    // Claude Code cannot allow one read afterwards: only the panel button.
    await t.host({ type: 'patch', patch: { engine: 'claude-code' } });
    assert.deepEqual(await t.page.$$eval('.blocked-card .btn', (els) => els.map((b) => b.textContent)), ['Protected files…']);
    // "Protected files…" opens the panel.
    await t.page.click('.blocked-card .btn');
    await t.page.waitForSelector('.sheet[aria-label="Protected files"]');
    await sleep(550);
    assert.deepEqual(await t.page.$$eval('.pattern-list code', (els) => els.map((e) => e.textContent)), fixtures.base.guard.patterns);
    assert.deepEqual(await t.page.$$eval('.engine-protection:not(.guard-engines) li', (els) => els.map((e) => e.textContent)), [
      'Claude Code · BlockedIts file tools are refused',
      'opencode · BlockedIts file tools are refused',
      'Copilot / VS Code · BlockedThrough MCP tools, refused',
      'Direct BYOK · BlockedThrough MCP tools, refused',
      "Codex · Can't blockCodex doesn't ask OpenHub. Keep its sandbox on.",
    ]);
    assert.match(await t.text('.guard-engines li[data-engine="opencode"]'), /opencode runs commands without asking by default/);
    assert.match(await t.text('.guard-caveat'), /A shell command like cat \.env can still read a file\./);
    await t.shot('g-protected-panel');
    await t.clearPosted();
    await t.page.click('.pattern-list li:nth-child(3) .icon-btn');
    await t.page.click('.protected-switch input');
    const sent = (await t.posted('guard')).map((m) => m.guard);
    assert.deepEqual(sent[0], { action: 'setPatterns', patterns: fixtures.base.guard.patterns.filter((p) => p !== '*.pem') });
    assert.deepEqual(sent[1], { action: 'setProtected', on: false });
    // Reset is off while the list is the default one.
    assert.equal(await t.page.$eval('.sheet .guard-actions .btn:nth-child(2)', (b) => b.disabled), true);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('guard: the Protected files panel in the light theme', async () => {
    const t = await open('light', 400, 760);
    await t.host({ type: 'state', state: { ...fixtures.base, guard: { ...fixtures.base.guard, engines: { ...fixtures.base.guard.engines, opencode: { level: 'none', note: "OpenHub didn't start this opencode server, so its rules are its own", allowOnce: false } } } } });
    await t.host({ type: 'patch', patch: { panel: { name: 'protected', nonce: 901 } } });
    await t.page.waitForSelector('.sheet[aria-label="Protected files"]');
    await sleep(550);
    assert.match(await t.text('.engine-protection li[data-engine="opencode"]'), /Can't block/);
    await t.shot('g-protected-light');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('guard: a dangerous command gets the red card, Deny first and no Always allow (board 3)', async () => {
    const t = await open('dark', 380, 760);
    const state = claude(fixtures);
    await t.host({
      type: 'state',
      state: {
        ...state,
        model: { providerId: 'claude-code', modelId: 'claude-opus-5-5' },
        providers: [{ id: 'claude-code', name: 'Claude Code', connected: true, models: [{ providerId: 'claude-code', modelId: 'claude-opus-5-5', name: 'Opus 5.5', contextWindow: 1000000 }] }],
        sessions: [{ id: 'ses_g1', engine: 'claude-code', title: 'Rebuild', createdAt: now - 60_000, updatedAt: now }],
        activity: 'busy',
        messages: [
          user('u1', 'Clean the build output and rebuild.', now - 30_000),
          { ...reply('r1', [{ id: 'b1', type: 'tool', tool: 'Bash', callId: 'c1', status: 'error', title: 'npm run build', input: { command: 'npm run build' }, error: 'ENOENT ../shared/cache' }, { id: 'tx', type: 'text', text: "The stale cache in the shared folder is the problem. I'll remove it and rebuild." }], now - 29_000), completedAt: undefined },
        ],
        permissions: [
          {
            id: 'per_d',
            sessionId: 'ses_g1',
            kind: 'bash',
            title: 'Run a command: clean',
            detail: 'rm -rf ./dist ../shared/cache',
            callId: 'c2',
            danger: { rule: 'delete outside the project', reason: 'Deletes files outside this project (../shared/cache) with no way back.', emphasis: 'outside this project' },
          },
        ],
      },
    });
    await t.page.waitForSelector('.danger-card');
    await sleep(550);
    assert.equal(await t.text('.danger-title'), 'Dangerous command');
    assert.equal(await t.text('.danger-command'), 'rm -rf ./dist ../shared/cache');
    assert.equal(await t.text('.danger-reason b'), 'outside this project');
    assert.deepEqual(await t.page.$$eval('.danger-card .btn', (els) => els.map((b) => b.textContent)), ['Deny', 'Allow once']);
    assert.match(await t.text('.danger-rules'), /Rules: delete outside the project, force push, reset --hard, drop table, curl \| sh… · Edit in settings/);
    await t.shot('g-danger');
    // Alt+2 (Always allow) and Alt+1 do nothing on it; Alt+3 denies.
    await t.clearPosted();
    await t.page.keyboard.down('Alt');
    await t.page.keyboard.press('Digit1');
    await t.page.keyboard.press('Digit2');
    await t.page.keyboard.press('Digit3');
    await t.page.keyboard.up('Alt');
    assert.deepEqual((await t.posted('permissionReply')).map((m) => m.reply), ['reject']);
    await t.clearPosted();
    await sleep(950);
    await t.page.click('.danger-allow');
    assert.deepEqual((await t.posted('permissionReply')).map((m) => m.reply), ['once']);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('guard: Codex reply stopped on a dangerous command, and the one-time explanation (board 3b)', async () => {
    const t = await open('dark', 380, 760);
    const model = { providerId: 'codex', modelId: 'gpt-6.3-astra' };
    await t.host({
      type: 'state',
      state: {
        ...fixtures.base,
        engine: 'codex',
        engines: fixtures.base.engines.map((e) => (e.engine === 'codex' ? { engine: 'codex', state: 'ready', version: '0.178.0' } : e)),
        sessionId: 'ses_g1',
        model,
        providers: [{ id: 'codex', name: 'Codex', connected: true, models: [{ ...model, name: 'GPT-6.3 Astra', contextWindow: 400000 }] }],
        sessions: [{ id: 'ses_g1', engine: 'codex', title: 'Rebase', createdAt: now - 60_000, updatedAt: now }],
        messages: [user('u1', 'Rebase my branch on main and push it.', now - 30_000), reply('r1', [{ id: 's1', type: 'tool', tool: 'shell', callId: 'c1', status: 'completed', title: 'git rebase main', input: { command: 'git rebase main' }, output: 'Successfully rebased.' }, { id: 's2', type: 'tool', tool: 'shell', callId: 'c2', status: 'error', title: 'git push --force origin main', input: { command: 'git push --force origin main' }, error: 'Stopped.' }], now - 29_000, model)],
        guard: { ...fixtures.base.guard, stops: [{ engine: 'codex', sessionId: 'ses_g1', command: 'git push --force origin main', reason: 'Overwrites the branch on the remote; commits others pushed can be lost.', emphasis: 'Overwrites the branch on the remote' }] },
      },
    });
    await t.page.waitForSelector('.stop-card');
    await sleep(550);
    assert.equal(await t.text('.stop-card .guard-title'), 'Reply stopped: dangerous command');
    assert.match(await t.text('.stop-card .guard-text'), /Codex runs commands without asking OpenHub, so this was stopped as it started\. It may already have run\./);
    assert.deepEqual(await t.page.$$eval('.stop-card .btn', (els) => els.map((b) => b.textContent)), ['Leave stopped', 'Let it continue']);
    assert.match(await t.text('.codex-info'), /With Codex the guard can only stop, not ask first\./);
    await t.shot('g-codex-stop');
    await t.clearPosted();
    await t.page.click('.stop-card .btn:nth-child(2)');
    assert.deepEqual((await t.posted('guard')).map((m) => m.guard), [{ action: 'stopChoice', sessionId: 'ses_g1', choice: 'continued' }]);
    // Full access: the explanation turns into a warning, and the "/" menu says so too.
    await t.host({ type: 'patch', patch: { guard: { ...fixtures.base.guard, codexSandbox: 'danger-full-access', stops: [] } } });
    assert.match(await t.text('.codex-info'), /danger-full-access/);
    await slashMenu(t);
    assert.match(await t.text('.cmd-menu [data-row="codex-sandbox"]'), /Codex sandbox: full access/);
    await t.shot('g-codex-full-access');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}
