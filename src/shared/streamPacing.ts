/**
 * How fast a streaming reply is revealed on screen.
 *
 * Providers deliver text unevenly: some a few characters every 20 ms, some a paragraph every
 * half second. Painting each delivery as it lands makes the second kind arrive in jumps. The
 * pacer turns whatever arrives into a steady flow: it estimates how fast the stream delivers
 * (characters per second, from the size of the deliveries and the pauses between them) and
 * reveals at about that rate, a little faster when a backlog builds up and a little slower
 * when it runs low, so the screen neither stalls between two deliveries nor falls behind.
 *
 * Pure: the caller owns the clock and calls `arrived` when text comes in and `advance` once
 * per frame. All positions are counted in UTF-16 units of the text.
 */
export interface Pacer {
  /** How much of the text is revealed. Fractional: a slow stream reveals less than one character per frame. */
  shown: number;
  /** Smoothed pause between two deliveries, in ms; 0 until two have been seen. */
  gap: number;
  /** Smoothed size of a delivery, in characters. */
  chunk: number;
  /** When the last delivery arrived; 0 before the first. */
  arrivedAt: number;
  /** When the stream ended, if it has. */
  endedAt: number;
}

/** A pause longer than this says the model was busy with something else, not how it chunks text. */
const MAX_GAP_MS = 800;
/** Before the stream's rhythm is known, a backlog is revealed over this long. */
const FIRST_MS = 140;
/** Never slower than this (characters per second), so the last words of a delivery do not trickle in. */
const MIN_RATE = 90;
/** Once the stream has ended, everything is on screen within this long. */
export const FINISH_MS = 180;
/** After a pause this long (a hidden view, a suspended machine) the text is simply shown. */
const STALL_MS = 1000;
/** Share of the stream's own speed when nothing is waiting, and how much each waiting delivery adds. */
const EMPTY_RATE = 0.3;
const FILL_GAIN = 1.4;
/** How much each new delivery counts in the smoothed gap and size. */
const BLEND = 0.3;

export function createPacer(shown = 0): Pacer {
  return { shown, gap: 0, chunk: 0, arrivedAt: 0, endedAt: 0 };
}

/** Text came in: `added` more characters at time `now` (ms). */
export function arrived(p: Pacer, now: number, added: number): void {
  if (added <= 0) return;
  if (p.arrivedAt > 0) {
    const gap = Math.min(MAX_GAP_MS, now - p.arrivedAt);
    // Deliveries that land within the same frame are one delivery.
    if (gap < 4) {
      p.chunk += added * BLEND;
      return;
    }
    p.gap = p.gap > 0 ? p.gap + (gap - p.gap) * BLEND : gap;
    p.chunk = p.chunk + (added - p.chunk) * BLEND;
  } else {
    p.chunk = added;
  }
  p.arrivedAt = now;
  p.endedAt = 0;
}

/** The stream is over: what is left is revealed within `FINISH_MS`. */
export function ended(p: Pacer, now: number): void {
  if (!p.endedAt) p.endedAt = now;
}

/** Characters per second to reveal at, given how many are waiting. */
export function paceRate(p: Pacer, backlog: number): number {
  if (backlog <= 0) return 0;
  if (p.gap <= 0) return Math.max(MIN_RATE, (backlog / FIRST_MS) * 1000);
  // What the stream delivers per second, and how full the buffer is compared with one delivery.
  const delivery = (p.chunk / p.gap) * 1000;
  const fill = backlog / Math.max(1, p.chunk);
  // At half a delivery waiting, reveal exactly as fast as text arrives. Emptier: slow down (to
  // 30%) so the buffer lasts until the next delivery. Fuller: speed up in proportion, which
  // bounds how far the screen can fall behind a fast stream. Until v0.21 the balance was at
  // three quarters of a delivery (0.4 + 0.8 * fill): a stream of large pieces ran 0.3 to 0.4 s
  // behind. Sitting closer than this empties the buffer between deliveries and the text stalls
  // (measured with test/ui/stream-bench.mjs: 14 to 16% of 100 ms windows without new text).
  return Math.max(MIN_RATE, delivery * (EMPTY_RATE + FILL_GAIN * fill));
}

/**
 * One frame: `dt` ms have passed since the last one and `total` characters have been received.
 * Returns how many characters are to be shown now (an integer, never more than `total`).
 */
export function advance(p: Pacer, now: number, dt: number, total: number): number {
  if (p.shown > total) p.shown = total;
  const backlog = total - p.shown;
  if (backlog <= 0) return total;
  if (dt >= STALL_MS) {
    p.shown = total;
    return total;
  }
  let rate = paceRate(p, backlog);
  if (p.endedAt) {
    const left = Math.max(dt, FINISH_MS - (now - p.endedAt));
    rate = Math.max(rate, (backlog / left) * 1000);
  }
  p.shown = Math.min(total, p.shown + (rate * Math.max(0, dt)) / 1000);
  return total - p.shown < 0.5 ? ((p.shown = total), total) : Math.floor(p.shown);
}
