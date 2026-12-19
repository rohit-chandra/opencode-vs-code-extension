/**
 * Agent Smith's moves as pose maths: for a move and the time since it started, how the pose
 * targets of his current mood change (`movePose`), and the same for singing (`singPose`). No
 * Three.js and no DOM, so it can be tested; the props and particles around him are `props.ts`.
 * Which move plays when is decided in `src/shared/avatarMoves.ts`.
 */
import { MOVE_SECONDS } from '../../../src/shared/moveNames';
import type { MoveName } from '../../../src/shared/moveNames';

export { MOVE_SECONDS };

/** The faces a move puts on (a few of the moods' faces, see face.ts); named here so this file needs no DOM types. */
export type MoveFace = 'thinking' | 'excited' | 'happy' | 'sad' | 'waiting' | 'sleepy' | 'speaking';
export type { MoveName };

/** The pose targets of the current frame; a move adds to them or replaces them. */
export interface Pose {
  yaw: number;
  pitch: number;
  roll: number;
  squash: number;
  lift: number;
  earDroop: number;
  ant: number;
  lx: number;
  ly: number;
  lz: number;
  rx: number;
  ry: number;
  rz: number;
  rRotZ: number;
}

/** Applied after the springs, without easing: where he is, extra turns and tilts, the face. */
export interface Extra {
  x: number;
  y: number;
  spin: number;
  tiltX: number;
  tiltZ: number;
  /** 0 hides the laptop while the move plays, 1 leaves it as the mood has it. */
  bench: number;
  face?: MoveFace;
  /** Offsets added to each foot: [left, right]. */
  feet: [{ x: number; y: number; z: number; rx: number }, { x: number; y: number; z: number; rx: number }];
}

export function freshExtra(): Extra {
  return {
    x: 0,
    y: 0,
    spin: 0,
    tiltX: 0,
    tiltZ: 0,
    bench: 1,
    face: undefined,
    feet: [
      { x: 0, y: 0, z: 0, rx: 0 },
      { x: 0, y: 0, z: 0, rx: 0 },
    ],
  };
}

/** Back to no change, in place (called every frame, so nothing is allocated). */
export function resetExtra(e: Extra): void {
  e.x = e.y = e.spin = e.tiltX = e.tiltZ = 0;
  e.bench = 1;
  e.face = undefined;
  for (const f of e.feet) f.x = f.y = f.z = f.rx = 0;
}

export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
export const ease = (x: number): number => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};
/** 0 before a, up to 1 by b, held, down to 0 from c to d. */
export const env = (u: number, a: number, b: number, c: number, d: number): number => (u < b ? ease((u - a) / (b - a)) : u < c ? 1 : 1 - ease((u - c) / (d - c)));
export const mix = (a: number, b: number, k: number): number => a + (b - a) * k;
/** Overshoots a little past 1 and settles: a pop. */
export const easeOutBack = (x: number): number => {
  const t = clamp(x, 0, 1);
  const c = 1.9;
  return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2);
};

/** Hands to a place, blended by k. */
function hands(p: Pose, k: number, l: [number, number, number], r: [number, number, number]): void {
  p.lx = mix(p.lx, l[0], k);
  p.ly = mix(p.ly, l[1], k);
  p.lz = mix(p.lz, l[2], k);
  p.rx = mix(p.rx, r[0], k);
  p.ry = mix(p.ry, r[1], k);
  p.rz = mix(p.rz, r[2], k);
}

/**
 * Sets the pose for one frame of a move.
 * @param u seconds since the move started
 */
export function movePose(name: MoveName, u: number, p: Pose, e: Extra): void {
  const dur = MOVE_SECONDS[name];
  const all = env(u, 0, 0.12, dur - 0.18, dur); // in and out of every move
  switch (name) {
    case 'powerUp': {
      // Crouch and charge, burst up with the shades going on, settle into work.
      const charge = env(u, 0, 0.25, 0.62, 0.72);
      const burst = env(u, 0.62, 0.72, 0.9, 1.2);
      const shake = Math.sin(u * 70) * 0.05 * charge;
      p.squash += -0.15 * charge + 0.12 * burst;
      p.pitch = mix(p.pitch, 0.18, charge);
      p.roll += shake;
      p.yaw = mix(p.yaw, 0, Math.max(charge, burst)) + shake * 0.6;
      p.earDroop = mix(p.earDroop, -0.35, Math.max(charge, burst));
      hands(p, charge, [-0.86, -0.52, 0.38], [0.86, -0.52, 0.38]); // fists at the sides
      hands(p, burst, [-1.22, 0.52, 0.2], [1.22, 0.52, 0.2]); // arms flung out
      p.lift += 0.22 * burst;
      p.ant = mix(p.ant, Math.sin(u * 40) * 0.25, charge);
      e.face = u < 0.66 ? 'thinking' : u < 1.0 ? 'excited' : undefined;
      e.bench = ease((u - 1.0) / 0.4);
      break;
    }
    case 'victory': {
      const right = env(u, 0.0, 0.25, 0.4, 0.6);
      const left = env(u, 0.45, 0.65, 0.85, 1.05);
      e.x = 0.32 * right - 0.32 * left;
      p.roll += -0.12 * right + 0.12 * left;
      e.bench = 1 - all;
      e.face = 'happy';
      // Side steps: the trailing foot lifts and lands.
      const stepR = Math.sin(clamp((u - 0.0) / 0.5, 0, 1) * Math.PI);
      const stepL = Math.sin(clamp((u - 0.45) / 0.5, 0, 1) * Math.PI);
      e.feet[0].y += 0.12 * stepR;
      e.feet[1].y += 0.12 * stepL;
      // Arm pump with the right hand, the left on the hip.
      const pump = u < 1.1 ? 0.45 + Math.abs(Math.sin(u * 9)) * 0.45 : 0.62;
      hands(p, all, [-0.72, -0.25, 0.12], [0.95, pump, 0.35]);
      const spin = ease((u - 1.05) / 0.45);
      e.spin = spin * Math.PI * 2;
      p.lift += Math.sin(clamp((u - 1.05) / 0.45, 0, 1) * Math.PI) * 0.3;
      // Final pose: both arms up.
      hands(p, env(u, 1.5, 1.62, dur - 0.18, dur), [-1.0, 0.65, 0.2], [1.0, 0.65, 0.2]);
      p.yaw = mix(p.yaw, 0, all);
      break;
    }
    case 'bigDance': {
      // Moonwalk: faces right, glides left; one heel up, swapping; then two spins and a pose.
      const glide = clamp(u / 1.8, 0, 1);
      const walking = env(u, 0, 0.15, 1.7, 1.85);
      e.bench = 1 - all;
      e.face = u < 2.2 ? 'happy' : 'excited';
      e.x = mix(0.7, -0.7, glide) * env(u, 0, 0.15, 2.6, 3.0);
      p.yaw = mix(p.yaw, 0.95, walking);
      p.roll += -0.05 * walking;
      p.pitch = mix(p.pitch, -0.08, walking);
      const beat = Math.floor(u / 0.45) % 2;
      const inBeat = (u % 0.45) / 0.45;
      const heel = Math.sin(inBeat * Math.PI) * walking;
      const up = beat === 0 ? 0 : 1;
      const down = 1 - up;
      e.feet[up].y += 0.1 * heel;
      e.feet[up].rx += -0.55 * heel;
      e.feet[up].z += 0.08 * heel;
      e.feet[down].z += -0.2 * heel; // the flat foot slides back
      hands(p, walking, [-0.98, -0.32, -0.1 + Math.sin(u * 7) * 0.12], [0.98, -0.32, 0.5 - Math.sin(u * 7) * 0.12]);
      const spin = ease((u - 1.85) / 0.5);
      e.spin = spin * Math.PI * 4;
      p.yaw = mix(p.yaw, 0, clamp((u - 1.8) / 0.2, 0, 1));
      p.lift += Math.sin(clamp((u - 1.85) / 0.5, 0, 1) * Math.PI) * 0.18;
      const pose = env(u, 2.35, 2.5, dur - 0.15, dur);
      hands(p, pose, [-0.72, -0.18, 0.08], [0.62, 0.9, 0.5]); // hand on hip, the other pointing up
      p.roll += 0.16 * pose;
      p.squash += 0.04 * pose;
      break;
    }
    case 'commit': {
      // Points at a small git graph beside his head; a new commit dot pops on, he nods.
      const point = env(u, 0.05, 0.25, 1.0, 1.3);
      e.bench = 1 - all;
      hands(p, point, [-0.92, -0.3, 0.3], [1.08, 0.75, 0.6]);
      p.yaw = mix(p.yaw, 0.3, point);
      p.pitch = mix(p.pitch, -0.12, point) + 0.16 * env(u, 0.45, 0.52, 0.56, 0.7);
      p.squash += -0.04 * env(u, 0.45, 0.5, 0.55, 0.7);
      e.face = u > 0.48 ? 'happy' : undefined;
      break;
    }
    case 'launch': {
      const wind = env(u, 0, 0.3, 0.33, 0.42);
      const throwK = env(u, 0.33, 0.45, 0.7, 0.95);
      e.bench = 1 - all;
      hands(p, wind, [-0.9, -0.2, 0.4], [1.05, -0.38, -0.35]);
      hands(p, throwK, [-0.95, -0.25, 0.3], [0.7, 1.0, 0.7]);
      p.yaw = mix(p.yaw, 0.45, wind);
      p.yaw = mix(p.yaw, -0.25, throwK);
      p.squash += -0.08 * wind + 0.05 * throwK;
      p.lift += 0.12 * env(u, 0.36, 0.46, 0.5, 0.7);
      p.pitch = mix(p.pitch, -0.2, throwK);
      e.face = u > 0.45 ? 'happy' : 'thinking';
      break;
    }
    case 'pratfall': {
      const trip = env(u, 0, 0.1, 0.12, 0.2);
      const down = env(u, 0.12, 0.42, 1.0, 1.25);
      e.bench = 1 - all;
      p.yaw += Math.sin(u * 50) * 0.2 * trip;
      e.tiltX = -0.75 * down;
      e.tiltZ = 1.05 * down;
      e.y = -0.42 * down;
      e.x = 0.25 * down;
      const flail = u < 0.5 ? Math.sin(u * 30) * 0.3 : 0;
      hands(p, down, [-1.1, 0.35 + flail, 0.3], [1.1, 0.45 - flail, 0.3]);
      e.feet[0].y += 0.12 * down;
      e.feet[1].y += 0.2 * down;
      e.feet[0].rx += 0.5 * down;
      e.feet[1].rx += 0.7 * down;
      p.earDroop = mix(p.earDroop, 0.9, down);
      // Hops back up.
      p.lift += Math.sin(clamp((u - 1.1) / 0.3, 0, 1) * Math.PI) * 0.28;
      e.face = u > 0.2 && u < 1.15 ? 'sad' : u >= 1.15 ? 'happy' : undefined;
      break;
    }
    case 'halt': {
      const out = env(u, 0, 0.14, 0.55, dur);
      e.bench = 1 - all;
      hands(p, out, [-0.92, -0.3, 0.25], [0.28, 0.12, 1.42]);
      p.pitch = mix(p.pitch, -0.06, out);
      p.yaw = mix(p.yaw, 0, out);
      p.squash += -0.03 * out;
      p.earDroop = mix(p.earDroop, -0.3, out);
      e.face = 'thinking';
      break;
    }
    case 'pocketKey': {
      const reach = env(u, 0.05, 0.25, 0.36, 0.5);
      const tuck = env(u, 0.36, 0.5, 0.82, 1.0);
      e.bench = 1 - all;
      hands(p, reach, [-0.95, -0.28, 0.25], [0.62, 0.62, 0.62]);
      hands(p, tuck, [-0.95, -0.28, 0.25], [0.32, -0.36 + (u > 0.6 ? Math.abs(Math.sin((u - 0.6) * 22)) * 0.07 : 0), 1.02]);
      p.pitch = mix(p.pitch, -0.2, reach);
      p.pitch = mix(p.pitch, 0.12, tuck);
      e.face = u > 0.5 ? 'happy' : 'waiting';
      break;
    }
    case 'deepBreath': {
      const float = env(u, 0, 0.35, 1.15, 1.5);
      const inhale = env(u, 0.25, 0.7, 0.8, 1.2);
      e.bench = 1 - all;
      e.y = 0.32 * float;
      p.squash += 0.07 * inhale - 0.02;
      p.pitch = mix(p.pitch, 0.04, float);
      p.yaw = mix(p.yaw, 0, float);
      hands(p, float, [-0.62, -0.48, 0.78], [0.62, -0.48, 0.78]); // hands on the knees
      for (const i of [0, 1]) {
        const side = i ? 1 : -1;
        e.feet[i].x += -side * 0.16 * float;
        e.feet[i].y += 0.22 * float;
        e.feet[i].z += 0.32 * float;
        e.feet[i].rx += 0.4 * float;
      }
      p.earDroop = mix(p.earDroop, 0.3, float);
      e.face = 'sleepy';
      break;
    }
    case 'colourSweep': {
      e.spin = ease(u / 0.5) * Math.PI * 2;
      p.lift += Math.sin(clamp(u / 0.5, 0, 1) * Math.PI) * 0.12;
      p.squash += -0.03 * all;
      break;
    }
    case 'rewind': {
      const k = 1 - Math.pow(1 - clamp(u / 0.6, 0, 1), 3); // fast, then slowing
      e.spin = -k * Math.PI * 3;
      p.lift += Math.sin(clamp(u / 0.6, 0, 1) * Math.PI) * 0.15;
      hands(p, all, [-1.15, 0.1, 0.2], [1.15, 0.1, 0.2]);
      e.face = u > 0.55 ? 'happy' : 'excited';
      break;
    }
    case 'sweat': {
      const glance = env(u, 0.05, 0.2, 0.55, 0.7);
      const scratch = env(u, 0.45, 0.6, 0.85, 1.0);
      p.yaw = mix(p.yaw, -0.45, glance);
      p.pitch = mix(p.pitch, 0.25, glance);
      p.roll += Math.sin(u * 45) * 0.02 * glance;
      hands(p, scratch, [p.lx, p.ly, p.lz], [0.7, 0.82 + Math.sin(u * 40) * 0.05, 0.2]);
      p.earDroop = mix(p.earDroop, 0.45, all);
      e.face = 'waiting';
      break;
    }
    case 'danceRobot': {
      // Stiff, on the beat: each beat snaps to the next pose.
      const beat = Math.floor(u / 0.25);
      const poses: [number, number, number, number, number, number, number][] = [
        // lx ly lz rx ry rz yaw
        [-1.0, 0.25, 0.2, 0.95, -0.35, 0.3, 0.35],
        [-1.0, 0.25, 0.2, 1.0, 0.25, 0.2, 0.35],
        [-0.95, -0.35, 0.3, 1.0, 0.25, 0.2, -0.35],
        [-0.55, 0.05, 0.85, 0.55, 0.05, 0.85, 0],
        [-1.0, 0.25, 0.2, 0.95, -0.35, 0.3, -0.35],
        [-1.0, -0.35, 0.3, 1.0, 0.25, 0.2, 0.35],
        [-0.55, 0.05, 0.85, 0.55, 0.05, 0.85, 0],
        [-1.0, 0.6, 0.2, 1.0, 0.6, 0.2, 0],
      ];
      const q = poses[Math.min(beat, poses.length - 1)];
      hands(p, all, [q[0], q[1], q[2]], [q[3], q[4], q[5]]);
      p.yaw = mix(p.yaw, q[6], all);
      p.roll += (beat % 2 ? 0.06 : -0.06) * all;
      p.squash += (u % 0.25 < 0.06 ? -0.04 : 0) * all;
      e.bench = 1 - all;
      e.face = 'happy';
      break;
    }
    case 'danceTwist': {
      const w = Math.sin(u * 13);
      p.yaw = mix(p.yaw, w * 0.55, all);
      p.roll += -w * 0.1 * all;
      p.squash += (-0.06 + Math.abs(Math.cos(u * 13)) * 0.03) * all;
      e.x = Math.sin(u * 6.5) * 0.18 * all;
      hands(p, all, [-1.05, 0.05 + w * 0.2, 0.3], [1.05, 0.05 - w * 0.2, 0.3]);
      for (const i of [0, 1]) e.feet[i].rx += Math.sin(u * 13 + i * Math.PI) * 0.25 * all;
      e.bench = 1 - all;
      e.face = 'happy';
      break;
    }
    case 'danceFloss': {
      const w = Math.sin(u * 11);
      const behind = Math.cos(u * 11);
      e.x = -w * 0.16 * all;
      p.roll += w * 0.07 * all;
      hands(p, all, [-0.45 + w * 0.6, -0.42, 0.4 + behind * 0.7], [0.45 + w * 0.6, -0.42, 0.4 - behind * 0.7]);
      p.yaw = mix(p.yaw, 0, all);
      e.bench = 1 - all;
      e.face = 'excited';
      break;
    }
  }
}

/**
 * Singing while the user dictates: the mic in his right hand at his mouth, swaying to the beat.
 * @param u seconds since he started singing
 * @param k 0..1, how far he is into the pose (eased in and out by the renderer)
 */
export function singPose(u: number, k: number, p: Pose, e: Extra): void {
  const beat = Math.sin(u * 5.2);
  e.bench = Math.min(e.bench, 1 - k);
  if (k > 0.5) e.face = 'speaking';
  hands(p, k, [-1.08, 0.18 + 0.22 * Math.sin(u * 2.6 + 1), 0.35 + 0.1 * Math.cos(u * 2.6)], [0.42, -0.14, 1.1]);
  p.roll += beat * 0.08 * k;
  p.yaw = mix(p.yaw, Math.sin(u * 2.6) * 0.18, k);
  p.pitch = mix(p.pitch, -0.08, k);
  p.squash += -Math.abs(Math.sin(u * 5.2)) * 0.035 * k;
  p.earDroop = mix(p.earDroop, -0.15 + beat * 0.12, k);
  e.feet[beat > 0 ? 0 : 1].y += 0.05 * Math.abs(beat) * k;
}

/** The small pop as a copy of him splits off (an afterimage for a new sub-agent). @param u seconds since the split */
export function splitPose(u: number, p: Pose): void {
  const pop = env(u, 0, 0.08, 0.15, 0.45);
  p.squash += 0.06 * pop;
  p.lift += 0.08 * pop;
}

/** How long the split pop lasts. */
export const SPLIT_SECONDS = 0.6;
