import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { MovesSetting } from '../../../src/shared/avatarMoves';
import type { AvatarStyle } from '../../../src/shared/protocol';
import type { AvatarHandle } from '../avatar/index';
import type { Mood, WorkKind } from '../avatar/face';
import { useCompanionMoves } from '../companionMoves';
import { vscode } from '../store';
import { Avatar } from './Avatar';

/** What the character can do besides its moods. Optional: an older avatar bundle simply stands still. */
type RoamHandle = AvatarHandle & {
  /** Walk on the spot, turned left (-1) or right (1); 0 stands. */
  setWalk?(dir: -1 | 0 | 1): void;
  setCarried?(on: boolean): void;
  /** Float down under the propeller; `false` lands. */
  setFalling?(on: boolean): void;
};
interface RoamInfo {
  /** Body widths per second. */
  walkSpeed?: number;
  layout?: { bodyWidth?: number; footline?: number };
}

/** The canvas, in CSS pixels. */
const SIZE = 60;
/** Kept free at the box's right end, by the Send button. */
const RIGHT_GAP = 30;
const STROLL_AFTER_MS = 45_000;
// The avatar bundle says where his feet are and how fast he walks; these stand in until it has loaded.
const FOOTLINE = 0.827;
const BODY_WIDTH = 0.524;
/** Body widths per second. */
const WALK_SPEED = 0.591;
/** He comes up to pace, and down from it, in this long. */
const EASE_S = 0.25;
const FALL_PX_PER_S = 180;
/** How far the pointer moves before a press becomes a pick-up. */
const PICK_UP_PX = 4;

const info = (): RoamInfo => (window.OkiAvatar as unknown as RoamInfo | undefined) ?? {};
const reducedMotion = (): boolean => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
/** How long he stands idle before a stroll. The test page shortens it (`data-roam-idle-ms`); the extension never sets it. */
const strollAfter = (): number => Number(document.getElementById('root')?.dataset.roamIdleMs) || STROLL_AFTER_MS;

function savedSpot(): number {
  const state = vscode.getState() as { roamerX?: unknown } | undefined;
  return typeof state?.roamerX === 'number' && state.roamerX >= 0 && state.roamerX <= 1 ? state.roamerX : 1;
}

/**
 * Agent Smith, small, standing on the top edge of the message box. He strolls along the edge
 * when nothing has happened for a while, can be picked up and dropped anywhere in the chat
 * (he floats back down to the edge), and remembers where he stands.
 *
 * Nothing runs while he stands: one timer waits for the next stroll, and an animation frame
 * loop exists only while he walks or falls. Moving him is a transform, never layout.
 */
export function Roamer({ mood, work, style, accent, hidden, gaze, moves }: { mood: Mood; work: WorkKind; style: AvatarStyle; accent?: string; hidden?: boolean; /** Held gaze: he keeps looking there and does not stroll (a turn that waits for background work). */ gaze?: { x: number; y: number }; /** `opencodeHub.avatar.moves`. */ moves?: MovesSetting }) {
  const layer = useRef<HTMLDivElement>(null);
  const el = useRef<HTMLDivElement>(null);
  const handle = useRef<RoamHandle | undefined>(undefined);
  const [poke, setPoke] = useState(0);
  // Where he is: `spot` is his place along the edge (0 left, 1 right); `x`/`y` are the canvas's corner in the layer.
  const at = useRef({ spot: savedSpot(), x: 0, y: 0, mode: 'stand' as 'stand' | 'walk' | 'carried' | 'fall' });
  const raf = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const idle = useRef(false);
  const press = useRef<{ id: number; x: number; y: number; dx: number; dy: number; moved: boolean } | undefined>(undefined);
  // His moves: what calls for one, the manners, copies and aura for sub-agents, singing (companionMoves.ts).
  const act = useCompanionMoves(handle, { moves, hidden: !!hidden, mood, held: () => at.current.mode === 'carried' || at.current.mode === 'fall' });
  /**
   * A move that draws beside him needs a wider canvas: it grows evenly on both sides, so he stays
   * where he is, and the hit area and his place on the edge stay those of the 60 px square.
   */
  const widen = (aspect: number) => {
    const canvas = el.current?.querySelector('canvas');
    if (!canvas) return;
    const w = Math.round(SIZE * Math.max(1, aspect));
    canvas.style.width = w > SIZE ? `${w}px` : '';
    canvas.style.marginLeft = w > SIZE ? `${(SIZE - w) / 2}px` : '';
    if (el.current) el.current.dataset.reach = String(aspect);
  };

  /** The edge he stands on, in the layer's coordinates: how far left and right he may go, and where his feet touch. */
  const edge = () => {
    const frame = layer.current?.getBoundingClientRect();
    const box = layer.current?.parentElement?.querySelector('.input-box')?.getBoundingClientRect();
    if (!frame || !box) return undefined;
    const min = box.left - frame.left;
    const max = Math.max(min, box.right - frame.left - SIZE - RIGHT_GAP);
    const ground = box.top - frame.top - (info().layout?.footline ?? FOOTLINE) * SIZE;
    return { min, max, ground, width: frame.width, height: frame.height };
  };
  const draw = () => {
    const node = el.current;
    if (!node) return;
    node.style.transform = `translate3d(${at.current.x.toFixed(1)}px, ${at.current.y.toFixed(1)}px, 0)`;
    node.dataset.state = at.current.mode;
  };
  /** Put him on the edge at his spot (unless he is in someone's hand or in the air). */
  const stand = () => {
    const e = edge();
    const a = at.current;
    if (!e || a.mode === 'carried' || a.mode === 'fall') return;
    if (a.mode === 'stand') a.x = e.min + a.spot * (e.max - e.min);
    a.x = Math.min(e.max, Math.max(e.min, a.x));
    a.y = e.ground;
    draw();
  };
  const remember = () => {
    const e = edge();
    const a = at.current;
    if (!e) return;
    a.spot = e.max > e.min ? Math.min(1, Math.max(0, (a.x - e.min) / (e.max - e.min))) : 1;
    vscode.setState({ ...((vscode.getState() as object | undefined) ?? {}), roamerX: Number(a.spot.toFixed(3)) });
  };
  /** No stroll for now: the wait is called off, and a walk under way stops where he is. A fall always finishes. */
  const halt = () => {
    clearTimeout(timer.current);
    if (at.current.mode !== 'walk') return;
    cancelAnimationFrame(raf.current);
    handle.current?.setWalk?.(0);
    at.current.mode = 'stand';
    remember();
    draw();
  };

  /**
   * Walk along the edge to `spot`, then call `then`. The avatar walks on the spot and the canvas
   * is moved under him at his pace, easing in and out over a quarter of a second. He only walks
   * while idle (a mood change, a pick-up or a fall ends it), so the canvas moves only while the
   * avatar says he is walking (`data-walk`), and he is asked again when he is not.
   */
  const walkTo = (spot: number, then: () => void) => {
    const a = at.current;
    const e = edge();
    if (!e || a.mode !== 'stand') return;
    const dir = e.min + spot * (e.max - e.min) > a.x ? 1 : -1;
    const speed = (info().walkSpeed ?? WALK_SPEED) * (info().layout?.bodyWidth ?? BODY_WIDTH) * SIZE;
    const canvas = el.current?.querySelector('canvas');
    a.mode = 'walk';
    handle.current?.setWalk?.(dir);
    let last = performance.now();
    let pace = 0;
    let refused = 0;
    const step = (now: number) => {
      const g = edge();
      if (!g || a.mode !== 'walk') return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const goal = g.min + spot * (g.max - g.min);
      const left = (goal - a.x) * dir;
      // An avatar that reports its walk and is not walking: ask again, and give up after a second of asking.
      const walking = canvas?.dataset.walk === undefined || canvas.dataset.walk === (dir > 0 ? 'right' : 'left');
      if (!walking) {
        handle.current?.setWalk?.(dir);
        refused += dt;
        pace = 0;
      } else {
        refused = 0;
        // Full pace, or slower when the rest of the way is shorter than he needs to come to a stop.
        const want = left < speed * EASE_S * 0.5 ? Math.max(0.2, left / (speed * EASE_S * 0.5)) : 1;
        pace += Math.sign(want - pace) * Math.min(Math.abs(want - pace), dt / EASE_S);
        a.x += dir * speed * pace * dt;
      }
      a.y = g.ground;
      if ((goal - a.x) * dir <= 0.3 || refused > 1) {
        if (refused <= 1) a.x = goal;
        a.mode = 'stand';
        handle.current?.setWalk?.(0);
        remember();
        draw();
        return then();
      }
      draw();
      raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
  };
  /** Wait, then stroll: to another spot and (about every other time) back again. */
  const stroll = () => {
    clearTimeout(timer.current);
    if (!idle.current || reducedMotion()) return;
    const wait = strollAfter();
    timer.current = setTimeout(() => {
      const a = at.current;
      if (!idle.current || a.mode !== 'stand' || document.hidden) return stroll();
      const home = a.spot;
      // Somewhere else: at least a quarter of the edge away.
      const far = home > 0.5 ? Math.random() * (home - 0.25) : home + 0.25 + Math.random() * (0.75 - home);
      const back = Math.random() < 0.5;
      walkTo(Math.min(1, Math.max(0, far)), () => {
        if (!back) return stroll();
        timer.current = setTimeout(() => (idle.current ? walkTo(home, stroll) : undefined), Math.min(1500, wait));
      });
    }, wait * (1 + Math.random() * 0.3));
  };

  /** Let go of him: he floats straight down (with a little sway) to the edge below, and stays where he lands. */
  const drop = () => {
    const a = at.current;
    const e = edge();
    handle.current?.setCarried?.(false);
    if (!e) return;
    const x = Math.min(e.max, Math.max(e.min, a.x));
    const land = () => {
      a.x = x;
      a.y = e.ground;
      a.mode = 'stand';
      remember();
      draw();
      stroll();
      act.sync();
    };
    // Below the edge already, or no motion wanted: he is simply put down.
    if (reducedMotion() || a.y >= e.ground) return land();
    a.mode = 'fall';
    handle.current?.setFalling?.(true);
    const started = performance.now();
    let last = started;
    const step = (now: number) => {
      const g = edge();
      if (!g || a.mode !== 'fall') return;
      a.y += FALL_PX_PER_S * Math.min(0.1, (now - last) / 1000);
      a.x = Math.min(g.max, Math.max(g.min, x + Math.sin((now - started) / 260) * 5));
      last = now;
      if (a.y >= g.ground) {
        handle.current?.setFalling?.(false);
        return land();
      }
      draw();
      raf.current = requestAnimationFrame(step);
    };
    draw();
    raf.current = requestAnimationFrame(step);
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || at.current.mode === 'fall') return;
    const frame = layer.current!.getBoundingClientRect();
    press.current = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: e.clientX - frame.left - at.current.x, dy: e.clientY - frame.top - at.current.y, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent) => {
    const p = press.current;
    const a = at.current;
    if (!p || p.id !== e.pointerId) return;
    if (!p.moved) {
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < PICK_UP_PX) return;
      p.moved = true;
      halt();
      a.mode = 'carried';
      handle.current?.setCarried?.(true);
      act.sync();
    }
    const frame = layer.current!.getBoundingClientRect();
    a.x = Math.min(frame.width - SIZE, Math.max(0, e.clientX - frame.left - p.dx));
    a.y = Math.min(frame.height - SIZE, Math.max(0, e.clientY - frame.top - p.dy));
    draw();
  };
  const onPointerUp = (e: PointerEvent) => {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    // The press is over (a late move event must not carry him again), but the click that follows
    // still needs to know whether it was a drag: that is not a poke.
    p.id = -1;
    setTimeout(() => press.current === p && (press.current = undefined), 0);
    if (p.moved) drop();
  };

  // He follows the box: when it grows with the text, and when the view is resized.
  useLayoutEffect(() => {
    stand();
    const app = layer.current?.parentElement;
    const box = app?.querySelector('.input-box');
    if (!app || !box || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(stand);
    ro.observe(app);
    ro.observe(box);
    return () => ro.disconnect();
  }, []);
  // Strolls only while nothing is going on: not while the user types, a reply runs or he sleeps.
  useEffect(() => {
    // Nor while he keeps his eyes on something: he stands and waits with the turn.
    idle.current = mood === 'idle' && !hidden && !gaze;
    if (idle.current) stroll();
    else halt();
    return () => clearTimeout(timer.current);
  }, [mood, hidden, !!gaze]);
  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      clearTimeout(timer.current);
    },
    [],
  );

  return (
    <div class="roamer-layer" ref={layer} style={hidden ? { visibility: 'hidden' } : undefined}>
      <div class="roamer" ref={el} data-state="stand" data-mood={mood}>
        <Avatar
          gaze={gaze}
          mood={mood}
          work={work}
          style={style}
          poke={poke}
          accent={accent}
          onHandle={(h) => {
            handle.current = h;
            // The bundle knows where his feet are; stand him on them.
            if (h) stand();
            if (h) act.sync();
          }}
          onReach={widen}
        />
        <button type="button" class="roamer-hit" aria-label="Agent Smith. Press to say hi; drag to move him; double-click for a dance." onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onClick={() => !press.current?.moved && setPoke((n) => n + 1)} onDblClick={() => !press.current?.moved && act.dance()} />
      </div>
    </div>
  );
}
