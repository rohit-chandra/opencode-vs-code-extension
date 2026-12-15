/** The day separator between messages of different days (see `MessageChunk` in the webview). */

/** The local calendar day of a time, as a number that only equal days share. */
export function dayKey(ms: number): number {
  const d = new Date(ms);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

/** "Tue, Dec 15", with the year added when it is not the current year ("Wed, Dec 31, 2025"). */
export function dayLabel(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/**
 * The rows that start a new day, by the id of their first message, each with its label.
 * The first row always gets one, so a session shows when it began; after that a row gets
 * one when its day differs from the day the row before it ended on. `before` is when the
 * message ahead of these rows was written, for a list drawn in parts.
 */
export function dayBreaks(rows: { id: string; createdAt: number }[][], before?: number, now?: number): Map<string, string> {
  const out = new Map<string, string>();
  let last = before === undefined ? undefined : dayKey(before);
  for (const row of rows) {
    const first = row[0];
    if (!first) continue;
    // A message with no time (0) never draws a line and does not move the day.
    if (first.createdAt > 0) {
      const key = dayKey(first.createdAt);
      if (key !== last) out.set(first.id, dayLabel(first.createdAt, now));
      last = key;
    }
    const end = row[row.length - 1];
    if (end.createdAt > 0) last = dayKey(end.createdAt);
  }
  return out;
}

/** The model a row of the conversation was answered with: its first reply that names one. */
function rowModel(row: { role: string; model?: { providerId: string; modelId: string } }[]): { providerId: string; modelId: string } | undefined {
  return row.find((m) => m.role === 'assistant' && m.model)?.model;
}

/**
 * Where the model changed within a session, for the "Switched to …" line: the id of the row
 * to draw it over, with the new model and the one before it. The line goes over the user's
 * message that the new model answered, or over the reply itself when that message is not in
 * `rows`. `before` is the model of the last reply ahead of these rows, for a list drawn in parts.
 * The first model of a session is no switch.
 */
export function modelSwitches<M extends { id: string; role: string; model?: { providerId: string; modelId: string } }>(
  rows: M[][],
  before?: { providerId: string; modelId: string },
): Map<string, { to: { providerId: string; modelId: string }; from: { providerId: string; modelId: string } }> {
  const out = new Map<string, { to: { providerId: string; modelId: string }; from: { providerId: string; modelId: string } }>();
  let last = before;
  rows.forEach((row, i) => {
    const m = rowModel(row);
    if (!m) return;
    if (last && (last.providerId !== m.providerId || last.modelId !== m.modelId)) {
      const prev = rows[i - 1]?.[0];
      out.set(prev && prev.role === 'user' ? prev.id : row[0].id, { to: m, from: last });
    }
    last = m;
  });
  return out;
}

/** The model of the last reply in these rows that names one. */
export function lastModel(rows: { role: string; model?: { providerId: string; modelId: string } }[][]): { providerId: string; modelId: string } | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rowModel(rows[i]);
    if (m) return m;
  }
  return undefined;
}
