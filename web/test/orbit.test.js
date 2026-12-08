import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { createOrbit, nearestAz, EL_MIN, EL_MAX, ORBIT_PER_PX, TILT_PER_PX } from '../src/three/orbit.js';

// A 20 x 10 m floor (long along x) framed on a canvas of the given size.
const bounds = { minX: 0, minZ: 0, maxX: 20, maxZ: 10 };
const config = { camera: { azimuth: 34, elevation: 47 }, bounds };
const level = { id: 'f1', elevation: 0, wallHeight: 3, bounds };
const room = { minX: 2, minZ: 2, maxX: 6, maxZ: 5 };

function setup(width, height, { top = 0, bottom = 0 } = {}) {
  const camera = new THREE.PerspectiveCamera(24, width / height, 0.5, 400);
  camera.setViewOffset(width, height, 0, (bottom - top) / 2, width, height);
  const views = [];
  const view = (f) => (f?.kind === 'room'
    ? { box: new THREE.Box3(new THREE.Vector3(room.minX, 0, room.minZ), new THREE.Vector3(room.maxX, 2.25, room.maxZ)), fill: 0.84 }
    : { box: new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(20, 2.4, 10)), fill: 0.96 });
  const orbit = createOrbit({ camera, config, level: () => level, view, viewport: () => ({ width, height, top, bottom }), onView: (m) => views.push(m) });
  orbit.resized();
  orbit.update(0, true);
  camera.updateMatrixWorld();
  return { orbit, rig: orbit.rig, camera, views, settle: (s = 3) => { for (let t = 0; t < s; t += 1 / 60) orbit.update(1 / 60); camera.updateMatrixWorld(); } };
}
// The farthest corner of the floor box from the middle, in NDC (1 = the edge of the canvas).
function extentNdc(camera, box = { min: [0, 0, 0], max: [20, 2.4, 10] }) {
  let m = 0;
  for (let i = 0; i < 8; i++) {
    const p = new THREE.Vector3(i & 1 ? box.max[0] : box.min[0], i & 2 ? box.max[1] : box.min[1], i & 4 ? box.max[2] : box.min[2]).project(camera);
    m = Math.max(m, Math.abs(p.x), Math.abs(p.y));
  }
  return m;
}

describe('orbit: framing (three/orbit.js)', () => {
  it('nearestAz keeps the turn short', () => {
    expect(nearestAz(350, 10)).toBe(-10);
    expect(nearestAz(10, 350)).toBe(370);
    expect(nearestAz(34, 34)).toBe(34);
  });

  it('the floor fills the canvas to its fill factor, no more', () => {
    const { camera } = setup(1200, 800);
    expect(extentNdc(camera)).toBeCloseTo(0.96, 2);
  });

  it('the default azimuth turns from the plan’s only to frame clearly larger; a tall canvas turns ~90°', () => {
    const land = setup(1200, 800).orbit.defaultAz;
    expect(Math.abs(land - 34)).toBeLessThanOrEqual(20);
    const tall = setup(400, 860);
    expect(Math.abs(tall.orbit.defaultAz - land)).toBeGreaterThanOrEqual(45);
    expect(extentNdc(tall.camera)).toBeCloseTo(0.96, 2);
  });

  it('header and panel insets frame the floor in what is left (taller box -> farther away)', () => {
    const free = setup(1200, 800).rig.goal.dist;
    const inset = setup(1200, 800, { top: 100, bottom: 200 }).rig.goal.dist;
    expect(inset).toBeGreaterThan(free);
  });

  it('a room is framed closer; leaving it goes back to the whole view', () => {
    const { orbit, rig } = setup(1200, 800);
    const whole = rig.goal.dist;
    orbit.focus({ kind: 'room', id: 'r' });
    expect(rig.goal.dist).toBeLessThan(whole * 0.6);
    orbit.focus(null);
    expect(rig.goal.dist).toBeCloseTo(whole, 6);
  });
});

describe('orbit: limits and rubber band', () => {
  it('zoom stops at the closest and farthest view', () => {
    const { orbit, rig } = setup(1200, 800);
    const fit = rig.goal.dist;
    orbit.zoomAt(1000, 600, 400);
    expect(rig.zoom).toBeCloseTo(1.3, 6); // the whole floor 1.3 x smaller than fitting
    expect(rig.goal.dist).toBeCloseTo(fit * 1.3, 4);
    orbit.zoomAt(1e-6, 600, 400);
    const closest = 2.8 / (2 * Math.tan(THREE.MathUtils.degToRad(12)));
    expect(rig.goal.dist).toBeCloseTo(closest, 3);
  });

  it('a drag past the tilt limit stretches less and less, and springs back when let go', () => {
    const { orbit, rig, settle } = setup(1200, 800);
    orbit.grab();
    orbit.orbitBy(0, 1000);
    expect(rig.goal.el).toBeGreaterThan(EL_MAX);
    expect(rig.goal.el).toBeLessThan(90); // never flip the view over the pole
    orbit.orbitBy(0, 2000);
    const further = rig.goal.el;
    expect(further).toBeLessThan(90);
    orbit.release();
    expect(rig.goal.el).toBe(EL_MAX);
    settle();
    expect(rig.el).toBeCloseTo(EL_MAX, 2);
    orbit.grab();
    orbit.orbitBy(0, -2000);
    expect(rig.goal.el).toBeGreaterThan(0); // never go under the floor
    orbit.release();
    expect(rig.goal.el).toBe(EL_MIN);
  });

  it('a turn follows the finger exactly while held', () => {
    const { orbit, rig } = setup(1200, 800);
    const az0 = rig.goal.az;
    orbit.grab();
    orbit.orbitBy(100, 0);
    expect(rig.goal.az).toBeCloseTo(az0 - 100 * ORBIT_PER_PX, 9);
    orbit.update(1 / 60);
    expect(rig.az).toBeCloseTo(rig.goal.az, 9); // held: no easing
    expect(orbit.held).toBe(true);
  });

  it('panning stops a metre past the floor’s edge', () => {
    const { orbit, rig } = setup(1200, 800);
    for (let i = 0; i < 20; i++) orbit.panBy(600, 400, -400, 0);
    for (let i = 0; i < 20; i++) orbit.panBy(600, 400, 0, -400);
    const t = rig.goal.target;
    expect(t.x).toBeGreaterThanOrEqual(-1 - 1e-9);
    expect(t.x).toBeLessThanOrEqual(21 + 1e-9);
    expect(t.z).toBeGreaterThanOrEqual(-1 - 1e-9);
    expect(t.z).toBeLessThanOrEqual(11 + 1e-9);
  });

  it('a flick keeps turning, then dies away', () => {
    const { orbit, rig } = setup(1200, 800);
    const az0 = rig.goal.az;
    orbit.grab();
    orbit.orbitBy(100, 0);
    orbit.release({ az: -300 });
    expect(orbit.coasting).toBe(true);
    let t = 0;
    while (orbit.coasting && t < 5) { orbit.update(1 / 60); t += 1 / 60; }
    expect(orbit.coasting).toBe(false);
    expect(t).toBeLessThanOrEqual(1.2);
    const extra = az0 - 100 * ORBIT_PER_PX - rig.goal.az;
    expect(extra).toBeGreaterThan(50); // τ 0.20 s: ~60° past a 300 °/s flick
    expect(extra).toBeLessThan(65);
  });

  it('a slow release does not coast', () => {
    const { orbit } = setup(1200, 800);
    orbit.grab();
    orbit.orbitBy(30, 0);
    orbit.release({ az: 5 });
    expect(orbit.coasting).toBe(false);
  });
});

describe('orbit: one finger turns about the view’s target (the framed centre)', () => {
  const W = 402, H = 874, top = 56, bottom = 132;
  const cx = W / 2, cy = (top + H - bottom) / 2;
  it.each(['default', 'zoomed room', 'zoomed corner', 'mid-glide'])('holds the pivot through a drag and inertia: %s', (pose) => {
    const { orbit, rig, camera, settle } = setup(W, H, { top, bottom });
    if (pose === 'zoomed room' || pose === 'mid-glide') orbit.focus({ kind: 'room' });
    if (pose === 'zoomed room') orbit.zoomAt(0.8, 265, 520); // framed centre on screen but off-middle
    if (pose === 'zoomed corner') orbit.zoomAt(0.25, 60, 700);
    settle(pose === 'mid-glide' ? 0.1 : 3);
    const eye = camera.position.clone(), direction = camera.quaternion.clone();
    const az = rig.az, el = rig.el;
    orbit.grab();
    orbit.update(1 / 60);
    expect(camera.position.distanceTo(eye)).toBeLessThan(1e-6);
    expect(camera.quaternion.angleTo(direction)).toBeLessThan(1e-6);
    expect(Math.abs(rig.pan.y)).toBeLessThan(1e-9); // unclamped: the pivot is at the framed height
    // the grab re-targets along the sightline; the pivot then stays at the stage's centre
    const pivot = rig.target.clone();
    const error = () => {
      camera.updateMatrixWorld();
      const p = pivot.clone().project(camera);
      return Math.hypot((p.x + 1) / 2 * W - cx, (1 - p.y) / 2 * H - cy);
    };
    expect(error()).toBeLessThan(0.5);
    for (let i = 1; i <= 10; i++) {
      orbit.orbitBy(15 * i, -4 * i);
      orbit.update(1 / 60);
      expect(rig.target.distanceTo(pivot)).toBeLessThan(1e-9); // the pivot never moves
      expect(error()).toBeLessThan(W * 0.02);
    }
    expect(rig.az).toBeCloseTo(az - 150 * ORBIT_PER_PX);
    expect(rig.el).toBeCloseTo(el - 40 * TILT_PER_PX);
    const releaseAz = rig.az, releaseEl = rig.el, radius = rig.dist;
    orbit.release({ az: -350, el: -150 });
    orbit.update(1 / 60); // first displayed frame after release: only the flick, no pan or zoom jump
    expect(releaseAz - rig.az).toBeGreaterThan(0);
    expect(releaseAz - rig.az).toBeLessThanOrEqual(350 / 60 + 1e-6);
    expect(releaseEl - rig.el).toBeLessThanOrEqual(150 / 60 + 1e-6);
    expect(rig.dist).toBeCloseTo(radius, 6);
    expect(error()).toBeLessThan(W * 0.02);
    for (let i = 0; i < 120; i++) {
      orbit.update(1 / 60);
      expect(rig.target.distanceTo(pivot)).toBeLessThan(1e-9);
      expect(error()).toBeLessThan(W * 0.02);
    }
    expect(orbit.coasting).toBe(false);
  });
});

describe('orbit: the view reset button', () => {
  it('reports moved after a gesture and not after a reset', () => {
    const { orbit, views, rig } = setup(1200, 800);
    orbit.grab();
    orbit.orbitBy(80, 20);
    orbit.release();
    expect(views.at(-1)).toBe(true);
    orbit.reset();
    expect(views.at(-1)).toBe(false);
    expect(rig.goal.az).toBe(orbit.defaultAz);
    expect(rig.goal.el).toBe(47);
    expect(rig.zoom).toBe(1);
  });

  it('a view nobody moved follows the screen when it rotates; a moved one stays', () => {
    let w = 1200, h = 800;
    const camera = new THREE.PerspectiveCamera(24, w / h, 0.5, 400);
    const view = () => ({ box: new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(20, 2.4, 10)), fill: 0.96 });
    const orbit = createOrbit({ camera, config, level: () => level, view, viewport: () => ({ width: w, height: h, top: 0, bottom: 0 }), onView: () => {} });
    const turn = () => { camera.aspect = w / h; camera.updateProjectionMatrix(); orbit.resized(); };
    turn();
    expect(orbit.rig.goal.az).toBe(orbit.defaultAz);
    [w, h] = [400, 860];
    turn();
    expect(orbit.rig.goal.az).toBe(orbit.defaultAz);
    orbit.grab(); orbit.orbitBy(40, 0); orbit.release();
    const moved = orbit.rig.goal.az;
    [w, h] = [1200, 800];
    turn();
    expect(orbit.rig.goal.az).toBe(moved);
  });
});

// The v7.1 audit's failure cases (P1): the re-targeted pivot must be the framed centre, in
// bounds, with no two-finger jump, no zoom spring-back and no phantom "view moved" flag.
describe('orbit: audit regressions (re-targeted pivot)', () => {
  const W = 402, H = 874, top = 56, bottom = 132;
  const tiltTo = (orbit, el) => { orbit.grab(); orbit.orbitBy(0, (el - 47) / TILT_PER_PX); orbit.release(); };

  it.each([47, 30, 20, 10])('a room-focused turn at %i° keeps the room still (< 2%% of the screen width)', (el) => {
    const { orbit, rig, camera, settle } = setup(W, H, { top, bottom });
    tiltTo(orbit, el);
    settle();
    orbit.focus({ kind: 'room', id: 'r' });
    settle();
    const c = new THREE.Vector3(4, 0, 3.5); // the room's floor centre
    const px = () => { camera.updateMatrixWorld(); const p = c.clone().project(camera); return [(p.x + 1) / 2 * W, (1 - p.y) / 2 * H]; };
    const a = px();
    orbit.grab();
    for (let i = 1; i <= 10; i++) { orbit.orbitBy(10 * i, 0); orbit.update(1 / 60); } // a 100 px turn
    const b = px();
    expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeLessThan(W * 0.02);
    expect(Math.abs(rig.pan.y)).toBeLessThan(1e-9);
  });

  it('at 6° the grab keeps the pivot inside the pan limits and a two-finger touch does not jump', () => {
    const { orbit, rig, settle } = setup(W, H, { top, bottom });
    tiltTo(orbit, 6);
    settle();
    orbit.focus({ kind: 'room', id: 'r' });
    settle();
    orbit.grab(); orbit.orbitBy(1, 0); orbit.release(); settle();
    expect(rig.target.x).toBeGreaterThanOrEqual(-1 - 1e-9); // the floor's bounds plus the pan margin
    expect(rig.target.x).toBeLessThanOrEqual(21 + 1e-9);
    expect(rig.target.z).toBeGreaterThanOrEqual(-1 - 1e-9);
    expect(rig.target.z).toBeLessThanOrEqual(11 + 1e-9);
    expect(rig.pan.y).toBe(0);
    const t = rig.target.clone();
    orbit.grab(W / 2, 400); orbit.transform(W / 2, 400, 1, 0); orbit.update(1 / 60); // fingers down, not moved
    expect(rig.target.distanceTo(t)).toBeLessThan(0.01);
  });

  it('a grab mid-glide after a floor switch at 6° stays in bounds and inside the zoom limits', () => {
    const lvl = { id: 'b1', elevation: 0, wallHeight: 3, bounds };
    const camera = new THREE.PerspectiveCamera(24, W / H, 0.5, 400);
    camera.setViewOffset(W, H, 0, (bottom - top) / 2, W, H);
    const view = () => ({ box: new THREE.Box3(new THREE.Vector3(0, lvl.elevation, 0), new THREE.Vector3(20, lvl.elevation + 2.4, 10)), fill: 0.96 });
    const orbit = createOrbit({ camera, config, level: () => lvl, view, viewport: () => ({ width: W, height: H, top, bottom }), onView: () => {} });
    orbit.resized(); orbit.update(0, true);
    const settle = (s = 3) => { for (let t = 0; t < s; t += 1 / 60) orbit.update(1 / 60); };
    orbit.grab(); orbit.orbitBy(0, (6 - 47) / TILT_PER_PX); orbit.release(); settle();
    lvl.elevation = 9.8; orbit.frame(); orbit.userMoved(); // the floor above, mid-glide
    for (let i = 0; i < 6; i++) orbit.update(1 / 60);
    orbit.grab(); orbit.update(1 / 60);
    const rig = orbit.rig;
    expect(rig.target.x).toBeGreaterThanOrEqual(-1 - 1e-9);
    expect(rig.target.x).toBeLessThanOrEqual(21 + 1e-9);
    expect(rig.target.z).toBeGreaterThanOrEqual(-1 - 1e-9);
    expect(rig.target.z).toBeLessThanOrEqual(11 + 1e-9);
    orbit.release();
    expect(rig.pan.y).toBe(0);
    const closest = 2.8 / (2 * Math.tan(THREE.MathUtils.degToRad(12)) * Math.min(1, W / H));
    expect(rig.dist).toBeGreaterThanOrEqual(closest - 1e-6); // never inside the closest zoom
  });

  // N2 (v7.1 re-audit): a clamped re-target keeps the pivot off the framed height instead of
  // forcing the pan's y to 0, so the camera does not jump at the grab; settle() eases it back.
  it.each([[6, 9.8], [20, 9.8]])('a grab mid-glide after a floor switch at %i° does not move the camera; the pivot height eases back after release', (el, rise) => {
    const lvl = { id: 'b1', elevation: 0, wallHeight: 3, bounds };
    const camera = new THREE.PerspectiveCamera(24, W / H, 0.5, 400);
    camera.setViewOffset(W, H, 0, (bottom - top) / 2, W, H);
    const view = () => ({ box: new THREE.Box3(new THREE.Vector3(0, lvl.elevation, 0), new THREE.Vector3(20, lvl.elevation + 2.4, 10)), fill: 0.96 });
    const orbit = createOrbit({ camera, config, level: () => lvl, view, viewport: () => ({ width: W, height: H, top, bottom }), onView: () => {} });
    orbit.resized(); orbit.update(0, true);
    const settle = (s = 3) => { for (let t = 0; t < s; t += 1 / 60) orbit.update(1 / 60); };
    orbit.grab(); orbit.orbitBy(0, (el - 47) / TILT_PER_PX); orbit.release(); settle();
    lvl.elevation = rise; orbit.frame(); orbit.userMoved(); // the floor switch, mid-glide
    for (let i = 0; i < 6; i++) orbit.update(1 / 60);
    const rig = orbit.rig;
    const eye = camera.position.clone();
    orbit.grab(); orbit.update(1 / 60);
    expect(camera.position.distanceTo(eye)).toBeLessThan(0.01);
    expect(Math.abs(rig.pan.y)).toBeGreaterThan(0.1); // the clamp kicked in: this is the case at stake
    orbit.orbitBy(0, 0); orbit.update(1 / 60);
    expect(camera.position.distanceTo(eye)).toBeLessThan(0.01);
    orbit.release();
    expect(rig.pan.y).toBe(0);
    settle();
    expect(rig.pan.y).toBe(0);
    expect(rig.target.y).toBeCloseTo(rig.framed.y, 3);
  });

  it('a light touch at the farthest zoom does not spring back', () => {
    const { orbit, rig, settle } = setup(W, H, { top, bottom });
    orbit.zoomAt(1000, W / 2, 400);
    settle();
    const d0 = rig.dist;
    orbit.grab(); orbit.orbitBy(2, 0); settle(0.05);
    expect(rig.dist).toBeCloseTo(d0, 4); // the grab did not grow the radius
    orbit.release(); settle(2);
    expect(rig.dist).toBeCloseTo(d0, 4); // and nothing springs back on release
  });

  it('a one-finger drag flags the view as moved only when the view really moved (az/el/zoom/pan)', () => {
    const { orbit, views, settle } = setup(W, H, { top, bottom });
    const n = views.length;
    orbit.grab(); orbit.orbitBy(0, 0); orbit.release(); settle();
    expect(views.length).toBe(n); // a touch that changed nothing: no flag
    orbit.grab(); orbit.orbitBy(40, 0); orbit.release(); settle();
    expect(views.at(-1)).toBe(true); // the turn changed az: moved
  });
});
