// Turns the rooms + openings of a plan into floors, walls and windows.
import * as THREE from 'three';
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
function wallSegments(config) {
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
    for (const r of rooms) {
      const s = box(r.w + EXT_T, SLAB - 0.01, r.d + EXT_T, slab, { r: 0 });
      at(s, r.x + r.w / 2, -SLAB, r.z + r.d / 2);
      s.receiveShadow = true;
      group.add(s);
    }
  }

  for (const room of rooms) {
    const floor = floorMesh(room, room.floor);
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

  // A wall piece running from a..b along its axis, between heights y0..y1.
  const piece = (s, a, b, y0, y1, t, materials = wallMats, parent = group) => {
    const len = b - a;
    const geo = s.axis === 'x' ? new THREE.BoxGeometry(len, y1 - y0, t) : new THREE.BoxGeometry(t, y1 - y0, len);
    const m = new THREE.Mesh(geo, materials);
    const mid = (a + b) / 2;
    m.position.set(s.axis === 'x' ? mid : s.c, (y0 + y1) / 2, s.axis === 'x' ? s.c : mid);
    m.castShadow = m.receiveShadow = true;
    parent.add(m);
    return m;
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

  for (const s of wallSegments({ roomParts: rooms, openings })) {
    const exterior = s.kind === 'exterior';
    const t = exterior ? EXT_T : INT_T;
    const a = s.a - s.extA;
    const b = s.b + s.extB;
    const type = s.opening?.type;
    let parent = group;

    // house3d: for the sun, every outer wall stands full height (even when sunk for the camera)
    // and is solid except at windows (and open gaps): closed doors block it too.
    if (exterior && type !== 'open') {
      const sunPiece = (y0, y1) => {
        const m = piece(s, a, b, y0, y1, t + 0.02, blocker, group);
        m.receiveShadow = false;
      };
      if (type === 'window') {
        sunPiece(0, s.opening.sill);
        sunPiece(Math.min(s.opening.head, H), H + 0.05);
      } else sunPiece(0, H + 0.05);
    }

    if (exterior) {
      // Outward normal of an exterior wall points away from its room.
      const side = sideOf(s.axis === 'z' ? -s.inside : 0, s.axis === 'x' ? -s.inside : 0);
      if (type !== 'door') piece(s, a, b, 0, CURB, t, wallMats, side.curb);
      parent = side.tall;
    }
    if (type === 'door' || type === 'open') continue;

    const height = exterior ? H : Hi;
    if (type === 'window' && exterior) {
      const { sill, head } = s.opening;
      piece(s, a, b, 0, sill, t, wallMats, parent);
      piece(s, a, b, Math.min(head, H), H, t, wallMats, parent);
      const pane = piece(s, a, b, sill, head, 0.03, glass, parent);
      pane.castShadow = false;
      const fw = 0.05;
      const bars = [[a, a + fw, sill, head], [b - fw, b, sill, head], [a, b, sill, sill + fw], [a, b, head - fw, head]];
      if (b - a > 1.2) bars.push([(a + b) / 2 - fw / 2, (a + b) / 2 + fw / 2, sill, head]);
      for (const [fa, fb, y0, y1] of bars) piece(s, fa, fb, y0, y1, 0.07, frame, parent);
      continue;
    }
    if (type === 'window') continue; // a window in an interior wall is just a gap

    piece(s, a, b, 0, height, t, wallMats, parent);
    // Interior walls are drawn cut low, but lamps should still be contained by the
    // real, full-height wall: an invisible shadow caster fills in the missing part.
    if (!exterior && Hi < H) piece(s, a, b, Hi, H, 0.04, blocker).receiveShadow = false;
  }

  // house3d: a roof for the sun (it would otherwise shine straight down into every room)
  for (const r of rooms) {
    const roof = new THREE.Mesh(new THREE.BoxGeometry(r.w + EXT_T, 0.06, r.d + EXT_T), blocker);
    roof.position.set(r.x + r.w / 2, H + 0.03, r.z + r.d / 2);
    roof.castShadow = true;
    group.add(roof);
  }

  const low = CURB / H;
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
    // The camera looks from (dx, dz), a horizontal unit vector. The first call sets the walls at once.
    view(dx, dz) {
      for (const side of sides.values()) {
        const facing = side.nx * dx + side.nz * dz;
        if (side.near === null) {
          side.near = facing > NEAR;
          side.up = side.near ? 0 : 1;
          pose(side);
        } else {
          side.near = facing > NEAR + (side.near ? -NEAR_BAND : NEAR_BAND);
        }
      }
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
      return moving ? 'moving' : stopped ? 'stopped' : null;
    },
  };
}
