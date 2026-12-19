#!/usr/bin/env node
// How evenly does a streamed reply appear on screen, and what does it cost?
//
// Loads the real webview bundle in headless Chrome (like run.mjs), replays streams the way
// providers send them, and records every frame: how much text became visible, where the
// view was scrolled to, whether anything shrank. Prints one table; nothing is asserted.
//
//   npm run build && node test/ui/stream-bench.mjs
//   BENCH_ONLY=bursty node test/ui/stream-bench.mjs      one scenario
//   BENCH_ROOT=/path/to/another/checkout node ...        measure another build (it needs dist/)
//   BENCH_JSON=out.json node ...                         also write the numbers to a file
//   BENCH_TRACE=/tmp/trace node ...                      also save a Chrome trace per scenario (/tmp/trace-<name>.json)
//   BENCH_PROFILE=/tmp/prof node ...                     also save a JS CPU profile per scenario (open it in DevTools)
//   BENCH_REDUCED_MOTION=1 node ...                      with prefers-reduced-motion: reduce
//   BENCH_AVATAR=on node ...                             with Agent Smith on the message box (off by default)
//   BENCH_AVATAR=moves node ...                          ...and playing his moves one after another all through the stream
//
// The numbers come from software rendering in headless Chrome: compare runs with each other
// on the same machine, not with a real VS Code window.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { conversation } from './fixtures.mjs';

const root = path.resolve(process.env.BENCH_ROOT ?? path.resolve(import.meta.dirname, '../..'));
const chrome = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => p && existsSync(p));
if (!chrome) {
  console.error('Chrome not found. Set CHROME_BIN to run the streaming benchmark.');
  process.exit(1);
}
if (!existsSync(path.join(root, 'dist/webview.js'))) {
  console.error(`No dist/webview.js in ${root}. Run "npm run build" first.`);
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
// A port chosen by the OS: other test runs may be going on at the same time.
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// ---------------------------------------------------------------------------------------
// What is streamed

/** Deterministic random numbers, so two builds are fed exactly the same stream. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROSE = [
  'The middleware **re-validates the token** on every request, which is where the time goes. Caching the decoded claims on `req.auth` removes the repeated work, and the health check can skip validation altogether.',
  'There are two places to change. The first is the *verification call* itself; the second is the [router setup](src/server/router.ts), which mounts the middleware before the static routes, so even assets pay for it.',
  'After the change a warm request no longer touches the key store. That matters more than it looks: the key store client holds a **single connection**, so under load every request was queueing behind the one before it.',
  'One caveat: a cached claim is only as fresh as the request it belongs to. Do not move the cache to module scope, or a revoked token keeps working until the process restarts. See the [Express guide](https://expressjs.com/en/guide/using-middleware.html) for the order middleware runs in.',
];
const LIST = '1. Cache the decoded claims on `req.auth`\n2. Skip validation for `/healthz`\n3. Mount the middleware **after** the static routes\n4. Add a test that counts calls to `verify`';
const BULLETS = '- `verify` is called once per request, not once per middleware\n- the health check answers without a token\n- static assets are served before authentication\n- nothing is cached across requests';
const CODE = '```ts\nimport type { NextFunction, Request, Response } from \'express\';\nimport { verify } from \'./token\';\n\n/** Authenticate a request once and remember the claims on it. */\nexport function auth(req: Request, res: Response, next: NextFunction) {\n  if (req.path === \'/healthz\') return next();\n  try {\n    req.auth ??= verify(req.headers.authorization); // cached for this request\n    next();\n  } catch (err) {\n    res.status(401).json({ error: \'invalid token\', detail: String(err) });\n  }\n}\n```';
const CODE2 = '```bash\nnpm run bench -- --route /api/users --requests 1000\nnpm test -- auth\n```';
const TABLE = '| Route | Before | After | Change |\n|---|---|---|---|\n| /api/users | 41 ms | 12 ms | -71% |\n| /api/orders | 58 ms | 19 ms | -67% |\n| /healthz | 39 ms | 1 ms | -97% |\n| /static/app.js | 37 ms | 2 ms | -95% |';

/** A reply of about `sections` screens: prose, lists, code and tables, as a model writes them. */
function reply(sections) {
  const out = [];
  for (let i = 0; i < sections; i++) {
    out.push(`## Step ${i + 1}: ${['Find the cost', 'Cache the claims', 'Reorder the routes', 'Measure again'][i % 4]}`);
    out.push(PROSE[i % 4]);
    out.push([LIST, CODE, TABLE, BULLETS, CODE2][i % 5]);
    out.push(PROSE[(i + 2) % 4]);
  }
  return `${out.join('\n\n')}\n\nThat is everything; run the benchmark again to confirm.`;
}

/** Cut `text` into `[delayMs, chunk]` pairs: chunk sizes and pauses drawn from the given ranges. */
function chunked(text, seed, [minSize, maxSize], [minGap, maxGap]) {
  const rand = rng(seed);
  const out = [];
  for (let i = 0; i < text.length; ) {
    const size = Math.round(minSize + rand() * (maxSize - minSize));
    out.push([Math.round(minGap + rand() * (maxGap - minGap)), text.slice(i, i + size)]);
    i += size;
  }
  return out;
}

/** A conversation that already has `pairs` questions and answers, some with steps. */
function history(pairs) {
  const messages = [];
  for (let i = 0; i < pairs; i++) {
    messages.push({ id: `u${i}`, sessionId: 'ses_1', role: 'user', createdAt: 1000 + i * 10, parts: [{ id: `up${i}`, type: 'text', text: `Question ${i + 1}: what about the next part?` }] });
    const parts = [];
    if (i % 4 === 0) parts.push({ id: `at${i}`, type: 'tool', tool: 'read', callId: `c${i}`, status: 'completed', title: `src/file${i}.ts`, input: { filePath: `src/file${i}.ts` }, output: 'export const x = 1;' });
    parts.push({ id: `ap${i}`, type: 'text', text: `${PROSE[i % 4]}\n\n${i % 6 === 0 ? CODE : i % 6 === 3 ? TABLE : BULLETS}` });
    messages.push({ id: `a${i}`, sessionId: 'ses_1', role: 'assistant', createdAt: 1005 + i * 10, completedAt: 1006 + i * 10, parts });
  }
  return messages;
}

const SCENARIOS = [
  { name: 'tiny', what: 'tiny deltas: 2-6 characters every 10-30 ms', history: 2, text: reply(3), size: [2, 6], gap: [10, 30], seed: 11 },
  { name: 'bursty', what: 'bursty chunks: 150-600 characters every 300-900 ms', history: 2, text: reply(8), size: [150, 600], gap: [300, 900], seed: 22 },
  { name: 'long', what: 'long reply after 600 messages: 20-90 characters every 30-120 ms', history: 300, text: reply(16), size: [20, 90], gap: [30, 120], seed: 33 },
  // What watching costs by itself: subtract it from the CPU rows of the two long scenarios. Only with BENCH_ONLY=idle.
  { name: 'idle', what: 'nothing but one character after 16 s, after 600 messages', history: 300, text: 'run the benchmark again to confirm.', size: [99, 99], gap: [16000, 16000], seed: 55, optional: true },
  { name: 'long-bursty', what: 'the same long reply after 600 messages, in bursty chunks', history: 300, text: reply(16), size: [150, 600], gap: [300, 900], seed: 44 },
];

// ---------------------------------------------------------------------------------------
// Replaying one stream and watching the screen

/** Runs in the page. Feeds the stream as the host would and samples every animation frame. */
async function replay({ chunks, finalMessage }) {
  const live = () => document.querySelector('[data-message-id="live"]');
  const scroller = document.querySelector('.messages');
  const frames = []; // [time, visible characters, scrollTop, scrollHeight, raw markdown showing]
  const arrivals = []; // [time, characters received so far]
  let longTasks = 0;
  let longest = 0;
  const observer = new PerformanceObserver((l) => {
    for (const e of l.getEntries()) {
      longTasks++;
      longest = Math.max(longest, e.duration);
    }
  });
  observer.observe({ entryTypes: ['longtask'] });
  // Markdown syntax that is on screen as text although it will turn into formatting: `**`,
  // a table's delimiter row, a fence, the `](` of a link.
  const RAW = /\*\*|\|\s*:?-{3,}|```|\]\(/;
  let running = true;
  const sample = (t) => {
    if (!running) return;
    const md = live()?.querySelectorAll('.md') ?? [];
    let chars = 0;
    let raw = false;
    for (const el of md) {
      // Code is shown as written; only prose can show syntax that is about to disappear.
      const text = el.textContent;
      chars += text.length;
      if (!raw) for (const p of el.querySelectorAll('.mdb > p, .mdb > ul, .mdb > ol, .mdb > h1, .mdb > h2, .mdb > h3')) if (RAW.test(p.textContent)) raw = true;
    }
    frames.push([t, chars, scroller.scrollTop, scroller.scrollHeight, raw ? 1 : 0, scroller.clientHeight]);
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);

  // The controller queues stream events for up to 16 ms and posts them as one message.
  let pending = [];
  let timer;
  const flush = () => {
    timer = undefined;
    const events = pending;
    pending = [];
    if (events.length) window.__host(events.length === 1 ? { type: 'event', event: events[0] } : { type: 'events', events });
  };
  const emit = (event) => {
    pending.push(event);
    timer ??= setTimeout(flush, 16);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const start = performance.now();
  let received = 0;
  // Timers drift under load; keep to the schedule so both builds get the same stream.
  let due = start;
  for (const [delay, delta] of chunks) {
    due += delay;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    emit({ type: 'part.delta', sessionId: 'ses_1', messageId: 'live', partId: 'lp', delta });
    received += delta.length;
    arrivals.push([performance.now(), received]);
  }
  // The end of a turn: the finished message, then the session goes idle.
  clearTimeout(timer);
  flush();
  window.__host({ type: 'event', event: { type: 'message.updated', infoOnly: true, message: finalMessage } });
  window.__host({ type: 'patch', patch: { activity: 'idle' } });
  const ended = performance.now();
  // Wait until the screen has stopped changing.
  let stable = 0;
  let last = -1;
  while (stable < 30) {
    await sleep(20);
    const n = frames.length ? frames[frames.length - 1][1] : 0;
    stable = n === last ? stable + 1 : 0;
    last = n;
  }
  running = false;
  observer.disconnect();
  return { frames, arrivals, start, ended, longTasks, longest };
}

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);
const round = (n, d = 0) => Math.round(n * 10 ** d) / 10 ** d;

function analyse(run, sourceLength) {
  const { frames, arrivals, start, ended } = run;
  const finalChars = frames[frames.length - 1][1];
  const done = frames.find((f) => f[1] === finalChars)[0];
  const first = frames.find((f) => f[1] > frames[0][1])?.[0] ?? start;
  // Only the frames while text was appearing.
  const during = frames.filter((f) => f[0] >= first && f[0] <= done);
  const added = [];
  const intervals = [];
  const scrollSteps = [];
  let longestStill = 0;
  let stillSince = during[0]?.[0] ?? 0;
  let textShrank = 0;
  let heightShrank = 0;
  let scrolledBack = 0;
  let rawFrames = 0;
  let maxBehind = 0;
  for (let i = 1; i < during.length; i++) {
    const [t, chars, top, height, raw, client] = during[i];
    const [pt, pchars, ptop, pheight, , pclient] = during[i - 1];
    intervals.push(t - pt);
    const d = chars - pchars;
    if (d > 0) {
      added.push(d);
      longestStill = Math.max(longestStill, t - stillSince);
      stillSince = t;
    }
    if (d < 0) textShrank++;
    if (height < pheight - 0.5) heightShrank++;
    // By the lower edge of what is shown: the view itself changes height when the turn ends (the message box does).
    if (top + client < ptop + pclient - 0.5) scrolledBack++;
    if (top > ptop + 0.5) scrollSteps.push(top - ptop);
    if (raw) rawFrames++;
    maxBehind = Math.max(maxBehind, height - top - client);
  }
  // How evenly: characters that appeared in each 100 ms of the stream.
  const buckets = [];
  for (let t = first, i = 0; t < done; t += 100) {
    let from;
    let to;
    for (; i < during.length && during[i][0] < t + 100; i++) {
      from ??= i > 0 ? during[i - 1][1] : during[i][1];
      to = during[i][1];
    }
    buckets.push(from === undefined ? 0 : Math.max(0, to - from));
  }
  const mean = buckets.reduce((a, b) => a + b, 0) / Math.max(1, buckets.length);
  const sd = Math.sqrt(buckets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, buckets.length));
  // How far behind: for each frame, how long ago had the stream delivered as much (as a share
  // of the whole reply) as the screen shows now. Rendered text is shorter than its Markdown
  // source, so shares are compared, not character counts.
  let lagSum = 0;
  let lagMax = 0;
  let lagN = 0;
  let a = 0;
  for (const [t, chars] of during) {
    const share = chars / finalChars;
    while (a < arrivals.length - 1 && arrivals[a][1] / sourceLength <= share) a++;
    // arrivals[a] is the first chunk the screen has not finished showing.
    if (arrivals[a][1] / sourceLength <= share) continue;
    const lag = Math.max(0, t - arrivals[a][0]);
    lagSum += lag;
    lagMax = Math.max(lagMax, lag);
    lagN++;
  }
  const sortedAdded = [...added].sort((x, y) => x - y);
  const sortedIntervals = [...intervals].sort((x, y) => x - y);
  const sortedSteps = [...scrollSteps].sort((x, y) => x - y);
  return {
    'stream length (ms)': round(ended - start),
    'frames that added text': added.length,
    'chars per such frame: median': pct(sortedAdded, 50),
    'chars per such frame: p95': pct(sortedAdded, 95),
    'chars per such frame: max': sortedAdded[sortedAdded.length - 1] ?? 0,
    'longest time with no new text (ms)': round(longestStill),
    'unevenness (sd/mean of chars per 100 ms)': round(sd / (mean || 1), 2),
    '100 ms windows with no new text (%)': round((100 * buckets.filter((b) => b === 0).length) / Math.max(1, buckets.length)),
    'behind the stream: mean (ms)': round(lagN ? lagSum / lagN : 0),
    'behind the stream: max (ms)': round(lagMax),
    'all text shown after the stream ended (ms)': round(done - ended),
    'frames where shown text got shorter': textShrank,
    'frames where the list got shorter': heightShrank,
    'frames showing raw Markdown syntax': rawFrames,
    'scroll steps': scrollSteps.length,
    'scroll step: median (px)': round(pct(sortedSteps, 50), 1),
    'scroll step: max (px)': round(sortedSteps[sortedSteps.length - 1] ?? 0, 1),
    'frames where the view moved backwards': scrolledBack,
    'furthest from the end (px)': round(maxBehind, 1),
    'frame time: median (ms)': round(pct(sortedIntervals, 50), 1),
    'frame time: p95 (ms)': round(pct(sortedIntervals, 95), 1),
    'frame time: max (ms)': round(sortedIntervals[sortedIntervals.length - 1] ?? 0, 1),
    'long tasks (>50 ms)': run.longTasks,
    'longest task (ms)': round(run.longest),
  };
}

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--force-device-scale-factor=2'],
});
const browserCdp = await browser.target().createCDPSession();
/**
 * CPU used so far by the processes that draw the page, per process id, in ms:
 *  - `all`: every thread of the renderers and of the GPU process (raster and compositing included);
 *  - `main`: the renderers' main threads alone (Linux only: read from /proc).
 * This is CPU time, not elapsed time, so unlike the durations Chrome reports it does not grow
 * when the machine is busy with something else: these are the numbers to compare between runs.
 */
async function cpuNow() {
  const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo');
  const all = new Map();
  const main = new Map();
  for (const p of processInfo) {
    if (p.type !== 'renderer' && p.type !== 'GPU') continue;
    all.set(p.id, p.cpuTime * 1000);
    if (p.type !== 'renderer' || process.platform !== 'linux') continue;
    try {
      main.set(p.id, Number(readFileSync(`/proc/${p.id}/task/${p.id}/schedstat`, 'utf8').split(' ')[0]) / 1e6);
    } catch {
      /* the process has gone */
    }
  }
  return { all, main };
}
/** What was used between two readings. Processes come and go between pages, so count each by itself. */
const used = (before, after) => [...after].reduce((sum, [id, ms]) => sum + ms - (before.get(id) ?? 0), 0);

async function measure(scenario) {
  const page = await browser.newPage();
  await page.setViewport({ width: 420, height: 800, deviceScaleFactor: 2 });
  if (process.env.BENCH_REDUCED_MOTION) await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  const avatar = process.env.BENCH_AVATAR;
  // Catches the avatar's handle as its bundle mounts him, so the moves can be played on it.
  if (avatar) await page.evaluateOnNewDocument(() => {
    let real;
    Object.defineProperty(window, 'OkiAvatar', {
      configurable: true,
      get: () => real,
      set: (v) => {
        real = { ...v, mount: (...a) => (window.__avatar = v.mount(...a)) };
      },
    });
  });
  await page.goto(`${origin}/?theme=dark`);
  await page.waitForFunction(() => window.__posted.some((m) => m.type === 'ready'));
  const cdp = await page.createCDPSession();
  await cdp.send('Performance.enable');
  const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const liveMessage = { id: 'live', sessionId: 'ses_1', role: 'assistant', createdAt: 900_000, parts: [{ id: 'lp', type: 'text', text: '' }] };
  const ask = { id: 'ask', sessionId: 'ses_1', role: 'user', createdAt: 899_000, parts: [{ id: 'askp', type: 'text', text: 'Why is every request so slow after the auth change?' }] };
  await page.evaluate((state) => window.__host({ type: 'state', state }), { ...conversation, avatar: { enabled: !!avatar, style: 'buddy', moves: 'all' }, activity: 'busy', messages: [...history(scenario.history), ask, liveMessage] });
  await page.waitForSelector('[data-message-id="live"]');
  if (avatar) await page.waitForFunction(() => !!window.__avatar, { timeout: 20000 });
  if (avatar === 'moves') {
    // A move every 1.6 s, with three copies and the first aura level, for as long as the page lives.
    await page.evaluate(() => {
      const moves = ['powerUp', 'victory', 'bigDance', 'commit', 'launch', 'pratfall', 'halt', 'pocketKey', 'deepBreath', 'colourSweep', 'rewind', 'sweat', 'danceRobot', 'danceTwist', 'danceFloss'];
      let i = 0;
      window.__avatar.setClones(3);
      window.__avatar.setAura(1);
      window.setInterval(() => window.__avatar.play(moves[i++ % moves.length], { to: '#D97757' }), 1600);
    });
  }
  await new Promise((r) => setTimeout(r, 500));
  await cdp.send('HeapProfiler.collectGarbage');
  const before = await metrics();
  const cpuBefore = await cpuNow();
  const chunks = chunked(scenario.text, scenario.seed, scenario.size, scenario.gap);
  if (process.env.BENCH_PROFILE) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.start');
  }
  if (process.env.BENCH_TRACE) await page.tracing.start({ path: `${process.env.BENCH_TRACE}-${scenario.name}.json` });
  const run = await page.evaluate(replay, { chunks, finalMessage: { ...liveMessage, parts: [], completedAt: 901_000 } });
  if (process.env.BENCH_TRACE) await page.tracing.stop();
  if (process.env.BENCH_PROFILE) writeFileSync(`${process.env.BENCH_PROFILE}-${scenario.name}.cpuprofile`, JSON.stringify((await cdp.send('Profiler.stop')).profile));
  const after = await metrics();
  const cpuAfter = await cpuNow();
  await cdp.send('HeapProfiler.collectGarbage');
  const settled = await metrics();
  const shown = await page.$eval('[data-message-id="live"]', (el) => [...el.querySelectorAll('.md')].map((m) => m.textContent).join(''));
  const result = {
    ...analyse(run, scenario.text.length),
    'main thread CPU (ms)': process.platform === 'linux' ? round(used(cpuBefore.main, cpuAfter.main)) : 'n/a',
    'main thread busy, wall clock (ms)': round((after.TaskDuration - before.TaskDuration) * 1000),
    '  of which script (ms)': round((after.ScriptDuration - before.ScriptDuration) * 1000),
    '  of which layout (ms)': round((after.LayoutDuration - before.LayoutDuration) * 1000),
    '  of which style (ms)': round((after.RecalcStyleDuration - before.RecalcStyleDuration) * 1000),
    'renderer + GPU process CPU (ms)': round(used(cpuBefore.all, cpuAfter.all)),
    'JS heap after, collected (MB)': round(settled.JSHeapUsedSize / 1048576, 2),
    'JS heap growth (MB)': round((settled.JSHeapUsedSize - before.JSHeapUsedSize) / 1048576, 2),
    'DOM nodes after': settled.Nodes,
    'whole reply on screen': shown.includes('run the benchmark again to confirm.') ? 'yes' : 'NO',
    'page errors': errors.length,
  };
  await page.close();
  return result;
}

const only = process.env.BENCH_ONLY?.split(',');
const results = {};
for (const scenario of SCENARIOS) {
  if (only ? !only.includes(scenario.name) : scenario.optional) continue;
  console.error(`${scenario.name}: ${scenario.what} (${scenario.text.length} characters)…`);
  results[scenario.name] = await measure(scenario);
}
await browser.close();
server.close();

const names = Object.keys(results);
const rows = Object.keys(results[names[0]] ?? {});
const width = Math.max(...rows.map((r) => r.length));
console.log(`${''.padEnd(width)}  ${names.map((n) => n.padStart(12)).join('')}`);
for (const row of rows) console.log(`${row.padEnd(width)}  ${names.map((n) => String(results[n][row]).padStart(12)).join('')}`);
if (process.env.BENCH_JSON) writeFileSync(process.env.BENCH_JSON, JSON.stringify(results, null, 2));
