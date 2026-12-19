import raw from './harnessCatalog.json';
import type { Catalog, CatalogEntry } from '../shared/agentSetup';
import { SKILL_LISTING_TOKENS } from '../shared/agentSetup';

/**
 * OpenHub's curated catalog of skills and MCP servers, shipped inside the extension (bundled by
 * esbuild, so it needs no request). Every copied skill is pinned to a repository, a folder, a
 * commit and a checksum of the files OpenHub installs; `scripts/catalog-pin.mjs` writes the pins
 * and `.github/workflows/catalog.yml` proposes new ones weekly as a pull request for review.
 */
export const CATALOG: Catalog = raw as unknown as Catalog;

export function catalogEntry(id: string): CatalogEntry | undefined {
  return CATALOG.entries.find((e) => e.id === id);
}

const LICENCE_OK = /^(MIT|Apache-2\.0|BSD-3-Clause|CC-BY-4\.0|CC-BY-SA-4\.0|GPL-3\.0-or-later|FSL-1\.1-Apache-2\.0|Databricks License|n\/a \(hosted)/;

/** What is wrong with the catalog, one line per problem (the unit tests require none). */
export function catalogProblems(catalog: Catalog): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  const servers = new Set<string>();
  const names = new Map<string, string>();
  for (const e of catalog.entries) {
    const at = (msg: string) => out.push(`${e.id}: ${msg}`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(e.id)) at('id must be lowercase letters, digits and dashes');
    if (ids.has(e.id)) at('duplicate id');
    ids.add(e.id);
    if (!e.name || !e.publisher || !e.category) at('name, publisher and category are required');
    if (!e.description || e.description.length > 90) at(`description must be 1 to 90 characters (${e.description?.length ?? 0})`);
    if (!e.licence || !LICENCE_OK.test(e.licence)) at(`licence "${e.licence}" is not one the catalog accepts`);
    if (!['official', 'maintainer', 'community'].includes(e.publisherType)) at('publisherType');
    for (const r of e.requires ?? []) if (!catalog.entries.some((x) => x.id === r)) at(`requires unknown entry ${r}`);
    if (e.kind === 'skill') {
      const s = e.source;
      if (!s?.repo || !/^[\w.-]+\/[\w.-]+$/.test(s.repo) || !s.path) at('a skill needs source.repo and source.path');
      if (e.install === 'databricks-cli') {
        if (!s.skill) at('a Databricks skill names the skill for `databricks aitools install`');
        if (s.checksum || s.commit) at('Databricks skills are never mirrored, so they carry no pin');
      } else {
        if (!s.commit || !/^[0-9a-f]{40}$/.test(s.commit)) at('source.commit must be a full commit SHA');
        if (!s.checksum || !/^sha256:[0-9a-f]{64}$/.test(s.checksum)) at('source.checksum must be sha256:<64 hex>');
        if (!s.date || !/^\d{4}-\d{2}-\d{2}$/.test(s.date)) at('source.date must be YYYY-MM-DD');
        if (!s.files || !s.bytes) at('source.files and source.bytes are required');
      }
      if (typeof e.tokens !== 'number' || e.tokens < 0) at('tokens (SKILL.md size ÷ 4) is required');
      const prev = names.get(e.name);
      if (prev) at(`skill name ${e.name} is used by ${prev} too: both would land in the same folder`);
      names.set(e.name, e.id);
    } else if (e.kind === 'mcp') {
      const m = e.mcp;
      if (!m) {
        at('an MCP entry needs mcp');
        continue;
      }
      if (!/^[a-z0-9][a-z0-9-]*$/.test(m.server)) at('mcp.server must be lowercase letters, digits and dashes');
      if (servers.has(m.server)) at(`duplicate server name ${m.server}`);
      servers.add(m.server);
      if (m.transport === 'http' && !/^https:\/\//.test(m.url ?? '')) at('an http server needs an https url');
      if (m.transport === 'stdio' && !m.command) at('a stdio server needs a command');
      const placeholders = [...(m.url ?? '').matchAll(/\{(\w+)\}/g)].map((x) => x[1]);
      for (const p of placeholders) if (!m.inputs?.some((i) => i.id === p)) at(`url placeholder {${p}} has no input`);
    } else at('kind must be skill or mcp');
  }
  return out;
}

/** About what this entry costs in every session (before an agent uses it). */
export function everySession(e: CatalogEntry): number | undefined {
  return e.kind === 'skill' ? SKILL_LISTING_TOKENS : e.mcp?.tokens;
}
