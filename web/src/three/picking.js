// house3d: what a touch or a click on the 3D stage means (three/world.js asks; three/gestures.js
// says where). Screen-space picking:
// - Every fixture's target is its hit box as drawn on screen (the convex outline of its 8 corners),
//   grown to at least TARGET pt across for the input (a finger: Apple's 44 pt), plus SLACK.
//   A small fixture far away stays as easy to hit as a large one close by.
// - Only what can be seen counts: a fixture inside a hidden group (an outer wall sunk for the
//   camera, another floor) or behind opaque geometry (walls, tall cabinets: sampled with a few
//   rays per fixture, lazily, once per camera pose) is not a candidate.
// - Candidates rank by distance from the touch relative to their target size, then by kind (a
//   presence figure or a plain switch gives way to a lamp) and by how much of them is visible.
//   Fixtures on one entity (a circuit of downlights) are one candidate.
// - The nearest wins outright when it is clearly nearer (CLEAR) or the touch is right on it and
//   not on another; otherwise the candidates go to the chooser.
import * as THREE from 'three';

export const TARGET = { touch: 44, pen: 30, mouse: 18 }; // smallest target across, CSS px (= pt)
const SLACK = { touch: 8, pen: 4, mouse: 2 };             // around every fixture, however large
const CLEAR = 0.22;  // score lead that makes the nearest the one meant (~7 px for a small fixture)
const ON_IT = 0.15;  // …or the touch is on its body and the next one is at least this far
const CHOICES = 6;   // most candidates the chooser offers
const PENALTY = { presence: 0.6, dumb: 0.3, plate: 0.3 };
const RAY_STOP = 0.06; // metres short of a sample point an occluder must be

/**
 * @param {object} o
 * @param {THREE.Camera} o.camera
 * @param {() => { width: number, height: number }} o.viewport  canvas size, CSS px
 * @param {() => object[]} o.units           light / climate units of the floor on show
 * @param {(u) => boolean} o.sees            line of sight from the walk camera (true when orbiting)
 * @param {() => THREE.Object3D | null} o.occluderRoot  the floor on show (null: no occlusion test, e.g. walking)
 * @param {(o: THREE.Object3D) => boolean} o.isUnit     the root group of a unit (never an occluder)
 * @param {(m: THREE.Mesh) => boolean} o.isOriginal     hidden only because a merged copy draws it (batch.js)
 */
export function createPicker({ camera, viewport, units, sees, occluderRoot, isUnit, isOriginal }) {
  const entityOf = (u) => (u.hit.userData.kind === 'light' ? u.cfg.link?.id || `light|${u.cfg.id}` : `ac|${u.cfg.id}`);
  const shown = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };

  /* ---------- per camera pose ---------- */
  const lastPose = new Float32Array(33);
  let pose = 0;          // bumps whenever the camera or the canvas changed
  const info = new Map(); // unit -> { pose, hull, minW, cx, cy, depth, vis }
  function checkPose() {
    const { width, height } = viewport();
    const a = camera.matrixWorld.elements, b = camera.projectionMatrix.elements;
    let same = lastPose[32] === width * 10000 + height;
    for (let i = 0; i < 16 && same; i++) same = lastPose[i] === a[i] && lastPose[16 + i] === b[i];
    if (same) return;
    for (let i = 0; i < 16; i++) { lastPose[i] = a[i]; lastPose[16 + i] = b[i]; }
    lastPose[32] = width * 10000 + height;
    pose++;
  }

  const corner = new THREE.Vector3();
  function hullOf(u) {
    const { width, height } = viewport();
    const geo = u.hit.geometry;
    if (!geo.boundingBox) geo.computeBoundingBox();
    const bb = geo.boundingBox;
    const pts = [];
    let depth = 0;
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? bb.max.x : bb.min.x, i & 2 ? bb.max.y : bb.min.y, i & 4 ? bb.max.z : bb.min.z)
        .applyMatrix4(u.hit.matrixWorld).project(camera);
      if (corner.z > 1 || corner.z < -1) continue; // behind the eye (walking past it)
      pts.push([(corner.x * 0.5 + 0.5) * width, (-corner.y * 0.5 + 0.5) * height]);
      depth += corner.z;
    }
    if (!pts.length) return null;
    const hull = convexHull(pts);
    let cx = 0, cy = 0;
    for (const [x, y] of hull) { cx += x; cy += y; }
    return { hull, minW: minWidth(hull), cx: cx / hull.length, cy: cy / hull.length, depth: depth / pts.length };
  }
  function viewOf(u) {
    let e = info.get(u);
    if (e?.pose === pose) return e.h;
    const h = hullOf(u);
    e = { pose, h, vis: undefined };
    info.set(u, e);
    return h;
  }

  /* ---------- occlusion ---------- */
  let occl = null; // { root, list: [{ mesh, box (local) }] }
  function occluders() {
    const root = occluderRoot();
    if (!root) return null;
    if (occl?.root === root) return occl.list;
    const list = [];
    const solid = (m) => m && m.visible !== false && m.colorWrite !== false && !(m.transparent && m.opacity < 0.75);
    const walk = (o) => {
      if (isUnit(o)) return;
      if (o.isMesh && !o.isInstancedMesh && !o.userData.kind && !o.userData.batched && !o.userData.blocker
        && (o.visible || isOriginal(o)) && [].concat(o.material).some(solid)) {
        const g = o.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        if (!g.boundingBox.isEmpty()) list.push({ mesh: o, box: g.boundingBox });
      }
      for (const c of o.children) walk(c);
    };
    walk(root);
    occl = { root, list };
    return list;
  }
  // World boxes of the occluders for this pose (their scopes may have moved: walls sink).
  let worldPose = -1;
  const worldBoxes = [];
  function occluderBoxes() {
    const list = occluders();
    if (!list) return null;
    if (worldPose === pose && worldBoxes.length === list.length) return worldBoxes;
    worldPose = pose;
    worldBoxes.length = list.length;
    for (let i = 0; i < list.length; i++) {
      const { mesh, box } = list[i];
      const on = mesh.parent && shown(mesh.parent);
      const w = worldBoxes[i] || (worldBoxes[i] = { on: false, box: new THREE.Box3(), m: new THREE.Matrix4(), inv: null, local: box });
      w.on = on;
      if (!on) continue;
      w.m.multiplyMatrices(mesh.parent.matrixWorld, mesh.matrix);
      w.box.copy(box).applyMatrix4(w.m);
      w.inv = null;
    }
    return worldBoxes;
  }
  const ray = new THREE.Ray();
  const local = new THREE.Ray();
  const hitP = new THREE.Vector3();
  const toLocal = new THREE.Vector3();
  // 0: the eye sees the point; 1: something is in the way; 2: the point is inside an occluder
  // (the back of a wall lamp in its wall): it says nothing either way.
  function blocked(from, to, boxes) {
    const len = from.distanceTo(to) - RAY_STOP;
    if (len <= 0) return 0;
    ray.origin.copy(from);
    ray.direction.subVectors(to, from).normalize();
    let inside = false;
    for (const w of boxes) {
      if (!w.on || !ray.intersectBox(w.box, hitP) || hitP.distanceTo(from) >= len) continue;
      // the oriented box itself (a rotated cabinet's world box is larger than it)
      if (!w.inv) w.inv = new THREE.Matrix4().copy(w.m).invert();
      if (w.local.containsPoint(toLocal.copy(to).applyMatrix4(w.inv))) { inside = true; continue; }
      local.copy(ray).applyMatrix4(w.inv);
      if (!local.intersectBox(w.local, hitP)) continue;
      hitP.applyMatrix4(w.m);
      if (hitP.distanceTo(from) < len) return 1;
    }
    return inside ? 2 : 0;
  }
  // The share of a fixture seen from the camera: rays to its centre and six points around it.
  const sampleBox = new THREE.Box3();
  const sc = new THREE.Vector3();
  const ss = new THREE.Vector3();
  const sp = new THREE.Vector3();
  const eyeP = new THREE.Vector3();
  function visibility(u) {
    const e = info.get(u);
    if (e && e.pose === pose && e.vis !== undefined) return e.vis;
    const boxes = occluderBoxes();
    let vis = 1;
    if (boxes) {
      sampleBox.setFromObject(u.model || u.hit, false);
      if (sampleBox.isEmpty()) sampleBox.setFromObject(u.hit, false);
      sampleBox.getCenter(sc);
      sampleBox.getSize(ss).multiplyScalar(0.3);
      camera.getWorldPosition(eyeP);
      const offs = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
      let seen = 0;
      let counted = 0;
      for (const [x, y, z] of offs) {
        sp.set(sc.x + x * ss.x, sc.y + y * ss.y, sc.z + z * ss.z);
        const b = blocked(eyeP, sp, boxes);
        if (b === 2) continue;
        counted++;
        if (b === 0) seen++;
      }
      vis = counted ? seen / counted : 1;
    }
    if (e) e.vis = vis;
    return vis;
  }

  /* ---------- candidates ---------- */
  function penalty(u) {
    const c = u.cfg;
    if (c.type === 'presence') return PENALTY.presence;
    if (c.dumb) return PENALTY.dumb;
    if (c.plate && !c.link) return PENALTY.plate;
    return 0;
  }

  /** Every device a press at canvas point (sx, sy) may mean, best first, one per entity. */
  function candidates(sx, sy, type = 'touch') {
    checkPose();
    const T = TARGET[type] ?? TARGET.touch;
    const S = SLACK[type] ?? SLACK.touch;
    const out = [];
    for (const u of units()) {
      if (!shown(u.group)) continue;
      const h = viewOf(u);
      if (!h) continue;
      const r = S + Math.max(0, (T - h.minW) / 2);
      const d = distToHull(sx, sy, h.hull);
      if (d > r) continue;
      if (!sees(u)) continue;
      const vis = visibility(u);
      if (vis <= 0) continue;
      const t = u.hit.userData;
      out.push({ kind: t.kind, id: t.id, unit: u, d, r, x: h.cx, y: h.cy, depth: h.depth,
        score: d / r + penalty(u) + (1 - vis) * 0.25 + h.depth * 1e-3 });
    }
    out.sort((a, b) => a.score - b.score);
    const seen = new Set();
    return out.filter((c) => {
      const e = entityOf(c.unit);
      if (seen.has(e)) return false;
      seen.add(e);
      return true;
    });
  }

  /** What a press means: { target } (one device), { many } (ask which), or neither. */
  function resolve(sx, sy, type = 'touch') {
    const list = candidates(sx, sy, type);
    if (!list.length) return { target: null, many: null, list };
    const [a, b] = list;
    const pickA = () => ({ target: { kind: a.kind, id: a.id }, many: null, list });
    if (!b) return pickA();
    if (b.score - a.score >= CLEAR) return pickA();
    if (a.d === 0 && b.score >= ON_IT) return pickA();
    return { target: null, many: list.filter((c) => c.score <= a.score + 0.75).slice(0, CHOICES), list };
  }

  return {
    candidates,
    resolve,
    /** How far from its outline a touch still reaches this unit (for the touch-down halo), or null. */
    reach(u, type = 'touch') {
      checkPose();
      const h = viewOf(u);
      if (!h) return null;
      const T = TARGET[type] ?? TARGET.touch;
      // a ring the size of its target, at least TARGET across; a large curtain gets a modest one
      return { x: h.cx, y: h.cy, size: Math.min(T * 1.6, Math.max(T, extent(h.hull))) };
    },
  };
}

/* ---------- 2D geometry ---------- */

// Andrew's monotone chain; points as [x, y]. Returns the hull counter-clockwise (y down: clockwise).
function convexHull(points) {
  if (points.length < 3) return points.slice();
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

// The narrowest width of a convex polygon (0 for a point or a segment).
function minWidth(hull) {
  if (hull.length < 3) return 0;
  let best = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const [ax, ay] = hull[i];
    const [bx, by] = hull[(i + 1) % hull.length];
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 1e-6) continue;
    let far = 0;
    for (const [x, y] of hull) far = Math.max(far, Math.abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / len);
    best = Math.min(best, far);
  }
  return best === Infinity ? 0 : best;
}

function extent(hull) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of hull) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  return Math.max(x1 - x0, y1 - y0);
}

// Distance from (x, y) to a convex polygon: 0 inside.
function distToHull(x, y, hull) {
  const n = hull.length;
  if (n === 1) return Math.hypot(x - hull[0][0], y - hull[0][1]);
  let inside = n >= 3;
  let sign = 0;
  let best = Infinity;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = hull[i];
    const [bx, by] = hull[(i + 1) % n];
    const c = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (c !== 0) { if (sign === 0) sign = Math.sign(c); else if (Math.sign(c) !== sign) inside = false; }
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + t * dx), y - (ay + t * dy)));
  }
  return inside ? 0 : best;
}
