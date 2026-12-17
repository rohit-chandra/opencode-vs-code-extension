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
export interface State {
  claude?: string;
  codex?: string;
  copilot?: string;
  versions?: Record<string, string>;
}
export const MARKER: string;
export const EXTENSIONS: Record<'claude' | 'codex' | 'copilot', string>;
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
  versions?: Record<string, string>;
  prevVersions?: Record<string, string>;
  date: string;
}): { title: string; body: string } | null;
