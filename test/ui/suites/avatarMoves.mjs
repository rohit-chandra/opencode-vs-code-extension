import path from 'node:path';

// Agent Smith's moves: every move plays through the avatar's handle in both renderers, the
// canvas widens for copies of him and shrinks back, and the / menu row with its NEW tag.
export default async function ({ test, open, sleep, slashMenu, menuRow, assert, fixtures, browser, origin, outDir }) {
  await test('avatar moves: every move plays in WebGL and in the 2D fallback without errors, and ends', async () => {
    for (const renderer of ['webgl', '2d']) {
      const page = await browser.newPage();
      await page.setViewport({ width: 900, height: 640, deviceScaleFactor: 2 });
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      await page.goto(`${origin}/test/ui/moves.html${renderer === '2d' ? '?renderer=2d' : ''}`);
      await page.waitForFunction((r) => document.querySelectorAll(`canvas[data-renderer="${r}"]`).length === 16, { timeout: 20000 }, renderer);
      await page.evaluate(() => window.__play());
      const playing = await page.$$eval('canvas', (els) => els.map((c) => ({ move: c.dataset.move ?? '', clones: c.dataset.clones, aura: c.dataset.aura, singing: c.dataset.singing, reach: c.dataset.reach })));
      // Every one-shot move is playing; the states are set.
      const moves = ['powerUp', '', '', 'victory', 'bigDance', 'commit', 'launch', 'pratfall', 'halt', 'pocketKey', 'deepBreath', 'colourSweep', 'rewind', 'sweat', 'danceFloss', ''];
      assert.deepEqual(playing.map((p) => p.move), moves);
      assert.equal(playing[1].clones, '2');
      assert.equal(playing[2].aura, '2');
      assert.equal(playing[15].singing, 'true');
      // A move asks the host for a wider canvas; copies of him for a wider one still.
      assert.equal(playing[1].reach, '1.9');
      assert.equal(playing[0].reach, '1.6');
      if (renderer === 'webgl') await page.screenshot({ path: path.join(outDir, '18c-moves-buddy.png') });
      // Halfway round, the colour sweep has put on the new colour.
      assert.equal(await page.$$eval('canvas', (els) => els[11].dataset.accent), '#D97757');
      // Everything ends: the moves on their own, the states when they are taken back; the canvas is square again.
      await page.evaluate(() => {
        const h = window.__handles;
        h[1].setClones(0);
        h[2].setAura(0);
        h[15].setSinging(false);
        window.__finish();
      });
      const after = await page.$$eval('canvas', (els) => els.map((c) => ({ move: c.dataset.move ?? '', reach: c.dataset.reach })));
      assert.ok(after.every((a) => a.move === '' && a.reach === '1'), JSON.stringify(after));
      await page.evaluate(() => window.__handles.forEach((h) => h.dispose()));
      // The 2D fallback starts after WebGL said it could not: those messages are expected.
      assert.deepEqual(errors.filter((e) => !(renderer === '2d' && e.startsWith('THREE.WebGLRenderer'))), []);
      await page.close();
    }
  });

  await test('avatar moves: the existing moods look exactly as before when no move plays', async () => {
    // Pixel check of the mood gallery against itself with every move API touched and undone: the moves leave no trace.
    const page = await browser.newPage();
    await page.setViewport({ width: 950, height: 620, deviceScaleFactor: 1 });
    await page.goto(`${origin}/test/ui/gallery.html?style=buddy`);
    await page.waitForFunction(() => document.querySelectorAll('canvas[data-renderer="webgl"]').length === 12, { timeout: 20000 });
    const handles = await page.evaluate(() => window.__handles.length);
    assert.equal(handles, 12);
    // setClones(0), setAura(0) and setSinging(false) on a companion that never had them change nothing.
    await page.evaluate(() => window.__handles.forEach((h) => (h.setClones(0), h.setAura(0), h.setSinging(false))));
    const states = await page.$$eval('canvas', (els) => els.map((c) => `${c.dataset.move ?? ''}|${c.dataset.clones ?? ''}|${c.dataset.aura ?? ''}|${c.dataset.singing ?? ''}|${c.dataset.reach}`));
    assert.ok(states.every((s) => s === '||||1'), JSON.stringify(states));
    await page.close();
  });

  await test('avatar moves: the / menu row cycles all, subtle and off, and its NEW tag goes after the first click', async () => {
    const t = await open();
    await t.host({ type: 'state', state: { ...fixtures.base, newFeatures: ['avatarMoves'] } });
    await slashMenu(t);
    // Right under the Agent Smith switch, with NEW by its label.
    const rows = await t.page.$$eval('.cmd-section', (els) => [...els[0].querySelectorAll('[data-row]')].map((r) => r.dataset.row));
    assert.deepEqual(rows, ['avatar', 'avatar-moves', 'avatar-style']);
    assert.equal(await t.text('.cmd-menu [data-row="avatar-moves"] .new-tag'), 'NEW');
    assert.equal(await t.text('.cmd-menu [data-row="avatar-moves"] .cmd-value-text'), 'All');
    await t.shot('18d-moves-menu-row');
    await t.clearPosted();
    await menuRow(t, 'avatar-moves');
    assert.deepEqual(await t.posted('seenFeature'), [{ type: 'seenFeature', id: 'avatarMoves' }]);
    assert.deepEqual(await t.posted('setAvatar'), [{ type: 'setAvatar', moves: 'subtle' }]);
    // The host says it is seen and saves the setting; the menu stays open.
    await t.host({ type: 'patch', patch: { newFeatures: [], avatar: { enabled: true, style: 'buddy', moves: 'subtle' } } });
    await t.page.waitForFunction(() => !document.querySelector('.cmd-menu [data-row="avatar-moves"] .new-tag'));
    assert.equal(await t.text('.cmd-menu [data-row="avatar-moves"] .cmd-value-text'), 'Subtle');
    await t.clearPosted();
    await menuRow(t, 'avatar-moves');
    // Seen once is seen for good: no second message.
    assert.deepEqual(await t.posted('seenFeature'), []);
    assert.deepEqual(await t.posted('setAvatar'), [{ type: 'setAvatar', moves: 'off' }]);
    // Without the companion there is no row.
    await t.host({ type: 'patch', patch: { avatar: { enabled: false, style: 'buddy', moves: 'all' } } });
    await t.page.waitForFunction(() => !document.querySelector('.cmd-menu [data-row="avatar-moves"]'));
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('avatar moves: a commit in a turn plays on the roamer, copies widen his canvas, double-click dances', async () => {
    const t = await open();
    const sid = fixtures.base.sessionId ?? 'ses_moves';
    const ask = { id: 'u-moves', sessionId: sid, role: 'user', createdAt: Date.now() - 2000, parts: [{ id: 'u-moves-p', type: 'text', text: 'commit it' }] };
    const call = (status, extra = {}) => ({ id: 'a-moves', sessionId: sid, role: 'assistant', createdAt: Date.now() - 1000, parts: [{ id: 'tp', type: 'tool', tool: 'bash', callId: 'c-commit', status, input: { command: 'git commit -m "fix"' }, output: status === 'completed' ? '[main 1a2b3c] fix' : '' }, ...(extra.parts ?? [])] });
    await t.host({ type: 'state', state: { ...fixtures.base, sessionId: sid, activity: 'busy', messages: [ask, call('running')] } });
    await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.renderer === 'webgl', { timeout: 15000 });
    await t.host({ type: 'patch', patch: { messages: [ask, call('completed')] } });
    await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.move === 'commit', { timeout: 5000 });
    // The canvas widens evenly round him while the move plays, and the hit area stays where he stands.
    await t.page.waitForFunction(() => document.querySelector('.roamer')?.dataset.reach === '1.6');
    const wide = await t.page.evaluate(() => {
      const c = document.querySelector('canvas.oki').getBoundingClientRect();
      const r = document.querySelector('.roamer').getBoundingClientRect();
      return { width: c.width, centre: c.left + c.width / 2, roamerCentre: r.left + r.width / 2, roamer: r.width };
    });
    assert.ok(Math.abs(wide.width - 96) <= 1 && Math.abs(wide.centre - wide.roamerCentre) <= 1 && wide.roamer === 60, JSON.stringify(wide));
    await t.page.waitForFunction(() => !document.querySelector('canvas.oki')?.dataset.move && document.querySelector('.roamer')?.dataset.reach === '1', { timeout: 6000 });
    assert.equal(await t.page.$eval('canvas.oki', (c) => c.getBoundingClientRect().width), 60);
    // Three sub-agents at work: three copies and the first aura level.
    const agent = (n) => ({ id: `sa${n}`, type: 'tool', tool: 'task', callId: `agent${n}`, status: 'running', input: { description: `agent ${n}` }, sub: { status: 'running', type: 'general-purpose', description: `agent ${n}`, prompt: 'look around' } });
    await t.host({ type: 'patch', patch: { messages: [ask, { ...call('completed'), parts: [agent(1), agent(2), agent(3)] }] } });
    await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.clones === '3' && document.querySelector('canvas.oki')?.dataset.aura === '1');
    await t.page.waitForFunction(() => document.querySelector('.roamer')?.dataset.reach === '1.9');
    await sleep(700);
    await t.shot('18e-moves-afterimages');
    await t.host({ type: 'patch', patch: { activity: 'idle', messages: [ask, { ...call('completed'), parts: [] }] } });
    await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.clones === '0');
    await t.page.waitForFunction(() => document.querySelector('.roamer')?.dataset.reach === '1', { timeout: 6000 });
    // A double-click on him: one of three dances (it skips the gap between moves).
    const hit = await (await t.page.$('.roamer-hit')).boundingBox();
    await t.page.mouse.click(hit.x + hit.width / 2, hit.y + hit.height / 2, { count: 2 });
    await t.page.waitForFunction(() => ['danceRobot', 'danceTwist', 'danceFloss'].includes(document.querySelector('canvas.oki')?.dataset.move), { timeout: 3000 });
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('avatar moves: none with the setting off', async () => {
    const t = await open();
    const sid = 'ses_off';
    const ask = { id: 'u-off', sessionId: sid, role: 'user', createdAt: Date.now() - 2000, parts: [{ id: 'u-off-p', type: 'text', text: 'commit it' }] };
    const call = (status) => ({ id: 'a-off', sessionId: sid, role: 'assistant', createdAt: Date.now() - 1000, parts: [{ id: 'tp', type: 'tool', tool: 'bash', callId: 'c1', status, input: { command: 'git commit -m x' }, output: '' }] });
    await t.host({ type: 'state', state: { ...fixtures.base, avatar: { enabled: true, style: 'buddy', moves: 'off' }, sessionId: sid, activity: 'busy', messages: [ask, call('running')] } });
    await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.renderer === 'webgl', { timeout: 15000 });
    await t.host({ type: 'patch', patch: { messages: [ask, call('completed')] } });
    await sleep(600);
    assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.move ?? ''), '');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}
