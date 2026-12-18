// The changed-files card under a turn: folded to one line by default (Keep all, Review), opened it
// lists the files with Keep and Undo always there and Undo all in its last row, and once every
// file is decided it is a quiet line. Screenshots are prefixed `c-`.

const FILES = [
  ['CHANGELOG.md', 15, 0], ['docs/ARCHITECTURE.md', 2, 1], ['docs/FEATURES.md', 2, 2], ['docs/GUIDE.md', 5, 1],
  ['docs/MAINTAINING.md', 1, 1], ['docs/images/features/secret-card.png', 0, 0, true], ['docs/images/features/sources.json', 1, 1], ['package-lock.json', 2, 2],
  ['package.json', 1, 1], ['test/ui/suites/popups.mjs', 233, 0], ['webview/src/App.tsx', 2, 1], ['webview/src/components/Compare.tsx', 4, 2],
  ['webview/src/components/Secrets.tsx', 19, 3], ['webview/src/hooks.ts', 45, 0], ['webview/src/styles.css', 48, 0], ['webview/src/styles/secrets.css', 35, 0],
].map(([path, added, removed, binary]) => ({ path, status: 'M', added, removed, ...(binary ? { binary: true } : {}) }));
const PATHS = FILES.map((f) => f.path);

export default async function ({ test, open, sleep, assert, fixtures }) {
  const now = Date.now();
  const model = { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' };
  /** One finished turn that changed the 16 files, with `review` marks. */
  const chat = (review = {}, over = {}) => ({
    ...fixtures.base,
    sessionId: 'ses_cc',
    model,
    messages: [
      { id: 'cu1', sessionId: 'ses_cc', role: 'user', createdAt: now - 120_000, parts: [{ id: 'cu1p', type: 'text', text: 'Close the secret card with Esc, and update the docs.' }] },
      { id: 'ca1', sessionId: 'ses_cc', role: 'assistant', createdAt: now - 110_000, completedAt: now - 20_000, model, parts: [{ id: 'ca1p', type: 'text', text: 'Done. Esc closes the secret card now, and the guide, the feature gallery and the changelog say so.' }] },
    ],
    changes: { turns: [{ turnId: 'cu1', files: FILES, review, at: now }], session: FILES.map((f) => ({ ...f, turns: ['cu1'], review: review[f.path] })) },
    ...over,
  });
  const kept = (paths) => Object.fromEntries(paths.map((p) => [p, 'kept']));
  const head = (t) => t.page.$eval('.change-head', (el) => el.innerText.replace(/\s+/g, ' ').trim());
  const expanded = (t) => t.page.$eval('.change-toggle', (el) => el.getAttribute('aria-expanded'));
  const noOverflow = (t) => t.page.evaluate(() => {
    const card = document.querySelector('.change-card').getBoundingClientRect();
    const inside = [...document.querySelectorAll('.change-head > *, .change-head-actions > *')].every((e) => e.getBoundingClientRect().right <= card.right + 0.5);
    return inside && document.documentElement.scrollWidth <= document.documentElement.clientWidth;
  });

  await test('changes card: folded by default to one line with Keep all and Review', async () => {
    const t = await open('dark', 480, 640);
    await t.host({ type: 'state', state: chat() });
    await t.page.waitForSelector('.change-card');
    assert.equal(await expanded(t), 'false');
    assert.equal(await t.page.$('.change-card .change-row'), null);
    assert.equal(await head(t), 'Changed 16 files +415 −15 Keep all Review');
    // Buttons as tall as the other small buttons, at least 24 px.
    const heights = await t.page.$$eval('.change-head-actions .btn', (els) => els.map((e) => e.getBoundingClientRect().height));
    assert.ok(heights.every((h) => h >= 24), `button heights ${heights}`);
    // One line: the whole card is no taller than a list row or two.
    assert.ok((await t.page.$eval('.change-card', (el) => el.getBoundingClientRect().height)) <= 40);
    await sleep(550);
    await t.shot('c-01-folded-dark');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('changes card: the line opens and folds the list; Keep and Undo always there; the list scrolls after ten', async () => {
    const t = await open('dark', 480, 760);
    await t.host({ type: 'state', state: chat() });
    await t.page.waitForSelector('.change-toggle');
    await t.page.click('.change-toggle');
    await t.page.waitForSelector('.change-card .change-row');
    assert.equal(await expanded(t), 'true');
    assert.equal(await t.page.$$eval('.change-card .change-row', (els) => els.length), 16);
    // Keep and Undo are visible without hovering, and name their file.
    const actions = await t.page.$eval('.change-card .change-row:nth-child(2)', (row) => ({
      opacity: getComputedStyle(row.querySelector('.row-actions')).opacity,
      keep: row.querySelector('.change-keep').getAttribute('aria-label'),
      undo: row.querySelector('.change-undo').getAttribute('aria-label'),
      h: row.querySelector('.change-keep').getBoundingClientRect().height,
    }));
    assert.deepEqual(actions, { opacity: '1', keep: 'Keep docs/ARCHITECTURE.md', undo: 'Undo docs/ARCHITECTURE.md', h: 24 });
    // About ten rows show, then the list scrolls.
    const list = await t.page.$eval('.change-card .change-list', (el) => ({ client: el.clientHeight, scroll: el.scrollHeight, row: el.querySelector('.change-row').getBoundingClientRect().height }));
    assert.ok(list.scroll > list.client, 'the list scrolls');
    const rows = list.client / list.row;
    assert.ok(rows >= 9.5 && rows <= 11, `${rows} rows show`);
    // Keyboard: Tab from the line reaches Keep all, Review, then the first file and its buttons.
    await t.page.focus('.change-toggle');
    await t.page.keyboard.press('Tab');
    await t.page.keyboard.press('Tab');
    await t.page.keyboard.press('Tab');
    await t.page.keyboard.press('Tab');
    assert.equal(await t.page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Keep CHANGELOG.md');
    assert.match(await t.text('.change-foot'), /Keep only marks a file as reviewed\. Nothing is committed\.\s*Undo all…/);
    await t.page.click('.change-toggle');
    await sleep(550);
    await t.page.click('.change-toggle');
    await t.page.waitForSelector('.change-card .change-row');
    await t.page.mouse.move(0, 0);
    await sleep(550);
    await t.shot('c-02-opened-dark');
    await t.page.click('.change-toggle');
    await t.page.waitForSelector('.change-card .change-row', { hidden: true });
    assert.equal(await expanded(t), 'false');
    // Folded or open stays as the user left it while the view re-renders.
    await t.page.click('.change-toggle');
    await t.host({ type: 'patch', patch: { messages: [...chat().messages], changes: { ...chat().changes } } });
    assert.equal(await expanded(t), 'true');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('changes card: keep one, then Keep all, then a quiet line that still opens', async () => {
    const t = await open('dark', 480, 760);
    await t.host({ type: 'state', state: chat() });
    await t.page.waitForSelector('.change-toggle');
    await t.page.click('.change-toggle');
    await t.page.waitForSelector('.change-card .change-row');
    await t.clearPosted();
    await t.page.click('.change-card .change-row:nth-child(1) .change-keep');
    assert.deepEqual(await t.posted('keepChanges'), [{ type: 'keepChanges', turnId: 'cu1', paths: ['CHANGELOG.md'] }]);
    await t.host({ type: 'patch', patch: { changes: chat(kept(['CHANGELOG.md'])).changes } });
    assert.equal(await head(t), 'Changed 16 files +415 −15 · 15 to review Keep all Review');
    // Three kept: they say "kept" and dim; Undo stays for them.
    await t.host({ type: 'patch', patch: { changes: chat(kept(PATHS.slice(0, 3))).changes } });
    assert.match(await head(t), /· 13 to review/);
    const row = await t.page.$eval('.change-card .change-row:nth-child(2)', (r) => ({ mark: r.querySelector('.change-mark')?.textContent, keep: !!r.querySelector('.change-keep'), undo: !!r.querySelector('.change-undo'), dim: getComputedStyle(r.querySelector('.change-name')).opacity }));
    assert.deepEqual(row, { mark: 'kept', keep: false, undo: true, dim: '0.6' });
    await t.page.mouse.move(0, 0);
    await sleep(550);
    await t.shot('c-03-partly-kept-dark');
    // Keep all sends the 13 files left, and folds the card.
    await t.clearPosted();
    await t.page.click('.change-keep-all');
    assert.deepEqual(await t.posted('keepChanges'), [{ type: 'keepChanges', turnId: 'cu1', paths: PATHS.slice(3) }]);
    assert.equal(await expanded(t), 'false');
    await t.host({ type: 'patch', patch: { changes: chat(kept(PATHS)).changes } });
    // Every file kept: a quiet line, no box, no buttons.
    await t.page.waitForSelector('.change-card.done');
    assert.equal(await head(t), 'Kept 16 files +415 −15');
    const quiet = await t.page.$eval('.change-card', (el) => ({ border: getComputedStyle(el).borderTopColor, bg: getComputedStyle(el).backgroundColor, h: el.getBoundingClientRect().height }));
    assert.equal(quiet.border, 'rgba(0, 0, 0, 0)');
    assert.equal(quiet.bg, 'rgba(0, 0, 0, 0)');
    assert.ok(quiet.h <= 28, `quiet line is ${quiet.h} px`);
    assert.equal(await t.page.$('.change-keep-all'), null);
    await t.page.mouse.move(0, 0);
    await sleep(550);
    await t.shot('c-04-all-kept-dark');
    // It still opens, to look again or Undo all.
    await t.page.click('.change-toggle');
    await t.page.waitForSelector('.change-card.done.open .change-row');
    assert.ok(await t.page.$('.change-undo-all'));
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('changes card: Undo all asks in the last row, Cancel keeps everything', async () => {
    const t = await open('dark', 480, 760);
    await t.host({ type: 'state', state: chat(kept(PATHS.slice(0, 3))) });
    await t.page.waitForSelector('.change-toggle');
    await t.page.click('.change-toggle');
    await t.page.waitForSelector('.change-undo-all');
    await t.clearPosted();
    await t.page.click('.change-undo-all');
    await t.page.waitForSelector('.change-foot.confirming');
    assert.equal(await t.page.$eval('.change-foot', (el) => el.getAttribute('role')), 'alertdialog');
    assert.equal(await t.text('.change-foot-text'), 'Undo all 16 files? They go back as they were before this turn.');
    // The question is the card's last row, below the list.
    assert.ok(await t.page.$eval('.change-foot', (el) => el.previousElementSibling?.classList.contains('change-list') && !el.nextElementSibling));
    await t.page.mouse.move(0, 0);
    await sleep(550);
    await t.shot('c-05-undo-confirm-dark');
    await t.page.$$eval('.change-foot .btn', (els) => els.find((e) => e.textContent === 'Cancel').click());
    await t.page.waitForSelector('.change-foot:not(.confirming)');
    assert.deepEqual(await t.posted('undoChanges'), []);
    await t.page.click('.change-undo-all');
    await t.page.click('.change-undo-yes');
    assert.deepEqual(await t.posted('undoChanges'), [{ type: 'undoChanges', turnId: 'cu1' }]);
    // Undone files are said the same quiet way.
    await t.host({ type: 'patch', patch: { changes: chat(Object.fromEntries(PATHS.map((p) => [p, 'undone']))).changes } });
    await t.page.waitForSelector('.change-card.done');
    assert.equal(await head(t), 'Undid 16 files +415 −15');
    await t.host({ type: 'patch', patch: { changes: chat(Object.fromEntries(PATHS.map((p, i) => [p, i < 12 ? 'kept' : 'undone']))).changes } });
    assert.equal(await head(t), 'Kept 12 · undid 4 +415 −15');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('changes card: a narrow panel drops "to review" first, then "Changed", then the line counts; nothing overflows', async () => {
    for (const [theme, width, review, expect] of [
      ['dark', 480, kept(PATHS.slice(0, 3)), 'Changed 16 files +415 −15 · 13 to review Keep all Review'],
      ['dark', 400, kept(PATHS.slice(0, 3)), 'Changed 16 files +415 −15 Keep all Review'],
      ['light', 340, kept(PATHS.slice(0, 3)), '16 files +415 −15 Keep all Review'],
      ['light', 300, kept(PATHS.slice(0, 3)), '16 files Keep all Review'],
      ['dark', 260, {}, '16 files Keep all Review'],
    ]) {
      const t = await open(theme, width, 640);
      await t.host({ type: 'state', state: chat(review) });
      await t.page.waitForSelector('.change-toggle');
      const visible = await t.page.$eval('.change-head', (el) => el.innerText.replace(/\s+/g, ' ').trim());
      assert.equal(visible, expect, `${width} px: ${visible}`);
      assert.ok(await noOverflow(t), `${width} px overflows`);
      const cut = await t.page.$eval('.change-title', (el) => ({ cut: el.scrollWidth > el.clientWidth, card: document.querySelector('.change-card').clientWidth }));
      assert.equal(cut.cut, false, `the title is cut at ${width} px (card ${cut.card} px)`);
      if (width === 300) {
        await t.page.click('.change-toggle');
        await t.page.waitForSelector('.change-card .change-row');
        assert.ok(await noOverflow(t), 'opened at 300 px overflows');
        await t.page.mouse.move(0, 0);
        await sleep(550);
        await t.shot('c-06-narrow-light');
      }
      assert.deepEqual(t.consoleErrors, []);
      await t.page.close();
    }
  });

  await test('changes card: light theme, opened and partly kept', async () => {
    const t = await open('light', 480, 760);
    await t.host({ type: 'state', state: chat(kept(PATHS.slice(0, 3))) });
    await t.page.waitForSelector('.change-toggle');
    await t.page.click('.change-toggle');
    await t.page.waitForSelector('.change-card .change-row');
    await t.page.mouse.move(0, 0);
    await sleep(550);
    await t.shot('c-07-opened-light');
    await t.host({ type: 'patch', patch: { changes: chat(kept(PATHS)).changes } });
    await t.page.click('.change-toggle');
    await t.page.waitForSelector('.change-card.done:not(.open)');
    await t.page.mouse.move(0, 0);
    await sleep(550);
    await t.shot('c-08-all-kept-light');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('changes card: the setting "start open" opens the newest card, as before', async () => {
    const t = await open('dark', 480, 760);
    await t.host({ type: 'state', state: chat({}, { changesCardOpen: true }) });
    await t.page.waitForSelector('.change-card .change-row');
    assert.equal(await expanded(t), 'true');
    assert.equal(await t.page.$$eval('.change-card .change-row', (els) => els.length), 16);
    // Folding it still works, and it stays folded.
    await t.page.click('.change-toggle');
    await t.host({ type: 'patch', patch: { changes: chat().changes } });
    assert.equal(await expanded(t), 'false');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}
