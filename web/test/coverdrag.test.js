import { describe, it, expect } from 'vitest';
import { coverEnds, dragAxis } from '../src/three/coverdrag.js';

const xy = (v) => [v.x, v.y];

describe('dragging a cover in the model (three/coverdrag.js)', () => {
  it('cloth curtains gather to their opening side; a centre-opening one by the half pressed', () => {
    expect(xy(coverEnds({ type: 'curtain', open: 'left', length: 2 }).gather)[0]).toBe(-1);
    expect(xy(coverEnds({ type: 'curtain', open: 'right', length: 2 }).gather)[0]).toBe(1);
    const centre = (x) => coverEnds({ type: 'curtain', open: 'center', length: 2 }, x);
    expect(centre(-0.3).shut.x).toBe(-1);
    expect(centre(0.3).shut.x).toBe(1);
    expect(centre(0.3).gather.x).toBe(0);
    // default: both panels part from the middle, each to its own side
    const both = coverEnds({ type: 'curtain', length: 2 }, -0.5);
    expect([both.gather.x, both.shut.x]).toEqual([-1, 0]);
  });

  it('roller and day-night shades open upwards', () => {
    for (const kind of ['roller', 'dayNight']) {
      const { gather, shut } = coverEnds({ type: 'curtain', kind, y: 2.5, bottom: 0.1 });
      expect([gather.y, shut.y]).toEqual([2.5, 0.1]);
    }
  });

  it('a skylight shade slides along its tilted depth', () => {
    const flat = coverEnds({ type: 'skylight', depth: 2, y: 3 });
    expect([flat.gather.z, flat.shut.z]).toEqual([-1, 1]);
    expect(flat.gather.y).toBeCloseTo(3, 9);
    const tilted = coverEnds({ type: 'skylight', depth: 2, y: 3, tilt: 30 });
    expect(tilted.gather.y).toBeLessThan(3);
    expect(tilted.shut.y).toBeGreaterThan(3);
  });

  it('a drag along the way of opening moves the cover; across it turns the view', () => {
    const open = { x: 100, y: 0 }, shut = { x: 0, y: 0 };
    expect(dragAxis(open, shut, 10, 2)).toEqual({ dir: { x: 1, y: 0 }, len: 100 });
    expect(dragAxis(open, shut, -10, 3)).not.toBeNull(); // closing: the same axis
    expect(dragAxis(open, shut, 3, 10)).toBeNull();
  });

  it('a cover too small on screen, or behind the camera, is not dragged', () => {
    expect(dragAxis({ x: 20, y: 0 }, { x: 0, y: 0 }, 10, 0)).toBeNull();
    expect(dragAxis(null, { x: 0, y: 0 }, 10, 0)).toBeNull();
  });
});
