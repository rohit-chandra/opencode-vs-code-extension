import { useEffect, useRef, useState } from 'preact/hooks';
import { closeInline, holdBack } from '../../src/shared/streamMarkdown';
import { advance, arrived, createPacer, ended } from '../../src/shared/streamPacing';
import type { Pacer } from '../../src/shared/streamPacing';
import { store } from './store';

const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined;
/** No pacing for someone who asked for less motion, nor while nobody is looking. */
export const still = (): boolean => !!reducedMotion?.matches || document.hidden;

/**
 * A text that appears with more than this at once was not written just now, whatever brought
 * it: it is shown as it is, not played back.
 */
const FRESH_MAX = 4000;

/**
 * The least time between two steps of the reveal, in ms. Each step costs a parse of the last
 * block, a layout and a paint, so the text is not redrawn on every frame: about 30 times a
 * second for a stream that delivers at least that often (it was painted on every delivery
 * before, so this is never more work), about 22 times a second for one that delivers in
 * larger pieces. Both are a little under a whole number of 60 Hz frames, so jitter does not
 * cost a frame.
 */
const STEP_FAST_MS = 30;
const STEP_MS = 46;
const stepMs = (p: Pacer): number => (p.gap > 0 && p.gap < 40 ? STEP_FAST_MS : STEP_MS);

interface Reveal {
  pacer: Pacer;
  /** Characters received when this last rendered. */
  total: number;
  /** Characters shown. */
  shown: number;
  frame: number;
  at: number;
}

/**
 * The part of a streaming text that is on screen now.
 *
 * Text is revealed at an even pace however the provider chunks it (`streamPacing.ts`), and
 * what is revealed is always Markdown that will keep its shape (`streamMarkdown.ts`). The
 * view state always holds the whole text; only what is drawn runs behind, by a fraction of a
 * second. One animation frame callback runs while there is something left to reveal and
 * none when there is not.
 *
 * `partial` is true while the result is not the finished text.
 */
export function useReveal(text: string, streaming: boolean): { text: string; partial: boolean } {
  const ref = useRef<Reveal | undefined>(undefined);
  const [, redraw] = useState(0);
  const now = performance.now();
  if (!ref.current) {
    // Paced from its first character only if the stream has just brought it (not a conversation being opened).
    const start = streaming && store.streamed && text.length <= FRESH_MAX && !still() ? 0 : text.length;
    ref.current = { pacer: createPacer(start), total: start, shown: start, frame: 0, at: now };
  }
  const r = ref.current;
  if (still() || (!streaming && r.shown >= r.total)) {
    // Not animated: a finished reply, or one that was replaced by its final text.
    r.pacer.shown = r.shown = r.total = text.length;
  } else {
    if (text.length > r.total) arrived(r.pacer, now, text.length - r.total);
    r.total = text.length;
    if (!streaming) ended(r.pacer, now);
    // The first characters of a delivery show in the frame they arrive in.
    if (!r.frame && r.shown < r.total && now - r.at >= stepMs(r.pacer)) {
      r.shown = advance(r.pacer, now, Math.min(now - r.at, STEP_MS), r.total);
      r.at = now;
    }
    r.shown = Math.min(r.shown, r.total);
  }

  useEffect(() => {
    if (r.frame || r.pacer.shown >= r.total) return;
    const tick = (t: number): void => {
      if (t - r.at < stepMs(r.pacer)) {
        r.frame = requestAnimationFrame(tick);
        return;
      }
      r.frame = 0;
      const shown = advance(r.pacer, t, t - r.at, r.total);
      r.at = t;
      if (r.pacer.shown < r.total) r.frame = requestAnimationFrame(tick);
      if (shown !== r.shown) {
        r.shown = shown;
        redraw((n) => n + 1);
      }
    };
    r.frame = requestAnimationFrame(tick);
  });
  useEffect(
    () => () => {
      if (r.frame) cancelAnimationFrame(r.frame);
      r.frame = 0;
    },
    [],
  );

  if (!streaming && r.shown >= text.length) return { text, partial: false };
  let cut = Math.min(r.shown, text.length);
  // Never between the two halves of a character outside the basic plane (an emoji).
  if (cut > 0 && cut < text.length && (text.charCodeAt(cut - 1) & 0xfc00) === 0xd800) cut--;
  const prefix = cut < text.length ? text.slice(0, cut) : text;
  const safe = holdBack(prefix);
  // What is received but not shown yet tells a link from a bracket (see closeInline).
  return { text: safe < prefix.length ? closeInline(prefix.slice(0, safe)) : closeInline(prefix, text.slice(cut, cut + 400)), partial: true };
}
