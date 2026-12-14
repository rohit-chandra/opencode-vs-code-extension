import { describe, expect, it } from 'vitest';
import { BODY_HALF_WIDTH, FOOT, WALK, footStep, layout, project, strideSpeed, walkSpeed } from '../../webview/src/avatar/motion';

describe('avatar motion', () => {
  it('keeps a planted foot moving backwards at one constant speed', () => {
    const dPhase = 0.01;
    const speeds: number[] = [];
    for (let phase = 0.05; phase < Math.PI - 0.05; phase += dPhase) {
      const a = footStep(phase);
      const b = footStep(phase + dPhase);
      expect(a.lift).toBe(0);
      // Model units per second: the phase runs at WALK.rate.
      speeds.push(((a.z - b.z) * WALK.stride) / (dPhase / WALK.rate));
    }
    for (const v of speeds) expect(v).toBeCloseTo(strideSpeed(), 6);
    expect(strideSpeed()).toBeCloseTo((2 * 0.26 * 9.5) / Math.PI, 9);
  });

  it('swings the foot forward through the air and lands where the stance starts', () => {
    expect(footStep(0).z).toBeCloseTo(1);
    expect(footStep(Math.PI - 1e-9).z).toBeCloseTo(-1);
    expect(footStep(Math.PI).z).toBeCloseTo(-1);
    expect(footStep(Math.PI * 1.5)).toEqual({ z: expect.closeTo(0, 9), lift: expect.closeTo(1, 9) });
    expect(footStep(Math.PI * 2 - 1e-9).z).toBeCloseTo(1);
    expect(footStep(Math.PI * 2 - 1e-9).lift).toBeCloseTo(0);
    // Any phase works, also a negative one, and the cycle repeats.
    expect(footStep(-Math.PI / 2)).toEqual(footStep(Math.PI * 1.5));
    expect(footStep(Math.PI * 8.5).z).toBeCloseTo(footStep(Math.PI * 0.5).z);
    // The two feet are half a cycle apart: one is always on the ground.
    for (let p = 0; p < 7; p += 0.1) expect(Math.min(footStep(p).lift, footStep(p + Math.PI).lift)).toBe(0);
  });

  it('walks as fast as the planted foot moves across the screen', () => {
    // He is turned by WALK.yaw, so only sin(yaw) of the stride goes sideways.
    const sideways = strideSpeed() * Math.sin(WALK.yaw);
    expect(walkSpeed).toBeCloseTo(sideways / (2 * BODY_HALF_WIDTH), 3);
    expect(walkSpeed).toBeCloseTo(0.591, 3);
  });

  it('says where he stands in a square canvas', () => {
    expect(BODY_HALF_WIDTH).toBeCloseTo(1.083, 3);
    // The camera looks at the middle of the canvas.
    expect(project(0, 0.22, 0)).toEqual({ x: expect.closeTo(0.5, 9), y: expect.closeTo(0.5, 9) });
    expect(layout.footline).toBeCloseTo(project(0, FOOT.sole, FOOT.z).y, 3);
    // Measured on rendered frames: the soles at 0.83 of the height, the body 0.52 of the width.
    expect(layout).toEqual({ footline: 0.827, bodyWidth: 0.524 });
  });
});
