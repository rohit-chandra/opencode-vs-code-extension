#!/usr/bin/env node
// Webview UI tests: load the real webview bundle in headless Chrome with a mocked VS Code
// API, drive it like a user would, assert on what it renders and posts, and save screenshots.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';
import { agentsState, base, conversation, foldState, nestedAgentsState, stepsState, turnState, usageSummary } from './fixtures.mjs';
import * as fixtures from './fixtures.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const outDir = path.join(root, 'test-results', 'ui');
mkdirSync(outDir, { recursive: true });

const chrome = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => p && existsSync(p));
if (!chrome) {
  console.error('Chrome not found. Set CHROME_BIN to run the UI tests.');
  process.exit(1);
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const file = url.pathname === '/' ? path.join(root, 'test/ui/harness.html') : path.join(root, url.pathname);
  if (!file.startsWith(root) || !existsSync(file)) {
    res.writeHead(404);
    return res.end();
  }
  res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--force-device-scale-factor=2'],
});

const results = [];
let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The page the running test opened last, for the notes on a failure. */
let lastOpened;

async function open(theme = 'dark', width = 400, height = 760, query = '') {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 2 });
  const consoleErrors = [];
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  await page.goto(`${origin}/?theme=${theme}${query}`);
  await page.waitForFunction(() => window.__posted.some((m) => m.type === 'ready'));
  // The webview renders at most once per animation frame, and effects run after paint. Give
  // both a chance before the test looks, so slow CI runners see the same thing as fast laptops.
  const host = (m) =>
    page.evaluate(async (msg) => {
      window.__host(msg);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, m);
  const posted = (type) =>
    page.evaluate(async (t) => {
      const pick = () => window.__posted.filter((m) => !t || m.type === t);
      for (let i = 0; i < 25 && t && pick().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      return pick();
    }, type);
  const clearPosted = () => page.evaluate(() => (window.__posted.length = 0));
  const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });
  const text = (sel) => page.$eval(sel, (el) => el.textContent);
  lastOpened = { page, consoleErrors };
  return { page, host, posted, clearPosted, shot, text, consoleErrors };
}

/** `UI_ONLY=agents npm run test:ui` runs only the tests whose name contains that text. */
const only = process.env.UI_ONLY?.toLowerCase();

async function test(name, fn) {
  if (only && !name.toLowerCase().includes(only)) return;
  const started = Date.now();
  lastOpened = undefined;
  try {
    await fn();
    results.push(`  ok    ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    failed++;
    // What the page showed when it failed: a picture (uploaded with the others), its errors, the start of its DOM.
    let notes = '';
    if (lastOpened) {
      const slug = name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60);
      await lastOpened.page.screenshot({ path: path.join(outDir, `FAILED-${slug}.png`) }).catch(() => undefined);
      const dom = await lastOpened.page.evaluate(() => document.getElementById('root')?.innerHTML.slice(0, 600) ?? '(no #root)').catch((e) => `(could not read: ${e})`);
      notes = `\n        console errors: ${JSON.stringify(lastOpened.consoleErrors.slice(0, 5))}\n        #root: ${dom}`;
    }
    results.push(`  FAIL  ${name}\n        ${String(err?.stack ?? err).split('\n').slice(0, 16).join('\n        ')}${notes}`);
  }
}

/** Open the "/" menu, if it is not open yet. */
async function slashMenu(t) {
  if (!(await t.page.$('.cmd-menu'))) await t.page.click('.slash-btn');
  await t.page.waitForSelector('.cmd-menu [data-row]');
}
/** Run one row of the "/" menu, named by its `data-row`. */
async function menuRow(t, id) {
  await slashMenu(t);
  await t.page.click(`.cmd-menu [data-row="${id}"]`);
}
/** A tab of the usage panel (Month, Session, All time). */
async function usageTab(t, label) {
  await t.page.waitForSelector('.wf-tabs button');
  await t.page.$$eval('.wf-tabs button', (els, l) => els.find((e) => e.textContent === l).click(), label);
}
/** What the host does after `/usage`, `/bookmarks` and the like: it opens a panel. */
let panelNonce = 100;
const showPanel = (t, name) => t.host({ type: 'patch', patch: { panel: { name, nonce: ++panelNonce } } });
/** Open the model popup; with `more`, its whole list with the search box. */
async function modelPopup(t, more = false) {
  if (!(await t.page.$('.model-pop'))) await t.page.click('.model-chip');
  await t.page.waitForSelector('.model-pop');
  if (more && !(await t.page.$('.model-pop.more'))) {
    await t.page.waitForSelector('.more-models');
    await t.page.click('.more-models');
    await t.page.waitForSelector('.model-pop.more');
  }
}
/** The one line above the message box, or '' when there is none. */
const statusText = (t) => t.page.evaluate(() => document.querySelector('.status-line .status-text')?.textContent ?? '');

await test('empty state: the mark, recent sessions and a live 3D companion on the message box', async () => {
  const t = await open();
  await t.host({ type: 'state', state: base });
  await t.page.waitForSelector('.welcome .recent');
  assert.equal(await t.text('.brand-mark h1'), 'OpenHub');
  assert.equal(await t.text('.session-title'), 'New session');
  // The header is the title, History and New session; nothing else.
  assert.deepEqual(await t.page.$$eval('.topbar button', (els) => els.map((b) => b.getAttribute('aria-label') ?? b.className)), ['session-btn', 'History', 'New session']);
  // No avatar strip, no big avatar, no suggestion buttons, and nothing to say while nothing happens.
  assert.equal(await t.page.$('.stage, .suggestion, .status-line'), null);
  assert.equal(await t.page.$eval('.input-box textarea', (el) => el.placeholder), 'Ask OpenHub');
  // The latest sessions of this project, newest first, each one click away.
  assert.deepEqual(await t.page.$$eval('.recent-row', (els) => els.map((e) => [e.querySelector('.recent-title').textContent, e.querySelector('.recent-time').textContent])), [['Refactor the auth middleware', '2m'], ['Why is the CI job flaky?', '5h'], ['Write tests for the usage ledger', '2d']]);
  // The companion bundle loads lazily and must render real WebGL frames.
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.renderer === 'webgl', { timeout: 15000 });
  const f1 = await t.page.$eval('canvas.oki', (c) => Number(c.dataset.frames || 0));
  await sleep(700);
  const f2 = await t.page.$eval('canvas.oki', (c) => Number(c.dataset.frames || 0));
  assert.ok(f2 > f1 + 5, `avatar is animating (${f1} -> ${f2} frames)`);
  // The canvas is not blank. A WebGL canvas cannot be read back after compositing, so look at what is on screen.
  const box = await (await t.page.$('canvas.oki')).boundingBox();
  const png = await t.page.screenshot({ clip: box, encoding: 'base64' });
  const painted = await t.page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const probe = document.createElement('canvas');
    probe.width = 64;
    probe.height = 64;
    const g = probe.getContext('2d');
    g.drawImage(img, 0, 0, 64, 64);
    const d = g.getImageData(0, 0, 64, 64).data;
    const bg = [d[0], d[1], d[2]];
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 40) n++;
    return n / (64 * 64);
  }, png);
  assert.ok(painted > 0.15, `avatar draws something (${(painted * 100).toFixed(0)}% of pixels)`);
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'idle');
  await t.shot('01-empty-dark');
  await t.page.click('.recent-row');
  assert.deepEqual(await t.posted('switchSession'), [{ type: 'switchSession', sessionId: 'ses_1' }]);
  // Sessions of the other engines are in the list too, and open in their engine. At most five are shown.
  const older = Array.from({ length: 6 }, (_, i) => ({ id: `old_${i}`, engine: 'opencode', title: `Older ${i}`, createdAt: 1, updatedAt: Date.now() - (10 + i) * 86400_000 }));
  await t.host({ type: 'patch', patch: { sessions: [...base.sessions, ...older], otherSessions: [{ id: 'cx_1', engine: 'codex', title: 'Fix flaky checkout test', createdAt: 1, updatedAt: Date.now() - 60 * 60_000 }] } });
  assert.deepEqual(await t.page.$$eval('.recent-title', (els) => els.map((e) => e.textContent)), ['Refactor the auth middleware', 'Fix flaky checkout test', 'Why is the CI job flaky?', 'Write tests for the usage ledger', 'Older 0']);
  await t.clearPosted();
  await t.page.click('.recent li:nth-child(2) .recent-row');
  assert.deepEqual(await t.posted('switchSession'), [{ type: 'switchSession', sessionId: 'cx_1', engine: 'codex' }]);
  // Nothing to go back to yet: one line on how to start.
  await t.host({ type: 'patch', patch: { sessions: [], otherSessions: [] } });
  assert.equal(await t.page.$('.recent'), null);
  assert.match(await t.text('.welcome-line'), /Type \/ for commands or @ to attach a file\./);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('conversation: markdown, code, tool cards, reasoning, files and per-message usage', async () => {
  const t = await open();
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.msg.assistant .md');
  assert.equal(await t.text('.session-title'), 'Refactor the auth middleware');
  assert.equal(await t.text('.msg.user .bubble'), 'Why is every request so slow after the auth change?');
  // Ready needs no words: the model chip says who answers, and there is no avatar strip.
  assert.equal(await t.page.$('.stage, .status-line'), null);
  // The model button: the model first (Claude's family name alone), then who serves it.
  assert.equal(await t.text('.model-chip .chip-name'), 'Sonnet 5.5');
  assert.equal(await t.text('.model-chip .chip-source'), ' · Anthropic');
  assert.match(await t.page.$eval('#model-card', (el) => [...el.querySelectorAll('.card-row')].map((r) => r.textContent).join('|')), /^Engineopencode.*\|ProviderAnthropic\|Signed in withSubscription sign-in · you@example\.com\|ModelClaude Sonnet 5\.5/);
  assert.equal(await t.page.$eval('#model-card', (el) => getComputedStyle(el).display), 'none', 'the card waits for the pointer');
  await t.page.hover('.model-chip');
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('#model-card')).display === 'flex');
  await sleep(700);
  await t.shot('02b-model-card');
  await t.page.mouse.move(0, 0);
  assert.equal(await t.text('.model-chip .chip-name'), 'Sonnet 5.5');
  // A finished turn shows its work as one line above the answer; opening it shows the steps.
  assert.equal(await t.page.$$eval('.step.tool', (els) => els.length), 0);
  assert.equal(await t.text('.work-line .step-label'), 'Worked for 19s');
  assert.equal(await t.text('.work-line > .step-main > .step-head > .step-title'), '· 1 command, 1 search, 1 failed');
  assert.ok(await t.page.$('.work-line.failed'), 'a failed step shows on the closed line');
  await t.page.click('.work-line > .step-main > .step-head');
  assert.equal(await t.page.$$eval('.step.tool', (els) => els.length), 2);
  assert.equal(await t.page.$eval('.step.tool.failed .step-label', (el) => el.textContent), 'Command failed');
  assert.ok(await t.page.$('.code .hljs-keyword'), 'code is syntax highlighted');
  assert.equal(await t.text('.code-lang'), 'ts');
  // Under the reply: five icons and no text (copy, bookmark, quote, side question, details). The model that answered and what it used are in the
  // details card. Input read back from the prompt cache is counted apart from new input, and is
  // not part of the session's total.
  assert.equal(await t.page.$eval('.msg.assistant .msg-foot', (el) => [...el.querySelectorAll('.msg-action')].length), 5);
  assert.equal(await t.page.$eval('.msg.assistant .msg-foot', (el) => [...el.querySelectorAll('.msg-action')].map((b) => b.textContent).join('')), '');
  assert.ok(await t.page.$eval('.msg.assistant .msg-foot', (el) => el.getBoundingClientRect().height < 30), 'the footer is one row of icons');
  assert.equal(await t.page.$eval('.msg.assistant .reply-info-card', (el) => getComputedStyle(el).visibility), 'hidden');
  assert.match(await t.text('.msg.assistant .reply-info-card'), /^claude-sonnet-5-5.*8\.2k in.*15k cached.*852 out.*\$0\.04/s);
  assert.match(await t.page.$eval('.msg.assistant .meta', (el) => el.title), /^8,240 new input tokens, 15,200 read back from the prompt cache/);
  // Pointing at an icon says what it is; pointing at the "i" opens the card, inside the view.
  await t.page.hover('.msg.assistant .copy-reply');
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.msg.assistant .copy-reply'), '::after').opacity === '1', { timeout: 5000 });
  assert.equal(await t.page.$eval('.msg.assistant .copy-reply', (el) => getComputedStyle(el, '::after').content), '"Copy"');
  assert.equal(await t.page.$eval('.msg.assistant .msg-action.bookmark', (el) => el.getAttribute('data-tip')), 'Bookmark');
  await t.page.hover('.msg.assistant .reply-info .msg-action');
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.msg.assistant .reply-info-card')).opacity === '1', { timeout: 5000 });
  const card = await t.page.$eval('.msg.assistant .reply-info-card', (el) => { const r = el.getBoundingClientRect(); const m = document.querySelector('.messages').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, view: document.documentElement.clientWidth, mTop: m.top, mBottom: m.bottom }; });
  assert.ok(card.left >= 0 && card.right <= card.view && card.top >= card.mTop && card.bottom <= card.mBottom, `the details card is inside the view: ${JSON.stringify(card)}`);
  assert.notEqual(await t.page.$eval('.msg.assistant .reply-info-card', (el) => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', 'the card covers the reply under it');
  await t.shot('61-reply-details');
  await t.page.mouse.move(2, 2);
  // What the session has cost is in the "/" menu, on the row that opens the usage panel.
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu [data-row="usage"] .cmd-value-text'), '$0.04');
  assert.match(await t.page.$eval('.cmd-menu [data-row="usage"]', (el) => el.title), /This session used 9,092 tokens \(\$0\.04\) over 1 reply: 8,240 new input tokens, 15,200 read back from the prompt cache.*612 output tokens, 240 thinking tokens/);
  await t.page.keyboard.press('Escape');
  assert.ok(await t.page.$('.md table'), 'tables render');

  // A step opens to show its input and output.
  await t.page.click('.step.tool .step-head');
  assert.match(await t.text('.step.tool.open .tool-io'), /verify/);
  // Copy and insert buttons on code blocks go through the host.
  await t.clearPosted();
  await t.page.click('.code [data-action="copy"]');
  await t.page.click('.code [data-action="insert"]');
  const copy = (await t.posted('copy'))[0];
  assert.match(copy.text, /^export function auth/);
  assert.equal((await t.posted('insertCode')).length, 1);
  // Links never navigate: files open in the editor, http links go to the browser.
  await t.page.click('.md [data-href="src/middleware/auth.ts"]');
  await t.page.click('.md [data-href^="https://expressjs.com"]');
  assert.deepEqual(await t.posted('openFile'), [{ type: 'openFile', path: 'src/middleware/auth.ts' }]);
  assert.deepEqual(await t.posted('openExternal'), [{ type: 'openExternal', url: 'https://expressjs.com/en/guide/using-middleware.html' }]);
  await t.page.click('.msg.user .chip.file');
  assert.equal((await t.posted('openFile'))[1].path, '/work/app/src/middleware/auth.ts');
  await sleep(600);
  await t.shot('02-conversation-dark');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('streaming: deltas append text and the companion follows along', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy' } });
  await t.page.waitForSelector('.msg.assistant');
  const sid = 'ses_1';
  await t.host({ type: 'event', event: { type: 'message.updated', message: { id: 'm3', sessionId: sid, role: 'user', createdAt: Date.now(), parts: [{ id: 'u', type: 'text', text: 'And the tests?' }] } } });
  await t.host({ type: 'event', event: { type: 'message.updated', message: { id: 'm4', sessionId: sid, role: 'assistant', createdAt: Date.now() + 1, parts: [] } } });
  await t.page.waitForSelector('[data-message-id="m4"] .typing');
  // Nothing has come from the model yet: the turn is open, which is all that is known ("Working", not "Thinking").
  await t.page.waitForFunction(() => document.querySelector('.status-line .status-text')?.textContent === 'Working');
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'thinking');
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm4', part: { id: 'pt', type: 'text', text: 'Run ' } } });
  for (const delta of ['`npm', ' test`', ' to', ' check', ' them.']) {
    await t.host({ type: 'event', event: { type: 'part.delta', sessionId: sid, messageId: 'm4', partId: 'pt', delta } });
    await sleep(40);
  }
  await t.page.waitForFunction(() => document.querySelector('[data-message-id="m4"] .md')?.textContent.trim() === 'Run npm test to check them.');
  await t.page.waitForFunction(() => document.querySelector('.status-line .status-text')?.textContent === 'Writing…');
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'speaking');
  await t.shot('03-streaming-dark');
  // A running tool switches the companion to its working mood.
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm4', part: { id: 'tool1', type: 'tool', tool: 'bash', callId: 'c9', status: 'running', title: 'npm test' } } });
  await t.page.waitForFunction(() => document.querySelector('.status-line .status-text')?.textContent === 'Running bash');
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'working');
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.work), 'build');
  // Stop button and Esc both abort.
  await t.clearPosted();
  await t.page.click('.send.stop');
  assert.equal((await t.posted('abort')).length, 1);
  // The tool finishes: a little cheer straight away, and real excitement when the turn ends well.
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm4', part: { id: 'tool1', type: 'tool', tool: 'bash', callId: 'c9', status: 'completed', title: 'npm test', output: '12 passed' } } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.reaction === 'success');
  await t.host({ type: 'patch', patch: { activity: 'idle' } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'excited');
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'excited');
  await sleep(450);
  await t.shot('03b-excited-dark');
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'idle' && !document.querySelector('.status-line'), { timeout: 6000 });
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'idle');

  // Next turn: a lookup, then an edit that fails. Agent Smith picks the matching prop, winces, and ends up sad.
  await t.host({ type: 'patch', patch: { activity: 'busy' } });
  await t.host({ type: 'event', event: { type: 'message.updated', message: { id: 'm5', sessionId: sid, role: 'assistant', createdAt: Date.now() + 5, parts: [{ id: 'tl', type: 'tool', tool: 'grep', callId: 'c10', status: 'running' }] } } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.work === 'search');
  assert.equal(await statusText(t), 'Looking with grep');
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm5', part: { id: 'te', type: 'tool', tool: 'edit', callId: 'c11', status: 'running' } } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.work === 'edit');
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: sid, messageId: 'm5', part: { id: 'te', type: 'tool', tool: 'edit', callId: 'c11', status: 'error', error: 'old_string not found' } } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.reaction === 'fail');
  await t.host({ type: 'patch', patch: { activity: 'idle' } });
  await t.page.waitForFunction(() => document.querySelector('.status-line .status-text')?.textContent === 'That did not work');
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'sad');
  await sleep(500);
  await t.shot('03c-sad-dark');

  // A turn split over two messages, the way opencode sends it: a tool that is already finished
  // when it first shows up, then the answer in a second message. Still counts as a success.
  await t.host({ type: 'patch', patch: { activity: 'busy' } });
  await t.host({ type: 'event', event: { type: 'message.updated', message: { id: 'm6', sessionId: sid, role: 'user', createdAt: Date.now() + 6, parts: [{ id: 'u6', type: 'text', text: 'Try again' }] } } });
  await t.page.waitForFunction(() => document.querySelector('.status-line .status-text')?.textContent === 'Working');
  await t.host({ type: 'events', events: [
    { type: 'message.updated', message: { id: 'm7', sessionId: sid, role: 'assistant', createdAt: Date.now() + 7, completedAt: Date.now() + 8, parts: [{ id: 't7', type: 'tool', tool: 'mockmcp_add', callId: 'c12', status: 'completed', output: '42' }] } },
    { type: 'message.updated', message: { id: 'm8', sessionId: sid, role: 'assistant', createdAt: Date.now() + 9, completedAt: Date.now() + 10, parts: [{ id: 't8', type: 'text', text: 'The answer is 42.' }] } },
  ] });
  await t.host({ type: 'patch', patch: { activity: 'idle' } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'excited');
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.dataset.mood), 'excited');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('slash commands: popup, filtering, keyboard selection and argument hints', async () => {
  const t = await open();
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('textarea');
  await t.page.focus('textarea');
  await t.page.keyboard.type('/');
  await t.page.waitForSelector('.popup .popup-item');
  const all = await t.page.$$eval('.popup .popup-name', (els) => els.map((e) => e.textContent.trim().split(' ')[0]));
  assert.deepEqual(all.slice(0, 3), ['/new', '/sessions', '/model']);
  assert.ok(all.includes('/review'), 'engine commands are listed');
  await t.shot('04-slash-popup-dark');
  await t.page.keyboard.type('mc');
  await t.page.waitForFunction(() => document.querySelectorAll('.popup .popup-item').length === 1);
  assert.match(await t.text('.popup-item.active'), /\/mcp/);
  await t.clearPosted();
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('send'), [{ type: 'send', text: '/mcp' }]);
  assert.equal(await t.page.$eval('textarea', (el) => el.value), '');
  // A command that takes an argument is completed, not sent.
  await t.page.keyboard.type('/mod');
  await t.page.keyboard.press('Tab');
  assert.equal(await t.page.$eval('textarea', (el) => el.value), '/model ');
  assert.equal((await t.posted('send')).length, 1);
  await t.page.keyboard.type('haiku');
  await t.page.keyboard.press('Enter');
  assert.deepEqual((await t.posted('send'))[1], { type: 'send', text: '/model haiku' });
  // Arrow keys move the selection; Escape closes the popup.
  await t.page.keyboard.type('/');
  await t.page.keyboard.press('ArrowDown');
  assert.match(await t.text('.popup-item.active'), /\/sessions/);
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  assert.equal(await t.page.$('.popup'), null);
  // Shift+Enter makes a new line instead of sending.
  await t.page.$eval('textarea', (el) => (el.value = ''));
  await t.page.keyboard.type('line one');
  await t.page.keyboard.down('Shift');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.up('Shift');
  await t.page.keyboard.type('line two');
  await t.clearPosted();
  await t.page.keyboard.press('Enter');
  assert.equal((await t.posted('send'))[0].text, '/line one\nline two'.replace('/', ''));
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('attachments: @ mentions, chips, removal and pasted images', async () => {
  const t = await open();
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('textarea');
  await t.page.focus('textarea');
  await t.page.keyboard.type('look at @led');
  await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'searchFiles' && m.query === 'led'));
  const req = (await t.posted('searchFiles')).pop();
  await t.host({ type: 'fileResults', requestId: req.requestId, files: [{ path: '/work/app/src/core/usageLedger.ts', relative: 'src/core/usageLedger.ts' }, { path: '/work/app/test/usageLedger.test.ts', relative: 'test/usageLedger.test.ts' }] });
  await t.page.waitForSelector('.popup .popup-item');
  assert.equal(await t.page.$$eval('.popup .popup-item', (els) => els.length), 2);
  await t.page.keyboard.press('Enter');
  assert.equal(await t.page.$eval('textarea', (el) => el.value), 'look at @src/core/usageLedger.ts ');
  assert.deepEqual(await t.posted('addPaths'), [{ type: 'addPaths', paths: ['/work/app/src/core/usageLedger.ts'] }]);

  // The host answers with the attachment list; chips appear and can be removed.
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  await t.host({ type: 'patch', patch: { attachments: [{ id: 'a1', kind: 'file', name: 'src/core/usageLedger.ts', mime: 'text/plain', path: '/work/app/src/core/usageLedger.ts' }, { id: 'a2', kind: 'selection', name: 'src/app.ts:10-24', mime: 'text/plain', text: 'x' }, { id: 'a3', kind: 'image', name: 'screenshot.png', mime: 'image/png', dataUrl: png }] } });
  await t.page.waitForFunction(() => document.querySelectorAll('.attachments .chip').length === 3);
  assert.ok(await t.page.$('.attachments .thumb'), 'image attachments show a thumbnail');
  await t.shot('05-attachments-dark');
  await t.page.click('.attachments .chip:nth-child(2) .chip-x');
  assert.deepEqual(await t.posted('removeAttachment'), [{ type: 'removeAttachment', id: 'a2' }]);
  // The + button: a file from the computer, a file of the project, or the file open in the editor.
  assert.equal(await t.page.$eval('.plus-btn', (el) => el.getAttribute('aria-expanded')), 'false');
  await t.page.click('.plus-btn');
  await t.page.waitForSelector('.plus-menu');
  assert.deepEqual(await t.page.$$eval('.plus-menu .menu-label', (els) => els.map((e) => e.textContent)), ['Attach file', 'Mention file', 'Terminal output', 'Terminal selection', 'Debug session', 'Failed tests', 'GitHub issue or PR', 'PDF']);
  await t.page.click('.plus-menu .menu-item');
  assert.equal((await t.posted('pickFiles')).length, 1);
  await t.page.waitForFunction(() => !document.querySelector('.plus-menu'));
  // "Mention file" types the @ and opens the file list, as if it had been typed.
  await t.page.$eval('textarea', (el) => el.focus());
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('a');
  await t.page.keyboard.up('Control');
  await t.page.keyboard.type('see');
  await t.clearPosted();
  await t.page.click('.plus-btn');
  await t.page.click('.plus-menu .menu-item:nth-child(2)');
  assert.equal(await t.page.$eval('textarea', (el) => el.value), 'see @');
  assert.equal(await t.page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');
  const mention = (await t.posted('searchFiles')).pop();
  assert.equal(mention.query, '');
  await t.host({ type: 'fileResults', requestId: mention.requestId, files: [{ path: '/work/app/README.md', relative: 'README.md' }] });
  await t.page.waitForSelector('.popup .popup-item');
  await t.page.keyboard.press('Escape');
  // With a file open in the editor, the menu offers it too; Esc closes the menu and returns to the message.
  await t.host({ type: 'patch', patch: { activeFile: { path: '/work/app/src/app.ts', name: 'src/app.ts' } } });
  await t.page.click('.plus-btn');
  assert.deepEqual(await t.page.$$eval('.plus-menu .menu-label', (els) => els.map((e) => e.textContent)), ['Attach file', 'Mention file', 'Add the current file', 'Terminal output', 'Terminal selection', 'Debug session', 'Failed tests', 'GitHub issue or PR', 'PDF']);
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('Escape');
  await t.page.waitForFunction(() => !document.querySelector('.plus-menu'));
  assert.equal(await t.page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');
  await t.page.click('.plus-btn');
  await t.page.click('.plus-menu .menu-item:nth-child(3)');
  assert.equal((await t.posted('addActiveFile')).length, 1);
  await t.host({ type: 'patch', patch: { activeFile: null } });

  // Pasting an image from the clipboard turns into an attachment with its bytes.
  await t.clearPosted();
  await t.page.evaluate(async (dataUrl) => {
    const blob = await (await fetch(dataUrl)).blob();
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'clip.png', { type: 'image/png' }));
    document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, png);
  await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'addAttachment'));
  const pasted = (await t.posted('addAttachment'))[0].attachment;
  assert.equal(pasted.kind, 'image');
  assert.equal(pasted.name, 'clip.png');
  assert.ok(pasted.dataUrl.startsWith('data:image/png;base64,'));

  // Dropping files from the VS Code explorer sends their URIs to the host.
  await t.page.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/uri-list', 'file:///work/app/README.md\r\nfile:///work/app/package.json');
    document.querySelector('.app').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'addPaths'));
  assert.deepEqual(await t.posted('addPaths'), [{ type: 'addPaths', paths: ['file:///work/app/README.md', 'file:///work/app/package.json'] }]);

  // In a window connected to WSL or SSH the Explorer names a file as a vscode-remote address and as a path: both go to the host, which knows its own paths.
  await t.page.evaluate(() => {
    window.__posted.length = 0;
    const dt = new DataTransfer();
    dt.setData('resourceurls', JSON.stringify(['vscode-remote://wsl%2Bubuntu/home/me/app/a.ts']));
    dt.setData('codefiles', JSON.stringify(['/home/me/app/a.ts']));
    dt.setData('text/uri-list', 'vscode-remote://wsl%2Bubuntu/home/me/app/a.ts');
    document.querySelector('.app').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'addPaths'));
  assert.deepEqual(await t.posted('addPaths'), [{ type: 'addPaths', paths: ['vscode-remote://wsl%2Bubuntu/home/me/app/a.ts', '/home/me/app/a.ts'] }]);

  // A file dragged in from the computer's own file manager carries its content; with a path the host may not be able to read, the content goes along.
  await t.page.evaluate(() => {
    window.__posted.length = 0;
    const dt = new DataTransfer();
    dt.items.add(new File(['WINDOWS_NOTES'], 'notes.md', { type: 'text/markdown' }));
    dt.setData('text/uri-list', 'file:///C:/Users/me/notes.md');
    document.querySelector('.app').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'addPaths'));
  assert.deepEqual(await t.posted('addPaths'), [{ type: 'addPaths', paths: ['file:///C:/Users/me/notes.md'], files: [{ id: '', kind: 'file', name: 'notes.md', mime: 'text/plain', text: 'WINDOWS_NOTES', size: 13 }] }]);
  // Without any path, the content is all there is.
  await t.page.evaluate(() => {
    window.__posted.length = 0;
    const dt = new DataTransfer();
    dt.items.add(new File(['JUST_CONTENT'], 'loose.txt', { type: 'text/plain' }));
    document.querySelector('.app').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'addAttachment'));
  assert.deepEqual((await t.posted('addAttachment')).map((m) => [m.attachment.name, m.attachment.text]), [['loose.txt', 'JUST_CONTENT']]);
  assert.deepEqual(await t.posted('addPaths'), []);

  // The "Drop to attach" hint shows only while files are dragged over the chat, and always goes away.
  const dragFiles = (type, on = '.app', extra = {}) =>
    t.page.evaluate(({ type, on, extra }) => {
      const dt = new DataTransfer();
      dt.setData('text/uri-list', 'file:///work/app/README.md');
      document.querySelector(on).dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, ...extra }));
    }, { type, on, extra });
  const hint = () => t.page.$('.drop-hint');
  const hintGone = (timeout = 3000) => t.page.waitForFunction(() => !document.querySelector('.drop-hint'), { timeout });
  // Sooner than a drag that merely stopped reporting itself would clear it.
  const hintGoneNow = () => hintGone(400);
  await dragFiles('dragover');
  await t.page.waitForSelector('.drop-hint');
  // Leaving the view is reported on the element under the pointer, not on the app itself.
  await dragFiles('dragleave', 'textarea');
  await hintGone();
  // A drag that ends without any event (cancelled, or dropped elsewhere) stops reporting itself.
  await dragFiles('dragover');
  await t.page.waitForSelector('.drop-hint');
  await hintGone();
  // A click anywhere dismisses a hint that is still up, and Escape does too.
  await dragFiles('dragover');
  await t.page.waitForSelector('.drop-hint');
  await t.page.click('textarea');
  await hintGoneNow();
  await dragFiles('dragover');
  await t.page.waitForSelector('.drop-hint');
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  await hintGoneNow();
  // Moving between parts of the chat keeps it; dragging text (nothing to attach) never shows it.
  await dragFiles('dragover');
  await t.page.evaluate(() => {
    const app = document.querySelector('.app');
    document.querySelector('textarea').dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: app }));
  });
  assert.ok(await hint(), 'the hint stays while the drag is still over the chat');
  await t.page.click('textarea');
  await hintGoneNow();
  await t.page.evaluate(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'some selected text');
    document.querySelector('.app').dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await hint(), null, 'dragging text does not offer to attach');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('send: Enter and the Send button always send, also while a reply is being written', async () => {
  const t = await open();
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('textarea');
  await t.page.focus('textarea');
  const value = () => t.page.$eval('textarea', (el) => el.value);
  const sends = async () => (await t.posted('send')).map((m) => m.text);

  // Idle: Enter sends and empties the box; Shift+Enter is a new line; an empty box sends nothing.
  await t.clearPosted();
  await t.page.keyboard.type('first line');
  await t.page.keyboard.down('Shift');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.up('Shift');
  await t.page.keyboard.type('second line');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await sends(), ['first line\nsecond line']);
  assert.equal(await value(), '');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.type('   ');
  await t.page.keyboard.press('Enter');
  assert.equal((await sends()).length, 1);
  await t.page.$eval('textarea', (el) => ((el.value = ''), el.dispatchEvent(new Event('input', { bubbles: true }))));

  // Many messages in a row, typed and sent as fast as the keyboard goes: every one arrives, whole, in order.
  await t.clearPosted();
  const burst = Array.from({ length: 25 }, (_, i) => `message number ${i + 1}`);
  for (const m of burst) {
    await t.page.keyboard.type(m, { delay: 0 });
    await t.page.keyboard.press('Enter');
  }
  assert.deepEqual(await sends(), burst);
  assert.equal(await value(), '');
  // Enter in the same task as the last keystroke: the text in the box is what goes out, not an older copy.
  await t.clearPosted();
  await t.page.evaluate(() => {
    const el = document.querySelector('textarea');
    el.focus();
    el.value = 'typed and sent in one breath';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  assert.deepEqual(await sends(), ['typed and sent in one breath']);
  await t.page.waitForFunction(() => document.querySelector('textarea').value === '');

  // The Send button: one click is enough.
  await t.clearPosted();
  await t.page.keyboard.type('by the button');
  assert.equal(await t.page.$eval('.send:not(.stop)', (el) => el.disabled), false);
  await t.page.click('.send:not(.stop)');
  assert.deepEqual(await sends(), ['by the button']);
  assert.equal(await value(), '');
  assert.equal(await t.page.$eval('.send:not(.stop)', (el) => el.disabled), true);

  // While a reply is being written. Nothing typed: the button is Stop.
  await t.host({ type: 'patch', patch: { activity: 'busy' } });
  await t.page.waitForSelector('.send.stop');
  assert.equal(await t.page.$('.send:not(.stop)'), null);
  // Something typed: Enter sends it (the host makes it wait for the reply), and nothing is stopped.
  await t.clearPosted();
  await t.page.focus('textarea');
  await t.page.keyboard.type('a follow-up while it works');
  await t.page.waitForSelector('.send:not(.stop)');
  // Enter queues it; Ctrl+Enter steers it in (see the queue test).
  assert.match(await t.page.$eval('.send:not(.stop)', (el) => el.title), /^Queue: send when this reply is done \(Enter\)\. (Steer now: the agent reads it after its current step|Stop and send) \(Ctrl\+Enter\)$/);
  assert.ok(await t.page.$('.send.stop.beside'), 'Stop stays within reach next to Send');
  await t.shot('06b-send-while-busy');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await sends(), ['a follow-up while it works']);
  assert.equal((await t.posted('abort')).length, 0);
  assert.equal(await value(), '');
  // The same with the button: the first click sends, it does not stop the reply.
  await t.clearPosted();
  await t.page.keyboard.type('and another');
  await t.page.click('.send:not(.stop)');
  assert.deepEqual(await sends(), ['and another']);
  assert.equal((await t.posted('abort')).length, 0);
  // Stop still stops, by the button and by Escape.
  await t.page.click('.send.stop');
  await t.page.focus('textarea');
  await t.page.keyboard.press('Escape');
  assert.equal((await t.posted('abort')).length, 2);
  // An attachment alone can be sent too.
  await t.clearPosted();
  await t.host({ type: 'patch', patch: { attachments: [{ id: 'a1', kind: 'file', name: 'notes.md', mime: 'text/plain', path: '/work/app/notes.md' }] } });
  await t.page.waitForSelector('.send:not(.stop)');
  await t.page.focus('textarea');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await sends(), ['']);
  await t.host({ type: 'patch', patch: { attachments: [], activity: 'idle' } });

  // A file search that answers after the message has gone must not open its list over the empty box
  // and take the next Enter for itself.
  await t.clearPosted();
  await t.page.focus('textarea');
  await t.page.keyboard.type('see @led');
  await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'searchFiles' && m.query === 'led'));
  const req = (await t.posted('searchFiles')).pop();
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await sends(), ['see @led']);
  await t.host({ type: 'fileResults', requestId: req.requestId, files: [{ path: '/work/app/src/core/usageLedger.ts', relative: 'src/core/usageLedger.ts' }] });
  await sleep(150);
  assert.equal(await t.page.$('.popup'), null);
  await t.page.keyboard.type('next message');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await sends(), ['see @led', 'next message']);
  assert.deepEqual(await t.posted('addPaths'), []);

  // A message the host could not send comes back into the box.
  await t.host({ type: 'insertText', text: 'this one was refused' });
  await t.page.waitForFunction(() => document.querySelector('textarea').value === 'this one was refused');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('the file open in the editor is one click away, like Copilot\'s current file', async () => {
  const t = await open('dark', 400, 760);
  await t.host({ type: 'state', state: { ...conversation, attachments: [], activeFile: { path: '/repo/src/middleware/auth.ts', name: 'src/middleware/auth.ts' } } });
  await t.page.waitForSelector('.chip.suggest');
  assert.equal(await t.text('.chip.suggest span'), 'auth.ts');
  await t.shot('17-current-file-chip');
  await t.clearPosted();
  await t.page.click('.chip.suggest');
  assert.deepEqual(await t.posted('addActiveFile'), [{ type: 'addActiveFile' }]);
  // Once attached, the suggestion steps aside.
  await t.host({ type: 'patch', patch: { attachments: [{ id: 'a1', kind: 'file', name: 'src/middleware/auth.ts', mime: 'text/plain', path: '/repo/src/middleware/auth.ts' }] } });
  await t.page.waitForFunction(() => !document.querySelector('.chip.suggest'));
  // A selection is offered as its lines.
  await t.host({ type: 'patch', patch: { activeFile: { path: '/repo/src/middleware/auth.ts', name: 'src/middleware/auth.ts', selection: { startLine: 12, endLine: 30 } } } });
  await t.page.waitForSelector('.chip.suggest');
  assert.equal(await t.text('.chip.suggest span'), 'auth.ts:12-30');
  // No file open: no chip.
  // Sent the way the host sends a cleared field: VS Code's JSON transport would drop undefined.
  await t.host({ type: 'patch', patch: { activeFile: null, attachments: [] } });
  await t.page.waitForFunction(() => !document.querySelector('.chip.suggest'));
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('model picker: Claude Code and Codex can add a model by name', async () => {
  const t = await open('dark', 400, 760);
  const models = [
    { providerId: 'claude-code', modelId: 'default', name: 'Default (Opus 5.5)' },
    { providerId: 'claude-code', modelId: 'opus', name: 'Opus 5.5' },
    { providerId: 'claude-code', modelId: 'fable', name: 'Fable 5.2' },
    { providerId: 'claude-code', modelId: 'sonnet', name: 'Sonnet 5.5' },
    { providerId: 'claude-code', modelId: 'haiku', name: 'Haiku 5.5' },
    { providerId: 'claude-code', modelId: 'opusplan', name: 'Opus Plan Mode', description: 'Opus while planning, Sonnet for the rest' },
  ];
  await t.host({ type: 'state', state: { ...conversation, engine: 'claude-code', model: { providerId: 'claude-code', modelId: 'default' }, providers: [{ id: 'claude-code', name: 'Claude Code', connected: true, models }], recentModels: [] } });
  await t.page.waitForSelector('.model-chip');
  await modelPopup(t, true);
  assert.deepEqual(await t.page.$$eval('.model-pop .model-group .model-name', (els) => els.map((e) => e.textContent)), models.map((m) => m.name));
  assert.match(await t.text('.add-model'), /First the models Claude Code reports for your account, then every other Claude version, by name\. Missing one\?/);
  await t.shot('18-claude-models');
  await t.clearPosted();
  await t.page.click('.add-model .btn');
  assert.deepEqual(await t.posted('addModel'), [{ type: 'addModel' }]);
  assert.equal(await t.page.$('.model-pop'), null);
  // Engines whose list is already complete (opencode, Direct BYOK, Copilot) have no such button.
  await t.host({ type: 'state', state: conversation });
  await modelPopup(t, true);
  assert.equal(await t.page.$('.add-model'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('permission and question prompts', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy', permissions: [{ id: 'per_1', sessionId: 'ses_1', kind: 'bash', title: 'Allow bash?', detail: 'rm -rf dist && npm run build' }], questions: [{ id: 'que_1', sessionId: 'ses_1', questions: [{ question: 'Which test runner should I set up?', options: [{ label: 'Vitest' }, { label: 'Jest' }] }] }] } });
  await t.page.waitForSelector('.request');
  assert.equal(await t.text('.request-title'), 'Allow bash?');
  assert.equal(await t.text('.request-detail'), 'rm -rf dist && npm run build');
  assert.equal(await statusText(t), 'Waiting for your approval');
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'waiting');
  await sleep(500);
  await t.shot('06-permission-dark');
  await t.page.click('.request .btn.primary');
  assert.deepEqual(await t.posted('permissionReply'), [{ type: 'permissionReply', requestId: 'per_1', reply: 'once' }]);
  const buttons = await t.page.$$eval('.request:first-child .btn', (els) => els.map((e) => e.firstChild.textContent.trim()));
  assert.deepEqual(buttons, ['Allow once', 'Always allow', 'Deny', 'Switch to Auto']);
  // The question needs an option before it can be sent.
  assert.equal(await t.page.$eval('.request:last-child .btn.primary', (el) => el.disabled), true);
  await t.page.click('.option');
  await t.page.click('.request:last-child .btn.primary');
  assert.deepEqual(await t.posted('questionReply'), [{ type: 'questionReply', requestId: 'que_1', answers: [['Vitest']] }]);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('MCP panel: status of every server and a working toggle switch', async () => {
  const t = await open();
  await t.host({ type: 'state', state: conversation });
  // A server that failed or wants a sign-in needs the user now: the "/" button carries the dot, and the row says how many are connected.
  await t.page.waitForSelector('.slash-btn');
  assert.ok(await t.page.$('.slash-btn .alert-dot'), 'a dot flags servers that need attention');
  assert.match(await t.page.$eval('.slash-btn', (el) => el.getAttribute('aria-label')), /an MCP server needs attention/);
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu [data-row="mcp"] .cmd-value-text'), '1 of 4');
  assert.equal(await t.text('.cmd-menu [data-row="mcp"] .cmd-hint'), 'Some need attention');
  assert.ok(await t.page.$('.cmd-menu [data-row="mcp"] .alert-mark'));
  await t.clearPosted();
  await menuRow(t, 'mcp');
  assert.equal((await t.posted('mcpRefresh')).length, 1);
  assert.equal(await t.page.$('.cmd-menu'), null);
  await t.page.waitForSelector('.sheet .row.mcp');
  assert.match(await t.text('.sheet-lede'), /1 of 4 connected for opencode/);
  const rows = await t.page.$$eval('.row.mcp', (els) => els.map((e) => ({ name: e.querySelector('.row-title').textContent, sub: e.querySelector('.row-sub').textContent, on: e.querySelector('.switch').getAttribute('aria-checked') })));
  assert.deepEqual(rows.map((r) => [r.name, r.on]), [['github', 'true'], ['postgres', 'false'], ['sentry', 'true'], ['linear', 'true']]);
  assert.match(rows[0].sub, /Connected, 26 tools/);
  assert.match(rows[2].sub, /ENOENT/);
  assert.match(rows[3].sub, /Needs sign-in/);
  await t.shot('07-mcp-panel-dark');
  await t.clearPosted();
  await t.page.click('.row.mcp:nth-child(2) .switch');
  await t.page.click('.row.mcp:nth-child(1) .switch');
  assert.deepEqual(await t.posted('mcpToggle'), [{ type: 'mcpToggle', name: 'postgres', enabled: true }, { type: 'mcpToggle', name: 'github', enabled: false }]);
  // The host confirms; the switch and the badge follow.
  await t.host({ type: 'patch', patch: { mcp: conversation.mcp.map((m) => (m.name === 'postgres' ? { ...m, status: 'connected', enabled: true } : m)) } });
  await t.page.waitForFunction(() => document.querySelector('.row.mcp:nth-child(2) .switch').getAttribute('aria-checked') === 'true');
  await t.host({ type: 'patch', patch: { mcp: conversation.mcp.map((m) => ({ ...m, status: m.status === 'disabled' ? 'disabled' : 'connected', enabled: m.status !== 'disabled' })) } });
  await t.page.waitForFunction(() => !document.querySelector('.slash-btn .alert-dot'));
  await t.host({ type: 'patch', patch: { mcp: conversation.mcp.map((m) => (m.name === 'postgres' ? { ...m, status: 'connected', enabled: true } : m)) } });
  // Switches work from the keyboard and Escape closes the sheet.
  await t.page.focus('.row.mcp:nth-child(3) .switch');
  await t.page.keyboard.press('Space');
  assert.deepEqual((await t.posted('mcpToggle')).pop(), { type: 'mcpToggle', name: 'sentry', enabled: false });
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  assert.equal(await t.page.$('.sheet'), null);
  // The host can open the panel too (the /mcp command and the title-bar button do this).
  await t.host({ type: 'patch', patch: { panel: { name: 'mcp', nonce: 5 } } });
  await t.page.waitForSelector('.sheet .row.mcp');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('feedback form: kind, details, diagnostics preview and what is sent', async () => {
  const t = await open('dark', 400, 820);
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.messages');
  // /feedback and the title-bar command open it from the host, with the diagnostics filled in.
  await t.host({ type: 'patch', patch: { panel: { name: 'feedback', nonce: 11 } } });
  await t.page.waitForSelector('.sheet .feedback-text');
  assert.equal(await t.text('.sheet-head h2'), 'Send feedback');
  // Bug is the default kind, and nothing can be sent while the form is empty.
  assert.equal(await t.page.$eval('.segmented button.on', (el) => el.textContent), 'Bug');
  assert.equal(await t.page.$eval('.sheet-actions .btn.primary', (el) => el.disabled), true);
  // The user can see exactly what "diagnostics" means before anything leaves.
  await t.page.click('.diagnostics summary');
  const diagnostics = await t.text('.diagnostics pre');
  assert.match(diagnostics, /OpenHub: 0\.5\.0/);
  assert.match(diagnostics, /OS: macOS arm64/);
  await t.page.click('.segmented button:nth-child(2)');
  await t.page.type('.sheet .field-input[type="text"]', 'A cape for Agent Smith');
  await t.page.type('.feedback-text', 'Agent Smith should wear a cape when a build passes.');
  await t.shot('13-feedback');
  assert.equal(await t.page.$eval('.sheet-actions .btn.primary', (el) => el.disabled), false);
  await t.page.click('.sheet-actions .btn.primary');
  assert.deepEqual(await t.posted('feedback'), [{ type: 'feedback', kind: 'idea', title: 'A cape for Agent Smith', description: 'Agent Smith should wear a cape when a build passes.', includeDiagnostics: true }]);
  // Sending closes the form; GitHub opens in the browser from the host side.
  assert.equal(await t.page.$('.sheet'), null);

  // A draft from "/feedback bug <text>" is filled in, diagnostics can be left out, Ctrl+Enter sends.
  await t.clearPosted();
  await t.host({ type: 'patch', patch: { feedbackDraft: { kind: 'bug', text: 'Codex never answers' }, panel: { name: 'feedback', nonce: 12 } } });
  await t.page.waitForSelector('.sheet .feedback-text');
  assert.equal(await t.page.$eval('.feedback-text', (el) => el.value), 'Codex never answers');
  await t.page.click('.check input');
  assert.equal(await t.page.$('.diagnostics'), null);
  await t.page.focus('.feedback-text');
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.up('Control');
  assert.deepEqual(await t.posted('feedback'), [{ type: 'feedback', kind: 'bug', title: '', description: 'Codex never answers', includeDiagnostics: false }]);
  // Copy link: for a browser where a personal GitHub account is signed in (company-managed accounts cannot post).
  await t.clearPosted();
  await t.host({ type: 'patch', patch: { feedbackDraft: { kind: 'idea', text: 'Via another browser' }, panel: { name: 'feedback', nonce: 13 } } });
  await t.page.waitForSelector('.sheet .feedback-text');
  assert.match(await t.text('.sheet'), /company-managed account/);
  await t.page.click('.sheet-actions .btn:not(.primary):not(.quiet)');
  assert.deepEqual(await t.posted('feedback'), [{ type: 'feedback', kind: 'idea', title: '', description: 'Via another browser', includeDiagnostics: true, copyLink: true }]);
  assert.equal(await t.page.$('.sheet'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('/help and /doctor output can be closed; a session can be used as context', async () => {
  const t = await open('dark', 400, 760);
  const now = Date.now();
  const help = { id: 'local_msg_1', sessionId: conversation.sessionId, role: 'assistant', createdAt: now, completedAt: now, parts: [{ id: 'p_help', type: 'text', text: '**Commands**\n\n- `/new` — Start a new session\n- `/doctor` — Check versions' }] };
  await t.host({ type: 'state', state: { ...conversation, messages: [...conversation.messages, help] } });
  await t.page.waitForSelector('.msg.local .msg-close');
  // Only the extension's own messages get a close button.
  assert.equal((await t.page.$$('.msg-close')).length, 1);
  await t.page.$eval('.messages', (el) => (el.scrollTop = el.scrollHeight));
  await t.shot('14-help-closable');
  await t.page.click('.msg.local .msg-close');
  assert.deepEqual(await t.posted('dismissMessage'), [{ type: 'dismissMessage', id: 'local_msg_1' }]);
  await t.host({ type: 'patch', patch: { messages: conversation.messages } });
  await t.page.waitForFunction(() => !document.querySelector('.msg.local'));

  // Sessions panel: every session except the open one can be attached as condensed context.
  await t.clearPosted();
  await t.page.click('.icon-btn[title="History"]');
  await t.page.waitForSelector('.sheet .list .row');
  const rows = await t.page.$$eval('.sheet .list > li', (els) => els.map((e) => !!e.querySelector('[aria-label^="Use "]')));
  assert.equal(rows.filter((x) => !x).length, 1, 'the open session cannot be attached to itself');
  // A row's actions show over its end while it is hovered.
  await t.page.hover('.sheet .list > li:has([aria-label^="Use "])');
  await t.page.click('.sheet .list [aria-label^="Use "]');
  const sent = await t.posted('attachSession');
  assert.equal(sent.length, 1);
  assert.notEqual(sent[0].sessionId, conversation.sessionId);
  assert.equal(await t.page.$('.sheet'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('model button: the model first, then the provider, and the engine only where Copilot is ambiguous', async () => {
  const t = await open('dark', 700, 760);
  await t.host({ type: 'state', state: agentsState() });
  await t.page.waitForFunction(() => document.querySelector('.model-chip .chip-name')?.textContent === 'Opus 5.5');
  assert.equal(await t.page.$('.model-chip .chip-source'), null, 'Claude Code: the model alone');
  const copilot = { id: 'github-copilot', name: 'GitHub Copilot', connected: true, models: [{ providerId: 'github-copilot', modelId: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', contextWindow: 1000000 }] };
  await t.host({ type: 'patch', patch: { engine: 'opencode', providers: [copilot], model: { providerId: 'github-copilot', modelId: 'claude-sonnet-5.5' } } });
  await t.page.waitForFunction(() => document.querySelector('.model-chip .chip-name')?.textContent === 'Sonnet 5.5');
  assert.equal(await t.text('.model-chip .chip-source'), ' · Copilot (opencode)');
  assert.match(await t.page.$eval('.model-chip', (el) => el.getAttribute('aria-label')), /^Model: Claude Sonnet 5\.5 from GitHub Copilot/);
  const cut = await t.page.evaluate(() => [...document.querySelectorAll('.model-chip .chip-source, .model-chip .chip-name')].map((el) => el.scrollWidth > el.clientWidth));
  assert.deepEqual(cut, [false, false], 'nothing on the model button is cut at 700 px');
  await t.shot('17-model-button-copilot-opencode');
  await t.page.close();
  // A narrow bar drops the engine, then the provider; the model's name stays whole.
  for (const [width, source] of [[500, ' · Copilot'], [420, null]]) {
    const n = await open('dark', width, 760);
    await n.host({ type: 'state', state: { ...agentsState(), engine: 'opencode', providers: [copilot], model: { providerId: 'github-copilot', modelId: 'claude-sonnet-5.5' } } });
    await n.page.waitForFunction(() => document.querySelector('.model-chip .chip-name')?.textContent === 'Sonnet 5.5');
    const seen = await n.page.$eval('.model-chip', (el) => {
      const src = el.querySelector('.chip-source');
      const eng = el.querySelector('.chip-engine');
      const name = el.querySelector('.chip-name');
      if (name.scrollWidth > name.clientWidth) return 'cut';
      if (!src || getComputedStyle(src).display === 'none') return null;
      return getComputedStyle(eng).display === 'none' ? src.textContent.replace(eng.textContent, '') : src.textContent;
    });
    assert.equal(seen, source, `at ${width} px`);
    await n.shot(`17-model-button-${width}`);
    assert.deepEqual(n.consoleErrors, []);
    await n.page.close();
  }
  assert.deepEqual(t.consoleErrors, []);
});

await test('popups above a tall message box stay inside the view (model picker, "/" menu)', async () => {
  const t = await open('dark', 700, 520);
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.input-box textarea');
  // A long draft, like a pasted curl command, makes the message box tall.
  await t.page.$eval('.input-box textarea', (el, v) => {
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, Array.from({ length: 16 }, (_, i) => `line ${i + 1} of a long draft`).join('\n'));
  await new Promise((r) => setTimeout(r, 100));
  const inside = (sel) => t.page.$eval(sel, (el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  });
  await modelPopup(t);
  const box = await t.page.$eval('.model-pop', (el) => { const r = el.getBoundingClientRect(); return `${Math.round(r.top)}..${Math.round(r.bottom)}`; });
  assert.ok(await inside('.model-pop'), `the model picker fits above the message box (${box})`);
  await t.shot('18-model-pop-tall-draft');
  await modelPopup(t, true);
  assert.ok(await inside('.model-pop'), 'with the whole list too');
  await t.page.keyboard.press('Escape');
  await t.page.waitForFunction(() => !document.querySelector('.model-pop'));
  await slashMenu(t);
  assert.ok(await inside('.cmd-menu'), 'the "/" menu fits too');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('"/" menu: scrolling it by hand holds while a reply streams in', async () => {
  const t = await open('dark', 400, 420);
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy' } });
  await slashMenu(t);
  const list = '.cmd-menu .cmd-list';
  assert.ok(await t.page.$eval(list, (el) => el.scrollHeight > el.clientHeight), 'the list is long enough to scroll');
  await t.page.$eval(list, (el) => (el.scrollTop = el.scrollHeight));
  const end = await t.page.$eval(list, (el) => el.scrollTop);
  // A running turn sends updates many times a second; each one re-renders the menu.
  for (let i = 0; i < 5; i++) await t.host({ type: 'patch', patch: { activity: 'busy', activityDetail: `step ${i}` } });
  assert.equal(await t.page.$eval(list, (el) => el.scrollTop), end, 'the list stays where it was scrolled');
  // The arrow keys still bring the cursor's row into view.
  await t.page.keyboard.press('ArrowDown');
  assert.ok(await t.page.$eval(list, (el) => el.scrollTop) < end, 'the cursor (second row) is scrolled back into view');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('provider colours: the frame follows the model\'s maker, and can be turned off', async () => {
  const t = await open('dark', 400, 760);
  const frame = () => t.page.evaluate(() => ({ top: getComputedStyle(document.querySelector('.app')).borderTopColor, box: getComputedStyle(document.querySelector('.input-box')).borderColor, provider: document.querySelector('.app').dataset.provider ?? null }));
  await t.host({ type: 'state', state: { ...conversation, engine: 'claude-code', model: { providerId: 'claude-code', modelId: 'sonnet' } } });
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.app')).borderTopColor === 'rgb(217, 119, 87)');
  let f = await frame();
  assert.equal(f.provider, 'anthropic');
  assert.equal(f.top, 'rgb(217, 119, 87)');
  assert.equal(await t.page.$('.model-chip .chip-source'), null, 'Claude Code is its own provider: only the model is named');
  await t.shot('15-provider-claude');
  await t.host({ type: 'patch', patch: { engine: 'codex', model: { providerId: 'codex', modelId: 'default' } } });
  // The colour fades over a quarter second.
  await t.page.waitForFunction(() => document.querySelector('.app').dataset.provider === 'openai' && getComputedStyle(document.querySelector('.app')).borderTopColor === 'rgb(16, 163, 127)');
  f = await frame();
  assert.equal(f.top, 'rgb(16, 163, 127)');
  await t.shot('16-provider-openai');
  await t.host({ type: 'patch', patch: { engine: 'direct', model: { providerId: 'google', modelId: 'gemini-2.5-pro' } } });
  await t.page.waitForFunction(() => document.querySelector('.app').dataset.provider === 'google');
  // Grok is pink on any route, and a maker nobody has heard of takes the engine's colour: never grey, never none.
  await t.host({ type: 'patch', patch: { engine: 'opencode', model: { providerId: 'opencode', modelId: 'grok-4.7' } } });
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.app')).borderTopColor === 'rgb(236, 72, 153)');
  assert.equal((await frame()).provider, 'xai');
  await t.host({ type: 'patch', patch: { model: { providerId: 'openrouter', modelId: 'minimax/minimax-m2' } } });
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.app')).borderTopColor === 'rgb(232, 197, 71)');
  assert.equal((await frame()).provider, 'opencode');
  // Chosen items and focus outlines take the accent instead of the theme's blue.
  const now = Date.now();
  const sessions = ['claude-code', 'opencode', 'vscode-lm', 'codex', 'direct'].map((engine, i) => ({ id: `e${i}`, engine, title: `Session ${i}`, createdAt: now - i * 60000, updatedAt: now - i * 60000 }));
  await t.host({ type: 'patch', patch: { sessions, sessionId: 'e1' } });
  await t.page.click('.icon-btn[title="History"]');
  await t.page.waitForSelector('.segmented > button.on');
  const mixed = await t.page.$eval('.segmented > button.on', (el) => getComputedStyle(el).backgroundColor);
  // 20% of opencode's yellow (232, 197, 71) over nothing.
  assert.match(mixed, /^color\(srgb 0\.9\d* 0\.7\d* 0\.2\d* \/ 0\.2\)$/, `the chosen scope is tinted with the accent (${mixed})`);
  await t.page.focus('.search input');
  assert.equal(await t.page.$eval('.search', (el) => getComputedStyle(el).borderTopColor), 'rgb(232, 197, 71)');
  // The history tags each session with its engine, in that engine's colour.
  const tags = await t.page.$$eval('.engine-tag', (els) => els.map((el) => getComputedStyle(el).color));
  assert.deepEqual(tags, ['rgb(217, 119, 87)', 'rgb(232, 197, 71)', 'rgb(163, 113, 247)', 'rgb(16, 163, 127)', 'rgb(34, 211, 238)']);
  await t.shot('16b-history-engine-colours');
  await t.page.click('.panel-head .icon-btn[title="Close"]').catch(() => t.page.keyboard.press('Escape'));
  // Off: no strip, no dot, the theme's own border, plain tags.
  await t.host({ type: 'patch', patch: { providerColors: false } });
  await t.page.waitForFunction(() => !document.querySelector('.app.branded'));
  assert.equal(await t.page.$('.brand-dot'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('usage panel: this session, totals, per provider and model, per day', async () => {
  const t = await open('dark', 400, 980);
  await t.host({ type: 'state', state: { ...conversation, usage: usageSummary } });
  // "Usage and cost" in the "/" menu runs /usage; the host answers by opening the panel.
  await t.page.waitForSelector('.slash-btn');
  await menuRow(t, 'usage');
  assert.deepEqual(await t.posted('send'), [{ type: 'send', text: '/usage' }]);
  await showPanel(t, 'usage');
  // The panel opens on Month; this session and the totals are the other two tabs.
  await usageTab(t, 'Session');
  await t.page.waitForSelector('.sheet .stats');
  assert.equal((await t.posted('usageRefresh')).length, 1);
  const stats = await t.page.$$eval('.usage-section:first-of-type .stat', (els) => els.map((e) => `${e.querySelector('.stat-label').textContent}=${e.querySelector('.stat-value').textContent}`));
  assert.deepEqual(stats, ['input=8.2k', 'output=612', 'thinking=240', 'cache reads=15k', 'cost=$0.04', 'reply=1']);
  await usageTab(t, 'All time');
  await t.page.waitForSelector('.usage-group');
  const totals = await t.page.$$eval('.usage-section:first-of-type .stat-value', (els) => els.map((e) => e.textContent));
  // Input is new input plus what was stored in the cache; cache reads have a figure of their own.
  assert.deepEqual(totals, ['1.5M', '96k', '41k', '3.4M', '$18.4', '412']);
  const groups = await t.page.$$eval('.usage-group', (els) => els.map((e) => `${e.querySelector('.usage-provider').textContent}|${e.querySelector('.tag').textContent}|${e.querySelectorAll('tbody tr').length}`));
  assert.deepEqual(groups, ['Anthropic|opencode|2', 'openrouter|Direct BYOK|1', 'claude-code|Claude Code|1', 'ollama|Direct BYOK|1']);
  // Bars are proportional: the biggest row is full width, a row a tenth its size is clearly shorter.
  const widths = await t.page.$$eval('.usage-group .bar', (els) => els.map((e) => parseFloat(e.style.width)));
  assert.equal(widths[0], 100);
  assert.ok(widths[1] < 20 && widths[1] > 5, `second bar is proportional (${widths[1]}%)`);
  assert.equal(await t.page.$$eval('.days .day', (els) => els.length), 14);
  assert.match(await t.page.$eval('.days .day:nth-child(11)', (el) => el.title), /261,000 tokens/);
  assert.equal(await t.page.$$eval('.usage-table.sessions tbody tr', (els) => els.length), 3);
  await t.shot('08-usage-panel-dark');
  await t.clearPosted();
  await t.page.click('.sheet-head .btn.quiet');
  assert.equal((await t.posted('usageReset')).length, 1);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('sessions panel: search, switch, rename, delete, new', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, usage: usageSummary } });
  await t.page.waitForSelector('.session-btn');
  await t.page.click('.session-btn');
  await t.page.waitForSelector('.sheet .row.session');
  assert.equal(await t.page.$$eval('.row.session', (els) => els.length), 3);
  assert.equal(await t.text('.row.session.active .row-title'), 'Refactor the auth middleware');
  assert.match(await t.text('.row.session.active .row-sub'), /min ago, 9\.1k tokens/);
  await t.shot('09-sessions-panel-dark');
  await t.page.type('.sheet .search input', 'flaky');
  await t.page.waitForFunction(() => document.querySelectorAll('.row.session').length === 1);
  await t.clearPosted();
  await t.page.click('.row.session .row-main');
  assert.deepEqual(await t.posted('switchSession'), [{ type: 'switchSession', sessionId: 'ses_2' }]);
  assert.equal(await t.page.$('.sheet'), null);

  await t.page.click('button[aria-label="History"]');
  await t.page.waitForSelector('.row.session');
  await t.page.hover('.row.session:nth-child(3)');
  await t.page.click('.row.session:nth-child(3) button[title="Rename"]');
  await t.page.waitForSelector('input.rename');
  await t.page.$eval('input.rename', (el) => el.select());
  await t.page.keyboard.type('Ledger tests');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('renameSession'), [{ type: 'renameSession', sessionId: 'ses_3', title: 'Ledger tests' }]);
  await t.page.hover('.row.session:nth-child(2)');
  await t.page.click('.row.session:nth-child(2) button[title="Delete"]');
  assert.deepEqual(await t.posted('deleteSession'), [{ type: 'deleteSession', sessionId: 'ses_2' }]);
  await t.page.click('.sheet-head .btn.small');
  assert.equal((await t.posted('newSession')).length, 1);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('sessions that need you: banner, History count and sections, notification settings', async () => {
  const t = await open();
  const at = Date.now();
  const attention = [
    { engine: 'opencode', sessionId: 'ses_2', title: 'Why is the CI job flaky?', kind: 'needs', event: 'approval', text: 'Wants to run npm test', since: at - 240_000, quick: { requestId: 'perm_1', command: 'npm test' } },
    { engine: 'codex', sessionId: 'cx_1', title: 'Upgrade to Vite 7', kind: 'needs', event: 'question', text: 'Asked: Keep the old vite.config.js?', since: at - 60_000 },
    { engine: 'opencode', sessionId: 'ses_3', title: 'Write tests for the usage ledger', kind: 'working', text: 'Working', since: at - 130_000 },
    { engine: 'opencode', sessionId: 'ses_9', title: 'Add retry to webhooks', kind: 'done', event: 'finished', text: 'Finished, not opened yet', since: at - 30_000 },
  ];
  await t.host({ type: 'state', state: { ...conversation, attention } });
  await t.page.waitForSelector('.att-banner');
  // The History button counts what to look at: two waiting, one finished unseen (working ones do not count).
  assert.equal(await t.text('.history-btn .count-badge'), '3');
  // The banner: the oldest waiting session first, with Deny / Allow once for its short command.
  assert.match(await t.text('.att-banner .att-item'), /Why is the CI job flaky\?.*Wants to run npm test/);
  assert.match(await t.text('.att-banner .att-more'), /1 more session needs you/);
  await t.shot('70-attention-banner-dark');
  await t.clearPosted();
  await t.page.click('.att-banner .att-actions .btn:not(.primary):not(.quiet)');
  assert.deepEqual(await t.posted('attentionReply'), [{ type: 'attentionReply', requestId: 'perm_1', reply: 'once' }]);
  // Expanded: a question has no approve buttons, only View and answer, which opens it in its engine.
  await t.page.click('.att-banner .att-more');
  await t.page.waitForFunction(() => document.querySelectorAll('.att-banner .att-item').length === 2);
  const second = '.att-banner .att-item:nth-of-type(3)';
  assert.deepEqual(await t.page.$$eval('.att-banner .att-item:last-child .att-actions button', (els) => els.map((b) => b.textContent)), ['View and answer']);
  await t.shot('71-attention-banner-expanded-dark');
  await t.clearPosted();
  await t.page.click('.att-banner .att-item:last-child .btn.primary');
  assert.deepEqual(await t.posted('switchSession'), [{ type: 'switchSession', sessionId: 'cx_1', engine: 'codex' }]);
  void second;
  // Hidden until another session needs you.
  await t.page.click('.att-banner .att-head .icon-btn');
  await t.page.waitForFunction(() => !document.querySelector('.att-banner'));
  await t.host({ type: 'patch', patch: { attention: [...attention, { engine: 'opencode', sessionId: 'ses_8', title: 'New one', kind: 'needs', event: 'approval', text: 'Wants to: edit src/a.ts', since: at }] } });
  await t.page.waitForSelector('.att-banner');

  // History: tabs, with Needs you and Working first under All, then the rest with their marks.
  await t.page.click('.history-btn');
  await t.page.waitForSelector('.history-tabs');
  const heads = await t.page.$$eval('.history-tabs button', (els) => els.map((e) => e.textContent));
  assert.equal(heads[1], 'Needs you 3');
  assert.equal(heads[2], 'Working 1');
  assert.equal(await t.page.$$eval('.sheet .att-mark.needs', (els) => els.length), 3);
  assert.equal(await t.page.$$eval('.sheet .att-mark.working', (els) => els.length), 1);
  await t.shot('72-attention-history-dark');
  await t.page.keyboard.press('Escape');

  // Notification settings from the "/" menu.
  await menuRow(t, 'notifications');
  await t.page.waitForSelector('.notify-row');
  assert.equal(await t.page.$$eval('.notify-row', (els) => els.length), 4);
  assert.deepEqual(await t.page.$$eval('.notify-row:first-child .notify-levels button', (els) => els.map((b) => [b.textContent, b.getAttribute('aria-checked')])), [
    ['Off', 'false'],
    ['In OpenHub', 'false'],
    ['+ VS Code', 'false'],
    ['+ Desktop', 'true'],
  ]);
  await t.clearPosted();
  await t.page.click('.notify-row:nth-child(3) .notify-levels button:nth-child(4)');
  assert.deepEqual(await t.posted('setNotify'), [{ type: 'setNotify', levels: { finished: 'desktop' } }]);
  await t.page.click('.notify-foot .btn');
  assert.equal((await t.posted('testNotification')).length, 1);
  await t.shot('73-notification-settings-dark');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('sessions that need you: banner in light theme and a narrow view', async () => {
  const t = await open('light', 300, 700);
  const at = Date.now();
  await t.host({ type: 'state', state: { ...conversation, attention: [{ engine: 'claude-code', sessionId: 'cc_1', title: 'Fix the login redirect on Safari', kind: 'needs', event: 'approval', text: 'Wants to run npm run test:e2e -- --grep login', since: at, quick: { requestId: 'p', command: 'npm run test:e2e -- --grep login' } }] } });
  await t.page.waitForSelector('.att-banner');
  // Nothing spills sideways at 300 px.
  const fits = await t.page.$eval('.att-banner', (el) => el.scrollWidth <= el.clientWidth + 1);
  assert.ok(fits);
  await t.shot('74-attention-banner-light-narrow');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('sessions panel: every engine\'s saved sessions in one list', async () => {
  const t = await open();
  const now = Date.now();
  const otherSessions = [
    { id: 'cc_1', engine: 'claude-code', title: 'Fix the login bug', createdAt: now - 7200_000, updatedAt: now - 60_000 },
    { id: 'cx_1', engine: 'codex', title: 'Write release notes', createdAt: now - 3 * 86400_000, updatedAt: now - 2 * 86400_000 },
  ];
  await t.host({ type: 'state', state: { ...conversation, otherSessions } });
  await t.page.click('.session-btn');
  await t.page.waitForSelector('.sheet .row.session');
  assert.deepEqual(await t.posted('sessionsRefresh'), [{ type: 'sessionsRefresh' }]);
  // Newest first, across engines, each labelled with its engine.
  const rows = await t.page.$$eval('.row.session', (els) => els.map((e) => `${e.querySelector('.engine-tag')?.textContent}|${e.querySelector('.row-title').textContent}`));
  assert.deepEqual(rows, ['Claude Code|Fix the login bug', 'opencode|Refactor the auth middleware', 'opencode|Why is the CI job flaky?', 'Codex (ChatGPT)|Write release notes', 'opencode|Write tests for the usage ledger']);
  // Another engine's session cannot be renamed from here, but opens in its engine and can be deleted.
  assert.equal(await t.page.$('.row.session:first-child button[title="Rename"]'), null);
  await sleep(400);
  await t.shot('24-sessions-all-engines-dark');
  await t.clearPosted();
  await t.page.click('.row.session:first-child .row-main');
  assert.deepEqual(await t.posted('switchSession'), [{ type: 'switchSession', sessionId: 'cc_1', engine: 'claude-code' }]);
  await t.page.click('.session-btn');
  await t.page.waitForSelector('.segmented');
  await t.page.hover('.row.session:nth-child(4)');
  await t.page.click('.row.session:nth-child(4) button[title="Delete"]');
  assert.deepEqual(await t.posted('deleteSession'), [{ type: 'deleteSession', sessionId: 'cx_1', engine: 'codex' }]);
  // Only this engine's sessions.
  await t.page.select('.engine-filter', 'engine');
  await t.page.waitForFunction(() => document.querySelectorAll('.row.session').length === 3);
  assert.equal(await t.page.$('.row.session .engine-tag'), null);
  await t.page.type('.sheet .search input', 'login');
  await t.page.waitForFunction(() => document.querySelector('.empty-note')?.textContent === 'No session matches.');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('sessions panel: all projects, a session of another project to read, and its folder to open', async () => {
  const t = await open();
  const now = Date.now();
  const day = 86400_000;
  const elsewhere = [
    { id: 'ses_docs1', engine: 'opencode', title: 'Quick check-in on the build', createdAt: now - 5 * day, updatedAt: now - 5 * day, directory: '/work/docs-site' },
    { id: 'cli_doc2', engine: 'claude-code', title: 'Rewrite the install guide', createdAt: now - 21 * day, updatedAt: now - 21 * day, directory: '/work/docs-site' },
    { id: 'cx_m1', engine: 'codex', title: 'Crash on cold start', createdAt: now - 6 * day, updatedAt: now - 6 * day, directory: 'C:\\Users\\me\\Projects\\mobile-app' },
    { id: 'ses_m2', engine: 'opencode', title: 'Plan the offline mode', createdAt: now - 9 * day, updatedAt: now - 9 * day, directory: 'c:/users/me/projects/mobile-app/' },
  ];
  const many = Array.from({ length: 8 }, (_, i) => ({ id: `ses_h${i}`, engine: 'opencode', title: `Here ${i + 1}`, createdAt: now - i * 3600_000, updatedAt: now - i * 3600_000 }));
  await t.host({ type: 'state', state: { ...conversation, sessions: many, sessionId: 'ses_h0' } });
  await t.page.click('.session-btn');
  await t.page.waitForSelector('.sheet .row.session');
  // Opening the history asks for the other projects' sessions too; until they arrive nothing about them is shown.
  assert.deepEqual(await t.posted('sessionsAll'), [{ type: 'sessionsAll' }]);
  assert.deepEqual(await t.page.$$eval('.segmented button', (els) => els.map((e) => [e.textContent, e.getAttribute('aria-selected')])), [['This project', 'true'], ['All projects', 'false']]);
  assert.equal(await t.page.$('.elsewhere-hint'), null);
  assert.equal((await t.page.$$('.row.session')).length, 8);
  assert.equal(await t.page.$('.project-head'), null);

  // This project is the default; a line says what the other projects hold.
  await t.host({ type: 'patch', patch: { allSessions: elsewhere } });
  await t.page.waitForSelector('.elsewhere-hint');
  assert.equal(await t.text('.elsewhere-hint'), '4 more sessions in 2 other projectsShow all projects');
  assert.equal((await t.page.$$('.row.session')).length, 8);
  assert.equal(await t.page.$('.row.session.elsewhere'), null);
  await sleep(300);
  await t.shot('48-history-this-project');

  // All projects: this folder first (its newest few), then each other folder, most recently used first.
  await t.page.click('.elsewhere-hint');
  await t.page.waitForSelector('.project-group');
  assert.equal(await t.page.$eval('.segmented button.on', (el) => el.textContent), 'All projects');
  assert.deepEqual(await t.page.$$eval('.project-head', (els) => els.map((e) => [e.querySelector('.project-name').textContent, e.querySelector('.project-now')?.textContent ?? '', e.querySelector('.project-path').textContent])), [
    ['app', 'open now', '8 sessions'],
    ['docs-site', '', '/work/docs-site'],
    // Two spellings of one Windows folder are one project.
    ['mobile-app', '', 'C:\\Users\\me\\Projects\\mobile-app'],
  ]);
  assert.equal((await t.page.$$('.row.session:not(.elsewhere)')).length, 5);
  assert.equal(await t.text('.more-here'), '3 more in this project');
  assert.deepEqual(await t.page.$$eval('.row.session.elsewhere', (els) => els.map((e) => `${e.querySelector('.engine-tag').textContent}|${e.querySelector('.row-title').textContent}`)), ['opencode|Quick check-in on the build', 'Claude Code|Rewrite the install guide', 'Codex (ChatGPT)|Crash on cold start', 'opencode|Plan the offline mode']);
  // A session of another project is read, used as context or opened in its folder: not renamed or deleted from here.
  assert.equal(await t.page.$('.row.session.elsewhere button[title="Rename"]'), null);
  assert.equal(await t.page.$('.row.session.elsewhere button[title="Delete"]'), null);
  const inside = await t.page.evaluate(() => [...document.querySelectorAll('.project-head, .row.session')].every((el) => el.getBoundingClientRect().right <= document.documentElement.clientWidth));
  assert.ok(inside, 'nothing runs out of the side bar');
  await sleep(300);
  await t.shot('49-history-all-projects');
  await t.page.click('.more-here');
  assert.equal((await t.page.$$('.row.session:not(.elsewhere)')).length, 8);

  // Search covers every project, by title and by folder; the engine filter applies to all of it.
  await t.page.type('.sheet .search input', 'mobile');
  await t.page.waitForFunction(() => document.querySelectorAll('.row.session.elsewhere').length === 2 && document.querySelectorAll('.row.session:not(.elsewhere)').length === 0);
  await t.page.$eval('.sheet .search input', (el) => ((el.value = ''), el.dispatchEvent(new Event('input', { bubbles: true }))));
  await t.page.select('.engine-filter', 'engine');
  await t.page.waitForFunction(() => document.querySelectorAll('.row.session.elsewhere').length === 2);
  assert.deepEqual(await t.page.$$eval('.row.session.elsewhere .row-title', (els) => els.map((e) => e.textContent)), ['Quick check-in on the build', 'Plan the offline mode']);
  await t.page.select('.engine-filter', 'all');

  // The row's buttons.
  await t.clearPosted();
  await t.page.hover('.row.session.elsewhere');
  await t.page.click('.row.session.elsewhere button[aria-label="Open docs-site for Quick check-in on the build"]');
  assert.deepEqual(await t.posted('openSessionFolder'), [{ type: 'openSessionFolder', sessionId: 'ses_docs1', engine: 'opencode' }]);
  await t.page.click('.row.session.elsewhere button[aria-label="Use Quick check-in on the build as context"]');
  assert.deepEqual(await t.posted('attachSession'), [{ type: 'attachSession', sessionId: 'ses_docs1', engine: 'opencode' }]);

  // Clicking the session opens it to read; the chat underneath is untouched.
  await t.page.click('.session-btn');
  await t.page.waitForSelector('.segmented');
  await t.page.$$eval('.segmented button', (els) => els[1].click());
  await t.page.waitForSelector('.row.session.elsewhere');
  await t.clearPosted();
  await t.page.click('.row.session.elsewhere .row-main');
  assert.deepEqual(await t.posted('peekSession'), [{ type: 'peekSession', sessionId: 'ses_docs1', engine: 'opencode' }]);
  assert.deepEqual(await t.posted('switchSession'), []);
  const peeked = [
    { id: 'pm1', sessionId: 'ses_docs1', role: 'user', createdAt: now - 5 * day, completedAt: now - 5 * day, parts: [{ id: 'pp1', type: 'text', text: 'Is the docs build green after the theme update?' }] },
    { id: 'pm2', sessionId: 'ses_docs1', role: 'assistant', createdAt: now - 5 * day + 1, completedAt: now - 5 * day + 9000, parts: [{ id: 'pp2', type: 'text', text: 'Yes. The last build passed in 2 min 10 s.' }] },
  ];
  await t.host({ type: 'patch', patch: { peek: { session: elsewhere[0], messages: peeked } } });
  await t.page.waitForSelector('.app.peek .peek-banner');
  assert.equal(await t.text('.peek-title'), 'From another project: docs-site');
  assert.match(await t.text('.peek-path'), /^\/work\/docs-site · opencode, /);
  assert.equal(await t.text('.peek-session'), 'Quick check-in on the build');
  assert.deepEqual(await t.page.$$eval('.app.peek .msg', (els) => els.map((e) => e.classList.contains('user') ? 'user' : 'assistant')), ['user', 'assistant']);
  assert.match(await t.text('.app.peek .msg.user .bubble'), /docs build green/);
  // Read-only: no message box, no fork or rewind, no bookmark.
  assert.equal(await t.page.$('.app.peek textarea'), null);
  assert.equal(await t.text('.peek-composer'), 'Open docs-site to continue this session');
  assert.equal(await t.page.$eval('.app.peek .rewind-anchor', (el) => getComputedStyle(el).display), 'none');
  const bookmark = await t.page.$('.app.peek .msg-action.bookmark');
  if (bookmark) assert.equal(await t.page.$eval('.app.peek .msg-action.bookmark', (el) => getComputedStyle(el).display), 'none');
  await sleep(300);
  await t.shot('50-session-of-another-project');
  await t.clearPosted();
  await t.page.click('.peek-banner .btn.primary');
  assert.deepEqual(await t.posted('openSessionFolder'), [{ type: 'openSessionFolder', sessionId: 'ses_docs1', engine: 'opencode' }]);
  await t.page.click('.peek-banner .btn:not(.primary)');
  assert.deepEqual(await t.posted('attachSession'), [{ type: 'attachSession', sessionId: 'ses_docs1', engine: 'opencode' }]);
  assert.deepEqual(await t.posted('peekClose'), [{ type: 'peekClose' }]);
  // Escape and Back close it too; closing brings the chat back as it was.
  await t.clearPosted();
  await t.page.keyboard.press('Escape');
  await t.page.click('.peek-back');
  assert.equal((await t.posted('peekClose')).length, 2);
  await t.host({ type: 'patch', patch: { peek: null } });
  await t.page.waitForSelector('textarea');
  assert.equal(await t.page.$('.app.peek'), null);
  assert.ok((await t.page.$$('.msg')).length >= 2, 'the conversation that was open is shown again');
  assert.equal(await t.page.$('.peek-banner'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('the / menu: everything in one small menu, with a filter, the keyboard, and the right message behind every row', async () => {
  const t = await open('dark', 400, 760);
  await t.host({ type: 'state', state: { ...conversation, bookmarks: ['m2'] } });
  await t.page.waitForSelector('.slash-btn');
  assert.equal(await t.page.$eval('.slash-btn', (el) => `${el.getAttribute('aria-haspopup')} ${el.getAttribute('aria-expanded')}`), 'dialog false');
  await t.page.click('.slash-btn');
  await t.page.waitForSelector('.cmd-menu [data-row]');
  assert.equal(await t.page.$eval('.slash-btn', (el) => el.getAttribute('aria-expanded')), 'true');
  // The filter has the focus as soon as the menu is open.
  assert.equal(await t.page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Filter commands');
  // Small: about 320 px wide, at most 60% of the view high (it scrolls inside), above the message box on its left.
  const box = await t.page.$eval('.cmd-menu', (el) => { const r = el.getBoundingClientRect(); const b = document.querySelector('.input-box').getBoundingClientRect(); const l = el.querySelector('.cmd-list'); return { width: r.width, height: r.height, left: r.left, top: r.top, bottom: r.bottom, boxLeft: b.left, boxTop: b.top, scrolls: l.scrollHeight > l.clientHeight, view: window.innerHeight }; });
  assert.ok(Math.abs(box.width - 320) <= 2 && box.height <= box.view * 0.6 + 1 && box.top >= 0 && box.bottom <= box.boxTop && Math.abs(box.left - box.boxLeft) <= 2 && box.scrolls, JSON.stringify(box));
  // Seven sections, each with its rows: a label, a dim hint, and what is set now.
  const sections = await t.page.$$eval('.cmd-section', (els) => els.map((e) => [e.querySelector('h3').textContent, [...e.querySelectorAll('[data-row]')].map((r) => r.dataset.row).join(' ')]));
  assert.deepEqual(sections, [
    // The mascot's switch comes first.
    ['Companion', 'avatar avatar-moves avatar-style'],
    ['Context', 'attach mention'],
    ['Session', 'history changes bookmarks export new'],
    ['Model', 'engine model agent'],
    ['Customize', 'agentSetup mcp providers notifications dictation secrets commands'],
    ['While agents work', 'goal awake'],
    ['Options', 'git-attribution protected environment'],
    ['View', 'usage fileLinks'],
    ['Support', 'doctor feedback'],
  ]);
  const rowText = (id) => t.page.$eval(`.cmd-menu [data-row="${id}"]`, (el) => [el.querySelector('.cmd-label').textContent, el.querySelector('.cmd-hint')?.textContent ?? '', el.querySelector('.cmd-value-text')?.textContent ?? '']);
  assert.deepEqual(await rowText('attach'), ['Attach file', 'From your computer', '']);
  assert.deepEqual(await rowText('bookmarks'), ['Bookmarks', 'Saved replies', '1']);
  assert.deepEqual(await rowText('engine'), ['Engine', '', 'opencode']);
  assert.deepEqual(await rowText('model'), ['Switch model', '', 'Claude Sonnet 5.5']);
  assert.deepEqual(await rowText('agent'), ['Agent', '', 'build']);
  assert.deepEqual(await rowText('mcp'), ['MCP servers', 'Some need attention', '1 of 4']);
  assert.deepEqual(await rowText('usage'), ['Usage and cost', 'This session', '$0.04']);
  assert.ok(await t.page.$$eval('.cmd-menu .cmd-row', (els) => els.every((e) => e.tagName === 'BUTTON' && /^menuitem/.test(e.getAttribute('role')))));
  await t.shot('60-slash-menu-dark');
  await t.page.$eval('.cmd-list', (el) => (el.scrollTop = el.scrollHeight));
  await t.shot('60b-slash-menu-end');
  await t.page.$eval('.cmd-list', (el) => (el.scrollTop = 0));

  // Keyboard: the arrows move, Enter runs, Esc closes and gives the keyboard back to the message box.
  const cursor = () => t.page.$eval('.cmd-menu .cursor', (el) => el.dataset.row);
  assert.equal(await cursor(), 'avatar');
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('ArrowDown');
  assert.equal(await cursor(), 'attach');
  assert.equal(await t.page.$eval('.cmd-filter', (el) => document.getElementById(el.getAttribute('aria-activedescendant'))?.dataset.row), 'attach');
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('ArrowDown');
  assert.equal(await cursor(), 'history');
  for (let i = 0; i < 6; i++) await t.page.keyboard.press('ArrowUp');
  assert.equal(await cursor(), 'feedback', 'the cursor wraps around');
  assert.ok(await t.page.$eval('.cmd-menu .cursor', (el) => { const r = el.getBoundingClientRect(); const l = document.querySelector('.cmd-list').getBoundingClientRect(); return r.top >= l.top && r.bottom <= l.bottom + 1; }), 'the cursor is scrolled into view');
  for (let i = 0; i < 4; i++) await t.page.keyboard.press('ArrowDown');
  assert.equal(await cursor(), 'attach');
  await t.clearPosted();
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('pickFiles'), [{ type: 'pickFiles' }]);
  await t.page.waitForFunction(() => !document.querySelector('.cmd-menu'));
  await slashMenu(t);
  await t.page.keyboard.press('Escape');
  await t.page.waitForFunction(() => !document.querySelector('.cmd-menu'));
  assert.equal(await t.page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');
  // A click outside closes it too.
  await slashMenu(t);
  await t.page.mouse.click(200, 120);
  await t.page.waitForFunction(() => !document.querySelector('.cmd-menu'));

  // Every row does what its header button, pill or command did before.
  const run = async (id) => {
    await t.clearPosted();
    await menuRow(t, id);
  };
  await run('mention');
  assert.equal(await t.page.$eval('textarea', (el) => el.value), '@');
  assert.equal((await t.posted('searchFiles')).pop().query, '');
  await t.page.$eval('textarea', (el) => el.focus());
  await t.page.keyboard.press('Backspace');
  await run('history');
  await t.page.waitForSelector('.sheet .list .row');
  assert.equal(await t.text('.sheet-head h2'), 'Sessions');
  assert.equal(await t.page.$('.cmd-menu'), null);
  await t.page.keyboard.press('Escape');
  for (const [id, text] of [['bookmarks', '/bookmarks'], ['export', '/export'], ['usage', '/usage'], ['doctor', '/doctor']]) {
    await run(id);
    assert.deepEqual(await t.posted('send'), [{ type: 'send', text }], id);
  }
  await run('new');
  assert.deepEqual(await t.posted('newSession'), [{ type: 'newSession' }]);
  await run('providers');
  assert.deepEqual(await t.posted('manageProviders'), [{ type: 'manageProviders' }]);
  await run('feedback');
  assert.deepEqual(await t.posted('openFeedback'), [{ type: 'openFeedback' }]);
  await run('mcp');
  assert.deepEqual(await t.posted('mcpRefresh'), [{ type: 'mcpRefresh' }]);
  await t.page.waitForSelector('.sheet .row.mcp');
  await t.page.keyboard.press('Escape');
  // Engine and Agent open their list inside the menu; Back (or the left arrow) returns.
  await run('engine');
  await t.page.waitForSelector('.cmd-menu .engine-item');
  assert.deepEqual(await t.page.$$eval('.cmd-menu [data-row]', (els) => els.map((e) => e.dataset.row)), ['back', 'engine:opencode', 'engine:claude-code', 'engine:codex', 'engine:vscode-lm', 'engine:direct', 'engine:providers']);
  assert.equal(await t.page.$eval('.cmd-menu [data-row="engine:opencode"]', (el) => el.getAttribute('aria-checked')), 'true');
  await t.shot('60c-slash-menu-engines');
  await t.page.keyboard.press('ArrowLeft');
  await t.page.waitForSelector('.cmd-menu [data-row="engine"]');
  await t.page.click('.cmd-menu [data-row="engine"]');
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('setEngine'), [{ type: 'setEngine', engine: 'claude-code' }]);
  await t.page.waitForFunction(() => !document.querySelector('.cmd-menu'));
  await run('agent');
  await t.page.click('.cmd-menu [data-row="agent:plan"]');
  assert.deepEqual(await t.posted('setAgent'), [{ type: 'setAgent', agent: 'plan' }]);
  // "Switch model" opens the model popup.
  await run('model');
  await t.page.waitForSelector('.model-pop .model-row');
  assert.equal(await t.page.$('.cmd-menu'), null);
  await t.page.keyboard.press('Escape');
  // The Agent Smith switch: the menu stays open, and the row follows the setting.
  await run('avatar');
  assert.deepEqual(await t.posted('setAvatar'), [{ type: 'setAvatar', enabled: false }]);
  assert.ok(await t.page.$('.cmd-menu'));
  await t.page.keyboard.press('Escape');

  // "Slash commands": the full list, filtered by typing. One without an argument runs; one with an argument waits in the box.
  await run('commands');
  await t.page.waitForSelector('.cmd-menu .cmd-slash');
  assert.equal(await t.page.$$eval('.cmd-menu .cmd-slash', (els) => els.length), conversation.commands.length);
  assert.equal(await t.page.$eval('.cmd-filter', (el) => el.placeholder), 'Filter slash commands…');
  await t.page.keyboard.type('comp');
  await t.page.waitForFunction(() => document.querySelectorAll('.cmd-menu .cmd-slash').length === 1);
  assert.equal(await t.text('.cmd-menu .cmd-slash .cmd-name'), '/compact');
  await t.page.keyboard.press('ArrowDown');
  await t.clearPosted();
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('send'), [{ type: 'send', text: '/compact' }]);

  // The filter of the menu itself: rows by their words, and slash commands under them.
  await slashMenu(t);
  await t.page.keyboard.type('mcp');
  // "Skills and MCP" (agent setup) matches too.
  await t.page.waitForFunction(() => document.querySelectorAll('.cmd-menu [data-row]').length === 3);
  assert.deepEqual(await t.page.$$eval('.cmd-menu [data-row]', (els) => els.map((e) => e.dataset.row)), ['agentSetup', 'mcp', '/mcp']);
  assert.deepEqual(await t.page.$$eval('.cmd-section h3', (els) => els.map((e) => e.textContent)), ['Customize', 'Slash commands']);
  await t.shot('60d-slash-menu-filter');
  for (let i = 0; i < 3; i++) await t.page.keyboard.press('Backspace');
  await t.page.keyboard.type('review');
  // "Review session changes" of the menu first, then the engine's /review.
  await t.page.waitForFunction(() => [...document.querySelectorAll('.cmd-menu [data-row]')].map((e) => e.dataset.row).join(' ') === 'changes /review');
  assert.equal(await t.text('.cmd-menu .cmd-slash .tag'), 'opencode');
  await t.clearPosted();
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('Enter');
  await t.page.waitForFunction(() => !document.querySelector('.cmd-menu'));
  assert.equal(await t.page.$eval('textarea', (el) => el.value), '/review ');
  assert.equal(await t.page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA');
  assert.deepEqual(await t.posted('send'), []);
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('a');
  await t.page.keyboard.up('Control');
  await t.page.keyboard.press('Backspace');
  await slashMenu(t);
  await t.page.keyboard.type('zzzz');
  await t.page.waitForFunction(() => document.querySelector('.cmd-empty')?.textContent === 'Nothing matches.');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.press('Escape');

  // Typing / in the message box still opens the inline command list, not the menu.
  await t.page.keyboard.type('/');
  await t.page.waitForSelector('.composer > .popup .popup-item');
  assert.equal(await t.page.$('.cmd-menu'), null);
  await t.page.keyboard.press('Escape');
  await t.page.keyboard.press('Backspace');
  // An engine without agents, a model without effort, nothing bookmarked: those rows are simply not there.
  await t.host({ type: 'patch', patch: { agents: [], agent: null, bookmarks: [], mcp: [] } });
  await slashMenu(t);
  assert.equal(await t.page.$('.cmd-menu [data-row="agent"], .cmd-menu .cmd-effort'), null);
  assert.equal(await t.page.$('.slash-btn .alert-dot'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();

  // Never wider than the view: 300 px, light theme.
  const narrow = await open('light', 300, 600);
  await narrow.host({ type: 'state', state: conversation });
  await slashMenu(narrow);
  const nb = await narrow.page.$eval('.cmd-menu', (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, height: r.height, fits: el.querySelector('.cmd-list').scrollWidth <= el.querySelector('.cmd-list').clientWidth }; });
  assert.ok(nb.left >= 0 && nb.right <= 300 && nb.top >= 0 && nb.height <= 361 && nb.fits, JSON.stringify(nb));
  await narrow.shot('60e-slash-menu-light-narrow');
  assert.deepEqual(narrow.consoleErrors, []);
  await narrow.page.close();
});

await test('composer: says once per message that one is being written, and not for a slash command', async () => {
  const t = await open();
  await t.host({ type: 'state', state: conversation });
  await t.page.type('textarea', '/us');
  assert.equal((await t.posted('composing')).length, 0, 'a command starts nothing');
  await t.page.keyboard.press('Escape');
  for (let i = 0; i < 3; i++) await t.page.keyboard.press('Backspace');
  assert.equal(await t.page.$eval('textarea', (el) => el.value), '');
  await t.page.type('textarea', 'hello there');
  assert.equal((await t.posted('composing')).length, 1, 'once, not per key');
  await t.page.keyboard.press('Enter');
  assert.equal((await t.posted('send')).length, 1);
  await t.page.type('textarea', 'and again');
  assert.equal((await t.posted('composing')).length, 2, 'the next message says so again');
});

await test('composer: one box with everything on its bottom row, and nothing overflows at 300, 400 and 700 px', async () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({ id }));
  const providers = [{ ...conversation.providers[0], models: [{ ...conversation.providers[0].models[0], name: 'Claude Sonnet 5.5 (1M context, preview)', efforts: levels, defaultEffort: 'medium' }] }];
  // The fullest row there is: effort, an agent with a long name, running sub-agents, a context ring with its percentage, Auto.
  const agents = agentsState();
  const reply = { id: 'm9', sessionId: 'ses_1', role: 'assistant', createdAt: Date.now() - 500, completedAt: Date.now() - 400, model: conversation.model, usage: { input: 900_000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 1 }, parts: [{ id: 'm9p', type: 'text', text: 'Done.' }] };
  const full = { ...conversation, providers, effort: 'xhigh', approvals: 'auto', agents: [{ name: 'documentation-writer' }, { name: 'plan' }], agent: 'documentation-writer', activity: 'busy', messages: [...agents.messages.slice(0, 2), reply, agents.messages[2]] };
  for (const [width, theme] of [[300, 'dark'], [400, 'light'], [700, 'dark']]) {
    const t = await open(theme, width, 700);
    await t.host({ type: 'state', state: full });
    await t.page.waitForSelector('.input-row .agents-pill');
    await t.page.waitForSelector('.input-row .context-meter');
    await t.page.focus('textarea');
    await t.page.keyboard.type('a message, so that Send and Stop are both there');
    await t.page.waitForSelector('.send.stop.beside');
    const row = await t.page.$eval('.input-row', (el) => ({ fits: el.scrollWidth <= el.clientWidth, order: [...el.children].map((c) => (c.querySelector('button') ?? c).className.split(' ').find((x) => ['plus-btn', 'slash-btn', 'model-chip', 'agent-btn', 'spacer', 'agents-pill', 'context-meter', 'approvals', 'later-btn', 'mic-btn', 'send'].includes(x))), out: [...el.querySelectorAll('button')].filter((b) => { const r = b.getBoundingClientRect(); const p = el.getBoundingClientRect(); return r.width < 14 || r.left < p.left - 0.5 || r.right > p.right + 0.5; }).map((b) => b.className) }));
    assert.equal(row.fits, true, `the row fits at ${width} px`);
    assert.deepEqual(row.out, [], `every control is whole at ${width} px`);
    // Left to right: +, /, the model, the agent; then sub-agents, the context ring, approvals, Send later, Stop and Send.
    // The mic sits next to Send; at 300 px, with Stop and Send both there, it gives way (the shortcut still works).
    assert.deepEqual(row.order, ['plus-btn', 'slash-btn', 'model-chip', 'agent-btn', 'spacer', 'agents-pill', 'context-meter', 'approvals', 'later-btn', ...(width === 300 ? [] : ['mic-btn']), 'send', 'send'], `order at ${width} px`);
    assert.equal(await t.page.$eval('.input-box', (el) => el.scrollWidth <= el.clientWidth), true);
    assert.equal(await t.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    // Nothing sits under the box any more.
    assert.equal(await t.page.$('.controls, .session-tokens'), null);
    assert.ok(await t.page.$eval('.composer', (el) => el.lastElementChild.classList.contains('input-box')));
    // Labels give way before icons do: the effort first, then the model's name is cut short; the icons all stay.
    const shown = await t.page.evaluate(() => { const vis = (sel) => { const el = document.querySelector(sel); return !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0; }; const name = document.querySelector('.chip-name'); return { effort: vis('.chip-effort'), agentName: vis('.agent-btn .pill-text'), agentIcon: vis('.agent-btn svg'), autoLabel: vis('.pill.approvals .pill-text'), autoIcon: vis('.pill.approvals svg'), nameCut: name.scrollWidth > name.clientWidth, nameWidth: name.clientWidth, dot: vis('.model-chip .dot') }; });
    assert.ok(shown.agentIcon && shown.autoIcon && shown.dot && shown.nameWidth >= 16, `icons stay at ${width} px: ${JSON.stringify(shown)}`);
    if (width === 300) assert.deepEqual([shown.effort, shown.agentName, shown.nameCut], [false, false, true], JSON.stringify(shown));
    if (width === 700) assert.deepEqual([shown.effort, shown.agentName, shown.autoLabel], [true, true, true], JSON.stringify(shown));
    // The ring keeps its click, and the icons of the row are not tinted with the accent.
    await t.clearPosted();
    await t.page.click('.input-row .context-meter');
    assert.deepEqual(await t.posted('send'), [{ type: 'send', text: '/usage' }]);
    const tint = await t.page.evaluate(() => ({ accent: getComputedStyle(document.querySelector('.app')).getPropertyValue('--oh-accent').trim(), plus: getComputedStyle(document.querySelector('.plus-btn')).color, slash: getComputedStyle(document.querySelector('.slash-btn')).color, fg: getComputedStyle(document.body).color }));
    assert.deepEqual([tint.plus, tint.slash], [tint.fg, tint.fg]);
    await t.shot(`62-composer-${width}`);
    // Every menu of the row opens inside the view.
    for (const [button, menu] of [['.plus-btn', '.plus-menu'], ['.agent-btn', '.agent-menu'], ['.pill.approvals', '.approvals-menu'], ['.later-btn', '.later-anchor .menu'], ['.slash-btn', '.cmd-menu'], ['.model-chip', '.model-pop']]) {
      await t.page.click(button);
      await t.page.waitForSelector(menu);
      const r = await t.page.$eval(menu, (el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top }; });
      assert.ok(r.left >= 0 && r.right <= width && r.top >= 0, `${menu} is inside a ${width} px view: ${JSON.stringify(r)}`);
      assert.equal(await t.page.$eval(button, (el) => el.getAttribute('aria-expanded')), 'true');
      await t.page.keyboard.press('Escape');
      await t.page.waitForFunction((m) => !document.querySelector(m), {}, menu);
    }
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  }
});

await test('model popup: the five newest, More models with search, the engine switcher, effort and agent', async () => {
  const t = await open('dark', 400, 760);
  const openai = { id: 'openai', name: 'OpenAI', connected: true, models: [{ providerId: 'openai', modelId: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 400000 }, { providerId: 'openai', modelId: 'gpt-6.3-mini', name: 'GPT-6.3 mini', contextWindow: 400000 }] };
  const providers = [conversation.providers[0], openai, ...conversation.providers.slice(1)];
  await t.host({ type: 'state', state: { ...conversation, providers } });
  await t.page.waitForSelector('.model-chip');
  // The chip: the engine's state as a dot, the model, and nothing else while the model has no effort setting.
  assert.ok(await t.page.$('.model-chip .dot.ready'));
  assert.equal(await t.text('.model-chip .chip-name'), 'Sonnet 5.5');
  assert.equal(await t.page.$eval('.model-chip', (el) => el.getAttribute('aria-expanded')), 'false');
  await t.clearPosted();
  await modelPopup(t);
  assert.equal((await t.posted('modelsShown')).length, 1);
  assert.equal(await t.page.$eval('.model-chip', (el) => el.getAttribute('aria-expanded')), 'true');
  // Five models: the one in use first (with a check), then the newest of every provider in turn. Each says its maker and context size.
  assert.deepEqual(await t.page.$$eval('.model-pop .model-row', (els) => els.map((e) => [e.querySelector('.model-name').textContent, e.querySelector('.model-sub').textContent, e.classList.contains('active')])), [
    ['Claude Sonnet 5.5', 'Anthropic · 1.0M context', true],
    ['GPT-6.3 Astra', 'OpenAI · 400k context', false],
    ['Qwen3 Coder', 'OpenRouter · 262k context', false],
    ['llama3.3:70b', 'Ollama (local)', false],
    ['Claude Haiku 5.5', 'Anthropic · 200k context', false],
  ]);
  assert.ok(await t.page.$('.model-row.active .row-check'));
  assert.equal(await t.page.$('.model-pop .search'), null);
  // Small, over the chip, inside the view; the keyboard starts on the model in use and walks the rows.
  const pop = await t.page.$eval('.model-pop', (el) => { const r = el.getBoundingClientRect(); const c = document.querySelector('.model-chip').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, chipTop: c.top, chipLeft: c.left }; });
  assert.ok(pop.width >= 270 && pop.width <= 300 && pop.left >= 0 && pop.right <= 400 && pop.top > 60 && pop.bottom <= pop.chipTop, `the popup is small and above the chip: ${JSON.stringify(pop)}`);
  assert.ok(Math.abs(pop.left - pop.chipLeft) < 30, 'it hangs over the chip');
  assert.equal(await t.page.evaluate(() => document.activeElement?.closest('.model-row')?.querySelector('.model-name').textContent), 'Claude Sonnet 5.5');
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('ArrowDown');
  assert.equal(await t.page.evaluate(() => document.activeElement?.closest('.model-row')?.querySelector('.model-name').textContent), 'GPT-6.3 Astra');
  await t.shot('11-model-popup-dark');
  await t.clearPosted();
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('setModel'), [{ type: 'setModel', model: { providerId: 'openai', modelId: 'gpt-6.3-astra' } }]);
  assert.equal(await t.page.$('.model-pop'), null);
  assert.equal(await t.page.evaluate(() => document.activeElement?.tagName), 'TEXTAREA', 'the keyboard is back in the message box');

  // More models: the whole list in place, one group per provider, with a search box that has the focus.
  await modelPopup(t, true);
  assert.equal(await t.page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Search models');
  assert.deepEqual(await t.page.$$eval('.model-pop .model-group h3', (els) => els.map((e) => e.textContent)), ['Anthropic', 'OpenAI', 'OpenRouter', 'Ollama (local)']);
  assert.equal(await t.page.$$eval('.model-pop .model-row', (els) => els.length), 6);
  const grown = await t.page.$eval('.model-pop', (el) => { const r = el.getBoundingClientRect(); return { top: r.top, right: r.right, height: r.height, view: window.innerHeight }; });
  assert.ok(grown.top >= 0 && grown.right <= 400 && grown.height <= grown.view * 0.7 + 1, `the grown popup stays inside the view: ${JSON.stringify(grown)}`);
  await t.shot('11b-model-popup-more');
  await t.page.keyboard.type('qwen');
  await t.page.waitForFunction(() => document.querySelectorAll('.model-pop .model-row').length === 1);
  await t.clearPosted();
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('setModel'), [{ type: 'setModel', model: { providerId: 'openrouter', modelId: 'qwen/qwen3-coder' } }]);
  await modelPopup(t, true);
  await t.page.keyboard.type('nothing like this');
  await t.page.waitForFunction(() => /No model matches/.test(document.querySelector('.model-pop')?.textContent ?? ''));
  // Connecting another provider is at the end of the whole list.
  await t.clearPosted();
  await t.page.$eval('.model-pop .pop-foot .btn', (el) => el.click());
  assert.deepEqual(await t.posted('manageProviders'), [{ type: 'manageProviders' }]);

  // The engine switcher: every engine with its state, plans first and Direct BYOK (API keys only) last.
  await modelPopup(t);
  assert.equal(await t.text('.engine-switch'), 'opencode');
  await t.page.click('.engine-switch');
  await t.page.waitForSelector('.model-pop .engine-item');
  assert.deepEqual(await t.page.$$eval('.model-pop .menu-item', (els) => els.map((e) => e.textContent.trim())), ['opencodev1.19.6', 'Claude Codev2.1.328', 'Codex (ChatGPT)not available', 'Copilot / VS Code models', 'Direct BYOKready', 'Sign in, providers and API keys…']);
  assert.deepEqual(await t.page.$$eval('.model-pop .engine-item .dot', (els) => els.map((e) => e.className.replace('dot ', ''))), ['ready', 'ready', 'unavailable', 'idle', 'ready']);
  await t.shot('10-engine-menu-dark');
  await t.clearPosted();
  await t.page.click('.model-pop .engine-item:nth-of-type(5)');
  assert.deepEqual(await t.posted('setEngine'), [{ type: 'setEngine', engine: 'direct' }]);
  // Back on the models, so the new engine's list can be picked from at once.
  await t.page.waitForSelector('.model-pop .model-row');
  await t.page.click('.engine-switch');
  await t.page.click('.model-pop .menu-item:last-of-type');
  assert.deepEqual(await t.posted('manageProviders'), [{ type: 'manageProviders' }]);

  // The agent: a row at the bottom of the popup, and its own button on the message box, one click from the list.
  await t.page.keyboard.press('Escape');
  await modelPopup(t);
  assert.equal(await t.text('.model-pop > .cmd-row .cmd-value-text'), 'build');
  await t.page.click('.model-pop > .cmd-row');
  await t.page.waitForSelector('.model-pop .agent-item');
  await t.clearPosted();
  await t.page.click('.model-pop .agent-item:nth-of-type(3)');
  assert.deepEqual(await t.posted('setAgent'), [{ type: 'setAgent', agent: 'plan' }]);
  await t.page.keyboard.press('Escape');
  assert.equal(await t.page.$('.model-pop'), null);
  assert.equal(await t.text('.agent-btn'), 'build');
  await t.page.click('.agent-btn');
  await t.page.waitForSelector('.agent-menu .agent-item');
  assert.deepEqual(await t.page.$$eval('.agent-menu .agent-item', (els) => els.map((e) => [e.textContent, e.getAttribute('aria-checked')])), [['build', 'true'], ['plan', 'false']]);
  await t.shot('10b-agent-menu-dark');
  await t.clearPosted();
  await t.page.click('.agent-menu .agent-item:nth-child(2)');
  assert.deepEqual(await t.posted('setAgent'), [{ type: 'setAgent', agent: 'plan' }]);
  assert.equal(await t.page.$('.agent-menu'), null);
  // An engine without agents has neither the button nor the row.
  await t.host({ type: 'patch', patch: { agents: [], agent: null } });
  assert.equal(await t.page.$('.agent-btn'), null);
  await modelPopup(t);
  assert.equal(await t.page.$('.model-pop > .cmd-row:not(.compare-row)'), null);
  // A click outside closes the popup.
  await t.page.mouse.click(200, 150);
  await t.page.waitForFunction(() => !document.querySelector('.model-pop'));
  // /model (the host asks for the picker) opens the same popup.
  await showPanel(t, 'models');
  await t.page.waitForSelector('.model-pop .model-row');
  assert.equal(await t.page.$('.sheet'), null);
  await t.page.close();

  // Never wider than the view: a 300 px side bar.
  const narrow = await open('dark', 300, 640);
  await narrow.host({ type: 'state', state: { ...conversation, providers } });
  await modelPopup(narrow, true);
  const box = await narrow.page.$eval('.model-pop', (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top }; });
  assert.ok(box.left >= 0 && box.right <= 300 && box.top >= 0, `the popup fits a 300 px view: ${JSON.stringify(box)}`);
  assert.equal(await narrow.page.$eval('.model-pop', (el) => el.scrollWidth <= el.clientWidth), true);
  await narrow.shot('11c-model-popup-narrow');
  assert.deepEqual([...t.consoleErrors, ...narrow.consoleErrors], []);
  await narrow.page.close();
});

await test('context meter, retry after a failed reply, and recent models', async () => {
  const t = await open();
  // The fixture's last reply used a small part of a 1M-token window: a quiet ring, no number.
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.context-meter');
  assert.equal(await t.page.$eval('.context-meter', (e) => e.className), 'context-meter ok');
  assert.equal(await t.page.$('.context-pct'), null);
  assert.match(await t.page.$eval('.context-meter', (e) => e.title), /^Context: about 24k of 1.0M tokens \(\d+%\)\.$/);
  // Same reply on a model with a small window: the meter turns into a warning with a percentage and advice.
  const used = await t.page.$eval('.context-meter', (e) => e.title);
  const small = JSON.parse(JSON.stringify(conversation));
  const lastWithUsage = small.messages.filter((m) => m.usage).pop();
  const total = lastWithUsage.usage.input + lastWithUsage.usage.output + lastWithUsage.usage.reasoning + lastWithUsage.usage.cacheRead + lastWithUsage.usage.cacheWrite;
  small.providers[0].models[0].contextWindow = Math.round(total / 0.93);
  await t.host({ type: 'state', state: small });
  await t.page.waitForFunction(() => document.querySelector('.context-meter')?.classList.contains('full'));
  assert.equal(await t.text('.context-pct'), '93%');
  assert.match(await t.page.$eval('.context-meter', (e) => e.title), /Run \/compact to make room\.$/);
  assert.notEqual(await t.page.$eval('.context-meter', (e) => e.title), used);
  await t.shot('21-context-meter-dark');
  await t.clearPosted();
  await t.page.$eval('.context-meter', (el) => el.click());
  assert.deepEqual(await t.posted('send'), [{ type: 'send', text: '/usage' }]);

  // Retry shows only when the host offers it, and never while a reply is running.
  assert.equal(await t.page.$('.retry'), null);
  await t.host({ type: 'patch', patch: { canRetry: true } });
  await t.page.waitForSelector('.retry');
  await t.shot('22-retry-dark');
  await t.clearPosted();
  await t.page.click('.retry');
  assert.deepEqual(await t.posted('retry'), [{ type: 'retry' }]);
  // Next to Retry: tell the maintainers. It opens the feedback form as a bug report.
  await t.page.click('.retry-row .report');
  assert.deepEqual(await t.posted('openFeedback'), [{ type: 'openFeedback', kind: 'bug' }]);
  await t.host({ type: 'patch', patch: { activity: 'busy' } });
  await t.page.waitForFunction(() => !document.querySelector('.retry'));
  await t.host({ type: 'patch', patch: { activity: 'idle', canRetry: false } });

  // The model in use comes first in the popup, then the models picked lately (one that is gone is skipped), then the newest.
  await t.host({ type: 'patch', patch: { recentModels: [{ providerId: 'ollama', modelId: 'llama3.3:70b' }, { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' }, { providerId: 'gone', modelId: 'removed-model' }] } });
  await modelPopup(t);
  assert.deepEqual(await t.page.$$eval('.model-pop .model-name', (els) => els.map((e) => e.textContent)), ['Claude Sonnet 5.5', 'llama3.3:70b', 'Qwen3 Coder', 'Claude Haiku 5.5']);
  await t.shot('23-recent-models-dark');
  await t.clearPosted();
  await t.page.click('.model-pop .model-row:nth-child(2) .model-pick');
  assert.deepEqual(await t.posted('setModel'), [{ type: 'setModel', model: { providerId: 'ollama', modelId: 'llama3.3:70b' } }]);
  await modelPopup(t, true);
  await t.page.type('.model-pop .search input', 'haiku');
  await t.page.waitForFunction(() => document.querySelectorAll('.model-pop .model-row').length === 1);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('companion: dots style, poke, listening, and the Agent Smith switch in the / menu', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...base, avatar: { enabled: true, style: 'dots' } } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.style === 'dots', { timeout: 15000 });
  await sleep(600);
  await t.shot('12-dots-dark');
  await t.clearPosted();
  // "Companion style" in the menu changes the style; the host confirms it. The menu stays open.
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu [data-row="avatar-style"] .cmd-value-text'), 'Dots');
  await menuRow(t, 'avatar-style');
  assert.deepEqual(await t.posted('setAvatar'), [{ type: 'setAvatar', style: 'buddy' }]);
  await t.host({ type: 'patch', patch: { avatar: { enabled: true, style: 'buddy' } } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.style === 'buddy');
  assert.equal(await t.text('.cmd-menu [data-row="avatar-style"] .cmd-value-text'), 'Agent Smith');
  await t.page.keyboard.press('Escape');
  // Clicking Agent Smith is just for fun: it reacts, nothing is sent anywhere. It works from the keyboard too.
  await t.clearPosted();
  await t.page.click('.roamer-hit');
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.reaction === 'poke');
  assert.deepEqual(await t.posted(), []);
  assert.equal(await t.page.$eval('canvas.oki', (c) => c.getAttribute('role')), 'img');
  assert.match(await t.page.$eval('canvas.oki', (c) => c.getAttribute('aria-label')), /^Companion: /);
  // Typing makes it pay attention, and it relaxes again afterwards.
  await t.page.focus('textarea');
  await t.page.keyboard.type('hel');
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'listening');
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'idle', { timeout: 5000 });
  // The animation keeps running in every mood without errors.
  const f1 = await t.page.$eval('canvas.oki', (c) => Number(c.dataset.frames));
  await sleep(500);
  assert.ok((await t.page.$eval('canvas.oki', (c) => Number(c.dataset.frames))) > f1);

  // The switch in the menu turns him off: no canvas, no layer, and the status line still says what goes on.
  await slashMenu(t);
  assert.equal(await t.page.$eval('.cmd-menu [data-row="avatar"]', (el) => `${el.getAttribute('role')} ${el.getAttribute('aria-checked')}`), 'menuitemcheckbox true');
  await menuRow(t, 'avatar');
  assert.deepEqual((await t.posted('setAvatar')).pop(), { type: 'setAvatar', enabled: false });
  await t.host({ type: 'patch', patch: { avatar: { enabled: false, style: 'buddy' } } });
  await t.page.waitForFunction(() => !document.querySelector('canvas.oki') && !document.querySelector('.roamer-layer'));
  assert.equal(await t.page.$eval('.cmd-menu [data-row="avatar"]', (el) => el.getAttribute('aria-checked')), 'false');
  assert.equal(await t.page.$('.cmd-menu [data-row="avatar-style"]'), null);
  await menuRow(t, 'avatar');
  assert.deepEqual((await t.posted('setAvatar')).pop(), { type: 'setAvatar', enabled: true });
  await t.page.keyboard.press('Escape');
  assert.equal(await t.text('.welcome h1'), 'OpenHub');
  await t.host({ type: 'patch', patch: { ...conversation, avatar: { enabled: false, style: 'buddy' }, activity: 'busy' } });
  await t.page.waitForSelector('.status-line');
  assert.match(await t.text('.status-line'), /Working/);
  assert.equal(await t.page.$eval('.messages-list', (el) => getComputedStyle(el).paddingBottom), '16px');
  await t.shot('13-no-avatar-dark');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();

  // A view that never shows him never loads his bundle.
  const off = await open();
  await off.host({ type: 'state', state: { ...conversation, avatar: { enabled: false, style: 'buddy' } } });
  await sleep(600);
  assert.equal(await off.page.evaluate(() => !!window.OkiAvatar || !!document.querySelector('script[src*="avatar"]')), false);
  await off.page.close();
});

await test('roamer: stands on the edge of the message box, can be carried and dropped, remembers his place, strolls and dozes off', async () => {
  const t = await open('dark', 460, 760);
  const where = () =>
    t.page.evaluate(() => {
      const r = document.querySelector('.roamer').getBoundingClientRect();
      const b = document.querySelector('.input-box').getBoundingClientRect();
      const feet = window.OkiAvatar?.layout?.footline ?? 0.827;
      return { left: r.left, right: r.right, width: r.width, height: r.height, feet: r.top + feet * r.height, boxTop: b.top, boxLeft: b.left, boxRight: b.right, state: document.querySelector('.roamer').dataset.state };
    });
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.renderer, { timeout: 15000 });
  await sleep(300);
  // A square canvas of about 60 px, at the right end of the box (clear of the Send button), feet on its top border.
  let w = await where();
  assert.ok(Math.abs(w.width - 60) < 1 && Math.abs(w.height - 60) < 1, `60 px square: ${JSON.stringify(w)}`);
  assert.ok(Math.abs(w.feet - w.boxTop) <= 1.5, `feet on the edge: ${JSON.stringify(w)}`);
  assert.ok(Math.abs(w.boxRight - 30 - w.right) <= 1, `at the right, clear of Send: ${JSON.stringify(w)}`);
  assert.equal(w.state, 'stand');
  // The layer over the chat takes no clicks: text under it can be selected and links clicked. Only he can be pressed.
  assert.equal(await t.page.$eval('.roamer-layer', (el) => getComputedStyle(el).pointerEvents), 'none');
  assert.equal(await t.page.$eval('.roamer-hit', (el) => getComputedStyle(el).pointerEvents), 'auto');
  assert.equal(await t.page.evaluate(() => document.elementFromPoint(120, 300)?.closest('.roamer-layer')), null);
  // The last line of a reply stays clear of him.
  assert.equal(await t.page.$eval('.messages-list', (el) => getComputedStyle(el).paddingBottom), '46px');
  await t.shot('70-roamer-standing');

  // The box grows with the text: he rides up with its edge.
  await t.page.focus('textarea');
  await t.page.keyboard.type('one');
  for (let i = 0; i < 3; i++) {
    await t.page.keyboard.down('Shift');
    await t.page.keyboard.press('Enter');
    await t.page.keyboard.up('Shift');
    await t.page.keyboard.type('more');
  }
  await sleep(150);
  const tall = await where();
  assert.ok(tall.boxTop < w.boxTop - 30 && Math.abs(tall.feet - tall.boxTop) <= 1.5, `he follows the edge: ${JSON.stringify(tall)}`);
  await t.page.$eval('textarea', (el) => el.focus());
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('a');
  await t.page.keyboard.up('Control');
  await t.page.keyboard.press('Backspace');
  await sleep(150);

  // Pick him up: a press that moves a few pixels. He follows the pointer anywhere in the chat.
  const hit = await (await t.page.$('.roamer-hit')).boundingBox();
  await t.page.mouse.move(hit.x + hit.width / 2, hit.y + hit.height / 2);
  await t.page.mouse.down();
  await t.page.mouse.move(hit.x + hit.width / 2 + 2, hit.y + hit.height / 2);
  assert.equal((await where()).state, 'stand', 'two pixels are not a pick-up yet');
  await t.page.mouse.move(180, 260, { steps: 6 });
  let c = await where();
  assert.equal(c.state, 'carried');
  assert.ok(Math.abs(c.left + 30 - 180) < 20 && c.feet < 320, `he is where the pointer is: ${JSON.stringify(c)}`);
  await t.shot('71-roamer-carried');
  // Let go: he floats straight down at a gentle pace, and lands on the edge at that x.
  await t.page.mouse.up();
  await sleep(250);
  const falling = await where();
  assert.equal(falling.state, 'fall');
  assert.ok(falling.feet > c.feet + 10 && falling.feet < c.feet + 120, `floating down gently: ${JSON.stringify([c.feet, falling.feet])}`);
  assert.ok(Math.abs(falling.left - c.left) <= 6, 'straight down, with a small sway');
  await t.shot('72-roamer-falling');
  await t.page.waitForFunction(() => document.querySelector('.roamer').dataset.state === 'stand', { timeout: 8000 });
  const landed = await where();
  assert.ok(Math.abs(landed.feet - landed.boxTop) <= 1.5 && Math.abs(landed.left - c.left) <= 1, `landed where he was let go: ${JSON.stringify(landed)}`);
  // The drag was not a poke, and the place is remembered through the view's own state.
  assert.notEqual(await t.page.$eval('canvas.oki', (el) => el.dataset.reaction), 'poke');
  const spot = await t.page.evaluate(() => window.__saved()?.roamerX);
  assert.ok(spot > 0.2 && spot < 0.7, `saved as a place along the edge: ${spot}`);
  await t.shot('73-roamer-landed');
  // Dropped beyond the box: he lands at its end, never outside it.
  const hit2 = await (await t.page.$('.roamer-hit')).boundingBox();
  await t.page.mouse.move(hit2.x + hit2.width / 2, hit2.y + hit2.height / 2);
  await t.page.mouse.down();
  await t.page.mouse.move(-40, 500, { steps: 4 });
  await t.page.mouse.up();
  await t.page.waitForFunction(() => document.querySelector('.roamer').dataset.state === 'stand', { timeout: 8000 });
  const edge = await where();
  assert.ok(Math.abs(edge.left - edge.boxLeft) <= 1, `clamped to the box: ${JSON.stringify(edge)}`);
  assert.equal(await t.page.evaluate(() => window.__saved()?.roamerX), 0);

  // Reopened, he stands where he was left.
  await t.page.reload();
  await t.page.waitForFunction(() => window.__posted.some((m) => m.type === 'ready'));
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.roamer');
  await sleep(200);
  const again = await where();
  assert.ok(Math.abs(again.left - again.boxLeft) <= 1, `remembered: ${JSON.stringify(again)}`);

  // Two minutes with nothing typed, sent or answered: he dozes off. Typing wakes him.
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'idle', { timeout: 15000 });
  await t.page.evaluate(() => {
    const real = Date.now.bind(Date);
    window.__realNow = real;
    Date.now = () => real() + 121_000;
  });
  await t.host({ type: 'patch', patch: { zoom: 1 } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'sleepy');
  assert.equal(await t.page.$('.status-line'), null);
  await sleep(400);
  await t.shot('74-roamer-sleepy');
  await t.page.focus('textarea');
  await t.page.keyboard.type('x');
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'listening');
  await t.page.keyboard.press('Backspace');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();

  // Idle for a while (45 s; 300 ms here), he strolls along the edge, inside the box, and stops again.
  const s = await open('dark', 460, 760, '&roam=300');
  await s.host({ type: 'state', state: conversation });
  await s.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.renderer, { timeout: 15000 });
  const start = await s.page.$eval('.roamer', (el) => el.getBoundingClientRect().left);
  await s.page.waitForFunction(() => document.querySelector('.roamer').dataset.state === 'walk', { timeout: 8000 });
  await s.page.waitForFunction((x) => Math.abs(document.querySelector('.roamer').getBoundingClientRect().left - x) > 3, { timeout: 8000 }, start);
  const mid = await s.page.evaluate(() => { const r = document.querySelector('.roamer').getBoundingClientRect(); const b = document.querySelector('.input-box').getBoundingClientRect(); return { left: r.left, right: r.right, boxLeft: b.left, boxRight: b.right, bottom: r.bottom }; });
  assert.ok(mid.left >= mid.boxLeft - 0.5 && mid.right <= mid.boxRight - 29.5, `inside the box, clear of Send: ${JSON.stringify(mid)}`);
  await s.shot('75-roamer-strolling');
  // The user starts typing: no stroll. He stops where he is.
  await s.page.focus('textarea');
  await s.page.keyboard.type('hello');
  await s.page.waitForFunction(() => document.querySelector('.roamer').dataset.state === 'stand');
  const stopped = await s.page.$eval('.roamer', (el) => el.getBoundingClientRect().left);
  await sleep(250);
  assert.equal(await s.page.$eval('.roamer', (el) => el.getBoundingClientRect().left), stopped);
  // Nor while a reply runs.
  await s.host({ type: 'patch', patch: { activity: 'busy' } });
  await sleep(900);
  assert.equal(await s.page.$eval('.roamer', (el) => el.dataset.state), 'stand');
  assert.equal(await s.page.$eval('.roamer', (el) => el.getBoundingClientRect().left), stopped);
  assert.deepEqual(s.consoleErrors, []);
  await s.page.close();

  // prefers-reduced-motion: no stroll and no float; he is simply put down. Moods still change.
  const q = await open('dark', 460, 760, '&roam=200');
  await q.page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  await q.host({ type: 'state', state: conversation });
  await q.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.renderer, { timeout: 15000 });
  const still = await q.page.$eval('.roamer', (el) => el.getBoundingClientRect().left);
  await sleep(1200);
  assert.equal(await q.page.$eval('.roamer', (el) => el.dataset.state), 'stand');
  assert.equal(await q.page.$eval('.roamer', (el) => el.getBoundingClientRect().left), still);
  const hit3 = await (await q.page.$('.roamer-hit')).boundingBox();
  await q.page.mouse.move(hit3.x + hit3.width / 2, hit3.y + hit3.height / 2);
  await q.page.mouse.down();
  await q.page.mouse.move(200, 200, { steps: 4 });
  await q.page.mouse.up();
  // (With reduced motion the stylesheet turns every transition into a 1 ms one; let that pass.)
  await sleep(60);
  const put = await q.page.evaluate(() => { const r = document.querySelector('.roamer').getBoundingClientRect(); const b = document.querySelector('.input-box').getBoundingClientRect(); return { state: document.querySelector('.roamer').dataset.state, feet: r.top + (window.OkiAvatar?.layout?.footline ?? 0.827) * r.height, boxTop: b.top }; });
  assert.equal(put.state, 'stand');
  assert.ok(Math.abs(put.feet - put.boxTop) <= 1.5, `put down at once: ${JSON.stringify(put)}`);
  await q.host({ type: 'patch', patch: { activity: 'busy' } });
  await q.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'thinking');
  assert.deepEqual(q.consoleErrors, []);
  await q.page.close();
});

await test('companion gallery: every mood renders and animates in both styles', async () => {
  for (const [style, name] of [['buddy', '18-moods-buddy'], ['dots', '19-moods-dots']]) {
    const page = await browser.newPage();
    await page.setViewport({ width: 950, height: 620, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.goto(`${origin}/test/ui/gallery.html?style=${style}`);
    await page.waitForFunction(() => document.querySelectorAll('canvas[data-renderer="webgl"]').length === 12, { timeout: 20000 });
    await sleep(1500);
    const cells = await page.$$eval('canvas', (els) => els.map((c) => ({ mood: c.dataset.mood, frames: Number(c.dataset.frames || 0) })));
    assert.deepEqual([...new Set(cells.map((c) => c.mood))].sort(), ['excited', 'happy', 'idle', 'listening', 'sad', 'sleepy', 'speaking', 'thinking', 'waiting', 'working']);
    assert.ok(cells.every((c) => c.frames > 5), `every canvas animates: ${JSON.stringify(cells)}`);
    await page.screenshot({ path: path.join(outDir, `${name}.png`) });
    assert.deepEqual(errors, []);
    await page.close();
  }
});

await test('layout: text zoom, a wide editor tab, and moving the chat', async () => {
  const t = await open('dark', 1200, 800);
  await t.host({ type: 'state', state: { ...conversation, zoom: 1 } });
  await t.page.waitForSelector('.msg.assistant .md');
  const size = () => t.page.$eval('.msg.assistant .md p', (el) => parseFloat(getComputedStyle(el).fontSize));
  const codeSize = () => t.page.$eval('.code pre', (el) => parseFloat(getComputedStyle(el).fontSize));
  assert.equal(await size(), 13);
  assert.equal(await codeSize(), 12);
  await t.host({ type: 'patch', patch: { zoom: 1.4 } });
  await t.page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--oh-zoom').trim() === '1.4');
  assert.ok(Math.abs((await size()) - 18.2) < 0.1, `text scales with zoom (${await size()}px)`);
  assert.ok(Math.abs((await codeSize()) - 16.8) < 0.1, `code scales with zoom (${await codeSize()}px)`);
  await t.host({ type: 'patch', patch: { zoom: 1 } });
  // In a wide tab the conversation stays a readable, centred column instead of stretching edge to edge.
  const box = await t.page.$eval('.msg.assistant', (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: window.innerWidth - r.right, width: r.width };
  });
  assert.ok(box.width <= 880.5, `column width is capped (${box.width}px)`);
  // The scrollbar gutter sits on the right, so allow for its width.
  assert.ok(Math.abs(box.left - box.right) < 20, `column is centred (${box.left} vs ${box.right})`);
  const input = await t.page.$eval('.input-box', (el) => el.getBoundingClientRect().width);
  assert.ok(input <= 880.5);
  await t.shot('20-wide-editor-tab');
  // /move and /zoom are ordinary commands: they complete with an argument hint and go to the host.
  await t.page.focus('textarea');
  await t.page.keyboard.type('/mov');
  await t.page.waitForSelector('.popup .popup-item');
  await t.page.keyboard.press('Tab');
  assert.equal(await t.page.$eval('textarea', (el) => el.value), '/move ');
  await t.page.keyboard.type('right');
  await t.clearPosted();
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('send'), [{ type: 'send', text: '/move right' }]);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('streaming: chunks are revealed evenly, as Markdown that keeps its shape, and the view glides after them', async () => {
  const t = await open('dark', 420, 560);
  const sid = 'ses_1';
  // What a provider that sends whole paragraphs delivers: two chunks, half a second apart.
  const first = 'The middleware **re-validates the token** on every request, which is where the time goes. See [the guide](https://example.com/guide) and cache the claims on `req.auth`, so that a warm request no longer touches the key store at all.\n\n| Route | Before | After |\n|---|---|---|\n| /api/users | 41 ms | 12 ms |\n| /healthz | 39 ms | 1 ms |\n\n';
  const second = '```ts\nexport function auth(req, res, next) {\n  req.auth ??= verify(req.headers.authorization);\n  next();\n}\n```\n\n1. Cache the *decoded* claims\n2. Skip validation for the health check\n\nAfter the change every request is **three times faster**, and the health check answers without a token. That is the whole fix.';
  // The same reply, finished, earlier in the conversation: what the streamed one must end up as.
  const reference = { id: 'ref', sessionId: sid, role: 'assistant', createdAt: 10, completedAt: 11, parts: [{ id: 'refp', type: 'text', text: first + second }] };
  const live = { id: 'live', sessionId: sid, role: 'assistant', createdAt: Date.now(), parts: [{ id: 'lp', type: 'text', text: '' }] };
  await t.host({ type: 'state', state: { ...conversation, avatar: { enabled: false, style: 'buddy' }, activity: 'busy', messages: [reference, ...conversation.messages, { id: 'ask', sessionId: sid, role: 'user', createdAt: Date.now() - 1, parts: [{ id: 'askp', type: 'text', text: 'And in more detail?' }] }, live] } });
  await t.page.waitForSelector('[data-message-id="live"]');
  const r = await t.page.evaluate(
    async (chunks) => {
      const scroller = document.querySelector('.messages');
      const md = () => document.querySelector('[data-message-id="live"] .md');
      const frames = [];
      const raw = [];
      let watching = true;
      const watch = (time) => {
        if (!watching) return;
        const el = md();
        // Syntax on screen as text although it is about to become formatting.
        for (const p of el?.querySelectorAll('.mdb > p, .mdb > ol, .mdb > ul') ?? []) if (/\*|`|\|\s*-|\]\(/.test(p.textContent)) raw.push(p.textContent);
        frames.push({ time, chars: el?.textContent.length ?? 0, top: scroller.scrollTop, bottom: scroller.scrollTop + scroller.clientHeight, behind: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight });
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      for (const delta of chunks) {
        window.__host({ type: 'event', event: { type: 'part.delta', sessionId: 'ses_1', messageId: 'live', partId: 'lp', delta } });
        await sleep(500);
      }
      // The turn ends while the last chunk is still being revealed.
      const ended = performance.now();
      window.__host({ type: 'patch', patch: { activity: 'idle' } });
      const whole = document.querySelector('[data-message-id="ref"] .md');
      while (md().innerHTML !== whole.innerHTML && performance.now() - ended < 3000) await new Promise((res) => requestAnimationFrame(res));
      const finished = performance.now() - ended;
      await sleep(100);
      watching = false;
      // Once everything is on screen nothing keeps running: no frame callback, no timer of the reveal.
      const realRaf = window.requestAnimationFrame;
      let idleFrames = 0;
      window.requestAnimationFrame = (cb) => (idleFrames++, realRaf(cb));
      await sleep(400);
      window.requestAnimationFrame = realRaf;
      return { frames, raw, finished, idleFrames, same: md().innerHTML === whole.innerHTML, total: whole.textContent.length };
    },
    [first, second],
  );
  const steps = r.frames.slice(1).map((f, i) => f.chars - r.frames[i].chars);
  const grew = steps.filter((d) => d > 0);
  console.log(`      ${r.total} characters appeared in ${grew.length} steps, at most ${Math.max(...grew)} at once; everything was on screen ${Math.round(r.finished)} ms after the turn ended`);
  assert.ok(r.same, 'the streamed reply ends up exactly as the finished one is rendered');
  // Painted as they arrive, two chunks are two steps of several hundred characters each.
  assert.ok(grew.length >= 10, `the text flows in over many frames (${grew.length} steps)`);
  assert.ok(Math.max(...grew) <= 150, `no step shows a large piece at once (${Math.max(...grew)} characters)`);
  assert.ok(steps.filter((d) => d < -2).length === 0, `text that is on screen stays there (${steps.filter((d) => d < 0)})`);
  assert.deepEqual(r.raw, [], 'no unfinished Markdown is shown as text');
  assert.ok(r.finished < 600, `the end of the reply is shown promptly once the turn is over (${Math.round(r.finished)} ms)`);
  // The view follows the end without a step back, and never trails it by more than about a line.
  const tops = r.frames.map((f) => f.top);
  // Judged by the lower edge of what is shown: the view itself changes height when the turn ends (the message box does).
  const back = r.frames.flatMap((f, i) => (i > 0 && f.bottom < r.frames[i - 1].bottom - 0.5 ? [`${r.frames[i - 1].bottom} to ${f.bottom} (${r.frames[i - 1].chars} to ${f.chars} characters)`] : []));
  assert.deepEqual(back, [], 'the view only moves forwards');
  assert.ok(tops[tops.length - 1] > tops[0] + 100, 'the reply outgrew the view, so it had to be followed');
  const behind = Math.max(...r.frames.map((f) => f.behind));
  assert.ok(behind <= 40, `the end of the reply stays in view (${behind}px behind at most)`);
  assert.ok(r.frames[r.frames.length - 1].behind <= 2, 'and the view comes to rest at the end');
  assert.equal(r.idleFrames, 0, 'nothing is left running once the reply is on screen');
  await t.shot('45-streaming-revealed-dark');

  // Reduced motion: no pacing and no glide. A chunk is simply there.
  await t.page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  const again = { id: 'live2', sessionId: sid, role: 'assistant', createdAt: Date.now() + 5, parts: [{ id: 'lp2', type: 'text', text: '' }] };
  await t.host({ type: 'patch', patch: { activity: 'busy', messages: [reference, ...conversation.messages, { ...live, parts: [{ id: 'lp', type: 'text', text: first + second }] }, again] } });
  await t.host({ type: 'event', event: { type: 'part.delta', sessionId: sid, messageId: 'live2', partId: 'lp2', delta: first + second } });
  assert.equal(await t.page.$eval('[data-message-id="live2"] .md', (el) => el.innerHTML), await t.page.$eval('[data-message-id="ref"] .md', (el) => el.innerHTML), 'with reduced motion a chunk is shown at once');
  assert.ok((await t.page.$eval('.messages', (el) => el.scrollHeight - el.scrollTop - el.clientHeight)) <= 2, 'and the view is at the end at once');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('performance: a long streamed reply stays smooth', async () => {
  const t = await open('dark', 420, 800);
  const para = 'The **quick** brown fox jumps over the lazy dog and keeps running through `code` and [links](https://example.com) until the paragraph ends.\n\n';
  const code = '```ts\nexport function add(a: number, b: number) {\n  return a + b;\n}\n```\n\n';
  let doc = '';
  for (let i = 0; i < 60; i++) doc += `### Section ${i + 1}\n\n` + para + (i % 3 === 0 ? code : '- one\n- two\n- three\n\n');
  doc += 'ENDMARK\n';
  await t.host({ type: 'state', state: { ...conversation, avatar: { enabled: false, style: 'buddy' }, activity: 'busy', messages: [...conversation.messages, { id: 'big', sessionId: 'ses_1', role: 'assistant', createdAt: Date.now(), parts: [{ id: 'bp', type: 'text', text: '' }] }] } });
  await t.page.waitForSelector('[data-message-id="big"]');
  const r = await t.page.evaluate(async (text) => {
    let longest = 0;
    new PerformanceObserver((l) => l.getEntries().forEach((e) => (longest = Math.max(longest, e.duration)))).observe({ entryTypes: ['longtask'] });
    const start = performance.now();
    let first;
    // The host sends streamed tokens in small batches, about one per frame.
    const size = 12;
    for (let i = 0, n = 0; i < text.length; n++) {
      const events = [];
      for (let k = 0; k < 4 && i < text.length; k++, i += size) events.push({ type: 'part.delta', sessionId: 'ses_1', messageId: 'big', partId: 'bp', delta: text.slice(i, i + size) });
      window.__host({ type: 'events', events });
      await new Promise((res) => setTimeout(res, 0));
      // Remember the first rendered block: it must survive every later chunk untouched.
      if (!first && n > 30) first = document.querySelector('[data-message-id="big"] .mdb');
    }
    while (!document.querySelector('[data-message-id="big"] .md')?.textContent.includes('ENDMARK')) await new Promise((res) => setTimeout(res, 10));
    const total = performance.now() - start;
    await new Promise((res) => setTimeout(res, 150));
    return { total, longest, blocks: document.querySelectorAll('[data-message-id="big"] .mdb').length, firstKept: !!first && first.isConnected && first === document.querySelector('[data-message-id="big"] .mdb'), chunks: Math.ceil(text.length / size) };
  }, doc);
  console.log(`      streamed ${r.chunks} chunks into ${r.blocks} blocks in ${Math.round(r.total)} ms, longest task ${Math.round(r.longest)} ms`);
  assert.ok(r.firstKept, 'earlier blocks keep their DOM nodes while later text streams in');
  assert.ok(r.blocks >= 150, `rendered block by block (${r.blocks})`);
  // Generous limits so slow CI machines pass; a regression to whole-message re-rendering takes several times longer.
  assert.ok(r.total < 5000, `finished in ${Math.round(r.total)} ms`);
  assert.ok(r.longest < 400, `no long main-thread stalls (${Math.round(r.longest)} ms)`);
  // The view sticks to the bottom while streaming.
  const gap = await t.page.$eval('.messages', (el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  assert.ok(gap < 60, `stays scrolled to the newest text (${gap}px from the bottom)`);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('copy button on every response', async () => {
  const t = await open();
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.msg.assistant .copy-reply');
  // The whole reply as Markdown: its text, without thinking or tool calls.
  const reply = conversation.messages[1].parts.filter((p) => p.type === 'text').map((p) => p.text.trim()).join('\n\n');
  await t.clearPosted();
  await t.page.click('.msg.assistant .copy-reply');
  assert.deepEqual(await t.posted('copy'), [{ type: 'copy', text: reply }]);
  await t.page.waitForFunction(() => document.querySelector('.copy-reply')?.getAttribute('data-tip') === 'Copied');
  assert.match(await t.text('.msg.assistant .msg-foot .meta'), /8\.2k in/);
  await t.shot('19-copy-response-dark');
  await t.page.waitForFunction(() => document.querySelector('.copy-reply')?.getAttribute('data-tip') === 'Copy', { timeout: 4000 });
  // A reply that is still streaming offers no copy button yet; it appears once it is done.
  const streaming = { id: 'm3', sessionId: 'ses_1', role: 'assistant', createdAt: Date.now(), parts: [{ id: 'q1', type: 'text', text: 'Half an ans' }] };
  await t.host({ type: 'patch', patch: { messages: [...conversation.messages, streaming], activity: 'busy' } });
  assert.equal(await t.page.$$eval('.msg.assistant', (els) => els.at(-1).querySelector('.copy-reply')), null);
  await t.host({ type: 'patch', patch: { messages: [...conversation.messages, { ...streaming, completedAt: Date.now(), parts: [{ id: 'q1', type: 'text', text: 'Half an answer, then the rest.' }] }], activity: 'idle' } });
  await t.clearPosted();
  await t.page.$$eval('.msg.assistant .copy-reply', (els) => els.at(-1).click());
  assert.deepEqual(await t.posted('copy'), [{ type: 'copy', text: 'Half an answer, then the rest.' }]);
  assert.equal(await t.page.$$eval('.msg.user .copy-reply', (els) => els.length), 0);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('Claude Code and Codex ask to sign in with the account first, API key second', async () => {
  const t = await open();
  const claude = { ...base, engine: 'claude-code', sessions: [], model: { providerId: 'claude-code', modelId: 'default' }, auth: { engine: 'claude-code', mode: 'subscription', signedIn: false } };
  await t.host({ type: 'state', state: claude });
  await t.page.waitForSelector('.callout.account');
  assert.equal(await t.text('.callout.account .callout-title'), 'Sign in to Claude Code with your Claude account');
  assert.match(await t.text('.callout.account'), /Claude Pro or Max plan: no API key and no per-token charges/);
  assert.equal(await t.text('.callout.account .btn.primary'), 'Sign in with Claude');
  assert.equal(await t.page.$('.recent'), null);
  await t.shot('20-sign-in-claude-dark');
  await t.clearPosted();
  await t.page.click('.callout.account .btn.primary');
  assert.deepEqual(await t.posted('signIn'), [{ type: 'signIn' }]);
  const [apiKey] = await t.page.$$('xpath/.//button[contains(., "Use an API key instead")]');
  await apiKey.click();
  assert.deepEqual(await t.posted('useApiKey'), [{ type: 'useApiKey' }]);

  // Waiting for the browser sign-in.
  await t.host({ type: 'patch', patch: { auth: { ...claude.auth, pending: true } } });
  await t.page.waitForFunction(() => /Waiting for your Claude sign-in/.test(document.querySelector('.callout.account')?.textContent ?? ''));
  assert.ok(await t.page.$('.callout.account .spinner'));

  // Signed in: the welcome comes back, with the account shown.
  await t.host({ type: 'patch', patch: { auth: { engine: 'claude-code', mode: 'subscription', signedIn: true, billing: 'subscription', label: 'Claude account · Max · me@example.com' } } });
  await t.page.waitForSelector('.account-chip');
  assert.match(await t.text('.account-chip'), /Claude account · Max · me@example\.com.*Change/);
  assert.ok(await t.page.$('.welcome .brand-mark'));
  assert.equal(await t.page.$('.callout'), null);
  await t.clearPosted();
  await t.page.click('.account-chip');
  assert.deepEqual(await t.posted('accountMenu'), [{ type: 'accountMenu' }]);

  // Codex: ChatGPT account, with a device-code option; and a warning when it is billing an API key.
  const codex = { ...base, engine: 'codex', engines: base.engines.map((e) => (e.engine === 'codex' ? { engine: 'codex', state: 'ready', version: '0.170.0' } : e)), sessions: [], model: { providerId: 'codex', modelId: 'default' }, auth: { engine: 'codex', mode: 'subscription', signedIn: true, billing: 'apiKey', label: 'API key (saved by `codex login`)' } };
  await t.host({ type: 'state', state: codex });
  await t.page.waitForFunction(() => /Codex \(ChatGPT\) is using an API key/.test(document.querySelector('.callout.account')?.textContent ?? ''));
  assert.match(await t.text('.callout.account'), /ChatGPT Plus or Pro plan instead/);
  await t.clearPosted();
  const [device] = await t.page.$$('xpath/.//button[contains(., "Use a device code")]');
  await device.click();
  assert.deepEqual(await t.posted('signIn'), [{ type: 'signIn', deviceCode: true }]);

  // API-key mode without a key, inside a conversation: a bar above the composer.
  await t.host({ type: 'state', state: { ...conversation, engine: 'claude-code', auth: { engine: 'claude-code', mode: 'apiKey', signedIn: false } } });
  await t.page.waitForSelector('.callout.auth-bar');
  assert.equal(await t.text('.auth-bar .callout-title'), 'Add an API key for Claude Code');
  await t.clearPosted();
  await t.page.click('.auth-bar .btn.primary');
  assert.deepEqual(await t.posted('useApiKey'), [{ type: 'useApiKey' }]);
  await t.shot('21-api-key-bar-dark');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('Ask / Auto approvals, and tokens for the open session', async () => {
  const t = await open('dark', 400, 900);
  const u = (input, output, cost) => ({ input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost });
  const extra = [
    { id: 'm3', sessionId: 'ses_1', role: 'user', createdAt: Date.now() - 30_000, parts: [{ id: 'u3', type: 'text', text: 'And the tests?' }] },
    { id: 'm4', sessionId: 'ses_1', role: 'assistant', createdAt: Date.now() - 29_000, completedAt: Date.now() - 20_000, model: { providerId: 'anthropic', modelId: 'claude-haiku-5-5' }, usage: u(2100, 300, 0.002), parts: [{ id: 'a4', type: 'text', text: 'Added two tests.' }] },
  ];
  const state = { ...conversation, messages: [...conversation.messages, ...extra], approvals: 'ask' };
  await t.host({ type: 'state', state });
  await t.page.waitForSelector('.pill.approvals');
  assert.equal(await t.text('.pill.approvals'), 'Ask');
  // What the open session has cost is the "Usage and cost" row of the "/" menu; it opens the usage panel.
  assert.equal(await t.page.$('.session-tokens'), null);
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu [data-row="usage"] .cmd-value-text'), '$0.04');
  assert.match(await t.page.$eval('.cmd-menu [data-row="usage"]', (el) => el.title), /This session used 9,092 tokens \(\$0\.04\) over 1 reply: 8,240 new input tokens.*Cache reads are not part of the token count/);
  await t.clearPosted();
  await menuRow(t, 'usage');
  assert.deepEqual(await t.posted('send'), [{ type: 'send', text: '/usage' }]);

  // Ask / Auto menu.
  await t.page.click('.pill.approvals');
  await t.page.waitForSelector('.approvals-menu');
  assert.deepEqual(await t.page.$$eval('.approvals-menu .menu-label', (els) => els.map((e) => e.textContent)), ['Ask before acting', 'Auto']);
  await t.shot('22-approvals-menu-dark');
  await t.clearPosted();
  await t.page.$$eval('.approvals-menu .menu-item', (els) => els[1].click());
  assert.deepEqual(await t.posted('setApprovals'), [{ type: 'setApprovals', mode: 'auto' }]);
  await t.host({ type: 'patch', patch: { approvals: 'auto' } });
  assert.equal(await t.text('.pill.approvals'), 'Auto');
  assert.ok(await t.page.$('.pill.approvals.auto'));

  // A permission prompt offers to switch to Auto.
  await t.host({ type: 'patch', patch: { approvals: 'ask', permissions: [{ id: 'per_1', sessionId: 'ses_1', kind: 'bash', title: 'Run a command: run the tests', detail: 'npm test' }] } });
  await t.page.waitForSelector('.request .auto-switch');
  await t.clearPosted();
  await t.page.click('.request .auto-switch');
  assert.deepEqual(await t.posted('setApprovals'), [{ type: 'setApprovals', mode: 'auto' }]);
  await t.host({ type: 'patch', patch: { permissions: [] } });

  // The usage panel lists every reply of the session.
  await t.host({ type: 'patch', patch: { sessionUsage: { ...conversation.sessionUsage, messages: 2 } } });
  await showPanel(t, 'usage');
  await usageTab(t, 'Session');
  await t.page.waitForSelector('.reply-rows');
  assert.match(await t.text('.usage-section h3'), /This session: Refactor the auth middleware/);
  const rows = await t.page.$$eval('.usage-table.replies tbody tr', (els) => els.map((e) => [...e.children].map((c) => c.textContent.trim()).join('|')));
  // In, cached (read back from the prompt cache), out, cost.
  assert.deepEqual(rows, ['2|claude-haiku-5-5|2.1k||300|$0.0020', '1|claude-sonnet-5-5|8.2k|15k|852|$0.04']);
  await t.shot('23-usage-per-reply-dark');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('effort: a slider for models that have the setting', async () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({ id }));
  const providers = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      connected: true,
      models: [
        { providerId: 'claude-code', modelId: 'opus', name: 'Opus 5.5', efforts: levels, defaultEffort: 'medium' },
        { providerId: 'claude-code', modelId: 'legacy', name: 'Legacy model' },
      ],
    },
  ];
  const state = { ...conversation, engine: 'claude-code', providers, agents: [], agent: undefined, model: { providerId: 'claude-code', modelId: 'opus' }, effort: undefined };
  const t = await open();
  await t.host({ type: 'state', state });
  await t.page.waitForSelector('.model-chip .chip-effort');
  // Nothing chosen: the chip shows the model's own level, short; the full word is for screen readers and the tooltip.
  assert.equal(await t.text('.model-chip .chip-effort'), 'Med');
  assert.match(await t.page.$eval('.model-chip', (el) => el.getAttribute('aria-label')), /^Model: Opus 5\.5, effort Medium\./);
  assert.equal(await t.page.$eval('.model-chip .chip-effort', (el) => getComputedStyle(el).display), 'none', 'in a 400 px side bar the effort gives way to the model name');
  /** Drag the slider to a stop, the way a pointer does: the value changes and `input` fires. */
  const slide = (page, to) =>
    page.$eval('.model-pop .effort-range', (el, v) => {
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, to);
  const slider = (page = t.page) => page.$eval('.model-pop .effort-row', (el) => ({ value: el.querySelector('.effort-range').value, max: el.querySelector('.effort-range').max, text: el.querySelector('.effort-range').getAttribute('aria-valuetext'), now: el.querySelector('.effort-now').textContent, stops: [...el.querySelectorAll('.effort-stop')].map((x) => x.textContent), on: el.querySelector('.effort-stop.on').textContent, hint: el.querySelector('.effort-hint')?.textContent.trim() }));
  await modelPopup(t);
  // A slider: "Default" (the model's own level) first, then the model's levels, lightest first. The current one is highlighted.
  assert.match(await t.page.$eval('.model-pop .effort-row', (el) => el.title), /more thorough, but slower/);
  assert.deepEqual(await slider(), { value: '0', max: '5', text: 'Default (Medium)', now: 'Default (Medium)', stops: ['Default', 'Low', 'Med', 'High', 'XHigh', 'Max'], on: 'Default', hint: "The model's own setting" });
  await sleep(200);
  await t.shot('25-effort-slider-dark');
  await t.clearPosted();
  await slide(t.page, 3);
  assert.deepEqual(await t.posted('setEffort'), [{ type: 'setEffort', effort: 'high' }]);
  assert.ok(await t.page.$('.model-pop'), 'the popup stays open while the level is set');
  await t.host({ type: 'patch', patch: { effort: 'high' } });
  assert.deepEqual(await slider(), { value: '3', max: '5', text: 'High', now: 'High', stops: ['Default', 'Low', 'Med', 'High', 'XHigh', 'Max'], on: 'High', hint: 'More thorough, slower' });
  // The keyboard moves it a stop at a time, and a level's name under it can be clicked.
  await t.clearPosted();
  await t.page.focus('.model-pop .effort-range');
  await t.page.keyboard.press('ArrowRight');
  assert.deepEqual(await t.posted('setEffort'), [{ type: 'setEffort', effort: 'xhigh' }]);
  await t.clearPosted();
  await t.page.click('.model-pop .effort-stop:nth-child(2)');
  assert.deepEqual(await t.posted('setEffort'), [{ type: 'setEffort', effort: 'low' }]);

  // The host confirms the choice. Only the top level carries the warning about limits, and tints the chip.
  await t.host({ type: 'patch', patch: { effort: 'max' } });
  await t.page.waitForFunction(() => document.querySelector('.model-chip .chip-effort')?.textContent === 'Max');
  assert.equal(await t.page.$eval('.model-chip', (el) => el.classList.contains('costly')), true);
  assert.equal((await slider()).hint, 'Uses your limits much faster');
  assert.ok(await t.page.$('.model-pop .effort-row.costly .effort-hint.warn'));
  // Back to the model's own level.
  await t.clearPosted();
  await slide(t.page, 0);
  assert.deepEqual(await t.posted('setEffort'), [{ type: 'setEffort', effort: null }]);
  await t.host({ type: 'patch', patch: { effort: null } });
  await t.page.waitForFunction(() => document.querySelector('.model-chip .chip-effort')?.textContent === 'Med');
  assert.equal(await t.page.$eval('.model-chip', (el) => el.classList.contains('costly')), false);
  await t.page.keyboard.press('Escape');

  // The same slider is in the "/" menu; there the arrow keys reach it, and left and right move it.
  await t.host({ type: 'patch', patch: { effort: 'high' } });
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu .effort-now'), 'High');
  for (let i = 0; i < 30 && !(await t.page.$('.cmd-menu .cmd-effort.cursor')); i++) await t.page.keyboard.press('ArrowDown');
  assert.ok(await t.page.$('.cmd-menu .cmd-effort.cursor'));
  await t.clearPosted();
  await t.page.keyboard.press('ArrowRight');
  await t.page.keyboard.press('ArrowLeft');
  assert.deepEqual(await t.posted('setEffort'), [{ type: 'setEffort', effort: 'xhigh' }, { type: 'setEffort', effort: 'medium' }]);
  await sleep(150);
  await t.shot('25b-effort-in-menu');
  await t.page.keyboard.press('Escape');

  // A model without the setting has no slider, in neither place, and no effort on the chip.
  await t.host({ type: 'patch', patch: { model: { providerId: 'claude-code', modelId: 'legacy' } } });
  await t.page.waitForFunction(() => !document.querySelector('.model-chip .chip-effort'));
  await modelPopup(t);
  assert.equal(await t.page.$('.model-pop .effort-row'), null);
  await t.page.keyboard.press('Escape');
  await slashMenu(t);
  assert.equal(await t.page.$('.cmd-menu .effort-row'), null);

  // In a narrow side bar the row still fits and the slider stays on screen.
  const narrow = await open('dark', 300, 700);
  await narrow.host({ type: 'state', state: { ...state, agents: conversation.agents, agent: 'build', effort: 'xhigh', sessionUsage: conversation.sessionUsage } });
  await narrow.page.waitForSelector('.model-chip');
  const overflow = await narrow.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `no horizontal overflow (${overflow}px)`);
  assert.deepEqual(await narrow.page.$$eval('.input-row > *', (els) => els.filter((e) => e.getBoundingClientRect().right > window.innerWidth + 0.5).map((e) => e.className)), []);
  await modelPopup(narrow);
  const box = await narrow.page.$eval('.model-pop .effort-row', (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, fits: el.scrollWidth <= el.clientWidth }; });
  assert.ok(box.left >= 0 && box.right <= 300 && box.top >= 0 && box.fits, `slider on screen: ${JSON.stringify(box)}`);
  assert.equal((await slider(narrow.page)).on, 'XHigh');
  await narrow.shot('26-effort-slider-narrow');
  assert.deepEqual([...t.consoleErrors, ...narrow.consoleErrors], []);
  await narrow.page.close();
  await t.page.close();
});

await test('model details: effort, context size and pricing, only what the engine reported', async () => {
  const levels = ['low', 'medium', 'high'].map((id) => ({ id }));
  const copilot = {
    id: 'copilot',
    name: 'GitHub Copilot',
    connected: true,
    models: [
      { providerId: 'copilot', modelId: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', contextWindow: 1000000, pricing: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, pricingSource: 'Reported by VS Code', pricingNote: 'Copilot bills in AI credits: 1 credit is $0.01. Your plan includes a monthly allowance.', credits: true, category: 'Medium cost', effortNote: "Copilot uses the effort level and context size you chose for this model in VS Code's own chat model picker. VS Code does not let other extensions read or change them." },
      { providerId: 'copilot', modelId: 'claude-haiku-5.5', name: 'Claude Haiku 5.5', contextWindow: 200000, pricing: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, long: { above: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } }, pricingSource: "GitHub's price list of 2026-12-04", credits: true, category: 'Lightweight' },
      { providerId: 'copilot', modelId: 'mystery', name: 'Mystery 1', credits: true },
    ],
  };
  const state = { ...conversation, engine: 'vscode-lm', providers: [copilot], recentModels: [], agents: [], agent: undefined, model: { providerId: 'copilot', modelId: 'claude-sonnet-5.5' }, effort: undefined };
  const t = await open();
  await t.host({ type: 'state', state });
  await modelPopup(t, true);
  // Every model has a way in; the picker itself is unchanged.
  assert.equal((await t.page.$$('.model-pop .row-more')).length, 3);
  await t.page.click('.model-pop .model-row.active .row-more');
  await t.page.waitForSelector('.model-details');
  assert.equal(await t.text('.sheet-head h2'), 'Claude Sonnet 5.5');
  assert.match(await t.text('.md-sub'), /^GitHub Copilot · claude-sonnet-5\.5/);
  // Copilot's effort is not ours to set: the page says where it is set, and offers no control.
  assert.equal(await t.page.$('.segmented'), null);
  assert.match(await t.text('.md-note'), /VS Code's own chat model picker/);
  assert.equal(await t.text('.md-value'), '1M tokens');
  assert.equal(await t.text('.md-tag'), 'Medium cost');
  assert.equal(await t.text('.md-unit-line'), 'Credits per 1M tokens');
  // The same four numbers Copilot's own picker shows for this model.
  const prices = () => t.page.$$eval('.md-prices > div', (els) => els.map((e) => [e.querySelector('dt').textContent, e.querySelector('dd').textContent]));
  assert.deepEqual(await prices(), [['Input', '200'], ['Output', '1000'], ['Cache read', '10'], ['Cache write', '250']]);
  assert.match(await t.text('.md-source'), /^Reported by VS Code\. Copilot bills in AI credits: 1 credit is \$0\.01/);
  assert.equal(await t.page.$('.md-use'), null);
  await sleep(150);
  await t.shot('40-model-details-copilot');

  // Back to the list, then a model with a long-context tier.
  await t.page.click('.sheet-back');
  // Back returns to the model popup.
  await t.page.waitForSelector('.model-pop');
  assert.equal(await t.page.$('.sheet'), null);
  await modelPopup(t, true);
  await t.page.click('.model-pop .model-row:nth-of-type(2) .row-more');
  await t.page.waitForSelector('.model-details');
  assert.deepEqual(await t.page.$$eval('.md-unit-line', (els) => els.map((e) => e.textContent)), ['Credits per 1M tokens', 'Prompts over 100K tokens']);
  assert.deepEqual(await prices(), [['Input', '10'], ['Output', '50'], ['Cache read', '1'], ['Cache write', '12.5'], ['Input', '50'], ['Output', '250'], ['Cache read', '5'], ['Cache write', '62.5']]);
  assert.equal(await t.text('.md-source'), "GitHub's price list of 2026-12-04.");
  await t.shot('41-model-details-tiers');
  await t.page.click('.md-use');
  assert.deepEqual(await t.posted('setModel'), [{ type: 'setModel', model: { providerId: 'copilot', modelId: 'claude-haiku-5.5' } }]);
  assert.equal(await t.page.$('.sheet'), null);

  // No price known: it says so instead of showing one.
  await modelPopup(t, true);
  await t.page.click('.model-pop .model-row:nth-of-type(3) .row-more');
  await t.page.waitForSelector('.model-details');
  assert.equal(await t.page.$('.md-card'), null);
  assert.match(await t.text('.md-section:last-of-type .md-note'), /No price is known/);
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  await t.page.waitForFunction(() => !document.querySelector('.sheet'));

  // An engine with effort levels: they are chosen right here, in dollars for an API provider.
  const claude = { id: 'claude-code', name: 'Claude Code', connected: true, models: [{ providerId: 'claude-code', modelId: 'opus', resolvedId: 'claude-opus-5-5', name: 'Opus 5.5', efforts: levels, defaultEffort: 'medium', contextWindow: 200000, pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, pricingSource: "Anthropic's API list price of 2026-11-19", pricingNote: 'With a Claude plan you are not billed per token: this is what the same tokens cost through the API.' }, { providerId: 'claude-code', modelId: 'sonnet', name: 'Sonnet 5.5', efforts: levels }] };
  await t.clearPosted();
  await t.host({ type: 'state', state: { ...state, engine: 'claude-code', providers: [claude], model: { providerId: 'claude-code', modelId: 'opus' }, effort: 'high' } });
  await modelPopup(t, true);
  await t.page.click('.model-pop .model-row.active .row-more');
  await t.page.waitForSelector('.segmented');
  assert.deepEqual(await t.page.$$eval('.seg', (els) => els.map((e) => [e.textContent, e.getAttribute('aria-checked')])), [['Default', 'false'], ['Low', 'false'], ['Medium', 'false'], ['High', 'true']]);
  assert.equal(await t.text('.md-unit-line'), 'USD per 1M tokens');
  assert.deepEqual(await prices(), [['Input', '$4'], ['Output', '$20'], ['Cache read', '$0.20'], ['Cache write', '$5']]);
  assert.match(await t.text('.md-source'), /not billed per token/);
  await t.page.click('.seg:nth-of-type(2)');
  assert.deepEqual(await t.posted('setEffort'), [{ type: 'setEffort', effort: 'low' }]);
  assert.deepEqual(await t.posted('setModel'), []);
  await t.host({ type: 'patch', patch: { effort: 'low' } });
  await t.page.waitForFunction(() => document.querySelector('.seg.on')?.textContent === 'Low');
  await sleep(150);
  await t.shot('42-model-details-effort');
  // Choosing a level on another model's page selects that model too.
  await t.page.click('.sheet-back');
  await t.page.waitForSelector('.model-pop');
  await modelPopup(t, true);
  await t.page.click('.model-pop .model-row:nth-of-type(2) .row-more');
  await t.page.waitForSelector('.segmented');
  assert.equal(await t.page.$('.seg.on'), null);
  await t.clearPosted();
  await t.page.click('.seg:nth-of-type(4)');
  assert.deepEqual([await t.posted('setModel'), await t.posted('setEffort')], [[{ type: 'setModel', model: { providerId: 'claude-code', modelId: 'sonnet' } }], [{ type: 'setEffort', effort: 'high' }]]);

  // In a narrow side bar and on a light theme nothing overflows.
  const narrow = await open('light', 300, 700);
  await narrow.host({ type: 'state', state });
  await modelPopup(narrow, true);
  await narrow.page.click('.model-pop .model-row:nth-of-type(2) .row-more');
  await narrow.page.waitForSelector('.model-details');
  assert.ok((await narrow.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0, 'no horizontal overflow');
  await sleep(300);
  await narrow.shot('43-model-details-narrow-light');
  assert.deepEqual([...t.consoleErrors, ...narrow.consoleErrors], []);
  await narrow.page.close();
  await t.page.close();
});

await test('Copilot replies are shown in AI credits, with ≈ when the tokens were estimated', async () => {
  const now = Date.now();
  const reply = (id, usage) => ({ id, sessionId: 's1', role: 'assistant', createdAt: now - 5000, completedAt: now - 1000, model: { providerId: 'copilot', modelId: 'claude-sonnet-5.5' }, parts: [{ id: `${id}p`, type: 'text', text: 'Done.' }], usage });
  const ask = (id) => ({ id, sessionId: 's1', role: 'user', createdAt: now - 6000, parts: [{ id: `${id}p`, type: 'text', text: 'Go' }] });
  const exact = { input: 50000, output: 2000, reasoning: 0, cacheRead: 0, cacheWrite: 10000, cost: 0.145 };
  const estimated = { input: 1000, output: 1000, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.012, estimated: true };
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, engine: 'vscode-lm', agents: [], agent: undefined, sessionId: 's1', model: { providerId: 'copilot', modelId: 'claude-sonnet-5.5' }, messages: [ask('u1'), reply('a1', exact), ask('u2'), reply('a2', estimated)], sessionUsage: { engine: 'vscode-lm', sessionId: 's1', messages: 2, usage: { input: 51000, output: 3000, reasoning: 0, cacheRead: 0, cacheWrite: 10000, cost: 0.157 } } } });
  await t.page.waitForSelector('.msg-foot .meta');
  const metas = await t.page.$$eval('.msg-foot .meta', (els) => els.map((e) => ({ last: e.lastElementChild.textContent, title: e.parentElement.querySelector('.meta-note')?.textContent ?? '' })));
  assert.equal(metas[0].last, '14.5 credits');
  assert.match(metas[0].title, /from the tokens Copilot reported for this reply \(\$0\.14\)|from the tokens Copilot reported for this reply \(\$0\.15\)/);
  assert.equal(metas[1].last, '≈ 1.2 credits');
  assert.match(metas[1].title, /Token counts are estimates\..*approximate: VS Code reported no token counts/);
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu [data-row="usage"] .cmd-value-text'), '≈15.7 cr');
  assert.match(await t.page.$eval('.cmd-menu [data-row="usage"]', (el) => el.getAttribute('title')), /≈ 15\.7 credits, \$0\.16/);
  await t.page.keyboard.press('Escape');
  assert.deepEqual(await t.page.$$eval('.input-row > *', (els) => els.filter((e) => e.getBoundingClientRect().right > window.innerWidth + 0.5).map((e) => e.className)), []);
  await t.shot('44-copilot-credits');
  // Any other provider stays in dollars.
  await t.host({ type: 'patch', patch: { engine: 'direct', messages: [ask('u1'), { ...reply('a1', exact), model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' } }] } });
  await t.page.waitForFunction(() => document.querySelector('.msg-foot .meta')?.lastElementChild.textContent === '$0.14' || document.querySelector('.msg-foot .meta')?.lastElementChild.textContent === '$0.15');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('questions: one at a time, with an answer of your own', async () => {
  const questions = [
    { header: 'Database', question: 'Which database should the service use?', options: [{ label: 'Postgres', description: 'Relational, what the other services use' }, { label: 'SQLite', description: 'A single file, no server' }] },
    { header: 'Extras', question: 'Which extras do you want?', options: [{ label: 'Auth' }, { label: 'Search' }, { label: 'Billing' }], multiple: true },
    { question: 'What should the service be called?', options: [] },
  ];
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy', questions: [{ id: 'que_9', sessionId: 'ses_1', questions }] } });
  await t.page.waitForSelector('.question-card');
  const title = () => t.text('.question-card .request-title');
  const buttons = () => t.page.$$eval('.question-card .request-actions .btn', (els) => els.map((e) => [e.textContent.trim(), e.disabled]));
  const optionLabels = () => t.page.$$eval('.question-card .option-label', (els) => els.map((e) => e.textContent));

  // Only the first question is on screen.
  assert.equal(await title(), 'Which database should the service use?');
  assert.equal((await t.page.$$('.question-card .request-title')).length, 1);
  assert.equal((await t.text('.question-progress')).replace(/\s+/g, ' ').trim(), 'Question 1 of 3');
  assert.equal(await t.text('.question-header'), 'Database');
  assert.deepEqual(await optionLabels(), ['Postgres', 'SQLite']);
  assert.equal(await t.text('.question-card .option-desc'), 'Relational, what the other services use');
  assert.equal(await t.page.$eval('.question-input', (el) => el.placeholder), 'Or type your own answer');
  assert.deepEqual(await buttons(), [['Next', true], ['Skip all', false]]);
  await sleep(200);
  await t.shot('27-question-one-at-a-time-dark');

  // Pick an option, then type instead: the typed answer replaces the option.
  await t.page.click('.question-card .option');
  assert.equal(await t.page.$eval('.question-card .option', (el) => el.getAttribute('aria-checked')), 'true');
  await t.page.type('.question-input', 'MySQL, we already run it');
  assert.deepEqual(await t.page.$$eval('.question-card .option', (els) => els.map((e) => e.getAttribute('aria-checked'))), ['false', 'false']);
  assert.deepEqual(await buttons(), [['Next', false], ['Skip all', false]]);
  await t.shot('28-question-own-answer-dark');
  // Enter in the answer box moves on; nothing is sent yet.
  await t.page.keyboard.press('Enter');
  await t.page.waitForFunction(() => document.querySelector('.question-card .request-title')?.textContent === 'Which extras do you want?');
  assert.deepEqual(await t.posted(), (await t.posted()).filter((m) => m.type !== 'questionReply'));

  // Second question: several options and an own answer together.
  assert.equal((await t.text('.question-progress')).replace(/\s+/g, ' ').trim(), 'Question 2 of 3');
  assert.equal(await t.text('.question-hint'), 'Choose any that apply.');
  assert.equal(await t.page.$eval('.question-input', (el) => [el.value, el.placeholder].join('|')), '|Add an answer of your own');
  assert.deepEqual(await buttons(), [['Back', false], ['Next', true], ['Skip all', false]]);
  await t.page.click('.question-card .option:nth-child(1)');
  await t.page.click('.question-card .option:nth-child(3)');
  await t.page.click('.question-card .option:nth-child(3)');
  await t.page.click('.question-card .option:nth-child(2)');
  await t.page.type('.question-input', 'Rate limiting');
  assert.deepEqual(await t.page.$$eval('.question-card .option', (els) => els.map((e) => e.getAttribute('aria-checked'))), ['true', 'true', 'false']);

  // Back keeps what was answered, and it can be changed.
  await t.page.click('.question-card .request-actions .btn:nth-child(1)');
  await t.page.waitForFunction(() => document.querySelector('.question-card .request-title')?.textContent.startsWith('Which database'));
  assert.equal(await t.page.$eval('.question-input', (el) => el.value), 'MySQL, we already run it');
  await t.page.click('.question-card .option:nth-child(2)');
  assert.equal(await t.page.$eval('.question-input', (el) => el.value), '');
  await t.page.click('.question-card .btn.primary');
  await t.page.waitForFunction(() => document.querySelector('.question-card .request-title')?.textContent === 'Which extras do you want?');
  assert.equal(await t.page.$eval('.question-input', (el) => el.value), 'Rate limiting');
  await t.page.click('.question-card .btn.primary');

  // Last question has no options: the answer box has the cursor, and the button sends everything.
  await t.page.waitForFunction(() => document.querySelector('.question-card .request-title')?.textContent === 'What should the service be called?');
  assert.equal((await t.page.$$('.question-card .option')).length, 0);
  assert.equal(await t.page.$eval('.question-input', (el) => el.placeholder), 'Type your answer');
  // (The cursor moves there just after the question is drawn.)
  await t.page.waitForFunction(() => document.activeElement === document.querySelector('.question-input'));
  assert.deepEqual(await buttons(), [['Back', false], ['Send answers', true], ['Skip all', false]]);
  await t.page.keyboard.type('  ledger  ');
  await t.page.click('.question-card .btn.primary');
  assert.deepEqual(await t.posted('questionReply'), [{ type: 'questionReply', requestId: 'que_9', answers: [['SQLite'], ['Auth', 'Search', 'Rate limiting'], ['ledger']] }]);

  // "Skip all" answers nothing; a question that only takes its options has no answer box.
  await t.clearPosted();
  await t.host({ type: 'patch', patch: { questions: [{ id: 'que_10', sessionId: 'ses_1', questions: [{ question: 'Continue with the migration?', options: [{ label: 'Yes' }, { label: 'No' }], custom: false }] }] } });
  await t.page.waitForFunction(() => document.querySelector('.question-card .request-title')?.textContent === 'Continue with the migration?');
  assert.equal(await t.page.$('.question-input'), null);
  assert.equal(await t.page.$('.question-progress'), null);
  assert.deepEqual(await buttons(), [['Send answer', true], ['Skip', false]]);
  await t.page.click('.question-card .btn.quiet');
  assert.deepEqual(await t.posted('questionReply'), [{ type: 'questionReply', requestId: 'que_10', answers: null }]);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('model picker says what it is waiting for, and offers to try again when the list could not be loaded', async () => {
  const t = await open();
  const engines = (status) => base.engines.map((e) => (e.engine === 'opencode' ? { engine: 'opencode', ...status } : e));
  // The engine is still starting: the model button and the picker both say so.
  await t.host({ type: 'state', state: { ...base, engines: engines({ state: 'starting', detail: 'Starting opencode…' }), providers: [], model: undefined, loading: true, modelList: { state: 'loading' } } });
  await t.page.waitForFunction(() => document.querySelector('.model-chip .chip-name')?.textContent === 'Loading models…');
  await modelPopup(t);
  await t.page.waitForSelector('.model-pop .empty-note');
  assert.equal(await t.text('.model-pop .empty-note'), 'Starting opencode… Its models show up here as soon as it is running.');
  assert.ok(await t.page.$('.model-pop .empty-note .spinner'));
  // Opening the picker tells the host, which checks with the engine that the list is current.
  assert.deepEqual(await t.posted('modelsShown'), [{ type: 'modelsShown' }]);
  // A slow start says so in the engine's own words.
  await t.host({ type: 'patch', patch: { engines: engines({ state: 'starting', detail: 'opencode is taking longer than usual to start. Still waiting for it…' }) } });
  await t.page.waitForFunction(() => document.querySelector('.model-pop .empty-note')?.textContent.startsWith('opencode is taking longer than usual to start.'));
  // Running, and asked for its models.
  await t.host({ type: 'patch', patch: { engines: engines({ state: 'ready', version: '1.19.6' }) } });
  await t.page.waitForFunction(() => document.querySelector('.model-pop .empty-note')?.textContent === 'Loading the models of opencode… They show up here by themselves.');
  // It answered with nothing so far, and is asked again.
  await t.host({ type: 'patch', patch: { loading: false, modelList: { state: 'checking' } } });
  await t.page.waitForFunction(() => document.querySelector('.model-pop .empty-note')?.textContent.startsWith('opencode has listed no models yet. Checking again…'));
  assert.equal(await t.text('.model-chip .chip-name'), 'Loading models…');
  await t.shot('41-models-loading');
  // It could not be asked: the reason, and a way to try again without reloading the window.
  await t.host({ type: 'patch', patch: { modelList: { state: 'failed', detail: 'opencode server unreachable (GET config/providers): The operation was aborted due to timeout' } } });
  await t.page.waitForSelector('.model-pop .models-note .btn');
  assert.equal(await t.text('.model-pop .models-note p'), 'Could not load the models of opencode. opencode server unreachable (GET config/providers): The operation was aborted due to timeout');
  assert.equal(await t.page.$('.model-pop .empty-note .spinner'), null);
  assert.equal(await t.text('.model-chip .chip-name'), 'Choose model');
  await t.shot('42-models-failed');
  await t.page.click('.model-pop .models-note .btn');
  assert.deepEqual(await t.posted('retryModels'), [{ type: 'retryModels' }]);
  await t.host({ type: 'patch', patch: { modelList: { state: 'loading' } } });
  await t.page.waitForFunction(() => !document.querySelector('.model-pop .models-note .btn'));
  // The list arrives: the note gives way to it without reopening the picker.
  await t.host({ type: 'patch', patch: { providers: base.providers, model: base.model, loading: false, modelList: { state: 'ready' } } });
  await t.page.waitForFunction(() => !document.querySelector('.model-pop .empty-note') && document.querySelectorAll('.model-pop .model-row').length > 0);
  // Nothing connected is a different message.
  await t.host({ type: 'patch', patch: { providers: [], model: null } });
  await t.page.waitForFunction(() => document.querySelector('.model-pop .empty-note')?.textContent.startsWith('No models yet'));
  // With no list there is nothing to expand, and connecting a provider is offered right there.
  assert.equal(await t.page.$('.model-pop .more-models'), null);
  await t.clearPosted();
  await t.page.click('.model-pop .pop-foot .btn');
  assert.deepEqual(await t.posted('manageProviders'), [{ type: 'manageProviders' }]);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('engine not available, untrusted workspace and toasts', async () => {
  const t = await open();
  const down = { ...base, engine: 'codex', model: undefined, providers: [], mcp: [], agents: [] };
  await t.host({ type: 'state', state: down });
  await t.page.waitForSelector('.callout');
  assert.match(await t.text('.callout'), /Codex \(ChatGPT\) is not available.*Codex CLI not found\./s);
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.mood === 'sad');
  // The notice says it; the line above the message box would only repeat it. In a conversation, where there is no notice, the line says it.
  assert.equal(await t.page.$('.status-line'), null);
  await t.host({ type: 'patch', patch: { sessionId: 'ses_1', messages: conversation.messages } });
  await t.page.waitForFunction(() => document.querySelector('.status-line.bad .status-text')?.textContent === 'Engine not available');
  await t.host({ type: 'patch', patch: { sessionId: null, messages: [] } });
  await t.page.waitForSelector('.callout');
  await sleep(500);
  await t.shot('14-engine-unavailable-dark');
  await t.page.click('.callout .btn.primary');
  assert.equal((await t.posted('restartEngine')).length, 1);
  await t.host({ type: 'state', state: { ...base, trusted: false } });
  await t.page.waitForFunction(() => /Workspace not trusted/.test(document.querySelector('.callout')?.textContent ?? ''));
  assert.match(await t.page.$eval('textarea', (el) => el.placeholder), /Trust this workspace/);
  await t.host({ type: 'patch', patch: { trusted: true, notice: { level: 'error', text: 'Chat request failed (401): invalid x-api-key. Check the API key for this provider.', nonce: 1 } } });
  await t.page.waitForSelector('.toast.error');
  assert.match(await t.text('.toast'), /invalid x-api-key/);
  await t.page.click('.toast .icon-btn');
  assert.equal(await t.page.$('.toast'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('model output is sanitized: no script execution, no remote requests', async () => {
  const t = await open();
  const requests = [];
  t.page.on('request', (r) => !r.url().startsWith(origin) && !r.url().startsWith('data:') && requests.push(r.url()));
  const evil = 'Hello <img src="x" onerror="window.__xss=1"> <script>window.__xss=2</script> <iframe src="https://evil.example"></iframe>\n\n![t](https://tracker.example/pixel.png)\n\n[click](javascript:window.__xss=3) <a href="https://ok.example" onclick="window.__xss=4">ok</a>\n\n<style>body{display:none}</style><form action="https://evil.example"><input name="a"></form>';
  await t.host({ type: 'state', state: { ...conversation, messages: [{ id: 'x1', sessionId: 'ses_1', role: 'assistant', createdAt: 1, completedAt: 2, parts: [{ id: 'xp', type: 'text', text: evil }, { id: 'xt', type: 'tool', tool: '<b>t</b>', callId: 'c', status: 'completed', title: '<img src=x onerror=window.__xss=5>', output: '<script>window.__xss=6</script>' }] }] } });
  await t.page.waitForSelector('.msg.assistant .md');
  await t.page.click('.step.tool .step-head');
  for (const link of await t.page.$$('.md [data-href]')) await link.click();
  await sleep(400);
  assert.equal(await t.page.evaluate(() => window.__xss), undefined);
  assert.equal(await t.page.$$eval('.md script, .md iframe, .md img, .md style, .md form, .md input, .md [onclick], .md [onerror], .md a[href]', (els) => els.length), 0);
  assert.equal(await t.page.evaluate(() => getComputedStyle(document.body).display), 'block');
  assert.deepEqual(requests, []);
  // javascript: links are dropped by the sanitizer and never reach the host as navigations.
  const opened = [...(await t.posted('openExternal')), ...(await t.posted('openFile'))].map((m) => m.url ?? m.path);
  assert.deepEqual(opened, ['https://ok.example']);
  assert.equal(await t.text('.step.tool .step-label'), '<b>t</b>');
  await t.page.close();
});

await test('light theme and a narrow sidebar', async () => {
  const t = await open('light', 300, 700);
  await t.host({ type: 'state', state: { ...conversation, usage: usageSummary } });
  await t.page.waitForSelector('.msg.assistant .md');
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.renderer === 'webgl', { timeout: 15000 });
  await sleep(500);
  // Nothing overflows horizontally at 300px.
  const overflow = await t.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, `no horizontal overflow (${overflow}px)`);
  const clipped = await t.page.$$eval('.topbar > *, .input-row > *', (els) => els.filter((e) => e.getBoundingClientRect().right > window.innerWidth + 0.5).map((e) => e.className));
  assert.deepEqual(clipped, []);
  await t.shot('15-conversation-light-narrow');
  await showPanel(t, 'usage');
  await usageTab(t, 'Session');
  await t.page.waitForSelector('.sheet .stats');
  await t.shot('16-usage-light-narrow');
  const t2 = await open('light');
  await t2.host({ type: 'state', state: base });
  await t2.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.renderer === 'webgl', { timeout: 15000 });
  await sleep(600);
  await t2.shot('17-empty-light');
  assert.deepEqual([...t.consoleErrors, ...t2.consoleErrors], []);
  await t.page.close();
  await t2.page.close();
});


await test('scrolling: follows a streaming reply, lets go when you scroll up, and nothing jumps', async () => {
  const t = await open('dark', 420, 640);
  const long = (n) => Array.from({ length: n }, (_, i) => `Paragraph ${i + 1} of a long answer, with enough words in it to wrap over a couple of lines in a narrow side bar.`).join('\n\n');
  const history = [];
  for (let i = 0; i < 24; i++) {
    history.push({ id: `u${i}`, sessionId: 'ses_1', role: 'user', createdAt: 1000 + i * 10, parts: [{ id: `up${i}`, type: 'text', text: `Question ${i + 1}` }] });
    history.push({ id: `a${i}`, sessionId: 'ses_1', role: 'assistant', createdAt: 1005 + i * 10, completedAt: 1006 + i * 10, parts: [{ id: `ap${i}`, type: 'text', text: long(2 + (i % 5) * 3) }] });
  }
  const live = { id: 'live', sessionId: 'ses_1', role: 'assistant', createdAt: 5000, parts: [{ id: 'lp', type: 'text', text: 'Start. ' }] };
  await t.host({ type: 'state', state: { ...conversation, avatar: { enabled: false, style: 'buddy' }, activity: 'busy', messages: [...history, live] } });
  await t.page.waitForSelector('[data-message-id="live"]');
  const gap = () => t.page.$eval('.messages', (el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
  const chunk = (text) => t.host({ type: 'event', event: { type: 'part.delta', sessionId: 'ses_1', messageId: 'live', partId: 'lp', delta: text } });
  // A session opens at its end and stays there while the reply grows.
  assert.ok((await gap()) <= 2, 'opens at the end');
  // The text is revealed over a few frames and the view glides after it: wait for both to arrive.
  const settled = () =>
    t.page.evaluate(async () => {
      const el = document.querySelector('.messages');
      const read = () => `${el.scrollHeight}/${el.scrollTop}`;
      for (let same = 0, last = read(); same < 12; ) {
        await new Promise((r) => requestAnimationFrame(r));
        const now = read();
        same = now === last ? same + 1 : 0;
        last = now;
      }
    });
  for (let i = 0; i < 6; i++) await chunk(`${long(1)}\n\n`);
  await settled();
  assert.ok((await gap()) <= 2, `follows the streaming reply (${await gap()}px from the end)`);

  // Messages are not sized by a guess before they are drawn, so the list is as tall when you
  // arrive at the top as it was at the bottom: the scroll bar does not jump on the way.
  assert.equal(await t.page.$eval('.msg', (el) => getComputedStyle(el).contentVisibility), 'visible');
  const heightAtEnd = await t.page.$eval('.messages', (el) => el.scrollHeight);

  // Scroll up a little while text keeps arriving: the view must stay where the reader put it.
  const box = await (await t.page.$('.messages')).boundingBox();
  await t.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await t.page.mouse.wheel({ deltaY: -30 });
  await sleep(80);
  const afterWheel = await gap();
  assert.ok(afterWheel > 2, `a small scroll up leaves the end (${afterWheel}px)`);
  for (let i = 0; i < 4; i++) await chunk(`${long(1)}\n\n`);
  await settled();
  assert.ok((await gap()) > afterWheel, 'new text does not pull the view back down');
  const top = await t.page.$eval('.messages', (el) => el.scrollTop);
  await chunk(`${long(2)}\n\n`);
  await settled();
  assert.equal(await t.page.$eval('.messages', (el) => el.scrollTop), top, 'what the reader is looking at does not move');

  // "Latest" floats over the list. It is not part of what scrolls, so showing it changes nothing.
  await t.page.mouse.wheel({ deltaY: -400 });
  await t.page.waitForSelector('.jump');
  assert.equal(await t.page.$('.messages .jump'), null);
  assert.ok(await t.page.$('.messages-wrap > .jump'));
  const before = await t.page.$eval('.messages', (el) => ({ top: el.scrollTop, height: el.scrollHeight }));
  await sleep(60);
  assert.deepEqual(await t.page.$eval('.messages', (el) => ({ top: el.scrollTop, height: el.scrollHeight })), before);

  // All the way up and back down: the content's height never changed underneath.
  await t.page.$eval('.messages', (el) => (el.scrollTop = 0));
  await sleep(80);
  const heightAtTop = await t.page.$eval('.messages', (el) => el.scrollHeight);
  assert.equal(heightAtTop, before.height, 'the list is as tall at the top as it was further down');
  assert.ok(heightAtTop > heightAtEnd, 'and it only ever grew with the reply');

  // Latest goes back to the end and follows again.
  await t.page.click('.jump');
  await t.page.waitForFunction(() => {
    const el = document.querySelector('.messages');
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  });
  await chunk(`${long(2)}\n\nEND`);
  await settled();
  assert.ok((await gap()) <= 2, 'follows again after Latest');
  assert.equal(await t.page.$('.jump'), null);

  // Scrolling back down to the end by hand does the same.
  await t.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await t.page.mouse.wheel({ deltaY: -200 });
  await t.page.waitForFunction(() => {
    const el = document.querySelector('.messages');
    return el.scrollHeight - el.scrollTop - el.clientHeight > 100;
  });
  await t.page.mouse.wheel({ deltaY: 5000 });
  await t.page.waitForFunction(() => {
    const el = document.querySelector('.messages');
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  });
  await sleep(50);
  await chunk(` and more.\n\n${long(2)}`);
  await settled();
  assert.ok((await gap()) <= 2, 'follows again after scrolling back to the end');
  await t.shot('24-scrolling-dark');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('send later: menu, presets, a time of your own, and the Scheduled list', async () => {
  const t = await open('dark', 420, 760);
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.later-btn');
  // Nothing to schedule yet.
  assert.equal(await t.page.$eval('.later-btn', (el) => el.disabled), true);
  await t.page.type('.input-box textarea', 'run the tests again');
  await t.page.waitForFunction(() => !document.querySelector('.later-btn').disabled);
  await t.page.click('.later-btn');
  await t.page.waitForSelector('.when-menu');
  const labels = await t.page.$$eval('.when-menu .menu-item:not([hidden]) .menu-label', (els) => els.map((e) => e.textContent));
  assert.deepEqual(labels.slice(0, 3), ['In 30 minutes', 'In 1 hour', 'In 3 hours']);
  assert.equal(labels.at(-1), 'Choose date and time…');
  assert.ok(labels.includes('Tomorrow at 9:00'));
  await t.shot('25-send-later-menu-dark');
  await t.clearPosted();
  const clicked = Date.now();
  await t.page.$$eval('.when-menu .menu-item', (els) => els.find((e) => e.textContent.includes('In 30 minutes')).click());
  const [sent] = await t.posted('schedule');
  assert.equal(sent.text, 'run the tests again');
  assert.ok(Math.abs(sent.at - (clicked + 30 * 60_000)) < 10_000, 'thirty minutes from now');
  // The message box is empty again and the menu is closed.
  await t.page.waitForFunction(() => document.querySelector('.input-box textarea').value === '' && !document.querySelector('.when-menu'));

  // A date and time of your own. The menu stays open while you pick.
  await t.page.type('.input-box textarea', 'ship it');
  await t.page.click('.later-btn');
  await t.page.$$eval('.when-menu .menu-item', (els) => els.find((e) => e.textContent.includes('Choose date')).click());
  await t.page.waitForSelector('.when-custom input');
  assert.ok(await t.page.$('.when-menu'), 'the menu is still open');
  const target = new Date(Date.now() + 2 * 86400_000);
  target.setHours(14, 30, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  const value = `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T14:30`;
  await t.page.$eval('.when-custom input', (el, v) => {
    el.value = v;
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
  }, value);
  await t.clearPosted();
  await t.page.click('.when-custom .btn');
  assert.deepEqual(await t.posted('schedule'), [{ type: 'schedule', text: 'ship it', at: target.getTime() }]);

  // While a reply is being written, "when this reply is done" comes first and sends a time that has come.
  await t.host({ type: 'patch', patch: { activity: 'busy' } });
  await t.page.type('.input-box textarea', 'then commit');
  await t.page.click('.later-btn');
  await t.page.waitForSelector('.when-menu');
  assert.equal(await t.page.$eval('.when-menu .menu-item .menu-label', (el) => el.textContent), 'When this reply is done');
  await t.clearPosted();
  const queued = Date.now();
  await t.page.click('.when-menu .menu-item');
  const [next] = await t.posted('schedule');
  assert.ok(next.at <= queued + 1000 && next.text === 'then commit');
  await t.host({ type: 'patch', patch: { activity: 'idle' } });

  // What is scheduled is listed above the message box: this conversation's first.
  const now = Date.now();
  const scheduled = [
    { id: 'l1', engine: 'claude-code', sessionId: 'other', sessionTitle: 'Fix the flaky test', text: 'check the build', attachments: [], sendAt: now + 5 * 60_000, createdAt: now },
    { id: 'l2', engine: 'opencode', sessionId: 'ses_1', sessionTitle: 'Refactor the auth middleware', text: 'run the tests again', attachments: [{ id: 'a', kind: 'file', name: 'a.ts', mime: 'text/plain', path: '/w/a.ts' }], sendAt: now + 28 * 60_000, createdAt: now },
    { id: 'l3', engine: 'opencode', sessionId: 'ses_1', text: 'deploy', attachments: [], sendAt: now - 3600_000, createdAt: now - 7200_000, problem: 'opencode is not available.' },
  ];
  await t.host({ type: 'patch', patch: { scheduled } });
  await t.page.waitForSelector('.scheduled-item');
  assert.equal(await t.text('.scheduled-head'), 'Scheduled (3)');
  const items = await t.page.$$eval('.scheduled-item', (els) => els.map((e) => `${e.querySelector('.scheduled-when').textContent} | ${e.querySelector('.scheduled-text').textContent}`));
  assert.match(items[0], /^Not sent \| deploy$/);
  assert.match(items[1], /^in 28 min · today at \d\d:\d\d \| run the tests again · 1 attachment$|^in 28 min · tomorrow at \d\d:\d\d \| run the tests again · 1 attachment$/);
  assert.match(items[2], /^in 5 min · .* in "Fix the flaky test", Claude Code \| check the build$/);
  assert.equal(await t.text('.scheduled-item.stuck .scheduled-problem'), 'opencode is not available.');
  await t.shot('26-scheduled-list-dark');
  // Send now, edit, change the time, cancel.
  await t.clearPosted();
  await t.page.click('.scheduled-item:nth-child(2) [aria-label="Send now"]');
  await t.page.click('.scheduled-item:nth-child(2) [aria-label="Edit"]');
  await t.page.click('.scheduled-item:nth-child(2) [aria-label="Cancel this scheduled message"]');
  assert.deepEqual((await t.posted()).filter((m) => m.type.startsWith('scheduled')), [{ type: 'scheduledSendNow', id: 'l2' }, { type: 'scheduledEdit', id: 'l2' }, { type: 'scheduledCancel', id: 'l2' }]);
  await t.page.click('.scheduled-item:nth-child(2) [aria-label="Change the time"]');
  await t.page.waitForSelector('.scheduled-move .when-menu');
  // The menu opens out of the list and is not cut off by it: its first entry can really be clicked.
  const reachable = await t.page.evaluate(() => {
    const item = document.querySelector('.scheduled-move .when-menu .menu-item');
    const r = item.getBoundingClientRect();
    return item.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  });
  assert.ok(reachable, 'the menu is not clipped by the list');
  await t.shot('26b-scheduled-move-dark');
  await t.clearPosted();
  const moved = Date.now();
  await t.page.$$eval('.scheduled-move .when-menu .menu-item', (els) => els.find((e) => e.textContent.includes('In 1 hour')).click());
  const [move] = await t.posted('scheduledReschedule');
  assert.equal(move.id, 'l2');
  assert.ok(Math.abs(move.at - (moved + 3600_000)) < 10_000);
  // The session list marks conversations with a message waiting.
  await t.page.click('.session-btn');
  await t.page.waitForSelector('.sheet .row.session');
  assert.equal(await t.page.$$eval('.row.session .row-clock', (els) => els.length), 1);
  assert.ok(await t.page.$('.row.session.active .row-clock'));
  // An edited message comes back into the box (the host sends its text).
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  await t.host({ type: 'insertText', text: 'run the tests again' });
  await t.page.waitForFunction(() => document.querySelector('.input-box textarea').value.includes('run the tests again'));
  // Nothing scheduled: no list.
  await t.host({ type: 'patch', patch: { scheduled: [] } });
  await t.page.waitForFunction(() => !document.querySelector('.scheduled'));
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('queue: edit in place, reorder, remove and undo, steer now, and stop and send', async () => {
  const t = await open('dark', 400, 760);
  const now = Date.now();
  const q = (id, text, at, extra = {}) => ({ id, engine: 'opencode', sessionId: 'ses_1', text, attachments: [], sendAt: at, createdAt: at, queued: true, ...extra });
  const scheduled = [
    q('q1', 'Also round VAT per invoice line, not on the total', now - 3000),
    q('q2', "Don't touch the public API of refund.ts", now - 2000),
    q('q3', 'Then update the CHANGELOG', now - 1000, { attachments: [{ id: 'a', kind: 'file', name: 'notes.md', mime: 'text/plain', path: '/w/notes.md' }] }),
    // Queued in another conversation: it stays on the Scheduled list, with where it goes.
    { ...q('q4', 'check the build', now - 500), engine: 'claude-code', sessionId: 'other', sessionTitle: 'Fix the flaky test' },
  ];
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy', capabilities: { ...conversation.capabilities, steer: true }, scheduled } });
  await t.page.waitForSelector('.queue-item');
  assert.equal(await t.page.$$eval('.queue-item', (els) => els.length), 3);
  assert.equal(await t.text('.queue-toggle'), 'Queued (3)· after this reply · Ctrl+Enter steers');
  assert.equal(await t.text('.scheduled-head'), 'Scheduled (1)');
  assert.deepEqual(await t.page.$$eval('.queue-text', (els) => els.map((e) => e.textContent)), ['Also round VAT per invoice line, not on the total', "Don't touch the public API of refund.ts", 'Then update the CHANGELOG · 1 file']);
  await t.page.hover('.queue-item:nth-child(2)');
  await t.shot('80-queue-dark');

  // Edit where it is: the message box keeps what is being typed.
  await t.page.type('.input-box textarea', 'Use Decimal, not float');
  await t.clearPosted();
  await t.page.click('.queue-item:nth-child(1) [aria-label="Edit this message"]');
  await t.page.waitForSelector('.queue-edit');
  await t.shot('81-queue-edit-dark');
  await t.page.keyboard.type(' please');
  await t.page.keyboard.press('Enter');
  assert.deepEqual(await t.posted('scheduledUpdate'), [{ type: 'scheduledUpdate', id: 'q1', text: 'Also round VAT per invoice line, not on the total please' }]);
  assert.equal(await t.page.$eval('.input-box textarea', (el) => el.value), 'Use Decimal, not float');
  // Esc leaves the edit without stopping the reply.
  await t.page.click('.queue-item:nth-child(1) [aria-label="Edit this message"]');
  await t.page.waitForSelector('.queue-edit');
  await t.clearPosted();
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.queue-edit', { hidden: true });
  assert.deepEqual((await t.posted()).filter((m) => m.type === 'abort' || m.type === 'scheduledUpdate'), []);

  // Steer now, reorder with the keyboard, remove and undo.
  await t.clearPosted();
  await t.page.hover('.queue-item:nth-child(2)');
  await t.page.click('.queue-item:nth-child(2) .queue-steer');
  assert.deepEqual(await t.posted('steerQueued'), [{ type: 'steerQueued', id: 'q2', stop: false }]);
  await t.page.focus('.queue-item:nth-child(3) [aria-label="Edit this message"]');
  await t.page.keyboard.down('Alt');
  await t.page.keyboard.press('ArrowUp');
  await t.page.keyboard.up('Alt');
  assert.deepEqual(await t.posted('scheduledMove'), [{ type: 'scheduledMove', id: 'q3', index: 1 }]);
  await t.page.click('.queue-item:nth-child(3) [aria-label="Remove this message from the queue"]');
  assert.deepEqual(await t.posted('scheduledCancel'), [{ type: 'scheduledCancel', id: 'q3' }]);
  await t.host({ type: 'patch', patch: { scheduled: scheduled.filter((m) => m.id !== 'q3') } });
  await t.page.waitForSelector('.queue-undo');
  await t.page.click('.queue-undo');
  const [restore] = await t.posted('scheduledRestore');
  assert.equal(restore.item.id, 'q3');
  assert.equal(restore.item.text, 'Then update the CHANGELOG');

  // Ctrl+Enter in the message box steers; Enter queues.
  await t.clearPosted();
  await t.page.focus('.input-box textarea');
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.up('Control');
  assert.deepEqual(await t.posted('steer'), [{ type: 'steer', text: 'Use Decimal, not float', stop: false }]);

  // An engine that cannot take a message mid-reply asks first, then stops the reply and sends.
  await t.host({ type: 'patch', patch: { scheduled, capabilities: { ...conversation.capabilities, steer: false } } });
  await t.page.waitForFunction(() => document.querySelector('.queue-item:nth-child(2) .queue-steer')?.textContent === 'Stop and send');
  await t.page.type('.input-box textarea', 'Verify the signature first');
  await t.clearPosted();
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.up('Control');
  await t.page.waitForSelector('.queue-ask');
  assert.match(await t.text('.queue-ask p'), /^(opencode|OpenCode \d) can't take a message during a reply\. To send “Verify the signature first” now, OpenHub stops this reply and sends it straight after\./);
  assert.deepEqual((await t.posted()).filter((m) => m.type === 'steer' || m.type === 'send'), []);
  await t.shot('82-queue-stop-and-send-dark');
  await t.page.click('.queue-ask-check input');
  await t.page.click('.queue-ask .btn.primary');
  assert.deepEqual((await t.posted()).filter((m) => m.type === 'steer' || m.type === 'steerNoAsk'), [
    { type: 'steerNoAsk', engine: 'opencode', on: true },
    { type: 'steer', text: 'Verify the signature first', stop: true },
  ]);
  // Keep it queued: the message waits its turn like any other.
  await t.clearPosted();
  await t.page.hover('.queue-item:nth-child(1)');
  await t.page.click('.queue-item:nth-child(1) .queue-steer');
  await t.page.waitForSelector('.queue-ask');
  await t.page.click('.queue-ask .btn.quiet');
  await t.page.waitForSelector('.queue-ask', { hidden: true });
  assert.deepEqual((await t.posted()).filter((m) => m.type.startsWith('steer')), []);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('steering messages: labelled where the agent read them, and waiting until it does', async () => {
  const t = await open('dark', 400, 760);
  const base = conversation.messages;
  const steps = base.filter((m) => m.role === 'assistant').flatMap((m) => m.parts).filter((p) => p.type === 'tool').length;
  const steer = { id: 'mS', sessionId: 'ses_1', role: 'user', createdAt: Date.now(), parts: [{ id: 'pS', type: 'text', text: "Don't touch the public API of refund.ts" }] };
  const after = { id: 'mA', sessionId: 'ses_1', role: 'assistant', createdAt: Date.now() + 1, parts: [{ id: 'pA', type: 'text', text: 'Understood: only the internal helper changes.' }] };
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy', messages: [...base, steer, after], steered: ['mS'], steering: [{ id: 'x1', sessionId: 'ses_1', text: 'Use Decimal, not float' }] } });
  await t.page.waitForSelector('.msg.user.steered .steer-label');
  const labels = await t.page.$$eval('.msg.user.steered .steer-label', (els) => els.map((e) => e.textContent.trim()));
  assert.equal(labels[0], steps ? `Steered in after ${steps} ${steps === 1 ? 'step' : 'steps'}` : 'Steered in while it worked');
  assert.equal(labels[1], 'Reaches the agent after its current step');
  assert.equal(await t.text('.msg.user.steered.pending .bubble'), 'Use Decimal, not float');
  await t.page.evaluate(() => document.querySelector('.msg.user.steered').scrollIntoView({ block: 'center' }));
  await t.shot('83-steered-dark');
  // Read by the agent: the waiting one goes.
  await t.host({ type: 'patch', patch: { steering: [] } });
  await t.page.waitForSelector('.msg.user.steered.pending', { hidden: true });
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('html previews: drawn in the chat, without scripts, forms or anything that leaves their box', async () => {
  const t = await open('dark', 440, 820);
  await t.page.evaluate(() => (window.__pwned = 0));
  const html = [
    '<style>body { font-family: serif } .kpi { display: flex; gap: 8px } .kpi > div { padding: 6px 10px; border: 1px solid var(--vscode-widget-border) } @import url("https://evil.example/x.css"); .bg { background: url(https://evil.example/pixel.png) } .cover { position: fixed; inset: 0; background: red }</style>',
    '<h2>Build times</h2>',
    '<div class="kpi"><div><b>41 s</b><br>unit</div><div><b>3 min</b><br>e2e</div></div>',
    '<svg viewBox="0 0 120 40" width="100%"><rect x="0" y="10" width="80" height="12" fill="var(--vscode-charts-blue, #3794ff)"/><script>window.__pwned = 1</script></svg>',
    '<table><tr><th>Suite</th><th>Time</th></tr><tr><td>unit</td><td>41 s</td></tr></table>',
    '<details><summary>More</summary><p>Hidden detail</p></details>',
    '<img src="https://evil.example/track.png" onerror="window.__pwned = 2"><img src="x" onerror="window.__pwned = 3">',
    '<form action="https://evil.example"><input name="q"><button>Go</button></form>',
    '<a href="https://example.com" onclick="window.__pwned = 4">a link</a>',
    '<script>window.__pwned = 5</script><iframe src="https://evil.example"></iframe>',
    '<div class="cover">covering everything</div>',
  ].join('\n');
  const reply = (text, extra = {}) => ({ id: 'pv', sessionId: 'ses_1', role: 'assistant', createdAt: Date.now(), completedAt: Date.now(), parts: [{ id: 'pvt', type: 'text', text }], ...extra });
  const ask = { id: 'pu', sessionId: 'ses_1', role: 'user', createdAt: Date.now() - 10, parts: [{ id: 'put', type: 'text', text: 'chart the build times\n\n<!-- opencode-hub: html-preview -->\nPresent the answer as a visual. Reply with one short sentence…' }] };
  const requests = [];
  t.page.on('request', (r) => requests.push(r.url()));

  // While the block is still being written it is plain code: no half-drawn page.
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy', messages: [ask, reply('Here it is:\n\n```html-preview\n' + html.slice(0, 200), { completedAt: undefined })] } });
  await t.page.waitForSelector('[data-message-id="pv"] .code');
  assert.equal(await t.page.$('[data-message-id="pv"] .preview-host'), null);
  // The request shows what the user typed, with a tag instead of the instructions the chat added.
  assert.equal(await t.page.$eval('[data-message-id="pu"] .bubble', (el) => el.childNodes[0].textContent), 'chart the build times');
  assert.equal(await t.text('[data-message-id="pu"] .bubble-tag'), 'HTML preview');

  await t.host({ type: 'state', state: { ...conversation, messages: [ask, reply('Here it is:\n\n```html-preview\n' + html + '\n```\n\nDone.')] } });
  await t.page.waitForSelector('[data-message-id="pv"] .code.previewing .preview-host');
  const seen = await t.page.$eval('[data-message-id="pv"] .preview-host', (host) => {
    const root = host.shadowRoot;
    const q = (sel) => root.querySelectorAll(sel).length;
    const cover = root.querySelector('.cover').getBoundingClientRect();
    const box = host.getBoundingClientRect();
    return {
      title: root.querySelector('h2')?.textContent,
      svg: q('svg rect'),
      table: q('table td'),
      details: q('details summary'),
      scripts: q('script'),
      forms: q('form, input, button, iframe'),
      images: q('img'),
      handlers: [...root.querySelectorAll('*')].filter((e) => [...e.attributes].some((a) => a.name.startsWith('on'))).length,
      href: q('a[href]'),
      css: [...root.querySelectorAll('style')].map((s) => s.textContent).join('\n'),
      // A fixed element stays inside the preview's own box.
      contained: cover.top >= box.top - 1 && cover.bottom <= box.bottom + 1 && cover.left >= box.left - 1 && cover.right <= box.right + 1,
      contain: getComputedStyle(host).contain,
      sourceHidden: getComputedStyle(host.parentElement.querySelector('pre')).display === 'none',
    };
  });
  assert.equal(seen.title, 'Build times');
  assert.ok(seen.svg === 1 && seen.table === 2 && seen.details === 1, 'HTML, inline SVG, tables and details are drawn');
  assert.deepEqual([seen.scripts, seen.forms, seen.images, seen.handlers, seen.href], [0, 0, 0, 0, 0], 'no scripts, forms, remote images, event handlers or live links');
  assert.ok(!/@import|evil\.example/.test(seen.css), 'nothing is imported or loaded from the network');
  assert.match(seen.css, /\.ohp-body \{ font-family: serif \}/, "a page's body rules apply to the preview");
  assert.ok(seen.contained, 'a fixed-position element cannot leave the preview');
  assert.match(seen.contain, /content|layout/);
  assert.ok(seen.sourceHidden, 'the source is tucked away');
  // The chat's own controls are still on top and clickable.
  const onTop = await t.page.evaluate(() => {
    const b = document.querySelector('.input-box textarea').getBoundingClientRect();
    return document.elementFromPoint(b.left + 5, b.top + 5)?.tagName;
  });
  assert.equal(onTop, 'TEXTAREA');
  await sleep(150);
  assert.equal(await t.page.evaluate(() => window.__pwned), 0, 'nothing in the preview ran');
  assert.deepEqual(requests.filter((u) => u.includes('evil.example')), []);
  await t.shot('27-html-preview-dark');

  // Source and back, expand, and save as a self-contained file.
  const act = (name) => t.page.$eval(`[data-message-id="pv"] .code [data-action="${name}"]`, (el) => el.click());
  await act('preview');
  assert.equal(await t.page.$eval('[data-message-id="pv"] .code', (el) => el.classList.contains('previewing')), false);
  assert.match(await t.text('[data-message-id="pv"] .code pre'), /Build times/);
  await act('preview');
  assert.equal(await t.page.$eval('[data-message-id="pv"] .code', (el) => el.classList.contains('previewing')), true);
  await act('expand');
  assert.equal(await t.page.$eval('[data-message-id="pv"] .code', (el) => el.classList.contains('expanded')), true);
  await t.clearPosted();
  await act('save-html');
  const [saved] = await t.posted('saveHtml');
  assert.match(saved.html, /^<!DOCTYPE html>/);
  assert.match(saved.html, /Build times/);
  assert.ok(!/<script|evil\.example|onerror|<form/.test(saved.html), 'the saved file is the sanitized preview');
  assert.match(saved.html, /--vscode-foreground: #cccccc/, 'with the theme colours it used written out');

  // An ordinary HTML or SVG code block stays code, with a Preview button.
  await t.host({ type: 'state', state: { ...conversation, messages: [reply('```html\n<h3 id="manual">Hello</h3>\n```\n\n```ts\nconst a = 1;\n```')] } });
  await t.page.waitForSelector('[data-message-id="pv"] .code[data-preview="manual"]');
  assert.equal(await t.page.$('[data-message-id="pv"] .preview-host'), null);
  assert.equal(await t.page.$$eval('[data-message-id="pv"] [data-action="preview"]', (els) => els.length), 1, 'only the HTML block offers a preview');
  await act('preview');
  assert.equal(await t.page.$eval('[data-message-id="pv"] .preview-host', (h) => h.shadowRoot.querySelector('#manual').textContent), 'Hello');
  assert.equal(await t.text('[data-message-id="pv"] .code [data-action="preview"]'), 'Source');

  // Markdown's own collapsible sections work in a normal reply too.
  await t.host({ type: 'state', state: { ...conversation, messages: [reply('<details><summary>Steps</summary>\n\nOne, two.\n\n</details>')] } });
  await t.page.waitForSelector('[data-message-id="pv"] details summary');

  // Turned off in settings: the block is shown as code.
  await t.host({ type: 'state', state: { ...conversation, htmlPreview: false, messages: [reply('```html-preview\n<p>plain</p>\n```\n')] } });
  await t.page.waitForSelector('[data-message-id="pv"] .code');
  assert.equal(await t.page.$('[data-message-id="pv"] [data-preview]'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('tokens: model calls, context after a reply, and why a first request can be large', async () => {
  const t = await open('dark', 420, 760);
  const usage = (input, output, extra = {}) => ({ input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ...extra });
  // A Claude Code reply that took 6 model calls: the context was read 6 times, mostly from the cache.
  const messages = [
    { id: 'u1', sessionId: 'ses_1', role: 'user', createdAt: 1, parts: [{ id: 'u1p', type: 'text', text: 'fix it' }] },
    { id: 'a1', sessionId: 'ses_1', role: 'assistant', createdAt: 2, completedAt: 3, model: { providerId: 'claude-code', modelId: 'claude-opus-5-5' }, usage: usage(1200, 900, { cacheRead: 310_000, cacheWrite: 52_000, cost: 0.41 }), contextTokens: 64_000, calls: 6, parts: [{ id: 'a1p', type: 'text', text: 'Fixed.' }] },
  ];
  const claude = { ...conversation, engine: 'claude-code', providers: [{ id: 'claude-code', name: 'Claude Code', connected: true, models: [{ providerId: 'claude-code', modelId: 'opus', name: 'Opus 5.5', contextWindow: 200_000 }] }], model: { providerId: 'claude-code', modelId: 'opus' }, messages, sessionUsage: { ...conversation.sessionUsage, engine: 'claude-code', usage: messages[1].usage } };
  await t.host({ type: 'state', state: claude });
  await t.page.waitForSelector('.msg.assistant .meta');
  // The reply names the model that really answered, and keeps cache reads apart from new input.
  assert.equal(await t.text('.msg.assistant .meta-model'), 'claude-opus-5-5');
  assert.equal(await t.text('.msg.assistant .meta'), '53k in310k cached900 out6 calls$0.41');
  assert.match(await t.text('.msg.assistant .meta-note'), /This reply took 6 model calls, and each one reads the conversation again\. Context after this reply: 64,000 tokens\./);
  // The session total does not count the 310k that were only read back.
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu [data-row="usage"] .cmd-value-text'), '$0.41');
  assert.match(await t.page.$eval('.cmd-menu [data-row="usage"]', (el) => el.title), /^This session used 54,100 tokens \(\$0\.41\)/);
  await t.page.keyboard.press('Escape');
  // The context meter shows the size of the context (64k of 200k), not six times that.
  assert.match(await t.page.$eval('.context-meter', (e) => e.title), /^Context: about 64k of 200k tokens \(32%\)\.$/);
  // Without a context figure, a multi-call engine's reply says nothing about the context: no meter rather than a wrong one.
  const noContext = JSON.parse(JSON.stringify(claude));
  delete noContext.messages[1].contextTokens;
  await t.host({ type: 'state', state: noContext });
  await t.page.waitForFunction(() => !document.querySelector('.context-meter'));

  // opencode writes one message per model call. A first request that is already huge gets an explanation.
  const big = [
    { id: 'u1', sessionId: 'ses_1', role: 'user', createdAt: 1, parts: [{ id: 'u1p', type: 'text', text: 'why does this fail?' }] },
    { id: 'b1', sessionId: 'ses_1', role: 'assistant', createdAt: 2, completedAt: 3, model: { providerId: 'anthropic', modelId: 'claude-opus-5-5' }, usage: usage(40, 1200, { cacheWrite: 361_000, cost: 1.83 }), contextTokens: 362_240, calls: 1, parts: [{ id: 'b1p', type: 'text', text: 'Because.' }] },
    { id: 'b2', sessionId: 'ses_1', role: 'assistant', createdAt: 4, completedAt: 5, model: { providerId: 'anthropic', modelId: 'claude-opus-5-5' }, usage: usage(300, 63, { cacheRead: 362_000, cost: 0.08 }), contextTokens: 362_363, calls: 1, parts: [{ id: 'b2p', type: 'tool', tool: 'bash', callId: 'c', status: 'completed', title: 'ls', output: 'a' }] },
  ];
  await t.host({ type: 'state', state: { ...conversation, messages: big, usage: usageSummary, sessionUsage: { ...conversation.sessionUsage, usage: usage(340, 1263, { cacheRead: 362_000, cacheWrite: 361_000, cost: 1.91 }), messages: 2 } } });
  await t.page.waitForSelector('[data-message-id="b2"] .meta');
  // The turn has one footer, under its last reply, with the tokens and cost of both model calls.
  assert.equal(await t.page.$('[data-message-id="b1"] .msg-foot'), null);
  assert.equal(await t.page.$$eval('.msg-foot', (els) => els.length), 1);
  assert.equal(await t.text('[data-message-id="b2"] .meta'), '361k in362k cached1.3k out2 calls$1.91');
  await showPanel(t, 'usage');
  await usageTab(t, 'Session');
  await t.page.waitForSelector('.sheet .first-request');
  assert.match(await t.text('.sheet .first-request'), /The first request of this session already carried 362k tokens\. That is what opencode sends before your message: its instructions, your project's instruction files \(such as AGENTS\.md or CLAUDE\.md\), the definition of every tool, the tools of 1 connected MCP server included, and anything you attached\..*Turning off MCP servers you do not need here/);
  await t.shot('28-usage-first-request-dark');
  // An ordinary first request gets no such note.
  await t.host({ type: 'state', state: { ...conversation, usage: usageSummary } });
  await t.page.waitForFunction(() => !document.querySelector('.sheet .first-request'));
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('sub-agents: a pill while they work, and a map of who is doing what', async () => {
  const t = await open('dark', 400, 900);
  const withAgents = agentsState();
  await t.host({ type: 'state', state: withAgents });
  // The pill counts the agents still running.
  await t.page.waitForSelector('.agents-pill');
  assert.equal(await t.text('.agents-pill'), '2 agents');
  assert.match(await t.page.$eval('.agents-pill', (el) => el.title), /^2 of 3 sub-agents running\. Click to see what each one is doing\.$/);
  assert.ok(await t.page.$('.agents-pill.running .agent-dot.running'));
  await t.shot('29-agents-pill-dark');

  // The map: the conversation, and a branch for every agent with its time and context size.
  await t.page.click('.agents-pill');
  await t.page.waitForSelector('.sheet .agent-map');
  assert.equal(await t.text('.sheet-head h2'), 'Agent map');
  assert.equal(await t.text('.agent-summary'), '3 agents · 2 running, 1 finished · click an agent for details');
  assert.equal(await t.text('.agent-root .agent-name'), 'Refactor the auth middleware');
  assert.equal(await t.text('.agent-root .agent-meta'), 'claude-opus-5-5 · 99k tokens in context');
  assert.ok(await t.page.$('.agent-root .agent-dot.running'));
  const nodes = () => t.page.$$eval('.agent-branches .agent-node', (els) => els.map((e) => [e.querySelector('.agent-name').textContent, e.querySelector('.agent-meta').textContent, e.querySelector('.agent-dot').className.replace('agent-dot ', '')]));
  const first = await nodes();
  assert.deepEqual(first[0], ['Read WalkingLabs lectures 1-7', '3m 31s · 91k tokens', 'completed']);
  assert.equal(first[1][0], 'Read WalkingLabs lectures 8-14 and extras');
  assert.match(first[1][1], /^3m 4\ds · 120k tokens$/);
  assert.equal(first[1][2], 'running');
  assert.match(first[2][1], /^3m 4\ds · 93k tokens$/);
  assert.equal(await t.text('.agent-hint'), 'Click an agent to see its prompt, its tool calls and what it reported.');
  // Every branch is joined to the conversation: the connectors are drawn.
  const lines = await t.page.$$eval('.agent-branches > li', (els) => els.map((li) => [getComputedStyle(li, '::before').borderLeftWidth, getComputedStyle(li, '::after').borderTopWidth]));
  assert.deepEqual(lines, [['1px', '1px'], ['1px', '1px'], ['1px', '1px']]);
  await sleep(250); // the sheet's entrance has finished
  await t.shot('30-agent-map-dark');
  // A running agent's time counts up; a finished one's stays.
  await sleep(1200);
  const later = await nodes();
  assert.notEqual(later[1][1], first[1][1]);
  assert.equal(later[0][1], first[0][1]);

  // Details of a running agent: its task, what it is doing now, its tool calls (kept in the reply).
  await t.page.click('.agent-branches li:nth-child(2) .agent-node');
  await t.page.waitForSelector('.agent-detail');
  assert.equal(await t.page.$eval('.agent-branches li:nth-child(2) .agent-node', (el) => el.getAttribute('aria-pressed')), 'true');
  assert.equal(await t.text('.agent-detail h3'), 'Read WalkingLabs lectures 8-14 and extras');
  assert.equal(await t.text('.agent-type'), 'general-purpose');
  assert.equal(await t.text('.agent-state'), 'Running');
  const facts = () => t.page.$$eval('.agent-facts > div', (els) => els.map((e) => `${e.querySelector('dt').textContent}=${e.querySelector('dd').textContent}`));
  assert.deepEqual((await facts()).slice(1), ['Context=119,600 tokens', 'Tool calls=2', 'Model=claude-sonnet-5-5']);
  assert.match((await facts())[0], /^Running for=3m 4\ds$/);
  assert.equal((await t.text('.agent-now')).trim(), 'Fetching lecture 12');
  assert.equal(await t.text('.agent-origin'), 'Spawned by the main agent');
  assert.equal(await t.text('.agent-prompt summary .fold-label'), 'Prompt');
  assert.equal(await t.text('.agent-prompt pre'), 'Read lectures 8 to 14 and the extra material, and take notes on every concept.');
  // The prompt can be copied, and folded away.
  await t.page.click('.agent-copy');
  assert.deepEqual(await t.posted('copy'), [{ type: 'copy', text: 'Read lectures 8 to 14 and the extra material, and take notes on every concept.' }]);
  assert.equal(await t.page.$eval('.agent-prompt', (el) => el.open), true);
  await t.page.click('.agent-prompt summary .fold-label');
  assert.equal(await t.page.$eval('.agent-prompt', (el) => el.open), false);
  await t.page.click('.agent-prompt summary .fold-label');
  assert.deepEqual(await t.page.$$eval('.agent-tools li', (els) => els.map((e) => [e.querySelector('.tool-name').textContent, e.querySelector('.tool-state').className.replace('tool-state ', '')])), [['WebFetch', 'completed'], ['WebFetch', 'running']]);
  assert.doesNotMatch(await t.text('.agent-detail'), /Report/);
  await t.shot('31-agent-details-running-dark');

  // Details of a finished one: its report, and its latest tool calls out of all it made (kept on its own part).
  await t.page.click('.agent-branches li:nth-child(1) .agent-node');
  await t.page.waitForFunction(() => document.querySelector('.agent-state')?.textContent === 'Done');
  assert.deepEqual(await facts(), ['Ran for=3m 31s', 'Context=90,800 tokens', 'Tool calls=41']);
  assert.match(await t.text('.agent-detail'), /Tool calls \(latest 3 of 41\)/);
  assert.match(await t.text('.agent-detail'), /Report.*Notes on lectures 1 to 7 are in notes\/lectures-1-7\.md/s);
  assert.equal(await t.page.$('.agent-now'), null);

  // It is live: an agent finishing shows on the map and in the pill at once.
  const ag3 = withAgents.messages[2].parts.find((p) => p.id === 'ag3');
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: 'ses_1', messageId: 'a2', part: { ...ag3, status: 'completed', endedAt: ag3.startedAt + 240_000, output: 'Twelve sources.', sub: { ...ag3.sub, status: 'completed', result: 'Twelve sources, summarised.' } } } });
  await t.page.waitForFunction(() => document.querySelector('.agent-summary')?.textContent === '3 agents · 1 running, 2 finished · click an agent for details');
  assert.deepEqual((await nodes())[2].slice(1), ['4m 00s · 93k tokens', 'completed']);
  assert.equal(await t.text('.agents-pill'), '1 agent');
  // One that fails says so.
  const ag2 = withAgents.messages[2].parts.find((p) => p.id === 'ag2');
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: 'ses_1', messageId: 'a2', part: { ...ag2, status: 'error', endedAt: ag2.startedAt + 250_000, error: 'The agent ran out of turns.', sub: { ...ag2.sub, status: 'error' } } } });
  await t.page.waitForFunction(() => document.querySelector('.agent-branches li:nth-child(2) .agent-dot.error'));
  assert.equal((await nodes())[1][1], 'Failed · 4m 10s · 120k tokens');
  await t.page.click('.agent-branches li:nth-child(2) .agent-node');
  await t.page.waitForFunction(() => document.querySelector('.agent-state')?.textContent === 'Failed');
  assert.match(await t.text('.agent-detail'), /Error.*The agent ran out of turns\./s);
  // With the reply finished, the pill stays so the map can be opened again; nothing counts as running.
  await t.host({ type: 'patch', patch: { activity: 'idle' } });
  await t.page.waitForFunction(() => document.querySelector('.agents-pill')?.textContent === '3 agents');
  assert.equal(await t.page.$('.agents-pill.running'), null);
  assert.match(await t.page.$eval('.agents-pill', (el) => el.title), /^3 sub-agents worked on this reply\./);
  assert.equal(await t.text('.agent-summary'), '3 agents · click an agent for details');
  assert.ok(await t.page.$('.agent-root .agent-dot.completed'));

  // "Show in chat" closes the map and goes to the call that started the agent.
  await t.page.click('.agent-actions .agent-show');
  await t.page.waitForFunction(() => !document.querySelector('.sheet'));
  await t.page.waitForFunction(() => document.activeElement?.closest('[data-part]')?.dataset.part === 'ag2');
  // The pill opens the map and closes it again; so does Escape.
  await t.page.click('.agents-pill');
  await t.page.waitForSelector('.sheet .agent-map');
  await t.page.click('.agents-pill');
  await t.page.waitForFunction(() => !document.querySelector('.sheet'));
  await t.page.click('.agents-pill');
  await t.page.waitForSelector('.sheet .agent-map');
  // The sheet starts listening for keys once it has been drawn.
  await t.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  await t.page.waitForFunction(() => !document.querySelector('.sheet'));

  // An agent still marked running when its session is idle was left behind: it is shown as stopped.
  await t.host({ type: 'state', state: { ...withAgents, activity: 'idle' } });
  await t.page.waitForFunction(() => document.querySelector('.agents-pill')?.textContent === '3 agents');
  await t.page.click('.agents-pill');
  await t.page.waitForSelector('.agent-branches .agent-dot.stopped');
  assert.match((await nodes())[1][1], /^Stopped · 120k tokens$/);
  await t.page.click('.agent-branches li:nth-child(2) .agent-node');
  await t.page.waitForSelector('.agent-note');
  assert.equal(await t.text('.agent-note'), 'The reply ended while this agent was still running.');
  // The next message starts a new turn: the map has nothing to show and goes away with the pill.
  await t.host({ type: 'event', event: { type: 'message.updated', message: { id: 'a9', sessionId: 'ses_1', role: 'user', createdAt: Date.now(), parts: [{ id: 'a9p', type: 'text', text: 'Thanks. Now publish it.' }] } } });
  await t.page.waitForFunction(() => !document.querySelector('.sheet') && !document.querySelector('.agents-pill'));
  // A reply without sub-agents never shows the pill.
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.msg.assistant');
  assert.equal(await t.page.$('.agents-pill'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();

  // An editor tab has room for the two columns of the picture; a side bar stacks them.
  const wide = await open('dark', 900, 700);
  await wide.host({ type: 'state', state: agentsState() });
  await wide.page.waitForSelector('.agents-pill');
  await wide.page.click('.agents-pill');
  await wide.page.waitForSelector('.sheet .agent-map');
  const side = await wide.page.evaluate(() => {
    const root = document.querySelector('.agent-root').getBoundingClientRect();
    const rows = [...document.querySelectorAll('.agent-branches .agent-node')].map((e) => e.getBoundingClientRect());
    return { beside: rows.every((r) => r.left > root.right), centred: Math.abs((rows[0].top + rows.at(-1).bottom) / 2 - (root.top + root.bottom) / 2) < 2 };
  });
  assert.deepEqual(side, { beside: true, centred: true });
  await wide.page.click('.agent-branches li:nth-child(1) .agent-node');
  await wide.page.waitForSelector('.agent-detail');
  await sleep(250);
  await wide.shot('32-agent-map-wide-dark');
  assert.deepEqual(wide.consoleErrors, []);
  await wide.page.close();

  const narrow = await open('light', 300, 700);
  await narrow.host({ type: 'state', state: agentsState() });
  await narrow.page.waitForSelector('.agents-pill');
  // In a narrow side bar the pill is the dot and the number; nothing in the row is cut off or pushed out.
  assert.equal(await narrow.page.$eval('.agents-word', (el) => getComputedStyle(el).display), 'none');
  assert.equal(await narrow.page.$eval('.step.by-agent', (el) => getComputedStyle(el).marginLeft), '18px');
  const row = await narrow.page.evaluate(() => {
    const controls = document.querySelector('.input-row').getBoundingClientRect();
    return document.querySelector('.input-row').scrollWidth <= document.querySelector('.input-row').clientWidth && [...document.querySelectorAll('.input-row > *')].every((el) => el.getBoundingClientRect().right <= controls.right + 0.5);
  });
  assert.ok(row, 'the control row fits');
  await narrow.page.click('.agents-pill');
  await narrow.page.waitForSelector('.sheet .agent-map');
  const stacked = await narrow.page.evaluate(() => {
    const root = document.querySelector('.agent-root').getBoundingClientRect();
    const rows = [...document.querySelectorAll('.agent-branches .agent-node')].map((e) => e.getBoundingClientRect());
    return rows.every((r) => r.top >= root.bottom && r.right <= document.documentElement.clientWidth);
  });
  assert.ok(stacked, 'branches hang below the conversation and stay inside the view');
  await narrow.page.click('.agent-branches li:nth-child(2) .agent-node');
  await narrow.page.waitForSelector('.agent-detail');
  assert.equal(await narrow.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  await sleep(250);
  await narrow.shot('33-agent-map-narrow-light');
  assert.deepEqual(narrow.consoleErrors, []);
  await narrow.page.close();
});

await test('sub-agents: the transcript of one agent, from the reply or from its own session', async () => {
  const t = await open('dark', 400, 900);
  const state = agentsState();
  await t.host({ type: 'state', state });
  await t.page.waitForSelector('.agents-pill');
  await t.page.click('.agents-pill');
  await t.page.waitForSelector('.sheet .agent-map');
  const steps = () => t.page.$$eval('.agent-read-steps > *', (els) => els.flatMap((el) => (el.classList.contains('steps') ? [...el.querySelectorAll(':scope > .step')].map((s) => `${s.querySelector('.step-label').textContent} ${s.querySelector('.step-title')?.textContent ?? ''}`.trim()) : [el.textContent.trim()])));
  const openTranscript = async (n) => {
    await t.page.click(`.agent-branches li:nth-child(${n}) .agent-node`);
    await t.page.waitForSelector('.agent-detail .agent-open');
    assert.equal(await t.text('.agent-open'), 'Open transcript');
    await t.page.click('.agent-open');
    await t.page.waitForSelector('.agent-read');
  };

  // An agent whose steps are in the reply (Claude Code): nothing is asked of the engine.
  await t.clearPosted();
  await openTranscript(2);
  assert.equal(await t.text('.sheet-head h2'), 'Read WalkingLabs lectures 8-14 and extras');
  assert.ok(await t.page.$('.sheet-back'));
  assert.deepEqual(await t.page.$$eval('.agent-read-meta', (els) => els.map((e) => e.textContent.replace(/3m \d\ds/, '3m NNs'))), ['Running · general-purpose · claude-sonnet-5-5', 'Spawned by the main agent', '3m NNs · 120k tokens · 2 tool calls']);
  assert.equal(await t.text('.agent-read-prompt .bubble'), 'Read lectures 8 to 14 and the extra material, and take notes on every concept.');
  assert.equal(await t.page.$('.agent-read-more'), null);
  // What it wrote and what it called, in the order it happened; then what it is doing now.
  assert.deepEqual(await steps(), [
    'I will start with lecture 11, then the extras.',
    'Fetched walkinglabs.github.io/learn-harness-engineering/en/lecture-11',
    'Lecture 11 is about evaluation harnesses. On to lecture 12.',
    'Fetching walkinglabs.github.io/learn-harness-engineering/en/lecture-12',
    'Fetching lecture 12',
  ]);
  assert.equal(await t.text('.agent-read-steps strong'), 'lecture 11');
  // A step opens to its complete output, as in the chat.
  await t.page.click('.agent-read-steps .step .step-head');
  await t.page.waitForSelector('.agent-read-steps .step.open .step-body');
  assert.match(await t.text('.agent-read-steps .step.open .step-body'), /A harness runs the same task many times and scores each run\./);
  assert.deepEqual(await t.posted('agentTranscript'), []);
  assert.equal(await t.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  await sleep(250);
  await t.shot('36-agent-transcript-dark');
  // It is live: the agent's next call appears while the transcript is open.
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: 'ses_1', messageId: 'a2', part: { id: 'ag2t3', type: 'tool', tool: 'Write', callId: 'call_x3', parentCallId: 'call_ag2', status: 'running', title: 'notes/lectures-8-14.md' } } });
  await t.page.waitForFunction(() => document.querySelectorAll('.agent-read-steps .step').length === 3);
  assert.equal((await steps())[4], 'Writing notes/lectures-8-14.md');
  // Back goes to the map, with that agent still chosen.
  await t.page.click('.sheet-back');
  await t.page.waitForSelector('.agent-map');
  assert.equal(await t.text('.agent-detail h3'), 'Read WalkingLabs lectures 8-14 and extras');

  // An agent that ran in a session of its own (opencode): the session is read when the transcript opens.
  await openTranscript(1);
  assert.equal((await t.text('.agent-read .agent-now')).trim(), 'Reading what this agent did…');
  const [asked] = await t.posted('agentTranscript');
  assert.equal(asked.childSessionId, 'ses_child1');
  // Until the answer is there, what is already known is shown.
  assert.deepEqual((await steps()).slice(0, 2), ['Fetched 2 pages walkinglabs.github.io/learn-harness-engineering/en/lecture-6, walkinglabs.github.io/learn-harness-engineering/en/lecture-7', 'Wrote notes/lectures-1-7.md']);
  const child = [
    { id: 'c1', sessionId: 'ses_child1', role: 'user', createdAt: 1, parts: [{ id: 'c1p', type: 'text', text: 'Read lectures 1 to 7 of the course and take notes on every concept, with one example each.' }] },
    { id: 'c2', sessionId: 'ses_child1', role: 'assistant', createdAt: 2, completedAt: 3, parts: [
      { id: 'c2a', type: 'reasoning', text: 'Seven lectures; I will fetch them in order.' },
      { id: 'c2b', type: 'tool', tool: 'webfetch', callId: 'k1', status: 'completed', title: 'https://walkinglabs.github.io/learn-harness-engineering/en/lecture-1', output: 'Lecture 1: what a harness is.' },
      { id: 'c2c', type: 'tool', tool: 'bash', callId: 'k2', status: 'completed', title: 'wc -l notes/lectures-1-7.md', input: { command: 'wc -l notes/lectures-1-7.md' }, output: '212 notes/lectures-1-7.md' },
      { id: 'c2d', type: 'text', text: 'Notes on lectures 1 to 7 are in notes/lectures-1-7.md: 23 concepts, each with one example.' },
    ] },
  ];
  await t.host({ type: 'agentTranscript', requestId: asked.requestId, messages: child });
  await t.page.waitForFunction(() => !document.querySelector('.agent-read .agent-now'));
  // Every step of the session, the prompt only at the top, and the report once.
  const shown = await steps();
  assert.equal(shown.length, 4);
  assert.equal(shown[0], 'Thought');
  assert.match(shown[1], /lecture-1$/);
  assert.match(shown[2], /wc -l notes\/lectures-1-7\.md$/);
  assert.equal(shown[3], 'Notes on lectures 1 to 7 are in notes/lectures-1-7.md: 23 concepts, each with one example.');
  assert.equal(await t.page.$('.agent-read-limit'), null);
  await sleep(250);
  await t.shot('37-agent-transcript-session-dark');
  await t.page.click('.sheet-back');
  await t.page.waitForSelector('.agent-map');

  // An engine that cannot say (the answer has no messages): what is known, and why there is no more.
  await t.clearPosted();
  await openTranscript(1);
  const [again] = await t.posted('agentTranscript');
  await t.host({ type: 'agentTranscript', requestId: again.requestId });
  await t.page.waitForSelector('.agent-read-limit');
  assert.equal(await t.text('.agent-read-limit'), "This engine does not report an agent's steps one by one. Shown here: its latest 3 of 41 tool calls by name, and its report.");
  assert.equal((await steps()).at(-1), 'Notes on lectures 1 to 7 are in notes/lectures-1-7.md: 23 concepts, each with one example.');
  await t.page.click('.sheet-back');
  await t.page.waitForSelector('.agent-map');
  // Reading the session failed: it says so, and still shows what is known.
  await t.clearPosted();
  await openTranscript(1);
  const [third] = await t.posted('agentTranscript');
  await t.host({ type: 'agentTranscript', requestId: third.requestId, error: 'opencode answered 404.' });
  await t.page.waitForSelector('.agent-read-problem');
  assert.equal(await t.text('.agent-read-problem'), "Could not read this agent's session: opencode answered 404.");
  // (The two pages it fetched are one folded line, then the file it wrote, then its report.)
  assert.equal((await steps()).length, 3);

  // A long prompt is shown in part until it is asked for.
  await t.page.click('.sheet-back');
  const ag3 = state.messages[2].parts.find((p) => p.id === 'ag3');
  const longPrompt = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of a long prompt.`).join('\n');
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: 'ses_1', messageId: 'a2', part: { ...ag3, sub: { ...ag3.sub, prompt: longPrompt } } } });
  await openTranscript(3);
  const height = () => t.page.$eval('.agent-read-prompt .bubble', (el) => el.getBoundingClientRect().height);
  const clamped = await height();
  assert.ok(await t.page.$('.agent-read-prompt .bubble.clamped'));
  await t.page.click('.agent-read-more');
  assert.equal(await t.text('.agent-read-more'), 'Show less');
  assert.ok((await height()) > clamped * 2);
  assert.equal(await t.text('.agent-read-prompt .bubble'), longPrompt);
  // It has neither steps nor a session: nothing is asked, and it says what is missing.
  assert.equal(await t.text('.agent-read-limit'), "This engine does not report an agent's steps, and the agent has not reported back yet.");
  // Escape closes the whole sheet.
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  await t.page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('sub-agents started by sub-agents hang under the agent that started them', async () => {
  for (const [theme, width, name] of [['dark', 400, '34-agent-map-nested-dark'], ['light', 900, '35-agent-map-nested-wide-light']]) {
    const t = await open(theme, width, 1000);
    await t.host({ type: 'state', state: nestedAgentsState() });
    await t.page.waitForSelector('.agents-pill');
    assert.equal(await t.text('.agents-pill'), '4 agents');
    await t.page.click('.agents-pill');
    await t.page.waitForSelector('.sheet .agent-map.nested');
    assert.equal(await t.text('.agent-summary'), '7 agents · 4 running, 3 finished · click an agent for details');
    // Each agent is followed by the ones it started, one step further in per level.
    const rows = await t.page.$$eval('.agent-branches > li', (els) => els.map((li) => [li.querySelector('.agent-name').textContent, Number(li.dataset.depth), Math.round(li.querySelector('.agent-node').getBoundingClientRect().left - els[0].querySelector('.agent-node').getBoundingClientRect().left), li.querySelectorAll('.agent-rail').length]));
    assert.deepEqual(rows, [
      ['Read WalkingLabs lectures 1-7', 0, 0, 0],
      ['Read WalkingLabs lectures 8-14 and extras', 0, 0, 0],
      ['Research engines serving options', 1, 22, 1],
      ['Research quantization formats', 1, 22, 1],
      ['Read the GGUF spec', 2, 44, 2],
      ['Research sampling and API settings', 1, 22, 1],
      ['Research external harness engineering sources', 0, 0, 0],
    ]);
    // Every row is joined to the tree, and nothing is pushed out of the view.
    const drawn = await t.page.$$eval('.agent-branches > li', (els) => els.every((li) => getComputedStyle(li, '::before').borderLeftWidth === '1px' && getComputedStyle(li, '::after').borderTopWidth === '1px' && li.querySelector('.agent-node').getBoundingClientRect().right <= document.documentElement.clientWidth));
    assert.ok(drawn);
    assert.equal(await t.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);

    // An agent started by an agent: who started it, and the whole prompt it was given.
    await t.page.click('.agent-branches li:nth-child(3) .agent-node');
    await t.page.waitForSelector('.agent-detail');
    assert.equal(await t.text('.agent-detail h3'), 'Research engines serving options');
    assert.equal(await t.text('.agent-origin'), 'Spawned by Read WalkingLabs lectures 8-14 and extras');
    assert.match(await t.text('.agent-prompt pre'), /^Compare vLLM, TGI, llama\.cpp and Ollama as serving engines\.\n\nFor each one: .*Do not edit any source code\.$/s);
    assert.equal(await t.page.$('.agent-bg'), null);
    await sleep(250);
    await t.shot(name);
    // Its parent is one click away: it runs in the background and says how many agents it started.
    await t.page.click('.agent-parent');
    await t.page.waitForFunction(() => document.querySelector('.agent-detail h3')?.textContent === 'Read WalkingLabs lectures 8-14 and extras');
    assert.equal(await t.text('.agent-origin'), 'Spawned by the main agent');
    assert.equal(await t.text('.agent-bg'), 'background');
    assert.ok((await t.page.$$eval('.agent-facts > div', (els) => els.map((e) => e.textContent))).includes('Agents started3'));
    assert.equal(await t.page.$eval('.agent-branches li:nth-child(2) .agent-node', (el) => el.getAttribute('aria-pressed')), 'true');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  }
});

await test('steps: quiet one-line steps with an icon each, complete output on click, a box only for commands', async () => {
  const t = await open('dark', 440, 900);
  const state = stepsState();
  await t.host({ type: 'state', state });
  await t.page.waitForSelector('.step');
  const YELLOW = 'rgb(232, 197, 71)';
  const RED = 'rgb(255, 107, 107)';
  // One line per step: what it was, on what, and how it went.
  const rows = () => t.page.$$eval('.steps > .step', (els) => els.map((e) => [[...e.classList].find((c) => c.startsWith('k-')).slice(2), e.querySelector('.step-label').textContent, e.querySelector('.step-title')?.textContent ?? '', e.querySelector('.step-meta')?.textContent ?? '']));
  assert.deepEqual(await rows(), [
    ['think', 'Thought', '', ''],
    ['read', 'Read', 'src/middleware/auth.ts', '0.4s'],
    // Two commands in a row, both finished: one line.
    ['run', 'Ran 2 commands', 'npm run bench -- --route /health, cat build.log', '42s'],
    ['edit', 'Edited', 'src/middleware/auth.ts', ''],
    ['mcp', 'docs › search', 'token caching', ''],
    ['run', 'Command failed', 'npm run lint', ''],
    ['web', 'Fetching', 'expressjs.com/en/guide/using-middleware.html', ''],
  ]);
  // Steps that follow one another share a timeline; the text between them stands on its own.
  assert.deepEqual(await t.page.$$eval('.steps', (els) => els.map((e) => e.children.length)), [6, 1]);
  // Nothing is boxed and nothing is bold: a step is one small, dim line with its icon, and no rail joins the lines.
  const look = await t.page.$$eval('.steps > .step', (els) => els.map((e) => ({ border: getComputedStyle(e).borderTopWidth, rail: getComputedStyle(e, '::before').display !== 'none', icon: !!e.querySelector('.step-icon svg'), weight: getComputedStyle(e.querySelector('.step-label')).fontWeight, size: parseFloat(getComputedStyle(e.querySelector('.step-label')).fontSize), opacityTransition: getComputedStyle(e).transitionProperty })));
  assert.ok(look.every((l) => l.border === '0px' && l.icon && !l.rail && l.weight === '400' && l.size > 12 && l.size < 13), JSON.stringify(look));
  // The reply's own words are larger and at full brightness; a step's are dim.
  const tone = await t.page.evaluate(() => ({ prose: getComputedStyle(document.querySelector('.msg.assistant .md')).color, proseSize: parseFloat(getComputedStyle(document.querySelector('.msg.assistant .md')).fontSize), title: getComputedStyle(document.querySelector('.step-title')).color, fg: getComputedStyle(document.body).color }));
  assert.equal(tone.prose, tone.fg);
  assert.notEqual(tone.title, tone.fg);
  assert.equal(tone.proseSize, 13);
  // The line ends in a small mark that it opens, and durations sit at the right, dim.
  assert.ok(await t.page.$$eval('.steps > .step > .step-main > .step-head', (els) => els.every((e) => e.lastElementChild.classList.contains('step-chev'))));
  assert.ok(await t.page.$eval('.steps > .step.k-read', (el) => { const m = el.querySelector('.step-meta').getBoundingClientRect(); const h = el.querySelector('.step-head').getBoundingClientRect(); return h.right - m.right < 24 && m.left > h.left + h.width / 2; }));
  // Icons take the accent of the model's maker (opencode: yellow); a failed step is red, a running one sits in a ring.
  const colours = await t.page.$$eval('.steps > .step', (els) => els.map((e) => getComputedStyle(e.querySelector('.step-icon')).color));
  assert.deepEqual([...new Set(colours.filter((_, i) => i !== 5))], [YELLOW]);
  assert.equal(colours[5], RED);
  assert.equal(await t.page.$eval('.step.failed .step-label', (el) => getComputedStyle(el).color), RED);
  assert.equal(await t.page.$eval('.step.running .step-icon', (el) => getComputedStyle(el, '::after').borderTopColor), YELLOW);
  assert.deepEqual(await t.page.$$eval('.step-icon', (els) => els.map((e) => e.getAttribute('aria-label'))), ['Done', 'Done', 'Done', 'Done', 'Done', 'Failed', 'Running']);
  // The rest of the chat takes the same accent: top line, message box, send button, links.
  // (The top line fades to its colour over a quarter second.)
  await t.page.waitForFunction((c) => getComputedStyle(document.querySelector('.app')).borderTopColor === c, {}, YELLOW);
  assert.equal(await t.page.$eval('.md [data-href]', (el) => getComputedStyle(el).color), YELLOW);
  await t.shot('34-steps-timeline-dark');

  const step = (n) => `.steps:first-of-type > .step:nth-child(${n})`;
  const head = (n) => `${step(n)} > .step-main > .step-head`;
  /** A step inside the folded group of commands (the third line), once the group is open. */
  const inGroup = (n) => `${step(3)} .group-steps > .step:nth-child(${n})`;
  const groupHead = (n) => `${inGroup(n)} > .step-main > .step-head`;
  // Thinking opens to the thought.
  await t.page.click(head(1));
  assert.equal(await t.page.$eval(head(1), (el) => el.getAttribute('aria-expanded')), 'true');
  assert.match(await t.text(`${step(1)} .reasoning-text`), /the middleware is the first place to look/);
  await t.page.click(head(1));
  assert.equal(await t.page.$(`${step(1)} .step-body`), null);
  // A file read opens to its input and output, without a box.
  await t.page.click(head(2));
  assert.deepEqual(await t.page.$$eval(`${step(2)} .fold-label`, (els) => els.map((e) => e.textContent)), ['Input', 'Output']);
  assert.match(await t.text(`${step(2)} .step-text:last-of-type .tool-io`), /req\.auth = verify/);
  assert.equal(await t.page.$(`${step(2)} .io-box`), null);
  // A command keeps a box: IN is the command alone, OUT what it printed.
  // The folded line opens to its two commands, each on its own line under it; each opens to its box.
  await t.page.click(head(3));
  assert.deepEqual(await t.page.$$eval(`${step(3)} .group-steps > .step`, (els) => els.map((e) => [e.querySelector('.step-label')?.textContent ?? '', e.querySelector('.step-title').textContent, e.querySelector('.step-meta').textContent])), [['', 'npm run bench -- --route /health', '4.1s'], ['', 'cat build.log', '38s']]);
  assert.equal(await t.page.$eval(`${step(3)} .group-steps`, (el) => getComputedStyle(el).borderLeftWidth), '1px');
  await t.page.click(groupHead(1));
  assert.deepEqual(await t.page.$$eval(`${inGroup(1)} .io-box .io-label`, (els) => els.map((e) => e.textContent)), ['IN', 'OUT']);
  assert.deepEqual(await t.page.$$eval(`${inGroup(1)} .io-box .tool-io`, (els) => els.map((e) => e.textContent)), ['npm run bench -- --route /health', 'GET /health  1000 requests\np50 212 ms   p95 388 ms']);
  assert.notEqual(await t.page.$eval(`${inGroup(1)} .io-box`, (el) => getComputedStyle(el).borderTopWidth), '0px');
  await t.shot('35-steps-command-open-dark');
  await t.page.click(groupHead(1));

  // A very long output: the first 10 lines, all 5,000 on request or in an editor tab. Nothing is left out.
  const before = Date.now();
  await t.page.click(groupHead(2));
  await t.page.waitForSelector(`${inGroup(2)} .step-more`);
  assert.ok(Date.now() - before < 1500, 'opening a step with a long output is quick');
  const lines = () => t.page.$eval(`${inGroup(2)} .io-row:last-child .tool-io`, (el) => el.textContent.split('\n'));
  assert.equal((await lines()).length, 10);
  assert.equal(await t.text(`${inGroup(2)} .step-more`), '4,990 more lines');
  await t.clearPosted();
  await t.page.click(`${inGroup(2)} .step-more.open-editor`);
  assert.equal((await t.posted('openText'))[0].text, state.messages[1].parts[3].output);
  // Copy takes the whole output, shown or not.
  await t.clearPosted();
  await t.page.hover(`${inGroup(2)} .io-row:last-child .step-text`);
  await t.page.click(`${inGroup(2)} .io-row:last-child .step-copy`);
  assert.equal((await t.posted('copy'))[0].text, state.messages[1].parts[3].output);
  await t.page.click(`${inGroup(2)} .step-more`);
  await t.page.waitForFunction((sel) => !document.querySelector(sel), {}, `${inGroup(2)} .step-more`);
  const all = await lines();
  assert.equal(all.length, 5000);
  assert.equal(all.at(-1), 'build line 5000');
  // Shown whole, the block scrolls inside itself instead of making the chat endless.
  assert.ok(await t.page.$eval(`${inGroup(2)} .io-row:last-child .tool-io`, (el) => el.scrollHeight > el.clientHeight && el.clientHeight <= 360));
  await t.page.click(groupHead(2));

  // A failed command shows what it printed and why it failed, in red.
  await t.page.click(head(6));
  assert.deepEqual(await t.page.$$eval(`${step(6)} .io-row:last-child .tool-io`, (els) => els.map((e) => [e.textContent.includes('14:3  error') || e.textContent, e.classList.contains('error')])), [[true, false], ['Command exited with 1', true]]);
  assert.equal(await t.page.$eval(`${step(6)} .tool-io.error`, (el) => getComputedStyle(el).color), RED);
  // A step that is still running says so.
  await t.page.click('.steps:last-of-type .step-head');
  assert.match(await t.text('.steps:last-of-type .step-body'), /Still running/);
  // It finishing updates the line in place, and it stays open.
  const part = state.messages[1].parts[8];
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: 'ses_1', messageId: 's2', part: { ...part, status: 'completed', output: 'Using middleware', endedAt: part.startedAt + 2600 } } });
  await t.page.waitForFunction(() => document.querySelector('.steps:last-of-type .step-meta')?.textContent === '2.6s');
  assert.ok(await t.page.$('.steps:last-of-type .step.done.open'));
  assert.match(await t.text('.steps:last-of-type .step-body'), /Using middleware/);
  assert.deepEqual(t.consoleErrors, []);

  // The companion takes the accent too, and follows a change of model.
  await t.page.waitForFunction(() => document.querySelector('canvas.oki')?.dataset.accent === '#e8c547', { timeout: 15000 });
  await t.host({ type: 'patch', patch: { model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' } } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki').dataset.accent === '#d97757');
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.step-icon')).color === 'rgb(217, 119, 87)');
  // With provider colours off, everything is the extension's own teal again.
  await t.host({ type: 'patch', patch: { providerColors: false } });
  await t.page.waitForFunction(() => document.querySelector('canvas.oki').dataset.accent === '');
  assert.equal(await t.page.$eval('.step-icon', (el) => getComputedStyle(el).color), 'rgb(66, 224, 207)');
  await t.page.close();

  // On a light theme the accent is darkened until icons and links in it can be read.
  const light = await open('light', 320, 760);
  await light.host({ type: 'state', state: stepsState() });
  await light.page.waitForSelector('.step');
  const contrast = await light.page.evaluate(() => {
    const lum = (c) => {
      const [r, g, b] = c.match(/[\d.]+/g).slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const probe = document.createElement('span');
    probe.style.color = getComputedStyle(document.querySelector('.step-icon')).color;
    document.body.appendChild(probe);
    const fg = lum(getComputedStyle(probe).color);
    probe.remove();
    return 1.05 / (fg + 0.05);
  });
  assert.ok(contrast >= 4.5, `accent on a light theme has a contrast of ${contrast.toFixed(2)}`);
  // In a narrow side bar a long title is cut short, and the state stays in view.
  const fit = await light.page.$$eval('.step', (els) => els.every((e) => e.getBoundingClientRect().right <= document.documentElement.clientWidth && (!e.querySelector('.step-meta') || e.querySelector('.step-meta').getBoundingClientRect().right <= document.documentElement.clientWidth)));
  assert.ok(fit);
  assert.equal(await light.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  await light.page.click('.steps:first-of-type > .step:nth-child(3) .step-head');
  await light.shot('36-steps-light-narrow');
  assert.deepEqual(light.consoleErrors, []);
  await light.page.close();
});

await test('step folding: finished steps of one kind become one line, failed and running ones never do, paths are short', async () => {
  const t = await open('dark', 460, 820);
  const state = foldState();
  await t.host({ type: 'state', state });
  await t.page.waitForSelector('.step-group');
  const lines = () => t.page.$$eval('.steps > .step', (els) => els.map((e) => [e.classList.contains('step-group') ? 'group' : [...e.classList].find((c) => ['done', 'failed', 'running'].includes(c)), e.querySelector('.step-label').textContent, e.querySelector('.step-title')?.textContent ?? '']));
  assert.deepEqual(await lines(), [
    // Three files written in a row: one line, with the files' names.
    ['group', 'Wrote 3 files', 'classify.py, schema.py, sources.py'],
    ['group', 'Wrote 2 files', 'ingest.py, setup.py'],
    // A single step is one line of the same kind.
    ['done', 'Ran a command', 'set -e; SRC=/tmp/orderly_zip.7UM4/orderly-reimagine-develop/pipelines/ingestion/ingestion_uc_bronze_oms_ordertech_orders; cp -r "$SRC" .'],
    ['group', 'Ran 2 commands', 'mkdir -p /tmp/xoe_port_scripts, cd pipelines/transform'],
    // A failed step is never folded: it stands between the commands before and after it, in red.
    ['failed', 'Command failed', 'npm run bench'],
    ['done', 'Ran a command', 'ls pipelines'],
    // Another kind starts another line; the read that is still running stays out of the group until it is done.
    ['group', 'Read 2 files', 'README.md, package.json'],
    ['running', 'Reading', 'src/index.ts'],
  ]);
  assert.equal(await t.page.$eval('.step.failed .step-label', (el) => getComputedStyle(el).color), 'rgb(255, 107, 107)');
  assert.equal(await t.page.$('.step-group .step.failed, .step-group.failed, .step-group.running'), null);
  // A long line is cut with an ellipsis, never wrapped, and never pushes the chat wide.
  const long = await t.page.$eval('.steps > .step.k-run .step-title', (el) => ({ cut: el.scrollWidth > el.clientWidth, overflow: getComputedStyle(el).textOverflow, lines: el.getClientRects().length }));
  assert.deepEqual(long, { cut: true, overflow: 'ellipsis', lines: 1 });
  assert.equal(await t.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  // The tooltip has the whole paths; the line never does.
  assert.equal(await t.page.$eval('.step-group .step-title', (el) => el.title), '/work/app/pipelines/ingestion/classify.py\n/work/app/pipelines/ingestion/schema.py\n/work/app/pipelines/ingestion/sources.py');
  assert.equal(await t.page.evaluate(() => /\/home\/skandh487|\/work\/app\//.test(document.querySelector('.messages-list').textContent)), false, 'no absolute path is on the page');
  // The group's time is the sum of its steps'.
  assert.equal(await t.text('.step-group .step-meta'), '0.9s');
  await t.shot('76-steps-folded');

  // Opening a group shows its steps under it on a rail: paths relative to the project folder…
  await t.page.$$eval('.steps > .step-group', (els) => els.forEach((e, i) => (e.dataset.g = String(i + 1))));
  const group = (n) => `.step-group[data-g="${n}"]`;
  assert.equal(await t.page.$eval(`${group(1)} > .step-main > .step-head`, (el) => el.getAttribute('aria-expanded')), 'false');
  await t.page.click(`${group(1)} > .step-main > .step-head`);
  assert.equal(await t.page.$eval(`${group(1)} > .step-main > .step-head`, (el) => el.getAttribute('aria-expanded')), 'true');
  assert.deepEqual(await t.page.$$eval(`${group(1)} .group-steps > .step .step-title`, (els) => els.map((e) => [e.textContent, e.title])), [
    ['pipelines/ingestion/classify.py', '/work/app/pipelines/ingestion/classify.py'],
    ['pipelines/ingestion/schema.py', '/work/app/pipelines/ingestion/schema.py'],
    ['pipelines/ingestion/sources.py', '/work/app/pipelines/ingestion/sources.py'],
  ]);
  // …and, for a file outside it, the file with the folder it is in.
  await t.page.click(`${group(2)} > .step-main > .step-head`);
  assert.deepEqual(await t.page.$$eval(`${group(2)} .group-steps > .step .step-title`, (els) => els.map((e) => e.textContent)), ['ingestion_uc_bronze_xoe_logs/ingest.py', 'ingestion_uc_bronze_xoe_logs/setup.py']);
  assert.match(await t.page.$eval(`${group(2)} .group-steps > .step .step-title`, (el) => el.title), /^\/home\/skandh487\/Projects\/pode-ops-tools\/pipelines\/ingestion\/ingestion_uc_bronze_xoe_logs\/ingestion_uc_bronze_xoe_logs\/ingest\.py$/);
  // The names give way to the steps themselves while the group is open.
  assert.equal(await t.page.$eval(`${group(2)} > .step-main > .step-head > .step-title`, (el) => getComputedStyle(el).display), 'none');
  // Each single step still opens to its complete input and output.
  await t.page.click(`${group(1)} .group-steps > .step:nth-child(2) .step-head`);
  assert.deepEqual(await t.page.$$eval(`${group(1)} .group-steps > .step:nth-child(2) .fold-label`, (els) => els.map((e) => e.textContent)), ['Input', 'Output']);
  assert.match(await t.text(`${group(1)} .group-steps > .step:nth-child(2) .step-body`), /"file_path": "\/work\/app\/pipelines\/ingestion\/schema\.py".*Wrote \/work\/app\/pipelines\/ingestion\/schema\.py/s);
  await sleep(100);
  await t.shot('77-steps-group-open');
  // A command inside a group keeps its IN / OUT box.
  await t.page.click(`${group(3)} > .step-main > .step-head`);
  await t.page.click(`${group(3)} .group-steps > .step:nth-child(1) .step-head`);
  assert.deepEqual(await t.page.$$eval(`${group(3)} .group-steps .io-box .io-label`, (els) => els.map((e) => e.textContent)), ['IN', 'OUT']);

  // The read that was running finishes: it joins the two before it, and the group that was open stays open.
  const part = state.messages[1].parts.at(-1);
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: 'ses_1', messageId: 'f2', part: { ...part, status: 'completed', output: 'export {}', endedAt: part.startedAt + 500 } } });
  await t.page.waitForFunction(() => [...document.querySelectorAll('.step-group .step-label')].some((e) => e.textContent === 'Read 3 files'));
  assert.equal(await t.page.$('.steps > .step.running'), null);
  assert.ok(await t.page.$(`${group(1)}.open`), 'an open group stays open');
  // One that fails after running stays on its own.
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: 'ses_1', messageId: 'f2', part: { id: 'r4', type: 'tool', tool: 'Read', callId: 'c_r4', status: 'running', title: '/work/app/missing.ts', input: { file_path: '/work/app/missing.ts' } } } });
  await t.page.waitForSelector('.steps > .step.running');
  await t.host({ type: 'event', event: { type: 'part.updated', sessionId: 'ses_1', messageId: 'f2', part: { id: 'r4', type: 'tool', tool: 'Read', callId: 'c_r4', status: 'error', title: '/work/app/missing.ts', input: { file_path: '/work/app/missing.ts' }, error: 'File not found' } } });
  await t.page.waitForFunction(() => document.querySelector('.steps > .step.failed.k-read .step-label')?.textContent === 'Read failed');
  assert.equal(await t.text('.steps > .step.failed.k-read .step-title'), 'missing.ts');
  assert.ok(await t.page.$$eval('.step-group .step-label', (els) => els.some((e) => e.textContent === 'Read 3 files')));

  // Search finds what is inside a folded group: it stops on the group, opens it, and goes on into its steps.
  await t.page.click(`${group(1)} > .step-main > .step-head`);
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('f');
  await t.page.keyboard.up('Control');
  await t.page.waitForSelector('.find-bar .find-input');
  await t.page.type('.find-input', '# w2');
  await t.page.waitForFunction(() => document.querySelector('.step-group.find-inside'));
  assert.ok(await t.page.$(`${group(1)}.find-inside`));
  await t.page.keyboard.press('Enter');
  await t.page.waitForFunction(() => document.querySelector('.step-group[data-g="1"].open .group-steps'));
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();

  // Light theme, 300 px: the folded lines fit, and the names are cut short.
  const light = await open('light', 300, 760);
  await light.host({ type: 'state', state: foldState() });
  await light.page.waitForSelector('.step-group');
  assert.equal(await light.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  assert.ok(await light.page.$$eval('.steps > .step', (els) => els.every((e) => e.getBoundingClientRect().right <= document.documentElement.clientWidth)));
  await light.page.click('.step-group .step-head');
  await sleep(100);
  await light.shot('78-steps-folded-light-narrow');
  assert.deepEqual(light.consoleErrors, []);
  await light.page.close();
});

await test('day and model lines: a wavy line with the date on each new day, and one where the model changed', async () => {
  const t = await open('dark', 520, 760);
  const day = 24 * 3600 * 1000;
  const now = Date.now();
  const m0 = conversation.providers[0].models[0];
  const other = { ...m0, modelId: 'claude-opus-5-5', name: 'Claude Opus 5.5' };
  const providers = [{ ...conversation.providers[0], models: [m0, other] }, { id: 'github-copilot', name: 'GitHub Copilot', connected: true, models: [{ ...other, providerId: 'github-copilot' }] }];
  const user = (id, at, text) => ({ id, sessionId: 'ses_1', role: 'user', createdAt: at, parts: [{ id: `${id}p`, type: 'text', text }] });
  const reply = (id, at, model, text) => ({ id, sessionId: 'ses_1', role: 'assistant', createdAt: at, completedAt: at + 1000, model, parts: [{ id: `${id}p`, type: 'text', text }] });
  const first = { providerId: m0.providerId, modelId: m0.modelId };
  const opus = { providerId: m0.providerId, modelId: 'claude-opus-5-5' };
  const copilot = { providerId: 'github-copilot', modelId: 'claude-opus-5-5' };
  const messages = [
    user('d1', now - day, 'Unpause both jobs.'),
    reply('d2', now - day + 2000, first, 'Both jobs are unpaused.'),
    user('d3', now, 'Now add a retry to both.'),
    reply('d4', now + 2000, opus, 'Added a retry.'),
    user('d5', now + 5000, 'Check the next run.'),
    reply('d6', now + 7000, copilot, 'The next run is tonight.'),
  ];
  await t.host({ type: 'state', state: { ...conversation, providers, messages } });
  await t.page.waitForSelector('[data-message-id="d6"]');
  const lines = await t.page.$$eval('.messages-list > .messages-chunk > *', (els) => els.map((el) => (el.classList.contains('day-line') ? `line:${el.textContent}` : el.dataset.messageId ?? `turn:${el.querySelector('[data-message-id]')?.dataset.messageId}`)));
  const label = (ms) => new Date(ms).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  assert.deepEqual(lines, [`line:${label(now - day)}`, 'd1', 'turn:d2', `line:${label(now)}`, 'line:Switched to Claude Opus 5.5', 'd3', 'turn:d4', 'line:Switched to Claude Opus 5.5 · GitHub Copilot', 'd5', 'turn:d6']);
  // The user's message starts at the same left edge as the reply under it.
  const left = await t.page.evaluate(() => [document.querySelector('[data-message-id="d3"] .bubble'), document.querySelector('[data-message-id="d4"]')].map((el) => Math.round(el.getBoundingClientRect().left)));
  assert.ok(Math.abs(left[0] - left[1]) <= 1, `same left edge: ${left}`);
  await t.shot('61-day-and-model-lines');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('user messages: full width from the left edge, short ones on one line, long ones wrap', async () => {
  const t = await open('dark', 420, 620);
  const user = (id, text) => ({ id, sessionId: 'ses_1', role: 'user', createdAt: Date.now(), parts: [{ id: `${id}p`, type: 'text', text }] });
  await t.host({ type: 'state', state: { ...conversation, messages: [user('w1', 'hi'), user('w2', 'how are you?'), user('w3', 'Please read every file under src/middleware and tell me which of them call verify() more than once per request, with line numbers.')] } });
  await t.page.waitForSelector('[data-message-id="w3"] .bubble');
  const boxes = await t.page.evaluate(() => {
    const list = document.querySelector('.messages-list');
    const inner = list.getBoundingClientRect().width - parseFloat(getComputedStyle(list).paddingLeft) - parseFloat(getComputedStyle(list).paddingRight);
    return ['w1', 'w2', 'w3'].map((id) => {
      const el = document.querySelector(`[data-message-id="${id}"] .bubble`);
      const cs = getComputedStyle(el);
      const lines = Math.round((el.getBoundingClientRect().height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - 2) / parseFloat(cs.lineHeight));
      return { lines, share: el.getBoundingClientRect().width / inner, right: el.getBoundingClientRect().right, edge: list.getBoundingClientRect().right - parseFloat(getComputedStyle(list).paddingRight) };
    });
  });
  assert.equal(boxes[0].lines, 1, `"hi" is one line: ${JSON.stringify(boxes[0])}`);
  assert.equal(boxes[1].lines, 1, `"how are you?" is one line: ${JSON.stringify(boxes[1])}`);
  assert.ok(boxes[2].lines > 1, 'a long message wraps');
  assert.ok(boxes.every((b) => b.share > 0.99), `every message spans the column: ${boxes.map((b) => b.share).join(', ')}`);
  assert.ok(boxes.every((b) => Math.abs(b.right - b.edge) < 1.5), 'every message reaches the right edge');
  await t.shot('60-short-messages');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('rewind menu: fork or rewind from one of your own messages', async () => {
  const t = await open('dark', 420, 620);
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.msg.user .rewind-btn');
  // The button belongs to the user's messages only, and is out of the way until the message is hovered.
  assert.equal(await t.page.$$eval('.msg.assistant .rewind-btn', (els) => els.length), 0);
  assert.equal(await t.page.$eval('.msg.user .rewind-btn', (el) => getComputedStyle(el).opacity), '0');
  await t.page.hover('.msg.user .bubble');
  // It fades in: wait for the end of the fade instead of for a fixed time.
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.msg.user .rewind-btn')).opacity === '1', { timeout: 5000 });
  // It sits on the right of the message, on its top right corner, and the message keeps its place at the right edge.
  const place = await t.page.evaluate(() => {
    const b = document.querySelector('.msg.user .bubble').getBoundingClientRect();
    const r = document.querySelector('.msg.user .rewind-btn').getBoundingClientRect();
    const list = document.querySelector('.messages-list').getBoundingClientRect();
    const pad = parseFloat(getComputedStyle(document.querySelector('.messages-list')).paddingRight);
    return { bubbleRight: b.right, bubbleTop: b.top, bubbleMid: (b.left + b.right) / 2, btnLeft: r.left, btnRight: r.right, btnTop: r.top, btnBottom: r.bottom, edge: list.right - pad, view: document.documentElement.clientWidth };
  });
  assert.ok(place.btnLeft > place.bubbleMid && place.btnRight >= place.bubbleRight, `the button is on the right of the message: ${JSON.stringify(place)}`);
  assert.ok(place.btnTop < place.bubbleTop && place.btnBottom > place.bubbleTop, 'the button sits on the top edge of the message');
  assert.ok(Math.abs(place.bubbleRight - place.edge) < 1.5, 'the message is flush with the right edge of the list');
  assert.ok(place.btnRight <= place.view, 'the button stays inside the view');
  // Hovering the button says what it is.
  await t.page.hover('.msg.user .rewind-btn');
  // The label fades in: wait for it instead of for a fixed time.
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.msg.user .rewind-btn'), '::after').opacity === '1', { timeout: 5000 });
  const tip = await t.page.$eval('.msg.user .rewind-btn', (el) => ({ text: getComputedStyle(el, '::after').content, opacity: getComputedStyle(el, '::after').opacity, label: el.getAttribute('aria-label'), title: el.getAttribute('title') }));
  assert.equal(tip.text, '"Message actions"');
  assert.equal(tip.opacity, '1');
  assert.match(tip.label, /^Message actions/);
  assert.equal(tip.title, null);
  await t.shot('40-rewind-button');
  await t.page.click('.msg.user .rewind-btn');
  await t.page.waitForSelector('.rewind-menu');
  assert.equal(await t.text('.rewind-menu .menu-title'), 'Message actions');
  // Every action says what it does.
  const subs = await t.page.$$eval('.rewind-menu .menu-item .menu-sub', (els) => els.map((e) => e.textContent));
  assert.equal(subs.length, 4);
  assert.ok(subs.every((x) => x.length > 20), `each action has a description: ${JSON.stringify(subs)}`);
  // The label makes way for the menu.
  assert.equal(await t.page.$eval('.msg.user .rewind-btn', (el) => getComputedStyle(el, '::after').display), 'none');
  assert.deepEqual(await t.page.$$eval('.rewind-menu .menu-label', (els) => els.map((e) => e.textContent)), ['Fork session from here', 'Rewind code to here', 'Fork session and rewind code', 'Rewind session to here']);
  assert.deepEqual(await t.page.$$eval('.rewind-menu .menu-item', (els) => els.map((e) => e.disabled)), [false, false, false, false]);
  // The menu stays inside a narrow side bar.
  assert.ok(await t.page.$eval('.rewind-menu', (el) => el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= document.documentElement.clientWidth));
  await t.shot('41-rewind-menu');
  await t.clearPosted();
  await t.page.click('.rewind-menu button.menu-item:nth-of-type(2)');
  assert.deepEqual(await t.posted('rewindCode'), [{ type: 'rewindCode', messageId: 'm1' }]);
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  await t.page.click('.msg.user .rewind-btn');
  await t.page.waitForSelector('.rewind-menu');
  await t.page.click('.rewind-menu button.menu-item:nth-of-type(3)');
  assert.deepEqual(await t.posted('forkFrom'), [{ type: 'forkFrom', messageId: 'm1', rewind: true }]);
  await t.page.click('.msg.user .rewind-btn');
  await t.page.waitForSelector('.rewind-menu');
  await t.page.click('.rewind-menu button.menu-item:nth-of-type(4)');
  assert.deepEqual(await t.posted('rewindSession'), [{ type: 'rewindSession', messageId: 'm1' }]);
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });
  // Escape and a click elsewhere close it.
  await t.page.click('.msg.user .rewind-btn');
  await t.page.waitForSelector('.rewind-menu');
  await sleep(50);
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });

  // An engine that forks but keeps no restore points for files: rewinding is greyed out, with the reason.
  await t.host({ type: 'patch', patch: { capabilities: { ...conversation.capabilities, rewind: false } } });
  await t.page.click('.msg.user .rewind-btn');
  await t.page.waitForSelector('.rewind-menu');
  assert.deepEqual(await t.page.$$eval('.rewind-menu .menu-item', (els) => els.map((e) => e.disabled)), [false, true, true, false]);
  assert.match(await t.text('.rewind-menu .menu-note'), /no restore points/);
  await t.shot('42-rewind-menu-fork-only');
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });

  // Claude Code, a message from before restore points were recorded: nothing to go back to, and the menu says why.
  await t.host({ type: 'patch', patch: { capabilities: { ...conversation.capabilities, checkpointed: true } } });
  await t.page.click('.msg.user .rewind-btn');
  await t.page.waitForSelector('.rewind-menu');
  assert.deepEqual(await t.page.$$eval('.rewind-menu .menu-item', (els) => els.map((e) => e.disabled)), [true, true, true, true]);
  assert.match(await t.text('.rewind-menu .menu-note'), /No restore point/);
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });

  // While a reply is being written the actions wait.
  await t.host({ type: 'patch', patch: { capabilities: conversation.capabilities, activity: 'busy' } });
  await t.page.click('.msg.user .rewind-btn');
  await t.page.waitForSelector('.rewind-menu');
  assert.match(await t.text('.rewind-menu .menu-note'), /Wait for the reply/);
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.rewind-menu', { hidden: true, timeout: 2000 });

  // An engine that can do neither shows no button at all.
  await t.host({ type: 'patch', patch: { activity: 'idle', capabilities: { ...conversation.capabilities, forkAt: false, rewind: false } } });
  // The view redraws a moment after the state arrives: wait for it instead of reading at once.
  await t.page.waitForFunction(() => getComputedStyle(document.querySelector('.msg.user .rewind-anchor')).display === 'none', { timeout: 5000 });
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();

  const light = await open('light', 420, 620);
  await light.host({ type: 'state', state: conversation });
  await light.page.waitForSelector('.msg.user .rewind-btn');
  await light.page.click('.msg.user .rewind-btn');
  await light.page.waitForSelector('.rewind-menu');
  await light.shot('43-rewind-menu-light');
  await light.page.close();
});

await test('search: Ctrl+F marks the matches, steps through them and opens a step that holds some', async () => {
  const t = await open('dark', 420, 700);
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.msg.assistant .md');
  assert.equal(await t.page.$('.find-bar'), null);
  await t.page.click('.msg.assistant .md');
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('f');
  await t.page.keyboard.up('Control');
  await t.page.waitForSelector('.find-bar .find-input');
  await t.page.type('.find-input', 'VERIFY');
  await t.page.waitForFunction(() => /^1 of \d+$/.test(document.querySelector('.find-count')?.textContent ?? ''));
  // The count is worked out a moment after each key, so "1 of N" can still be the count for the
  // first letters. Wait until it has stayed the same for half a second before reading it.
  await t.page.waitForFunction(
    () => {
      const now = document.querySelector('.find-count')?.textContent ?? '';
      const w = globalThis;
      if (w.__findSeen !== now) {
        w.__findSeen = now;
        w.__findSince = performance.now();
      }
      return /^1 of \d+$/.test(now) && performance.now() - w.__findSince > 500;
    },
    { timeout: 8000, polling: 50 },
  );
  const total = Number((await t.text('.find-count')).split(' of ')[1]);
  // On the page: the code in the reply. Folded into the turn's work line: the thinking and the grep step.
  const onPage = await t.page.evaluate(() => globalThis.CSS.highlights.get('oh-find').size);
  assert.ok(onPage >= 1, `matches on the page are marked (${onPage})`);
  assert.ok(total > onPage, `matches inside closed steps are counted too (${total} > ${onPage})`);
  // Typing does not touch the messages: no <mark> elements, the text is as it was.
  assert.equal(await t.page.$$eval('.messages-list mark', (els) => els.length), 0);
  await t.shot('44-search');
  // The first stop is the closed work line: Enter opens it, and its steps are on the page.
  assert.ok(await t.page.$('.work-line.find-inside'), 'the search starts at the work line that holds matches');
  await t.page.keyboard.press('Enter');
  await t.page.waitForSelector('.work-line.open .step.reasoning');
  await sleep(700);
  const total2 = Number((await t.text('.find-count')).split(' of ')[1]);
  // A stop inside a closed step says so, and Enter opens the step; the count stays the same.
  assert.equal(await t.page.$eval('.step.reasoning', (el) => el.classList.contains('open')), false);
  for (let i = 0; i < 8 && !(await t.page.$('.find-open')); i++) {
    await t.page.keyboard.press('Enter');
    await sleep(80);
  }
  assert.match(await t.text('.find-open'), /open step/);
  assert.ok(await t.page.$('.step.find-inside'));
  await t.shot('45-search-step');
  const opened = await t.page.$$eval('.step.open', (els) => els.length);
  await t.page.keyboard.press('Enter');
  await t.page.waitForFunction((n) => document.querySelectorAll('.step.open').length === n + 1, {}, opened);
  await t.page.waitForFunction(() => !document.querySelector('.find-open'));
  assert.equal(Number((await t.text('.find-count')).split(' of ')[1]), total2);
  assert.equal(await t.page.evaluate(() => globalThis.CSS.highlights.get('oh-find-current').size), 1);
  // Shift+Enter goes back; nothing found says so.
  await t.page.keyboard.down('Shift');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.up('Shift');
  await t.page.$eval('.find-input', (el) => el.select());
  await t.page.type('.find-input', 'zzzz-not-there');
  await t.page.waitForFunction(() => document.querySelector('.find-count')?.textContent === 'No matches');
  // Escape closes the bar and removes the marks.
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.find-bar', { hidden: true, timeout: 2000 });
  assert.equal(await t.page.evaluate(() => globalThis.CSS.highlights.has('oh-find')), false);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('diagrams: a mermaid block is drawn, switches to its code, and falls back when it does not parse', async () => {
  const t = await open('dark', 420, 700);
  const reply = (text) => ({ ...conversation, messages: [conversation.messages[0], { ...conversation.messages[1], parts: [{ id: 'd1', type: 'text', text }] }] });
  const good = 'The flow:\n\n```mermaid\nflowchart TD\n  A[Request] --> B{Path is /healthz?}\n  B -- yes --> C[next]\n  B -- no --> D[verify and store]\n```\n\nDone.';
  await t.host({ type: 'state', state: reply(good) });
  // The bundle is not loaded until a diagram needs it; then the drawing replaces the code.
  await t.page.waitForSelector('.code[data-mermaid].previewing .diagram-host svg', { timeout: 20000 });
  assert.equal(await t.page.$eval('.code[data-mermaid] > pre', (el) => getComputedStyle(el).display), 'none');
  assert.match(await t.page.$eval('.diagram-host svg', (el) => el.textContent), /Request/);
  // Nothing from the diagram runs or links out.
  assert.equal(await t.page.$$eval('.diagram-host script, .diagram-host foreignObject, .diagram-host a', (els) => els.length), 0);
  assert.ok(await t.page.$eval('.diagram-host svg', (el) => el.getBoundingClientRect().width <= document.documentElement.clientWidth));
  await t.page.hover('.code[data-mermaid]');
  await sleep(200);
  await t.shot('46-diagram');
  // Code and back.
  await t.page.click('.code[data-mermaid] [data-action="preview"]');
  assert.equal(await t.page.$eval('.code[data-mermaid]', (el) => el.classList.contains('previewing')), false);
  assert.match(await t.text('.code[data-mermaid] code'), /flowchart TD/);
  assert.equal(await t.text('.code[data-mermaid] [data-action="preview"]'), 'Diagram');
  await t.page.click('.code[data-mermaid] [data-action="preview"]');
  await t.page.waitForSelector('.code[data-mermaid].previewing .diagram-host svg');

  // A block that is still being written stays code.
  await t.host({ type: 'state', state: { ...reply('```mermaid\nflowchart TD\n  A --> '), activity: 'busy' } });
  await sleep(300);
  assert.equal(await t.page.$('.diagram-host svg'), null);

  // Source that is not a diagram: the code is shown, with a line saying why.
  await t.host({ type: 'state', state: reply('```mermaid\nthis is <b>not</b> a diagram ((\n```') });
  await t.page.waitForSelector('.code[data-mermaid].diagram-failed', { timeout: 10000 });
  assert.equal(await t.page.$eval('.code[data-mermaid]', (el) => el.classList.contains('previewing')), false);
  assert.equal(await t.page.$$eval('body > [id^="doh-mermaid"], body > [id^="oh-mermaid"]', (els) => els.length), 0);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();

  const light = await open('light', 420, 560);
  await light.host({ type: 'state', state: reply(good) });
  await light.page.waitForSelector('.code[data-mermaid].previewing .diagram-host svg', { timeout: 20000 });
  await light.shot('47-diagram-light');
  await light.page.close();
});

await test('turns: one footer per turn, the work of a finished turn in one line, agents named by their task', async () => {
  const t = await open('dark', 560, 900);
  const now = Date.now();
  // While the turn runs: every step shows, the agents carry their task, and nothing has a footer.
  await t.host({ type: 'state', state: turnState(now, true) });
  await t.page.waitForSelector('[data-message-id="t6"] .md');
  assert.equal(await t.page.$$eval('.msg-foot', (els) => els.length), 0, 'no footer while the turn runs');
  assert.equal(await t.page.$('.work-line'), null);
  assert.deepEqual(await t.page.$$eval('.agent-step', (els) => els.map((e) => `${e.querySelector('.step-label').textContent}: ${e.querySelector('.step-title').textContent}`)), ['Agent: Market adoption and sales', 'Agent: Hydrogen driving costs', 'Agent: Lifecycle emissions', 'Agent: Compile the report']);
  assert.equal(await t.page.$$eval('.step-label', (els) => els.filter((e) => /subagent|^task$/i.test(e.textContent)).length), 0, 'no line is called after the tool that started the agent');
  // The replies of the turn stand together, without the gap that separates messages.
  const gaps = await t.page.$$eval('.turn > .msg', (els) => els.slice(1).map((e, i) => Math.round(e.getBoundingClientRect().top - els[i].getBoundingClientRect().bottom)));
  assert.ok(gaps.every((g) => g <= 4), `replies of one turn are not spaced apart (${gaps})`);
  await t.shot('70-turn-running');

  // The turn ends: its work folds into one line, the answer stays, and there is one footer.
  const answer = await t.page.$('[data-message-id="t6"]');
  await t.host({ type: 'state', state: turnState(now, false) });
  await t.page.waitForSelector('.work-line');
  assert.ok(await answer.evaluate((el) => el.isConnected), 'the answer keeps its element when the work folds');
  assert.equal(await t.text('.work-line .step-label'), 'Worked for 3m 41s');
  assert.equal(await t.text('.work-line > .step-main > .step-head > .step-title'), '· 4 agents, 2 commands, 1 search, 1 tool call');
  assert.equal(await t.page.$$eval('.step.tool', (els) => els.length), 0);
  assert.equal(await t.page.$$eval('.msg-foot', (els) => els.length), 1);
  assert.equal(await t.page.$$eval('[data-message-id="t6"] .msg-foot .msg-action', (els) => els.length), 5);
  assert.deepEqual(await t.page.$$eval('.msg.assistant', (els) => els.map((e) => e.dataset.messageId)), ['t6']);
  assert.match(await t.text('[data-message-id="t6"] .md'), /^Hydrogen cars in numbers/);
  // The details add up every model call of the turn.
  assert.equal(await t.text('.reply-info-card .meta'), '5.4k in67k cached1.1k out6 calls$0.12');
  // Copy takes the answer, not the notes written on the way.
  await t.clearPosted();
  await t.page.click('.copy-reply');
  const copied = (await t.posted('copy'))[0].text;
  assert.ok(copied.startsWith('### Hydrogen cars in numbers') && !copied.includes('I am researching'), copied);
  await t.shot('71-turn-folded');

  // Opened: the steps as they were, the notes in between, quieter.
  await t.page.click('.work-line > .step-main > .step-head');
  await t.page.waitForSelector('.work-body .agent-step');
  assert.deepEqual(await t.page.$$eval('.work-body > .steps > .step, .work-body > .md', (els) => els.map((e) => (e.classList.contains('md') ? 'note' : e.querySelector('.step-label')?.textContent))), ['Skill', 'Ran a command', 'Searched', 'Ran a command', 'note', 'Agent', 'Agent', 'Agent', 'note', 'Agent']);
  const colors = await t.page.evaluate(() => [getComputedStyle(document.querySelector('.work-body > .md p')).color, getComputedStyle(document.querySelector('[data-message-id="t6"] > .md p')).color]);
  assert.notEqual(colors[0], colors[1], 'a note is quieter than the answer');
  assert.ok(await t.page.$eval('.work-line', (el) => el.querySelector('.step-title') && getComputedStyle(el.querySelector('.step-title')).display !== 'none'), 'the summary stays while the line is open');

  // An agent opened: its report as text, eight lines of it, with the prompt and the rest on request.
  await t.page.$$eval('.agent-step > .step-main > .step-head', (els) => els[1].click());
  await t.page.waitForSelector('.agent-step.open .agent-result');
  assert.equal(await t.page.$('.agent-step.open .fold-label'), null, 'no Input / Output boxes');
  assert.ok(await t.page.$('.agent-step.open .agent-result strong'), 'the report is drawn as Markdown');
  assert.equal(await t.text('.agent-step.open .agent-step-links .more'), '11 more lines');
  assert.deepEqual(await t.page.$$eval('.agent-step.open .agent-step-links .link-btn', (els) => els.map((e) => e.textContent)), ['Show prompt', 'Open transcript', '11 more lines']);
  await t.shot('72-turn-open-agent');
  await t.page.click('.agent-step.open .agent-step-links .link-btn');
  assert.match(await t.text('.agent-step.open .tool-io'), /^Research hydrogen driving costs\. Objective/);
  await t.page.click('.agent-step.open .agent-step-links .more');
  await t.page.waitForFunction(() => !document.querySelector('.agent-step.open .agent-step-links .more'));
  assert.match(await t.text('.agent-step.open .agent-result'), /Source note 14/);
  // Its transcript opens in the agent map.
  await t.page.$$eval('.agent-step.open .agent-step-links .link-btn', (els) => els.find((e) => e.textContent === 'Open transcript').click());
  await t.page.waitForSelector('.sheet .agent-read-steps');
  assert.match(await t.text('.sheet'), /Hydrogen driving costs/);
  await t.page.keyboard.press('Escape');

  // A long output shows ten lines and says how many more there are.
  await t.page.click('.work-body .step.k-run > .step-main > .step-head');
  await t.page.waitForSelector('.work-body .io-box .step-more');
  assert.equal(await t.page.$eval('.work-body .io-row:last-child .tool-io', (el) => el.textContent.split('\n').length), 10);
  assert.deepEqual(await t.page.$$eval('.work-body .io-box .step-more', (els) => els.map((e) => e.textContent.trim())), ['141 more lines', 'Open in editor']);
  await t.shot('73-turn-long-output');

  // A short turn is not folded: two steps and an answer stay as they are, with one footer.
  const s = turnState(now, false);
  await t.host({ type: 'state', state: { ...s, messages: [s.messages[0], s.messages[2], s.messages[6]] } });
  await t.page.waitForFunction(() => !document.querySelector('.work-line'));
  assert.equal(await t.page.$$eval('.step.tool, .step-group', (els) => els.length), 2);
  assert.equal(await t.page.$$eval('.msg-foot', (els) => els.length), 1);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('bookmarks: bookmark a reply, list the bookmarks and go to one', async () => {
  const t = await open('dark', 420, 700);
  await t.host({ type: 'state', state: conversation });
  await t.page.waitForSelector('.msg.assistant .msg-action.bookmark');
  // Replies only, and no count in the menu while nothing is bookmarked.
  assert.equal(await t.page.$$eval('.msg.user .bookmark', (els) => els.length), 0);
  await slashMenu(t);
  assert.equal(await t.page.$('.cmd-menu [data-row="bookmarks"] .cmd-value-text'), null);
  await t.page.keyboard.press('Escape');
  await t.clearPosted();
  await t.page.click('.msg.assistant .msg-action.bookmark');
  assert.deepEqual(await t.posted('bookmark'), [{ type: 'bookmark', messageId: 'm2', on: true }]);
  // The host answers with the session's bookmarks: the action shows it.
  await t.host({ type: 'patch', patch: { bookmarks: ['m2'] } });
  await t.page.waitForSelector('.msg-action.bookmark.on');
  assert.equal(await t.page.$eval('.msg-action.bookmark', (el) => el.getAttribute('data-tip')), 'Remove the bookmark');
  await t.page.hover('.msg.assistant .md');
  await t.shot('48-bookmarked');
  // "Bookmarks" in the "/" menu says how many there are and runs /bookmarks; the host opens the list.
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu [data-row="bookmarks"] .cmd-value-text'), '1');
  await t.clearPosted();
  await menuRow(t, 'bookmarks');
  assert.deepEqual(await t.posted('send'), [{ type: 'send', text: '/bookmarks' }]);
  await showPanel(t, 'bookmarks');
  await t.page.waitForSelector('.sheet .bookmark-row');
  assert.match(await t.text('.bookmark-row .row-title'), /The middleware re-validates the token/);
  await t.shot('49-bookmarks-panel');
  // Picking one closes the list and goes to the reply.
  await t.page.click('.bookmark-row .row-main');
  await t.page.waitForSelector('.sheet', { hidden: true, timeout: 2000 });
  await t.page.waitForSelector('.msg.assistant.bookmark-flash');
  // /bookmarks (the host opens the panel); removing from the list posts the removal.
  await t.host({ type: 'patch', patch: { panel: { name: 'bookmarks', nonce: 99 } } });
  await t.page.waitForSelector('.sheet .bookmark-row');
  await t.clearPosted();
  await t.page.click('.bookmark-row .icon-btn');
  assert.deepEqual(await t.posted('bookmark'), [{ type: 'bookmark', messageId: 'm2', on: false }]);
  await t.host({ type: 'patch', patch: { bookmarks: [] } });
  await t.page.waitForSelector('.sheet .empty-note');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('! commands: shell mode, the card, Send to agent, history', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, folder: '/work/billing-service' } });
  await t.page.click('.input-box textarea');
  await t.page.keyboard.type('!git status');
  await t.page.waitForSelector('.input-box.shell-mode .shell-hint');
  assert.match(await t.text('.shell-hint'), /Runs in billing-service · not sent to the model/);
  // A message that starts with \! is not a command.
  await t.page.$eval('.input-box textarea', (el) => (el.value = ''));
  await t.page.keyboard.type('x');
  await t.page.keyboard.press('Backspace');
  await t.page.keyboard.type('\\!important');
  assert.equal(await t.page.$('.input-box.shell-mode'), null);
  // The card of a long failing run: folded output, the error highlighted, the token estimate on the button.
  const now = Date.now();
  const run = {
    id: 'local_shell_1',
    command: 'npm test',
    cwd: '/work/billing-service',
    status: 'failed',
    exitCode: 1,
    startedAt: now - 38_000,
    endedAt: now,
    lines: 4812,
    logPath: '/work/billing-service/.openhub/shell/npm-test-20261216-210905.log',
    tokens: 912,
    preview: [
      { text: '✓ invoices/vat.test.ts (17)', kind: 'line' },
      { text: '… same line ×212', kind: 'fold' },
      { text: '✗ refunds/partial.test.ts › rounds to cents', kind: 'error' },
      { text: '  Expected 10.05, received 10.049999', kind: 'line' },
      { text: '… 4,790 lines', kind: 'fold' },
      { text: 'Tests  1 failed | 40 passed (41)', kind: 'error' },
    ],
  };
  const card = { id: run.id, sessionId: 's1', role: 'assistant', createdAt: now, parts: [], shell: run };
  const earlier = { ...card, id: 'local_shell_0', createdAt: now - 60_000, shell: { ...run, id: 'local_shell_0', command: 'git status', status: 'done', exitCode: 0, startedAt: now - 60_120, endedAt: now - 60_000, lines: 1, preview: [{ text: 'On branch main', kind: 'line' }], tokens: 40, logPath: undefined } };
  await t.host({ type: 'patch', patch: { messages: [...conversation.messages, earlier, card] } });
  await t.page.waitForSelector('.shell-card.failed');
  assert.match(await t.text('.shell-card.failed .shell-status'), /exit 1 · 38s · 4,812 lines/);
  assert.equal(await t.text('.shell-card.failed .shell-line.error'), '✗ refunds/partial.test.ts › rounds to cents Quote');
  assert.match(await t.text('.shell-card.failed .btn.primary'), /Send to agent · ~912 tokens/);
  await t.page.$eval('.input-box textarea', (el) => (el.value = ''));
  await t.page.keyboard.type('x');
  await t.page.keyboard.press('Backspace');
  await t.shot('80-shell-card');
  await t.clearPosted();
  await t.page.click('.shell-card.failed .btn.primary');
  assert.deepEqual(await t.posted('shellSend'), [{ type: 'shellSend', id: 'local_shell_1' }]);
  await t.page.click('.shell-card.failed .btn.quiet');
  assert.deepEqual(await t.posted('shellLog'), [{ type: 'shellLog', id: 'local_shell_1' }]);
  // Quote on an error line puts it over the message box.
  await t.page.hover('.shell-card.failed .shell-line.error');
  await t.page.click('.shell-card.failed .shell-line.error .shell-quote');
  await t.page.waitForSelector('.quote-chip');
  assert.match(await t.text('.quote-chip'), /npm test: ✗ refunds/);
  await t.shot('80b-quote-chip');
  await t.page.click('.quote-chip .chip-x');
  // Up arrow in the empty box brings back the commands, newest first.
  await t.page.click('.input-box textarea');
  await t.page.keyboard.press('ArrowUp');
  assert.equal(await t.page.$eval('.input-box textarea', (el) => el.value), '!npm test');
  await t.page.keyboard.press('ArrowUp');
  assert.equal(await t.page.$eval('.input-box textarea', (el) => el.value), '!git status');
  await t.page.keyboard.press('ArrowDown');
  await t.page.keyboard.press('ArrowDown');
  assert.equal(await t.page.$eval('.input-box textarea', (el) => el.value), '');
  // A running command has Stop.
  await t.host({ type: 'patch', patch: { messages: [...conversation.messages, { ...card, shell: { ...run, status: 'running', endedAt: undefined, exitCode: undefined } }] } });
  await t.clearPosted();
  await t.page.click('.shell-card.running .btn');
  assert.deepEqual(await t.posted('shellStop'), [{ type: 'shellStop', id: 'local_shell_1' }]);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('Quote and Side question: reply actions, the selection bar and the sheet', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, engine: 'codex' } });
  await t.page.hover('.msg.assistant .md');
  await t.page.waitForSelector('.msg.assistant .msg-action.quote-reply');
  await t.page.click('.msg.assistant .msg-action.quote-reply');
  await t.page.waitForSelector('.quote-chip');
  // The quote goes first in the message, as a "> " block.
  await t.page.click('.input-box textarea');
  await t.page.keyboard.type('Why that order?');
  await t.clearPosted();
  await t.page.keyboard.press('Enter');
  const [sent] = await t.posted('send');
  assert.match(sent.text, /^> The middleware re-validates the token/);
  assert.match(sent.text, /\n\nWhy that order\?$/);
  assert.equal(await t.page.$('.quote-chip'), null);
  // Selecting text in a reply offers Quote and Side question.
  await t.page.evaluate(() => {
    const p = document.querySelector('.msg.assistant .md p');
    const range = document.createRange();
    range.setStart(p.firstChild, 4);
    range.setEnd(p.firstChild, 20);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await t.page.waitForSelector('.selection-bar');
  await t.shot('81-selection-bar');
  await t.page.click('.selection-bar button:last-child');
  await t.page.waitForSelector('.aside-sheet');
  assert.match(await t.text('.aside-sheet .aside-quote'), /middleware re-v/);
  await t.clearPosted();
  await t.page.type('.aside-box textarea', 'What does re-validate mean here?');
  await t.page.keyboard.press('Enter');
  const [asked] = await t.posted('aside');
  assert.equal(asked.text, 'What does re-validate mean here?');
  assert.match(asked.quote, /middleware re-v/);
  await t.page.waitForSelector('.aside-wait');
  // The answer, with the cost note for an engine that resends the chat.
  await t.host({ type: 'asideAnswer', requestId: asked.requestId, text: 'It checks the **signature** again on each request.', model: 'GPT-5.2', cost: 0.05, tokens: 18000, branched: false });
  await t.page.waitForSelector('.aside-answer strong');
  assert.match(await t.text('.aside-meta'), /GPT-5.2 · read the session, changed nothing · \$0\.05/);
  assert.match(await t.text('.aside-cost'), /^Codex \(ChatGPT\) can't branch a session/);
  await t.shot('82-side-question');
  // Add to chat quotes the question and answer over the message box, and closes the sheet.
  await t.page.click('.aside-actions .btn:first-child');
  await t.page.waitForSelector('.aside-sheet', { hidden: true, timeout: 2000 });
  assert.match(await t.text('.quote-chip'), /Side question: What does re-validate mean here\?/);
  // Esc closes the sheet and stops a question still on its way.
  await t.page.click('.msg.assistant .msg-action.aside-reply');
  await t.page.waitForSelector('.aside-sheet');
  await t.page.type('.aside-box textarea', 'and then?');
  await t.page.keyboard.press('Enter');
  const asks = await t.posted('aside');
  await t.clearPosted();
  await t.page.keyboard.press('Escape');
  await t.page.waitForSelector('.aside-sheet', { hidden: true, timeout: 2000 });
  assert.deepEqual(await t.posted('asideStop'), [{ type: 'asideStop', requestId: asks[asks.length - 1].requestId }]);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('Keep computer awake: the "/" menu and the header chip', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation } });
  await slashMenu(t);
  assert.equal(await t.text('.cmd-menu [data-row="awake"] .cmd-value-text'), 'While agents run');
  await t.page.click('.cmd-menu [data-row="awake"]');
  await t.page.waitForSelector('.cmd-menu [data-row="awake-never"]');
  await t.shot('83-keep-awake-menu');
  await t.clearPosted();
  await t.page.click('.cmd-menu [data-row="awake-always"]');
  await t.page.click('.cmd-menu [data-row="awake-hours"]');
  await t.page.click('.cmd-menu [data-row="awake-screen"]');
  assert.deepEqual(await t.posted('setKeepAwake'), [
    { type: 'setKeepAwake', mode: 'always' },
    { type: 'setKeepAwake', hours: 8 },
    { type: 'setKeepAwake', screen: true },
  ]);
  await t.page.keyboard.press('Escape');
  assert.equal(await t.page.$('.awake-chip'), null);
  await t.host({ type: 'patch', patch: { activity: 'busy', keepAwake: { mode: 'agents', hours: 3, screen: false, holding: true } } });
  await t.page.waitForSelector('.awake-chip:not(.off)');
  assert.equal(await t.text('.awake-chip'), 'Awake');
  await t.shot('84-awake-chip');
  await t.host({ type: 'patch', patch: { keepAwake: { mode: 'agents', hours: 3, screen: false, holding: false, note: 'On battery, so the computer may sleep. Plug it in to keep it awake.' } } });
  await t.page.waitForSelector('.awake-chip.off');
  assert.equal(await t.page.$eval('.awake-chip', (el) => el.getAttribute('title')), 'On battery, so the computer may sleep. Plug it in to keep it awake.');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('review changes: the card under a turn, folded to one line, Keep / Undo / Review, the session sheet', async () => {
  const t = await open();
  const now = Date.now();
  const files = [
    { path: 'src/invoices/vat.ts', status: 'M', added: 18, removed: 4 },
    { path: 'src/refunds/refund.ts', status: 'M', added: 6, removed: 3 },
    { path: 'test/refunds/rounding.test.ts', status: 'A', added: 18, removed: 0 },
  ];
  const state = turnState(now);
  const changes = { turns: [{ turnId: 't0', files, review: {}, at: now }], session: files.map((f) => ({ ...f, turns: ['t0'] })) };
  await t.host({ type: 'state', state: { ...state, changes } });
  await t.page.waitForSelector('.change-card');
  // Folded: one line with Keep all and Review, no files.
  assert.equal((await t.text('.change-head .change-title')).trim(), 'Changed 3 files');
  assert.equal((await t.text('.change-head .change-counts')).trim(), '+42 −7');
  assert.equal(await t.page.$eval('.change-toggle', (el) => el.getAttribute('aria-expanded')), 'false');
  assert.equal(await t.page.$('.change-card .change-row'), null);
  // The card is under the turn's answer.
  assert.ok(await t.page.$eval('.change-card', (el) => el.previousElementSibling?.classList.contains('turn')));
  await t.page.click('.change-toggle');
  await t.page.waitForSelector('.change-card .change-row');
  assert.deepEqual(await t.page.$$eval('.change-card .change-name', (els) => els.map((e) => e.textContent.trim())), ['vat.ts src/invoices', 'refund.ts src/refunds', 'rounding.test.ts test/refunds']);
  await sleep(550);
  await t.shot('85-changes-card');
  await t.clearPosted();
  await t.page.click('.change-card .change-row .change-open');
  await t.page.click('.change-card .change-row .change-keep');
  await t.page.click('.change-card .change-head .btn.primary');
  assert.deepEqual(await t.posted('reviewChanges'), [
    { type: 'reviewChanges', turnId: 't0', path: 'src/invoices/vat.ts' },
    { type: 'reviewChanges', turnId: 't0' },
  ]);
  assert.deepEqual(await t.posted('keepChanges'), [{ type: 'keepChanges', turnId: 't0', paths: ['src/invoices/vat.ts'] }]);
  // Undo all asks first, in the card's last row.
  await t.page.click('.change-card .change-undo-all');
  await t.page.waitForSelector('.change-card .change-foot.confirming');
  assert.equal(await t.text('.change-foot .change-foot-text'), 'Undo all 3 files? They go back as they were before this turn.');
  await sleep(550);
  await t.shot('86-changes-undo-all');
  await t.page.click('.change-foot .change-undo-yes');
  assert.deepEqual(await t.posted('undoChanges'), [{ type: 'undoChanges', turnId: 't0' }]);
  // The review marks show on the rows; the open file is marked too.
  await t.host({ type: 'patch', patch: { changes: { ...changes, turns: [{ ...changes.turns[0], review: { 'src/invoices/vat.ts': 'kept' } }], reviewing: { turnId: 't0', path: 'src/refunds/refund.ts', index: 1, total: 3 } } } });
  assert.equal(await t.text('.change-card .change-row:nth-child(1) .change-mark.kept'), 'kept');
  assert.equal(await t.text('.change-card .change-row:nth-child(2) .change-mark.open'), 'open');
  assert.match(await t.text('.change-head .change-left'), /· 2 to review/);

  // A newer turn with changes: it starts folded too, and the older card stays as the user left it.
  const more = [
    { id: 'u2', sessionId: 'ses_1', role: 'user', createdAt: now - 5_000, parts: [{ id: 'u2p', type: 'text', text: 'Also round per line.' }] },
    { id: 'r2', sessionId: 'ses_1', role: 'assistant', createdAt: now - 4_000, completedAt: now - 1_000, model: state.model, parts: [{ id: 'r2p', type: 'text', text: 'Done: VAT is rounded per invoice line now.' }] },
  ];
  const second = { turnId: 'u2', files: [{ path: 'src/invoices/vat.ts', status: 'M', added: 5, removed: 2 }], review: {}, at: now };
  await t.host({ type: 'patch', patch: { messages: [...state.messages, ...more], changes: { turns: [changes.turns[0], second], session: changes.session } } });
  await t.page.waitForFunction(() => document.querySelectorAll('.change-card').length === 2);
  assert.deepEqual(await t.page.$$eval('.change-toggle', (els) => els.map((e) => e.getAttribute('aria-expanded'))), ['true', 'false']);

  // The session sheet, from the "/" menu.
  await menuRow(t, 'changes');
  await t.page.waitForSelector('.sheet .change-list');
  assert.equal(await t.text('.sheet h2'), 'Session changes');
  assert.match(await t.text('.sheet .change-summary'), /3 files in 2 turns/);
  assert.match(await t.text('.sheet .change-row:nth-child(1) .row-sub'), /Turn 1/);
  await sleep(450);
  await t.shot('87-changes-sheet');
  await t.clearPosted();
  await t.page.click('.sheet .change-actions .btn.primary');
  assert.deepEqual(await t.posted('reviewChanges'), [{ type: 'reviewChanges', path: 'src/invoices/vat.ts' }]);
  await t.page.click('.sheet .segmented button:nth-child(2)');
  assert.match(await t.text('.sheet .change-summary'), /1 file in the last turn/);
  await t.clearPosted();
  await t.page.click('.sheet .change-actions .btn:nth-child(2)');
  assert.deepEqual(await t.posted('keepChanges'), [{ type: 'keepChanges', turnId: 'u2', paths: ['src/invoices/vat.ts'] }]);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('robustness: a restored draft, and prompts that stray keys cannot answer', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy' } });
  // After a reload the view asks for the draft it had; the host answers with the kept text.
  const [ask] = await t.posted('draftLoad');
  assert.ok(ask, 'the view asks for its draft once it has loaded');
  await t.host({ type: 'draft', key: ask.key, text: 'Also check the down migration works, and keep the seed data' });
  await t.page.waitForSelector('.draft-restored');
  assert.match(await t.text('.draft-restored'), /Draft restored from before the reload/);
  assert.equal(await t.page.$eval('textarea[aria-label="Message"]', (el) => el.value), 'Also check the down migration works, and keep the seed data');
  // A draft for another session is not put in this box.
  await t.host({ type: 'draft', key: 'other:ses_9', text: 'not this one' });
  assert.equal(await t.page.$eval('textarea[aria-label="Message"]', (el) => el.value), 'Also check the down migration works, and keep the seed data');

  // A permission prompt arrives while the user is typing: the keyboard stays in the message box.
  await t.page.focus('textarea[aria-label="Message"]');
  await t.host({ type: 'patch', patch: { permissions: [{ id: 'per_9', sessionId: 'ses_1', kind: 'bash', title: 'Run a command?', detail: 'npm run db:migrate -- --env test' }] } });
  await t.page.waitForSelector('.request');
  assert.equal(await t.page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Message');
  assert.match(await t.text('.request .btn.primary'), /Alt\+1/);
  await sleep(500);
  await t.shot('105-draft-restored-prompt');

  // Enter on a prompt button right after it appeared (a key meant for something else) does nothing.
  await t.clearPosted();
  await t.host({ type: 'patch', patch: { permissions: [{ id: 'per_10', sessionId: 'ses_1', kind: 'bash', title: 'Run a command?', detail: 'npm test' }] } });
  await t.page.focus('.request .btn.primary');
  await t.page.keyboard.press('Enter');
  await sleep(100);
  assert.deepEqual(await t.page.evaluate(() => window.__posted.filter((m) => m.type === 'permissionReply')), []);
  // Alt+2 answers it on purpose, and the keyboard goes back to the message box.
  await t.page.keyboard.down('Alt');
  await t.page.keyboard.press('Digit2');
  await t.page.keyboard.up('Alt');
  assert.deepEqual(await t.posted('permissionReply'), [{ type: 'permissionReply', requestId: 'per_10', reply: 'always' }]);
  assert.equal(await t.page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Message');

  // Typing saves the draft (after a short pause), and Clear empties the box and hides the note.
  await t.clearPosted();
  await t.page.type('textarea[aria-label="Message"]', '!');
  await sleep(600);
  const saved = await t.posted('draftSave');
  assert.equal(saved.at(-1).text, 'Also check the down migration works, and keep the seed data!');
  await t.page.click('.draft-restored .link-btn');
  assert.equal(await t.page.$('.draft-restored'), null);
  assert.equal(await t.page.$eval('textarea[aria-label="Message"]', (el) => el.value), '');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

/* -------------------------------------------------- worktrees and compare */

const wtNow = Date.now();
const worktree = { engine: 'opencode', sessionId: 'ses_wt', path: '/work/app.worktrees/refund-rounding', branch: 'openhub/refund-rounding', base: 'main', baseCommit: 'abc123', repo: '/work/app', createdAt: wtNow - 600_000, changes: { files: 3, added: 42, removed: 7 } };
const sonnet = { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' };
const gpt = { providerId: 'openai', modelId: 'gpt-5.6-terra' };
const question = 'Why does the refund total drift by a cent on some invoices?';
const answerA = 'Float math: `amount * RATE` is rounded per line, then summed. Round once at the end, in cents.\n\nThe drift comes from rounding **each line** before the sum. `vatFor()` returns `amount * RATE` as a float.\n\n```ts\nconst total = lines.map((l) => toCents(l.net)).reduce((s, c) => s + c, 0);\nreturn roundHalfUp(total * RATE);\n```\n\nAdd a test with three lines of 3.35: the old code gives 10.04, the new one 10.05.';
const answerB = 'Each line rounds with `toFixed(2)`, so 3 lines can be off by 1¢. Sum first, round once.\n\nFix it in `refund.ts`: sum the raw amounts first, then round the total once.\n\n```ts\nconst raw = lines.reduce((s, l) => s + l.net, 0);\nreturn Math.round(raw * RATE * 100) / 100;\n```\n\nFloats stay; that is fine below about 10 million.';
const compareRun = (patch = {}) => ({
  id: 'cmp_1', engine: 'opencode', sessionId: 'ses_1', turnId: 'q1', question, kind: 'answers', createdAt: wtNow - 20_000,
  sides: [
    { key: 'a', engine: 'claude-code', model: sonnet, name: 'Sonnet 5.5', mode: 'session', status: 'done', startedAt: wtNow - 20_000, endedAt: wtNow - 5_800, text: answerA, cost: 0.031, tokens: 3400, readFiles: 4 },
    { key: 'b', engine: 'codex', model: gpt, name: 'GPT-5.6 Terra', mode: 'copy', status: 'done', startedAt: wtNow - 20_000, endedAt: wtNow - 10_900, text: answerB, cost: 0.018, tokens: 2200, readFiles: 2, note: 'Answered from a copy of the conversation, sent as one request: it pays for reading the whole conversation again.' },
  ],
  ...patch,
});
const compareState = (runs, extra = {}) => ({
  ...base,
  sessionId: 'ses_1',
  sessions: [{ ...base.sessions[0], title: 'Refund rounding' }, ...base.sessions.slice(1)],
  worktrees: { available: true, list: [] },
  messages: [
    { id: 'q0', sessionId: 'ses_1', role: 'user', createdAt: wtNow - 90_000, parts: [{ id: 'q0p', type: 'text', text: 'Do both tests pass on the old branch?' }] },
    { id: 'r0', sessionId: 'ses_1', role: 'assistant', createdAt: wtNow - 89_000, completedAt: wtNow - 80_000, model: sonnet, parts: [{ id: 'r0p', type: 'text', text: '…both tests pass on the old branch.' }] },
    { id: 'q1', sessionId: 'ses_1', role: 'user', createdAt: wtNow - 20_000, parts: [{ id: 'q1p', type: 'text', text: question }] },
    { id: 'r1', sessionId: 'ses_1', role: 'assistant', createdAt: wtNow - 19_000, completedAt: wtNow - 5_800, model: sonnet, parts: [{ id: 'r1p', type: 'text', text: answerA }] },
  ],
  compare: { runs },
  ...extra,
});

await test('worktrees: the "+" menu, the branch chip, the done card and History', async () => {
  const t = await open();
  // Not a git repository: "+" starts a session at once, as before.
  await t.host({ type: 'state', state: base });
  await t.page.waitForSelector('.welcome');
  await t.page.click('.topbar [aria-label="New session"]');
  assert.deepEqual((await t.posted()).filter((m) => m.type === 'newSession' || m.type === 'worktreeNext'), [{ type: 'newSession' }]);
  assert.equal(await t.page.$('.new-menu'), null);
  // A repository: "+" opens a menu with "New session in a worktree".
  await t.host({ type: 'patch', patch: { worktrees: { available: true, list: [worktree] } } });
  await t.clearPosted();
  await t.page.click('.topbar [aria-label="New session"]');
  await t.page.waitForSelector('.new-menu');
  assert.deepEqual(await t.page.$$eval('.new-menu .menu-label', (els) => els.map((e) => e.textContent)), ['New session', 'New session in a worktree']);
  await t.page.hover('.new-menu .new-worktree');
  await t.shot('90-worktree-menu');
  await t.page.click('.new-menu .new-worktree');
  assert.deepEqual((await t.posted()).filter((m) => m.type === 'newSession' || m.type === 'worktreeNext'), [{ type: 'newSession' }, { type: 'worktreeNext', on: true }]);
  await t.host({ type: 'patch', patch: { worktrees: { available: true, list: [worktree], next: true } } });
  assert.match(await t.text('.branch-chip.next'), /new worktree/);
  await t.clearPosted();
  await t.page.click('.branch-chip.next .icon-btn');
  assert.deepEqual(await t.posted('worktreeNext'), [{ type: 'worktreeNext', on: false }]);

  // A worktree session that is done: the branch in the header, the card with its four ways out.
  const session = { id: 'ses_wt', engine: 'opencode', title: 'Refund rounding', createdAt: wtNow - 600_000, updatedAt: wtNow - 5_000 };
  await t.host({
    type: 'patch',
    patch: {
      sessions: [session, ...base.sessions],
      sessionId: 'ses_wt',
      worktrees: { available: true, list: [worktree] },
      messages: [
        { id: 'w1', sessionId: 'ses_wt', role: 'user', createdAt: wtNow - 300_000, parts: [{ id: 'w1p', type: 'text', text: 'Fix the refund rounding and add a test.' }] },
        { id: 'w2', sessionId: 'ses_wt', role: 'assistant', createdAt: wtNow - 299_000, completedAt: wtNow - 5_000, model: sonnet, parts: [{ id: 'w2p', type: 'text', text: 'Done: totals are summed in cents and rounded once. Added `rounding.test.ts` with the three-line case.' }] },
      ],
    },
  });
  await t.page.waitForSelector('.worktree-card');
  assert.equal(await t.text('.topbar .branch-chip .branch-name'), 'refund-rounding');
  assert.match(await t.text('.worktree-card .compare-title'), /^Refund rounding is done$/);
  assert.match(await t.text('.worktree-card .compare-head'), /\+42 −7\s*· 3 files/);
  assert.match(await t.text('.worktree-note'), /Worked in its own copy, \.\.\/app\.worktrees\/refund-rounding\. Your folder and branch are untouched\./);
  assert.deepEqual(await t.page.$$eval('.worktree-card .compare-actions .btn', (els) => els.map((e) => e.textContent.trim())), ['Merge into main', 'Open PR', 'Open folder', 'Review', 'Discard']);
  // The header is still the title, History and New session: the chip is not a button.
  assert.deepEqual(await t.page.$$eval('.topbar button', (els) => els.map((b) => b.getAttribute('aria-label') ?? b.className)), ['session-btn', 'History', 'New session']);
  await t.shot('91-worktree-done');
  await t.clearPosted();
  for (const i of [1, 2, 3, 4, 5]) await t.page.click(`.worktree-card .compare-actions .btn:nth-child(${i})`);
  assert.deepEqual(
    (await t.posted('worktreeAction')).map((m) => m.action),
    ['merge', 'pr', 'open', 'review', 'discard'],
  );
  // While the turn runs there is no card.
  await t.host({ type: 'patch', patch: { activity: 'busy' } });
  assert.equal(await t.page.$('.worktree-card'), null);
  await t.host({ type: 'patch', patch: { activity: 'idle' } });
  // History marks the session with its branch.
  await t.page.click('.history-btn');
  await t.page.waitForSelector('.sheet .branch-tag');
  assert.equal(await t.text('.sheet .branch-tag'), 'openhub/refund-rounding');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

/** A finished turn like the mock's: the agent fixed the rounding and left the CSV export alone. */
function refundState(now = Date.now()) {
  const model = { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' };
  const messages = [
    { id: 'fu1', sessionId: 'ses_1', role: 'user', createdAt: now - 120_000, parts: [{ id: 'fu1p', type: 'text', text: 'Fix the refund rounding and add a test.' }] },
    {
      id: 'fr1', sessionId: 'ses_1', role: 'assistant', createdAt: now - 118_000, completedAt: now - 6_000, model, calls: 3, usage: { input: 1400, output: 260, reasoning: 0, cacheRead: 8000, cacheWrite: 0, cost: 0 },
      parts: [
        { id: 'fr1a', type: 'tool', tool: 'edit', callId: 'e1', status: 'completed', title: 'src/refunds/refund.ts', input: { filePath: 'src/refunds/refund.ts' }, output: 'Edited.', startedAt: now - 110_000, endedAt: now - 109_000 },
        { id: 'fr1b', type: 'tool', tool: 'write', callId: 'e2', status: 'completed', title: 'test/refunds/rounding.test.ts', input: { filePath: 'test/refunds/rounding.test.ts' }, output: 'Written.', startedAt: now - 100_000, endedAt: now - 99_000 },
        { id: 'fr1c', type: 'tool', tool: 'bash', callId: 'e3', status: 'completed', title: 'npm test', input: { command: 'npm test' }, output: '42 passed', startedAt: now - 90_000, endedAt: now - 60_000 },
        { id: 'fr1d', type: 'text', text: "Fixed. Amounts are kept in cents and rounded once in `toCents()`. All 42 tests pass.\n\nI didn't touch the invoice export: it still rounds per line, so CSV totals can be off by a cent." },
      ],
    },
  ];
  return { ...base, sessionId: 'ses_1', sessions: [{ id: 'ses_1', title: 'Refund rounding', createdAt: now - 120_000, updatedAt: now - 6_000 }, ...base.sessions], model, activity: 'idle', messages };
}
const suggestion = { id: 'next_1', engine: 'opencode', sessionId: 'ses_1', afterId: 'fr1', text: 'Fix the same rounding in the CSV invoice export', source: 'request' };
const contextChips = [
  { id: 'c1', kind: 'selection', context: 'terminal', name: 'Terminal: npm run build', label: 'npm run build · exit 2 · 38 lines', mime: 'text/plain', text: 'The user ran `npm run build`…' },
  { id: 'c2', kind: 'selection', context: 'github', name: 'acme/shop#212', label: '#212 Refunds off by 1¢', mime: 'text/markdown', text: 'Issue acme/shop#212' },
  { id: 'c3', kind: 'file', context: 'pdf', name: 'VAT-rules-2026.pdf', label: 'VAT-rules-2026.pdf · 14 pages', mime: 'application/pdf', path: '/w/VAT-rules-2026.pdf', text: 'Text of the PDF' },
];

await test('more context: terminal, GitHub and PDF in the + menu, their chips, and a pasted GitHub link', async () => {
  for (const theme of ['dark', 'light']) {
    const t = await open(theme);
    const now = Date.now();
    const s = refundState(now);
    await t.host({ type: 'state', state: { ...s, messages: [s.messages[0], { ...s.messages[1], parts: [{ id: 'x', type: 'text', text: "Can you paste the error? I can't see your terminal." }] }] } });
    await t.page.waitForSelector('.input-box textarea');
    await t.page.click('.plus-btn');
    await t.page.waitForSelector('.plus-menu');
    const items = await t.page.$$eval('.plus-menu .menu-label', (els) => els.map((e) => e.textContent));
    assert.deepEqual(items.slice(-6), ['Terminal output', 'Terminal selection', 'Debug session', 'Failed tests', 'GitHub issue or PR', 'PDF']);
    assert.deepEqual(await t.page.$$eval('.plus-menu .menu-desc', (els) => els.map((e) => e.textContent).slice(-6)), ['Last command in the active terminal', 'What you selected there', 'Start debugging and pause first', 'None yet: run your tests in the terminal', 'Paste a link, or pick from this repo', 'Text and pages, up to 100 pages']);
    if (theme === 'dark') {
      await t.page.hover('.plus-menu .menu-item:nth-last-child(4)');
      await t.shot('100-context-menu');
    }
    await t.clearPosted();
    const clickItem = async (label) => {
      if (!(await t.page.$('.plus-menu'))) await t.page.click('.plus-btn');
      const buttons = await t.page.$$('.plus-menu .menu-item');
      for (const b of buttons) if ((await b.$eval('.menu-label', (e) => e.textContent)) === label) return b.click();
      throw new Error(`no ${label}`);
    };
    for (const label of ['Terminal output', 'Terminal selection', 'GitHub issue or PR', 'PDF']) await clickItem(label);
    assert.deepEqual(await t.posted('addContext'), [
      { type: 'addContext', kind: 'terminalOutput' },
      { type: 'addContext', kind: 'terminalSelection' },
      { type: 'addContext', kind: 'github' },
      { type: 'addContext', kind: 'pdf' },
    ]);
    assert.equal(await t.page.$('.plus-menu'), null);

    // The chips: an icon for where the text came from, the short label, a remove button.
    await t.host({ type: 'patch', patch: { attachments: contextChips } });
    await t.page.waitForSelector('.chip.context-chip.pdf');
    assert.deepEqual(await t.page.$$eval('.chips.attachments .chip', (els) => els.map((e) => e.textContent.trim())), ['npm run build · exit 2 · 38 lines', '#212 Refunds off by 1¢', 'VAT-rules-2026.pdf · 14 pages']);
    assert.deepEqual(await t.page.$$eval('.chips.attachments .chip', (els) => els.map((e) => e.className.split(' ').filter((c) => ['terminal', 'github', 'pdf'].includes(c))[0])), ['terminal', 'github', 'pdf']);
    await t.page.type('.input-box textarea', 'Here it is. Fix the build, keep it in line with the issue and the VAT rules.');
    await t.shot(theme === 'dark' ? '101-context-chips' : '104-context-chips-light');
    await t.clearPosted();
    await t.page.click('.chips.attachments .chip.github .chip-x');
    assert.deepEqual(await t.posted('removeAttachment'), [{ type: 'removeAttachment', id: 'c2' }]);

    // A pasted GitHub issue or PR link becomes a chip (the host reads it); other text is pasted as usual.
    await t.clearPosted();
    const paste = (text) =>
      t.page.evaluate((txt) => {
        const ta = document.querySelector('.input-box textarea');
        ta.focus();
        const data = new DataTransfer();
        data.setData('text/plain', txt);
        const ev = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
        ta.dispatchEvent(ev);
        return ev.defaultPrevented;
      }, text);
    assert.equal(await paste('https://github.com/acme/shop/issues/212'), true);
    assert.equal(await paste('see https://github.com/acme/shop/issues/212'), false);
    assert.equal(await paste('https://github.com/acme/shop/blob/main/a.ts'), false);
    assert.deepEqual(await t.posted('addContext'), [{ type: 'addContext', kind: 'github', url: 'https://github.com/acme/shop/issues/212' }]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  }
});

await test('suggested next: one card under the turn, its buttons, hidden while a turn runs or in another session', async () => {
  for (const theme of ['dark', 'light']) {
    const t = await open(theme);
    const s = refundState();
    await t.host({ type: 'state', state: { ...s, suggestion } });
    await t.page.waitForSelector('.next-card');
    assert.equal(await t.text('.next-head'), 'Suggested next');
    assert.equal(await t.text('.next-text'), 'Fix the same rounding in the CSV invoice export');
    assert.deepEqual(await t.page.$$eval('.next-actions button', (els) => els.map((b) => b.textContent.trim())), ['Start in new session', 'Here', 'Dismiss']);
    // Under the turn it came from, after its answer.
    assert.ok(await t.page.$eval('.next-card', (el) => !!el.previousElementSibling?.closest('.turn, .change-card, .change-fold') || el.previousElementSibling?.classList.contains('turn')));
    assert.equal(await t.page.$$eval('.next-card', (els) => els.length), 1);
    await t.page.evaluate(() => document.querySelector('.next-card').scrollIntoView({ block: 'end' }));
    await sleep(150);
    await t.shot(theme === 'dark' ? '102-suggested-next' : '103-suggested-next-light');
    await t.clearPosted();
    for (const b of await t.page.$$('.next-actions button')) await b.click();
    assert.deepEqual(await t.posted('suggestion'), [
      { type: 'suggestion', id: 'next_1', action: 'new' },
      { type: 'suggestion', id: 'next_1', action: 'here' },
      { type: 'suggestion', id: 'next_1', action: 'dismiss' },
    ]);
    // Never while a turn runs, and not in another session.
    await t.host({ type: 'patch', patch: { activity: 'busy' } });
    await t.page.waitForFunction(() => !document.querySelector('.next-card'));
    await t.host({ type: 'patch', patch: { activity: 'idle', suggestion: { ...suggestion, sessionId: 'ses_other' } } });
    await sleep(100);
    assert.equal(await t.page.$('.next-card'), null);
    await t.host({ type: 'patch', patch: { suggestion: null } });
    await sleep(50);
    assert.equal(await t.page.$('.next-card'), null);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  }
});

await test('compare: "Compare with…", the composer chip, the card with two answers, Keep and Ask both again', async () => {
  const t = await open();
  await t.host({ type: 'state', state: compareState([]) });
  await t.page.waitForSelector('.msg');
  await modelPopup(t);
  await t.clearPosted();
  await t.page.click('.model-pop .compare-row');
  assert.deepEqual(await t.posted('compareWith'), [{ type: 'compareWith' }]);
  await t.host({ type: 'patch', patch: { agent: 'plan', agents: [{ name: 'build' }, { name: 'plan' }], compare: { next: { engine: 'codex', model: gpt, name: 'GPT-5.6 Terra' }, runs: [] } } });
  assert.equal(await t.text('.model-chip .chip-name'), 'Sonnet vs GPT');
  assert.match(await t.text('.compare-tag'), /Compare once/);
  // A question being answered: the session's model streams in the chat, the second answers read-only.
  const running = compareRun({ turnId: undefined, sides: compareRun().sides.map((x) => (x.key === 'b' ? { ...x, status: 'running', endedAt: undefined, text: undefined, cost: undefined } : { ...x, status: 'running', endedAt: undefined })) });
  await t.host({ type: 'patch', patch: { compare: { runs: [running] } } });
  await t.page.waitForSelector('.compare-card');
  assert.match(await t.text('.compare-card [data-side="b"] .compare-text'), /Answering…/);
  assert.equal(await t.page.$('.compare-tag'), null);
  // Both done: the card sits under the turn.
  await t.host({ type: 'patch', patch: { compare: { runs: [compareRun({ diff: { status: 'done', summary: 'Both: rounding per line. Differ: where to fix it.', agree: 'rounding per line.', differ: 'where to fix it.' } })] } } });
  await t.page.waitForFunction(() => !document.querySelector('.compare-card .spinner'));
  assert.ok(await t.page.$eval('.compare-card', (el) => el.previousElementSibling?.classList.contains('turn')));
  assert.deepEqual(await t.page.$$eval('.compare-card .compare-name', (els) => els.map((e) => e.textContent)), ['Sonnet 5.5', 'GPT-5.6 Terra']);
  assert.equal(await t.text('.compare-card [data-side="a"] .compare-stats'), '14 s · $0.031');
  assert.equal(await t.text('.compare-card [data-side="b"] .compare-engine'), 'Codex (ChatGPT) · read-only copy');
  assert.match(await t.text('.compare-card .compare-diff'), /Both: rounding per line\. Differ: where to fix it\./);
  assert.deepEqual(await t.page.$$eval('.compare-card .compare-actions .btn', (els) => els.map((e) => e.textContent.trim())), ["Keep Sonnet's", "Keep GPT-5.6's", 'Ask both again']);
  await t.page.$eval('.compare-card', (el) => el.scrollIntoView({ block: 'end' }));
  await t.shot('92-compare-card');
  await t.clearPosted();
  await t.page.click('.compare-card .compare-sbs');
  await t.page.click('.compare-card .compare-actions .btn:nth-child(2)');
  await t.page.click('.compare-card .compare-actions .btn:nth-child(3)');
  assert.deepEqual(await t.posted('compareAction'), [
    { type: 'compareAction', runId: 'cmp_1', action: 'sideBySide' },
    { type: 'compareAction', runId: 'cmp_1', action: 'keep', side: 'b' },
    { type: 'compareAction', runId: 'cmp_1', action: 'again' },
  ]);
  // Kept: GPT's whole answer shows as the reply, the buttons go.
  await t.host({ type: 'patch', patch: { compare: { runs: [compareRun({ kept: 'b' })] } } });
  await t.page.waitForSelector('.compare-card.is-kept .compare-text.md pre');
  assert.equal(await t.page.$('.compare-card .compare-actions'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('compare: the side-by-side tab, Highlight differences, Continue with, Add a model', async () => {
  const t = await open('dark', 1200, 760, '&view=compare');
  await t.page.waitForSelector('.compare-tab.empty');
  await t.host({ type: 'compareTab', run: compareRun({ turnId: 'q1', sides: compareRun().sides.map((x) => (x.key === 'a' ? { ...x, mode: 'branched' } : x)) }) });
  await t.page.waitForSelector('.compare-col');
  assert.equal(await t.text('.compare-q-text'), question);
  assert.deepEqual(await t.page.$$eval('.compare-col .compare-name', (els) => els.map((e) => e.textContent)), ['Sonnet 5.5', 'GPT-5.6 Terra']);
  assert.match(await t.text('.compare-col[data-side="a"] .compare-stats'), /14 s · \$0\.031 · 3\.4k tokens/);
  assert.ok(await t.page.$('.compare-col[data-side="a"] .compare-col-body pre code'));
  assert.match(await t.text('.compare-status'), /Total \$0\.049.*Faster: GPT-5\.6 Terra · Cheaper: GPT-5\.6 Terra · Read more: Sonnet 5\.5/);
  await t.clearPosted();
  await t.page.click('.compare-tab-head .btn:nth-of-type(1)');
  assert.deepEqual(await t.posted('compareAction'), [{ type: 'compareAction', runId: 'cmp_1', action: 'diff' }]);
  // The host answers with the one-line summary; the tab marks what only one answer says.
  await t.host({ type: 'compareTab', run: compareRun({ diff: { status: 'done', summary: 'x', agree: 'rounding each line before the sum causes the cent.', differ: 'Sonnet keeps integer cents; GPT sums floats then rounds.', model: 'Claude Haiku 5.5', cost: 0.0009 } }) });
  await t.page.waitForSelector('.compare-diff.tab');
  assert.match(await t.text('.compare-diff.tab'), /Both: rounding each line.*Differ: Sonnet keeps integer cents/);
  await t.page.waitForSelector('.compare-col mark.compare-mark');
  await t.shot('93-compare-side-by-side');
  await t.clearPosted();
  await t.page.click('.compare-col[data-side="b"] .compare-col-foot .btn.primary');
  await t.page.click('.compare-col[data-side="a"] .compare-col-foot .btn.quiet');
  await t.page.click('.compare-tab-head .btn:nth-of-type(2)');
  assert.deepEqual(await t.posted('compareAction'), [
    { type: 'compareAction', runId: 'cmp_1', action: 'keep', side: 'b' },
    { type: 'compareAction', runId: 'cmp_1', action: 'copy', side: 'a' },
    { type: 'compareAction', runId: 'cmp_1', action: 'addModel' },
  ]);
  assert.equal(await t.page.$eval('.compare-col[data-side="b"] .compare-col-foot .btn.primary', (b) => b.textContent), 'Continue with GPT-5.6');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('compare: two agents that edit, each in its own worktree', async () => {
  const t = await open();
  const side = (key, name, engine, model, ms, cost, files, added, removed, branch) => ({ key, engine, model, name, mode: 'agent', status: 'done', startedAt: wtNow - ms, endedAt: wtNow, cost, files, added, removed, text: 'Summed in cents and rounded once; added a test.', sessionId: `ses_${key}`, worktree: { ...worktree, sessionId: `ses_${key}`, branch, path: `/work/app.worktrees/${branch.slice(8)}` } });
  const run = { id: 'cmp_2', engine: 'opencode', sessionId: 'ses_1', question: 'Fix the refund rounding and add a test.', kind: 'agents', createdAt: wtNow - 120_000, sides: [side('a', 'Sonnet 5.5', 'claude-code', sonnet, 112_000, 0.12, 3, 42, 7, 'openhub/fix-the-refund-sonnet'), side('b', 'GPT-5.6 Terra', 'codex', gpt, 70_000, 0.07, 2, 18, 6, 'openhub/fix-the-refund-gpt')] };
  await t.host({ type: 'state', state: { ...compareState([run]), messages: [], sessions: [{ ...base.sessions[0], title: 'Refund rounding' }] } });
  await t.page.waitForSelector('.compare-card.agents');
  assert.equal(await t.text('.compare-card.agents .compare-ask'), 'Fix the refund rounding and add a test.');
  assert.match(await t.text('.compare-card.agents .compare-head'), /Compared 2 agents\s*each in its own worktree/);
  assert.equal(await t.text('.compare-card [data-side="a"] .compare-stats'), '1m 52s · $0.120');
  assert.match(await t.text('.compare-card [data-side="a"] .compare-files'), /3 files\s*\+42 −7\s*Review changes/);
  assert.deepEqual(await t.page.$$eval('.compare-card.agents .compare-actions .btn', (els) => els.map((e) => e.textContent.trim())), ["Keep Sonnet's changes", "Keep GPT-5.6's", 'Discard both']);
  assert.match(await t.text('.topbar .branch-chip'), /2 worktrees/);
  await t.shot('94-compare-agents');
  await t.clearPosted();
  await t.page.click('.compare-card [data-side="b"] .compare-review');
  await t.page.click('.compare-card.agents .compare-actions .btn.primary');
  await t.page.click('.compare-card.agents .compare-actions .btn.quiet');
  assert.deepEqual(await t.posted('compareAction'), [
    { type: 'compareAction', runId: 'cmp_2', action: 'review', side: 'b' },
    { type: 'compareAction', runId: 'cmp_2', action: 'keep', side: 'a' },
    { type: 'compareAction', runId: 'cmp_2', action: 'discard' },
  ]);
  await t.host({ type: 'patch', patch: { compare: { runs: [{ ...run, kept: 'a' }] } } });
  assert.match(await t.text('.compare-card.agents .compare-foot'), /Kept Sonnet 5\.5's changes: merged into your folder/);
  assert.equal(await t.page.$('.topbar .branch-chip'), null);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

/** A plan Claude Code waits on, with two comments on it (the plan document and its card). */
const PLAN_TEXT = '# Plan: keep money in cents\n\n1. Add toCents() and roundHalfUp() in src/money.ts, with tests.\n2. Change vatFor() and total() to work in cents.\n3. Migrate the invoices table: amount REAL → amount_cents INTEGER.\n4. Update the refunds list to format cents for display.\n5. Run the full test suite and the e2e refunds flow.\n\nFiles: 6 · Risky: step 3 changes the database';
const planDoc = {
  engine: 'claude-code',
  sessionId: 'ses_1',
  sessionTitle: 'Refund rounding',
  source: 'Claude Code · Sonnet 5.5',
  text: PLAN_TEXT,
  status: 'waiting',
  requestId: 'pln_1',
  comments: [
    { id: 'c1', line: 4, quote: '2. Change vatFor() and total() to work in cents.', text: 'Keep the old function names, other modules import them.' },
    { id: 'c2', line: 5, quote: '3. Migrate the invoices table: amount REAL → amount_cents INTEGER.', text: 'No migration in this change. Convert at read time and leave a TODO.' },
  ],
  revision: 1,
};
const planState = { ...conversation, engine: 'claude-code', activity: 'busy', plan: planDoc, questions: [{ id: 'pln_1', sessionId: 'ses_1', questions: [], plan: { text: PLAN_TEXT } }] };

await test('plan document: numbered lines, comments, approve, send comments and edit as text', async () => {
  const t = await open('dark', 1200, 760, '&surface=plan');
  await t.host({ type: 'state', state: planState });
  await t.page.waitForSelector('.plan-doc .plan-row');
  assert.equal(await t.page.$('.composer'), null, 'the plan tab draws the plan only');
  assert.match(await t.text('.plan-name'), /plan\.md · Refund rounding/);
  assert.equal(await t.page.$$eval('.plan-row', (els) => els.length), 9);
  assert.equal(await t.text('.plan-count'), '2 comments');
  assert.deepEqual(await t.page.$$eval('.plan-row.commented', (els) => els.map((e) => e.dataset.line)), ['4', '5']);
  assert.deepEqual(await t.page.$$eval('.plan-comment .plan-comment-ref', (els) => els.map((e) => e.textContent)), ['line 4', 'line 5']);
  assert.match(await t.text('.plan-status'), /plan waiting for you/);
  await sleep(200);
  await t.shot('95-plan-document');

  // Click a number, Shift+click another: a comment on lines 6-7.
  await t.page.click('.plan-row[data-line="6"] .plan-num');
  await t.page.keyboard.down('Shift');
  await t.page.click('.plan-row[data-line="7"] .plan-num');
  await t.page.keyboard.up('Shift');
  await t.page.waitForSelector('.plan-comment.new textarea');
  assert.equal(await t.text('.plan-comment.new .plan-comment-ref'), 'lines 6-7');
  await t.page.type('.plan-comment.new textarea', 'Show cents with two decimals.');
  await sleep(150);
  await t.shot('96-plan-commenting');
  await t.page.keyboard.down('Control');
  await t.page.keyboard.press('Enter');
  await t.page.keyboard.up('Control');
  assert.deepEqual(await t.posted('planComment'), [{ type: 'planComment', line: 6, endLine: 7, text: 'Show cents with two decimals.' }]);
  assert.equal(await t.page.$('.plan-comment.new'), null);

  // Select text across lines and press Ctrl+Shift+M.
  await t.page.evaluate(() => {
    const a = document.querySelector('.plan-row[data-line="3"] .plan-line');
    const b = document.querySelector('.plan-row[data-line="4"] .plan-line');
    const r = document.createRange();
    r.setStart(a.firstChild, 0);
    r.setEnd(b.firstChild, 1);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(r);
  });
  await t.page.keyboard.down('Control');
  await t.page.keyboard.down('Shift');
  await t.page.keyboard.press('KeyM');
  await t.page.keyboard.up('Shift');
  await t.page.keyboard.up('Control');
  await t.page.waitForSelector('.plan-comment.new');
  assert.equal(await t.text('.plan-comment.new .plan-comment-ref'), 'lines 3-4');
  await t.page.keyboard.press('Escape');

  await t.clearPosted();
  await t.page.click('.plan-actions .btn.primary');
  assert.deepEqual(await t.posted('planApprove'), [{ type: 'planApprove' }]);
  await t.page.click('.plan-actions .btn:nth-of-type(2)');
  assert.deepEqual(await t.posted('planSendComments'), [{ type: 'planSendComments' }]);
  await t.page.click('.plan-comment .plan-comment-remove');
  assert.deepEqual(await t.posted('planCommentRemove'), [{ type: 'planCommentRemove', id: 'c1' }]);

  // Edit as text: the whole plan in a text box; Save sends the user's version.
  await t.page.click('.plan-actions .btn.quiet');
  await t.page.waitForSelector('.plan-editor');
  await t.page.$eval('.plan-editor', (el) => el.setSelectionRange(el.value.length, el.value.length));
  await t.page.type('.plan-editor', '\n6. Ship behind a flag.');
  await t.page.click('.plan-actions .btn.primary');
  const [edit] = await t.posted('planEdit');
  assert.equal(edit.text, `${PLAN_TEXT}\n6. Ship behind a flag.`);
  await t.host({ type: 'patch', patch: { plan: { ...planDoc, edited: edit.text } } });
  await t.page.waitForSelector('.plan-edited');
  assert.equal(await t.page.$$eval('.plan-row', (els) => els.length), 10);

  // Revising: no buttons, the status says so. No plan: an empty page that says why.
  await t.host({ type: 'patch', patch: { plan: { ...planDoc, status: 'revising' } } });
  assert.equal(await t.page.$('.plan-actions .btn'), null);
  assert.match(await t.text('.plan-status'), /revising/);
  await t.host({ type: 'patch', patch: { plan: null } });
  await t.page.waitForSelector('.plan-doc.empty');
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

await test('plan card in the chat: open the plan or approve it', async () => {
  const t = await open();
  await t.host({ type: 'state', state: planState });
  await t.page.waitForSelector('.plan-card');
  assert.equal(await t.text('.plan-card .request-title'), 'Plan waiting for you');
  assert.equal(await t.text('.plan-card-title'), 'Plan: keep money in cents');
  assert.match(await t.text('.plan-card-meta'), /9 lines · 2 comments/);
  // The plan's request is not drawn as a question as well.
  assert.equal(await t.page.$('.question-card'), null);
  assert.equal(await statusText(t), 'Plan waiting for you');
  await sleep(400);
  await t.shot('97-plan-card');
  await t.page.click('.plan-card .btn.primary');
  assert.deepEqual(await t.posted('planOpen'), [{ type: 'planOpen' }]);
  await t.page.click('.plan-card .request-actions .btn:nth-child(2)');
  assert.deepEqual(await t.posted('planApprove'), [{ type: 'planApprove' }]);
  await t.host({ type: 'patch', patch: { plan: { ...planDoc, status: 'revising', revision: 2 } } });
  assert.equal(await t.text('.plan-card .request-title'), 'The agent is revising the plan');
  await t.host({ type: 'patch', patch: { plan: { ...planDoc, status: 'approved' }, questions: [] } });
  await t.page.waitForFunction(() => !document.querySelector('.plan-card'));
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

/** An MCP server that asks for input (MCP elicitation), as the form card shows it. */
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

await test('MCP form: fields from the schema, checks before Send, Decline and Cancel', async () => {
  const t = await open();
  await t.host({ type: 'state', state: { ...conversation, activity: 'busy', questions: [jiraForm] } });
  await t.page.waitForSelector('.mcp-form');
  assert.match(await t.text('.mcp-form-title'), /jira needs a few details/);
  assert.equal(await t.text('.mcp-form-note'), 'Only what you type here goes to the jira server.');
  assert.equal(await statusText(t), 'The agent is waiting for the form above');
  assert.equal(await t.page.$eval('select#mcpf-frm_1-project', (e) => e.value), 'BILL');
  assert.deepEqual(await t.page.$$eval('.mcp-choice', (els) => els.map((e) => [e.textContent, e.getAttribute('aria-checked')])), [['Bug', 'true'], ['Task', 'false'], ['Story', 'false']]);
  assert.equal(await t.page.$eval('#mcpf-frm_1-reporter', (e) => e.type), 'email');
  assert.equal(await t.page.$eval('#mcpf-frm_1-assignMe', (e) => e.checked), true);
  await sleep(400);
  await t.shot('98-mcp-form');

  // Send with a missing email and too many points: nothing is sent, the fields say why.
  await t.page.type('#mcpf-frm_1-points', '20');
  await t.page.click('.mcp-form .btn.primary');
  assert.deepEqual(await t.posted('formReply'), []);
  assert.deepEqual(await t.page.$$eval('.mcp-error', (els) => els.map((e) => e.textContent)), ['Required.', 'At most 13.']);
  assert.equal(await t.text('.mcp-form-errors'), '2 fields need a fix');
  await sleep(200);
  await t.shot('99-mcp-form-error');

  await t.page.type('#mcpf-frm_1-reporter', 'not-an-email');
  await t.page.click('.mcp-form .btn.primary');
  assert.deepEqual(await t.page.$$eval('.mcp-error', (els) => els.map((e) => e.textContent)), ['Enter an email address, like name@example.com.', 'At most 13.']);
  const retype = async (sel, value) => {
    await t.page.focus(sel);
    await t.page.keyboard.down('Control');
    await t.page.keyboard.press('KeyA');
    await t.page.keyboard.up('Control');
    await t.page.keyboard.press('Backspace');
    await t.page.type(sel, value);
  };
  await retype('#mcpf-frm_1-reporter', 'ann@example.com');
  await retype('#mcpf-frm_1-points', '3');
  await t.page.click('.mcp-choice:nth-child(2)');
  await t.page.click('.mcp-form .btn.primary');
  assert.deepEqual(await t.posted('formReply'), [{ type: 'formReply', requestId: 'frm_1', action: 'accept', content: { project: 'BILL', type: 'task', summary: 'CSV export rounds per line (1¢ drift)', reporter: 'ann@example.com', points: 3, assignMe: true } }]);
  await t.clearPosted();
  await t.page.click('.mcp-form .request-actions .btn:nth-child(2)');
  assert.deepEqual(await t.posted('formReply'), [{ type: 'formReply', requestId: 'frm_1', action: 'decline' }]);
  await t.clearPosted();
  await t.page.click('.mcp-form .request-actions .btn.quiet');
  assert.deepEqual(await t.posted('formReply'), [{ type: 'formReply', requestId: 'frm_1', action: 'cancel' }]);
  assert.deepEqual(t.consoleErrors, []);
  await t.page.close();
});

// More tests live in test/ui/suites/*.mjs, one file per feature, so branches add files instead of
// editing this one. Each exports `default async function ({ test, open, ... })`.
const suitesDir = path.join(root, 'test', 'ui', 'suites');
if (existsSync(suitesDir)) {
  for (const f of readdirSync(suitesDir).filter((n) => n.endsWith('.mjs')).sort()) {
    const suite = await import(pathToFileURL(path.join(suitesDir, f)).href);
    await suite.default({ test, open, sleep, slashMenu, menuRow, modelPopup, assert, fixtures, outDir, origin, browser });
  }
}

await browser.close();
server.close();
console.log(results.join('\n'));
console.log(`\n${results.length - failed} passed, ${failed} failed. Screenshots: ${path.relative(root, outDir)}/`);
process.exit(failed ? 1 : 0);
