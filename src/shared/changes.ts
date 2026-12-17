/**
 * What the agent changed in the workspace, per turn and for the whole session (see
 * `src/core/snapshots.ts` for how the changes are found). Pure: shared with the webview.
 */

export type ChangeStatus = 'A' | 'M' | 'D' | 'R';

/** One file a turn changed. `oldPath` is set for a rename. */
export interface FileChange {
  path: string;
  oldPath?: string;
  status: ChangeStatus;
  added: number;
  removed: number;
  /** A binary file: no line counts. */
  binary?: boolean;
}

/** What the user did with a changed file in the review. Nothing is committed either way. */
export type ReviewMark = 'kept' | 'undone';

/** The files one turn changed. `turnId` is the id of the user's message that started the turn. */
export interface TurnChanges {
  turnId: string;
  files: FileChange[];
  /** path → what the user did with it in the review. */
  review: Record<string, ReviewMark>;
  at: number;
}

/** A file of the whole session: from before the first turn that touched it to the last turn's end. */
export interface SessionFileChange extends FileChange {
  /** Turn ids (user message ids) that touched it, oldest first. */
  turns: string[];
  /** Kept or undone in every turn that touched it; undefined while any turn's change is unreviewed. */
  review?: ReviewMark;
}

/** The changes of the open session, as the chat shows them. */
export interface ChangesState {
  turns: TurnChanges[];
  session: SessionFileChange[];
  /** The file open in a review diff, and how far along the review is. */
  reviewing?: { turnId?: string; path: string; index: number; total: number };
}

export const NO_CHANGES: ChangesState = { turns: [], session: [] };

export function totals(files: readonly FileChange[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const f of files) {
    added += f.added;
    removed += f.removed;
  }
  return { added, removed };
}

/** "src/invoices/vat.ts" → { name: "vat.ts", dir: "src/invoices" } */
export function splitPath(p: string): { name: string; dir: string } {
  const i = p.lastIndexOf('/');
  return i < 0 ? { name: p, dir: '' } : { name: p.slice(i + 1), dir: p.slice(0, i) };
}

/** Files of a turn that the user has neither kept nor undone. */
export function toReview(turn: TurnChanges): FileChange[] {
  return turn.files.filter((f) => !turn.review[f.path]);
}

/**
 * The whole session's review state of each file: kept or undone only when every turn that
 * touched it says so (the last turn's mark wins when they differ).
 */
export function sessionReview(turns: readonly TurnChanges[], path: string): { turns: string[]; review?: ReviewMark } {
  const ids: string[] = [];
  let review: ReviewMark | undefined;
  let open = false;
  for (const t of turns) {
    if (!t.files.some((f) => f.path === path)) continue;
    ids.push(t.turnId);
    const mark = t.review[path];
    if (!mark) open = true;
    else review = mark;
  }
  return { turns: ids, review: open ? undefined : review };
}

/**
 * Parse `git diff --numstat -z` output together with `--name-status -z`.
 * numstat -z: "<added>\t<removed>\t<path>\0" or, for a rename, "<added>\t<removed>\t\0<old>\0<new>\0".
 * name-status -z: "<status>\0<path>\0" or "R<score>\0<old>\0<new>\0".
 */
export function parseDiff(numstat: string, nameStatus: string): FileChange[] {
  const counts = new Map<string, { added: number; removed: number; binary: boolean }>();
  const n = numstat.split('\0');
  for (let i = 0; i < n.length; i++) {
    const rec = n[i];
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec);
    if (!m) continue;
    let p = m[3];
    if (p === '') {
      // rename: the next two fields are old and new path
      i += 2;
      p = n[i] ?? '';
    }
    const binary = m[1] === '-' || m[2] === '-';
    counts.set(p, { added: binary ? 0 : Number(m[1]), removed: binary ? 0 : Number(m[2]), binary });
  }
  const out: FileChange[] = [];
  const s = nameStatus.split('\0');
  for (let i = 0; i < s.length; i++) {
    const code = s[i];
    if (!code) continue;
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const oldPath = s[++i] ?? '';
      const p = s[++i] ?? '';
      const c = counts.get(p) ?? { added: 0, removed: 0, binary: false };
      if (letter === 'C') out.push({ path: p, status: 'A', added: c.added, removed: c.removed, ...(c.binary ? { binary: true } : {}) });
      else out.push({ path: p, oldPath, status: 'R', added: c.added, removed: c.removed, ...(c.binary ? { binary: true } : {}) });
      continue;
    }
    const p = s[++i] ?? '';
    if (!p) continue;
    const status: ChangeStatus = letter === 'A' ? 'A' : letter === 'D' ? 'D' : 'M';
    const c = counts.get(p) ?? { added: 0, removed: 0, binary: false };
    out.push({ path: p, status, added: c.added, removed: c.removed, ...(c.binary ? { binary: true } : {}) });
  }
  return out;
}
