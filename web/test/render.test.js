// house3d: the pure parts of the render polish: TAA blend weights, room-light pools,
// night looks and the per-device night-look / TAA preferences.
import { describe, it, expect, beforeEach } from 'vitest';
import * as THREE from 'three';
import { blendWeight, matricesDiffer, SETTLE } from '../src/three/taa.js';
import { poolRadius, poolWeights } from '../src/three/roomlight.js';
import { lookParams, NIGHT_LOOKS, DEFAULT_NIGHT_LOOK } from '../src/three/nightlook.js';
import { nightLook, setNightLook, GFX_PRESETS } from '../src/prefs.js';

describe('TAA blend weight (three/taa.js)', () => {
  it('no history: the new frame as it is', () => {
    expect(blendWeight(0, { moving: true })).toBe(1);
    expect(blendWeight(0)).toBe(1);
  });
  it('moving: a running average down to 0.1', () => {
    expect(blendWeight(1, { moving: true })).toBe(0.5);
    expect(blendWeight(3, { moving: true })).toBe(0.25);
    expect(blendWeight(50, { moving: true })).toBeCloseTo(0.1);
  });
  it('the scene changing (lamps fading): never below 0.25, moving or not', () => {
    expect(blendWeight(50, { reactive: true })).toBe(0.25);
    expect(blendWeight(50, { moving: true, reactive: true })).toBe(0.25);
  });
  it('still: the settle ramp 1/4, 1/3, 1/2 ends on the plain frame', () => {
    const ramp = Array.from({ length: SETTLE + 1 }, (_, still) => blendWeight(50, { still }));
    expect(ramp).toEqual([1 / 4, 1 / 3, 1 / 2, 1, 1]);
    // the ramp ends at weight 1 whatever came before: the still picture is exactly the new frame
    expect(blendWeight(50, { still: SETTLE - 1 })).toBe(1);
  });
  it('camera matrices: float noise is not a movement', () => {
    const a = new THREE.Matrix4().makePerspective(-1, 1, 1, -1, 0.5, 120);
    const b = a.clone();
    expect(matricesDiffer(a, b)).toBe(false);
    b.elements[0] *= 1 + 1e-9;
    expect(matricesDiffer(a, b)).toBe(false);
    b.multiply(new THREE.Matrix4().makeRotationY(0.0005)); // 0.03°
    expect(matricesDiffer(a, b)).toBe(true);
  });
});

describe('room light pools (three/roomlight.js)', () => {
  // a 4 x 3 m room in 25 cm cells
  const cells = () => {
    const xs = [], zs = [];
    for (let z = 0.125; z < 3; z += 0.25) for (let x = 0.125; x < 4; x += 0.25) { xs.push(x); zs.push(z); }
    return { xs: Float32Array.from(xs), zs: Float32Array.from(zs) };
  };
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const at = ({ xs, zs }, w, x, z) => {
    let best = 0;
    for (let i = 1; i < xs.length; i++) if (Math.hypot(xs[i] - x, zs[i] - z) < Math.hypot(xs[best] - x, zs[best] - z)) best = i;
    return w[best];
  };

  it('radius grows with the lamp height, within limits', () => {
    expect(poolRadius(0.5)).toBe(0.4);
    expect(poolRadius(2)).toBeCloseTo(0.6);
    expect(poolRadius(2.8)).toBeCloseTo(0.84);
    expect(poolRadius(6)).toBe(0.85);
  });
  it('no lamp lit: even (all 1)', () => {
    const c = cells();
    expect([...poolWeights(c.xs, c.zs, [])].every((x) => x === 1)).toBe(true);
  });
  it('one lamp: brightest under it, the room keeps its mean', () => {
    const c = cells();
    const w = poolWeights(c.xs, c.zs, [{ x: 1, z: 1.5, r: 1, e: 2 }]);
    expect(mean(w)).toBeCloseTo(1, 1);
    expect(at(c, w, 1, 1.5)).toBeGreaterThan(2);
    expect(at(c, w, 3.9, 0.1)).toBeLessThan(0.5);
    expect(Math.min(...w)).toBeGreaterThanOrEqual(0.2);
  });
  it('two lamps: the brighter one has the brighter pool; the shares count, not their scale', () => {
    const c = cells();
    const w = poolWeights(c.xs, c.zs, [{ x: 1, z: 1.5, r: 1, e: 3 }, { x: 3, z: 1.5, r: 1, e: 1 }]);
    expect(at(c, w, 1, 1.5)).toBeGreaterThan(at(c, w, 3, 1.5));
    const w2 = poolWeights(c.xs, c.zs, [{ x: 1, z: 1.5, r: 1, e: 6 }, { x: 3, z: 1.5, r: 1, e: 2 }]);
    expect([...w2]).toEqual([...w]);
  });
  it('evenly spread lamps: nearly even light', () => {
    const c = cells();
    const lamps = [];
    for (let x = 0.5; x < 4; x += 1) for (let z = 0.5; z < 3; z += 1) lamps.push({ x, z, r: 1.1, e: 1 });
    const w = poolWeights(c.xs, c.zs, lamps);
    expect(Math.max(...w) / Math.min(...w)).toBeLessThan(2.5); // the corners a little darker
  });
});

describe('night looks (three/nightlook.js)', () => {
  it('soft at night is the v3 look', () => {
    expect(lookParams('soft', 0)).toEqual({ exposure: 1.05, glow: 0.3, threshold: 1.1, roomLight: 1, outdoor: 0.25, sky: 0.42, moon: 0.6 });
  });
  it('soft keeps v3 by day too (exposure 1.05 + 0.2 day, sky 0.42 + 0.75 day, moon 0.6 (1 - day))', () => {
    const p = lookParams('soft', 0.5);
    expect(p.exposure).toBeCloseTo(1.15);
    expect(p.sky).toBeCloseTo(0.795);
    expect(p.moon).toBeCloseTo(0.3);
  });
  it('bright is brighter by night: exposure, room light, glow, garden, moon', () => {
    const s = lookParams('soft', 0), b = lookParams('bright', 0);
    expect(b.exposure).toBeGreaterThan(s.exposure);
    expect(b.roomLight).toBeGreaterThan(s.roomLight);
    expect(b.glow).toBeGreaterThanOrEqual(2 * s.glow);
    expect(b.threshold).toBeGreaterThanOrEqual(s.threshold); // the brighter floors do not haze
    expect(b.outdoor).toBeGreaterThan(s.outdoor);
    expect(b.moon).toBeGreaterThan(s.moon);
  });
  it('by full day both looks are the same', () => {
    expect(lookParams('bright', 1)).toEqual(lookParams('soft', 1));
    expect(lookParams('bright', 3)).toEqual(lookParams('soft', 1));
  });
  it('an unknown look is the default', () => {
    expect(DEFAULT_NIGHT_LOOK).toBe('soft');
    expect(lookParams('neon', 0)).toEqual(lookParams('soft', 0));
    expect(Object.keys(NIGHT_LOOKS)).toEqual(['soft', 'bright']);
  });
});

describe('per-device preferences (prefs.js)', () => {
  beforeEach(() => localStorage.clear());
  it('night look: soft until set, kept on this device', () => {
    expect(nightLook()).toBe('soft');
    expect(setNightLook('bright')).toBe('bright');
    expect(localStorage.getItem('house3d.night')).toBe('bright');
    expect(nightLook()).toBe('bright');
  });
  it('night look: the default is stored as nothing; junk falls back to soft', () => {
    setNightLook('bright');
    expect(setNightLook('soft')).toBe('soft');
    expect(localStorage.getItem('house3d.night')).toBe(null);
    localStorage.setItem('house3d.night', 'disco');
    expect(nightLook()).toBe('soft');
    expect(setNightLook('disco')).toBe('soft');
  });
  it('TAA only on the full tier', () => {
    expect(GFX_PRESETS.full.taa).toBe(true);
    expect(GFX_PRESETS.balanced.taa).toBe(false);
    expect(GFX_PRESETS.low.taa).toBe(false);
  });
});
