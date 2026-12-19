// A turn says what it is doing: Thinking only while the model thinks, and a waiting strip (not
// "Thinking…") while it is open only for a background command or its agents. Screenshots are
// prefixed `w-`.
const SHORT = 460;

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

export default async function ({ test, open, sleep, assert, fixtures }) {
  const now = Date.now();
  const WATCH = 'gh run watch 21754 --exit-status';
  const OUTPUT = ['Refreshing run status every 3 seconds. Press Ctrl+C to quit.', '', '* main CI · 21754', 'Triggered via push about 4 minutes ago', '', 'JOBS', '✓ lint in 41s', '✓ unit in 1m12s', '* e2e (ID 5512)'].join('\n');
  const watchTask = (over = {}) => ({ id: 'bk98', kind: 'command', label: 'Watch the CI run', command: WATCH, callId: 'c_watch', startedAt: now - 255_000, output: OUTPUT, outputAt: now - 20_000, outputPath: '/tmp/claude/tasks/bk98.output', canStop: true, ...over });
  /** A Claude Code session whose reply has ended while `gh run watch` still runs in the background. */
  const chat = (over = {}) => ({
    ...fixtures.base,
    engine: 'claude-code',
    sessionId: 'ses_ci',
    sessions: [{ id: 'ses_ci', engine: 'claude-code', title: 'Ship the VAT fix', createdAt: now - 900_000, updatedAt: now - 60_000 }, ...fixtures.base.sessions],
    model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
    activity: 'busy',
    messages: [
      { id: 'u1', sessionId: 'ses_ci', role: 'user', createdAt: now - 300_000, parts: [{ id: 'u1p', type: 'text', text: 'Push the VAT fix and tell me when CI is green.' }] },
      {
        id: 'a1',
        sessionId: 'ses_ci',
        role: 'assistant',
        createdAt: now - 290_000,
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
        parts: [
          { id: 't1', type: 'tool', tool: 'Bash', callId: 'c_push', status: 'completed', title: 'git push origin vat-fix', input: { command: 'git push origin vat-fix' }, output: 'To github.com:acme/shop.git\n   1a2b3c4..5d6e7f8  vat-fix -> vat-fix', startedAt: now - 280_000, endedAt: now - 276_000 },
          { id: 't2', type: 'tool', tool: 'Bash', callId: 'c_watch', status: 'completed', title: WATCH, input: { command: WATCH, run_in_background: true }, output: 'Command running in background with ID: bk98.', startedAt: now - 255_000, endedAt: now - 255_000 },
          { id: 'x1', type: 'text', text: 'Pushed. I am watching the CI run in the background and will report when it finishes.' },
        ],
      },
    ],
    background: { tasks: [watchTask()], replyEndedAt: now - 252_000 },
    ...over,
  });
  const statusLine = (t) => t.page.evaluate(() => document.querySelector('.status-line')?.textContent.replace(/\s+/g, ' ').trim() ?? '');

  await test('waiting: the status line names what happens, each state with its own icon and timer', async () => {
    const t = await open();
    const sid = 'ses_1';
    await t.host({ type: 'state', state: { ...fixtures.conversation, activity: 'busy' } });
    await t.host({ type: 'event', event: { type: 'message.updated', message: { id: 'm3', sessionId: sid, role: 'user', createdAt: Date.now(), parts: [{ id: 'u', type: 'text', text: 'And the tests?' }] } } });
    await t.host({ type: 'event', event: { type: 'message.updated', message: { id: 'm4', sessionId: sid, role: 'assistant', createdAt: Date.now() + 1, parts: [] } } });
    // B: the turn is open and nothing else is known. A spinner, and not the word "Thinking".
    await t.page.waitForFunction(() => document.querySelector('.status-line[data-kind="working"] .status-text')?.textContent === 'Working');
    assert.ok(await t.page.$('.status-line .spinner'));
    // A: the model's thinking streams.
    await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm4', part: { id: 'r1', type: 'reasoning', text: 'The ledger tests ' } } });
    await t.host({ type: 'event', event: { type: 'part.delta', sessionId: sid, messageId: 'm4', partId: 'r1', delta: 'need the clock mocked.' } });
    await t.page.waitForFunction(() => document.querySelector('.status-line[data-kind="thinking"] .status-text')?.textContent === 'Thinking');
    assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'thinking');
    await t.shot('w-01-thinking-dark');
    // ...and only while it streams: a few seconds without a chunk, and it is "Working" again, with a timer of its own.
    await t.page.waitForFunction(() => document.querySelector('.status-line')?.dataset.kind === 'working', { timeout: 6000 });
    await t.page.waitForFunction(() => /^· \d+s$/.test(document.querySelector('.status-line .status-time')?.textContent.trim() ?? ''), { timeout: 4000 });
    const first = await t.page.$eval('.status-line .status-time', (el) => Number(el.textContent.replace(/\D/g, '')));
    assert.ok(first <= 2, `the timer counts from the change of state, not from the start of the turn (${first}s)`);
    // C: a command in the foreground is named, with how long it has run.
    await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm4', part: { id: 'tool1', type: 'tool', tool: 'Bash', callId: 'c9', status: 'running', title: 'npm test', input: { command: 'npm test -- --run ledger' }, startedAt: Date.now() - 65_000 } } });
    await t.page.waitForFunction(() => document.querySelector('.status-line[data-kind="tool"] .status-code')?.textContent === 'npm test -- --run ledger');
    assert.match(await statusLine(t), /^Running ?npm test -- --run ledger ?· 1m 0\ds$/);
    assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'working');
    await t.shot('w-02-running-command-dark');
    // The time ticks without being read out each second.
    assert.equal(await t.page.$eval('.status-line .status-time', (el) => el.getAttribute('aria-hidden')), 'true');
    assert.equal(await t.page.$eval('.status-line .status-text', (el) => el.getAttribute('aria-live')), 'polite');
    // Other tools keep their verbs.
    await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm4', part: { id: 'tool1', type: 'tool', tool: 'Bash', callId: 'c9', status: 'completed', title: 'npm test', output: 'ok' } } });
    await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm4', part: { id: 'tool2', type: 'tool', tool: 'Edit', callId: 'c10', status: 'running', title: 'src/ledger.ts' } } });
    await t.page.waitForFunction(() => document.querySelector('.status-line .status-text')?.textContent === 'Editing with Edit');
    assert.equal(await t.page.$('.status-line .status-code'), null);
    // F: a retry says what the engine says.
    await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm4', part: { id: 'tool2', type: 'tool', tool: 'Edit', callId: 'c10', status: 'completed', title: 'src/ledger.ts' } } });
    await t.host({ type: 'patch', patch: { activity: 'retry', activityDetail: 'Retrying (attempt 2): overloaded' } });
    await t.page.waitForFunction(() => document.querySelector('.status-line[data-kind="retry"] .status-text')?.textContent === 'Retrying (attempt 2): overloaded');
    assert.equal(await t.page.$('.status-line .status-time'), null);
    // Approvals keep their own line and the "?" face: that mood still means "waiting for you".
    await t.host({ type: 'patch', patch: { activity: 'busy', activityDetail: undefined, permissions: [{ id: 'p1', sessionId: sid, kind: 'bash', title: 'Allow bash?', detail: 'npm publish' }] } });
    await t.page.waitForFunction(() => document.querySelector('.status-line .status-text')?.textContent === 'Waiting for your approval');
    assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'waiting');
    assert.equal(await t.page.$('.status-line .spinner'), null);
    assert.equal(await t.page.$('.waiting-strip'), null);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('waiting: a strip under the last message while the turn waits for a background command', async () => {
    const t = await open('dark', 420, 720);
    await t.host({ type: 'state', state: { ...chat(), avatar: { enabled: true, style: 'buddy' } } });
    await t.page.waitForSelector('.waiting-strip');
    // In place of the status line, and nothing in it spins.
    assert.equal(await t.page.$('.status-line'), null);
    assert.equal(await t.page.$('.waiting-strip .spinner'), null);
    assert.equal(await t.text('.waiting-strip .wait-title'), 'Waiting for 1 background task');
    // The timer counts from when the reply ended (4m 12s ago), not from the start of the turn (5m ago).
    assert.match((await t.text('.waiting-strip .wait-time')).trim(), /^· 4m [1-5]\ds$/);
    assert.equal(await t.text('.waiting-strip .wait-cmd code'), WATCH);
    assert.match(await t.text('.waiting-strip .wait-last'), /^Last output [2-9]\ds ago: \* e2e \(ID 5512\)$/);
    assert.equal(await t.text('.waiting-strip .wait-note'), 'Claude carries on when it finishes. Nothing needed from you.');
    assert.equal(await t.page.$eval('.waiting-strip', (el) => el.getAttribute('aria-label')), 'Waiting for background work');
    // The strip sits between the last message and the message box.
    const order = await t.page.evaluate(() => {
      const top = (sel) => document.querySelector(sel).getBoundingClientRect().top;
      return top('.msg.assistant') < top('.waiting-strip') && top('.waiting-strip') < top('.input-box');
    });
    assert.ok(order);
    // The message box: what typing does now, and what Stop does.
    assert.equal(await t.page.$eval('textarea', (el) => el.placeholder), 'Queue a message for when it’s done…');
    assert.equal(await t.text('.stop-hint'), 'Stop ends the turn and its background task');
    assert.match(await t.page.$eval('.send.stop', (el) => el.title), /ends the turn and its background task/);
    assert.ok(await inView(t, '.stop-hint'));
    // Agent Smith: calm (the idle look, not the "?" of "waiting for you"), his gaze held up and to the left, standing still.
    await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.gaze === '-0.8,-0.75', { timeout: 8000 });
    assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'idle');
    assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.walk), 'off');
    // The pointer does not pull his eyes away.
    await t.page.mouse.move(400, 700);
    await sleep(300);
    assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.gaze), '-0.8,-0.75');
    await t.shot('w-03-waiting-strip-dark');
    // The slow fade of the hourglass is off for people who asked for less motion.
    assert.notEqual(await t.page.$eval('.wait-icon', (el) => getComputedStyle(el).animationName), 'none');
    await t.page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    assert.equal(await t.page.$eval('.wait-icon', (el) => getComputedStyle(el).animationName), 'none');
    await t.page.emulateMediaFeatures([]);
    // Stop still stops everything.
    await t.clearPosted();
    await t.page.click('.send.stop');
    assert.equal((await t.posted('abort')).length, 1);
    // A message typed now is queued for when it is done.
    await t.page.type('textarea', 'Then tag the release');
    assert.equal(await t.page.$eval('.send:not(.stop)', (el) => el.getAttribute('aria-label')), 'Queue, send when this reply is done');

    // The command's report wakes the model: the strip gives way to the status line, and he follows the pointer again.
    await t.host({ type: 'patch', patch: { background: { tasks: [watchTask()] } } });
    await t.page.waitForFunction(() => !document.querySelector('.waiting-strip') && document.querySelector('.status-line')?.dataset.kind === 'working');
    await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.gaze === 'pointer');
    assert.equal(await t.page.$('.stop-hint'), null);
    // It finished, the model wrote its answer, the turn is over: nothing is left of the wait.
    await t.host({ type: 'patch', patch: { background: { tasks: [] }, activity: 'idle' } });
    await t.page.waitForFunction(() => !document.querySelector('.waiting-strip') && !document.querySelector('.status-line[data-kind]'));
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();

    const light = await open('light', 420, 720);
    await light.host({ type: 'state', state: chat({ background: { tasks: [watchTask(), watchTask({ id: 'bk99', kind: 'monitor', label: 'errors in the deploy log', command: 'tail -f deploy.log | grep --line-buffered ERROR', callId: 'c_mon', output: undefined, outputAt: undefined, outputPath: undefined })], replyEndedAt: now - 252_000 } }) });
    await light.page.waitForSelector('.waiting-strip');
    assert.equal(await light.text('.waiting-strip .wait-title'), 'Waiting for 2 background tasks');
    assert.match(await light.text('.waiting-strip .wait-cmd'), /gh run watch 21754 --exit-status and 1 more$/);
    assert.equal(await light.text('.waiting-strip .wait-note'), 'Claude carries on when they finish. Nothing needed from you.');
    await light.shot('w-03b-waiting-strip-light');
    assert.deepEqual(light.consoleErrors, []);
    await light.page.close();
  });

  await test('waiting: Details lists what runs in the background, with its output, and keeps its close button in a short panel', async () => {
    const t = await open('dark', 420, 720);
    const research = { id: 'ag1', type: 'tool', tool: 'Agent', callId: 'c_ag', status: 'running', title: 'Check the changelog', startedAt: now - 95_000, input: {}, sub: { status: 'running', background: true, type: 'general-purpose', description: 'Check the changelog wording', activity: 'Reading CHANGELOG.md', toolCount: 4 } };
    const base = chat();
    base.messages[1].parts.push(research);
    base.background = { tasks: [watchTask(), watchTask({ id: 'bk99', kind: 'monitor', label: 'errors in the deploy log', command: 'tail -f deploy.log | grep --line-buffered ERROR', callId: 'c_mon', startedAt: now - 30_000, output: undefined, outputAt: undefined, outputPath: undefined }), { id: 'ag_t', kind: 'agent', label: 'Check the changelog wording', callId: 'c_ag', startedAt: now - 95_000 }], replyEndedAt: now - 252_000 };
    await t.host({ type: 'state', state: base });
    await t.page.waitForSelector('.waiting-strip');
    // Two commands and one agent that still runs.
    assert.equal(await t.text('.waiting-strip .wait-title'), 'Waiting for 3 background tasks');
    await t.page.click('.wait-details');
    await t.page.waitForSelector('.sheet[aria-label="Running in the background"]');
    assert.deepEqual(await t.page.$$eval('.bg-task', (els) => els.map((e) => `${e.dataset.kind}: ${e.querySelector('.bg-label').textContent}`)), ['command: Watch the CI run', 'monitor: Monitor: errors in the deploy log', 'agent: Check the changelog wording']);
    // The command: its line, the last lines it printed, when, and its buttons.
    const first = '.bg-task:nth-child(1)';
    assert.equal(await t.text(`${first} .bg-cmd`), WATCH);
    assert.match(await t.text(`${first} .bg-output`), /^…\n\n?\* main CI · 21754\n[\s\S]*✓ unit in 1m12s\n\* e2e \(ID 5512\)$/);
    assert.match(await t.text(`${first} .bg-when`), /^Last output [2-9]\ds ago$/);
    assert.match(await t.text(`${first} .bg-time`), /^4m [1-5]\ds$/);
    assert.deepEqual(await t.page.$$eval(`${first} .bg-actions button`, (els) => els.map((b) => b.textContent)), ['Open full output', 'Stop this task']);
    // A task the engine has no output of says so, and offers no file to open.
    const second = '.bg-task:nth-child(2)';
    assert.equal(await t.text(`${second} .bg-quiet`), 'Claude Code has not reported any output of this task.');
    assert.deepEqual(await t.page.$$eval(`${second} .bg-actions button`, (els) => els.map((b) => b.textContent)), ['Stop this task']);
    // The agent: what it is doing now, and the way to its steps. It is not stopped from here.
    const third = '.bg-task:nth-child(3)';
    assert.equal(await t.text(`${third} .bg-step`), 'Now: Reading CHANGELOG.md');
    assert.deepEqual(await t.page.$$eval(`${third} .bg-actions button`, (els) => els.map((b) => b.textContent)), ['Open in agent map']);
    assert.match(await t.text('.bg-foot'), /Stop \(Esc\) ends the turn and everything listed here/);
    await sleep(300);
    await t.shot('w-04-details-dark');

    await t.clearPosted();
    await t.page.click(`${first} .bg-actions button:nth-of-type(1)`);
    assert.deepEqual(await t.posted('backgroundOutput'), [{ type: 'backgroundOutput', taskId: 'bk98' }]);
    await t.page.click(`${second} .bg-stop`);
    assert.deepEqual(await t.posted('backgroundStop'), [{ type: 'backgroundStop', taskId: 'bk99' }]);
    // The host answers: the monitor is gone, the list follows.
    await t.host({ type: 'patch', patch: { background: { ...base.background, tasks: base.background.tasks.filter((x) => x.id !== 'bk99') } } });
    await t.page.waitForFunction(() => document.querySelectorAll('.bg-task').length === 2);

    // A short panel: the close button stays in view, the list scrolls, and Esc closes.
    await t.page.setViewport({ width: 400, height: SHORT, deviceScaleFactor: 2 });
    await sleep(200);
    assert.ok(await inView(t, '.sheet-head button[aria-label="Close"]'));
    await t.page.$eval('.sheet-body', (el) => (el.scrollTop = el.scrollHeight));
    await sleep(100);
    assert.ok(await inView(t, '.sheet-head button[aria-label="Close"]'));
    assert.ok(await inView(t, `.bg-task:last-child .bg-actions button`));
    await sleep(300);
    await t.shot('w-04b-details-short-panel');
    await t.page.keyboard.press('Escape');
    await t.page.waitForFunction(() => !document.querySelector('.sheet'));
    await t.page.click('.wait-details');
    await t.page.waitForSelector('.sheet');
    await t.page.click('.sheet-head button[aria-label="Close"]');
    await t.page.waitForFunction(() => !document.querySelector('.sheet'));
    await t.page.setViewport({ width: 420, height: 720, deviceScaleFactor: 2 });

    // "Open in agent map" goes to the agent's steps in the map.
    await t.page.click('.wait-details');
    await t.page.waitForSelector('.bg-task[data-kind="agent"]');
    await t.page.$$eval('.bg-task[data-kind="agent"] .bg-actions button', (els) => els[0].click());
    await t.page.waitForSelector('.sheet[aria-label="Agents"], .agent-map, .agent-read');
    assert.equal(await t.page.$('.sheet[aria-label="Running in the background"]'), null);
    await t.page.keyboard.press('Escape');

    // Everything finished while the list was open: it says so instead of standing empty.
    await t.page.waitForSelector('.wait-details');
    await t.page.click('.wait-details');
    await t.page.waitForSelector('.bg-task');
    const done = JSON.parse(JSON.stringify(base.messages));
    done[1].parts[done[1].parts.length - 1] = { ...research, status: 'completed', sub: { ...research.sub, status: 'completed' } };
    await t.host({ type: 'patch', patch: { background: { tasks: [] }, messages: done } });
    await t.page.waitForFunction(() => document.querySelector('.sheet .empty-note')?.textContent === 'Nothing is running in the background any more.');
    assert.ok(await inView(t, '.sheet-head button[aria-label="Close"]'));
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('waiting: an engine without one-task stop or output offers neither, and waiting for agents says so', async () => {
    // A task the engine can only list (a process that takes no requests): no Stop this task, no output to open.
    const t = await open('dark', 420, 720);
    await t.host({ type: 'state', state: chat({ background: { tasks: [watchTask({ canStop: undefined, output: undefined, outputAt: undefined, outputPath: undefined })], replyEndedAt: now - 5000 } }) });
    await t.page.waitForSelector('.waiting-strip');
    assert.equal(await t.page.$('.waiting-strip .wait-last'), null);
    await t.page.click('.wait-details');
    await t.page.waitForSelector('.bg-task');
    assert.deepEqual(await t.page.$$eval('.bg-task button', (els) => els.map((b) => b.textContent)), []);
    await t.page.keyboard.press('Escape');
    await t.page.close();

    // opencode: the engine called the session idle while two agents of the turn still work.
    const o = await open('dark', 420, 720);
    const state = fixtures.agentsState(now);
    await o.host({ type: 'state', state: { ...state, engine: 'opencode', activity: 'busy', agentsWaitingSince: now - 61_000 } });
    await o.page.waitForSelector('.waiting-strip[data-kind="agents"]');
    assert.match(await o.text('.waiting-strip .wait-title'), /^Waiting for agents · \d of \d done$/);
    assert.match((await o.text('.waiting-strip .wait-time')).trim(), /^· 1m [0-5]\ds$/);
    // Not Claude Code: the note names no product.
    assert.match(await o.text('.waiting-strip .wait-note'), /^The agent carries on when (it finishes|they finish)\. Nothing needed from you\.$/);
    assert.equal(await o.page.$('.waiting-strip .wait-cmd'), null);
    assert.equal(await o.page.$('.waiting-strip .spinner'), null);
    assert.equal(await o.text('.stop-hint'), 'Stop ends the turn and its agents');
    assert.equal(await o.page.$eval('textarea', (el) => el.placeholder), 'Queue a message for when it’s done…');
    await o.shot('w-05-waiting-for-agents-dark');
    await o.page.click('.wait-details');
    await o.page.waitForSelector('.bg-task[data-kind="agent"]');
    assert.equal(await o.page.$('.bg-stop'), null);
    await o.page.keyboard.press('Escape');
    // Without the engine's word that it only waits, the same turn is simply at work: no strip.
    await o.host({ type: 'patch', patch: { agentsWaitingSince: null } }); // cleared fields travel as null
    await o.page.waitForFunction(() => !document.querySelector('.waiting-strip') && !!document.querySelector('.status-line'));
    assert.equal(await o.page.$eval('textarea', (el) => el.placeholder), 'Ask OpenHub');
    assert.deepEqual(o.consoleErrors, []);
    await o.page.close();
  });

  await test('waiting: History shows a grey hourglass under Working, after the busy sessions, and never counts it as needing you', async () => {
    const t = await open('dark', 420, 720);
    const sessions = [
      { id: 'ses_ci', engine: 'opencode', title: 'Ship the VAT fix', createdAt: now - 900_000, updatedAt: now - 30_000 },
      { id: 'ses_busy', engine: 'opencode', title: 'Rename the ledger columns', createdAt: now - 800_000, updatedAt: now - 400_000 },
      ...fixtures.base.sessions,
    ];
    const attention = [
      { engine: 'opencode', sessionId: 'ses_busy', title: 'Rename the ledger columns', kind: 'working', text: 'Working', since: now - 400_000 },
      { engine: 'opencode', sessionId: 'ses_ci', title: 'Ship the VAT fix', kind: 'waiting', text: 'Waiting for 1 background task · gh run watch', since: now - 252_000 },
    ];
    await t.host({ type: 'state', state: { ...fixtures.base, sessions, attention, notify: { levels: { approval: 'desktop', question: 'desktop', finished: 'desktop', failed: 'desktop' }, sound: true, badgeUnseen: true } } });
    await t.page.waitForSelector('.history-btn');
    // Nothing calls for the user: no count on History, no banner over the message box.
    assert.equal(await t.page.$('.history-btn .count-badge'), null);
    assert.equal(await t.page.$('.att-banner'), null);
    assert.equal(await t.page.$eval('.history-btn', (el) => el.getAttribute('aria-label')), 'History');
    // The welcome list marks it with the hourglass too.
    assert.equal(await t.page.$$eval('.recent-row .att-mark.waiting', (els) => els.length), 1);
    await t.page.click('.history-btn');
    await t.page.waitForSelector('.history-tabs');
    assert.deepEqual(await t.page.$$eval('.history-tabs button', (els) => els.map((b) => b.textContent)), ['All 5', 'Needs you', 'Working 2', 'On hold', 'Done']);
    // All: the busy session first although the waiting one is newer, then the rest.
    assert.deepEqual((await t.page.$$eval('.list .row.session .row-title', (els) => els.map((e) => e.textContent.trim()))).slice(0, 2), ['Rename the ledger columns', 'Ship the VAT fix']);
    const row = '.list .row.session:nth-child(2)';
    assert.equal(await t.page.$eval(`${row} .att-mark`, (el) => `${el.className}|${el.getAttribute('aria-label')}|${el.title}`), 'att-mark waiting|Waiting|Waiting for 1 background task · gh run watch');
    assert.ok(await t.page.$(`${row} .att-mark.waiting svg`));
    assert.equal(await t.text(`${row} .row-flag.waiting`), 'Waiting for 1 background task · gh run watch');
    // Grey, like the other quiet text: not the amber of "needs you".
    const colours = await t.page.evaluate((sel) => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--oh-warn)';
      document.body.appendChild(probe);
      const warn = getComputedStyle(probe).color;
      probe.style.color = 'var(--oh-muted)';
      const muted = getComputedStyle(probe).color;
      probe.remove();
      return { warn, muted, flag: getComputedStyle(document.querySelector(`${sel} .row-flag.waiting`)).color, mark: getComputedStyle(document.querySelector(`${sel} .att-mark.waiting`)).color };
    }, row);
    assert.equal(colours.flag, colours.muted);
    assert.equal(colours.mark, colours.muted);
    assert.notEqual(colours.flag, colours.warn);
    await sleep(300);
    await t.shot('w-06-history-waiting-dark');
    await t.page.click('.history-tabs [data-tab="working"]');
    assert.deepEqual(await t.page.$$eval('.list .row.session .row-title', (els) => els.map((e) => e.textContent.trim())), ['Rename the ledger columns', 'Ship the VAT fix']);
    await sleep(100);
    await t.shot('w-06b-history-working-tab-dark');
    await t.page.click('.history-tabs [data-tab="needs"]');
    assert.equal(await t.page.$$eval('.list .row.session', (els) => els.length), 0);
    // No chime was asked for, though the sound is on.
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}
