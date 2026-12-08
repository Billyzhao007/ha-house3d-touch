// Turns the rooms + openings of a plan into floors, walls and windows.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { box, mat, at, floorMesh } from './kit.js';
import { SLAB } from '../config.js';

const EXT_T = 0.2;   // exterior wall thickness
// house3d: the sun's blockers (a roof, and outer walls that never sink) are invisible but cast
// shadows. NB three.js decides shadow casting with the MAIN camera's layers, so they must stay on
// layer 0; the moon therefore casts no shadows (the roof would black out every room at night).
const INT_T = 0.1;   // interior wall thickness
const CURB = 0.14;   // height of the cut-away walls on the camera side
const EPS = 1e-4;
const NEAR = 0.15;   // how squarely an outer wall must face the camera to be cut away
const NEAR_BAND = 0.05; // ...and how far past that before it changes its mind
const WALL_TIME = 0.28; // seconds for a wall to sink or rise

const key = (v) => Math.round(v * 1000);

// Splits every room edge into wall segments, classifying each as exterior / interior
// and attaching the opening (door, window, ...) that covers it, if any.
// house3d: also used by the walk mode (three/walk.js) for collisions and sight lines.
export function wallSegments(config) {
  const lines = new Map();
  const line = (axis, c) => {
    const k = `${axis}:${key(c)}`;
    if (!lines.has(k)) lines.set(k, { axis, c, edges: [], openings: [] });
    return lines.get(k);
  };

  for (const r of config.roomParts) {
    line('x', r.z).edges.push({ a: r.x, b: r.x + r.w, inside: 1, room: r.id });
    line('x', r.z + r.d).edges.push({ a: r.x, b: r.x + r.w, inside: -1, room: r.id });
    line('z', r.x).edges.push({ a: r.z, b: r.z + r.d, inside: 1, room: r.id });
    line('z', r.x + r.w).edges.push({ a: r.z, b: r.z + r.d, inside: -1, room: r.id });
  }
  for (const o of config.openings) {
    const alongX = o.from[1] === o.to[1];
    const k = alongX ? `x:${key(o.from[1])}` : `z:${key(o.from[0])}`;
    const l = lines.get(k);
    if (!l) continue; // opening that is not on any wall: ignore
    const p = alongX ? [o.from[0], o.to[0]] : [o.from[1], o.to[1]];
    l.openings.push({ ...o, a: Math.min(...p), b: Math.max(...p) });
  }

  const segments = [];
  for (const l of lines.values()) {
    const pts = [...new Set([...l.edges, ...l.openings].flatMap((e) => [key(e.a), key(e.b)]))]
      .sort((p, q) => p - q).map((p) => p / 1000);
    const run = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const mid = (pts[i] + pts[i + 1]) / 2;
      const covering = l.edges.filter((e) => e.a < mid && mid < e.b);
      if (!covering.length) continue;
      // Two parts of the same room meet here: no wall between them.
      if (covering.length > 1 && covering.every((e) => e.room === covering[0].room)) continue;
      const seg = {
        axis: l.axis, c: l.c, a: pts[i], b: pts[i + 1],
        kind: covering.length > 1 ? 'interior' : 'exterior',
        inside: covering[0].inside,
        opening: l.openings.find((o) => o.a < mid && mid < o.b) || null,
      };
      const prev = run[run.length - 1];
      if (prev && Math.abs(prev.b - seg.a) < EPS && prev.kind === seg.kind
        && prev.inside === seg.inside && prev.opening === seg.opening) prev.b = seg.b;
      else run.push(seg);
    }
    // Free ends get a small extension so corners close up.
    run.forEach((s, i) => {
      s.freeA = !(run[i - 1] && Math.abs(run[i - 1].b - s.a) < EPS);
      s.freeB = !(run[i + 1] && Math.abs(run[i + 1].a - s.b) < EPS);
    });
    segments.push(...run);
  }
  // house3d: a free end reaches the middle of the wall it actually meets, so corners close
  // without a stub poking out of a thinner wall (the old fixed 10 cm made little "+" marks),
  // and an end that meets no wall (a door, an open edge, nothing) is not extended at all.
  const solid = (p) => !p.opening || p.opening.type === 'window';
  const half = (p) => (p.kind === 'exterior' ? EXT_T : INT_T) / 2;
  const meets = (s, at) => segments.filter((p) => p.axis !== s.axis && solid(p)
    && Math.abs(p.c - at) < EPS && p.a - EPS <= s.c && s.c <= p.b + EPS);
  for (const s of segments) {
    s.extA = s.freeA ? Math.max(0, ...meets(s, s.a).map(half)) : 0;
    s.extB = s.freeB ? Math.max(0, ...meets(s, s.b).map(half)) : 0;
  }
  return segments;
}

// A joint belongs to exactly one footprint, even when adjacent walls sink independently.
// Keep the collision centre-lines above intact; only the render solids get butt joints.
function strip(axis, c, a, b, t) {
  return axis === 'x' ? { x0: a, x1: b, z0: c - t / 2, z1: c + t / 2 }
    : { x0: c - t / 2, x1: c + t / 2, z0: a, z1: b };
}

function intersection(p, q) {
  const x0 = Math.max(p.x0, q.x0), x1 = Math.min(p.x1, q.x1);
  const z0 = Math.max(p.z0, q.z0), z1 = Math.min(p.z1, q.z1);
  return x1 - x0 > EPS && z1 - z0 > EPS ? { x0, x1, z0, z1 } : null;
}

// Subtract occupied rectangles without subdividing untouched ones.
function remainder(rect, occupied) {
  const parts = [rect];
  for (const q of occupied) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i], cut = intersection(p, q);
      if (!cut) continue;
      parts.splice(i, 1);
      if (cut.x0 - p.x0 > EPS) parts.push({ ...p, x1: cut.x0 });
      if (p.x1 - cut.x1 > EPS) parts.push({ ...p, x0: cut.x1 });
      if (cut.z0 - p.z0 > EPS) parts.push({ ...cut, z0: p.z0, z1: cut.z0 });
      if (p.z1 - cut.z1 > EPS) parts.push({ ...cut, z0: cut.z1, z1: p.z1 });
    }
  }
  return parts;
}

function wallLayout(rooms, openings) {
  const segments = wallSegments({ roomParts: rooms, openings });
  // Keep the exterior envelope continuous past the cut interior walls. Within an envelope
  // a solid jamb wins over glazing; X wins an equal corner regardless of room order.
  const rank = (s) => (s.opening && s.opening.type !== 'window' ? 4 : 0)
    + (s.kind === 'interior' ? 2 : 0) + (s.opening?.type === 'window' ? 1 : 0);
  const occupied = [];
  const rects = new Map();
  for (const s of segments.sort((a, b) => rank(a) - rank(b) || (a.axis === 'z') - (b.axis === 'z'))) {
    const rect = strip(s.axis, s.c, s.a - s.extA, s.b + s.extB, s.kind === 'exterior' ? EXT_T : INT_T);
    s.tiles = remainder(rect, occupied);
    occupied.push(rect);
    rects.set(s, rect);
  }
  // house3d: an L corner between two solid outer walls is its own piece, not part of either wall
  // (the x wall used to own the whole block, so a standing z wall lost its corner whenever only
  // the x side sank): it stands while either adjacent side stands. Corners with a window or door
  // on either side keep the old ownership (their rails and glazing are fitted to the tiles).
  const corners = [];
  const claimed = []; // earlier corner blocks: junctions of 3+ walls must not overlap themselves
  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) {
      const p = segments[i], q = segments[j];
      if (p.axis === q.axis || p.kind !== 'exterior' || q.kind !== 'exterior' || p.opening || q.opening) continue;
      const cut = intersection(rects.get(p), rects.get(q));
      if (!cut) continue;
      for (const rect of remainder(cut, claimed)) {
        corners.push({ rect, x: p.axis === 'x' ? p : q, z: p.axis === 'x' ? q : p });
        claimed.push(rect);
        p.tiles = p.tiles.flatMap((t) => remainder(t, [rect]));
        q.tiles = q.tiles.flatMap((t) => remainder(t, [rect]));
      }
    }
  }
  return { segments, corners };
}

function slabFootprint(r) {
  return { x0: r.x - EXT_T / 2, x1: r.x + r.w + EXT_T / 2, z0: r.z - EXT_T / 2, z1: r.z + r.d + EXT_T / 2 };
}

function prism({ x0, x1, z0, z1 }, y0, y1) {
  return new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0).translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
}

// house3d: the outline of a union of rectangles {x, z, w, d}: edge pieces not shared with another
// rectangle of the union, as [x1, z1, x2, z2].
function outlineOf(rects) {
  const out = [];
  const E = 1e-6;
  for (const { x, z, w, d } of rects) {
    const edges = [[x, z, x + w, z, 'h', -1], [x, z + d, x + w, z + d, 'h', 1], [x, z, x, z + d, 'v', -1], [x + w, z, x + w, z + d, 'v', 1]];
    for (const [ax, az, bx, bz, o, sideSign] of edges) {
      const c = o === 'h' ? az : ax;
      let pieces = [[o === 'h' ? ax : az, o === 'h' ? bx : bz]];
      for (const q of rects) {
        const touches = o === 'h' ? (sideSign < 0 ? Math.abs(q.z + q.d - c) < E : Math.abs(q.z - c) < E)
          : (sideSign < 0 ? Math.abs(q.x + q.w - c) < E : Math.abs(q.x - c) < E);
        if (!touches) continue;
        const [lo, hi] = o === 'h' ? [q.x, q.x + q.w] : [q.z, q.z + q.d];
        pieces = pieces.flatMap(([p0, p1]) => [[p0, Math.min(p1, lo)], [Math.max(p0, hi), p1]].filter(([u, v]) => v - u > E));
      }
      for (const [p0, p1] of pieces) out.push(o === 'h' ? [p0, c, p1, c] : [c, p0, c, p1]);
    }
  }
  return out;
}

// One floor of the home, standing on y = 0: `level` is one of config.levels. The lowest
// stands on a plinth; a floor above it rests on a slab under each of its rooms.
// The outer walls facing the camera sink to a curb so the rooms stay in view: `view()` says
// where the camera is, `update()` moves the walls and reports when they have stopped.
export function buildHouse(config, level = config.levels[0]) {
  const group = new THREE.Group();
  const floors = [];
  const H = level.wallHeight;
  const Hi = Math.min(config.interiorWallHeight, H);
  const rooms = config.roomParts.filter((r) => r.level === level.id);
  const openings = config.openings.filter((o) => o.level === level.id);
  const { minX, minZ, maxX, maxZ } = level.bounds;

  if (level.elevation === 0) {
    // Plinth the model stands on.
    const plinth = box(maxX - minX + 0.7, 0.3, maxZ - minZ + 0.7, mat('#141927', { rough: 0.9 }), { r: 0.12 });
    at(plinth, (minX + maxX) / 2, -0.305, (minZ + maxZ) / 2);
    plinth.receiveShadow = true;
    group.add(plinth);
  } else {
    const slab = mat('#1d2232', { rough: 0.9 });
    const layers = new Map();
    for (const r of rooms.filter((p) => p.floor !== 'none')) {
      const y = r.floorY || 0;
      if (!layers.has(y)) layers.set(y, []);
      const occupied = layers.get(y), rect = slabFootprint(r);
      for (const tile of remainder(rect, occupied)) {
        const s = new THREE.Mesh(prism(tile, y - SLAB, y - 0.01), slab);
        s.receiveShadow = true;
        group.add(s);
      }
      occupied.push(rect);
    }
  }

  for (const room of rooms) {
    if (room.floor === 'none') continue; // house3d: a stairwell or void shows the floor below
    const floor = floorMesh(room, room.floor);
    floor.position.y = room.floorY || 0; // house3d: a half-level room (a WC on the stair landing)
    floor.userData = { kind: 'room', id: room.id };
    floors.push(floor);
    group.add(floor);
  }
  // house3d: a room that is not part of the smart home ("active": false) is dimmed by a dark,
  // see-through volume up to the cut interior walls: its furniture stays visible, just dim. The
  // volume is a flat top per rectangle plus sides only along the room's outline, so the seams
  // between the parts of one room get no sides (two sides face to face read as a black bar).
  const veil = new THREE.MeshBasicMaterial({ color: '#03050b', transparent: true, opacity: 0.6, depthWrite: false, side: THREE.DoubleSide });
  const vh = Hi + 0.06;
  for (const id of new Set(rooms.filter((r) => r.active === false).map((r) => r.id))) {
    const parts = rooms.filter((r) => r.id === id);
    for (const r of parts) {
      const top = new THREE.Mesh(new THREE.PlaneGeometry(r.w, r.d), veil);
      top.rotation.x = -Math.PI / 2;
      top.position.set(r.x + r.w / 2, vh + 0.002, r.z + r.d / 2);
      top.renderOrder = 5;
      group.add(top);
    }
    for (const [x1, z1, x2, z2] of outlineOf(parts)) {
      const len = Math.hypot(x2 - x1, z2 - z1);
      const side = new THREE.Mesh(new THREE.PlaneGeometry(len, vh), veil);
      side.position.set((x1 + x2) / 2, vh / 2 + 0.002, (z1 + z2) / 2);
      if (z1 === z2) side.rotation.y = 0; else side.rotation.y = Math.PI / 2;
      side.renderOrder = 5;
      group.add(side);
    }
  }

  const wallBody = mat('#e7e3db', { rough: 0.95 });
  const wallCap = mat('#262b3a', { rough: 0.8 });
  const wallMats = [wallBody, wallBody, wallCap, wallBody, wallBody, wallBody];
  const blocker = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
  const glass = new THREE.MeshStandardMaterial({
    color: '#9cc0ff', roughness: 0.08, transparent: true, opacity: 0.22,
    emissive: '#3d5fae', emissiveIntensity: 0.5,
  });
  const frame = mat('#2c3142', { rough: 0.6 });
  // house3d: a sunken room ("floorY" < 0) is lined with walls from its floor up to the level's floor.
  for (const id of new Set(rooms.filter((r) => r.floorY < 0).map((r) => r.id))) {
    const parts = rooms.filter((r) => r.id === id);
    const y0 = Math.min(...parts.map((r) => r.floorY));
    const occupied = [];
    for (const [x1, z1, x2, z2] of outlineOf(parts)) {
      const rect = z1 === z2 ? strip('x', z1, x1, x2, INT_T) : strip('z', x1, z1, z2, INT_T);
      for (const tile of remainder(rect, occupied)) {
        const side = new THREE.Mesh(prism(tile, y0, 0), wallBody);
        side.castShadow = side.receiveShadow = true;
        group.add(side);
      }
      occupied.push(rect);
    }
  }

  // A wall piece running from a..b along its axis, between heights y0..y1.
  const piece = (s, a, b, y0, y1, t, materials = wallMats, parent = group) => {
    if (b - a <= EPS || y1 - y0 <= EPS) return;
    const rect = strip(s.axis, s.c, a, b, t);
    const add = (tile) => {
      const m = new THREE.Mesh(prism(tile, y0, y1), materials);
      m.castShadow = materials !== glass;
      m.receiveShadow = materials !== blocker;
      parent.add(m);
    };
    if (materials === blocker) add(rect); // shadow-only, intentionally wider than the visible wall
    else for (const tile of s.tiles) {
      const clipped = intersection(rect, tile);
      if (clipped) add(clipped);
    }
  };

  // The four sides of the floor, each with its outer walls standing and cut away.
  const sides = new Map();
  const sideOf = (nx, nz) => {
    const k = `${nx},${nz}`;
    if (!sides.has(k)) {
      const side = { nx, nz, tall: new THREE.Group(), curb: new THREE.Group(), near: null, up: 1 };
      group.add(side.tall, side.curb);
      sides.set(k, side);
    }
    return sides.get(k);
  };

  const { segments: laidWalls, corners } = wallLayout(rooms, openings);
  for (const s of laidWalls) {
    const exterior = s.kind === 'exterior';
    const t = exterior ? EXT_T : INT_T;
    const a = s.a - s.extA;
    const b = s.b + s.extB;
    const type = s.opening?.type;
    let parent = group;

    // house3d: for the sun, every outer wall stands full height (even when sunk for the camera)
    // and is solid except at windows (and open gaps): closed doors block it too.
    if (exterior && type !== 'open') {
      const sunPiece = (y0, y1) => piece(s, a, b, y0, y1, t + 0.02, blocker);
      if (type === 'window') {
        sunPiece(0, s.opening.sill);
        sunPiece(Math.min(s.opening.head, H), H + 0.05);
      } else sunPiece(0, H + 0.05);
    }

    if (exterior) {
      // Outward normal of an exterior wall points away from its room.
      const side = sideOf(s.axis === 'z' ? -s.inside : 0, s.axis === 'x' ? -s.inside : 0);
      // house3d: an open edge with "curb": false has no curb either (a floor edge facing a landing)
      if (type !== 'door' && s.opening?.curb !== false) piece(s, a, b, 0, CURB, t, wallMats, side.curb);
      parent = side.tall;
    }
    if (type === 'door' || type === 'open') continue;

    const height = exterior ? H : Hi;
    if (type === 'window' && exterior) {
      const { sill, head } = s.opening;
      piece(s, a, b, 0, Math.min(sill, H), t, wallMats, parent);
      piece(s, a, b, head, H, t, wallMats, parent);
      if (!s.tiles.length || sill >= H) continue;
      // Butt the rails to the jambs and glaze each clear bay, not the whole framed rectangle.
      const lo = Math.min(...s.tiles.map((p) => s.axis === 'x' ? p.x0 : p.z0));
      const hi = Math.max(...s.tiles.map((p) => s.axis === 'x' ? p.x1 : p.z1));
      const top = Math.min(head, H), fw = Math.min(0.05, (hi - lo) / 2, (top - sill) / 2);
      piece(s, lo, lo + fw, sill, top, 0.07, frame, parent);
      piece(s, hi - fw, hi, sill, top, 0.07, frame, parent);
      piece(s, lo + fw, hi - fw, sill, sill + fw, 0.07, frame, parent);
      piece(s, lo + fw, hi - fw, top - fw, top, 0.07, frame, parent);
      const fill = (a0, a1, thickness, material) => piece(s, a0, a1, sill + fw, top - fw, thickness, material, parent);
      if (b - a > 1.2 && hi - lo > 3 * fw) {
        const mid = (lo + hi) / 2;
        fill(lo + fw, mid - fw / 2, 0.03, glass);
        fill(mid - fw / 2, mid + fw / 2, 0.07, frame);
        fill(mid + fw / 2, hi - fw, 0.03, glass);
      } else fill(lo + fw, hi - fw, 0.03, glass);
      continue;
    }
    if (type === 'window') {
      // house3d: a window in an interior wall is a hole without glass: wall under its sill
      // (and over its head) up to the cut height
      const { sill, head } = s.opening;
      if (sill > 0) piece(s, a, b, 0, Math.min(sill, height), t, wallMats, parent);
      if (head < height) piece(s, a, b, head, height, t, wallMats, parent);
      if (sill > Hi) piece(s, a, b, Hi, Math.min(sill, H), 0.04, blocker);
      if (Hi < H && head < H) piece(s, a, b, Math.max(Hi, head), H, 0.04, blocker);
      continue;
    }

    piece(s, a, b, 0, height, t, wallMats, parent);
    // Interior walls are drawn cut low, but lamps should still be contained by the
    // real, full-height wall: an invisible shadow caster fills in the missing part.
    if (!exterior && Hi < H) piece(s, a, b, Hi, H, 0.04, blocker);
  }

  // house3d: a roof for the sun (it would otherwise shine straight down into every room)
  for (const r of rooms.filter((p) => !p.outdoor)) {
    const roof = new THREE.Mesh(new THREE.BoxGeometry(r.w + EXT_T, 0.06, r.d + EXT_T), blocker);
    roof.position.set(r.x + r.w / 2, H + 0.03, r.z + r.d / 2);
    roof.castShadow = true;
    group.add(roof);
  }

  const low = CURB / H;
  // house3d: the outer L corners (wallLayout): each stands while either adjacent side stands,
  // and sinks to the curb only when both do. Corners between the same two sides always share a
  // pose, so they share one tall and one curb group: direct child groups of `group` are scopes
  // for batchStatic (world.js), which then merges each group's corners into one mesh it can still
  // sink and toggle (a bare mesh would be baked into the root batch, standing for good).
  const cornerSets = new Map();
  for (const c of corners) {
    const sx = sideOf(0, -c.x.inside), sz = sideOf(-c.z.inside, 0);
    const k = `${sx.nz},${sz.nx}`;
    if (!cornerSets.has(k)) {
      const set = { sx, sz, tall: new THREE.Group(), curb: new THREE.Group() };
      set.curb.visible = false; // sides start standing (up 1)
      group.add(set.tall, set.curb);
      cornerSets.set(k, set);
    }
    const set = cornerSets.get(k);
    const tall = new THREE.Mesh(prism(c.rect, 0, H), wallMats);
    tall.castShadow = tall.receiveShadow = true;
    const curb = new THREE.Mesh(prism(c.rect, 0, CURB), wallMats);
    curb.castShadow = curb.receiveShadow = true;
    set.tall.add(tall);
    set.curb.add(curb);
  }
  const poseCorners = () => {
    for (const c of cornerSets.values()) {
      const up = Math.max(c.sx.up, c.sz.up);
      c.curb.visible = up === 0;
      c.tall.visible = up > 0;
      c.tall.scale.y = low + (1 - low) * up * up * (3 - 2 * up);
    }
  };
  let standing = false; // house3d: walk mode: every outer wall stands, whatever the camera does
  const pose = (side) => {
    const sunk = side.up === 0;
    side.curb.visible = sunk;
    side.tall.visible = !sunk;
    side.tall.scale.y = low + (1 - low) * side.up * side.up * (3 - 2 * side.up);
  };

  return {
    group,
    floors,
    glass, // house3d: brightened by daylight (world.js)
    // house3d: the group of the outer walls facing (nx, nz): things hung on them (curtains) sink with them
    sideGroup: (nx, nz) => sides.get(`${nx},${nz}`)?.tall || null,
    // house3d: walk mode: the outer walls rise and stay up (false: they follow view() again).
    stand(on) {
      standing = on;
      if (on) for (const side of sides.values()) side.near = false;
    },
    // The camera looks from (dx, dz), a horizontal unit vector. The first call sets the walls at once.
    view(dx, dz) {
      for (const side of sides.values()) {
        const facing = standing ? -1 : side.nx * dx + side.nz * dz;
        if (side.near === null) {
          side.near = facing > NEAR;
          side.up = side.near ? 0 : 1;
          pose(side);
        } else {
          side.near = facing > NEAR + (side.near ? -NEAR_BAND : NEAR_BAND);
        }
      }
      poseCorners();
    },
    // Returns 'moving' while a wall is sinking or rising, 'stopped' on the frame the last one
    // comes to rest (the shadows are out of date then), and null otherwise.
    update(dt) {
      let moving = false;
      let stopped = false;
      for (const side of sides.values()) {
        const goal = side.near ? 0 : 1;
        if (side.up === goal) continue;
        const step = dt / WALL_TIME;
        side.up = goal > side.up ? Math.min(goal, side.up + step) : Math.max(goal, side.up - step);
        pose(side);
        if (side.up === goal) stopped = true;
        else moving = true;
      }
      poseCorners();
      return moving ? 'moving' : stopped ? 'stopped' : null;
    },
  };
}

// house3d: what the walk mode adds to a floor (three/walk.js): the interior walls from the cut
// height up to the ceiling, a header over every door, and a ceiling over each room. A room part
// under a floored room of the level above gets its ceiling at this level's wall height; under a
// void of the level above none (that level's own shell closes it); under nothing at all (a
// double-height space such as a living room's void) at the top of the level above. Merged into two
// meshes; hidden until the walk mode shows it.
export function buildShell(config, level) {
  const H = level.wallHeight;
  const Hi = Math.min(config.interiorWallHeight, H);
  const rooms = config.roomParts.filter((r) => r.level === level.id);
  const openings = config.openings.filter((o) => o.level === level.id);
  const idx = config.levels.findIndex((l) => l.id === level.id);
  const below = config.levels[idx - 1] || null;
  // The slab band under this floor's walls (the floor below's top to this floor's): the floor
  // slabs of floored rooms fill it; along a void (a stairwell shaft) nothing does, and the climb
  // up the stairs passes the eye right through it — wall it from inside the shell.
  const gap = below ? Math.max(0, level.elevation - (below.elevation + below.wallHeight)) : 0;
  const slabs = rooms.filter((r) => r.floor !== 'none').map(slabFootprint);
  const walls = [];
  const { segments: laidWalls, corners } = wallLayout(rooms, openings);
  // The outer corners' slab band too (the corner blocks themselves are full height already).
  if (gap > EPS) for (const c of corners) {
    for (const uncovered of remainder(c.rect, slabs)) walls.push(prism(uncovered, -gap, 0));
  }
  for (const s of laidWalls) {
    const exterior = s.kind === 'exterior';
    const type = s.opening?.type;
    const add = (y0, y1) => {
      if (y1 - y0 > EPS) for (const tile of s.tiles) walls.push(prism(tile, y0, y1));
    };
    if (type === 'open') continue;
    if (type === 'door') { add(s.opening.head, H); continue; }
    // Use the slab edges themselves, not samples of the room centre-line. Otherwise a
    // fraction of the shell band can sit precisely on the slab's exposed side or underside.
    if (gap > EPS) for (const tile of s.tiles) {
      for (const uncovered of remainder(tile, slabs)) walls.push(prism(uncovered, -gap, 0));
    }
    if (exterior) continue; // already full height
    if (type === 'window') {
      const { sill, head } = s.opening;
      if (sill > Hi) add(Hi, Math.min(sill, H));
      add(Math.max(Hi, head), H);
      continue;
    }
    add(Hi, H);
  }

  const next = config.levels[idx + 1] || null;
  const upper = next ? config.roomParts.filter((r) => r.level === next.id) : [];
  const high = next ? next.elevation - level.elevation + next.wallHeight : H;
  const ceilings = [];
  for (const r of rooms) {
    if (r.outdoor) continue;
    const cuts = (lo, hi, key) => [...new Set([lo, hi, ...upper.flatMap((u) => [u[key], u[key] + (key === 'x' ? u.w : u.d)])
      .filter((v) => v > lo + 1e-3 && v < hi - 1e-3)])].sort((p, q) => p - q);
    const xs = cuts(r.x, r.x + r.w, 'x');
    const zs = cuts(r.z, r.z + r.d, 'z');
    for (let i = 0; i < xs.length - 1; i++) {
      for (let j = 0; j < zs.length - 1; j++) {
        const cx = (xs[i] + xs[i + 1]) / 2;
        const cz = (zs[j] + zs[j + 1]) / 2;
        const above = upper.find((u) => cx > u.x && cx < u.x + u.w && cz > u.z && cz < u.z + u.d);
        if (above && above.floor === 'none') continue;
        const y = !next || above ? H - 0.004 : high - 0.004;
        const g = new THREE.PlaneGeometry(xs[i + 1] - xs[i], zs[j + 1] - zs[j]);
        g.rotateX(Math.PI / 2); // facing down
        g.translate(cx, y, cz);
        ceilings.push(g);
      }
    }
  }

  const group = new THREE.Group();
  group.visible = false;
  if (walls.length) {
    const m = new THREE.Mesh(mergeGeometries(walls), mat('#e7e3db', { rough: 0.95 }));
    m.receiveShadow = true;
    group.add(m);
  }
  if (ceilings.length) {
    // the sky light comes from above, so a ceiling would read black: a faint glow of its own
    const m = new THREE.Mesh(mergeGeometries(ceilings), mat('#efede8', { rough: 1, emissive: '#9aa1b5', emissiveIntensity: 0.14 }));
    m.receiveShadow = true;
    group.add(m);
  }
  for (const g of [...walls, ...ceilings]) g.dispose();
  return group;
}
