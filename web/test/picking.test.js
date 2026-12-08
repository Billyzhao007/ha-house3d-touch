import { describe, it, expect, beforeEach } from 'vitest';
import * as THREE from 'three';
import { createPicker, TARGET } from '../src/three/picking.js';

// A synthetic stage: a 400 x 800 canvas, the camera 10 m up and 10 m back looking at the origin,
// fixtures as 20 cm hit boxes (about 15 px across here) — smaller than a finger.
const W = 400, H = 800;
let scene, camera, root, units, sees;

function unit(id, x, z, { kind = 'light', type = 'downlight', link = null, dumb = false, size = 0.2 } = {}) {
  const group = new THREE.Group();
  group.position.set(x, 0.5, z);
  const hit = new THREE.Mesh(new THREE.BoxGeometry(size, size, size), new THREE.MeshBasicMaterial({ visible: false }));
  hit.userData = { kind, id };
  group.add(hit);
  root.add(group);
  const u = { group, hit, cfg: { id, type, link: link && { id: link }, dumb } };
  units.push(u);
  return u;
}
function wall(x, y, z, w, h, d) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial());
  m.position.set(x, y, z);
  root.add(m);
  return m;
}
const screen = (u, dx = 0, dy = 0) => {
  scene.updateMatrixWorld(true);
  const p = u.group.getWorldPosition(new THREE.Vector3()).project(camera);
  return [(p.x * 0.5 + 0.5) * W + dx, (-p.y * 0.5 + 0.5) * H + dy];
};
const picker = (occluding = true) => {
  scene.updateMatrixWorld(true);
  const roots = new Set(units.map((u) => u.group));
  return createPicker({
    camera, viewport: () => ({ width: W, height: H }), units: () => units, sees: (u) => sees(u),
    occluderRoot: () => (occluding ? root : null), isUnit: (o) => roots.has(o), isOriginal: () => false,
  });
};

beforeEach(() => {
  scene = new THREE.Scene();
  root = new THREE.Group();
  scene.add(root);
  camera = new THREE.PerspectiveCamera(40, W / H, 0.5, 100);
  camera.position.set(0, 10, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  units = [];
  sees = () => true;
});

describe('picking: hit radius (three/picking.js)', () => {
  it('a small fixture is a full finger target: a touch 20 px off its centre still picks it', () => {
    const a = unit('a', 0, 0);
    const p = picker();
    expect(p.resolve(...screen(a), 'touch').target).toEqual({ kind: 'light', id: 'a' });
    expect(p.resolve(...screen(a, 20, 0), 'touch').target).toEqual({ kind: 'light', id: 'a' });
    expect(p.resolve(...screen(a, 0, -20), 'touch').target).toEqual({ kind: 'light', id: 'a' });
  });

  it('…but not 40 px off, and a mouse needs to be much closer', () => {
    const a = unit('a', 0, 0);
    const p = picker();
    expect(p.resolve(...screen(a, 40, 0), 'touch')).toMatchObject({ target: null, many: null });
    expect(p.resolve(...screen(a, 14, 0), 'mouse').target).toBeNull();
    expect(p.resolve(...screen(a, 14, 0), 'touch').target).not.toBeNull();
  });

  it('the touch-down halo is at least a finger across, at most 1.6 fingers', () => {
    const a = unit('a', 0, 0);
    const big = unit('big', 3, 0, { size: 2 });
    const p = picker();
    const ra = p.reach(a, 'touch');
    expect(ra.size).toBe(TARGET.touch);
    expect(ra.x).toBeCloseTo(screen(a)[0], 0);
    expect(p.reach(big, 'touch').size).toBeCloseTo(TARGET.touch * 1.6, 6);
  });
});

describe('picking: ranking and ambiguity', () => {
  it('two fixtures close together: a touch between them asks which; a touch on one picks it', () => {
    const a = unit('a', -0.15, 0);
    const b = unit('b', 0.15, 0);
    const p = picker();
    const [ax, ay] = screen(a);
    const [bx, by] = screen(b);
    const mid = p.resolve((ax + bx) / 2, (ay + by) / 2, 'touch');
    expect(mid.target).toBeNull();
    expect(mid.many.map((c) => c.id).sort()).toEqual(['a', 'b']);
    expect(p.resolve(ax, ay, 'touch').target.id).toBe('a');
    expect(p.resolve(bx, by, 'touch').target.id).toBe('b');
  });

  it('fixtures on one entity (a circuit of downlights) are one candidate', () => {
    const a = unit('a', -0.15, 0, { link: 'light.downs' });
    const b = unit('b', 0.15, 0, { link: 'light.downs' });
    const p = picker();
    const [ax, ay] = screen(a);
    const [bx, by] = screen(b);
    const r = p.resolve((ax + bx) / 2, (ay + by) / 2, 'touch');
    expect(r.target).not.toBeNull();
    expect(r.list).toHaveLength(1);
  });

  it('a presence figure or a dumb device gives way to a lamp equally near', () => {
    const lamp = unit('lamp', -0.15, 0);
    const person = unit('person', 0.15, 0, { type: 'presence' });
    const p = picker();
    const [ax, ay] = screen(lamp);
    const [bx, by] = screen(person);
    expect(p.resolve((ax + bx) / 2, (ay + by) / 2, 'touch').target.id).toBe('lamp');
    expect(p.candidates((ax + bx) / 2, (ay + by) / 2).map((c) => c.id)).toEqual(['lamp', 'person']);
  });

  it('the chooser offers at most six', () => {
    for (let i = 0; i < 9; i++) unit(`u${i}`, (i % 3) * 0.08 - 0.08, Math.floor(i / 3) * 0.08 - 0.08, { size: 0.05 });
    const r = picker().resolve(...screen(units[4]), 'touch');
    expect(r.target).toBeNull();
    expect(r.many.length).toBeLessThanOrEqual(6);
  });
});

describe('picking: what cannot be seen is not a candidate', () => {
  it('a fixture behind a wall is not picked through it; walking (no occlusion test) it is', () => {
    const a = unit('a', 0, 0);
    wall(0, 5, 5, 4, 2, 0.2); // across the line of sight
    expect(picker(true).resolve(...screen(a), 'touch').target).toBeNull();
    expect(picker(false).resolve(...screen(a), 'touch').target).toEqual({ kind: 'light', id: 'a' });
  });

  it('a wall beside the line of sight hides nothing', () => {
    const a = unit('a', 0, 0);
    wall(4, 5, 5, 1, 2, 0.2);
    expect(picker(true).resolve(...screen(a), 'touch').target).toEqual({ kind: 'light', id: 'a' });
  });

  it('a transparent pane does not hide (glass, opacity < 0.75)', () => {
    const a = unit('a', 0, 0);
    const glass = wall(0, 5, 5, 4, 2, 0.2);
    glass.material.transparent = true;
    glass.material.opacity = 0.3;
    expect(picker(true).resolve(...screen(a), 'touch').target).not.toBeNull();
  });

  it('a hidden group (an outer wall sunk for the camera) hides its fixtures', () => {
    const a = unit('a', 0, 0);
    a.group.visible = false;
    expect(picker().resolve(...screen(a), 'touch').target).toBeNull();
  });

  it('walking, a fixture out of the walker’s sight is left out', () => {
    const a = unit('a', 0, 0);
    sees = () => false;
    expect(picker(false).resolve(...screen(a), 'touch').target).toBeNull();
  });

  it('the camera moving is noticed (cached per pose)', () => {
    const a = unit('a', 0, 0);
    const p = picker();
    const at = screen(a);
    expect(p.resolve(...at, 'touch').target).not.toBeNull();
    camera.position.set(6, 10, 10);
    camera.lookAt(6, 0, 0);
    camera.updateMatrixWorld();
    expect(p.resolve(...at, 'touch').target).toBeNull();
    expect(p.resolve(...screen(a), 'touch').target).not.toBeNull();
  });
});
