import { describe, it, expect } from 'vitest';
import { windowsByRoom, sunGeometry } from '../src/three/daylight.js';
import { plan } from './fixtures.js';

describe('window daylight (three/daylight.js)', () => {
  it('a window on an outer wall lights its room, facing out; one between two rooms lights none', () => {
    const wins = windowsByRoom(plan());
    expect([...wins.keys()]).toEqual(['living']);
    const [w] = wins.get('living');
    expect([w.nx, w.nz]).toEqual([0, -1]); // the outside is at z < 0
    expect(w.area).toBeCloseTo(2 * (2.1 - 0.85), 9);
    expect(w.mid).toEqual([2, 0]);
  });
});

describe('sun geometry', () => {
  it('azimuth 0 is true north (plan up = -z when north = 0), elevation sets the height', () => {
    const g = sunGeometry({ azimuth: 0, elevation: 30 }, 0);
    expect(g.dir.z).toBeLessThan(0);
    expect(g.dir.x).toBeCloseTo(0, 9);
    expect(g.dir.y).toBeCloseTo(0.5, 9);
    expect(g.day).toBe(1); // full day from 25°
  });
  it('east is +x on an unturned plan; a plan turned 90° moves north to +x', () => {
    expect(sunGeometry({ azimuth: 90, elevation: 10 }, 0).dir.x).toBeGreaterThan(0.9);
    expect(sunGeometry({ azimuth: 0, elevation: 10 }, 90).dir.x).toBeGreaterThan(0.9);
  });
  it('twilight and night', () => {
    expect(sunGeometry({ azimuth: 200, elevation: 10 }, 0).day).toBeCloseTo(0.4, 9);
    const below = sunGeometry({ azimuth: 200, elevation: -5 }, 0);
    expect([below.up, below.day]).toEqual([0, 0]);
    expect(sunGeometry(null).up).toBe(0);
  });
});
