// Sessions builder: picking up after a reload (board 7), "Asked you a question" (8b), History's
// session states (8), math in replies (9), file links and pasting a link over words (10).
// Screenshots: r-*.

const now = Date.now();
const at1431 = (() => {
  const d = new Date(now);
  d.setHours(14, 31, 0, 0);
  return d.getTime() > now ? now - 60_000 : d.getTime();
})();
const usage = (input, output, extra = {}) => ({ input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ...extra });
const opus = { providerId: 'anthropic', modelId: 'claude-opus-5-5' };
const providers = [{ id: 'anthropic', name: 'Anthropic', connected: true, models: [{ providerId: 'anthropic', modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 1000000 }] }];

/** A Claude Code turn that a reload cut off in the middle of `npm test`. */
function cutTurn(engine, sessionId) {
  const read = (id, path) => ({ id, type: 'tool', tool: 'Read', callId: `c_${id}`, status: 'completed', title: path, input: { file_path: path }, output: '…', startedAt: at1431 - 90_000, endedAt: at1431 - 89_000 });
  return [
    { id: 'u1', sessionId, role: 'user', createdAt: at1431 - 100_000, parts: [{ id: 'u1p', type: 'text', text: 'Move the VAT tables into a JSON file and load them at start.' }] },
    {
      id: 'a1', sessionId, role: 'assistant', createdAt: at1431 - 95_000, model: opus,
      parts: [
        read('r1', '/work/app/src/vat.ts'), read('r2', '/work/app/src/rates.ts'), read('r3', '/work/app/src/refund.ts'), read('r4', '/work/app/src/config.ts'),
        { id: 'e1', type: 'tool', tool: 'Edit', callId: 'c_e1', status: 'completed', title: '/work/app/src/vat.ts', input: { file_path: '/work/app/src/vat.ts', old_string: 'const RATES = {', new_string: "import rates from './vat-rates.json';" }, output: 'Edited', startedAt: at1431 - 80_000, endedAt: at1431 - 79_000 },
        { id: 'w1', type: 'tool', tool: 'Write', callId: 'c_w1', status: 'completed', title: '/work/app/src/vat-rates.json', input: { file_path: '/work/app/src/vat-rates.json', content: '{}' }, output: 'Wrote', startedAt: at1431 - 70_000, endedAt: at1431 - 69_000 },
        { id: 'b1', type: 'tool', tool: 'Bash', callId: 'c_b1', status: 'error', title: 'npm test', input: { command: 'npm test' }, error: 'Interrupted: VS Code reloaded', startedAt: at1431 - 60_000, endedAt: at1431 },
      ],
    },
  ].map((m) => ({ ...m, sessionId }));
}

export default async function ({ test, open, sleep, slashMenu, assert, fixtures }) {
  await test('r sessions: a turn cut off by a reload shows the card (Claude Code: Continue)', async () => {
    const t = await open();
    const sessionId = 'ses_vat';
    await t.host({
      type: 'state',
      state: {
        ...fixtures.base,
        engine: 'claude-code',
        providers,
        model: opus,
        sessions: [{ id: sessionId, engine: 'claude-code', title: 'VAT tables', createdAt: at1431 - 100_000, updatedAt: at1431 }],
        sessionId,
        messages: cutTurn('claude-code', sessionId),
        sessionMarks: { [`claude-code|${sessionId}`]: { stopped: { at: at1431, startedAt: at1431 - 100_000, messageId: 'u1', files: 2 } } },
      },
    });
    await t.page.waitForSelector('.resume-card');
    const text = await t.text('.resume-card');
    assert.match(text, /Stopped when VS Code reloaded at/);
    assert.match(text, /Claude Code kept what it did so far \(2 files changed\)\. Continue asks it to pick up from there\./);
    assert.match(text, /A step that was cut off may run again\./);
    assert.deepEqual(await t.page.$$eval('.resume-actions button', (els) => els.map((b) => b.textContent)), ['Continue', 'Try again from start', 'Dismiss']);
    // The card replaces the Retry row.
    assert.equal(await t.page.$('.retry-row'), null);
    await sleep(550);
    await t.shot('r-resume-claude-code');
    await t.clearPosted();
    await t.page.click('.resume-actions .btn.primary');
    assert.deepEqual(await t.posted('resumeTurn'), [{ type: 'resumeTurn', action: 'continue' }]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('r sessions: Copilot cannot continue a cut-off reply: Try again only, and why', async () => {
    const t = await open();
    const sessionId = 'ses_lm';
    await t.host({
      type: 'state',
      state: {
        ...fixtures.base,
        engine: 'vscode-lm',
        sessions: [{ id: sessionId, engine: 'vscode-lm', title: 'VAT tables', createdAt: at1431 - 100_000, updatedAt: at1431 }],
        sessionId,
        messages: cutTurn('vscode-lm', sessionId).map((m) => (m.role === 'assistant' ? { ...m, parts: [{ id: 'tx', type: 'text', text: 'I will move the tables into' }] } : m)),
        sessionMarks: { [`vscode-lm|${sessionId}`]: { stopped: { at: at1431, startedAt: at1431 - 100_000 } } },
      },
    });
    await t.page.waitForSelector('.resume-card');
    assert.match(await t.text('.resume-card'), /The reply was cut off and can't be continued: Copilot \/ VS Code models don't keep a half-finished reply\./);
    assert.deepEqual(await t.page.$$eval('.resume-actions button', (els) => els.map((b) => b.textContent)), ['Try again', 'Dismiss']);
    assert.equal(await t.page.$('.resume-note'), null);
    await t.clearPosted();
    await t.page.click('.resume-actions .btn:not(.primary)');
    assert.deepEqual(await t.posted('resumeTurn'), [{ type: 'resumeTurn', action: 'dismiss' }]);
    await t.shot('r-resume-copilot');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('r sessions: a reply that ends with a question gets "Asked you a question"', async () => {
    const t = await open();
    const sessionId = 'ses_deploy';
    await t.host({
      type: 'state',
      state: {
        ...fixtures.base,
        sessions: [{ id: sessionId, engine: 'opencode', title: 'Staging deploy 403', createdAt: now - 900_000, updatedAt: now - 840_000 }],
        sessionId,
        messages: [
          { id: 'q1', sessionId, role: 'user', createdAt: now - 900_000, parts: [{ id: 'q1p', type: 'text', text: 'Why does the deploy fail on staging?' }] },
          {
            id: 'q2', sessionId, role: 'assistant', createdAt: now - 890_000, completedAt: now - 840_000, model: fixtures.base.model, usage: usage(4100, 220, { cost: 0.012 }),
            parts: [
              { id: 'q2b', type: 'tool', tool: 'bash', callId: 'cb', status: 'completed', title: 'npm run deploy:staging', input: { command: 'npm run deploy:staging' }, output: 'AccessDenied: 403', startedAt: now - 880_000, endedAt: now - 870_000 },
              { id: 'q2t', type: 'text', text: 'The bucket policy only allows the prod role. I can either add the staging role to the policy, or switch staging to its own bucket.\n\n**Which do you prefer?**' },
            ],
          },
        ],
        sessionMarks: { [`opencode|${sessionId}`]: { asked: { at: now - 840_000, messageId: 'q2' } } },
      },
    });
    await t.page.waitForSelector('.msg-foot .asked-pill');
    assert.equal(await t.text('.asked-pill'), 'Asked you a question');
    await sleep(550);
    await t.shot('r-asked-question');
    // Answered: the host clears the mark, and the pill goes.
    await t.host({ type: 'patch', patch: { sessionMarks: {} } });
    await t.page.waitForFunction(() => !document.querySelector('.asked-pill'));
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('r sessions: History tabs, stars on top, flags in colour and the row actions', async () => {
    const t = await open();
    const sessions = [
      { id: 'ses_dep', engine: 'opencode', title: 'Staging deploy 403', createdAt: now - 3600_000, updatedAt: now - 14 * 60_000 },
      { id: 'ses_doc', engine: 'opencode', title: 'Write the release notes', createdAt: now - 7200_000, updatedAt: now - 30 * 60_000 },
      { id: 'ses_old', engine: 'opencode', title: 'Old spike: GraphQL gateway', createdAt: now - 9 * 86400_000, updatedAt: now - 8 * 86400_000 },
    ];
    const otherSessions = [
      { id: 'cc_cache', engine: 'claude-code', title: 'Rebuild shared cache', createdAt: now - 3600_000, updatedAt: now - 2 * 60_000 },
      { id: 'cx_rebase', engine: 'codex', title: 'Rebase onto main', createdAt: now - 2 * 86400_000, updatedAt: now - 86400_000 },
      { id: 'cc_lint', engine: 'claude-code', title: 'Fix the lint warnings', createdAt: now - 600_000, updatedAt: now - 60_000 },
    ];
    const attention = [
      { engine: 'claude-code', sessionId: 'cc_cache', title: 'Rebuild shared cache', kind: 'needs', event: 'approval', text: 'Wants to run rm -rf .cache', since: now - 120_000 },
      { engine: 'opencode', sessionId: 'ses_dep', title: 'Staging deploy 403', kind: 'needs', event: 'question', text: 'Asked you a question', since: now - 14 * 60_000 },
      { engine: 'codex', sessionId: 'cx_rebase', title: 'Rebase onto main', kind: 'needs', event: 'question', text: 'Asked you a question', since: now - 86400_000 },
      { engine: 'claude-code', sessionId: 'cc_lint', title: 'Fix the lint warnings', kind: 'working', event: undefined, text: 'Working', since: now - 60_000 },
    ];
    const sessionMarks = {
      'claude-code|cc_cache': { star: true },
      'opencode|ses_dep': { asked: { at: now - 14 * 60_000 } },
      'codex|cx_rebase': { asked: { at: now - 86400_000 } },
      'opencode|ses_doc': { hold: true },
      'opencode|ses_old': { done: true },
    };
    await t.host({ type: 'state', state: { ...fixtures.base, sessions, otherSessions, attention, sessionMarks, sessionId: undefined } });
    await t.page.click('.history-btn');
    await t.page.waitForSelector('.history-tabs');
    assert.deepEqual(await t.page.$$eval('.history-tabs button', (els) => els.map((b) => b.textContent)), ['All 6', 'Needs you 3', 'Working 1', 'On hold 1', 'Done 1']);
    // All: the star first, then what needs you, then what works, then the rest.
    const titles = () => t.page.$$eval('.sheet .row.session .row-title', (els) => els.map((e) => e.textContent.trim()));
    assert.deepEqual(await titles(), ['Rebuild shared cache', 'Staging deploy 403', 'Rebase onto main', 'Fix the lint warnings', 'Write the release notes', 'Old spike: GraphQL gateway']);
    await t.page.click('.history-tabs [data-tab="needs"]');
    await t.page.waitForFunction(() => document.querySelectorAll('.sheet .row.session').length === 3);
    assert.deepEqual(await titles(), ['Rebuild shared cache', 'Staging deploy 403', 'Rebase onto main']);
    assert.deepEqual(await t.page.$$eval('.sheet .row-flag', (els) => els.map((e) => `${e.className.replace('row-flag ', '')}:${e.textContent}`)), ['approval:Waiting for approval', 'asked:Asked you a question', 'asked:Asked you a question']);
    assert.equal(await t.page.$eval('.row-flag.approval', (el) => getComputedStyle(el).color), 'rgb(255, 184, 77)');
    assert.match(await t.text('.history-foot'), /States are kept by OpenHub on this computer\. The CLI's own history doesn't show them\./);
    await t.page.hover('.sheet .row.session:nth-child(2)');
    await sleep(550);
    await t.shot('r-history-needs-you');
    await t.clearPosted();
    await t.page.click('.sheet .row.session:nth-child(2) .state-hold');
    assert.deepEqual(await t.posted('sessionMark'), [{ type: 'sessionMark', engine: 'opencode', sessionId: 'ses_dep', action: 'hold' }]);
    await t.page.click('.sheet .row.session:nth-child(2) .state-star');
    await t.page.click('.sheet .row.session:nth-child(2) .state-done');
    assert.deepEqual((await t.posted('sessionMark')).map((m) => m.action), ['hold', 'star', 'done']);
    // The host answers: held, it leaves Needs you and the badge.
    await t.host({ type: 'patch', patch: { sessionMarks: { ...sessionMarks, 'opencode|ses_dep': { asked: sessionMarks['opencode|ses_dep'].asked, hold: true } } } });
    await t.page.waitForFunction(() => document.querySelectorAll('.sheet .row.session').length === 2);
    await t.page.click('.history-tabs [data-tab="hold"]');
    await t.page.waitForFunction(() => document.querySelectorAll('.sheet .row.session').length === 2);
    await t.page.click('.history-tabs [data-tab="done"]');
    await t.page.waitForFunction(() => document.querySelectorAll('.sheet .row.session').length === 1);
    await t.page.click('.history-tabs [data-tab="all"]');
    await t.page.waitForFunction(() => document.querySelectorAll('.sheet .row.session').length === 6);
    await t.page.hover('.sheet .row.session:first-child');
    await sleep(550);
    await t.shot('r-history-all');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('r sessions: LaTeX math in a reply, with Copy LaTeX; prices stay text', async () => {
    const t = await open();
    const sessionId = 'ses_math';
    const text = 'It uses the standard annuity formula, where $P$ is the amount financed, $r$ the monthly rate and $n$ the number of months:\n\n$$\nM = P \\cdot \\frac{r(1+r)^n}{(1+r)^n - 1}\n$$\n\nWith $P = 1{,}200$, $r = 0.01$ and $n = 12$, that gives $M \\approx 106.62$. Plans cost $5 and $10 a month.\n\nA broken one: $\\frac{1}{$ and code `$HOME$` stay as written.';
    await t.host({
      type: 'state',
      state: {
        ...fixtures.base,
        engine: 'vscode-lm',
        sessions: [{ id: sessionId, engine: 'vscode-lm', title: 'Instalments', createdAt: now - 60_000, updatedAt: now - 30_000 }],
        sessionId,
        messages: [
          { id: 'm1', sessionId, role: 'user', createdAt: now - 60_000, parts: [{ id: 'm1p', type: 'text', text: 'How is the monthly instalment computed?' }] },
          { id: 'm2', sessionId, role: 'assistant', createdAt: now - 55_000, completedAt: now - 30_000, model: fixtures.base.model, usage: usage(900, 160), parts: [{ id: 'm2p', type: 'text', text }] },
        ],
      },
    });
    await t.page.waitForSelector('.math-block .math[data-drawn] .katex-display', { timeout: 10_000 });
    await t.page.waitForFunction(() => document.querySelectorAll('.math[data-math="i"][data-drawn] .katex').length >= 6);
    // Dollar amounts and code are left alone.
    const plain = await t.page.$eval('.msg.assistant .md', (el) => el.textContent);
    assert.match(plain, /Plans cost \$5 and \$10 a month\./);
    assert.equal(await t.page.$eval('.msg.assistant code:not(.math-error code)', (el) => el.textContent), '$HOME$');
    // MathML for screen readers, no links, nothing that runs.
    assert.ok(await t.page.$('.math-block math'));
    assert.equal(await t.page.$('.math a, .math script'), null);
    await document_fonts(t);
    await sleep(550);
    await t.shot('r-math');
    await t.clearPosted();
    await t.page.click('.math-copy');
    assert.deepEqual(await t.posted('copy'), [{ type: 'copy', text: 'M = P \\cdot \\frac{r(1+r)^n}{(1+r)^n - 1}' }]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('r sessions: file links open where chosen; Ctrl/Cmd-click to the side; the / menu row', async () => {
    const t = await open();
    const sessionId = 'ses_round';
    await t.host({
      type: 'state',
      state: {
        ...fixtures.base,
        sessions: [{ id: sessionId, engine: 'opencode', title: 'VAT rounding', createdAt: now - 60_000, updatedAt: now - 30_000 }],
        sessionId,
        messages: [
          { id: 'f1', sessionId, role: 'user', createdAt: now - 60_000, parts: [{ id: 'f1p', type: 'text', text: 'Where is the VAT rounding done?' }] },
          { id: 'f2', sessionId, role: 'assistant', createdAt: now - 55_000, completedAt: now - 30_000, model: fixtures.base.model, usage: usage(900, 60), parts: [{ id: 'f2p', type: 'text', text: 'In [src/vat.ts:57](src/vat.ts#L57), inside `roundHalfUp`. The refund path calls it from [refund.ts:42](src/refund.ts:42).' }] },
        ],
      },
    });
    await t.page.waitForSelector('.md [data-href]');
    await t.clearPosted();
    await t.page.click('.md [data-href]');
    await t.page.keyboard.down('Control');
    await t.page.click('.md [data-href="src/refund.ts:42"]');
    await t.page.keyboard.up('Control');
    assert.deepEqual(await t.posted('openFile'), [
      { type: 'openFile', path: 'src/vat.ts#L57' },
      { type: 'openFile', path: 'src/refund.ts:42', to: 'side' },
    ]);
    await slashMenu(t);
    await t.page.waitForSelector('.cmd-filelinks');
    assert.deepEqual(await t.page.$$eval('.filelinks-seg button', (els) => els.map((b) => `${b.textContent}${b.getAttribute('aria-checked') === 'true' ? '*' : ''}`)), ['Here', 'To the side*', 'Preview']);
    assert.equal(await t.text('.cmd-filelinks-note'), 'Ctrl/Cmd-click always opens to the side.');
    await t.page.$eval('.cmd-filelinks', (el) => el.scrollIntoView({ block: 'center' }));
    await sleep(550);
    await t.shot('r-file-links-menu');
    await t.clearPosted();
    await t.page.click('.filelinks-seg [data-mode="here"]');
    assert.deepEqual(await t.posted('setFileLinks'), [{ type: 'setFileLinks', mode: 'here' }]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('r sessions: pasting a web address over selected words makes a link', async () => {
    const t = await open();
    await t.host({ type: 'state', state: { ...fixtures.base, sessions: [{ id: 'ses_round', engine: 'opencode', title: 'VAT rounding', createdAt: now, updatedAt: now }], sessionId: 'ses_round', messages: [] } });
    await t.page.waitForSelector('textarea');
    await t.page.click('textarea');
    await t.page.keyboard.type('Follow the rounding rules from the tax office.');
    const paste = (text, from, to) =>
      t.page.evaluate(
        (text, from, to) => {
          const box = document.querySelector('textarea');
          box.focus();
          box.setSelectionRange(from, to);
          const data = new DataTransfer();
          data.setData('text/plain', text);
          box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
          return box.value;
        },
        text,
        from,
        to,
      );
    const value = await paste('https://tax.example.gov/vat/rounding', 7, 25);
    assert.equal(value, 'Follow [the rounding rules](https://tax.example.gov/vat/rounding) from the tax office.');
    // Without a selection, a paste is a paste (the browser's own: nothing is changed by OpenHub).
    const caret = value.length;
    assert.equal(await paste('https://example.com', caret, caret), value);
    await sleep(300);
    await t.shot('r-paste-link');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}

/** Wait for KaTeX's web fonts, so the screenshot shows the formula as it will look. */
async function document_fonts(t) {
  await t.page.evaluate(() => document.fonts.ready);
}
