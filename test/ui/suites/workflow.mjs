// Workflow features: monthly spend and budget (boards 1, 1b), debugger as context (5),
// failing tests (6), goal mode (4, 4b). Screenshots are prefixed `w-`.

const now = Date.now();

const spend = {
  month: '2026-12',
  name: 'December',
  resets: '1 Jan',
  lastDay: '31 Dec',
  counted: 34.1,
  billed: 34.1,
  subscriptionValue: 129,
  budget: 50,
  percent: 68.2,
  warnAt: [70, 85],
  projected: 62.4,
  passesOn: '24 Dec',
  countSubscriptions: false,
  billedLines: [
    { key: 'b1', name: 'Anthropic', via: 'Direct BYOK', billing: 'billed', engine: 'direct', cost: 21.4, requests: 40, providerId: 'anthropic' },
    { key: 'b2', name: 'OpenAI', via: 'Codex · API key', billing: 'billed', engine: 'codex', cost: 9.25, requests: 12, providerId: 'openai' },
    { key: 'b3', name: 'xAI', via: 'opencode', billing: 'billed', engine: 'opencode', cost: 3.45, requests: 5, providerId: 'xai' },
  ],
  subscriptionLines: [
    { key: 's1', name: 'Claude account', via: 'Claude Code', billing: 'subscription', engine: 'claude-code', cost: 88, requests: 90, providerId: 'claude-code' },
    { key: 's2', name: 'ChatGPT account', via: 'Codex', billing: 'subscription', engine: 'codex', cost: 41, requests: 30, providerId: 'openai' },
    { key: 's3', name: 'GitHub Copilot', via: 'VS Code models', billing: 'requests', engine: 'vscode-lm', cost: 0, requests: 212, providerId: 'copilot' },
  ],
};

const reply = (id, text, extra = {}) => ({ id, sessionId: 'ses_w', role: 'assistant', createdAt: now - 30_000, completedAt: now - 20_000, model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' }, parts: [{ id: `${id}t`, type: 'text', text }], ...extra });
const userMsg = (id, text) => ({ id, sessionId: 'ses_w', role: 'user', createdAt: now - 40_000, parts: [{ id: `${id}t`, type: 'text', text }] });

export default async function ({ test, open, sleep, slashMenu, assert, fixtures }) {
  const wf = (patch) => ({ ...fixtures.base.workflow, ...patch });

  await test('w: usage panel Month view, budget and export (board 1)', async () => {
    const t = await open();
    await t.host({ type: 'state', state: { ...fixtures.base, usage: fixtures.usageSummary, workflow: wf({ spend, budget: { ...fixtures.base.workflow.budget, monthly: 50 } }) } });
    await t.host({ type: 'patch', patch: { panel: { name: 'usage', nonce: 901 } } });
    await t.page.waitForSelector('.wf-month');
    await sleep(550);
    assert.equal(await t.text('.wf-month-name'), 'December resets 1 Jan');
    assert.equal(await t.text('.wf-big'), '$34.10');
    assert.equal(await t.text('.wf-of'), 'of $50 budget · 68%');
    assert.equal(await t.text('.wf-pace'), 'At this pace: about $62 by 31 Dec');
    const amounts = await t.page.$$eval('.wf-amount', (els) => els.map((e) => e.textContent));
    assert.deepEqual(amounts, ['$21.40', '$9.25', '$3.45', '≈ $88 value', '≈ $41 value', '212 requests']);
    assert.equal(await t.page.$$eval('.wf-tick', (els) => els.length), 2);
    assert.ok((await t.posted('workflow')).some((m) => m.action.kind === 'spendRefresh'));
    await t.shot('w-1-usage-month');
    await t.page.$$eval('.wf-actions .btn', (els) => els.find((e) => e.textContent === 'Export CSV').click());
    assert.ok((await t.posted('workflow')).some((m) => m.action.kind === 'spendExport'));
    // The other tabs keep what the panel showed before.
    await t.page.$$eval('.wf-tabs button', (els) => els.find((e) => e.textContent === 'All time').click());
    await t.page.waitForSelector('.usage-table');
    await t.shot('w-1-usage-alltime');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('w: budget warning card and Set budget popup (board 1b)', async () => {
    const t = await open();
    const card = { month: '2026-12', level: '85', text: "86% of this month's $50 budget used ($43.10). At this pace you pass it around 24 Dec.", over: false };
    await t.host({
      type: 'state',
      state: { ...fixtures.base, sessionId: 'ses_w', messages: [userMsg('u1', 'Add VAT handling to the refund flow.'), reply('a1', 'Refunds now apply the VAT rate of the original order. Tests pass.')], workflow: wf({ budgetCard: card, budget: { ...fixtures.base.workflow.budget, monthly: 50, perProvider: { anthropic: 30 } } }) },
    });
    await t.page.waitForSelector('.wf-warn-card');
    assert.equal(await t.text('.wf-warn-card b'), "86% of this month's $50 budget used ($43.10).");
    await t.page.$$eval('.wf-warn-card .btn', (els) => els.find((e) => e.textContent === 'Change budget').click());
    await t.page.waitForSelector('.wf-budget-pop');
    await sleep(550);
    assert.equal(await t.page.$eval('.wf-budget-pop input', (el) => el.value), '50');
    await t.shot('w-1b-budget-warning');
    await t.page.$eval('.wf-budget-pop input', (el) => {
      el.value = '';
    });
    await t.page.type('.wf-budget-pop input', '60');
    await t.page.$$eval('.wf-budget-pop .btn', (els) => els.find((e) => e.textContent === 'Save').click());
    const saved = (await t.posted('workflow')).find((m) => m.action.kind === 'budgetSave');
    assert.deepEqual(saved.action, { kind: 'budgetSave', monthly: 60, warnAt: [70, 85], countSubscriptions: false, askAtLimit: true });
    await t.page.waitForFunction(() => !document.querySelector('.wf-budget-pop'));
    await t.page.$$eval('.wf-warn-card .btn', (els) => els.find((e) => e.textContent === 'Dismiss').click());
    assert.ok((await t.posted('workflow')).some((m) => m.action.kind === 'budgetDismiss'));
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('w: debug session in the + menu and its chip (board 5)', async () => {
    const t = await open();
    const state = { ...fixtures.base, sessionId: 'ses_w', messages: [userMsg('u1', 'Refunds crash for orders with a coupon.'), reply('a1', "Can you reproduce it in the debugger? I'll read the paused state.")] };
    // Not paused: greyed, with what to do.
    await t.host({ type: 'state', state });
    await t.page.click('.plus-btn');
    await t.page.waitForSelector('.plus-menu');
    const idle = await t.page.$$eval('.plus-menu .menu-item', (els) => els.map((e) => e.textContent));
    assert.ok(idle.includes('Debug sessionStart debugging and pause first'));
    await t.page.keyboard.press('Escape');
    await t.host({ type: 'patch', patch: { workflow: wf({ debug: { file: 'refund.ts', line: 42 }, lastTests: { label: '2 failed · refund.test.ts · vitest', at: now } }) } });
    await t.page.click('.plus-btn');
    await t.page.waitForSelector('.plus-menu');
    await sleep(550);
    const labels = await t.page.$$eval('.plus-menu .menu-item', (els) => els.map((e) => e.textContent));
    assert.ok(labels.includes('Debug sessionPaused at refund.ts:42 · call stack, variables, exception'));
    await t.shot('w-5-debug-menu');
    await t.page.$$eval('.plus-menu .menu-item', (els) => els.find((e) => e.textContent.startsWith('Debug session')).click());
    assert.ok((await t.posted('workflow')).some((m) => m.action.kind === 'addDebug'));
    // What the host adds: one chip that names where it stopped.
    await t.host({ type: 'patch', patch: { attachments: [{ id: 'd1', kind: 'selection', context: 'debug', name: 'Debug: refund.ts:42', label: 'Paused · refund.ts:42 · TypeError · 6 variables', mime: 'text/plain', text: 'x' }] } });
    await t.page.type('textarea', 'It stopped here. Why is coupon undefined?');
    await t.page.waitForSelector('.chip.context-chip.debug');
    assert.equal(await t.text('.chip.context-chip.debug span'), 'Paused · refund.ts:42 · TypeError · 6 variables');
    await t.shot('w-5-debug-chip');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('w: failing test run card and chip (board 6)', async () => {
    const t = await open();
    await t.host({ type: 'state', state: { ...fixtures.base, engine: 'codex', engines: fixtures.base.engines.map((e) => (e.engine === 'codex' ? { engine: 'codex', state: 'ready', version: '0.178.0' } : e)), model: { providerId: 'openai', modelId: 'gpt-6.3' }, workflow: wf({ testCard: { id: 't1', headline: '2 tests failed in the terminal run', runner: 'vitest' }, lastTests: { label: '2 failed · refund.test.ts · vitest', at: now } }) } });
    await t.page.waitForSelector('.wf-test-card');
    await sleep(550);
    assert.equal(await t.text('.wf-test-card .wf-title'), '2 tests failed in the terminal run');
    assert.equal(await t.page.$('.wf-test-card .wf-note.warn'), null);
    await t.shot('w-6-tests-card');
    await t.page.$$eval('.wf-test-card .btn', (els) => els.find((e) => e.textContent === 'Fix with OpenHub').click());
    assert.ok((await t.posted('workflow')).some((m) => m.action.kind === 'testCardFix'));
    // What the host does next: the card goes, the chip and the prefilled text come.
    await t.host({ type: 'patch', patch: { workflow: wf({ lastTests: { label: '2 failed · refund.test.ts · vitest', at: now } }), attachments: [{ id: 't1', kind: 'selection', context: 'tests', name: 'Tests: npx vitest', label: '2 failed · refund.test.ts · vitest', mime: 'text/plain', text: 'x' }] } });
    await t.host({ type: 'insertText', text: 'Fix these failing tests, then rerun them.' });
    await t.page.waitForSelector('.chip.context-chip.tests');
    assert.equal(await t.page.$eval('textarea', (el) => el.value), 'Fix these failing tests, then rerun them.');
    await t.shot('w-6-tests-chip');
    // Copilot cannot run them: the card says so.
    await t.host({ type: 'patch', patch: { engine: 'vscode-lm', attachments: [], workflow: wf({ testCard: { id: 't2', headline: 'Tests failed in the terminal run', runner: 'pytest' } }) } });
    await t.page.waitForSelector('.wf-test-card .wf-note.warn');
    assert.equal(await t.text('.wf-test-card .wf-note.warn'), "Copilot / VS Code models can't run tests: you'll rerun them yourself.");
    await t.shot('w-6-tests-card-copilot');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('w: goal card and composer chip while it runs, and when reached (board 4)', async () => {
    const t = await open();
    const goal = {
      id: 'g1', engine: 'opencode', sessionId: 'ses_w', text: 'Make the refund tests pass.', check: 'npm test', maxRounds: 5, maxCost: 2, startedAt: Date.now() - 252_000, cost: 0.38, costKnown: true, status: 'running',
      rounds: [{ n: 1, status: 'failed', failing: 7 }, { n: 2, status: 'failed', failing: 2 }, { n: 3, status: 'working' }],
    };
    await t.host({ type: 'state', state: { ...fixtures.base, activity: 'busy', sessionId: 'ses_w', messages: [userMsg('u1', 'Make the refund tests pass.'), reply('a1', 'Ran npm test — 7 failing. Edited refund.ts and vat.ts.')], workflow: wf({ goal }) } });
    await t.page.waitForSelector('.wf-goal-card');
    await sleep(550);
    assert.equal(await t.text('.wf-goal-card .wf-title'), 'Goal · round 3 of 5');
    assert.deepEqual(await t.page.$$eval('.wf-round-note', (els) => els.map((e) => e.textContent)), ['7 failing', '2 failing', 'fixing…']);
    assert.match(await t.text('.wf-goal-card .wf-meta'), /^4m 1\ds · \$0\.38$/);
    assert.equal(await t.text('.wf-goal-chip span'), 'Goal: until npm test passes · max 5 rounds · $2');
    assert.equal(await t.page.$eval('textarea', (el) => el.placeholder), 'Steer the goal, or wait for it to finish');
    await t.shot('w-4-goal-running');
    await t.page.$$eval('.wf-goal-card .btn', (els) => els.find((e) => e.textContent === 'Steer…').click());
    assert.equal(await t.page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');
    await t.page.$$eval('.wf-goal-card .btn', (els) => els.find((e) => e.textContent === 'Stop goal').click());
    assert.ok((await t.posted('workflow')).some((m) => m.action.kind === 'goalStop'));
    // Reached: the card says how long and what it cost; the chip goes.
    await t.host({ type: 'patch', patch: { activity: 'idle', workflow: wf({ goal: { ...goal, status: 'reached', endedAt: goal.startedAt + 252_000, reason: '`npm test` passes.', rounds: [...goal.rounds.slice(0, 2), { n: 3, status: 'passed' }] } }) } });
    await t.page.waitForFunction(() => document.querySelector('.wf-goal-card .wf-title')?.textContent === 'Goal reached in 3 rounds');
    assert.equal(await t.page.$('.wf-goal-chip'), null);
    await t.shot('w-4-goal-reached');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('w: /goal popup, and greyed out for Copilot (board 4b)', async () => {
    const t = await open();
    await t.host({ type: 'state', state: { ...fixtures.base, commands: [...fixtures.base.commands, { name: 'goal', description: 'Work toward a goal', source: 'builtin', argumentHint: '<what should be done>' }] } });
    await t.page.type('textarea', '/goal');
    await t.page.waitForSelector('.wf-goal-pop');
    assert.equal(await t.page.$('.popup'), null, 'the command list gives way to the goal popup');
    assert.equal(await t.page.$eval('.wf-goal-pop input', (el) => el.value), 'npm test');
    assert.ok((await t.posted('workflow')).some((m) => m.action.kind === 'goalPrepare'));
    assert.equal(await t.page.$eval('.wf-goal-pop .btn.primary', (el) => el.disabled), true, 'Start needs a goal');
    await sleep(550);
    await t.shot('w-4b-goal-setup');
    await t.page.type('textarea', ' Make the refund tests pass.');
    await t.page.waitForFunction(() => document.querySelector('.wf-goal-pop .btn.primary')?.disabled === false);
    await t.clearPosted();
    await t.page.keyboard.press('Enter');
    const start = (await t.posted('workflow')).find((m) => m.action.kind === 'goalStart');
    assert.deepEqual(start.action, { kind: 'goalStart', text: 'Make the refund tests pass.', check: 'npm test', maxRounds: 5, maxCost: 2 });
    assert.equal((await t.posted('send')).length, 0, '/goal is never sent as a message');
    assert.equal(await t.page.$eval('textarea', (el) => el.value), '');

    // Copilot: the command is listed greyed out with the reason, and picking it does nothing.
    await t.host({ type: 'patch', patch: { engine: 'vscode-lm', model: { providerId: 'copilot', modelId: 'gpt-6.2' } } });
    await t.page.type('textarea', '/go');
    await t.page.waitForSelector('.popup-item.wf-greyed');
    assert.equal(await t.text('.popup-item.wf-greyed .popup-desc'), "Not with Copilot / VS Code models: they can't edit files or run commands. Use opencode, Claude Code or Codex.");
    await sleep(550);
    await t.shot('w-4b-goal-copilot');
    await t.page.keyboard.press('Enter');
    assert.equal(await t.page.$('.wf-goal-pop'), null);
    await t.page.keyboard.press('Escape');
    // The "/" menu's Goal row is greyed with the same reason.
    await t.page.$eval('textarea', (el) => (el.value = ''));
    await slashMenu(t);
    assert.match(await t.text('.cmd-menu [data-row="goal"]'), /Not with Copilot/);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}
