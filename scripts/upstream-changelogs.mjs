#!/usr/bin/env node
// Collects what changed in the chat extensions and AI editors OpenHub sits beside since the last
// check, and writes it as the body of a GitHub issue. Run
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
//   OpenCode     CHANGELOG.md in anomalyco/opencode (OpenCode 2; one of OpenHub's engines)
//   Cline        CHANGELOG.md in cline/cline
//   Kilo Code    packages/kilo-vscode/CHANGELOG.md in Kilo-Org/kilocode (changesets)
//   Antigravity  the app's changelog.md on antigravity.google, and CHANGELOG.md in
//                google-antigravity/antigravity-cli
//   Cursor       the RSS feed of cursor.com/changelog
//   Devin Desktop (formerly Windsurf) changelog.md on docs.devin.ai
//   Versions     the Visual Studio Marketplace, for the version each extension is at
//
// A source that can't be read is named in the issue and picked up from where it was next time.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MARKER = 'upstream-state';
export const EXTENSIONS = { claude: 'anthropic.claude-code', codex: 'openai.chatgpt', copilot: 'GitHub.copilot-chat', cline: 'saoudrizwan.claude-dev', kilo: 'kilocode.Kilo-Code' };
const FIRST_RUN = { claude: 5, codex: 2, copilot: 1, opencode: 2, cline: 3, kilo: 3, agApp: 3, agCli: 2, cursor: 3, devin: 5 };
/** GitHub refuses an issue body over 65,536 characters; lists are cut shorter until the body fits. */
export const BODY_LIMIT = 60000;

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

// ---- the other chat tools ----
// Each parser returns [{ version, date?, url?, features: [string], fixes: [string] }], newest first.

/** A chat, agent or model item, as opposed to editor-only work (themes, Tab completion, extensions). */
export const isChat = (line) => /\b(chat|agents?|subagents?|conversations?|prompts?|messages?|models?|MCP|plans?|review|diffs?|context|sessions?|voice|dictation|composer|skills?|queue|approvals?|permissions?|attach\w*|mentions?|slash|commands?|tools?|rules|memor(y|ies)|checkpoints?|rewind|fork|worktrees?|usage|tokens?|credits?)\b/i.test(line);

/** A fix, by its first word, for changelogs that don't sort fixes into their own heading. */
const isFixLine = (line) => /^(Fix(ed|es)?|Restored?|Prevent(ed)?|Stop(ped)?|Avoid(ed)?|Handle[ds]?|Correct(ed)?|Resolved?|Repaired?)\b/i.test(line);

/** "**Bold title**: text" and "[#123](url) [`abc`](url) Thanks [@x](url)! - text" → plain text. */
const tidy = (line) =>
  String(line)
    .replace(/^(\[#\d+\]\([^)]*\)\s*)?(\[`[0-9a-f]+`\]\([^)]*\)\s*)?(Thanks \[@[^\]]+\]\([^)]*\)!\s*)?-\s+/, '')
    .trim();

/** Keep a Changelog (Cline): "## [4.1.30]" or "## [4.1.30] - 2026-12-01", then ### Added / Changed / Fixed. */
export function parseKeepAChangelog(md) {
  const out = [];
  let cur = null;
  let fix = false;
  for (const raw of md.split(/\r?\n/)) {
    const h = /^##\s+\[?v?(\d+\.\d+\.\d+)\]?(?:\s*[-—]\s*(\d{4}-\d{2}-\d{2}))?/.exec(raw);
    if (h) {
      cur = { version: h[1], date: h[2], features: [], fixes: [] };
      out.push(cur);
      fix = false;
      continue;
    }
    const s = /^###\s+(.+?)\s*$/.exec(raw);
    if (s) {
      fix = /fix|bug/i.test(s[1]);
      continue;
    }
    const b = /^[-*]\s+(.+)$/.exec(raw);
    if (cur && b) (fix ? cur.fixes : cur.features).push(b[1].trim());
  }
  return out;
}

/** A plain list per version (Antigravity CLI): "## 1.6.1", then bullets that start "Added", "Fixed"… */
export function parsePlainVersions(md) {
  const out = [];
  let cur = null;
  for (const raw of md.split(/\r?\n/)) {
    const h = /^##\s+v?(\d+\.\d+\.\d+)\s*$/.exec(raw);
    if (h) {
      cur = { version: h[1], features: [], fixes: [] };
      out.push(cur);
      continue;
    }
    const b = /^[-*]\s+(.+)$/.exec(raw);
    if (cur && b) (isFixLine(b[1]) ? cur.fixes : cur.features).push(b[1].trim());
  }
  return out;
}

/** Changesets (Kilo Code): "## 7.9.3", then ### Major / Minor / Patch Changes. Patch items are fixes when they read like one. */
export function parseChangesets(md) {
  const out = [];
  let cur = null;
  let kind = '';
  for (const raw of md.split(/\r?\n/)) {
    const h = /^##\s+v?(\d+\.\d+\.\d+)\s*$/.exec(raw);
    if (h) {
      cur = { version: h[1], features: [], fixes: [] };
      out.push(cur);
      continue;
    }
    const s = /^###\s+(.+?)\s*$/.exec(raw);
    if (s) {
      kind = /patch/i.test(s[1]) ? 'patch' : 'feature';
      continue;
    }
    const b = /^-\s+(.+)$/.exec(raw);
    if (!cur || !b || /^@?[\w./-]+@\d/.test(b[1]) || /^Updated dependencies/i.test(b[1])) continue; // dependency bumps
    const text = tidy(b[1]);
    (kind === 'patch' && isFixLine(text) ? cur.fixes : cur.features).push(text);
  }
  return out.filter((e) => e.features.length || e.fixes.length);
}

/** OpenCode 2's CHANGELOG.md: "## v2.6.4 — 2026-12-18", ### Highlights, then ### Core / Desktop / TUI with #### Improvements / Bug fixes. */
export function parseOpenCodeChangelog(md) {
  const out = [];
  let cur = null;
  let area = '';
  let fix = false;
  for (const raw of md.split(/\r?\n/)) {
    const h = /^##\s+v?(\d+\.\d+\.\d+)(?:\s*[-—]+\s*(\d{4}-\d{2}-\d{2}))?/.exec(raw);
    if (h) {
      cur = { version: h[1], date: h[2], features: [], fixes: [], more: 0 };
      out.push(cur);
      area = '';
      continue;
    }
    const a = /^###\s+(.+?)\s*$/.exec(raw);
    if (a) {
      area = a[1];
      fix = false;
      continue;
    }
    const k = /^####\s+(.+?)\s*$/.exec(raw);
    if (k) {
      fix = /fix|bug/i.test(k[1]);
      continue;
    }
    const b = /^[-*]\s+(.+)$/.exec(raw);
    if (!cur || !b) continue;
    if (fix) cur.fixes.push(b[1].trim());
    // Highlights sum up the release; Core is what OpenHub talks to (the server API). The other
    // areas (Desktop, TUI, Web) are counted, not listed, to keep the issue readable.
    else if (/highlight/i.test(area)) cur.features.push(b[1].trim());
    else if (/^core$/i.test(area)) cur.features.push(`Core: ${b[1].trim()}`);
    else cur.more++;
  }
  return out;
}

/** The Antigravity app's changelog.md: "### [v2.42.0](…)", an optional "Latest", a date, "### Title", **Improvements:** and **Fixes:** lists. */
export function parseAntigravityApp(md) {
  // The page can hold several products; keep the app's section when it is marked.
  const at = md.search(/^##\s+Antigravity App\s*$/m);
  const text = at >= 0 ? md.slice(at).replace(/\n##\s+(?!#)(?!Antigravity App)[\s\S]*$/, '') : md;
  const out = [];
  let cur = null;
  let fix = false;
  for (const raw of text.split(/\r?\n/)) {
    const v = /^###\s+\[v?(\d+\.\d+\.\d+)\]\(([^)\s]*)/.exec(raw);
    if (v) {
      const url = v[2].startsWith('/') ? `https://antigravity.google${v[2]}` : v[2];
      cur = { version: v[1], url, features: [], fixes: [], title: '' };
      out.push(cur);
      fix = false;
      continue;
    }
    if (!cur) continue;
    const d = /^([A-Z][a-z]+ \d{1,2}, \d{4})\s*$/.exec(raw);
    if (d && !cur.date) {
      cur.date = d[1];
      continue;
    }
    const t = /^###\s+(.+?)\s*$/.exec(raw);
    if (t && !cur.title) {
      cur.title = t[1];
      continue;
    }
    const l = /^\*\*(.+?):?\*\*:?\s*$/.exec(raw);
    if (l) {
      fix = /fix/i.test(l[1]);
      continue;
    }
    const b = /^[-*]\s+(.+)$/.exec(raw);
    if (b) (fix ? cur.fixes : cur.features).push(b[1].trim());
    if (raw.trim() === '---') cur = null;
  }
  for (const e of out) if (!e.features.length && !e.fixes.length && e.title) e.features.push(e.title);
  return out;
}

/** Devin Desktop's changelog.md: "**v3.17.21**", a date line, **New** / **Changed** / **Fixed** labels and "* " bullets. */
export function parseDevinChangelog(md) {
  const out = [];
  let cur = null;
  let fix = false;
  for (const raw of md.split(/\r?\n/)) {
    const v = /^\*\*v(\d+\.\d+\.\d+)\*\*\s*$/.exec(raw);
    if (v) {
      cur = { version: v[1], features: [], fixes: [] };
      out.push(cur);
      fix = false;
      continue;
    }
    if (!cur) continue;
    const d = /^([A-Z][a-z]+ \d{1,2}, \d{4})\s*$/.exec(raw);
    if (d && !cur.date) {
      cur.date = d[1];
      continue;
    }
    const l = /^\*\*([A-Za-z ]+?):?\*\*\s*$/.exec(raw);
    if (l) {
      fix = /fix/i.test(l[1]);
      continue;
    }
    const b = /^[-*]\s+(.+)$/.exec(raw);
    if (b) (fix ? cur.fixes : cur.features).push(b[1].trim());
  }
  return out;
}

const decode = (s) =>
  String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const stripTags = (html) => decode(html).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

/**
 * Cursor's changelog RSS: one item per post. The version is the post's date (YYYY-MM-DD), since
 * the posts have no numbers; the features are the post's headings, or its summary when it has none.
 */
export function parseCursorRss(xml) {
  const out = [];
  for (const m of xml.matchAll(/<item\b[\s\S]*?<\/item>/g)) {
    const item = m[0];
    const get = (tag) => new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(item)?.[1] ?? '';
    const when = new Date(stripTags(get('pubDate')));
    if (Number.isNaN(when.getTime())) continue;
    const day = when.toISOString().slice(0, 10);
    const title = stripTags(get('title'));
    const url = stripTags(get('link'));
    const html = decode(get('content:encoded'));
    const heads = [...html.matchAll(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/g)].map((h) => stripTags(h[1])).filter(Boolean);
    const summary = stripTags(get('description'));
    const features = heads.length ? heads.map((h) => `${title}: ${h}`) : [summary ? `${title}: ${summary}` : title];
    out.push({ version: day, date: day, url, features, fixes: [] });
  }
  return out.sort((a, b) => (a.version < b.version ? 1 : a.version > b.version ? -1 : 0));
}

/** Entries newer than `last` for sources whose "version" is a date (Cursor). */
export function newerByDate(entries, last, firstRun) {
  if (!last) return entries.slice(0, firstRun);
  return entries.filter((e) => e.version > last);
}

const gh = (repo, path, branch = 'main') => `https://raw.githubusercontent.com/${repo}/${branch}/${path}`;
const blob = (repo, path, branch = 'main') => `https://github.com/${repo}/blob/${branch}/${path}`;

/** The sources beyond Claude Code, Codex and Copilot Chat, in the order the issue shows them. */
export const OTHER_SOURCES = [
  {
    key: 'opencode',
    name: 'OpenCode',
    url: gh('anomalyco/opencode', 'CHANGELOG.md', 'dev'),
    parse: parseOpenCodeChangelog,
    note: "One of OpenHub's engines (OpenCode 2 shown; OpenHub also supports OpenCode 1). Core items can change what the opencode engine must map, so check those first. Desktop, TUI and Web items are counted, not listed.",
    links: () => `[CHANGELOG.md](${blob('anomalyco/opencode', 'CHANGELOG.md', 'dev')}) · [opencode.ai/changelog](https://opencode.ai/changelog)`,
  },
  { key: 'cline', name: 'Cline', url: gh('cline/cline', 'CHANGELOG.md'), parse: parseKeepAChangelog, links: () => `[CHANGELOG.md](${blob('cline/cline', 'CHANGELOG.md')})` },
  {
    key: 'kilo',
    name: 'Kilo Code',
    url: gh('Kilo-Org/kilocode', 'packages/kilo-vscode/CHANGELOG.md'),
    parse: parseChangesets,
    note: 'Built on the OpenCode server, like OpenHub’s opencode engine.',
    links: () => `[CHANGELOG.md](${blob('Kilo-Org/kilocode', 'packages/kilo-vscode/CHANGELOG.md')})`,
  },
  {
    key: 'agApp',
    name: 'Antigravity (app)',
    url: 'https://antigravity.google/docs/changelog.md',
    parse: parseAntigravityApp,
    editor: true,
    links: () => '[antigravity.google/docs/changelog](https://antigravity.google/docs/changelog)',
  },
  {
    key: 'agCli',
    name: 'Antigravity CLI',
    url: gh('google-antigravity/antigravity-cli', 'CHANGELOG.md'),
    parse: parsePlainVersions,
    links: () => `[CHANGELOG.md](${blob('google-antigravity/antigravity-cli', 'CHANGELOG.md')})`,
  },
  {
    key: 'cursor',
    name: 'Cursor',
    url: 'https://cursor.com/changelog/rss.xml',
    parse: parseCursorRss,
    byDate: true,
    editor: true,
    links: (entries) => entries.map((e) => `[${e.date}](${e.url})`).join(' · ') + ' · [cursor.com/changelog](https://cursor.com/changelog)',
  },
  {
    key: 'devin',
    name: 'Devin Desktop (formerly Windsurf)',
    url: 'https://docs.devin.ai/desktop/changelog.md',
    parse: parseDevinChangelog,
    editor: true,
    links: () => '[docs.devin.ai/desktop/changelog](https://docs.devin.ai/desktop/changelog)',
  },
];

const clipTo = (max) => (items) => (items.length > max ? [...items.slice(0, max), `…and ${items.length - max} more`] : items);
const box = (s) => `- [ ] ${s}`;

/** Builds the issue from what was found. Returns null when there is nothing new. */
export function renderIssue({ claude = [], codex = [], copilot = [], others = {}, versions = {}, prevVersions = {}, date, maxItems = 40 }) {
  const anyOther = OTHER_SOURCES.some((src) => others[src.key]?.length);
  if (!claude.length && !codex.length && !copilot.length && !anyOther) return null;
  const clip = clipTo(maxItems);
  const out = [];
  out.push(`What changed in the chat extensions and AI editors OpenHub sits beside since the last check. Tick what OpenHub or OpenHub Voice should get, then open a feature request for it. Claude reviews this digest in a comment below; comment \`@claude use the feature-scout skill\` to ask again.`, '');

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

  const present = OTHER_SOURCES.filter((src) => others[src.key]?.length);
  if (present.length) {
    out.push('## Other chat tools', '', 'Each one is folded; open the ones you want. Editors (Cursor, Devin Desktop, Antigravity) list their chat and agent items first and fold the rest.', '');
    for (const src of present) out.push(...renderOther(src, others[src.key], clip), '');
  }
  return { title: `Upstream changelogs: ${date}`, body: out.join('\n') };
}

/** Long items are cut at a word, so one changelog can't crowd out the rest. */
export function short(line, max = 300) {
  // Pull-request lists and thanks ("([#1](…), [#2](…)) Thanks [@x](…).") go first: the source link has them.
  const s = String(line).replace(/\s*\((?:\[#\d+\]\([^)]*\)(?:,\s*)?)+\)/g, '').replace(/\s*Thanks \[@[^\]]+\]\([^)]*\)\.?/g, '').trim();
  if (s.length <= max) return s;
  const cut = s.lastIndexOf(' ', max - 1);
  return `${s.slice(0, cut > max / 2 ? cut : max - 1)}…`;
}

/** One folded section for a source in OTHER_SOURCES. */
function renderOther(src, entries, clip) {
  const span = entries.length === 1 ? entries[0].version : `${entries.at(-1).version} to ${entries[0].version}`;
  const tag = (e) => ` _(${e.date && e.date !== e.version ? `${e.version}, ${e.date}` : e.version})_`;
  const features = entries.flatMap((e) => e.features.map((f) => `${short(f)}${tag(e)}`));
  const chat = src.editor ? features.filter(isChat) : features;
  const rest = src.editor ? features.filter((f) => !isChat(f)) : [];
  const fixes = entries.reduce((n, e) => n + e.fixes.length, 0);
  const lines = [`<details><summary><b>${src.name}</b> (${span}): ${chat.length} ${src.editor ? 'about chat and agents' : 'new or changed'}${fixes ? `, ${fixes} ${fixes === 1 ? 'fix' : 'fixes'}` : ''}</summary>`, ''];
  if (src.note) lines.push(`_${src.note}_`, '');
  lines.push(...(chat.length ? clip(chat).map(box) : ['- Nothing new about chat or agents.']), '');
  if (rest.length) lines.push(`${rest.length} more, not about chat:`, '', ...clip(rest).map((f) => `- ${f}`), '');
  const more = entries.reduce((n, e) => n + (e.more ?? 0), 0);
  if (more) lines.push(`${more} more in other areas, not listed.`, '');
  lines.push(`Source: ${src.links(entries)}`, '', '</details>');
  return lines;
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

  const others = {};
  for (const src of OTHER_SOURCES) {
    const all = await attempt(src.name, async () => {
      const list = src.parse(await getText(src.url));
      if (!list.length) throw new Error(`${src.url}: no entries found; the page's format may have changed`);
      return list;
    });
    if (!all) continue;
    others[src.key] = src.byDate ? newerByDate(all, prev[src.key], FIRST_RUN[src.key]) : newerThan(all, prev[src.key], FIRST_RUN[src.key]);
    next[src.key] = all[0].version;
  }

  const versions = (await attempt('Marketplace', marketplaceVersions)) ?? {};
  next.versions = { ...prev.versions, ...versions };

  for (const p of problems) console.log(`::warning::${p}`);
  const input = { claude, codex, copilot, others, versions, prevVersions: prev.versions ?? {}, date: new Date().toISOString().slice(0, 10) };
  let issue = null;
  for (const maxItems of [40, 15, 6, 2]) {
    issue = renderIssue({ ...input, maxItems });
    if (!issue || issue.body.length <= BODY_LIMIT) break;
  }
  if (!issue) {
    console.log('Nothing new since the last check.');
    return;
  }
  const notes = problems.length ? ['', '> [!WARNING]', '> Some sources could not be read this time, so they are missing above:', ...problems.map((p) => `> - ${p}`)] : [];
  mkdirSync(args.out ?? '.', { recursive: true });
  writeFileSync(join(args.out ?? '.', 'title.txt'), issue.title);
  writeFileSync(join(args.out ?? '.', 'body.md'), [issue.body, ...notes, '', writeMarker(next), ''].join('\n'));
  writeFileSync(join(args.out ?? '.', 'state.json'), JSON.stringify(next));
  const counts = OTHER_SOURCES.map((src) => `${others[src.key]?.length ?? 0} ${src.name}`).join(', ');
  console.log(`${issue.title}: ${claude.length} Claude Code, ${codex.length} Codex, ${copilot.length} VS Code releases; ${counts}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
