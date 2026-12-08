// house3d: frame pacing of the 3D stage (three/world.js): the frame-rate cap and the dynamic
// resolution governor. Plain logic on timestamps (no three.js), so it is unit-tested.

/**
 * Frame-rate cap (G.maxFps, 0 = none; Display: "Lock to 60 fps"). On a 120 Hz screen the stage
 * would otherwise redraw 120 times a second while anything moves; an accumulator skips refreshes
 * so it averages maxFps on any refresh rate (90 Hz: two of every three).
 * @param {() => number} maxFps
 */
export function createFrameCap(maxFps) {
  let acc = 0;
  let last = 0;
  return {
    /** True when the refresh at `now` (ms) is to be skipped. */
    skips(now) {
      const fps = maxFps();
      if (!(fps > 0)) return false;
      const iv = 1000 / fps;
      acc += last ? now - last : iv; // first frame after idle: draw at once
      last = now;
      if (acc < iv - 1.5) return true; // 1.5 ms of slack for vsync jitter
      acc = Math.min(acc - iv, iv);    // carry the remainder, never a burst
      return false;
    },
    /** The loop woke from idle: its next refresh draws at once. */
    wake() { last = 0; },
  };
}

export const STILL_AFTER = 0.08; // seconds of (sub-pixel) stillness before the sharp redraw
export const STILL_PX = 0.5;     // camera movement per frame, in CSS px, that counts as still
const DYN_KEY = 'house3d.dynres';

/**
 * Dynamic resolution. While the camera moves (turn, pan, zoom, drag; a finger on the screen counts
 * as moving) the scene is drawn at `scale()` of the canvas resolution — a smaller viewport of the
 * same buffers that the composite scales up (three/post.js), so switching costs nothing — and once
 * it has been still for STILL_AFTER it is drawn sharp again. The scale follows the frame times
 * measured while moving: a step down when frames miss the screen's refresh interval (and the CPU
 * is not the reason), a step up after a run of frames on time with room to spare; never below
 * `min()`. The scale it settles at is kept on the device, so the next start begins there.
 *
 * @param {object} o
 * @param {() => number} o.min       the lowest share of the sharp resolution (1: always sharp)
 * @param {() => number} o.maxFps    the frame-rate cap (0 = none)
 * @param {Storage | null} [o.storage]  where the settled scale is kept (localStorage)
 */
export function createDynRes({ min, maxFps, storage = globalThis.localStorage ?? null }) {
  const dyn = { scale: 1, ema: 0, n: 0, good: 0, refresh: 1000 / 60, lastAt: 0, saved: 1 };
  try { const s = Number(storage?.getItem(DYN_KEY)); if (s > 0 && s <= 1) dyn.scale = dyn.saved = s; } catch { /* private mode */ }
  const q = (s) => Math.round(s * 32) / 32;
  return {
    /** The share of the sharp resolution to draw a moving frame at. */
    scale: () => Math.max(min(), dyn.scale),
    get raw() { return dyn.scale; },
    get refresh() { return dyn.refresh; },
    /** A frame drawn while moving at `now` (ms), `cpu` ms of it on the CPU: adjust the scale. */
    govern(now, cpu) {
      const iv = dyn.lastAt ? now - dyn.lastAt : 0;
      dyn.lastAt = now;
      if (!(iv > 0) || iv > 100) return; // the first frame of a movement, or a pause
      if (iv >= 6.5) dyn.refresh = Math.min(dyn.refresh, iv); // 16.7 ms (60 Hz), 8.3 (120 Hz)…
      const fps = maxFps();
      const aim = Math.max(dyn.refresh, fps > 0 ? 1000 / fps : 0);
      dyn.ema = dyn.n ? dyn.ema * 0.8 + iv * 0.2 : iv;
      if (++dyn.n < 6) return;
      if (dyn.ema > aim * 1.25 && cpu < aim * 0.7 && dyn.scale > min()) {
        dyn.scale = Math.max(min(), q(dyn.scale * 0.85));
        dyn.n = dyn.good = 0;
      } else if (dyn.ema < aim * 1.08) {
        if (++dyn.good > 40 && dyn.scale < 1) { dyn.scale = Math.min(1, q(dyn.scale * 1.08)); dyn.n = dyn.good = 0; }
      } else dyn.good = 0;
    },
    /** The camera is still: the next movement starts timing afresh; the scale is kept on the device. */
    still() {
      dyn.lastAt = 0;
      if (dyn.scale !== dyn.saved) {
        dyn.saved = dyn.scale;
        try { storage?.setItem(DYN_KEY, String(dyn.scale)); } catch { /* private mode */ }
      }
    },
  };
}
