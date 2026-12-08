import { describe, it, expect } from 'vitest';
import { stairPath } from '../src/three/walk.js';

// Two sample stairs: a switchback (two flights and a landing slab between them) and an L-shaped
// stair (up, a quarter turn on the landing, up again).
const switchback = [
  { type: 'stairs', pos: [2.0, 3.3], rot: 0, width: 1.0, depth: 2.6, height: 1.45, level: 'f1', color: '#6b4a2f' },
  { type: 'slab', pos: [2.5, 1.5], rot: 0, width: 2.0, depth: 1.0, height: 1.45, level: 'f1', color: '#6b4a2f' },
  { type: 'stairs', pos: [3.0, 3.3], rot: 180, width: 1.0, depth: 2.6, height: 1.45, y: 1.45, level: 'f1', color: '#6b4a2f' },
];
const ell = [
  { type: 'stairs', pos: [5.0, 3.4], rot: 0, width: 1.0, depth: 2.4, height: 1.4, level: 'f2', color: '#6b4a2f' },
  { type: 'slab', pos: [5.0, 1.7], width: 1.0, depth: 1.0, height: 1.4, level: 'f2', color: '#6b4a2f' },
  { type: 'stairs', pos: [3.75, 1.7], rot: 90, width: 1.0, depth: 1.5, height: 1.4, y: 1.4, level: 'f2', color: '#6b4a2f' },
  // another slab on the floor (a low platform): not at the flights' height, never the landing
  { type: 'slab', pos: [1.5, 4.0], rot: 0, width: 1.6, depth: 1.2, height: 0.2, level: 'f2', color: '#cfd4d8' },
];

const near = (p, x, z, y) => {
  expect(p.x).toBeCloseTo(x, 5);
  expect(p.z).toBeCloseTo(z, 5);
  if (y !== undefined) expect(p.y).toBeCloseTo(y, 5);
};

describe('stairPath', () => {
  it('chains a switchback through its landing', () => {
    const p = stairPath({ furniture: switchback }, 'f1');
    expect(p.pts).toHaveLength(5);
    near(p.pts[0], 2.0, 4.6, 0);       // foot of flight A (steps on at +z)
    near(p.pts[1], 2.0, 2.0, 1.45);    // top of flight A
    near(p.pts[2], 2.5, 1.5, 1.45);    // the landing slab's middle, where the climb turns
    expect(p.pts[2].landing).toBe(true);
    near(p.pts[3], 3.0, 2.0, 1.45);    // foot of flight B (rot 180: steps on at -z)
    near(p.pts[4], 3.0, 4.6, 2.9);     // top of flight B, on the floor above
    near(p.foot, 2.0, 4.6);
    near(p.top, 3.0, 4.6);
    expect(p.top.dir.z).toBeCloseTo(1, 5); // the climb arrives walking towards +z
  });

  it('chains an L-shaped stair, turning a quarter on the landing', () => {
    const p = stairPath({ furniture: ell }, 'f2');
    expect(p.pts).toHaveLength(5);
    near(p.pts[0], 5.0, 4.6, 0);
    near(p.pts[1], 5.0, 2.2, 1.4);
    near(p.pts[2], 5.0, 1.7, 1.4);
    expect(p.pts[2].landing).toBe(true);
    near(p.pts[3], 4.5, 1.7, 1.4);     // flight B (rot 90) steps on at +x
    near(p.pts[4], 3.0, 1.7, 2.8);     // …and arrives towards -x, on the floor above
    expect(p.top.dir.x).toBeCloseTo(-1, 5);
  });

  it('walks a straight single flight with no landing', () => {
    const p = stairPath({ furniture: [switchback[0]] }, 'f1');
    expect(p.pts).toHaveLength(2);
    near(p.pts[0], 2.0, 4.6, 0);
    near(p.pts[1], 2.0, 2.0, 1.45);
  });

  it('is null on a floor without stairs', () => {
    expect(stairPath({ furniture: ell }, 'f1')).toBeNull();
    expect(stairPath({ furniture: [] }, 'f3')).toBeNull();
  });
});
