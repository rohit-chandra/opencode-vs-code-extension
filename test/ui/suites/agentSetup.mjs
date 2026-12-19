// Agent setup: skills and MCP servers from OpenHub's pinned catalog. The host's side is driven
// through `agentSetup` in the view state; what the webview asks for is read from the posted
// messages. Screenshots are prefixed `as-`.
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(import.meta.dirname, '../../..');
const catalog = JSON.parse(readFileSync(path.join(root, 'src/core/harnessCatalog.json'), 'utf8')).entries;

export default async function ({ test, open, sleep, slashMenu, assert, fixtures }) {
  const engines = [
    { engine: 'opencode', found: true, version: '1' },
    { engine: 'claude-code', found: true },
    { engine: 'codex', found: true },
    { engine: 'vscode-lm', found: true },
    { engine: 'direct', found: false },
  ];
  const base = (patch = {}) => ({ ...fixtures.base, newFeatures: ['agentSetup'], agentSetup: { ...fixtures.base.agentSetup, catalog, engines, tools: { node: true, git: true, python3: true, uv: false }, ...patch } });
  const actions = async (t) => (await t.posted('agentSetup')).map((m) => m.action);
  const openSheet = async (t, state, view = 'setup') => {
    await t.host({ type: 'state', state: { ...state, agentSetup: { ...state.agentSetup, open: { view, nonce: Date.now() } }, panel: { name: 'agentSetup', nonce: Date.now() } } });
    await t.page.waitForSelector('.sheet');
    // Let the sheet's slide-in finish, so screenshots show it, not the welcome screen through it.
    await sleep(400);
  };

  await test('agent setup: the welcome line offers it with NEW, Choose opens the sheet and clears the tag', async () => {
    const t = await open();
    await t.host({ type: 'state', state: base({ offer: true }) });
    await t.page.waitForSelector('.as-offer');
    assert.equal(await t.text('.as-offer .dict-offer-title'), 'Set up your agentsoptionalNEW');
    await t.shot('as-a-welcome-offer');
    await t.page.$$eval('.as-offer button', (els) => els.find((b) => b.textContent === 'Choose…').click());
    assert.deepEqual(await actions(t), [{ kind: 'open', view: 'setup' }]);
    assert.deepEqual((await t.posted('seenFeature')).map((m) => m.id), ['agentSetup']);
    await t.clearPosted();
    await t.page.$$eval('.as-offer button', (els) => els.find((b) => b.textContent === 'Not now').click());
    assert.deepEqual(await actions(t), [{ kind: 'offer', answer: 'later' }]);
    // Once seen, the tag is gone.
    await t.host({ type: 'patch', patch: { newFeatures: [] } });
    assert.equal(await t.text('.as-offer .dict-offer-title'), 'Set up your agentsoptional');
    await t.host({ type: 'patch', patch: { agentSetup: { ...base().agentSetup, offer: false } } });
    assert.equal(await t.page.$('.as-offer'), null);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('agent setup: the / menu has "Skills and MCP" under Customize with NEW until it is clicked', async () => {
    const t = await open();
    await t.host({ type: 'state', state: base() });
    await slashMenu(t);
    const row = '.cmd-menu [data-row="agentSetup"]';
    assert.equal(await t.page.$eval(row, (el) => el.querySelector('.cmd-label').textContent), 'Skills and MCPNEW');
    assert.equal(await t.page.$eval(row, (el) => el.querySelector('.cmd-hint').textContent), 'Set up your agents');
    await t.page.$eval(row, (el) => el.scrollIntoView({ block: 'center' }));
    await t.shot('as-j-menu-row');
    await t.page.click(row);
    assert.deepEqual((await t.posted('seenFeature')).map((m) => m.id), ['agentSetup']);
    assert.deepEqual(await actions(t), [{ kind: 'open', view: 'setup' }]);
    await t.host({ type: 'patch', patch: { newFeatures: [] } });
    await slashMenu(t);
    assert.equal(await t.page.$eval(row, (el) => el.querySelector('.cmd-label').textContent), 'Skills and MCP');
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  for (const [theme, width] of [
    ['dark', 400],
    ['light', 400],
    ['dark', 300],
    ['light', 300],
  ]) {
    await test(`agent setup: the setup sheet at ${width} px, ${theme}`, async () => {
      const t = await open(theme, width, 1400);
      await openSheet(t, base({ hasProject: true }));
      await t.page.waitForSelector('.as-item');
      // The token savers are ticked for everyone; Serena is offered, not ticked.
      const ticked = await t.page.$$eval('.as-item', (els) => els.filter((e) => e.querySelector('.as-box.on')).map((e) => e.dataset.entry));
      assert.deepEqual(ticked, ['token-efficiency', 'caveman', 'ponytail']);
      assert.equal(await t.page.$eval('.as-item[data-entry="mcp-serena"] .as-box', (b) => b.getAttribute('aria-checked')), 'false');
      // A role pre-ticks its bundle under its own heading.
      await t.page.$$eval('.as-chip', (els) => els.find((b) => b.textContent === 'Software developer').click());
      const groups = await t.page.$$eval('.as-group', (els) => els.slice(0, 3).map((e) => e.textContent));
      assert.deepEqual(groups.slice(0, 2), ['Token saving· recommended for everyone', 'Picked for Software developer· 5']);
      assert.match(await t.text('.as-footer'), /^8 selected~1\.7k tokens in every session · up to 9\.6k when used/);
      // Nothing overflows sideways at this width.
      const over = await t.page.evaluate(() => { const s = document.querySelector('.sheet-body'); return s.scrollWidth - s.clientWidth; });
      assert.ok(over <= 1, `sheet scrolls sideways by ${over}px`);
      await t.shot(`as-b-setup-${width}-${theme}`);
      if (width === 400 && theme === 'dark') {
        await t.page.$eval('.as-group:nth-of-type(1)', (el) => el.scrollIntoView());
        await t.page.$$eval('.as-group', (els) => els.find((e) => e.textContent.startsWith('Security')).scrollIntoView());
        await t.shot('as-c-catalog-security');
        await t.page.$$eval('.as-group', (els) => els.find((e) => e.textContent.startsWith('Docs')).scrollIntoView());
        await t.shot('as-d-mcp-servers');
        // Install sends the selection, with the scope.
        await t.page.$$eval('.as-footer button', (els) => els.find((b) => b.textContent === 'Install selected').click());
        const [install] = (await actions(t)).filter((a) => a.kind === 'install');
        assert.deepEqual(install.ids, ['token-efficiency', 'caveman', 'ponytail', 'sentry-find-bugs', 'mp-tdd', 'mp-diagnosing-bugs', 'mp-pr', 'mcp-context7']);
        assert.equal(install.scope, 'user');
      }
      assert.deepEqual(t.consoleErrors, []);
      await t.page.close();
    });
  }

  await test('agent setup: scope switch, inputs a server needs, and the request form', async () => {
    const t = await open('dark', 400, 1000);
    await openSheet(t, base({ hasProject: true }));
    await t.page.$$eval('.as-scope button', (els) => els.find((b) => b.textContent === 'This project').click());
    // Supabase needs a project ref before Install is possible.
    await t.page.click('.as-item[data-entry="mcp-supabase"] .as-box');
    assert.ok(await t.page.$eval('.as-footer .btn.primary', (b) => b.disabled));
    assert.match(await t.text('.as-footer'), /Fill in what Supabase MCP needs first/);
    await t.page.type('.as-item[data-entry="mcp-supabase"] .as-input input', 'abcdefgh');
    assert.ok(!(await t.page.$eval('.as-footer .btn.primary', (b) => b.disabled)));
    await t.page.click('.as-footer .btn.primary');
    const [install] = (await actions(t)).filter((a) => a.kind === 'install');
    assert.equal(install.scope, 'project');
    assert.deepEqual(install.inputs, { 'mcp-supabase': { project_ref: 'abcdefgh' } });
    // Missing something? A pre-filled GitHub issue, opened by the host.
    await t.page.$$eval('.link-btn', (els) => els.find((b) => b.textContent === 'Request a skill or MCP server').click());
    await t.page.waitForSelector('.as-field input');
    const inputs = await t.page.$$('.as-field input, .as-field textarea');
    await inputs[0].type('k8s-debugging');
    await inputs[1].type('https://github.com/example/k8s-skill');
    await inputs[2].type('Find why pods crash');
    await t.shot('as-k-request');
    await t.page.click('.sheet .btn.primary');
    const req = (await actions(t)).find((a) => a.kind === 'request');
    assert.deepEqual(req, { kind: 'request', name: 'k8s-debugging', link: 'https://github.com/example/k8s-skill', purpose: 'Find why pods crash', engines: '' });
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('agent setup: item details with source, pin, needs, cost and engines', async () => {
    const t = await open('dark', 400, 1250);
    await openSheet(t, base());
    await t.page.$$eval('.as-name-btn', (els) => els.find((b) => b.textContent === 'security-audit').click());
    await t.page.waitForSelector('.as-dl');
    await sleep(400);
    const body = await t.text('.sheet-body');
    assert.match(body, /Before you add it/);
    assert.match(body, /1 to 2\.5 hours/);
    assert.match(body, /cloudflare\/security-audit-skill/);
    assert.match(body, /Pinned to\d{4}-\d{2}-\d{2} · [0-9a-f]{7}/);
    assert.match(body, /git · found/);
    assert.match(body, /About 10k when an agent uses it/);
    assert.match(body, /Claude Code · reads ~\/\.claude\/skills: OpenHub links each skill there/);
    await t.shot('as-e-item-details');
    await t.page.$$eval('.sheet .btn', (els) => els.find((b) => b.textContent === 'Read SKILL.md').click());
    assert.deepEqual((await actions(t)).filter((a) => a.kind === 'readSkill'), [{ kind: 'readSkill', id: 'cloudflare-security-audit' }]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('agent setup: progress, then the result per engine with what needs the user', async () => {
    const t = await open('dark', 400, 1150);
    const rows = [
      ['token-efficiency', 'done', 'checked · installed'],
      ['caveman', 'done', 'checked · installed'],
      ['ponytail', 'done', 'checked · installed'],
      ['find-bugs', 'done', 'checked · installed'],
      ['tdd', 'running', 'checking files…'],
      ['pr', 'waiting', 'waiting'],
      ['Context7', 'waiting', 'waiting'],
    ].map(([name, state, note]) => ({ id: name, name, state, note }));
    await openSheet(t, base({ run: { scope: 'user', done: false, rows } }));
    await t.page.waitForSelector('.as-progress');
    assert.match(await t.text('.sheet-body'), /Installing 7 for all your projects\. You can keep chatting/);
    await t.shot('as-f-installing');
    const result = {
      skills: 6,
      servers: 1,
      failed: 0,
      folder: '~/.agents/skills',
      engines: [
        { engine: 'opencode', ok: true, text: '6 skills, Context7' },
        { engine: 'claude-code', ok: true, text: '6 skills (linked into ~/.claude/skills), Context7' },
        { engine: 'codex', ok: true, text: '6 skills, Context7' },
        { engine: 'vscode-lm', ok: true, text: '6 skills loaded by OpenHub, Context7' },
        { engine: 'direct', ok: true, text: 'not set up · nothing to do' },
      ],
      needs: [{ id: 'cmd-mcp-serena', title: 'Serena', text: 'Serena is not installed yet. Install it with uv, then restart your engines.', command: 'uv tool install -p 3.13 serena-agent' }],
    };
    await t.host({ type: 'patch', patch: { agentSetup: { ...base().agentSetup, run: { scope: 'user', done: true, rows: rows.map((r) => ({ ...r, state: 'done', note: 'checked · installed' })), result } } } });
    await t.page.waitForSelector('.as-card.good');
    assert.match(await t.text('.as-card.good'), /6 skills and 1 MCP server installed/);
    await t.shot('as-g-result');
    await t.page.$$eval('.sheet .btn', (els) => els.find((b) => b.textContent === 'Run in terminal').click());
    assert.deepEqual((await actions(t)).filter((a) => a.kind === 'runCommand'), [{ kind: 'runCommand', id: 'cmd-mcp-serena' }]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('agent setup: Manage lists what OpenHub installed and what it found, with updates and links', async () => {
    const t = await open('dark', 400, 1000);
    const all = ['opencode', 'claude-code', 'codex', 'vscode-lm'];
    const installed = [
      { id: 'caveman', kind: 'skill', name: 'caveman', publisher: 'Julius Brussee', scope: 'user', folder: '/home/u/.agents/skills/caveman', engines: all, update: true },
      { id: 'ponytail', kind: 'skill', name: 'ponytail', publisher: 'DietrichGebert', scope: 'user', folder: '/home/u/.agents/skills/ponytail', engines: all },
      { id: 'mcp-context7', kind: 'mcp', name: 'Context7', publisher: 'Upstash', scope: 'user', engines: all },
    ];
    const found = [
      { name: 'my-release-notes', where: '~/.claude/skills', folder: '/home/u/.claude/skills/my-release-notes', engines: ['claude-code', 'opencode'] },
      { name: 'frontend-design', where: '~/.agents/skills', folder: '/home/u/.agents/skills/frontend-design', engines: ['opencode', 'codex'], canLinkClaude: true },
    ];
    await openSheet(t, base({ installed, found }), 'manage');
    await t.page.waitForSelector('[data-installed]');
    assert.match(await t.text('.sheet-body'), /From OpenHub· 3/);
    assert.match(await t.text('[data-installed="caveman"]'), /Update · reviewed/);
    assert.match(await t.text('.sheet-body'), /Found on this computer· 2, not managed by OpenHub/);
    await t.shot('as-h-manage');
    await t.page.$$eval('[data-found="frontend-design"] .btn', (els) => els[0].click());
    await t.page.$$eval('[data-installed="caveman"] .btn', (els) => els.find((b) => b.textContent === 'Update').click());
    await t.page.$$eval('[data-installed="ponytail"] .btn', (els) => els.find((b) => b.textContent === 'Remove').click());
    const acts = (await actions(t)).filter((a) => a.kind !== 'refresh');
    assert.deepEqual(acts, [
      { kind: 'linkClaude', folder: '/home/u/.agents/skills/frontend-design' },
      { kind: 'update', id: 'caveman', scope: 'user' },
      { kind: 'remove', id: 'ponytail', scope: 'user' },
    ]);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });

  await test('agent setup: Manage at 300 px, light', async () => {
    const t = await open('light', 300, 900);
    await openSheet(t, base({ installed: [{ id: 'caveman', kind: 'skill', name: 'caveman', publisher: 'Julius Brussee', scope: 'user', folder: '/h/.agents/skills/caveman', engines: ['opencode', 'claude-code', 'codex'], update: true }], found: [] }), 'manage');
    await t.page.waitForSelector('[data-installed]');
    const over = await t.page.evaluate(() => { const s = document.querySelector('.sheet-body'); return s.scrollWidth - s.clientWidth; });
    assert.ok(over <= 1, `sheet scrolls sideways by ${over}px`);
    await t.shot('as-i-manage-300-light');
    await sleep(10);
    assert.deepEqual(t.consoleErrors, []);
    await t.page.close();
  });
}
