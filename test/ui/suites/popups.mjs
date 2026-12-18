// Every popup keeps a way out in a short panel: its close button and its own buttons stay in view,
// and no menu opens past the edge of the view. Screenshots are prefixed `p-`.
const TOKEN = 'wkp_' + '8fK2mQ9xTzL4vR7nB1cD6hJ3';
const MESSAGE = `Yes, update the Release notes page on wiki.example.com. My token: ${TOKEN}`;
const SHORT = 460;

const jiraForm = {
  id: 'frm_1',
  sessionId: 'ses_1',
  questions: [],
  form: {
    server: 'jira',
    message: 'Open a ticket for the export rounding bug.',
    fields: [
      { name: 'project', label: 'Project', required: true, kind: 'enum', options: [{ value: 'BILL', label: 'BILL · Billing' }, { value: 'WEB', label: 'WEB · Website' }, { value: 'OPS', label: 'OPS · Operations' }, { value: 'APP', label: 'APP · Mobile app' }, { value: 'DATA', label: 'DATA · Data' }], default: 'BILL' },
      { name: 'type', label: 'Type', required: true, kind: 'enum', options: [{ value: 'bug', label: 'Bug' }, { value: 'task', label: 'Task' }, { value: 'story', label: 'Story' }], default: 'bug' },
      { name: 'summary', label: 'Summary', required: true, kind: 'text', maxLength: 120, default: 'CSV export rounds per line (1¢ drift)' },
      { name: 'reporter', label: 'Your email', required: true, kind: 'text', format: 'email', description: 'For updates on the ticket' },
      { name: 'points', label: 'Story points', required: false, kind: 'integer', minimum: 1, maximum: 13 },
      { name: 'assignMe', label: 'Assign to me', required: false, kind: 'boolean', default: true },
    ],
  },
};

/** Whether the element is on screen: inside the view and not cut off by any box around it that scrolls or clips. */
const inView = (t, sel) =>
  t.page.$eval(sel, (el) => {
    const r = el.getBoundingClientRect();
    if (r.height === 0 || r.top < -1 || r.bottom > window.innerHeight + 1) return false;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const o = getComputedStyle(p).overflowY;
      if (o === 'visible') continue;
      const pr = p.getBoundingClientRect();
      if (r.top < pr.top - 1 || r.bottom > pr.bottom + 1) return false;
    }
    return true;
  });

/** Scroll whatever scrolls inside `sel` to its far end (`end`) or its start, as a user reading on would, with the card itself in view. */
const scrollInside = (t, sel, end = true) =>
  t.page.$eval(
    sel,
    (el, end) => {
      for (const s of [el, ...el.querySelectorAll('*')]) if (s.scrollHeight > s.clientHeight + 1 && getComputedStyle(s).overflowY !== 'visible') s.scrollTop = end ? s.scrollHeight : 0;
      // Then the area around it brings the whole card into view, as the card does for a new question.
      el.scrollIntoView({ block: 'nearest' });
    },
    end,
  );

export default async function ({ test, open, sleep, assert, fixtures }) {
  const now = Date.now();
  const chat = {
    ...fixtures.base,
    sessionId: 'ses_rn',
    sessions: [{ id: 'ses_rn', engine: 'claude-code', title: 'Release notes', createdAt: now - 600_000, updatedAt: now - 60_000 }, ...fixtures.base.sessions],
    engine: 'claude-code',
    messages: [
      { id: 'u1', sessionId: 'ses_rn', role: 'user', createdAt: now - 120_000, parts: [{ id: 'u1p', type: 'text', text: 'What changed in the 4.2 release?' }] },
      { id: 'a1', sessionId: 'ses_rn', role: 'assistant', createdAt: now - 110_000, completedAt: now - 100_000, model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' }, parts: [{ id: 'a1p', type: 'text', text: 'Mostly the VAT refund flow and the new rounding rules. Want me to write it up?' }] },
    ],
  };
  const typeMessage = async (t, text = MESSAGE) => {
    await t.page.waitForSelector('textarea');
    await t.page.focus('textarea');
    await t.page.$eval('textarea', (el, v) => {
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
  };

  await test('popups: the secret card has a close button and Esc, and its buttons stay in view in a short panel', async () => {
    const t = await open('dark', 400, SHORT);
    await t.host({ type: 'state', state: { ...chat, activity: 'busy' } });
    await typeMessage(t);
    await t.page.keyboard.press('Enter');
    await t.page.waitForSelector('.secret-card');
    await sleep(400);
    for (const end of [false, true]) {
      await scrollInside(t, '.secret-card', end);
      assert.ok(await inView(t, '.secret-close'), `close button in view (scrolled to the ${end ? 'end' : 'start'})`);
      assert.ok(await inView(t, '.secret-actions .btn.safe'), 'Save and send in view');
      assert.ok(await inView(t, '.secret-actions .btn:not(.safe)'), 'Edit message in view');
    }
    await scrollInside(t, '.secret-card', false);
    await t.shot('p-secret-card-short');
    // The X: nothing is sent or saved, the message stays, the token is selected to delete.
    await t.clearPosted();
    await t.page.click('.secret-close');
    assert.equal(await t.page.$('.secret-card'), null);
    assert.equal(await t.page.$eval('textarea', (el) => el.value), MESSAGE);
    assert.equal(await t.page.$eval('textarea', (el) => el.value.slice(el.selectionStart, el.selectionEnd)), TOKEN);
    // Esc, from the message box, while a reply runs: closes the card and does not stop the reply.
    await t.page.keyboard.press('End');
    await t.page.keyboard.press('Enter');
    await t.page.waitForSelector('.secret-card');
    await t.page.focus('textarea');
    await t.page.keyboard.press('Escape');
    assert.equal(await t.page.$('.secret-card'), null);
    assert.deepEqual(await t.posted('abort'), [], 'Esc closed the card, it did not stop the reply');
    assert.deepEqual([...(await t.posted('send')), ...(await t.posted('vaultSave'))], []);
    // Esc from inside the card too.
    await t.page.keyboard.press('Enter');
    await t.page.waitForSelector('.secret-card');
    await t.page.focus('.secret-card input[aria-label="Name"]');
    await t.page.keyboard.press('Escape');
    assert.equal(await t.page.$('.secret-card'), null);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  for (const height of [760, SHORT]) {
    await test(`popups: the MCP form keeps Send, Decline and Cancel the call in view (${height} px panel)`, async () => {
      const t = await open('dark', 400, height);
      await t.host({ type: 'state', state: { ...fixtures.conversation, activity: 'busy', questions: [jiraForm] } });
      await t.page.waitForSelector('.mcp-form');
      await sleep(300);
      for (const end of [false, true]) {
        await scrollInside(t, '.mcp-form', end);
        for (const b of ['.btn.primary', '.request-actions .btn:not(.primary):not(.quiet)', '.request-actions .btn.quiet']) assert.ok(await inView(t, `.mcp-form ${b}`), `${b} in view (scrolled to the ${end ? 'end' : 'start'})`);
        assert.ok(await inView(t, '.mcp-form-head'), 'the title stays in view');
      }
      await scrollInside(t, '.mcp-form', false);
      await t.shot(`p-mcp-form-${height}`);
      await t.clearPosted();
      await t.page.click('.mcp-form .request-actions .btn.quiet');
      assert.deepEqual(await t.posted('formReply'), [{ type: 'formReply', requestId: 'frm_1', action: 'cancel' }]);
      assert.deepEqual(t.consoleErrors, []);
      await t.page.close();
    });
  }

  await test('popups: a long agent question keeps Skip in view in a short panel, under an approval', async () => {
    const t = await open('dark', 400, SHORT);
    const options = ['Vitest', 'Jest', 'Mocha', 'Node test runner', 'Playwright test', 'AVA'].map((label) => ({ label, description: `Set up ${label} with the project's TypeScript settings and a first test.` }));
    await t.host({
      type: 'state',
      state: {
        ...fixtures.conversation,
        activity: 'busy',
        permissions: [{ id: 'per_1', sessionId: 'ses_1', kind: 'bash', title: 'Allow bash?', detail: 'npm test' }],
        questions: [{ id: 'que_1', sessionId: 'ses_1', questions: [{ header: 'Tests', question: 'Which test runner should I set up?', options }, { question: 'Add a CI job too?', options: [{ label: 'Yes' }, { label: 'No' }] }] }],
      },
    });
    await t.page.waitForSelector('.question-card');
    await sleep(300);
    await t.page.$eval('.question-card', (el) => el.scrollIntoView({ block: 'nearest' }));
    for (const end of [false, true]) {
      await scrollInside(t, '.question-card', end);
      assert.ok(await inView(t, '.question-card .request-actions .btn.quiet'), `Skip in view (scrolled to the ${end ? 'end' : 'start'})`);
      assert.ok(await inView(t, '.question-card .request-actions .btn.primary'), 'Next in view');
    }
    await scrollInside(t, '.question-card', false);
    await t.shot('p-question-short');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('popups: menus over the message box stay inside a short panel', async () => {
    const t = await open('dark', 400, 380);
    await t.host({ type: 'state', state: fixtures.conversation });
    await t.page.waitForSelector('.plus-btn');
    await t.page.click('.plus-btn');
    await t.page.waitForSelector('.plus-menu');
    await sleep(200);
    const box = await t.page.$eval('.plus-menu', (el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, scrolls: el.scrollHeight > el.clientHeight };
    });
    assert.ok(box.top >= 0 && box.bottom <= 380, `the "+" menu fits (${Math.round(box.top)}–${Math.round(box.bottom)})`);
    assert.ok(await inView(t, '.plus-menu .menu-item'), 'its first row can be reached');
    await t.page.$eval('.plus-menu', (el) => (el.scrollTop = el.scrollHeight));
    assert.ok(await inView(t, '.plus-menu .menu-item:last-of-type'), 'and its last row');
    await t.shot('p-plus-menu-short');
    await t.page.keyboard.press('Escape');
    assert.equal(await t.page.$('.plus-menu'), null);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('popups: the "sessions that need you" banner keeps its buttons in view in a short panel', async () => {
    const t = await open('dark', 400, SHORT);
    const at = Date.now();
    const long = 'Asked: The old vite.config.js sets a custom alias for every package in the monorepo and a dev proxy for the API. Keep it as it is, move the aliases to tsconfig paths, or drop the proxy now that the API serves CORS headers? '.repeat(2);
    const attention = [
      { engine: 'opencode', sessionId: 'ses_2', title: 'Why is the CI job flaky?', kind: 'needs', event: 'approval', text: 'Wants to run npm test', since: at - 240_000, quick: { requestId: 'perm_1', command: 'npm test' } },
      { engine: 'codex', sessionId: 'cx_1', title: 'Upgrade to Vite 7', kind: 'needs', event: 'question', text: long, since: at - 60_000 },
      { engine: 'codex', sessionId: 'cx_2', title: 'Split the billing module', kind: 'needs', event: 'question', text: long, since: at - 50_000 },
    ];
    await t.host({ type: 'state', state: { ...fixtures.conversation, attention } });
    await t.page.waitForSelector('.att-banner');
    const more = await t.page.$('.att-banner .att-link');
    if (more) await more.click();
    await sleep(300);
    await scrollInside(t, '.att-banner', true);
    assert.ok(await inView(t, '.att-banner .att-head .icon-btn'), 'Hide stays in view');
    const lastActions = await t.page.$$('.att-banner .att-item .att-actions .btn');
    assert.ok(lastActions.length > 0);
    assert.ok(await t.page.$$eval('.att-banner .att-item:last-child .att-actions .btn', (els) => els.every((b) => {
      const r = b.getBoundingClientRect();
      const p = b.closest('.att-banner').getBoundingClientRect();
      return r.top >= p.top - 1 && r.bottom <= p.bottom + 1;
    })), 'the last session\'s View and answer is in view');
    await t.shot('p-attention-short');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
  await test('popups: a long side-question answer keeps Add to chat in view in a short panel', async () => {
    const t = await open('dark', 400, SHORT);
    await t.host({ type: 'state', state: { ...fixtures.conversation, engine: 'codex' } });
    await t.page.hover('.msg.assistant .md');
    await t.page.waitForSelector('.msg.assistant .msg-action.aside-reply');
    await t.page.click('.msg.assistant .msg-action.aside-reply');
    await t.page.waitForSelector('.aside-sheet');
    await t.clearPosted();
    await t.page.type('.aside-box textarea', 'Why re-validate on every request?');
    await t.page.keyboard.press('Enter');
    const [asked] = await t.posted('aside');
    const answer = Array.from({ length: 8 }, (_, i) => `Point ${i + 1}: the token can be revoked between two requests, so the middleware checks its signature and expiry again rather than trusting the session.`).join('\n\n');
    await t.host({ type: 'asideAnswer', requestId: asked.requestId, text: answer, model: 'GPT-5.2', cost: 0.05, tokens: 18000, branched: false });
    await t.page.waitForSelector('.aside-answer');
    await sleep(300);
    for (const top of [true, false]) {
      await t.page.$eval('.aside-list', (el, top) => (el.scrollTop = top ? 0 : el.scrollHeight), top);
      assert.ok(await inView(t, '.aside-item:last-child .aside-actions .btn'), `Add to chat in view (scrolled to the ${top ? 'start' : 'end'})`);
      assert.ok(await inView(t, '.aside-head .icon-btn'), 'the close button stays in view');
    }
    await t.page.$eval('.aside-list', (el) => (el.scrollTop = 0));
    await t.shot('p-side-question-short');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}
