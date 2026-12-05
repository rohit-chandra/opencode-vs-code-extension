import { describe, expect, it } from 'vitest';
import { FINISH_MS, advance, arrived, createPacer, ended, paceRate } from '../../src/shared/streamPacing';

/** Deterministic random numbers. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAME = 1000 / 60;

/** Play a stream of `total` characters through the pacer at 60 frames a second. */
function play(size: [number, number], gap: [number, number], total: number, seed: number) {
  const rand = rng(seed);
  const arrivals: [number, number][] = [];
  for (let t = 0, n = 0; n < total; ) {
    t += gap[0] + rand() * (gap[1] - gap[0]);
    n = Math.min(total, n + Math.round(size[0] + rand() * (size[1] - size[0])));
    arrivals.push([t, n]);
  }
  const end = arrivals[arrivals.length - 1][0];
  const p = createPacer();
  const perFrame: number[] = [];
  let received = 0;
  let next = 0;
  let shown = 0;
  let stalled = 0;
  let worstLag = 0;
  let doneAt = -1;
  for (let now = 0; doneAt < 0 && now < end + 5000; now += FRAME) {
    let added = 0;
    while (next < arrivals.length && arrivals[next][0] <= now) {
      added += arrivals[next][1] - received;
      received = arrivals[next][1];
      next++;
    }
    if (added) arrived(p, now, added);
    if (next === arrivals.length) ended(p, end);
    const before = shown;
    shown = advance(p, now, FRAME, received);
    expect(shown).toBeGreaterThanOrEqual(before);
    expect(shown).toBeLessThanOrEqual(received);
    if (now >= arrivals[0][0]) {
      perFrame.push(shown - before);
      // A frame with text waiting that showed none of it.
      if (shown === before && shown < received) stalled++;
    }
    // How long ago the first character that is not on screen yet arrived.
    const waiting = arrivals.find((a) => a[1] > shown);
    if (waiting && waiting[0] <= now) worstLag = Math.max(worstLag, now - waiting[0]);
    if (shown >= total) doneAt = now;
  }
  // Characters shown in each 100 ms.
  const windows: number[] = [];
  for (let i = 0; i < perFrame.length; i += 6) windows.push(perFrame.slice(i, i + 6).reduce((a, b) => a + b, 0));
  const mean = windows.reduce((a, b) => a + b, 0) / windows.length;
  const sd = Math.sqrt(windows.reduce((a, b) => a + (b - mean) ** 2, 0) / windows.length);
  return { unevenness: sd / mean, empty: windows.filter((w) => w === 0).length / windows.length, largest: Math.max(...perFrame), stalled, worstLag, finish: doneAt - end, shown };
}

describe('stream pacing', () => {
  it('turns bursty chunks into an even flow', () => {
    // What Gemini-style providers send: a paragraph every half second or so.
    const r = play([150, 600], [300, 900], 6000, 22);
    expect(r.shown).toBe(6000);
    // Painted as they arrive, these chunks leave about 80% of all 100 ms windows empty.
    expect(r.empty).toBeLessThan(0.05);
    expect(r.unevenness).toBeLessThan(0.8);
    // Never a whole chunk in one frame.
    expect(r.largest).toBeLessThan(60);
    expect(r.stalled).toBe(0);
  });

  it('never falls far behind, however fast the stream is', () => {
    expect(play([150, 600], [300, 900], 6000, 22).worstLag).toBeLessThan(1000);
    expect(play([800, 2000], [200, 400], 40_000, 5).worstLag).toBeLessThan(600);
    expect(play([20, 90], [30, 120], 11_500, 33).worstLag).toBeLessThan(250);
  });

  it('adds next to nothing to a stream that is already even', () => {
    const r = play([2, 6], [10, 30], 2400, 11);
    expect(r.worstLag).toBeLessThan(60);
    expect(r.unevenness).toBeLessThan(0.35);
  });

  it('shows everything shortly after the stream has ended', () => {
    for (const [size, gap, seed] of [[[150, 600], [300, 900], 22], [[800, 2000], [200, 400], 5], [[2, 6], [10, 30], 11]] as [[number, number], [number, number], number][]) {
      const r = play(size, gap, 5000, seed);
      expect(r.finish).toBeLessThanOrEqual(FINISH_MS + 2 * FRAME);
    }
  });

  it('reveals a first delivery at once, over a fraction of a second', () => {
    const p = createPacer();
    arrived(p, 1000, 400);
    let frames = 0;
    let shown = 0;
    for (let now = 1000; shown < 400; now += FRAME, frames++) shown = advance(p, now, FRAME, 400);
    expect(advance(createPacerWith(400), 1000, FRAME, 400)).toBeGreaterThan(0);
    expect(frames).toBeGreaterThan(8);
    expect(frames * FRAME).toBeLessThan(1500);
  });

  it('speeds up with the backlog and never drops below a readable minimum', () => {
    const p = createPacer();
    arrived(p, 0, 300);
    arrived(p, 500, 300);
    arrived(p, 1000, 300);
    expect(paceRate(p, 0)).toBe(0);
    expect(paceRate(p, 1)).toBeGreaterThanOrEqual(90);
    // Three quarters of a delivery waiting: as fast as the stream delivers (600 characters a second).
    expect(paceRate(p, 225)).toBeCloseTo(600, 0);
    expect(paceRate(p, 3000)).toBeGreaterThan(paceRate(p, 300) * 5);
  });

  it('shows the text as it is after a long pause, and follows a text that got shorter', () => {
    const p = createPacer();
    arrived(p, 0, 5000);
    // The view was hidden for a while: no playing back what was missed.
    expect(advance(p, 3000, 3000, 5000)).toBe(5000);
    expect(advance(p, 3016, 16, 1200)).toBe(1200);
    expect(p.shown).toBe(1200);
  });
});

function createPacerWith(waiting: number) {
  const p = createPacer();
  arrived(p, 1000, waiting);
  return p;
}
