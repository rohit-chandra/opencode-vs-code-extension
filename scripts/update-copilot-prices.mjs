#!/usr/bin/env node
// Refreshes src/core/copilotPrices.json: what GitHub Copilot charges per model, used when
// VS Code itself does not report a model's prices.
//
// The numbers are GitHub's own: the table behind
// https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing, which is
// data/tables/copilot/models-and-pricing.yml in https://github.com/github/docs. Nothing is
// typed in by hand, and the extension itself never downloads prices.
//
// Usage: npm run prices:copilot -- <path to a checkout of github/docs>
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const docs = process.argv[2];
if (!docs) throw new Error('Usage: npm run prices:copilot -- <path to a checkout of github/docs>');
const TABLE = 'data/tables/copilot/models-and-pricing.yml';
const PAGE = 'content/copilot/reference/copilot-billing/models-and-pricing.md';
const yml = readFileSync(path.join(docs, TABLE), 'utf8');
const page = readFileSync(path.join(docs, PAGE), 'utf8');

// The file is a flat list of `key: value` records, which is all this reads.
const unquote = (v) => v.replace(/^(['"])(.*)\1$/, '$2');
const entries = [];
let current;
for (const raw of yml.split(/\r?\n/)) {
  const line = raw.replace(/\s+#.*$/, '');
  if (!line.trim() || line.trim().startsWith('#')) continue;
  const m = /^(- | {2})([a-z_]+):\s*(.*)$/.exec(line);
  if (!m) throw new Error(`Cannot read this line of ${TABLE}: ${raw}`);
  if (m[1] === '- ') entries.push((current = {}));
  if (!current) throw new Error(`${TABLE} does not start with a record`);
  current[m[2]] = unquote(m[3].trim());
}

const usd = (v, what, model) => {
  if (v === undefined || /^not applicable$/i.test(v)) return undefined;
  const m = /^\$(\d+(?:\.\d+)?)$/.exec(v);
  if (!m) throw new Error(`${model}: cannot read the ${what} price "${v}"`);
  return Number(m[1]);
};
const tokens = (v, model) => {
  const m = /^(≤|>)\s*(\d+(?:\.\d+)?)\s*([KM])$/.exec(v);
  if (!m) throw new Error(`${model}: cannot read the threshold "${v}"`);
  return { above: m[1] === '>', tokens: Number(m[2]) * (m[3] === 'M' ? 1_000_000 : 1_000) };
};
const row = (e, model) => {
  const input = usd(e.input, 'input', model);
  const output = usd(e.output, 'output', model);
  if (input === undefined || output === undefined) throw new Error(`${model}: no input or output price`);
  const out = { input, output };
  const cacheRead = usd(e.cached_input, 'cached input', model);
  const cacheWrite = usd(e.cache_write, 'cache write', model);
  if (cacheRead !== undefined) out.cacheRead = cacheRead;
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  return out;
};

// A promotional price is marked with a footnote on the model's name; the footnote says until when.
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const iso = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
function promo(note, model) {
  const text = new RegExp(`^\\[\\^${note}\\]:\\s*(.*)$`, 'm').exec(page)?.[1];
  if (!text) throw new Error(`${model}: footnote [^${note}] is not on the page`);
  const when = /\b(through|until)\s+([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})/.exec(text);
  const month = when ? MONTHS.indexOf(when[2].toLowerCase()) : -1;
  if (!when || month < 0) throw new Error(`${model}: cannot read until when the promotional price holds: ${text}`);
  // "through" includes the day, "until" does not: `ends` is the first day of the regular price.
  const ends = iso(Number(when[4]), month, Number(when[3]) + (when[1] === 'through' ? 1 : 0));
  const after = /Starting [^,]+, \d{4}, pricing is \$(\d+(?:\.\d+)?) per 1M input tokens, \$(\d+(?:\.\d+)?) per 1M cached input tokens, and \$(\d+(?:\.\d+)?) per 1M output tokens/.exec(text);
  return { ends, ...(after ? { then: { input: Number(after[1]), output: Number(after[3]), cacheRead: Number(after[2]) } } : {}) };
}

const models = new Map();
for (const e of entries) {
  if (!e.model) throw new Error(`A record of ${TABLE} has no model`);
  const note = /\[\^([\w-]+)\]$/.exec(e.model)?.[1];
  const name = e.model.replace(/\[\^[\w-]+\]$/, '').trim();
  const model = models.get(name) ?? { name, provider: e.provider, category: e.category };
  models.set(name, model);
  const prices = row(e, name);
  const threshold = e.threshold && !/^not applicable$/i.test(e.threshold) ? tokens(e.threshold, name) : undefined;
  if (threshold?.above) {
    if (model.long) throw new Error(`${name}: more than one long-context tier`);
    model.long = { above: threshold.tokens, ...prices };
  } else {
    if (model.input !== undefined) throw new Error(`${name}: more than one default tier`);
    Object.assign(model, prices);
    if (threshold) model.upTo = threshold.tokens;
  }
  if (note) model.promo = promo(note, name);
}
for (const m of models.values()) {
  if (m.input === undefined) throw new Error(`${m.name}: no default tier`);
  if (m.long && m.upTo !== m.long.above) throw new Error(`${m.name}: the tiers do not meet (${m.upTo} and ${m.long.above})`);
  delete m.upTo;
}
if (models.size < 20) throw new Error(`Only ${models.size} models found; refusing to overwrite the table.`);

const git = (...args) => execFileSync('git', ['-C', docs, ...args], { encoding: 'utf8' }).trim();
const out = {
  updated: git('log', '-1', '--format=%cs'),
  source: `github/docs@${git('rev-parse', '--short=12', 'HEAD')} ${TABLE}`,
  page: 'https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing',
  unit: 'USD per million tokens; 1 AI credit = $0.01',
  models: [...models.values()],
};
writeFileSync('src/core/copilotPrices.json', JSON.stringify(out, null, 1) + '\n');
console.log(`src/core/copilotPrices.json: ${models.size} models (${out.source}, ${out.updated})`);
