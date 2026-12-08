import { describe, it, expect } from 'vitest';
import { createFrameCap, createDynRes } from '../src/three/pacing.js';

const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m }; };

describe('frame-rate cap (three/pacing.js)', () => {
  const drawn = (fps, hz, n = 240) => {
    const cap = createFrameCap(() => fps);
    let count = 0;
    for (let i = 0; i < n; i++) if (!cap.skips(i * (1000 / hz))) count++;
    return count;
  };
  it('no cap: every refresh draws', () => expect(drawn(0, 120)).toBe(240));
  // the first refresh draws at once, then the cap's rhythm: 1 + every other one
  it('60 fps on a 120 Hz screen: every other refresh', () => expect(drawn(60, 120)).toBe(121));
  it('60 fps on a 90 Hz screen: two of every three', () => {
    const n = drawn(60, 90, 90);
    expect(n).toBeGreaterThanOrEqual(60);
    expect(n).toBeLessThanOrEqual(61);
  });
  it('60 fps on a 60 Hz screen with jitter: none skipped', () => {
    const cap = createFrameCap(() => 60);
    let skipped = 0;
    for (let i = 0; i < 120; i++) if (cap.skips(i * 16.67 + (i % 2 ? 0.8 : -0.8))) skipped++;
    expect(skipped).toBe(0);
  });
  it('the first refresh after idle draws at once', () => {
    const cap = createFrameCap(() => 60);
    cap.skips(0);
    cap.wake();
    expect(cap.skips(5000)).toBe(false);
  });
});

describe('dynamic resolution governor', () => {
  // frames every `iv` ms, cpu ms of them on the CPU
  const run = (d, n, iv, cpu, t0 = 0) => { let t = t0; for (let i = 0; i < n; i++) { t += iv; d.govern(t, cpu); } return t; };

  it('slow GPU-bound frames step the scale down, never below the floor', () => {
    const d = createDynRes({ min: () => 0.5, maxFps: () => 0, storage: memory() });
    run(d, 2, 16.7, 2); // learns the 60 Hz refresh
    run(d, 200, 30, 4, 100);
    expect(d.scale()).toBe(0.5);
  });

  it('CPU-bound slowness does not lower the resolution', () => {
    const d = createDynRes({ min: () => 0.5, maxFps: () => 0, storage: memory() });
    run(d, 2, 16.7, 2);
    run(d, 100, 30, 25, 100);
    expect(d.scale()).toBe(1);
  });

  it('frames back on time with room to spare step it up again', () => {
    const s = memory();
    s.setItem('house3d.dynres', '0.5');
    const d = createDynRes({ min: () => 0.25, maxFps: () => 0, storage: s });
    expect(d.raw).toBe(0.5);
    run(d, 400, 16.7, 2);
    expect(d.raw).toBeGreaterThan(0.5);
  });

  it('a pause or the first frame of a movement is not timed', () => {
    const d = createDynRes({ min: () => 0.5, maxFps: () => 0, storage: memory() });
    d.govern(0, 1);
    d.govern(500, 1); // a 500 ms gap
    expect(d.refresh).toBeCloseTo(1000 / 60, 6);
  });

  it('still: keeps the settled scale on the device', () => {
    const s = memory();
    const d = createDynRes({ min: () => 0.5, maxFps: () => 0, storage: s });
    run(d, 2, 16.7, 2);
    run(d, 50, 30, 4, 100);
    d.still();
    expect(Number(s.getItem('house3d.dynres'))).toBe(d.raw);
    expect(d.raw).toBeLessThan(1);
  });

  it('min() of 1 (no motion resolution) keeps it sharp', () => {
    const d = createDynRes({ min: () => 1, maxFps: () => 0, storage: memory() });
    run(d, 2, 16.7, 2);
    run(d, 100, 40, 2, 100);
    expect(d.scale()).toBe(1);
  });
});
