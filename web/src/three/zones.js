// house3d: Home Assistant groups drawn as soft floor zones.
//
// Every lamp / device on a floor is a Voronoi site; a group's zone is the floor that is nearer
// to one of its members than to any other device, within REACH of it and inside the rooms its
// members are in. The cells are then blurred and re-thresholded, which rounds them off into a
// blob, and drawn as a faint coloured patch with a brighter rim on the floor.
import * as THREE from 'three';

export const ZONE_COLORS = ['#3dd6c6', '#a78bfa', '#f472b6', '#60a5fa', '#a3e635', '#fbbf24'];
const RES = 0.04;     // metres per texel
const REACH = Infinity; // a member's area runs to its neighbours' (walls still stop it): members whose areas touch make one zone
const ROUND = 0.45;   // blur radius (metres): how rounded the zone is
const MIN_R = 0.6;    // each member's own patch, at least

function blur(src, W, H, r) {
  // three box passes each way ≈ a Gaussian; outside the image counts as 0
  const k = 2 * r + 1;
  let a = Float32Array.from(src);
  const b = new Float32Array(W * H);
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < H; y++) {                       // rows: a -> b
      const row = y * W;
      let acc = 0;
      for (let i = 0; i <= r && i < W; i++) acc += a[row + i];
      for (let x = 0; x < W; x++) {
        b[row + x] = acc / k;
        if (x + r + 1 < W) acc += a[row + x + r + 1];
        if (x - r >= 0) acc -= a[row + x - r];
      }
    }
    for (let x = 0; x < W; x++) {                       // columns: b -> a
      let acc = 0;
      for (let i = 0; i <= r && i < H; i++) acc += b[i * W + x];
      for (let y = 0; y < H; y++) {
        a[y * W + x] = acc / k;
        if (y + r + 1 < H) acc += b[(y + r + 1) * W + x];
        if (y - r >= 0) acc -= b[(y - r) * W + x];
      }
    }
  }
  return a;
}

const smooth = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

/** Builds the zone meshes of one floor. Returns { group, meshes: Map(group id -> mesh) }. */
export function buildZones(config, groups, level) {
  const group = new THREE.Group();
  const meshes = new Map();
  const { minX, minZ, maxX, maxZ } = level.bounds;
  const W = Math.max(1, Math.ceil((maxX - minX) / RES));
  const H = Math.max(1, Math.ceil((maxZ - minZ) / RES));
  const parts = config.roomParts.filter((r) => r.level === level.id);
  const roomIds = [...new Set(parts.map((p) => p.id))];
  const room = new Int16Array(W * H).fill(-1);
  for (const p of parts) {
    const ri = roomIds.indexOf(p.id);
    const x0 = Math.max(0, Math.floor((p.x - minX) / RES)), x1 = Math.min(W, Math.ceil((p.x + p.w - minX) / RES));
    const z0 = Math.max(0, Math.floor((p.z - minZ) / RES)), z1 = Math.min(H, Math.ceil((p.z + p.d - minZ) / RES));
    for (let z = z0; z < z1; z++) room.fill(ri, z * W + x0, z * W + x1);
  }
  // The floor is shared among lamps and group members only: a TV, a soundbar or a fan in no group
  // would otherwise squeeze a lamp next to it (the TV backlight behind the TV) down to nothing.
  const inGroup = new Set(groups.flatMap((g) => g.members));
  const sites = config.lights.filter((l) => l.level === level.id && !l.plate && (inGroup.has(l.id) || (!l.dumb && !l.device)));
  if (!sites.length) return { group, meshes };
  // Nearest device for every texel, room by room: a device only shares the floor of its own
  // room with that room's other devices (walls separate cells). -1 = a room with no devices.
  const siteRoom = sites.map((s) => roomIds.indexOf(s.room));
  const byRoom = roomIds.map((_, ri) => sites.map((s, i) => i).filter((i) => siteRoom[i] === ri));
  const near = new Int16Array(W * H).fill(-1);
  const dist = new Float32Array(W * H).fill(Infinity);
  for (let z = 0; z < H; z++) {
    const pz = minZ + (z + 0.5) * RES;
    for (let x = 0; x < W; x++) {
      const ri = room[z * W + x];
      if (ri < 0) continue;
      const px = minX + (x + 0.5) * RES;
      let best = Infinity, bi = -1;
      for (const i of byRoom[ri]) {
        const dx = px - sites[i].pos[0], dz = pz - sites[i].pos[1];
        const d = dx * dx + dz * dz;
        if (d < best) { best = d; bi = i; }
      }
      near[z * W + x] = bi;
      dist[z * W + x] = Math.sqrt(best);
    }
  }
  const r = Math.max(1, Math.round(ROUND / RES));
  groups.forEach((g, gi) => {
    const members = new Set(sites.map((s, i) => (g.members.includes(s.id) ? i : -1)).filter((i) => i >= 0));
    if (!members.size) return;
    const rooms = new Set([...members].map((i) => roomIds.indexOf(sites[i].room)));
    // How far this group's zone reaches from its lamps: a little over half the largest gap between
    // two of them. A bigger, more spread-out group (Living Room Lights) then reaches past the
    // smaller groups inside it instead of exactly covering them.
    let span = 0;
    const ms = [...members];
    for (let a = 0; a < ms.length; a++) for (let b = a + 1; b < ms.length; b++) {
      span = Math.max(span, Math.hypot(sites[ms[a]].pos[0] - sites[ms[b]].pos[0], sites[ms[a]].pos[1] - sites[ms[b]].pos[1]));
    }
    const reach = Math.max(MIN_R + 0.3, Math.min(REACH, 1.05 * span / 2));
    const mask = new Float32Array(W * H);
    for (let p = 0; p < W * H; p++) {
      if (members.has(near[p]) && dist[p] < reach && rooms.has(room[p])) mask[p] = 1;
    }
    // every member keeps at least a round patch of its own, even when other devices crowd its cell
    for (const i of members) {
      const [sx, sz] = sites[i].pos;
      const rr = Math.ceil(MIN_R / RES);
      const cx = Math.round((sx - minX) / RES), cz = Math.round((sz - minZ) / RES);
      for (let z = Math.max(0, cz - rr); z < Math.min(H, cz + rr + 1); z++) {
        for (let x = Math.max(0, cx - rr); x < Math.min(W, cx + rr + 1); x++) {
          if ((x - cx) ** 2 + (z - cz) ** 2 <= rr * rr && rooms.has(room[z * W + x])) mask[z * W + x] = 1;
        }
      }
    }
    // Rounding = blur, then cut at half. Dividing by the blurred floor of the same rooms makes
    // walls neutral: a zone keeps its full shape against a wall or in a corner, and only the
    // edges it shares with other devices' zones get rounded off.
    const floor = new Float32Array(W * H);
    for (let p = 0; p < W * H; p++) if (rooms.has(room[p])) floor[p] = 1;
    const bm = blur(mask, W, H, r);
    const bf = blur(floor, W, H, r);
    const soft = new Float32Array(W * H);
    for (let p = 0; p < W * H; p++) soft[p] = floor[p] && bf[p] > 1e-3 ? bm[p] / bf[p] : 0;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(W, H);
    const c = new THREE.Color(g.color || ZONE_COLORS[gi % ZONE_COLORS.length]);
    const [cr, cg, cb] = [c.r * 255, c.g * 255, c.b * 255];
    for (let p = 0; p < W * H; p++) {
      const v = soft[p];
      const inside = smooth(0.4, 0.5, v);
      const rim = inside * (1 - smooth(0.5, 0.62, v)); // a bright band just inside the edge
      const a = inside * 0.32 + rim * 0.68;
      img.data[p * 4] = cr; img.data[p * 4 + 1] = cg; img.data[p * 4 + 2] = cb;
      img.data[p * 4 + 3] = Math.round(a * 255);
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(W * RES, H * RES),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false, toneMapped: false }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(minX + (W * RES) / 2, 0.008 + (groups.length - gi) * 0.002, minZ + (H * RES) / 2);
    mesh.renderOrder = 2 + groups.length - gi;
    mesh.userData = { kind: 'zone', id: g.id, level: 0, goal: 0 };
    group.add(mesh);
    meshes.set(g.id, mesh);
  });
  return { group, meshes };
}
