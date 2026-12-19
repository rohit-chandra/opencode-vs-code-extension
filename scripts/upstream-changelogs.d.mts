// Types for the helpers in upstream-changelogs.mjs, so the unit tests type-check.
export interface Entry {
  version: string;
  items: string[];
}
export interface CodexRelease extends Entry {
  url: string;
}
export interface VsCodeNotes {
  version: string;
  date?: string;
  sections: { title: string; items: string[] }[];
}
/** A release of one of the other chat tools. */
export interface OtherEntry {
  version: string;
  date?: string;
  url?: string;
  title?: string;
  features: string[];
  fixes: string[];
  /** Items in areas that are counted, not listed (OpenCode's Desktop, TUI, Web). */
  more?: number;
}
export type OtherKey = 'opencode' | 'cline' | 'kilo' | 'agApp' | 'agCli' | 'cursor' | 'devin';
export interface OtherSource {
  key: OtherKey;
  name: string;
  url: string;
  parse: (text: string) => OtherEntry[];
  /** The version is a date (YYYY-MM-DD). */
  byDate?: boolean;
  /** An AI editor: list chat and agent items, fold the rest. */
  editor?: boolean;
  note?: string;
  links: (entries: Pick<OtherEntry, 'version' | 'date' | 'url'>[]) => string;
}
export interface State extends Partial<Record<OtherKey, string>> {
  claude?: string;
  codex?: string;
  copilot?: string;
  versions?: Record<string, string>;
}
export const MARKER: string;
export const EXTENSIONS: Record<'claude' | 'codex' | 'copilot' | 'cline' | 'kilo', string>;
export const BODY_LIMIT: number;
export const OTHER_SOURCES: OtherSource[];
export function isChat(line: string): boolean;
export function short(line: string, max?: number): string;
export function parseKeepAChangelog(md: string): OtherEntry[];
export function parsePlainVersions(md: string): OtherEntry[];
export function parseChangesets(md: string): OtherEntry[];
export function parseOpenCodeChangelog(md: string): OtherEntry[];
export function parseAntigravityApp(md: string): OtherEntry[];
export function parseDevinChangelog(md: string): OtherEntry[];
export function parseCursorRss(xml: string): OtherEntry[];
export function newerByDate<T extends { version: string }>(entries: T[], last: string | undefined, firstRun: number): T[];
export function compareVersions(a: string, b: string): number;
export function readMarker(body: string | undefined): State;
export function writeMarker(state: State): string;
export function isFeature(line: string): boolean;
export function isEditor(line: string): boolean;
export function parseClaudeChangelog(md: string): Entry[];
export function newerThan<T extends { version: string }>(entries: T[], last: string | undefined, firstRun: number): T[];
export function codexFeatures(body: string | undefined): string[];
export function codexVersion(tag: string): string;
export function vscodeAnchor(title: string): string;
export function parseVsCodeNotes(md: string): VsCodeNotes | null;
export function renderIssue(input: {
  claude?: Entry[];
  codex?: CodexRelease[];
  copilot?: VsCodeNotes[];
  others?: Partial<Record<OtherKey, OtherEntry[]>>;
  versions?: Record<string, string>;
  prevVersions?: Record<string, string>;
  date: string;
  /** How many items a list shows before "…and N more". Default 40. */
  maxItems?: number;
}): { title: string; body: string } | null;
