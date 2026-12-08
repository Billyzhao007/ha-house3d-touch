// house3d: room light — every lit room reads lit, whatever the light budget, with pools of light
// under its lamps.
//
// The light budget (three/lightbudget.js) shades only G.lightSlots lamps per frame (8 on the
// balanced tier, 16 on full); a floor with every lamp on can have dozens. A room whose lamps got no slot
// stayed dark, and even slotted rooms missed the light bounced off their floor and walls. So each
// room gets a "room light" added to the indirect irradiance of every standard material on the
// floor on show:
//   lamp part = sum over the room's lamps of flux x share / floor area, in the lamps' colours
//   (a little desaturated), share = DIRECT for a lamp without a slot (it stands in for the lamp's
//   own light) and BOUNCE for one with a slot (its first bounce; its direct light is shaded as
//   usual); outdoors only a part of it (the night look's `outdoor`: a garden has no walls or
//   ceiling to spread the light). The night look's `roomLight` scales it (three/nightlook.js).
//   It is spread over the room by the lamps' positions: a pool under each lamp (soft falloff,
//   wider for a lamp hung higher), normalised so the room's mean stays the same (poolWeights);
//   day part = the daylight bounced in through its windows (setDaylight), flat.
// Floors get all of it, walls 60 %, ceilings 20 %.
// Cost: four texel fetches per pixel and no extra light in the shaders — the number of rooms or
// lamps never changes a program. Data:
//   - roomLightIds: R8 atlas, one band per level, the room under each 5 cm cell (0 = none), made
//     once from the plan;
//   - roomLightColors: 256 x 2 RGBA half float, per room (index 1..255) the lamp part (row 0) and
//     the day part (row 1), rewritten only when they change;
//   - roomLightPools: R half float, 25 cm cells over the plan, the floor on show only: the pool
//     weight of each cell (1 = the room's mean), bilinear; a room's cells are recomputed only when
//     one of its lamps changes (switched, fading, given or losing a slot), the whole floor on a
//     floor switch. Cells under walls (no room) stay at 1: a lamp's pool never leaks into the room
//     on the other side of a wall.
// The lookup point is nudged 6 cm along the surface normal, so a wall face reads the room it
// faces, not the wall it belongs to. Only y within the floor on show counts (the floors under it
// and the one above, when walking, stay as they were).
import * as THREE from 'three';

const CELL = 0.05;            // m per atlas cell
const POOL_CELL = 0.25;       // m per pool cell
const DIRECT = 0.3;           // share of a slotless lamp's flux spread over its room
const BOUNCE = 0.04;          // share of a slotted lamp's flux that comes back as bounce light
const MIN_AREA = 2;           // m², so a cupboard-sized room does not glare
const DESATURATE = 0.3;       // towards grey of the same luminance
const MAX_ROOMS = 255;
const POOL = 0.9;             // how much of the room light follows the lamps (the rest is even)
const POOL_MIN = 0.2;         // the darkest a corner gets, x the room's mean
const POOL_MAX = 4;
const CHANGE = 0.01;          // relative change of a lamp's share that redoes its room's pools

/**
 * Radius of a lamp's pool (m) for a lamp `h` metres above the floor: a ceiling downlight at
 * 2.8 m has a pool of about 0.85 m radius (half as bright 0.65 m out); a garden bollard at
 * 0.5 m a small one.
 */
export function poolRadius(h) {
  return Math.min(0.85, Math.max(0.4, 0.3 * h));
}

/**
 * The pool weight of each cell of one room: xs, zs the cells' centres (m), lamps [{ x, z, r, e }]
 * (position, pool radius, share of the room light). Each lamp gives (1 + d²/r²)^-1.5 (a point
 * light's falloff on a floor r below it) times e; the sum is divided by its mean over the cells
 * (the room's total stays), blended with an even spread (POOL) and clamped. No lamp: all 1.
 * Writes into `out` (Float32Array, cells long) and returns it.
 */
export function poolWeights(xs, zs, lamps, out = new Float32Array(xs.length), pool = POOL) {
  const n = xs.length;
  let total = 0;
  for (let i = 0; i < n; i++) {
    let g = 0;
    for (const l of lamps) {
      const dx = xs[i] - l.x, dz = zs[i] - l.z;
      const t = 1 / (1 + (dx * dx + dz * dz) / (l.r * l.r));
      g += l.e * t * Math.sqrt(t);
    }
    out[i] = g;
    total += g;
  }
  const mean = total / Math.max(1, n);
  for (let i = 0; i < n; i++) {
    out[i] = mean > 0 ? Math.min(POOL_MAX, Math.max(POOL_MIN, 1 - pool + (pool * out[i]) / mean)) : 1;
  }
  return out;
}

// Uniform values shared by every standard material. three.js clones a material's uniforms from
// ShaderLib; textures clone to new objects unless clone() returns the same one, and plain
// objects ({ x, y, z, w }) are copied by reference — so one update reaches every program.
const shared = (t) => { t.clone = () => t; return t; };
const ids = shared(new THREE.DataTexture(new Uint8Array(1), 1, 1, THREE.RedFormat, THREE.UnsignedByteType));
const colors = shared(new THREE.DataTexture(new Uint16Array(4 * 256 * 2), 256, 2, THREE.RGBAFormat, THREE.HalfFloatType));
const pools = shared(new THREE.DataTexture(new Uint16Array(1), 1, 1, THREE.RedFormat, THREE.HalfFloatType));
for (const t of [ids, colors]) { t.minFilter = t.magFilter = THREE.NearestFilter; t.generateMipmaps = false; }
pools.minFilter = pools.magFilter = THREE.LinearFilter;
pools.generateMipmaps = false;
const box = { x: 0, y: 0, z: 1, w: 1 };   // minX, minZ, 1 / size x, 1 / size z
const band = { x: 1, y: 0, z: 0, w: 1 };  // y from, y to (none: from > to), first row, rows

const VERT_PARS = 'varying vec3 vRoomLightPos;';
const VERT = /* glsl */ `
{
  vec4 rlp = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    rlp = batchingMatrix * rlp;
  #endif
  #ifdef USE_INSTANCING
    rlp = instanceMatrix * rlp;
  #endif
  vRoomLightPos = ( modelMatrix * rlp ).xyz;
}`;
const FRAG_PARS = `varying vec3 vRoomLightPos;
uniform sampler2D roomLightIds;
uniform sampler2D roomLightColors;
uniform sampler2D roomLightPools;
uniform vec4 roomLightBox;
uniform vec4 roomLightBand;`;
const FRAG = /* glsl */ `
#if defined( RE_IndirectDiffuse )
{
  vec3 rln = inverseTransformDirection( geometryNormal, viewMatrix );
  vec3 rlp = vRoomLightPos + rln * 0.06;
  vec2 rluv = ( rlp.xz - roomLightBox.xy ) * roomLightBox.zw;
  if ( rlp.y > roomLightBand.x && rlp.y < roomLightBand.y && all( greaterThanEqual( rluv, vec2( 0.0 ) ) ) && all( lessThan( rluv, vec2( 1.0 ) ) ) ) {
    ivec2 rlc = ivec2( rluv.x * float( textureSize( roomLightIds, 0 ).x ), roomLightBand.z + rluv.y * roomLightBand.w );
    int rli = int( texelFetch( roomLightIds, rlc, 0 ).r * 255.0 + 0.5 );
    // the lamps' part pools under them; the daylight part is even
    vec3 rlLamps = texelFetch( roomLightColors, ivec2( rli, 0 ), 0 ).rgb * texture2D( roomLightPools, rluv ).r;
    // ceiling lamps light the floor most, the walls less and the ceiling least
    irradiance += ( rlLamps + texelFetch( roomLightColors, ivec2( rli, 1 ), 0 ).rgb ) * ( 0.6 + 0.4 * rln.y );
  }
}
#endif`;

let patched = false;
// Edits the standard material's shaders and uniforms (ShaderLib), once per page, before the first
// program is compiled.
function patchShaders() {
  if (patched) return;
  patched = true;
  for (const lib of [THREE.ShaderLib.standard, THREE.ShaderLib.physical]) {
    const v = lib.vertexShader;
    const f = lib.fragmentShader;
    if (!v.includes('#include <worldpos_vertex>') || !f.includes('#include <lights_fragment_maps>')) {
      console.warn('[house3d] room light: shader anchors not found, left out');
      continue;
    }
    lib.vertexShader = v.replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>\n${VERT}`);
    lib.fragmentShader = f.replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <lights_fragment_maps>', `#include <lights_fragment_maps>\n${FRAG}`);
    Object.assign(lib.uniforms, {
      roomLightIds: { value: ids }, roomLightColors: { value: colors }, roomLightPools: { value: pools },
      roomLightBox: { value: box }, roomLightBand: { value: band },
    });
  }
}

/**
 * The room light of a plan. `update(levelId, lamps)` each frame before drawing; lamps: the lamp
 * lights (THREE.SpotLight / PointLight with userData.room) — returns nothing, uploads on change.
 */
export function createRoomLight(config) {
  patchShaders();
  const { minX, minZ, maxX, maxZ } = config.bounds;
  const W = maxX - minX, D = maxZ - minZ;
  const w = Math.min(1024, Math.ceil(W / CELL));
  const rows = Math.min(Math.floor(4096 / config.levels.length), Math.ceil(D / CELL));
  Object.assign(box, { x: minX, y: minZ, z: 1 / W, w: 1 / D });
  const data = new Uint8Array(w * rows * config.levels.length);
  const index = new Map();   // "level|room" -> 1..255
  const area = [0];          // index -> m²
  const outdoor = [false];   // index -> a garden
  config.levels.forEach((l, li) => {
    for (const r of config.roomParts) {
      if (r.level !== l.id) continue;
      const key = `${l.id}|${r.id}`;
      if (!index.has(key)) {
        if (index.size >= MAX_ROOMS) continue;
        index.set(key, index.size + 1);
        area.push(0);
        outdoor.push(Boolean(r.outdoor));
      }
      const k = index.get(key);
      area[k] += r.w * r.d;
      const x0 = Math.max(0, Math.round((r.x - minX) / W * w));
      const x1 = Math.min(w, Math.round((r.x + r.w - minX) / W * w));
      const z0 = Math.max(0, Math.round((r.z - minZ) / D * rows));
      const z1 = Math.min(rows, Math.round((r.z + r.d - minZ) / D * rows));
      for (let z = z0; z < z1; z++) data.fill(k, (li * rows + z) * w + x0, (li * rows + z) * w + x1);
    }
  });
  ids.image = { data, width: w, height: rows * config.levels.length };
  ids.needsUpdate = true;

  // the pool grid: one floor at a time, the same box as the atlas
  const pw = Math.max(1, Math.ceil(W / POOL_CELL));
  const ph = Math.max(1, Math.ceil(D / POOL_CELL));
  const poolData = new Uint16Array(pw * ph).fill(THREE.DataUtils.toHalfFloat(1));
  pools.image = { data: poolData, width: pw, height: ph };
  pools.needsUpdate = true;
  const levels = new Map(config.levels.map((l, i) => [l.id, { l, row: i * rows, grid: null }]));
  // Each pool cell's room on a level: the room under its centre (5 cm atlas; none under a wall).
  // Per room: its cells and their centres.
  function gridOf(lv) {
    if (lv.grid) return lv.grid;
    const lists = new Map();
    for (let j = 0; j < ph; j++) {
      const row = lv.row + Math.min(rows - 1, Math.floor(((j + 0.5) / ph) * rows));
      for (let i = 0; i < pw; i++) {
        const k = data[row * w + Math.min(w - 1, Math.floor(((i + 0.5) / pw) * w))];
        if (!k) continue;
        if (!lists.has(k)) lists.set(k, []);
        lists.get(k).push(j * pw + i);
      }
    }
    const rooms = new Map();
    for (const [k, cells] of lists) {
      const xs = new Float32Array(cells.length), zs = new Float32Array(cells.length);
      cells.forEach((c, n) => { xs[n] = minX + ((c % pw) + 0.5) * (W / pw); zs[n] = minZ + (Math.floor(c / pw) + 0.5) * (D / ph); });
      rooms.set(k, { cells: Int32Array.from(cells), xs, zs, weights: new Float32Array(cells.length) });
    }
    lv.grid = { rooms };
    return lv.grid;
  }

  let look = { roomLight: 1, outdoor: 0.25 };   // three/nightlook.js lookParams()
  const lampSum = new Float32Array(256 * 3);
  const day = new Float32Array(256 * 3); // daylight per room (setDaylight)
  const last = new Float32Array(256 * 6);
  const half = colors.image.data;
  const roomLamps = Array.from({ length: 256 }, () => []); // index -> [{ x, z, r, e }] this frame
  const dirty = new Uint8Array(256);
  const v = new THREE.Vector3();
  let shownLevel = null;
  return {
    update(levelId, lamps) {
      const lv = levels.get(levelId);
      if (!lv) return;
      const grid = gridOf(lv);
      if (shownLevel !== levelId) {
        shownLevel = levelId;
        Object.assign(band, { x: lv.l.elevation - 0.1, y: lv.l.elevation + lv.l.wallHeight + 0.1, z: lv.row, w: rows });
        poolData.fill(THREE.DataUtils.toHalfFloat(1));
        dirty.fill(1);
      }
      lampSum.fill(0);
      for (const list of roomLamps) list.length = 0;
      for (const l of lamps) {
        const u = l.userData;
        if (u.roomLightIndex === undefined) {
          u.roomLightIndex = index.get(`${levelId}|${u.room}`) || 0;
          l.updateWorldMatrix(true, false);
          l.getWorldPosition(v);
          u.roomLightPool = { x: v.x, z: v.z, r: poolRadius(v.y - lv.l.elevation), e: 0 };
        }
        const k = u.roomLightIndex;
        if (!k) continue;
        let e = 0;
        if (l.intensity > 0) {
          // luminous flux (in three's units: intensity x solid angle) of a spot cone or a point light
          const flux = l.intensity * (l.isSpotLight ? 2 * Math.PI * (1 - Math.cos(l.angle)) : 4 * Math.PI);
          e = (flux * (l.visible ? BOUNCE : DIRECT) * look.roomLight * (outdoor[k] ? look.outdoor : 1)) / Math.max(MIN_AREA, area[k]);
          // light that has bounced around a room of pale surfaces is a little less saturated
          const { r, g, b } = l.color;
          const grey = (0.2126 * r + 0.7152 * g + 0.0722 * b) * DESATURATE;
          lampSum[k * 3] += (r * (1 - DESATURATE) + grey) * e;
          lampSum[k * 3 + 1] += (g * (1 - DESATURATE) + grey) * e;
          lampSum[k * 3 + 2] += (b * (1 - DESATURATE) + grey) * e;
        }
        const p = u.roomLightPool;
        if (Math.abs(e - p.e) > CHANGE * Math.max(e, p.e)) { dirty[k] = 1; p.e = e; }
        if (e > 0) roomLamps[k].push(p);
      }
      // pools of the rooms whose lamps changed
      let poolsChanged = false;
      for (const [k, room] of grid.rooms) {
        if (!dirty[k]) continue;
        poolWeights(room.xs, room.zs, roomLamps[k], room.weights);
        for (let n = 0; n < room.cells.length; n++) poolData[room.cells[n]] = THREE.DataUtils.toHalfFloat(room.weights[n]);
        poolsChanged = true;
      }
      dirty.fill(0);
      if (poolsChanged) pools.needsUpdate = true;
      // colours: lamp part (row 0) and day part (row 1)
      let changed = false;
      for (let k = 1; k < 256 && !changed; k++) {
        for (let c = 0; c < 3; c++) {
          const a = lampSum[k * 3 + c], b = day[k * 3 + c];
          if (Math.abs(a - last[k * 6 + c]) > 1e-3 * (1 + last[k * 6 + c]) || Math.abs(b - last[k * 6 + 3 + c]) > 1e-3 * (1 + last[k * 6 + 3 + c])) { changed = true; break; }
        }
      }
      if (!changed) return;
      for (let k = 1; k < 256; k++) {
        for (let c = 0; c < 3; c++) {
          last[k * 6 + c] = lampSum[k * 3 + c];
          last[k * 6 + 3 + c] = day[k * 3 + c];
          half[k * 4 + c] = THREE.DataUtils.toHalfFloat(lampSum[k * 3 + c]);
          half[(256 + k) * 4 + c] = THREE.DataUtils.toHalfFloat(day[k * 3 + c]);
        }
      }
      colors.needsUpdate = true;
    },
    /** Bounced daylight in a room: irradiance e in the colour c (three/daylight.js). */
    setDaylight(levelId, roomId, c, e) {
      const k = index.get(`${levelId}|${roomId}`);
      if (!k) return;
      day[k * 3] = c.r * e;
      day[k * 3 + 1] = c.g * e;
      day[k * 3 + 2] = c.b * e;
    },
    /** The night look's room-light values ({ roomLight, outdoor }, three/nightlook.js). */
    setLook(params) {
      if (params.roomLight === look.roomLight && params.outdoor === look.outdoor) return;
      look = { roomLight: params.roomLight, outdoor: params.outdoor };
    },
    dispose() { ids.dispose(); colors.dispose(); pools.dispose(); },
  };
}
