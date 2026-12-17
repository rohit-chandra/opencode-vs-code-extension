import { describe, expect, it } from 'vitest';
import {
  codexFeatures,
  codexVersion,
  compareVersions,
  isEditor,
  isFeature,
  newerThan,
  parseClaudeChangelog,
  parseVsCodeNotes,
  readMarker,
  renderIssue,
  vscodeAnchor,
  writeMarker,
} from '../../scripts/upstream-changelogs.mjs';

const claudeMd = `# Changelog

## 2.1.10

- Added a \`foo\` setting to the VS Code extension
- [VSCode] Fixed the diff opening twice
- Fixed a crash on start

## 2.1.9

- Changed the default model

## 2.1.8

- Bug fixes and reliability improvements
`;

describe('upstream changelogs', () => {
  it('compares versions by number, not text', () => {
    expect(compareVersions('2.1.10', '2.1.9')).toBe(1);
    expect(compareVersions('1.151', '1.151')).toBe(0);
    expect(compareVersions('0.99.0', '0.100.0')).toBe(-1);
  });

  it('round-trips the state through the hidden marker', () => {
    const state = { claude: '2.1.10', copilot: '1.151', versions: { codex: '26.1' } };
    expect(readMarker(`some text\n\n${writeMarker(state)}\n`)).toEqual(state);
    expect(readMarker('no marker here')).toEqual({});
    expect(readMarker(undefined)).toEqual({});
  });

  it('splits the Claude Code changelog into versions and picks the new ones', () => {
    const all = parseClaudeChangelog(claudeMd);
    expect(all.map((e) => e.version)).toEqual(['2.1.10', '2.1.9', '2.1.8']);
    expect(all[0].items).toHaveLength(3);
    expect(newerThan(all, '2.1.8', 5).map((e) => e.version)).toEqual(['2.1.10', '2.1.9']);
    expect(newerThan(all, undefined, 1).map((e) => e.version)).toEqual(['2.1.10']);
    expect(newerThan(all, '2.1.10', 5)).toEqual([]);
  });

  it('tells features from fixes and editor items from the rest', () => {
    expect(isFeature('Added a setting')).toBe(true);
    expect(isFeature('[VSCode] Added a button')).toBe(true);
    expect(isFeature('[VSCode] Fixed the diff, which now opens once')).toBe(false);
    expect(isFeature('Fixed a crash')).toBe(false);
    expect(isEditor('[VSCode] Added a button')).toBe(true);
    expect(isEditor('Added a VS Code setting')).toBe(true);
    expect(isEditor('Added a CLI flag')).toBe(false);
  });

  it('keeps only the new features of a Codex release', () => {
    const body = '## New Features\n- Resume a thread (#12)\n- Images in prompts\n## Bug Fixes\n- Fixed a hang\n## Changelog\n- #12 by someone';
    expect(codexFeatures(body)).toEqual(['Resume a thread (#12)', 'Images in prompts']);
    expect(codexVersion('rust-v0.171.0')).toBe('0.171.0');
  });

  it('reads the AI sections of a Stable VS Code release and ignores Insiders', () => {
    const stable = `---
Order: 161
TOCTitle: "1.151"
Date: 2026-12-15
DownloadVersion: 1.151.0
ProductEdition: Stable
---
# Visual Studio Code 1.151

## Release highlights

### Not this one

## Chat

### Image generation in Copilot is generally available

## Editor experience

### Insert content from the gutter

### Agent-assisted testing in the editor

## Thank you

### Agent fan
`;
    const notes = parseVsCodeNotes(stable);
    expect(notes).toEqual({
      version: '1.151',
      date: '2026-12-15',
      sections: [
        { title: 'Chat', items: ['Image generation in Copilot is generally available'] },
        { title: 'Elsewhere in this release', items: ['Agent-assisted testing in the editor'] },
      ],
    });
    expect(parseVsCodeNotes(stable.replace('ProductEdition: Stable', 'ProductEdition: Insiders'))).toBeNull();
    expect(vscodeAnchor('Automations on GitHub environments (Preview)')).toBe('_automations-on-github-environments-preview');
  });

  it('writes nothing when nothing is new, and a checklist when something is', () => {
    expect(renderIssue({ date: '2026-12-16' })).toBeNull();
    const issue = renderIssue({
      claude: parseClaudeChangelog(claudeMd).slice(0, 2),
      codex: [{ version: '0.171.0', url: 'https://github.com/openai/codex/releases/tag/rust-v0.171.0', items: ['Images in prompts'] }],
      versions: { claude: '2.1.10' },
      prevVersions: { claude: '2.1.9' },
      date: '2026-12-16',
    });
    expect(issue?.title).toBe('Upstream changelogs: 2026-12-16');
    expect(issue?.body).toContain('- [ ] Added a `foo` setting to the VS Code extension _(2.1.10)_');
    expect(issue?.body).toContain('- [ ] Images in prompts');
    expect(issue?.body).toContain('| 2.1.10 | 2.1.9 |');
    expect(issue?.body).toContain('2 fixes');
    expect(issue?.body).not.toContain('GitHub Copilot Chat (VS Code');
  });
});
