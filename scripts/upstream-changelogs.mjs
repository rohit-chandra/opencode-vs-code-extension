#!/usr/bin/env node
// Collects what changed in the three chat extensions OpenHub sits beside (Claude Code, Codex and
// GitHub Copilot Chat) since the last check, and writes it as the body of a GitHub issue. Run
// twice a week (Mondays and Thursdays) by .github/workflows/upstream-changelogs.yml; see "Watching the other chat extensions" in
// docs/MAINTAINING.md.
//
//   node scripts/upstream-changelogs.mjs --state <state.json> --vscode-docs <dir> --out <dir>
//
// --state        The body of the previous issue: what that run saw is in its hidden marker.
//                Missing or empty on the first run, which then covers only the latest few releases.
// --vscode-docs  A checkout of microsoft/vscode-docs with release-notes/ in it.
// --out          Where to write title.txt, body.md and state.json. Nothing is written when
//                nothing changed.
//
// Sources:
//   Claude Code  CHANGELOG.md in anthropics/claude-code (the CLI and the VS Code extension share it)
//   Codex        releases of openai/codex on GitHub (the extension runs this CLI; it has no
//                changelog of its own)
//   Copilot Chat the Stable VS Code release notes in microsoft/vscode-docs (Copilot Chat ships in
//                VS Code now; its own CHANGELOG.md stopped in March 2026)
//   Versions     the Visual Studio Marketplace, for the version each extension is at
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MARKER = 'upstream-state';
export const EXTENSIONS = { claude: 'anthropic.claude-code', codex: 'openai.chatgpt', copilot: 'GitHub.copilot-chat' };
const FIRST_RUN = { claude: 5, codex: 2, copilot: 1 };
const MAX_ITEMS = 40;

// ---- helpers (pure, unit-tested) ----

/** Compares dotted version strings numerically: 2.1.10 > 2.1.9. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** Reads the state a previous issue left in its hidden marker, or {} when there is none. */
export function readMarker(body) {
  const m = new RegExp(`<!--\\s*${MARKER}:\\s*(\\{[\\s\\S]*?\\})\\s*-->`).exec(body ?? '');
  if (!m) return {};
  try {
    return JSON.parse(m[1]);
  } catch {
    return {};
  }
}

export const writeMarker = (state) => `<!-- ${MARKER}: ${JSON.stringify(state)} -->`;

/** A feature-like line, as opposed to a fix. A leading tag such as "[VSCode]" is ignored. */
export const isFeature = (line) => /^(Added|Add|New|Introduced|Changed|Improved|Made|Renamed|Removed|Deprecated|Enabled|Expanded|Allow|Support)\b/i.test(String(line).replace(/^\[[^\]]*\]\s*/, ''));
/** A line that is about the editor integration rather than the terminal. */
export const isEditor = (line) => /\b(VS ?Code|IDE|extension|editor|JetBrains)\b/i.test(line);

/** Splits Claude Code's CHANGELOG.md into [{ version, items }] in file order (newest first). */
export function parseClaudeChangelog(md) {
  const out = [];
  let cur = null;
  for (const raw of md.split(/\r?\n/)) {
    const h = /^##\s+v?(\d+\.\d+\.\d+)\s*$/.exec(raw);
    if (h) {
      cur = { version: h[1], items: [] };
      out.push(cur);
      continue;
    }
    const b = /^\s{0,1}[-*]\s+(.+)$/.exec(raw);
    if (cur && b) cur.items.push(b[1].trim());
  }
  return out;
}

/** The entries newer than `last`, or the first `firstRun` when there is no `last`. */
export function newerThan(entries, last, firstRun) {
  if (!last) return entries.slice(0, firstRun);
  return entries.filter((e) => compareVersions(e.version, last) > 0);
}

/** Pulls the bullet lines under "## New Features" (or similar) out of a Codex release body. */
export function codexFeatures(body) {
  const items = [];
  let on = false;
  for (const raw of (body ?? '').split(/\r?\n/)) {
    const h = /^#{1,3}\s+(.+?)\s*$/.exec(raw);
    if (h) {
      on = /feature|highlight|new|improvement/i.test(h[1]) && !/bug|fix|chore|changelog|contributor|doc/i.test(h[1]);
      continue;
    }
    const b = /^\s{0,1}[-*]\s+(.+)$/.exec(raw);
    if (on && b) items.push(b[1].trim());
  }
  return items;
}

/** "rust-v0.171.0" → "0.171.0". */
export const codexVersion = (tag) => String(tag).replace(/^[^\d]*/, '');

/** VS Code's heading anchors: "Image generation in Copilot" → "_image-generation-in-copilot". */
export const vscodeAnchor = (title) => '_' + title.toLowerCase().replace(/[`*_]/g, '').replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-');

const AI_SECTION = /agent|chat|copilot|model|mcp|\bai\b|suggestion|prompt|terminal|session/i;

/** One Stable release-notes file → { version, date, sections: [{ title, items: [title] }] }, AI sections only. */
export function parseVsCodeNotes(md) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)?.[1] ?? '';
  const field = (k) => new RegExp(`^${k}:\\s*"?([^"\\r\\n]+)"?`, 'm').exec(front)?.[1]?.trim();
  if (field('ProductEdition') !== 'Stable') return null;
  const version = field('DownloadVersion')?.replace(/\.0$/, '') ?? field('TOCTitle');
  const sections = [];
  // AI features that the notes file under another heading, such as "Editor experience".
  const elsewhere = { title: 'Elsewhere in this release', items: [] };
  let cur = null;
  let skip = false;
  for (const raw of md.slice(front.length + 8).split(/\r?\n/)) {
    const h2 = /^##\s+(.+?)\s*$/.exec(raw);
    if (h2) {
      skip = /highlight|thank|deprecat|issue|pull request/i.test(h2[1]);
      cur = !skip && AI_SECTION.test(h2[1]) ? { title: h2[1], items: [] } : null;
      if (cur) sections.push(cur);
      continue;
    }
    const h3 = /^###\s+(.+?)\s*$/.exec(raw);
    if (!h3 || skip) continue;
    if (cur) cur.items.push(h3[1]);
    else if (AI_SECTION.test(h3[1])) elsewhere.items.push(h3[1]);
  }
  return { version, date: field('Date'), sections: [...sections, elsewhere].filter((s) => s.items.length) };
}

const clip = (items) => (items.length > MAX_ITEMS ? [...items.slice(0, MAX_ITEMS), `…and ${items.length - MAX_ITEMS} more`] : items);
const box = (s) => `- [ ] ${s}`;

/** Builds the issue from what was found. Returns null when there is nothing new. */
export function renderIssue({ claude = [], codex = [], copilot = [], versions = {}, prevVersions = {}, date }) {
  if (!claude.length && !codex.length && !copilot.length) return null;
  const out = [];
  out.push(`What changed in the other chat extensions since the last check. Tick what OpenHub should get, then open a feature request for it. Claude reviews this digest in a comment below; comment \`@claude use the feature-scout skill\` to ask again.`, '');

  const rows = Object.entries(EXTENSIONS).map(([k, id]) => {
    const now = versions[k] ?? 'unknown';
    const was = prevVersions[k];
    return `| [${id}](https://marketplace.visualstudio.com/items?itemName=${id}) | ${now} | ${was && was !== now ? was : was ? 'same' : '—'} |`;
  });
  out.push('| Marketplace extension | Version now | At the last check |', '|---|---|---|', ...rows, '');

  if (claude.length) {
    out.push(`## Claude Code (${claude.length === 1 ? claude[0].version : `${claude.at(-1).version} to ${claude[0].version}`})`, '');
    const features = claude.flatMap((e) => e.items.filter(isFeature).map((s) => `${s} _(${e.version})_`));
    const editor = features.filter(isEditor);
    const rest = features.filter((s) => !isEditor(s));
    const fixes = claude.flatMap((e) => e.items.filter((s) => !isFeature(s)).map((s) => `${s} _(${e.version})_`));
    if (editor.length) out.push('**About the IDE extension**', '', ...clip(editor).map(box), '');
    if (rest.length) out.push(`<details><summary>${rest.length} more new or changed (CLI, cloud and other apps)</summary>`, '', ...clip(rest).map(box), '', '</details>', '');
    if (fixes.length) out.push(`<details><summary>${fixes.length} fixes</summary>`, '', ...clip(fixes).map((s) => `- ${s}`), '', '</details>', '');
    out.push('Source: [CHANGELOG.md](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)', '');
  }

  if (codex.length) {
    out.push(`## Codex (CLI ${codex.length === 1 ? codex[0].version : `${codex.at(-1).version} to ${codex[0].version}`})`, '');
    out.push('The Codex VS Code extension runs this CLI and publishes no changelog of its own, so new CLI features are the ones it gains.', '');
    for (const r of codex) {
      out.push(`**[${r.version}](${r.url})**`, '');
      out.push(...(r.items.length ? clip(r.items).map(box) : ['- No new features listed (fixes only).']), '');
    }
    out.push('Also: [Codex changelog](https://developers.openai.com/codex/changelog), which covers the app and the extension in prose', '');
  }

  if (copilot.length) {
    out.push(`## GitHub Copilot Chat (VS Code ${copilot.map((n) => n.version).join(', ')})`, '');
    for (const n of copilot) {
      const page = `https://code.visualstudio.com/updates/v${n.version.replace(/\./g, '_')}`;
      out.push(`**[VS Code ${n.version}](${page})**${n.date ? ` (${n.date})` : ''}`, '');
      for (const s of n.sections) out.push(`_${s.title}_`, '', ...clip(s.items).map((t) => box(`[${t}](${page}#${vscodeAnchor(t)})`)), '');
    }
  }
  return { title: `Upstream changelogs: ${date}`, body: out.join('\n') };
}

// ---- fetching (runs in the workflow) ----

async function getText(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': 'openhub-upstream-changelogs', ...headers } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

async function marketplaceVersions() {
  const body = {
    filters: [{ criteria: Object.values(EXTENSIONS).map((value) => ({ filterType: 7, value })), pageSize: 10 }],
    flags: 0x1 | 0x200, // versions, latest only
  };
  const res = await fetch('https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1', 'User-Agent': 'openhub-upstream-changelogs' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Marketplace: HTTP ${res.status}`);
  const json = await res.json();
  const found = {};
  for (const ext of json.results?.[0]?.extensions ?? []) {
    const id = `${ext.publisher?.publisherName}.${ext.extensionName}`.toLowerCase();
    const key = Object.keys(EXTENSIONS).find((k) => EXTENSIONS[k].toLowerCase() === id);
    if (key) found[key] = ext.versions?.[0]?.version;
  }
  return found;
}

async function codexReleases() {
  const headers = { Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const list = JSON.parse(await getText('https://api.github.com/repos/openai/codex/releases?per_page=40', headers));
  return list
    .filter((r) => !r.prerelease && !r.draft && /^rust-v\d+\.\d+\.\d+$/.test(r.tag_name))
    .map((r) => ({ version: codexVersion(r.tag_name), url: r.html_url, items: codexFeatures(r.body) }))
    .sort((a, b) => compareVersions(b.version, a.version));
}

function vscodeNotes(dir) {
  const notesDir = join(dir, 'release-notes');
  return readdirSync(notesDir)
    .filter((f) => /^v1_\d+\.md$/.test(f))
    .map((f) => parseVsCodeNotes(readFileSync(join(notesDir, f), 'utf8')))
    .filter(Boolean)
    .sort((a, b) => compareVersions(b.version, a.version));
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
  const prev = args.state && existsSync(args.state) ? readMarker(readFileSync(args.state, 'utf8')) : {};
  const next = { ...prev };
  const problems = [];
  const attempt = async (name, fn) => {
    try {
      return await fn();
    } catch (e) {
      problems.push(`${name}: ${e.message}`);
      return null;
    }
  };

  const claudeAll = await attempt('Claude Code', async () => parseClaudeChangelog(await getText('https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md')));
  const claude = claudeAll ? newerThan(claudeAll, prev.claude, FIRST_RUN.claude) : [];
  if (claudeAll?.length) next.claude = claudeAll[0].version;

  const codexAll = await attempt('Codex', codexReleases);
  const codex = codexAll ? newerThan(codexAll, prev.codex, FIRST_RUN.codex) : [];
  if (codexAll?.length) next.codex = codexAll[0].version;

  const notesAll = args['vscode-docs'] ? await attempt('VS Code release notes', () => vscodeNotes(args['vscode-docs'])) : null;
  const copilot = notesAll ? newerThan(notesAll, prev.copilot, FIRST_RUN.copilot) : [];
  if (notesAll?.length) next.copilot = notesAll[0].version;

  const versions = (await attempt('Marketplace', marketplaceVersions)) ?? {};
  next.versions = { ...prev.versions, ...versions };

  for (const p of problems) console.log(`::warning::${p}`);
  const issue = renderIssue({ claude, codex, copilot, versions, prevVersions: prev.versions ?? {}, date: new Date().toISOString().slice(0, 10) });
  if (!issue) {
    console.log('Nothing new since the last check.');
    return;
  }
  const notes = problems.length ? ['', '> [!WARNING]', '> Some sources could not be read this time, so they are missing above:', ...problems.map((p) => `> - ${p}`)] : [];
  mkdirSync(args.out ?? '.', { recursive: true });
  writeFileSync(join(args.out ?? '.', 'title.txt'), issue.title);
  writeFileSync(join(args.out ?? '.', 'body.md'), [issue.body, ...notes, '', writeMarker(next), ''].join('\n'));
  writeFileSync(join(args.out ?? '.', 'state.json'), JSON.stringify(next));
  console.log(`${issue.title}: ${claude.length} Claude Code, ${codex.length} Codex, ${copilot.length} VS Code releases.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
