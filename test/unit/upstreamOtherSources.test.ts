import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BODY_LIMIT,
  OTHER_SOURCES,
  isChat,
  newerByDate,
  newerThan,
  parseAntigravityApp,
  parseChangesets,
  parseCursorRss,
  parseDevinChangelog,
  parseKeepAChangelog,
  parseOpenCodeChangelog,
  parsePlainVersions,
  renderIssue,
  short,
} from '../../scripts/upstream-changelogs.mjs';

// The web-only sources, saved in the shape each site served in December 2026.
const fixture = (name: string) => readFileSync(join(__dirname, '..', 'fixtures', 'upstream', name), 'utf8');

const clineMd = `# Changelog

## [4.1.30]

### Fixed

- Tidied the credits notice.

## [4.1.29]

### Added

- Settings has a **Local Models** tab.

### Changed

- Skills: the model now sees each skill's description.

### Fixed

- Scrolling up in the chat no longer jumps to the bottom.
`;

const kiloMd = `# kilo-code

## 7.10.0

## 7.9.3

### Patch Changes

- [#17265](https://github.com/Kilo-Org/kilocode/pull/17265) [\`8e9ffa6\`](https://github.com/Kilo-Org/kilocode/commit/8e9ffa6) - Preserve cloud session history when continuing.

- [#17254](https://github.com/Kilo-Org/kilocode/pull/17254) [\`d48e448\`](https://github.com/Kilo-Org/kilocode/commit/d48e448) Thanks [@someone](https://github.com/someone)! - Fix sign-in when a browser cannot open.

  A second paragraph that belongs to the item above.

- Updated dependencies:
  - @kilocode/sdk@7.9.3

## 7.9.0

### Minor Changes

- [#17003](https://github.com/Kilo-Org/kilocode/pull/17003) [\`648e193\`](https://github.com/Kilo-Org/kilocode/commit/648e193) - Add organization selection to the account menu.
`;

const openCodeMd = `# Changelog

## v2.6.4 — 2026-12-18

### Highlights

- **Sessions sidebar is back**: tabs or a sidebar. ([#72596](https://github.com/anomalyco/opencode/pull/72596))

### Core

#### Improvements

- Truncate long tool outputs from the middle. ([#65524](https://github.com/anomalyco/opencode/pull/65524), [#72657](https://github.com/anomalyco/opencode/pull/72657))

#### Bug fixes

- Quiet-cancel persistent shells when \`opencode run\` exits.

### Desktop

#### Improvements

- Bring back the sessions sidebar.
- Replace Archive with Hide.

## v2.6.3 — 2026-12-17

### Highlights

- **Home is back**.
`;

const agCliMd = `# Antigravity CLI Changelog

The terminal-first surface.

## 1.6.1

- Added Agent View for sessions that need you.
- Improved subagent labels on approvals.
- Fixed queued messages ignoring a model change.

## 1.6.0

- Changed headless sessions to stay out of Remote Control lists.
`;

describe('upstream changelogs: other chat tools', () => {
  it('reads Keep a Changelog (Cline), sorting fixes by their heading', () => {
    const out = parseKeepAChangelog(clineMd);
    expect(out.map((e) => e.version)).toEqual(['4.1.30', '4.1.29']);
    expect(out[0]).toMatchObject({ features: [], fixes: ['Tidied the credits notice.'] });
    expect(out[1].features).toEqual(['Settings has a **Local Models** tab.', "Skills: the model now sees each skill's description."]);
    expect(out[1].fixes).toHaveLength(1);
  });

  it('reads changesets (Kilo Code): strips the PR and commit prefix, skips empty versions and dependency lines', () => {
    const out = parseChangesets(kiloMd);
    expect(out.map((e) => e.version)).toEqual(['7.9.3', '7.9.0']);
    expect(out[0].features).toEqual(['Preserve cloud session history when continuing.']);
    expect(out[0].fixes).toEqual(['Fix sign-in when a browser cannot open.']);
    expect(out[1].features).toEqual(['Add organization selection to the account menu.']);
  });

  it("reads OpenCode 2's changelog: highlights and Core improvements listed, other areas counted, fixes kept apart", () => {
    const out = parseOpenCodeChangelog(openCodeMd);
    expect(out[0]).toMatchObject({ version: '2.6.4', date: '2026-12-18', more: 2 });
    expect(out[0].features).toHaveLength(2);
    expect(out[0].features[1]).toMatch(/^Core: Truncate long tool outputs/);
    expect(out[0].fixes).toHaveLength(1);
    expect(out[1].version).toBe('2.6.3');
  });

  it('reads a plain list per version (Antigravity CLI), telling fixes by their first word', () => {
    const out = parsePlainVersions(agCliMd);
    expect(out.map((e) => e.version)).toEqual(['1.6.1', '1.6.0']);
    expect(out[0].features).toHaveLength(2);
    expect(out[0].fixes).toEqual(['Fixed queued messages ignoring a model change.']);
  });

  it("reads the Antigravity app's page: only versioned releases of the app, with dates and links", () => {
    const out = parseAntigravityApp(fixture('antigravity-app.md'));
    expect(out.map((e) => e.version)).toEqual(['2.42.0', '2.41.3']); // not the model launch, not the IDE
    expect(out[0]).toMatchObject({ date: 'December 17, 2026', url: 'https://antigravity.google/releases?tab=hub&version=2.42.0' });
    expect(out[0].features).toHaveLength(3);
    expect(out[0].fixes).toHaveLength(1);
    expect(out[1].features).toEqual([]); // a fixes-only release doesn't turn its title into a feature
  });

  it("reads Devin Desktop's page, including four-part versions and releases with no notes", () => {
    const out = parseDevinChangelog(fixture('devin-desktop.md'));
    expect(out.map((e) => e.version)).toEqual(['3.17.21', '3.17.20', '3.14.30833']);
    expect(out[0]).toMatchObject({ date: 'December 15, 2026' });
    expect(out[0].features).toHaveLength(2);
    expect(out[0].fixes).toHaveLength(1);
    expect(out[1].features).toEqual([]);
  });

  it("reads Cursor's RSS feed: newest first, dated, headings as items or the summary when there are none", () => {
    const out = parseCursorRss(fixture('cursor.xml'));
    expect(out.map((e) => e.version)).toEqual(['2026-12-07', '2026-11-06']);
    expect(out[0].features).toEqual(['Multiplayer Agents Everywhere you Work: Agents in Slack and the editor together.']);
    expect(out[1].features).toEqual(['Voice Chat with Agents: Voice mode', 'Voice Chat with Agents: Push to talk & hands-free']);
    expect(newerByDate(out, '2026-11-06', 3).map((e) => e.version)).toEqual(['2026-12-07']);
    expect(newerByDate(out, undefined, 1)).toHaveLength(1);
  });

  it('compares four-part versions (Devin Desktop) as numbers', () => {
    const entries = parseDevinChangelog(fixture('devin-desktop.md'));
    expect(newerThan(entries, '3.17.20', 5).map((e) => e.version)).toEqual(['3.17.21']);
  });

  it('tells chat and agent items from editor-only ones', () => {
    expect(isChat('Quote in chat adds the selected lines to the composer.')).toBe(true);
    expect(isChat('Plans open in their own editor tab.')).toBe(true);
    expect(isChat('Themes can follow the operating system.')).toBe(false);
  });

  it('shortens long items at a word, after dropping pull-request lists', () => {
    expect(short('Do a thing. ([#1](https://x/1), [#2](https://x/2)) Thanks [@a](https://x/a).')).toBe('Do a thing.');
    const long = short('word '.repeat(100), 50);
    expect(long.length).toBeLessThanOrEqual(50);
    expect(long.endsWith('…')).toBe(true);
  });

  it('folds each source into its own section, editors with chat items first', () => {
    const issue = renderIssue({
      others: { devin: parseDevinChangelog(fixture('devin-desktop.md')), kilo: parseChangesets(kiloMd) },
      date: '2026-12-19',
    });
    expect(issue).not.toBeNull();
    const body = issue!.body;
    expect(body).toContain('## Other chat tools');
    expect(body.indexOf('<b>Kilo Code</b>')).toBeLessThan(body.indexOf('<b>Devin Desktop (formerly Windsurf)</b>'));
    expect(body).toContain('2 about chat and agents, 1 fix</summary>');
    expect(body).toContain('1 more, not about chat:');
    expect(body).toContain('- Themes can follow the operating system.');
    expect(body).toContain('[docs.devin.ai/desktop/changelog](https://docs.devin.ai/desktop/changelog)');
  });

  it('opens no issue when no source has anything new', () => {
    expect(renderIssue({ others: { cline: [], cursor: [] }, date: '2026-12-19' })).toBeNull();
  });

  it('can cut lists short enough to fit the issue size limit', () => {
    const many = Array.from({ length: 400 }, (_, i) => `Added feature number ${i} with a description that runs on for a while to take up space.`);
    const others = { cline: [{ version: '9.9.9', features: many, fixes: [] }], agCli: [{ version: '9.9.9', features: many, fixes: [] }] };
    expect(renderIssue({ others, date: 'd', maxItems: 400 })!.body.length).toBeGreaterThan(BODY_LIMIT);
    expect(renderIssue({ others, date: 'd', maxItems: 6 })!.body.length).toBeLessThan(BODY_LIMIT);
  });

  it('names every source with a fetch address, a parser and a link back', () => {
    expect(OTHER_SOURCES.map((s) => s.key)).toEqual(['opencode', 'cline', 'kilo', 'agApp', 'agCli', 'cursor', 'devin']);
    for (const s of OTHER_SOURCES) {
      expect(s.url).toMatch(/^https:\/\//);
      expect(typeof s.parse).toBe('function');
      expect(s.links([{ version: '1', date: '2026-01-01', url: 'https://x' }])).toContain('](https://');
    }
  });
});
