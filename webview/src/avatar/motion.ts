/**
 * The numbers behind Agent Smith's body and walk, kept free of Three.js and the DOM so they can
 * be tested, and so the host can be told where he stands and how fast he walks.
 */

/** The camera that frames him; the scene is built around these numbers. */
export const CAMERA = { fov: 30, y: 0.4, z: 7.7, lookY: 0.22 } as const;

/** Silhouette of the body: t runs from the bottom (0) to the top (π). Chubbier towards the feet. */
export function profile(t: number): [radius: number, y: number] {
  const sin = Math.sin(t);
  const cos = Math.cos(t);
  return [sin * (1 + (0.16 * (1 + cos)) / 2), -cos * 0.96];
}

/** Half the width of the body at its widest, in model units. */
export const BODY_HALF_WIDTH = (() => {
  let max = 0;
  for (let i = 0; i <= 2000; i++) max = Math.max(max, profile((Math.PI * i) / 2000)[0]);
  return max;
})();

/** Where the feet rest: the centre of a foot, and the height its sole touches the ground at. */
export const FOOT = { x: 0.44, y: 0.06, z: 0.3, sole: -1.075 } as const;

export const WALK = {
  /** How far he turns towards the side he walks to, in radians. */
  yaw: 0.95,
  /** Phase speed in radians per second; one full turn is a step with each foot. */
  rate: 9.5,
  /** How far a foot reaches in front of and behind its resting place, in model units. */
  stride: 0.26,
  /** How high a foot comes off the ground mid-swing. */
  lift: 0.16,
} as const;

/**
 * One foot through a walk cycle. The first half of the cycle is the stance: the foot is on the
 * ground and moves backwards at a constant speed, which is what lets the host move the canvas at
 * a constant speed without the foot sliding. The second half swings it forward through the air.
 * @returns z: -1 (fully behind) .. 1 (fully in front); lift: 0 (on the ground) .. 1.
 */
export function footStep(phase: number): { z: number; lift: number } {
  const u = (((phase / (Math.PI * 2)) % 1) + 1) % 1;
  if (u < 0.5) return { z: 1 - 4 * u, lift: 0 };
  const v = (u - 0.5) * 2;
  return { z: -Math.cos(Math.PI * v), lift: Math.sin(Math.PI * v) };
}

/** Speed of a planted foot relative to the body, in model units per second. */
export function strideSpeed(stride: number = WALK.stride, rate: number = WALK.rate): number {
  // Twice the stride, front to back, in half a cycle.
  return (2 * stride) / (Math.PI / rate);
}

/** Where a point of the model lands in a square canvas, as fractions of its size from the top left. */
export function project(x: number, y: number, z: number): { x: number; y: number } {
  const tilt = Math.atan2(CAMERA.y - CAMERA.lookY, CAMERA.z);
  const dy = y - CAMERA.y;
  const dz = CAMERA.z - z;
  const depth = dz * Math.cos(tilt) - dy * Math.sin(tilt);
  const up = dy * Math.cos(tilt) + dz * Math.sin(tilt);
  const half = Math.tan((CAMERA.fov * Math.PI) / 360) * depth;
  return { x: 0.5 + x / half / 2, y: 0.5 - up / half / 2 };
}

const round = (v: number): number => Math.round(v * 1000) / 1000;

/** Geometry of the character inside a square canvas, as fractions of the canvas size. */
export const layout = {
  /** Where the soles touch the ground, from the top. */
  footline: round(project(0, FOOT.sole, FOOT.z).y),
  /** How wide the body is (without the hands, which reach a little further out). */
  bodyWidth: round(project(BODY_HALF_WIDTH, 0, 0).x - project(-BODY_HALF_WIDTH, 0, 0).x),
};

/**
 * How far he travels per second while walking, in body widths, so the planted foot stays where
 * it is on screen. He walks turned by WALK.yaw, so only that share of the stride goes sideways.
 */
export const walkSpeed = round((strideSpeed() * Math.sin(WALK.yaw)) / (2 * BODY_HALF_WIDTH));
