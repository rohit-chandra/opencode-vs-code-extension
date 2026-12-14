#!/usr/bin/env node
// Refreshes src/core/prices.json: list prices (USD per million tokens) used to estimate what
// a reply costs when the engine does not report a cost itself (Codex, Direct BYOK), and the
// catalogue of model versions some pickers show.
//
// The numbers come from models.dev, the open catalogue opencode uses, read from a checkout of
// its repository (https://github.com/anomalyco/models.dev), so a model is here as soon as it
// is merged there. The extension itself never downloads prices.
//   git clone --depth 1 https://github.com/anomalyco/models.dev ../models.dev
//   npm run prices -- ../models.dev
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { parse } from 'smol-toml';

// Providers the Direct BYOK presets and Codex can bill. OpenRouter reports the cost of each
// request itself, and local servers cost nothing, so neither needs a list price.
const PROVIDERS = ['openai', 'anthropic', 'google', 'groq', 'mistral', 'deepseek', 'xai', 'togetherai', 'huggingface'];

const root = process.argv[2];
if (!root || !existsSync(path.join(root, 'providers'))) {
  console.error('Usage: npm run prices -- <path to a checkout of https://github.com/anomalyco/models.dev>');
  process.exit(1);
}
const today = new Date().toISOString().slice(0, 10);

/** A plain request: standard tier, today, short prompt, not a batch. `tier` is set for a mode such as fast. */
const compare = (value, test) =>
  Object.entries(test).every(([op, x]) => (op === 'equals' ? value === x : op === 'gt' ? value > x : op === 'gte' ? value >= x : op === 'lt' ? value < x : op === 'lte' ? value <= x : false));
function applies(when, tier) {
  if (!when || typeof when !== 'object') return false;
  const facts = { date: today, context: 0, batch: false, service_tier: tier, region: 'global' };
  return Object.entries(when).every(([key, test]) => {
    if (key === 'not') return !applies(test, tier);
    // A condition this script does not know never applies: the base price is the safe one.
    return key in facts && test && typeof test === 'object' && compare(facts[key], test);
  });
}
/** The base entry, replaced by the last override that applies today (a price change with a date). */
function current(entry) {
  if (!entry) return undefined;
  let out = entry;
  for (const o of entry.overrides ?? []) if (applies(o.when)) out = o;
  return out;
}
/** A cache write price is one number or one per lifetime; the shortest lifetime is the default. */
const cacheWrite = (w) => (typeof w === 'number' ? w : w && typeof w === 'object' ? (Object.values(w).filter((v) => typeof v === 'number')[0] ?? 0) : 0);
const round = (n) => Math.round(n * 1e6) / 1e6;

function rowsOf(model) {
  const input = current(model.cost?.text?.input);
  const output = current(model.cost?.text?.output);
  const base = [input?.price ?? 0, output?.price ?? 0, input?.cache?.read ?? 0, cacheWrite(input?.cache?.write)];
  if (!base.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0) || !(base[0] > 0 || base[1] > 0)) return [];
  const rows = [['', base]];
  // Modes (fast, flex, pro, …) are listed as "<id>-<mode>" at the base price times the mode's factor.
  for (const [name, mode] of Object.entries(model.experimental?.modes ?? {})) {
    const tier = mode?.service_tier ?? mode?.body?.service_tier ?? mode?.body?.speed;
    let factor = 1;
    for (const m of model.cost?.multipliers ?? []) {
      if (tier === undefined || !m.when?.service_tier || !applies(m.when, tier)) continue;
      const f = typeof m.factor === 'number' ? m.factor : m.factor?.text;
      if (typeof f === 'number') factor *= f;
    }
    rows.push([`-${name}`, base.map((n) => round(n * factor))]);
  }
  return rows;
}

function* tomlFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* tomlFiles(p);
    else if (e.name.endsWith('.toml')) yield p;
  }
}

/**
 * What kind of model a file describes: its own `type`, else its base model's. Without one it is
 * a chat model. Speech, image, embedding and the other special kinds are left out, as models.dev
 * leaves them out of its default catalogue: nobody chats with them, and pickers read this table.
 */
function typeOf(model) {
  if (typeof model.type === 'string') return model.type;
  const base = typeof model.base_model === 'string' ? path.join(root, 'models', ...model.base_model.split('/')) + '.toml' : undefined;
  if (!base || !existsSync(base)) return 'chat';
  try {
    const t = parse(readFileSync(base, 'utf8')).type;
    return typeof t === 'string' ? t : 'chat';
  } catch {
    return 'chat';
  }
}

const prices = {};
let unreadable = 0;
for (const provider of PROVIDERS) {
  const dir = path.join(root, 'providers', provider, 'models');
  if (!existsSync(dir)) continue;
  for (const file of tomlFiles(dir)) {
    const id = path.relative(dir, file).split(path.sep).join('/').replace(/\.toml$/, '');
    let model;
    try {
      model = parse(readFileSync(file, 'utf8'));
    } catch {
      unreadable++;
      continue;
    }
    if (typeOf(model) !== 'chat') continue;
    for (const [suffix, row] of rowsOf(model)) {
      while (row.length > 2 && row[row.length - 1] === 0) row.pop();
      (prices[provider] ??= {})[id + suffix] = row;
    }
  }
}
const count = Object.values(prices).reduce((n, p) => n + Object.keys(p).length, 0);
// A half-empty or renamed catalogue must not wipe the table.
if (count < 50 || Object.keys(prices).length < PROVIDERS.length - 2) throw new Error(`Only ${count} prices from ${Object.keys(prices).length} providers found in ${root}; refusing to overwrite the table.`);
const sorted = Object.fromEntries(Object.keys(prices).sort().map((p) => [p, Object.fromEntries(Object.entries(prices[p]).sort(([a], [b]) => a.localeCompare(b)))]));
let commit = '';
try {
  commit = execFileSync('git', ['-C', root, 'log', '-1', '--format=%h of %cs'], { encoding: 'utf8' }).trim();
} catch {
  // Not a git checkout (an unpacked archive): the date of the run says enough.
}
const out = { updated: today, source: `models.dev${commit ? ` (${commit})` : ''}`, unit: 'USD per million tokens: [input, output, cache read, cache write]', prices: sorted };
writeFileSync('src/core/prices.json', JSON.stringify(out) + '\n');
console.log(`src/core/prices.json: ${count} models from ${Object.keys(sorted).length} providers (${out.source})${unreadable ? `; ${unreadable} files could not be read` : ''}`);
