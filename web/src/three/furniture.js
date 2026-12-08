// Procedural furniture library. Every builder returns a Group standing on y = 0,
// centred on its footprint and facing +z; the plan's "rot" turns it from there.
import * as THREE from 'three';
import { box, cyl, mat, at, rng, floorMaterial, floorRepeat } from './kit.js';

const WOOD = '#a98459';
const DARK_WOOD = '#5a4334';
const WHITE = '#eceae5';
const BLACK = '#1b1c21';
const METAL = '#9a9fa8';

const group = (...children) => {
  const g = new THREE.Group();
  g.add(...children.flat().filter(Boolean));
  return g;
};

function darker(hex, k = 0.75) {
  return `#${new THREE.Color(hex).multiplyScalar(k).getHexString()}`;
}

function legs(w, d, h, material, inset = 0.06, r = 0.022) {
  const out = [];
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    out.push(at(cyl(r, r * 0.8, h, material, 10), sx * (w / 2 - inset), 0, sz * (d / 2 - inset)));
  }
  return out;
}

function seating(width, depth, color, cushions) {
  const fabric = mat(color, { rough: 1 });
  const dark = mat(darker(color, 0.82), { rough: 1 });
  const arm = 0.2;
  const inner = width - arm * 2;
  const parts = [
    ...legs(width, depth, 0.1, mat(BLACK, { rough: 0.5 }), 0.08),
    at(box(width, 0.2, depth, dark, { r: 0.05 }), 0, 0.1, 0),
    at(box(inner, 0.52, 0.24, dark, { r: 0.09 }), 0, 0.3, -depth / 2 + 0.12),
  ];
  for (const sx of [-1, 1]) parts.push(at(box(arm, 0.36, depth, dark, { r: 0.08 }), sx * (width / 2 - arm / 2), 0.3, 0));
  const cw = inner / cushions;
  for (let i = 0; i < cushions; i++) {
    const x = -inner / 2 + cw * (i + 0.5);
    parts.push(at(box(cw - 0.02, 0.17, depth - 0.3, fabric, { r: 0.06 }), x, 0.3, 0.1));
    const back = at(box(cw - 0.04, 0.36, 0.16, fabric, { r: 0.07 }), x, 0.46, -depth / 2 + 0.3);
    back.rotation.x = -0.14;
    parts.push(back);
  }
  return group(parts);
}

function chair(color = BLACK) {
  const m = mat(color, { rough: 0.7 });
  const back = at(box(0.42, 0.4, 0.04, m, { r: 0.02 }), 0, 0.47, -0.2);
  back.rotation.x = -0.1;
  return group(...legs(0.42, 0.42, 0.44, m, 0.04, 0.015), at(box(0.44, 0.05, 0.44, m, { r: 0.02 }), 0, 0.42, 0), back);
}

// house3d: a counter-height chair with a back and arms (seat at 0.65 m), facing +z
function barChair(color = '#efe8dc') {
  const m = mat(color, { rough: 0.8 });
  const frame = mat(METAL, { rough: 0.3, metal: 0.8 });
  const back = at(box(0.44, 0.34, 0.06, m, { r: 0.03 }), 0, 0.72, -0.2);
  back.rotation.x = -0.12;
  return group(
    ...legs(0.42, 0.42, 0.62, frame, 0.04, 0.012),
    at(box(0.36, 0.012, 0.012, frame, { r: 0 }), 0, 0.25, 0.17),               // foot rest
    at(box(0.46, 0.07, 0.46, m, { r: 0.03 }), 0, 0.62, 0),
    ...[-1, 1].map((sx) => at(box(0.05, 0.05, 0.36, m, { r: 0.02 }), sx * 0.22, 0.86, -0.02)), // arms
    ...[-1, 1].map((sx) => at(box(0.03, 0.2, 0.03, m, { r: 0.01 }), sx * 0.22, 0.68, 0.12)),
    back,
  );
}

// house3d: a swivel office chair (five-star base, gas lift), facing +z
function officeChair(color = '#2b2e37') {
  const m = mat(color, { rough: 0.8 });
  const base = mat(BLACK, { rough: 0.4, metal: 0.4 });
  const star = [];
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    const leg = at(box(0.04, 0.03, 0.3, base, { r: 0.01 }), Math.sin(a) * 0.15, 0.05, Math.cos(a) * 0.15);
    leg.rotation.y = a;
    star.push(leg, at(cyl(0.025, 0.025, 0.04, base, 10), Math.sin(a) * 0.29, 0, Math.cos(a) * 0.29));
  }
  const back = at(box(0.44, 0.55, 0.05, m, { r: 0.04 }), 0, 0.6, -0.22);
  back.rotation.x = -0.08;
  return group(...star, at(cyl(0.025, 0.025, 0.38, mat(METAL, { metal: 0.8, rough: 0.3 }), 10), 0, 0.06, 0),
    at(box(0.48, 0.08, 0.46, m, { r: 0.04 }), 0, 0.44, 0), back);
}

function doorLines(width, height, y, z, count, material) {
  const out = [];
  for (let i = 1; i < count; i++) out.push(at(box(0.008, height, 0.006, material, { r: 0 }), -width / 2 + (width / count) * i, y, z));
  return out;
}

const builders = {
  rug({ size = [2, 1.4], color = '#3b4a66' }) {
    const g = group(
      at(box(size[0], 0.016, size[1], mat(color, { rough: 1 }), { r: 0.006 }), 0, 0, 0),
      at(box(size[0] - 0.24, 0.018, size[1] - 0.24, mat(darker(color, 1.18), { rough: 1 }), { r: 0.006 }), 0, 0, 0),
    );
    g.userData.flat = true;
    return g;
  },

  sofa({ width = 2.2, color = '#8b93a7' }) {
    const g = seating(width, 0.95, color, width > 2 ? 3 : 2);
    // throw pillow
    const pillow = at(box(0.36, 0.36, 0.12, mat('#d9b98a', { rough: 1 }), { r: 0.05 }), -width / 2 + 0.42, 0.46, -0.1);
    pillow.rotation.set(-0.25, 0.3, 0.1);
    g.add(pillow);
    return g;
  },

  // house3d: an L-shaped sectional: a `width` run facing +z, its back along -z, with a return
  // reaching `depth2` (outer, back to front) at its +x end, backed on that +x side.
  cornerSofa({ width = 3, depth2 = 1.8, color = '#d9d0c1', pillows = ['#2c3e5c', '#b8742f', '#2a2a2e'] }) {
    const d = 0.95;
    const rl = depth2 - d; // the return beyond the main run's front
    const fabric = mat(color, { rough: 1 });
    const dark = mat(darker(color, 0.88), { rough: 1 });
    const g = group(
      at(box(width, 0.38, d, dark, { r: 0.04 }), 0, 0.02, 0),
      at(box(d, 0.38, rl, dark, { r: 0.04 }), width / 2 - d / 2, 0.02, d / 2 + rl / 2),
      at(box(width, 0.42, 0.22, fabric, { r: 0.08 }), 0, 0.4, -d / 2 + 0.11),
      at(box(0.22, 0.42, depth2 - 0.22, fabric, { r: 0.08 }), width / 2 - 0.11, 0.4, -d / 2 + 0.22 + (depth2 - 0.22) / 2),
      at(box(0.2, 0.2, d, fabric, { r: 0.08 }), -width / 2 + 0.1, 0.4, 0),
      at(box(d - 0.22, 0.2, 0.2, fabric, { r: 0.08 }), width / 2 - d / 2 - 0.11, 0.4, d / 2 + rl - 0.1),
      at(box(width - 0.42, 0.12, d - 0.22, fabric, { r: 0.05 }), -0.01, 0.4, 0.11),
      at(box(d - 0.22, 0.12, rl - 0.2, fabric, { r: 0.05 }), width / 2 - d / 2 - 0.11, 0.4, d / 2 + (rl - 0.2) / 2),
    );
    pillows.forEach((c, i) => {
      const p = at(box(0.42, 0.4, 0.13, mat(c, { rough: 1 }), { r: 0.06 }), -width / 2 + 0.55 + i * 0.75, 0.52, -d / 2 + 0.3);
      p.rotation.x = -0.25;
      g.add(p);
    });
    return g;
  },

  armchair({ color = '#c28a5a' }) {
    return seating(0.92, 0.88, color, 1);
  },

  coffeeTable({ width = 1.1 }) {
    const wood = mat(WOOD, { rough: 0.6 });
    return group(
      at(box(width, 0.04, 0.58, wood, { r: 0.015 }), 0, 0.36, 0),
      at(box(width - 0.16, 0.02, 0.44, mat(BLACK, { rough: 0.5 }), { r: 0.008 }), 0, 0.14, 0),
      ...legs(width, 0.58, 0.36, mat(BLACK, { rough: 0.5 }), 0.07, 0.015),
      at(box(0.24, 0.035, 0.17, mat('#c9553f', { rough: 0.9 }), { r: 0.006 }), 0.22, 0.4, 0.05),
      at(cyl(0.05, 0.04, 0.09, mat(WHITE, { rough: 0.4 })), -0.3, 0.4, -0.08),
    );
  },

  tv({ width = 1.7 }) {
    const sw = width * 0.84;
    const sh = sw * 0.5625;
    const screen = new THREE.MeshStandardMaterial({
      color: '#05070c', roughness: 0.25, emissive: '#27407a', emissiveIntensity: 0.35,
    });
    return group(
      at(box(width, 0.36, 0.4, mat(DARK_WOOD, { rough: 0.6 }), { r: 0.015 }), 0, 0.1, 0),
      ...legs(width, 0.4, 0.1, mat(BLACK), 0.08, 0.015),
      ...doorLines(width, 0.3, 0.13, 0.2, 3, mat(BLACK)),
      at(box(sw + 0.03, sh + 0.03, 0.035, mat(BLACK, { rough: 0.4 }), { r: 0.008 }), 0, 0.72, -0.15),
      at(box(sw - 0.02, sh - 0.02, 0.01, screen, { r: 0 }), 0, 0.745, -0.129),
      at(box(0.5, 0.07, 0.09, mat('#2a2c33', { rough: 0.7 }), { r: 0.02 }), 0, 0.46, 0.05),
    );
  },

  // house3d: a low TV stand without a TV (the TV is a linked device that stands on it)
  tvStand({ width = 1.5 }) {
    return group(
      at(box(width, 0.36, 0.4, mat(DARK_WOOD, { rough: 0.6 }), { r: 0.015 }), 0, 0.1, 0),
      ...legs(width, 0.4, 0.1, mat(BLACK), 0.08, 0.015),
      ...doorLines(width, 0.3, 0.13, 0.2, 3, mat(BLACK)),
    );
  },

  sideboard({ width = 1.6 }) {
    return group(
      ...legs(width, 0.42, 0.16, mat(BLACK), 0.07, 0.015),
      at(box(width, 0.6, 0.42, mat(WOOD, { rough: 0.6 }), { r: 0.015 }), 0, 0.16, 0),
      ...doorLines(width, 0.54, 0.19, 0.21, 4, mat(DARK_WOOD)),
      at(cyl(0.07, 0.05, 0.26, mat('#3d6b8c', { rough: 0.35 })), -width / 2 + 0.3, 0.76, 0),
      at(box(0.3, 0.05, 0.2, mat('#d8c9a8', { rough: 0.9 }), { r: 0.006 }), width / 2 - 0.35, 0.76, 0),
    );
  },

  diningSet({ width = 1.8, chairs = 6, color = '#b48d63' }) { // house3d: `color` for the table
    const depth = 0.95;
    const wood = mat(color, { rough: 0.55 });
    const g = group(
      at(box(width, 0.05, depth, wood, { r: 0.02 }), 0, 0.71, 0),
      ...legs(width, depth, 0.71, mat(BLACK, { rough: 0.5 }), 0.1, 0.028),
      at(cyl(0.16, 0.1, 0.07, mat(WHITE, { rough: 0.4 })), 0, 0.76, 0),
    );
    const perSide = Math.ceil(chairs / 2);
    for (let i = 0; i < chairs; i++) {
      const side = i < perSide ? 1 : -1;
      const k = i < perSide ? i : i - perSide;
      const n = i < perSide ? perSide : chairs - perSide;
      const c = chair('#2b2e37');
      c.position.set(-width / 2 + (width / n) * (k + 0.5), 0, side * (depth / 2 + 0.12));
      c.rotation.y = side > 0 ? Math.PI : 0;
      g.add(c);
    }
    return g;
  },

  // house3d: `seat: 'chair'` puts counter chairs with backs and arms instead of stools
  island({ width = 2.0, stools = 3, seat = 'stool', seatColor }) {
    const g = group(
      at(box(width - 0.12, 0.88, 0.62, mat('#39424f', { rough: 0.7 }), { r: 0.015 }), 0, 0, -0.04),
      at(box(width, 0.05, 0.86, mat('#e9e7e2', { rough: 0.3 }), { r: 0.015 }), 0, 0.88, 0),
    );
    for (let i = 0; i < stools; i++) {
      const x = -width / 2 + (width / stools) * (i + 0.5);
      if (seat === 'chair') {
        const c = barChair(seatColor);
        c.position.set(x, 0, 0.68);
        c.rotation.y = Math.PI; // facing the counter
        g.add(c);
        continue;
      }
      g.add(group(
        at(cyl(0.16, 0.16, 0.012, mat(BLACK, { rough: 0.4 })), x, 0, 0.62),
        at(cyl(0.015, 0.015, 0.64, mat(METAL, { rough: 0.3, metal: 0.8 }), 10), x, 0, 0.62),
        at(cyl(0.17, 0.15, 0.05, mat(seatColor || '#c28a5a', { rough: 0.9 })), x, 0.64, 0.62),
      ));
    }
    return g;
  },

  // house3d: `hob` / `sink` place the hob and the sink (metres from the centre along the run,
  // or false for none); the defaults keep the original layout.
  kitchen({ width = 3, upper = true, hob = -width / 4, sink = width / 4, top = '#33363d' }) {
    const front = mat('#e4e1da', { rough: 0.6 });
    const seam = mat('#b9b6ae');
    const n = Math.max(2, Math.round(width / 0.6));
    const g = group(
      at(box(width, 0.86, 0.6, front, { r: 0.008 }), 0, 0, 0),
      ...doorLines(width, 0.78, 0.06, 0.3, n, seam),
      at(box(width + 0.02, 0.04, 0.63, mat(top, { rough: 0.35 }), { r: 0.008 }), 0, 0.86, 0.005),
      hob === false ? null : at(box(0.58, 0.012, 0.5, mat('#0c0d10', { rough: 0.15 }), { r: 0 }), hob, 0.9, 0),
      sink === false ? null : at(box(0.5, 0.012, 0.38, mat(METAL, { rough: 0.3, metal: 0.9 }), { r: 0 }), sink, 0.9, 0.02),
      sink === false ? null : at(cyl(0.015, 0.015, 0.24, mat(METAL, { rough: 0.25, metal: 0.9 }), 10), sink, 0.9, -0.22),
    );
    if (upper) {
      g.add(...[
        at(box(width, 0.72, 0.35, front, { r: 0.008 }), 0, 1.48, -0.125),
        ...doorLines(width, 0.66, 1.51, 0.05, n, seam),
        hob === false ? null : at(box(0.7, 0.1, 0.42, mat('#2f3239', { rough: 0.4, metal: 0.4 }), { r: 0.008 }), hob, 1.42, -0.09),
      ].filter(Boolean));
    }
    return g;
  },

  fridge() {
    const body = mat('#c5c9d0', { rough: 0.35, metal: 0.5 });
    return group(
      at(box(0.7, 1.92, 0.68, body, { r: 0.025 }), 0, 0, 0),
      at(box(0.66, 0.008, 0.005, mat('#7c8088'), { r: 0 }), 0, 1.25, 0.34),
      at(box(0.02, 0.5, 0.03, mat('#70747c', { metal: 0.7, rough: 0.3 }), { r: 0.008 }), -0.26, 1.34, 0.35),
      at(box(0.02, 0.4, 0.03, mat('#70747c', { metal: 0.7, rough: 0.3 }), { r: 0.008 }), -0.26, 0.76, 0.35),
    );
  },

  // house3d: `frame` colours the base and headboard (wood); without it the headboard is a darker `color`
  bed({ width = 1.6, color = '#7f8fb5', frame = null }) {
    const depth = 2.1;
    const linen = mat('#f1efea', { rough: 1 });
    const g = group(
      at(box(width + 0.1, 0.26, depth + 0.04, mat(frame || DARK_WOOD, { rough: 0.7 }), { r: 0.03 }), 0, 0.04, 0),
      at(box(width + 0.16, 1.02, 0.1, mat(frame || darker(color, 0.6), { rough: frame ? 0.6 : 1 }), { r: 0.04 }), 0, 0, -depth / 2),
      at(box(width, 0.2, depth - 0.06, linen, { r: 0.07 }), 0, 0.28, 0.02),
      at(box(width + 0.05, 0.13, depth * 0.63, mat(color, { rough: 1 }), { r: 0.06 }), 0, 0.4, depth * 0.17),
      at(box(width + 0.06, 0.05, 0.3, mat(darker(color, 0.8), { rough: 1 }), { r: 0.02 }), 0, 0.5, depth * 0.36),
    );
    for (const sx of [-1, 1]) {
      const pillow = at(box(width / 2 - 0.14, 0.13, 0.42, linen, { r: 0.06 }), sx * width / 4, 0.46, -depth / 2 + 0.36);
      pillow.rotation.x = -0.18;
      g.add(pillow);
    }
    return g;
  },

  nightstand({ color = WOOD }) {
    return group(
      at(box(0.46, 0.44, 0.4, mat(color, { rough: 0.6 }), { r: 0.015 }), 0, 0.06, 0),
      ...legs(0.46, 0.4, 0.06, mat(BLACK), 0.06, 0.014),
      at(box(0.4, 0.006, 0.005, mat(DARK_WOOD), { r: 0 }), 0, 0.28, 0.2),
    );
  },

  dresser({ width = 1.3 }) {
    const g = group(
      ...legs(width, 0.45, 0.1, mat(BLACK), 0.06, 0.015),
      at(box(width, 0.74, 0.45, mat(WHITE, { rough: 0.6 }), { r: 0.015 }), 0, 0.1, 0),
      at(cyl(0.09, 0.07, 0.18, mat('#c9a15e', { rough: 0.4 })), width / 2 - 0.3, 0.84, 0),
    );
    for (let i = 1; i < 3; i++) g.add(at(box(width - 0.06, 0.006, 0.005, mat('#b9b6ae'), { r: 0 }), 0, 0.1 + 0.247 * i, 0.226));
    return g;
  },

  // house3d: `pot: false` for a shrub planted in a bed (its trunk starts at the ground)
  // house3d: `flowers`: a colour for blooms dotted over the bush (a rose)
  plant({ height = 1.2, pot = true, flowers = null }) {
    const rand = rng(Math.round(height * 1000));
    const leaves = [mat('#3f7d52', { rough: 0.9 }), mat('#4f9462', { rough: 0.9 }), mat('#35694a', { rough: 0.9 })];
    const g = group(
      pot ? at(cyl(0.17, 0.12, 0.3, mat('#d7d0c4', { rough: 0.8 })), 0, 0, 0) : null,
      pot ? at(cyl(0.15, 0.15, 0.02, mat('#3a2c22', { rough: 1 })), 0, 0.285, 0) : null,
      at(cyl(0.015, 0.02, height * 0.55, mat('#6b4a33', { rough: 1 }), 8), 0, pot ? 0.3 : 0, 0),
    );
    const count = Math.round(6 + height * 5);
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const y = 0.5 + t * (height - 0.62);
      const spread = 0.28 * Math.sin(Math.PI * (0.25 + t * 0.7));
      const a = rand() * Math.PI * 2;
      const blob = new THREE.Mesh(new THREE.IcosahedronGeometry(0.13 + rand() * 0.1, 1), leaves[i % 3]);
      blob.position.set(Math.cos(a) * spread * rand(), y, Math.sin(a) * spread * rand());
      blob.scale.y = 0.75 + rand() * 0.3;
      g.add(blob);
    }
    if (flowers) {
      const bloom = mat(flowers, { rough: 0.7 });
      for (let i = 0; i < Math.round(8 + height * 6); i++) {
        const a = rand() * Math.PI * 2;
        const r = 0.12 + rand() * 0.2;
        g.add(at(new THREE.Mesh(new THREE.IcosahedronGeometry(0.045 + rand() * 0.02, 0), bloom), Math.cos(a) * r, 0.55 + rand() * (height - 0.6), Math.sin(a) * r));
      }
    }
    return g;
  },

  // house3d: a tunnel greenhouse: "width" × "depth", walls up to "wallHeight" under an arched
  // roof, its door at +z. Light blue see-through film on a white frame.
  greenhouse({ width = 1.2, depth = 1.8, wallHeight = 1.4, color = '#bfe3f7' }) {
    const film = new THREE.MeshStandardMaterial({ color, roughness: 0.3, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false });
    const frame = mat('#e6e9ec', { rough: 0.5, metal: 0.3 });
    const R = width / 2;
    const body = new THREE.Mesh(new THREE.BoxGeometry(width, wallHeight, depth), film);
    body.position.y = wallHeight / 2;
    const arch = new THREE.Mesh(new THREE.CylinderGeometry(R, R, depth, 24, 1, false, -Math.PI / 2, Math.PI), film);
    arch.rotation.x = -Math.PI / 2; // its half-shell up, the axis along z
    arch.position.y = wallHeight;
    const g = group(body, arch);
    for (const z of [-depth / 2, 0, depth / 2]) {
      const hoop = new THREE.Mesh(new THREE.TorusGeometry(R, 0.012, 6, 24, Math.PI), frame);
      hoop.position.set(0, wallHeight, z);
      g.add(hoop, at(box(0.025, wallHeight, 0.025, frame, { r: 0 }), -R, 0, z), at(box(0.025, wallHeight, 0.025, frame, { r: 0 }), R, 0, z));
    }
    g.add(at(box(0.025, wallHeight + R * 0.8, 0.025, frame, { r: 0 }), -0.25, 0, depth / 2), at(box(0.025, wallHeight + R * 0.8, 0.025, frame, { r: 0 }), 0.25, 0, depth / 2));
    return g;
  },

  // house3d: a garden stone, "size" across
  rock({ size = 0.6, color = '#8e8a84' }) {
    const m = new THREE.Mesh(new THREE.DodecahedronGeometry(size / 2, 0), mat(color, { rough: 0.95 }));
    m.scale.set(1, 0.55, 0.8);
    m.position.y = size * 0.22;
    m.rotation.y = 0.6;
    return group(m);
  },

  // house3d: a hand-pump well: a stone ring with a cast-iron pump beside it
  well({ diameter = 0.7 }) {
    const stone = mat('#9c968c', { rough: 0.95 });
    const iron = mat('#2a2c30', { rough: 0.5, metal: 0.6 });
    const r = diameter / 2;
    const ring = new THREE.Mesh(new THREE.TorusGeometry(r, 0.08, 8, 28), stone);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.12;
    const lever = at(box(0.5, 0.025, 0.025, iron, { r: 0 }), r + 0.25, 0.92, 0);
    lever.rotation.z = 0.35;
    return group(
      at(cyl(r - 0.02, r - 0.02, 0.02, mat('#1d2730', { rough: 0.2 }), 28), 0, 0.02, 0), ring,
      at(box(0.3, 0.06, 0.3, stone, { r: 0.01 }), r + 0.25, 0, 0),
      at(cyl(0.05, 0.06, 0.8, iron, 12), r + 0.25, 0.06, 0),
      at(box(0.2, 0.04, 0.04, iron, { r: 0 }), r + 0.12, 0.7, 0),
      lever,
    );
  },

  // house3d: a free-standing round wash basin (a column with a bowl on top)
  pillarBasin({ diameter = 0.4, height = 0.85, color = '#6b4a33' }) {
    const r = diameter / 2;
    const m = mat(color, { rough: 0.6 });
    return group(
      at(cyl(r * 0.8, r * 0.9, height - 0.12, m, 28), 0, 0, 0),
      at(cyl(r, r * 0.8, 0.12, m, 28), 0, height - 0.12, 0),
      at(cyl(r - 0.04, r - 0.06, 0.01, mat('#2c2018', { rough: 0.3 }), 28), 0, height - 0.005, 0),
      at(cyl(0.012, 0.012, 0.18, mat(METAL, { rough: 0.25, metal: 0.9 }), 10), 0, height, -r + 0.05),
    );
  },

  // house3d: a Japanese stone lantern: base, post, light box, roof and finial
  lantern({ color = '#ecebe6', height = 0.9 }) {
    const s = mat(color, { rough: 0.9 });
    const k = height / 0.9;
    const roof = at(cyl(0.02, 0.2 * k, 0.1 * k, s, 6), 0, 0.68 * k, 0);
    return group(
      at(cyl(0.16 * k, 0.18 * k, 0.08 * k, s, 6), 0, 0, 0),
      at(cyl(0.06 * k, 0.07 * k, 0.4 * k, s, 12), 0, 0.08 * k, 0),
      at(box(0.2 * k, 0.04 * k, 0.2 * k, s, { r: 0.004 }), 0, 0.48 * k, 0),
      at(box(0.16 * k, 0.16 * k, 0.16 * k, s, { r: 0.004 }), 0, 0.52 * k, 0),
      roof,
      at(cyl(0.025 * k, 0.035 * k, 0.1 * k, s, 10), 0, 0.78 * k, 0),
    );
  },

  // house3d: a car (a generic saloon), its nose towards +z
  car({ color = '#5b626b', length = 4.6, width = 1.8 }) {
    const paint = mat(color, { rough: 0.25, metal: 0.6 });
    const glass = mat('#1c2430', { rough: 0.1, metal: 0.5 });
    const tyre = mat('#141414', { rough: 0.9 });
    const rim = mat('#8a8f96', { rough: 0.3, metal: 0.8 });
    const L = length;
    const W = width;
    const g = group(
      at(box(W, 0.55, L, paint, { r: 0.18 }), 0, 0.18, 0),                       // body
      at(box(W - 0.2, 0.45, L * 0.48, glass, { r: 0.2 }), 0, 0.68, -L * 0.05),    // glasshouse
      at(box(W - 0.24, 0.04, L * 0.3, paint, { r: 0.02 }), 0, 1.12, -L * 0.08),   // roof strip
      at(box(W * 0.8, 0.05, 0.04, mat('#e9e7e2', { rough: 0.3, emissive: '#ffffff', emissiveIntensity: 0.2 }), { r: 0.01 }), 0, 0.62, L / 2 - 0.02),
      at(box(W * 0.85, 0.04, 0.04, mat('#a3121c', { rough: 0.3 }), { r: 0.01 }), 0, 0.66, -L / 2 + 0.02),
    );
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const wheel = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.34, 0.24, 24), tyre);
        wheel.rotation.z = Math.PI / 2;
        wheel.position.set(sx * (W / 2 - 0.1), 0.34, sz * L * 0.31);
        const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.25, 16), rim);
        hub.rotation.z = Math.PI / 2;
        hub.position.copy(wheel.position);
        g.add(wheel, hub);
      }
    }
    return g;
  },

  // house3d: `basins` side by side (a double vanity); `mirror: false` for a basin without one,
  // `mirrorTop` caps the mirror's top (against an inner wall shown cut low)
  vanity({ width = 1.0, basins = 1, mirror: hasMirror = true, mirrorTop = 1.88, color = WOOD }) {
    const mh = Math.max(0.1, Math.min(0.8, mirrorTop - 1.08));
    const mirror = new THREE.MeshStandardMaterial({ color: '#b9c7dc', roughness: 0.12, metalness: 0.9 });
    const xs = Array.from({ length: basins }, (_, i) => -width / 2 + (width / basins) * (i + 0.5));
    return group(
      at(box(width, 0.62, 0.48, mat(color, { rough: 0.6 }), { r: 0.012 }), 0, 0.2, 0),
      ...doorLines(width, 0.56, 0.23, 0.24, 2 * basins, mat(darker(color, 0.75))),
      at(box(width + 0.03, 0.04, 0.5, mat(WHITE, { rough: 0.25 }), { r: 0.012 }), 0, 0.82, 0),
      ...xs.map((x) => at(cyl(0.19, 0.15, 0.1, mat(WHITE, { rough: 0.2 })), x, 0.86, 0.02)),
      ...xs.map((x) => at(cyl(0.012, 0.012, 0.2, mat(METAL, { rough: 0.2, metal: 0.9 }), 10), x, 0.86, -0.18)),
      hasMirror ? at(box(width * 0.82, mh, 0.025, mirror, { r: 0.01 }), 0, 1.08, -0.225) : null,
    );
  },

  bathtub() {
    return group(
      at(box(1.7, 0.56, 0.78, mat(WHITE, { rough: 0.25 }), { r: 0.1 }), 0, 0, 0),
      at(box(1.5, 0.02, 0.58, mat('#9fd3ec', { rough: 0.1, emissive: '#1d4f6b', emissiveIntensity: 0.25 }), { r: 0.009 }), 0, 0.545, 0),
      at(cyl(0.014, 0.014, 0.2, mat(METAL, { rough: 0.2, metal: 0.9 }), 10), -0.74, 0.56, 0),
    );
  },

  toilet() {
    const c = mat(WHITE, { rough: 0.25 });
    const bowl = at(cyl(0.19, 0.13, 0.4, c), 0, 0, 0.1);
    bowl.scale.z = 1.25;
    const lid = at(cyl(0.2, 0.2, 0.03, c), 0, 0.4, 0.1);
    lid.scale.z = 1.25;
    return group(at(box(0.38, 0.78, 0.17, c, { r: 0.03 }), 0, 0, -0.24), bowl, lid);
  },

  // house3d: `color` for the top, `chair: 'office'` for a swivel chair, `monitor: false` for a bare desk
  desk({ width = 1.4, color = WOOD, chair: kind = 'plain', chairColor = '#2b2e37', monitor = true }) {
    const c = kind === 'office' ? officeChair(chairColor) : chair(chairColor);
    c.position.z = 0.5;
    c.rotation.y = Math.PI;
    return group(
      at(box(width, 0.04, 0.65, mat(color, { rough: 0.5 }), { r: 0.012 }), 0, 0.72, 0),
      ...legs(width, 0.65, 0.72, mat(BLACK), 0.06, 0.02),
      monitor ? at(box(0.56, 0.34, 0.025, mat(BLACK, { rough: 0.3 }), { r: 0.008 }), 0, 0.86, -0.18) : null,
      monitor ? at(box(0.2, 0.1, 0.12, mat(BLACK), { r: 0.008 }), 0, 0.76, -0.18) : null,
      c,
    );
  },

  // house3d: a glass screen (a shower partition) standing on its centre line
  glass({ width = 1, height = 2 }) {
    return group(at(box(width, height, 0.012, mat('#cfe0ea', { rough: 0.05, opacity: 0.25 }), { r: 0 }), 0, 0, 0));
  },

  // house3d: a railing along "points" ([x, z] in plan metres, so "pos": [0, 0], "rot": 0): a top
  // and a bottom rail with balusters every "spacing" metres
  railing({ points = [], height = 1.1, spacing = 0.12, color = BLACK }) {
    const m = mat(color, { rough: 0.5, metal: 0.3 });
    const g = new THREE.Group();
    for (let i = 1; i < points.length; i++) {
      const [x1, z1] = points[i - 1];
      const [x2, z2] = points[i];
      const len = Math.hypot(x2 - x1, z2 - z1);
      const seg = group(
        at(box(len + 0.04, 0.04, 0.05, m, { r: 0 }), 0, height - 0.04, 0),
        at(box(len + 0.04, 0.03, 0.04, m, { r: 0 }), 0, 0.08, 0),
      );
      const n = Math.max(1, Math.round(len / spacing));
      for (let k = 0; k <= n; k++) seg.add(at(box(0.018, height - 0.04, 0.018, m, { r: 0 }), -len / 2 + (len * k) / n, 0, 0));
      seg.position.set((x1 + x2) / 2, 0, (z1 + z2) / 2);
      seg.rotation.y = -Math.atan2(z2 - z1, x2 - x1);
      g.add(seg);
    }
    return g;
  },

  // ---------- house3d: garden pieces. Coordinates are plan metres ("pos": [0, 0], "rot": 0) ----------
  // A plain solid block (a garden wall, a planter, a fish tank): "rect" [x0, z0, x1, z1], "y" its
  // base, "height"; "top" colours its top (soil, water) a few centimetres thick; "heightZ0" slopes
  // the top down (or up) to that height at its z0 edge (a lean-to roof).
  block({ rect = [0, 0, 1, 1], height = 1, color = '#8c867d', top = null, topRough = 0.9, heightZ0 = null }) {
    const [x0, z0, x1, z1] = rect;
    const w = x1 - x0;
    const d = z1 - z0;
    const body = at(box(w, top ? height - 0.03 : height, d, mat(color, { rough: 0.85 }), { r: 0 }), (x0 + x1) / 2, 0, (z0 + z1) / 2);
    if (Number.isFinite(heightZ0)) {
      const p = body.geometry.attributes.position;
      for (let i = 0; i < p.count; i++) if (p.getY(i) > 0.01 && p.getZ(i) < 0) p.setY(i, heightZ0);
      body.geometry.computeVertexNormals();
    }
    const g = group(body);
    if (top) g.add(at(box(w - 0.06, 0.03, d - 0.06, mat(top, { rough: topRough }), { r: 0 }), (x0 + x1) / 2, height - 0.03, (z0 + z1) / 2));
    return g;
  },

  // A walk-over glass skylight on a low curb: "rect", "height" of the curb, "panes"
  glassPanel({ rect = [0, 0, 1, 1], height = 0.2, panes = 4 }) {
    const [x0, z0, x1, z1] = rect;
    const w = x1 - x0;
    const d = z1 - z0;
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const curb = mat('#b9b3a8', { rough: 0.85 });
    const frame = mat('#3a3d44', { rough: 0.5, metal: 0.4 });
    const t = 0.12;
    const g = group(
      at(box(w, height, t, curb, { r: 0 }), cx, 0, z0 + t / 2), at(box(w, height, t, curb, { r: 0 }), cx, 0, z1 - t / 2),
      at(box(t, height, d, curb, { r: 0 }), x0 + t / 2, 0, cz), at(box(t, height, d, curb, { r: 0 }), x1 - t / 2, 0, cz),
    );
    const along = w >= d;
    const pane = new THREE.MeshStandardMaterial({ color: '#9cc0ff', roughness: 0.06, transparent: true, opacity: 0.32, emissive: '#3d5fae', emissiveIntensity: 0.2, depthWrite: false });
    const glass = new THREE.Mesh(new THREE.BoxGeometry(w - 2 * t, 0.02, d - 2 * t), pane);
    glass.position.set(cx, height - 0.01, cz);
    g.add(glass);
    for (let i = 1; i < panes; i++) {
      const f = i / panes;
      g.add(along ? at(box(0.04, 0.03, d - 2 * t, frame, { r: 0 }), x0 + t + (w - 2 * t) * f, height - 0.02, cz)
        : at(box(w - 2 * t, 0.03, 0.04, frame, { r: 0 }), cx, height - 0.02, z0 + t + (d - 2 * t) * f));
    }
    return g;
  },

  // A glass-roofed pergola: "roof" [x0, z0, x1, z1] at "height", on "posts" [[x, z]...]
  pergola({ roof = [0, 0, 2, 2], height = 2.8, posts = [], color = '#2c3036' }) {
    const [x0, z0, x1, z1] = roof;
    const w = x1 - x0;
    const d = z1 - z0;
    const cx = (x0 + x1) / 2;
    const cz = (z0 + z1) / 2;
    const m = mat(color, { rough: 0.5, metal: 0.4 });
    const g = group(
      at(box(w, 0.12, 0.1, m, { r: 0 }), cx, height - 0.12, z0 + 0.05), at(box(w, 0.12, 0.1, m, { r: 0 }), cx, height - 0.12, z1 - 0.05),
      at(box(0.1, 0.12, d, m, { r: 0 }), x0 + 0.05, height - 0.12, cz), at(box(0.1, 0.12, d, m, { r: 0 }), x1 - 0.05, height - 0.12, cz),
    );
    const n = Math.max(1, Math.round(w / 0.9));
    for (let i = 1; i < n; i++) g.add(at(box(0.05, 0.08, d, m, { r: 0 }), x0 + (w * i) / n, height - 0.08, cz));
    const glass = new THREE.Mesh(new THREE.BoxGeometry(w, 0.015, d),
      new THREE.MeshStandardMaterial({ color: '#cfe0ea', roughness: 0.05, transparent: true, opacity: 0.25, depthWrite: false }));
    glass.position.set(cx, height + 0.01, cz);
    g.add(glass);
    for (const [px, pz] of posts) g.add(at(box(0.09, height - 0.12, 0.09, m, { r: 0 }), px, 0, pz));
    return g;
  },

  // house3d: a floor of any outline (a curved landing over a void), with a glass rail along
  // "rail". Points are [x, z] in plan metres, so the item stands at "pos": [0, 0], "rot": 0.
  // "holes": outlines cut out of it (a double-height void), each as [x, z] points; "glazed": the
  // holes are walk-on glass (a skylight in a terrace floor). "color": one plain floor colour.
  floorShape({ points = [], holes = [], rail = [], floor = 'oak', color = null, glazed = false, railHeight = 1.0 }) {
    const shape = new THREE.Shape(points.map(([x, z]) => new THREE.Vector2(x, -z)));
    for (const h of holes) shape.holes.push(new THREE.Path(h.map(([x, z]) => new THREE.Vector2(x, -z))));
    const geo = new THREE.ExtrudeGeometry(shape, { depth: 0.3, bevelEnabled: false });
    const uv = geo.attributes.uv; // shape coordinates in metres: one texture per floorRepeat metres
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) / floorRepeat(floor), uv.getY(i) / floorRepeat(floor));
    geo.rotateX(-Math.PI / 2); // shape y (= -z) → world z, the extrusion → up
    geo.translate(0, -0.3 + 0.004, 0); // its top just over the floor plane
    const g = group(new THREE.Mesh(geo, [color ? mat(color, { rough: 0.8 }) : floorMaterial(floor), mat('#1d2232', { rough: 0.9 })]));
    if (glazed) {
      const pane = new THREE.MeshStandardMaterial({ color: '#9cc0ff', roughness: 0.08, transparent: true, opacity: 0.28, emissive: '#3d5fae', emissiveIntensity: 0.25, depthWrite: false });
      for (const h of holes) {
        const pg = new THREE.ShapeGeometry(new THREE.Shape(h.map(([x, z]) => new THREE.Vector2(x, -z))));
        pg.rotateX(-Math.PI / 2);
        const m = new THREE.Mesh(pg, pane);
        m.position.y = -0.02;
        g.add(m);
      }
    }
    const glass = mat('#cfe0ea', { rough: 0.05, opacity: 0.25 });
    const top = mat('#2c3142', { rough: 0.5 });
    for (let i = 1; i < rail.length; i++) {
      const [x1, z1] = rail[i - 1];
      const [x2, z2] = rail[i];
      const len = Math.hypot(x2 - x1, z2 - z1);
      const seg = group(at(box(len, railHeight, 0.02, glass, { r: 0 }), 0, 0, 0), at(box(len + 0.01, 0.03, 0.05, top, { r: 0.01 }), 0, railHeight, 0));
      seg.position.set((x1 + x2) / 2, 0, (z1 + z2) / 2);
      seg.rotation.y = -Math.atan2(z2 - z1, x2 - x1);
      g.add(seg);
    }
    return g;
  },

  wardrobe({ width = 1.6, height = 2.1 }) {
    return group(
      at(box(width, height, 0.6, mat(WHITE, { rough: 0.6 }), { r: 0.015 }), 0, 0, 0),
      ...doorLines(width, height - 0.08, 0.04, 0.3, Math.max(2, Math.round(width / 0.55)), mat('#b9b6ae')),
    );
  },

  bookshelf({ width = 1.0, height = 1.8, color = WOOD }) { // house3d: `color` for the carcass
    const rand = rng(Math.round(width * 100 + height * 7));
    const wood = mat(color, { rough: 0.6 });
    const g = group(at(box(width, height, 0.04, wood, { r: 0 }), 0, 0, -0.14));
    for (const sx of [-1, 1]) g.add(at(box(0.03, height, 0.32, wood, { r: 0 }), sx * (width / 2 - 0.015), 0, 0));
    const shelves = Math.round(height / 0.38);
    const colors = ['#c9553f', '#3d6b8c', '#d8c9a8', '#4f9462', '#8b93a7', '#d9b98a'];
    for (let i = 0; i <= shelves; i++) {
      const y = (height - 0.03) * (i / shelves);
      g.add(at(box(width, 0.03, 0.32, wood, { r: 0 }), 0, y, 0));
      if (i === shelves) break;
      let x = -width / 2 + 0.06;
      while (x < width / 2 - 0.12) {
        const bw = 0.03 + rand() * 0.04;
        const bh = 0.2 + rand() * 0.1;
        g.add(at(box(bw, bh, 0.2, mat(colors[Math.floor(rand() * colors.length)], { rough: 0.9 }), { r: 0 }), x + bw / 2, y + 0.03, 0));
        x += bw + 0.004;
        if (rand() < 0.12) x += 0.12;
      }
    }
    return g;
  },

  // house3d: a table-tennis table (2.74 × 1.525 m, top at 0.76 m), long side along x, net across it
  pingPong({ color = '#1f4e8c' }) {
    const w = 2.74;
    const d = 1.525;
    const top = mat(color, { rough: 0.6 });
    const line = mat(WHITE, { rough: 0.6 });
    const net = mat('#e6e6e6', { rough: 0.9 });
    return group(
      at(box(w, 0.03, d, top, { r: 0.006 }), 0, 0.73, 0),
      at(box(w, 0.002, 0.02, line, { r: 0 }), 0, 0.761, d / 2 - 0.01),
      at(box(w, 0.002, 0.02, line, { r: 0 }), 0, 0.761, -d / 2 + 0.01),
      at(box(0.02, 0.002, d, line, { r: 0 }), w / 2 - 0.01, 0.761, 0),
      at(box(0.02, 0.002, d, line, { r: 0 }), -w / 2 + 0.01, 0.761, 0),
      at(box(w, 0.002, 0.004, line, { r: 0 }), 0, 0.761, 0),
      at(box(0.01, 0.1525, d + 0.3, net, { r: 0 }), 0, 0.76, 0),
      ...legs(w, d, 0.73, mat(BLACK, { rough: 0.5 }), 0.25, 0.025),
    );
  },

  // house3d: a plain cabinet of any size (tall kitchen units, an entry cabinet, a partition)
  // house3d: `drawers` = that many rows of drawers (horizontal seams and pulls) instead of doors
  cabinet({ width = 1, depth = 0.6, height = 2.2, color = WHITE, drawers = 0 }) {
    const body = at(box(width, height, depth, mat(color, { rough: 0.6 }), { r: 0.012 }), 0, 0, 0);
    if (drawers > 0) {
      const seam = mat('#b9b6ae');
      const pull = mat(METAL, { rough: 0.3, metal: 0.8 });
      const g = group(body);
      const row = height / drawers;
      for (let i = 0; i < drawers; i++) {
        if (i) g.add(at(box(width - 0.04, 0.008, 0.006, seam, { r: 0 }), 0, row * i, depth / 2));
        g.add(at(box(Math.min(0.3, width * 0.3), 0.018, 0.02, pull, { r: 0.004 }), 0, row * i + row * 0.62, depth / 2 + 0.01));
      }
      return g;
    }
    return group(
      body,
      ...doorLines(width, height - 0.08, 0.04, depth / 2, Math.max(1, Math.round(width / 0.5)), mat('#b9b6ae')),
    );
  },

  // house3d: a square top-loading dishwasher set into a counter (the lid flips up)
  dishwasher({ width = 0.6 }) {
    const steel = mat(METAL, { rough: 0.3, metal: 0.8 });
    return group(
      at(box(width, 0.88, width, mat('#d9dadc', { rough: 0.4, metal: 0.3 }), { r: 0.01 }), 0, 0, 0),
      at(box(width - 0.04, 0.03, width - 0.04, steel, { r: 0.01 }), 0, 0.88, 0),
      at(box(width * 0.4, 0.012, 0.03, mat(BLACK, { rough: 0.4 }), { r: 0.004 }), 0, 0.91, width / 2 - 0.06),
    );
  },

  // house3d: a round dining table with chairs evenly around it
  roundTable({ diameter = 1.4, chairs = 6, color = '#b48d63', chairColor = '#2b2e37' }) {
    const wood = mat(color, { rough: 0.45 });
    const g = group(
      at(cyl(diameter / 2, diameter / 2, 0.05, wood, 48), 0, 0.71, 0),
      at(cyl(0.06, 0.06, 0.71, mat(BLACK, { rough: 0.5 }), 16), 0, 0, 0),
      at(cyl(0.3, 0.34, 0.03, mat(BLACK, { rough: 0.5 }), 32), 0, 0, 0),
    );
    for (let i = 0; i < chairs; i++) {
      const a = (i / chairs) * Math.PI * 2;
      const c = chair(chairColor);
      const r = diameter / 2 + 0.14;
      c.position.set(Math.sin(a) * r, 0, Math.cos(a) * r);
      c.rotation.y = a + Math.PI; // facing the table
      g.add(c);
    }
    return g;
  },

  // house3d: a grand piano (1.5 m wide, 1.85 m long). The player sits at +z facing -z; the
  // straight long side is on the player's left (-x), the curved side on the right, and the lid,
  // hinged on the straight side, is propped open towards the right.
  grandPiano({ color = '#0e0f12' }) {
    const lacquer = mat(color, { rough: 0.15, metal: 0.2 });
    const w = 1.5;
    const len = 1.85;
    const z0 = -0.3;                       // keyboard-side edge of the case
    const s = new THREE.Shape();           // outline: shape x = x, shape y = distance from the keys
    s.moveTo(-w / 2, 0);
    s.lineTo(w / 2, 0);
    s.lineTo(w / 2, len * 0.38);
    s.bezierCurveTo(w / 2 - 0.35, len * 0.5, w / 2 - 0.25, len, w / 2 - 0.55, len);
    s.lineTo(-w / 2 + 0.25, len);
    s.quadraticCurveTo(-w / 2, len, -w / 2, len * 0.95);
    s.lineTo(-w / 2, 0);
    const geo = new THREE.ExtrudeGeometry(s, { depth: 0.3, bevelEnabled: false, curveSegments: 24 });
    geo.rotateX(-Math.PI / 2);             // shape y -> -z, extrusion -> +y
    const body = at(new THREE.Mesh(geo, lacquer), 0, 0.7, z0);
    const lidMat = lacquer.clone();
    lidMat.side = THREE.DoubleSide;
    const lidGeo = new THREE.ShapeGeometry(s, 24);
    lidGeo.rotateX(-Math.PI / 2);
    const lid = at(new THREE.Mesh(lidGeo, lidMat), w / 2, 0, 0); // shape x = -w/2 on the hinge
    const hinge = new THREE.Group();
    hinge.position.set(-w / 2, 1.0, z0);
    hinge.rotation.z = 0.55;               // propped open, lifting the curved side
    hinge.add(lid);
    const keysWhite = mat('#f4f1ea', { rough: 0.4 });
    const keysBlack = mat('#111216', { rough: 0.3 });
    return group(
      body, hinge,
      at(box(w, 0.1, 0.32, lacquer, { r: 0.01 }), 0, 0.62, z0 + 0.16),     // key bed
      at(box(w - 0.14, 0.02, 0.15, keysWhite, { r: 0 }), 0, 0.72, z0 + 0.25),
      ...Array.from({ length: 36 }, (_, i) => at(box(0.012, 0.012, 0.09, keysBlack, { r: 0 }), -w / 2 + 0.1 + i * 0.036, 0.74, z0 + 0.22)),
      at(box(w - 0.1, 0.22, 0.03, lacquer, { r: 0.005 }), 0, 0.74, z0 + 0.03),  // music desk
      ...[[-w / 2 + 0.12, z0 - 0.15], [w / 2 - 0.12, z0 - 0.15], [-w / 2 + 0.35, z0 - len + 0.2]]
        .map(([x, z]) => at(cyl(0.05, 0.035, 0.7, lacquer, 12), x, 0, z)),
      at(box(0.75, 0.05, 0.35, mat(BLACK, { rough: 0.6 }), { r: 0.02 }), 0, 0.48, 0.45),  // bench
      ...legs(0.7, 0.3, 0.48, lacquer, 0.04, 0.02).map((l) => { l.position.z += 0.45; return l; }),
    );
  },

  // house3d: a solid block (a stair landing); `height` is its top, `color` its top finish
  slab({ width = 2, depth = 1, height = 1.5, color = WOOD }) {
    // the body stops under the 3 cm top: two faces at one height z-fight (the top flickered);
    // a matte top, a glossy one shimmers under the moving lamp light
    const top = 0.03;
    return group(at(box(width, Math.max(0.002, height - top), depth, mat('#d9d4cb', { rough: 0.9 }), { r: 0 }), 0, 0, 0),
      at(box(width + 0.02, top, depth + 0.02, mat(color, { rough: 0.95 }), { r: 0.008 }), 0, height - top, 0));
  },

  // A straight flight up to the floor above: you step on at the front (+z) and climb towards the back.
  // house3d: `color` for the treads
  stairs({ width = 1, depth = 2.8, height = 2.9, color = WOOD }) {
    const steps = Math.max(3, Math.round(height / 0.18));
    const rise = height / steps;
    const run = depth / steps;
    const body = mat('#d9d4cb', { rough: 0.9 });
    const tread = mat(color, { rough: 0.6 });
    const g = new THREE.Group();
    for (let i = 0; i < steps; i++) {
      const z = depth / 2 - run * (i + 0.5);
      g.add(at(box(width, rise * i + rise - 0.03, run, body, { r: 0 }), 0, 0, z));
      // house3d: the top tread sits 1.5 cm under the floor or landing it reaches, which is drawn at
      // exactly this height: the coplanar faces flickered (z-fighting) on every landing
      const sink = i === steps - 1 ? 0.015 : 0;
      g.add(at(box(width + 0.02, 0.03, run + 0.02, tread, { r: 0.008 }), 0, rise * (i + 1) - 0.03 - sink, z));
    }
    // A handrail along the open side.
    const rail = mat(BLACK, { rough: 0.5 });
    const slope = Math.atan2(height, depth);
    const length = Math.hypot(height, depth);
    const bar = at(box(0.04, 0.04, length, rail, { r: 0.015 }), width / 2 - 0.03, height / 2 + 0.9, 0);
    bar.rotation.x = slope;
    g.add(bar);
    for (const t of [0.1, 0.5, 0.9]) {
      g.add(at(box(0.025, 0.9, 0.025, rail, { r: 0 }), width / 2 - 0.03, height * t, depth / 2 - depth * t));
    }
    return g;
  },
};

export const FURNITURE_TYPES = Object.keys(builders);

// Approximate [width, depth] of each piece, for the 2D plan editor.
export function footprint(item) {
  const w = item.width;
  switch (item.type) {
    case 'rug': return item.size || [2, 1.4];
    case 'sofa': return [w || 2.2, 0.95];
    case 'armchair': return [0.92, 0.88];
    case 'coffeeTable': return [w || 1.1, 0.58];
    case 'tv': return [w || 1.7, 0.4];
    case 'tvStand': return [w || 1.5, 0.4];
    case 'sideboard': return [w || 1.6, 0.42];
    case 'diningSet': return [w || 1.8, 1.9];
    case 'island': return [w || 2, 1.1];
    case 'kitchen': return [w || 3, 0.62];
    case 'fridge': return [0.7, 0.68];
    case 'bed': return [(w || 1.6) + 0.1, 2.14];
    case 'nightstand': return [0.46, 0.4];
    case 'dresser': return [w || 1.3, 0.45];
    case 'plant': return [0.45, 0.45];
    case 'vanity': return [w || 1, 0.5];
    case 'bathtub': return [1.7, 0.78];
    case 'toilet': return [0.4, 0.66];
    case 'desk': return [w || 1.4, 0.65];
    case 'wardrobe': return [w || 1.6, 0.6];
    case 'bookshelf': return [w || 1, 0.32];
    case 'pingPong': return [2.74, 1.525];
    case 'cabinet': return [w || 1, item.depth || 0.6];
    case 'dishwasher': return [w || 0.6, w || 0.6];
    case 'roundTable': return [(item.diameter || 1.4) + 0.9, (item.diameter || 1.4) + 0.9];
    case 'grandPiano': return [1.5, 2.6];
    case 'slab': return [w || 2, item.depth || 1];
    case 'stairs': return [w || 1, item.depth || 2.8];
    default: return [0.6, 0.6];
  }
}

export function buildFurniture(items) {
  const root = new THREE.Group();
  for (const item of items) {
    const make = builders[item.type];
    if (!make || !Array.isArray(item.pos)) {
      console.warn(`[plan] skipping furniture of unknown type "${item.type}"`);
      continue;
    }
    const g = make(item);
    g.userData.furniture = item.type; // house3d: what it is (for debugging and browser tests)
    g.position.set(item.pos[0], item.y || 0, item.pos[1]);
    g.rotation.y = THREE.MathUtils.degToRad(item.rot || 0);
    if (Number.isFinite(item.scale)) g.scale.setScalar(item.scale); // house3d: a smaller piano
    if (Number.isFinite(item.scaleY)) g.scale.y *= item.scaleY; // house3d: a lower counter (a small sink)
    const flat = g.userData.flat;
    g.traverse((o) => {
      if (o.isMesh) { o.castShadow = !flat; o.receiveShadow = true; }
    });
    root.add(g);
  }
  return root;
}
