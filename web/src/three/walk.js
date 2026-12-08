// house3d: the first-person walk mode (入户漫游). The camera stands at eye height on the floor on
// show; a drag looks around, a tap on the floor glides there (through doorways, never through a
// wall), rings on the floor mark the doorways and the stairs lead to the floor above or below:
// tapping a flight's treads or the sign on them walks the camera up (or down) the flights — foot,
// landing, next flight — at a natural pace, then switches the floor where the sign always did.
// Navigation is flat and per floor: the walkable area is the union of the floored rooms, the
// obstacles are the plan's walls (doors and open gaps are passable, windows are not), and a glide
// that cannot go straight is routed through the doorways. Furniture is not an obstacle.
import * as THREE from 'three';
import { wallSegments } from './house.js';

const BODY = 0.18;      // how close the eye may come to a wall
const EYE = 1.6;        // eye height above the floor
const KEY_SPEED = 1.6;  // m/s with the keys
const GLIDE_SPEED = 2;  // m/s of a glide's cruise
const CLIMB_SPEED = 0.55; // m/s horizontal on the stairs (a natural walking pace)
const CLIMB_RAMP = 0.45;  // seconds of speeding up / slowing down at a climb's ends
const TURN_SPEED = 90;  // °/s with the arrow keys
const PITCH_MAX = 60;
const FOV = 68;
// Look gain over the 1:1 pixel follow, so a full-width (402 px) swipe on the phone turns ~90°
// at the default FOV; the tan(fov/2) term in `look` slows the turn as you zoom in.
const LOOK_GAIN = 2.53;
const EPS = 0.02;
const rad = THREE.MathUtils.degToRad;
const clamp = THREE.MathUtils.clamp;
const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
const angleTo = (from, to) => ((((to - from) % 360) + 540) % 360) - 180;
const yawOf = (dx, dz) => THREE.MathUtils.radToDeg(Math.atan2(-dx, -dz));

// Does the segment p→q (x/z) cross the box [x0, x1, z0, z1]? (slab test)
function crosses(px, pz, qx, qz, [x0, x1, z0, z1]) {
  let a = 0;
  let b = 1;
  const dx = qx - px;
  const dz = qz - pz;
  for (const [p, d, lo, hi] of [[px, dx, x0, x1], [pz, dz, z0, z1]]) {
    if (Math.abs(d) < 1e-9) { if (p <= lo || p >= hi) return false; continue; }
    const t0 = (lo - p) / d;
    const t1 = (hi - p) / d;
    a = Math.max(a, Math.min(t0, t1));
    b = Math.min(b, Math.max(t0, t1));
    if (a > b) return false;
  }
  return true;
}

// The walkable area, the walls and the doorways of one floor.
function buildNav(config, level) {
  const parts = config.roomParts.filter((r) => r.level === level.id);
  const openings = config.openings.filter((o) => o.level === level.id);
  const walkable = parts.filter((r) => (r.floor !== 'none' || r.outdoor) && !r.floorY);
  const solid = [];  // walls the body keeps BODY away from
  const sight = [];  // walls that hide what is behind them
  for (const s of wallSegments({ roomParts: parts, openings })) {
    const type = s.opening?.type;
    if (type === 'door' || type === 'open') continue;
    const t = (s.kind === 'exterior' ? 0.2 : 0.1) / 2;
    const a = s.a - s.extA;
    const b = s.b + s.extB;
    const box = s.axis === 'x' ? [a, b, s.c - t, s.c + t] : [s.c - t, s.c + t, a, b];
    solid.push([box[0] - BODY, box[1] + BODY, box[2] - BODY, box[3] + BODY]);
    if (type !== 'window') sight.push(box);
  }
  const onFloor = (x, z) => walkable.some((r) => x >= r.x - EPS && x <= r.x + r.w + EPS && z >= r.z - EPS && z <= r.z + r.d + EPS);
  const free = (x, z) => onFloor(x, z) && !solid.some(([x0, x1, z0, z1]) => x > x0 && x < x1 && z > z0 && z < z1);
  const clear = (p, q) => {
    if (solid.some((b) => crosses(p.x, p.z, q.x, q.z, b))) return false;
    const n = Math.max(1, Math.ceil(Math.hypot(q.x - p.x, q.z - p.z) / 0.2));
    for (let i = 0; i <= n; i++) if (!onFloor(p.x + ((q.x - p.x) * i) / n, p.z + ((q.z - p.z) * i) / n)) return false;
    return true;
  };
  const doors = [];
  for (const o of openings) {
    if (o.type !== 'door' && o.type !== 'open') continue;
    const alongX = o.from[1] === o.to[1];
    const mid = { x: (o.from[0] + o.to[0]) / 2, z: (o.from[1] + o.to[1]) / 2 };
    const n = alongX ? { x: 0, z: 1 } : { x: 1, z: 0 };
    const a = { x: mid.x - n.x * 0.45, z: mid.z - n.z * 0.45 };
    const b = { x: mid.x + n.x * 0.45, z: mid.z + n.z * 0.45 };
    if (free(a.x, a.z) && free(b.x, b.z) && clear(a, b)) doors.push({ mid, a, b });
  }
  const nodes = doors.flatMap((d) => [d.a, d.b]);
  const links = new Map(); // "i,j" -> clear between door nodes (they never move)
  const linked = (i, j) => {
    if ((i ^ 1) === j) return true; // the two sides of one doorway
    const k = i < j ? `${i},${j}` : `${j},${i}`;
    if (!links.has(k)) links.set(k, clear(nodes[i], nodes[j]));
    return links.get(k);
  };

  // The shortest way from p to q through the doorways (a list of points after p), or null.
  function route(p, q) {
    if (clear(p, q)) return [q];
    const N = nodes.length;
    const dist = new Array(N).fill(Infinity);
    const prev = new Array(N).fill(-1);
    const done = new Array(N).fill(false);
    for (let i = 0; i < N; i++) if (clear(p, nodes[i])) dist[i] = Math.hypot(nodes[i].x - p.x, nodes[i].z - p.z);
    let best = Infinity;
    let last = -1;
    for (;;) {
      let u = -1;
      for (let i = 0; i < N; i++) if (!done[i] && dist[i] < Infinity && (u < 0 || dist[i] < dist[u])) u = i;
      if (u < 0 || dist[u] >= best) break;
      done[u] = true;
      if (clear(nodes[u], q)) {
        const total = dist[u] + Math.hypot(q.x - nodes[u].x, q.z - nodes[u].z);
        if (total < best) { best = total; last = u; }
      }
      for (let v = 0; v < N; v++) {
        if (done[v] || !linked(u, v)) continue;
        const d = dist[u] + Math.hypot(nodes[v].x - nodes[u].x, nodes[v].z - nodes[u].z);
        if (d < dist[v]) { dist[v] = d; prev[v] = u; }
      }
    }
    if (last < 0) return null;
    const out = [q];
    for (let i = last; i >= 0; i = prev[i]) out.unshift(nodes[i]);
    return out;
  }

  // The nearest walkable point within `reach` metres (null if none).
  function nearest(x, z, reach = 1.5) {
    if (free(x, z)) return { x, z };
    for (let r = 0.15; r <= reach; r += 0.15) {
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        const px = x + Math.cos(a) * r;
        const pz = z + Math.sin(a) * r;
        if (free(px, pz)) return { x: px, z: pz };
      }
    }
    return null;
  }

  // Whether the eye at p sees the point q (stopping `stop` metres short of it: a lamp on a wall).
  function sees(p, q, stop = 0.2) {
    const d = Math.hypot(q.x - p.x, q.z - p.z);
    if (d <= stop) return true;
    const k = (d - stop) / d;
    const qx = p.x + (q.x - p.x) * k;
    const qz = p.z + (q.z - p.z) * k;
    return !sight.some((b) => crosses(p.x, p.z, qx, qz, b));
  }

  const roomAt = (x, z) => parts.find((r) => x >= r.x - EPS && x <= r.x + r.w + EPS && z >= r.z - EPS && z <= r.z + r.d + EPS) || null;
  return { walkable, doors, route, nearest, sees, clear, free, roomAt };
}

// The climb a floor's stairs make, built from the plan's furniture (never hard-coded): the
// flights chained by height — the one from the floor (y 0), the landing between two flights (a
// slab whose top is the lower flight's top and whose top touches both the flight's top end and
// the next flight's foot), the flight from there — as waypoints { x, z, y } from the foot of the
// lowest flight to the top of the highest (y the surface height above the floor, `landing` marks
// the slab's middle, where the climb turns). `foot`/`top` are the ends of the whole climb, with
// the direction of the climb there. A flight is built stepping on at its local +z
// (three/furniture.js), so its top end lies towards -z turned by its rot; a straight single
// flight is a chain of one.
export function stairPath(config, levelId) {
  const items = (config.furniture || []).filter((f) => f.level === levelId && Array.isArray(f.pos));
  const flights = items.filter((f) => f.type === 'stairs').sort((a, b) => (a.y || 0) - (b.y || 0));
  if (!flights.length) return null;
  const sc = (f) => f.scale ?? 1;
  const topY = (f) => (f.y || 0) + (f.height || 0) * sc(f) * (f.scaleY ?? 1);
  const dirOf = (f) => { const r = rad(f.rot || 0); return { x: -Math.sin(r), z: -Math.cos(r) }; };
  const end = (f, up) => {
    const dir = dirOf(f);
    const s = ((up ? 1 : -1) * (f.depth ?? 2.8) * sc(f)) / 2;
    return { x: f.pos[0] + dir.x * s, z: f.pos[1] + dir.z * s, dir };
  };
  // Does the slab's top rectangle (grown by `pad`) hold the point p?
  const holds = (s, p, pad = 0.45) => {
    const r = rad(-(s.rot || 0));
    const dx = p.x - s.pos[0];
    const dz = p.z - s.pos[1];
    const lx = dx * Math.cos(r) - dz * Math.sin(r);
    const lz = dx * Math.sin(r) + dz * Math.cos(r);
    return Math.abs(lx) <= ((s.width || 2) * sc(s)) / 2 + pad && Math.abs(lz) <= ((s.depth || 1) * sc(s)) / 2 + pad;
  };
  // The chain up from the lowest flight: each next flight starts where the last one ended.
  const chain = [flights[0]];
  for (let i = 1; i < flights.length; i++) {
    if (Math.abs((flights[i].y || 0) - topY(chain[chain.length - 1])) < 0.06) chain.push(flights[i]);
  }
  const slabs = items.filter((f) => f.type === 'slab');
  const first = chain[0];
  const pts = [{ ...end(first, false), y: first.y || 0 }];
  for (let i = 0; i < chain.length; i++) {
    const f = chain[i];
    const top = end(f, true);
    pts.push({ x: top.x, z: top.z, y: topY(f) });
    const next = chain[i + 1];
    if (!next) break;
    const foot = end(next, false);
    const landing = slabs.find((s) => Math.abs(topY(s) - topY(f)) < 0.06 && holds(s, top) && holds(s, foot));
    if (landing) pts.push({ x: landing.pos[0], z: landing.pos[1], y: topY(f), landing: true });
    pts.push({ x: foot.x, z: foot.z, y: next.y || 0 });
  }
  return { pts, foot: end(first, false), top: end(chain[chain.length - 1], true) };
}

// Where the stairs of a floor start (the foot of its lowest flight) and end (the top of its
// highest flight, on the floor above), with the direction of the climb there.
function stairsOf(config, levelId) {
  const p = stairPath(config, levelId);
  return p && { foot: p.foot, top: p.top };
}

// Distance covered t seconds into a climb of `total` metres: a trapezoidal speed profile, up to
// CLIMB_SPEED with CLIMB_RAMP-second ramps (the whole climb lasts total / CLIMB_SPEED + CLIMB_RAMP).
function climbAlong(t, total) {
  const T = total / CLIMB_SPEED + CLIMB_RAMP;
  const v = total / (T - CLIMB_RAMP);
  if (t <= CLIMB_RAMP) return (v * t * t) / (2 * CLIMB_RAMP);
  if (t >= T - CLIMB_RAMP) return total - (v * (T - t) ** 2) / (2 * CLIMB_RAMP);
  return v * (t - CLIMB_RAMP / 2);
}

function signTexture(text) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 96;
  const g = c.getContext('2d');
  g.fillStyle = 'rgba(14, 20, 34, 0.82)';
  g.beginPath();
  g.roundRect(6, 10, 244, 76, 38);
  g.fill();
  g.strokeStyle = 'rgba(140, 190, 255, 0.9)';
  g.lineWidth = 4;
  g.stroke();
  g.fillStyle = '#fff';
  g.font = '600 40px system-ui, -apple-system, "PingFang SC", sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, 128, 50);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * The walk camera. `floorGroup(id)` is a floor's group in the scene (markers hang in it),
 * `level()` the floor on show, `goLevel(id)` shows another floor (world.setLevel).
 */
export function createWalker({ config, camera, floorGroup, level, goLevel, onRoom = () => {} }) {
  const navs = new Map();
  const nav = (id = level().id) => {
    if (!navs.has(id)) navs.set(id, buildNav(config, config.levels.find((l) => l.id === id)));
    return navs.get(id);
  };
  const levelIndex = (id) => config.levels.findIndex((l) => l.id === id);
  const eyeY = (l) => l.elevation + Math.min(EYE, l.wallHeight - 0.3);

  const pos = new THREE.Vector3();
  let yaw = 0;
  let pitch = 0;
  let active = false;
  let glide = null;   // { pts: [{x, z}], from, lens, total, t, dur, y0, y1 }
  let pending = null; // a stair climb waiting for its approach glide: { to, pts, e0, e1 }
  let climb = null;   // the climb playing: pending + { lens, total, t, dur }
  let enter = null;   // { pos, quat, fov, t }
  const keys = new Set();
  let room = null;
  const still = () => Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  // Floor markers per floor: a ring at each doorway, a sign on the stairs.
  const markers = new Map(); // level id -> { group, doors: [{ mid, a, b, mesh }], signs: [{ sprite, to, up }] }
  const ringGeo = new THREE.RingGeometry(0.17, 0.23, 40).rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.5, depthWrite: false, toneMapped: false });
  const cursor = new THREE.Mesh(new THREE.RingGeometry(0.2, 0.28, 48).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: '#8cc0ff', transparent: true, opacity: 0, depthWrite: false, toneMapped: false }));
  cursor.renderOrder = 3;
  let cursorLife = 0;
  function markersOf(id) {
    if (markers.has(id)) return markers.get(id);
    const group = new THREE.Group();
    group.visible = false;
    const n = nav(id);
    const doors = n.doors.map((d) => {
      const mesh = new THREE.Mesh(ringGeo, ringMat);
      mesh.position.set(d.mid.x, 0.015, d.mid.z);
      mesh.renderOrder = 2;
      group.add(mesh);
      return { ...d, mesh };
    });
    const signs = [];
    const i = levelIndex(id);
    const here = config.levels[i];
    const above = config.levels[i + 1];
    const below = config.levels[i - 1];
    const sign = (text, x, z, to, up) => {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: signTexture(text), transparent: true, depthWrite: false, toneMapped: false }));
      sprite.scale.set(0.72, 0.27, 1);
      sprite.position.set(x, Math.min(1.25, here.wallHeight - 0.4), z);
      sprite.renderOrder = 4;
      group.add(sprite);
      signs.push({ sprite, to, up });
    };
    const mine = stairsOf(config, id);
    if (above && mine) sign(`↑ ${above.name}`, mine.foot.x - mine.foot.dir.x * 0.35, mine.foot.z - mine.foot.dir.z * 0.35, above.id, true);
    const under = below && stairsOf(config, below.id);
    if (under) sign(`↓ ${below.name}`, under.top.x, under.top.z, below.id, false);
    floorGroup(id).add(group);
    const out = { group, doors, signs };
    markers.set(id, out);
    return out;
  }

  function placeCamera() {
    camera.position.copy(pos);
    camera.rotation.set(rad(pitch), rad(yaw), 0, 'YXZ');
  }

  function showMarkers() {
    for (const [id, m] of markers) m.group.visible = active && id === level().id;
    if (active) markersOf(level().id).group.visible = true;
    const g = floorGroup(level().id);
    if (cursor.parent !== g) g.add(cursor);
  }

  function reportRoom() {
    const r = nav().roomAt(pos.x, pos.z);
    const next = r ? r.id : null;
    if (next !== room) { room = next; onRoom(r ? { id: r.id, name: r.name } : null); }
  }

  function startGlide(pts, { y1 = eyeY(level()), turn = true } = {}) {
    const from = { x: pos.x, z: pos.z };
    const lens = [];
    let total = 0;
    let p = from;
    for (const q of pts) { const d = Math.hypot(q.x - p.x, q.z - p.z); lens.push(d); total += d; p = q; }
    glide = { pts, from, lens, total, t: 0, dur: 0.35 + total / GLIDE_SPEED, y0: pos.y, y1, turn };
  }

  function showCursor(p) {
    cursor.position.set(p.x, 0.02, p.z);
    cursorLife = 1;
  }

  // Glide to a floor point, routed through the doorways. False when it cannot be reached.
  function goTo(q) {
    const n = nav();
    const dest = n.nearest(q.x, q.z, 0.6);
    if (!dest) return false;
    const path = n.route({ x: pos.x, z: pos.z }, dest);
    if (!path) return false;
    showCursor(dest);
    startGlide(path);
    return true;
  }

  // Arrival on floor `id`: up the stairs, at the top of the flight below it; down, at the foot of
  // its own lowest flight; otherwise where the camera is, or the middle of its largest room.
  function arrive(id, how = null) {
    const l = config.levels.find((x) => x.id === id);
    const n = nav(id);
    const i = levelIndex(id);
    let at = null;
    let face = null;
    if (how === 'up') {
      const s = stairsOf(config, config.levels[i - 1]?.id);
      if (s) { at = { x: s.top.x + s.top.dir.x * 0.5, z: s.top.z + s.top.dir.z * 0.5 }; face = s.top.dir; }
    } else if (how === 'down') {
      const s = stairsOf(config, id);
      if (s) { at = { x: s.foot.x - s.foot.dir.x * 0.5, z: s.foot.z - s.foot.dir.z * 0.5 }; face = { x: -s.foot.dir.x, z: -s.foot.dir.z }; }
    }
    let spot = at && n.nearest(at.x, at.z, 2);
    if (!spot) spot = n.nearest(pos.x, pos.z, 1);
    if (!spot) {
      const big = [...n.walkable].sort((a, b) => b.w * b.d - a.w * a.d)[0];
      spot = big ? n.nearest(big.x + big.w / 2, big.z + big.d / 2, 3) || { x: big.x + big.w / 2, z: big.z + big.d / 2 } : { x: pos.x, z: pos.z };
    }
    return { spot, yaw: face ? yawOf(face.x, face.z) : yaw, y: eyeY(l) };
  }

  // The stairs from floor `id` as a camera path of waypoints { x, z, surf } (surf: the absolute
  // height of what is underfoot), from the step-on point to the far end of the last flight —
  // 'up': this floor's own stairs to the floor above; 'down': the stairs below, backwards, from
  // where a climb up lands on this floor. The arrival on the target floor is appended when the
  // climb starts. Null when the stairs do not reach the neighbouring floor.
  const climbPaths = new Map(); // "level id|up/down" -> { to, pts } | null
  function climbPath(id, how) {
    const key = `${id}|${how}`;
    if (climbPaths.has(key)) return climbPaths.get(key);
    const l = config.levels.find((x) => x.id === id);
    const next = config.levels[levelIndex(id) + (how === 'up' ? 1 : -1)];
    let out = null;
    if (next) {
      const from = how === 'up' ? l : next;
      const p = stairPath(config, from.id);
      const end = p && p.pts[p.pts.length - 1];
      if (p && Math.abs(from.elevation + end.y - (how === 'up' ? next : l).elevation) < 0.3) {
        const pts = how === 'up'
          ? [{ x: p.foot.x - p.foot.dir.x * 0.35, z: p.foot.z - p.foot.dir.z * 0.35, surf: l.elevation }]
          : [{ ...arrive(id, 'up').spot, surf: l.elevation }];
        for (const q of how === 'up' ? p.pts : [...p.pts].reverse()) pts.push({ x: q.x, z: q.z, surf: from.elevation + q.y });
        out = { to: next.id, pts };
      }
    }
    climbPaths.set(key, out);
    return out;
  }

  // The stair points a tap can hit on floor `id` (the 44 pt rule): samples along the treads of
  // its own flights ('up') and of the flight rising from below into this floor's stairwell
  // ('down'; only what pokes about a metre above the floor below's ceiling line is tappable).
  const stairTaps = new Map(); // level id -> [{ x, z, surf, how, to }]
  function stairTapsOf(id) {
    if (stairTaps.has(id)) return stairTaps.get(id);
    const l = config.levels.find((x) => x.id === id);
    const out = [];
    const sample = (pts, how, to, minSurf) => {
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 0.45));
        for (let k = 0; k <= n; k++) {
          const surf = a.surf + ((b.surf - a.surf) * k) / n;
          if (surf >= minSurf) out.push({ x: a.x + ((b.x - a.x) * k) / n, z: a.z + ((b.z - a.z) * k) / n, surf, how, to });
        }
      }
    };
    const up = climbPath(id, 'up');
    if (up) sample(up.pts.slice(1), 'up', up.to, -Infinity); // from the foot on (the approach is plain floor)
    const down = climbPath(id, 'down');
    if (down) sample(down.pts.slice(1), 'down', down.to, l.elevation - 1); // pts[0] is plain floor before the stairwell
    stairTaps.set(id, out);
    return out;
  }

  // Walk the stairs to floor `to`: glide to the step-on point (routed through the doorways, like
  // any tap on the floor), then climb the flights. False when there is no stair path or no way
  // to it — the caller falls back to the sign's plain level switch.
  function startClimb(to, how) {
    const c = climbPath(level().id, how);
    if (!c || c.to !== to) return false;
    const tl = config.levels.find((l) => l.id === to);
    const a = arrive(to, how);
    const pts = [...c.pts, { x: a.spot.x, z: a.spot.z, surf: tl.elevation }];
    const n = nav();
    const start = n.nearest(pts[0].x, pts[0].z, 1.2);
    const route = start && n.route({ x: pos.x, z: pos.z }, start);
    if (!route) return false;
    pending = { to, pts, e0: eyeY(level()) - level().elevation, e1: eyeY(tl) - tl.elevation };
    startGlide(route, { y1: eyeY(level()), turn: true });
    return true;
  }

  // Up or down the stairs to floor `to`. With reduced motion the floor switches at once, landed
  // at the arrival with no travel; without a climbable path (or a way to it) the sign's move of
  // before: switch and glide to the arrival.
  function climbTo(to, how) {
    if (still()) { goLevel(to); return; }
    if (!startClimb(to, how)) goLevel(to, how);
  }

  // A tap or a drag during a climb: skip to the arrival — the level switch the climb was heading
  // for, landed at once.
  function endClimb() {
    const c = climb;
    climb = null;
    glide = null;
    if (c) goLevel(c.to);
  }

  // An input while a climb is on: true when it was used up (the climb skipped to its arrival).
  // During the approach glide, still on this floor, the walk to the stairs is called off and the
  // input acts as it would otherwise.
  function interrupt() {
    if (climb) { endClimb(); return true; }
    if (pending) { pending = null; glide = null; }
    return false;
  }

  const walker = {
    get yaw() { return yaw; },
    set yaw(v) { yaw = v; },
    // The floor a running climb is heading for (the walk to its foot not counted), else null.
    get climbingTo() { return climb ? climb.to : null; },
    // Steps in at (x, z) on the floor on show, looking along `look` (°, like the orbit's azimuth).
    enter(x, z, look) {
      const n = nav();
      const spot = n.nearest(x, z, 3) || arrive(level().id).spot;
      active = true;
      enter = { pos: camera.position.clone(), quat: camera.quaternion.clone(), fov: camera.fov, t: 0 };
      pos.set(spot.x, eyeY(level()), spot.z);
      yaw = look;
      pitch = -8;
      glide = null;
      pending = null;
      climb = null;
      keys.clear();
      camera.near = 0.05;
      showMarkers();
      room = null;
      reportRoom();
    },
    exit() {
      active = false;
      glide = null;
      pending = null;
      climb = null;
      enter = null;
      keys.clear();
      cursorLife = 0;
      cursor.material.opacity = 0;
      showMarkers();
    },
    // The floor on show changed while walking: up or down (`how`) the stairs. `travel`: glide from
    // where we stood to the landing (a stair sign); otherwise (the floor buttons) be there at once,
    // so the camera never slides through the walls between.
    changedLevel(how, travel = true) {
      if (!active) return;
      pending = null; // a floor switch from outside (the floor buttons) ends any climb
      climb = null;
      const a = arrive(level().id, how);
      showMarkers();
      if (how && travel) {
        startGlide([a.spot], { y1: a.y, turn: false });
        yaw += angleTo(yaw, a.yaw);
      } else {
        glide = null;
        pos.set(a.spot.x, a.y, a.spot.z);
        yaw = a.yaw;
      }
      reportRoom();
    },
    look(dx, dy, height) {
      if (enter) return;
      if (interrupt()) return; // a drag during a climb skips to the arrival
      // A pixel of drag turns the view by the FOV-scaled gain (see LOOK_GAIN).
      const gain = THREE.MathUtils.radToDeg(2 * Math.tan(rad(camera.fov / 2)) / height) * LOOK_GAIN;
      yaw += dx * gain / Math.cos(rad(pitch));
      pitch = clamp(pitch + dy * gain, -PITCH_MAX, PITCH_MAX);
      if (glide) glide.turn = false;
    },
    pinch(startFov, scale) {
      if (enter) return;
      const fov = clamp(THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(rad(startFov / 2)) / scale)), 35, 85);
      if (fov === camera.fov) return;
      camera.fov = fov;
      camera.updateProjectionMatrix();
    },
    // A wheel / trackpad step: forwards (+) or backwards (-), in metres.
    step(m) {
      if (interrupt()) return;
      const a = rad(yaw);
      move(-Math.sin(a) * m, -Math.cos(a) * m);
    },
    key(code, down) {
      if (down) keys.add(code); else keys.delete(code);
      if (down) {
        glide = null;
        interrupt();
      }
    },

    // A tap at (px, py) CSS px on the canvas; `project(v)` gives a world point's screen px (or
    // null behind the eye). A stair sign or a doorway ring: returns 'stairs' | 'door' |
    // 'blocked', or null when the tap is on none of them. During a climb any tap skips to its
    // arrival.
    tapMarker(px, py, project) {
      if (enter) return null;
      if (interrupt()) return 'stairs';
      const m = markersOf(level().id);
      const eye = { x: pos.x, z: pos.z };
      const near = (p, r) => { const s = project(p); return s && Math.hypot(s.x - px, s.y - py) < r; };
      const v = new THREE.Vector3();
      for (const s of m.signs) {
        s.sprite.getWorldPosition(v);
        if (near(v, 56) && nav().sees(eye, { x: v.x, z: v.z }, 0.4)) {
          climbTo(s.to, s.up ? 'up' : 'down');
          return 'stairs';
        }
      }
      for (const d of m.doors) {
        d.mesh.getWorldPosition(v);
        if (!near(v, 34) || !nav().sees(eye, d.mid, 0.05)) continue;
        const far = Math.hypot(d.a.x - pos.x, d.a.z - pos.z) > Math.hypot(d.b.x - pos.x, d.b.z - pos.z) ? d.a : d.b;
        return goTo(far) ? 'door' : 'blocked';
      }
      return null;
    },
    // A tap on a stair flight's treads (its own go up, the flight rising from below goes down):
    // walk the stairs. Asked after the devices, so a lamp on the stairs keeps its tap.
    tapStairs(px, py, project) {
      if (enter) return false;
      const eye = { x: pos.x, z: pos.z };
      const v = new THREE.Vector3();
      let best = null;
      for (const h of stairTapsOf(level().id)) {
        v.set(h.x, h.surf + 0.03, h.z);
        const s = project(v);
        if (!s) continue;
        const d = Math.hypot(s.x - px, s.y - py);
        if (d >= 44 || (best && d >= best.d)) continue;
        if (!nav().sees(eye, h, 0.35)) continue;
        best = { d, h };
      }
      if (!best) return false;
      climbTo(best.h.to, best.h.how);
      return true;
    },
    // A tap along the ray (a THREE.Ray from the eye): glide to the floor point it meets.
    // Returns 'floor' | 'blocked' (a wall in the way, or no way there) | null (not the floor).
    tapFloor(ray) {
      if (enter) return null;
      if (interrupt()) return 'floor';
      if (ray.direction.y > -0.02) return null;
      const t = (level().elevation - ray.origin.y) / ray.direction.y;
      if (t <= 0 || t > 40) return null;
      const q = { x: ray.origin.x + ray.direction.x * t, z: ray.origin.z + ray.direction.z * t };
      if (!nav().sees({ x: pos.x, z: pos.z }, q, 0.05)) return 'blocked'; // a wall was tapped
      return goTo(q) ? 'floor' : 'blocked';
    },
    // Whether the eye sees (x, z) on the floor on show (picking ignores what a wall hides).
    sees(x, z) { return nav().sees({ x: pos.x, z: pos.z }, { x, z }); },

    update(dt) {
      if (!active) return false;
      let moving = false;
      if (enter) {
        enter.t = Math.min(1, enter.t + dt / 1.1);
        const k = ease(enter.t);
        const goal = new THREE.Quaternion().setFromEuler(new THREE.Euler(rad(pitch), rad(yaw), 0, 'YXZ'));
        camera.position.lerpVectors(enter.pos, pos, k);
        camera.quaternion.slerpQuaternions(enter.quat, goal, k);
        camera.fov = enter.fov + (FOV - enter.fov) * k;
        camera.updateProjectionMatrix();
        if (enter.t >= 1) enter = null;
        return true;
      }
      if (keys.size) {
        const f = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
        const s = (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0);
        const turn = (keys.has('ArrowLeft') || keys.has('KeyQ') ? 1 : 0) - (keys.has('ArrowRight') || keys.has('KeyE') ? 1 : 0);
        yaw += turn * TURN_SPEED * dt;
        const a = rad(yaw);
        const fx = -Math.sin(a), fz = -Math.cos(a);
        const len = Math.hypot(f, s) || 1;
        move(((fx * f + Math.cos(a) * s) / len) * KEY_SPEED * dt, ((fz * f - Math.sin(a) * s) / len) * KEY_SPEED * dt);
        moving = true;
      }
      if (glide) {
        glide.t = Math.min(glide.dur, glide.t + dt);
        const along = ease(glide.t / glide.dur) * glide.total;
        let p = glide.from;
        let left = along;
        let heading = null;
        for (let i = 0; i < glide.pts.length; i++) {
          const q = glide.pts[i];
          const L = glide.lens[i];
          if (left <= L || i === glide.pts.length - 1) {
            const k = L > 0 ? Math.min(1, left / L) : 1;
            pos.x = p.x + (q.x - p.x) * k;
            pos.z = p.z + (q.z - p.z) * k;
            if (L > 0.8) heading = yawOf(q.x - p.x, q.z - p.z);
            break;
          }
          left -= L;
          p = q;
        }
        pos.y = glide.y0 + (glide.y1 - glide.y0) * ease(glide.t / glide.dur);
        // Long legs turn the view towards where it goes (a glance back stays a glance back).
        if (glide.turn && heading !== null && glide.total > 1.2 && Math.abs(angleTo(yaw, heading)) < 120) {
          yaw += angleTo(yaw, heading) * (1 - Math.exp(-dt * 2.5));
        }
        if (glide.t >= glide.dur) glide = null;
        moving = true;
      }
      // The approach glide reached the stairs: the climb begins from where the camera stands.
      if (!glide && pending) {
        const c = pending;
        pending = null;
        c.pts[0] = { x: pos.x, z: pos.z, surf: c.pts[0].surf };
        c.lens = [];
        c.total = 0;
        for (let i = 1; i < c.pts.length; i++) {
          const d = Math.hypot(c.pts[i].x - c.pts[i - 1].x, c.pts[i].z - c.pts[i - 1].z);
          c.lens.push(d);
          c.total += d;
        }
        c.t = 0;
        c.dur = c.total / CLIMB_SPEED + CLIMB_RAMP;
        climb = c;
      }
      if (climb) {
        climb.t = Math.min(climb.dur, climb.t + dt);
        const along = climbAlong(climb.t, climb.total);
        let p = climb.pts[0];
        let left = along;
        let heading = null;
        let surf = p.surf;
        for (let i = 1; i < climb.pts.length; i++) {
          const q = climb.pts[i];
          const L = climb.lens[i - 1];
          if (left <= L || i === climb.pts.length - 1) {
            const k = L > 0 ? Math.min(1, left / L) : 1;
            pos.x = p.x + (q.x - p.x) * k;
            pos.z = p.z + (q.z - p.z) * k;
            surf = p.surf + (q.surf - p.surf) * k;
            if (L > 0.15) heading = yawOf(q.x - p.x, q.z - p.z);
            break;
          }
          left -= L;
          p = q;
        }
        // the eye rides its height above the treads, easing from this floor's to the next one's
        pos.y = surf + climb.e0 + (climb.e1 - climb.e0) * (climb.total > 0 ? along / climb.total : 1);
        // the view follows the way it walks, turning smoothly at the landing, pitched a little
        // down at the treads (at the landing the eye is level with the floor above: looking
        // straight would skim its surface)
        if (heading !== null) yaw += angleTo(yaw, heading) * (1 - Math.exp(-dt * 4));
        pitch += (-12 - pitch) * (1 - Math.exp(-dt * 2.5));
        if (climb.t >= climb.dur) {
          const to = climb.to;
          climb = null;
          goLevel(to); // the level switch the sign makes; the camera already stands at the arrival
        }
        moving = true;
      }
      if (cursorLife > 0) {
        cursorLife = Math.max(0, cursorLife - dt / 1.2);
        cursor.material.opacity = 0.85 * cursorLife;
        cursor.scale.setScalar(1 + (1 - cursorLife) * 0.5);
        moving = true;
      }
      placeCamera();
      if (moving) reportRoom();
      return moving;
    },
  };

  // A step with the keys: slides along a wall rather than stopping dead at it.
  function move(dx, dz) {
    const n = nav();
    const p = { x: pos.x, z: pos.z };
    for (const [mx, mz] of [[dx, dz], [dx, 0], [0, dz]]) {
      if (!mx && !mz) continue;
      const q = { x: p.x + mx, z: p.z + mz };
      if (n.clear(p, q) && n.free(q.x, q.z)) { pos.x = q.x; pos.z = q.z; return; }
    }
  }

  return walker;
}
