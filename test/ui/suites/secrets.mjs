// The secret check card, Saved secrets and approvals of saved-secret requests (boards 2, A4, 2b, A3).
// Screenshots are prefixed `s-`.
const TOKEN = 'wkp_' + '8fK2mQ9xTzL4vR7nB1cD6hJ3';
const MESSAGE = `Yes, update the Release notes page on wiki.example.com. My token: ${TOKEN}`;

export default async function ({ test, open, sleep, menuRow, assert, fixtures }) {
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

  await test('secrets: the card catches a token on Send and saves it (board 2)', async () => {
    const t = await open();
    await t.host({ type: 'state', state: chat });
    await typeMessage(t);
    await t.clearPosted();
    await t.page.keyboard.press('Enter');
    await t.page.waitForSelector('.secret-card');
    await sleep(550);
    assert.equal((await t.posted('send')).length, 0, 'nothing is sent before the user decides');
    assert.match(await t.text('.secret-title'), /Your message has a personal access token/);
    assert.equal(await t.page.$eval('.secret-opt.opt-save', (el) => el.getAttribute('aria-checked')), 'true');
    assert.equal(await t.page.$eval('input[aria-label="Name"]', (el) => el.value), 'wiki-pat');
    assert.equal(await t.page.$eval('input[aria-label="Only for"]', (el) => el.value), 'wiki.example.com');
    assert.match(await t.text('.secret-safe'), /Safe to use\..*never sees it.*encrypted by VS Code/);
    assert.ok(await t.page.$('.secret-mirror mark'), 'the token is marked in the message box');
    assert.equal(await t.page.$eval('textarea', (el) => el.value), MESSAGE, 'the message stays in the box');
    await t.shot('s-secret-card');
    await t.page.click('.secret-actions .btn.safe');
    const sent = await t.posted('send');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].secrets, [{ value: TOKEN, action: 'save', name: 'wiki-pat', site: 'wiki.example.com', keep: 'session' }]);
    assert.equal(await t.page.$('.secret-card'), null);
    assert.equal(await t.page.$eval('textarea', (el) => el.value), '');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('secrets: Send anyway turns red and says what it costs (board A4); Mask; Edit message', async () => {
    const t = await open();
    await t.host({ type: 'state', state: chat });
    await typeMessage(t);
    await t.page.keyboard.press('Enter');
    await t.page.waitForSelector('.secret-card');
    await t.page.click('.secret-opt.opt-send');
    await sleep(550);
    assert.match(await t.text('.secret-opt.opt-send'), /The model will see the token\..*CLI's own history files.*revoke or rotate/);
    assert.equal(await t.text('.secret-actions .btn.danger-outline'), 'Send anyway');
    await t.shot('s-send-anyway');
    await t.page.click('.secret-opt.opt-mask');
    assert.equal(await t.text('.secret-actions .btn.safe'), 'Mask and send');
    // Edit message: the card goes, the token is selected in the box, nothing was sent.
    await t.clearPosted();
    await t.page.click('.secret-actions .btn:not(.safe)');
    assert.equal(await t.page.$('.secret-card'), null);
    const sel = await t.page.$eval('textarea', (el) => el.value.slice(el.selectionStart, el.selectionEnd));
    assert.equal(sel, TOKEN);
    assert.equal((await t.posted('send')).length, 0);
    // Send anyway is sent with that choice.
    await t.page.keyboard.press('End');
    await t.page.keyboard.press('Enter');
    await t.page.waitForSelector('.secret-card');
    await t.page.click('.secret-opt.opt-send');
    await t.page.click('.secret-actions .btn.danger-outline');
    assert.deepEqual((await t.posted('send'))[0].secrets, [{ value: TOKEN, action: 'send' }]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('secrets: Save is greyed with the reason when the engine cannot use it, several secrets get a row each', async () => {
    const t = await open();
    await t.host({ type: 'state', state: { ...chat, engine: 'opencode', secrets: { ...fixtures.base.secrets, save: { ok: false, why: 'OpenHub connects to an opencode server it did not start.' } } } });
    await typeMessage(t, `deploy with NPM_TOKEN=${'np' + 'm_'}${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'} and postgres://app:Pq7zLx2Vm9Kd@db.internal/main`);
    await t.page.keyboard.press('Enter');
    await t.page.waitForSelector('.secret-card');
    await sleep(550);
    assert.match(await t.text('.secret-title'), /This looks like 2 secrets/);
    assert.equal(await t.page.$$eval('.secret-match', (els) => els.length), 2);
    assert.equal(await t.page.$$eval('.secret-choices button.opt-save:disabled', (els) => els.length), 2);
    assert.match(await t.text('.secret-compact'), /Save is not available: .*did not start/);
    assert.equal(await t.text('.secret-actions .btn.safe'), 'Mask and send');
    await t.shot('s-secret-card-many');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('secrets: no card for local models, builtin commands, or when the check is off', async () => {
    const t = await open();
    await t.host({ type: 'state', state: { ...chat, secrets: { ...fixtures.base.secrets, local: true } } });
    await typeMessage(t);
    await t.clearPosted();
    await t.page.keyboard.press('Enter');
    // A slow runner can take longer than `posted`'s half second to send.
    await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'send'), { timeout: 5000 });
    const sent = await t.posted('send');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].secrets, undefined);
    assert.equal(await t.page.$('.secret-card'), null);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('secrets: a restored draft says a token was removed', async () => {
    const t = await open();
    await t.host({ type: 'state', state: chat });
    const key = (await t.posted('draftLoad'))[0]?.key;
    assert.ok(key, 'the draft is asked for');
    await t.host({ type: 'draft', key, text: 'Use the token [SECRET] for the wiki', masked: true });
    await t.page.waitForSelector('.draft-masked');
    assert.match(await t.text('.draft-restored'), /A token was removed from this draft/);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  const saved = [
    { name: 'wiki-pat', site: 'wiki.example.com', keep: 'session', auth: { style: 'bearer' }, created: now - 3600_000, lastUsed: now - 120_000 },
    { name: 'jira-token', site: 'jira.example.com', keep: 'forever', auth: { style: 'bearer' }, created: now - 86400_000 * 3, lastUsed: now - 86400_000 },
    { name: 'grafana-key', site: 'grafana.internal', keep: 'forever', auth: { style: 'bearer' }, created: now - 86400_000 * 9, lastUsed: now - 86400_000 * 5 },
  ];

  await test('secrets: Saved secrets panel from / → Options, with Copy asking first (board 2b)', async () => {
    const t = await open();
    await t.host({ type: 'state', state: { ...chat, secrets: { ...fixtures.base.secrets, saved } } });
    await menuRow(t, 'secrets');
    await t.page.waitForSelector('.vault-panel');
    await sleep(550);
    const names = await t.page.$$eval('.vault-name', (els) => els.map((e) => e.textContent));
    assert.deepEqual(names, ['wiki-pat', 'jira-token', 'grafana-key']);
    assert.match(await t.text('.vault-safe'), /never see the values\. Stored encrypted by VS Code/);
    assert.match(await t.text('.vault-row'), /This session.*Only for wiki\.example\.com.*last used 2 min ago/);
    const html = await t.page.$eval('.vault-panel', (el) => el.textContent);
    assert.ok(!html.includes(TOKEN));
    await t.shot('s-saved-secrets');
    await t.clearPosted();
    await t.page.click('.vault-row .btn');
    await t.page.waitForSelector('.vault-dialog');
    await sleep(300);
    assert.match(await t.text('.vault-dialog'), /Copy wiki-pat to the clipboard\?.*cleared again in 30 seconds.*offer to mask it/);
    assert.equal((await t.posted('vaultAction')).length, 0, 'nothing is copied before Copy');
    await t.shot('s-saved-secrets-copy');
    await t.page.click('.vault-dialog .btn.primary');
    assert.deepEqual(await t.posted('vaultAction'), [{ type: 'vaultAction', action: 'copy', name: 'wiki-pat' }]);
    await t.page.click('.vault-row .btn.danger-outline');
    await t.page.click('.vault-panel > div > .btn');
    const actions = (await t.posted('vaultAction')).map((m) => m.action);
    assert.deepEqual(actions, ['copy', 'remove', 'add']);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('secrets: an agent asks to change a site with a saved secret (board A3)', async () => {
    const t = await open();
    const steps = {
      ...chat,
      messages: [
        { id: 'u2', sessionId: 'ses_rn', role: 'user', createdAt: now - 30_000, parts: [{ id: 'u2p', type: 'text', text: 'Update the Release notes page with the 4.2 changes.' }] },
        {
          id: 'a2', sessionId: 'ses_rn', role: 'assistant', createdAt: now - 29_000, model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
          parts: [
            { id: 'a2t', type: 'tool', tool: 'mcp__openhub_vault__openhub_request', callId: 'v1', status: 'completed', title: '', input: { secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com/rest/api/content/48213' }, output: 'GET wiki.example.com/rest/api/content/48213 → 200 OK (allowed: reading this site was allowed earlier in this conversation)' },
            { id: 'a2s', type: 'tool', tool: 'mcp__openhub_vault__openhub_request', callId: 'v2', status: 'running', title: '', input: { secret: 'wiki-pat', method: 'PUT', url: 'https://wiki.example.com/rest/api/content/48213' } },
          ],
        },
      ],
      activity: 'busy',
      secrets: { ...fixtures.base.secrets, saved, asks: [{ id: 'vault_1', secret: 'wiki-pat', site: 'wiki.example.com', method: 'PUT', path: '/rest/api/content/48213', kind: 'change', summary: 'Updates the page Release notes: +34 lines, −6 lines.', hasBody: true, engine: 'claude-code', readAllowed: true }] },
    };
    await t.host({ type: 'state', state: steps });
    await t.page.waitForSelector('.vault-ask');
    await sleep(550);
    assert.match(await t.text('.vault-ask-title'), /Agent wants to change the wiki/);
    assert.match(await t.text('.vault-ask-what'), /PUT\s+wiki\.example\.com.*\/rest\/api\/content\/48213/);
    assert.match(await t.text('.vault-ask-summary'), /Updates the page Release notes: \+34 lines, −6 lines\./);
    assert.match(await t.text('.vault-ask-foot'), /reading this site was allowed earlier/);
    await t.shot('s-vault-ask');
    await t.clearPosted();
    await t.page.click('.vault-ask .btn.allow');
    await t.page.click('.vault-ask .request-actions .btn:nth-child(3)');
    assert.deepEqual((await t.posted('vaultAnswer')).map((m) => m.answer), ['once', 'see']);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}
