// house3d: the light budget of the 3D stage (three/world.js): which lamps cast shadows and which
// lights are shaded at all.
//
// Shadows. Every shadow-casting lamp costs the shader a texture sampler, and WebGL caps how many
// one program may use (16 on Apple GPUs — and the sun takes one of them too). Past the cap the
// program no longer links and the whole stage renders black. three.js also compiles the number of
// point-light and spot-light shadows into every shader, so each floor gets a fixed number of each,
// whatever is switched on: a lamp switching only moves a slot to another lamp of the same kind
// (lamps that are on first, one per room first), never changes a shader. Few go to point lights:
// each is a cube map, six renders of the scene and a cube lookup. G.shadowMix false (low power):
// never mix a lamp's cube shadow with a 2D shadow in one shader (on the Tab S3, Adreno 530, that
// mix made the driver reject every lit draw in some layouts), so only spot lamps cast there.
//
// Light slots. three.js shades every visible light in every pixel and compiles the number of
// lights of each type into every shader: with a floor's lamps all on (dozens of lights) a frame
// took 17-30 ms on a laptop GPU at 2x, and the first lamp switched on recompiled six programs. So
// each light type has a fixed number of slots (G.lightSlots, 60 % of them spot lights) on top of
// the lamps casting shadows (always in the shaders, lit or not), always all filled, in this order:
//  1. lights that are on, a room at a time (each room's strongest first, then round again), so
//     every lit room gets light before any room gets a second one; lamps before ACs before daylight;
//  2. lights that are off (intensity 0) fill the rest.
// A lamp left without a slot still glows, and the room light (three/roomlight.js) spreads its
// light over its room, so every lit room reads lit. The number per type never changes, so
// switching lamps never recompiles a shader; the choice is made again only when what is on (or on
// show) changes.

export const LIGHT_TYPES = ['SpotLight', 'PointLight'];
// Which lamps get the shadow slots first.
export const SHADOW_PRIORITY = { ceiling: 0, pendant: 1, floor: 2, spots: 3, downlight: 3, wallSpot: 3, table: 4, wallLamp: 4, strip: 9, cabinetLight: 9 };

/** Light slots of one type for G.lightSlots = n (at least 4 in all, 60 % spot lights). */
export function slotsOf(type, n = 20) {
  const all = Math.max(4, Math.round(n ?? 20));
  const spot = Math.ceil(all * 0.6);
  return type === 'SpotLight' ? spot : all - spot;
}

// lamps first (the brighter the higher), then ACs, then daylight by its intensity
const rankOf = (l) => (l.userData.kind === 'lamp' ? 2000 + (l.userData.max || 0) : l.userData.kind === 'ac' ? 1000 : l.intensity);

/** Up to n of the lit lights `lit`, a room at a time (userData.room), each room's strongest first. */
export function pickByRoom(lit, n) {
  if (n <= 0) return [];
  if (lit.length <= n) return lit;
  const rooms = new Map();
  for (const l of lit) {
    const k = l.userData.room ?? l.uuid;
    if (!rooms.has(k)) rooms.set(k, []);
    rooms.get(k).push(l);
  }
  const queues = [...rooms.values()].map((q) => q.sort((a, b) => rankOf(b) - rankOf(a))).sort((a, b) => rankOf(b[0]) - rankOf(a[0]));
  const out = [];
  for (let round = 0; out.length < n; round++) {
    let any = false;
    for (const q of queues) {
      if (round >= q.length) continue;
      any = true;
      out.push(q[round]);
      if (out.length >= n) break;
    }
    if (!any) break;
  }
  return out;
}

/**
 * The lamps that cast shadows on a floor: Set of their lights. `units`: the floor's lamp units
 * ({ cfg, goal, lights }); `want`: { SpotLight: n, PointLight: n }. Lamps that are on first, then
 * by SHADOW_PRIORITY; one lamp per room first, so every room keeps some depth, then up to the count.
 */
export function chooseCasters(units, want) {
  const isOn = (u) => u.goal > 0 && u.lights.length > 0;
  const canShadowAs = (u, type) => u.lights.some((l) => l.userData.canShadow && l.type === type);
  const sorted = [...units].sort((a, b) => isOn(b) - isOn(a) || (SHADOW_PRIORITY[a.cfg.type] ?? 9) - (SHADOW_PRIORITY[b.cfg.type] ?? 9));
  const chosen = new Set();
  for (const type of ['SpotLight', 'PointLight']) {
    const pool = sorted.filter((u) => canShadowAs(u, type));
    const picked = [];
    const rooms = new Set();
    for (const u of pool) if (picked.length < want[type] && !rooms.has(u.cfg.room)) { picked.push(u); rooms.add(u.cfg.room); }
    for (const u of pool) if (picked.length < want[type] && !picked.includes(u)) picked.push(u);
    for (const u of picked) chosen.add(u.lights.find((l) => l.userData.canShadow && l.type === type));
  }
  return chosen;
}

/**
 * @param {object} o
 * @param {THREE.WebGLRenderer} o.renderer
 * @param {THREE.Scene} o.scene                  every PointLight / SpotLight in it is budgeted
 * @param {object} o.G                           graphics settings: lightSlots, lampShadows, lampShadowCap, shadowMix, windowLight
 * @param {Map} o.lamps                          lamp id -> LightUnit (its lights tagged userData { kind, unit, room })
 * @param {THREE.Light[]} o.shadowLights         the lamps' lights that can cast (userData.canShadow)
 * @param {() => object} o.level                 the floor on show
 * @param {Set<THREE.Light>} o.daylight          window beams: out of the budget while G.windowLight is off
 */
export function createLightBudget({ renderer, scene, G, lamps, shadowLights, level, daylight }) {
  // Up to 8, one sampler slot left for the sun; G.lampShadowCap limits the slots further (low power: 2).
  const shadowCapMax = Math.max(1, Math.min(8, renderer.capabilities.maxTextures - 7));
  const shadowCapNow = () => (G.lampShadows ? Math.max(0, Math.min(shadowCapMax, G.lampShadowCap ?? shadowCapMax)) : 0);
  const isOn = (unit) => unit.goal > 0 && unit.lights.length > 0;
  const canShadowAs = (unit, type) => unit.lights.some((l) => l.userData.canShadow && l.type === type);
  const slots = (type) => slotsOf(type, G.lightSlots);

  function shadowCounts(units) {
    const cap = shadowCapNow();
    const has = (type) => units.filter((u) => canShadowAs(u, type)).length;
    const point = G.shadowMix === false ? 0 : Math.min(has('PointLight'), Math.floor(cap / 4), slots('PointLight') - 1);
    const spot = Math.min(has('SpotLight'), cap - point, slots('SpotLight') - 1);
    return { PointLight: Math.max(0, point), SpotLight: Math.max(0, spot) };
  }

  // quiet: only set castShadow (the shader warm-up tries other floors' layouts, then puts it back)
  function assignShadows({ quiet = false } = {}) {
    const units = [...lamps.values()].filter((u) => u.cfg.level === level().id);
    const chosen = chooseCasters(units, shadowCounts(units));
    let changed = false;
    for (const l of shadowLights) {
      const cast = chosen.has(l);
      if (l.castShadow === cast) continue;
      l.castShadow = cast;
      if (quiet) continue;
      changed = true;
      if (cast) l.shadow.needsUpdate = true;
      // only the lamps casting now hold a shadow map (a cube map is 12 MB at 512 px)
      else if (l.shadow.map) { l.shadow.map.dispose(); l.shadow.map = null; }
    }
    if (changed) renderer.shadowMap.needsUpdate = true;
  }

  let local = null; // every PointLight / SpotLight of the scene, found on first use
  let sig = NaN;    // what was on show, casting or on when the slots were last chosen
  let litKey = '';  // the lamps that were on when the shadow slots were last assigned
  const shownInScene = (o) => { for (let p = o.parent; p; p = p.parent) if (!p.visible) return false; return true; };
  const lightOn = (l) => l.intensity > 0 || (l.userData.kind === 'lamp' && l.userData.unit.goal > 0 && l.userData.unit.lightOn);
  const lights = () => {
    if (!local) {
      local = [];
      scene.traverse((o) => { if (o.isPointLight || o.isSpotLight) local.push(o); });
    }
    return local;
  };

  // force: choose again even if nothing changed; warm: for the shader warm-up (leave the shadows be)
  function update(force = false, warm = false) {
    const all = lights();
    // Shadow slots follow the lamps that are on: reassign when that set changes.
    if (G.lampShadows && !warm) {
      const key = `${level().id}|${[...lamps.values()].filter((u) => u.cfg.level === level().id && isOn(u)).map((u) => u.cfg.id).join(',')}`;
      if (key !== litKey) { litKey = key; assignShadows(); }
    }
    // what is on show, casting or on: when that is as it was, so is the choice.
    // house3d: a stair climb shows the other floor's units (lamps and ACs, userData.unit) before
    // arrival, but their lights take no slot here: only the floor on show casts shadows, so an
    // unshadowed one would shine through the slab. They keep their model and glow and light up on arrival.
    let s = 0;
    const out = (l) => (daylight.has(l) && !G.windowLight) || !shownInScene(l)
      || (l.userData.unit && l.userData.unit.cfg.level !== level().id);
    for (let i = 0; i < all.length; i++) {
      const l = all[i];
      s = (Math.imul(s, 31) + i * 4 + (out(l) ? 0 : l.castShadow ? 3 : lightOn(l) ? 2 : 1)) | 0;
    }
    if (!force && s === sig) return;
    sig = s;
    for (const type of LIGHT_TYPES) {
      const n = slots(type);
      const casters = [], on = [], idle = [];
      for (const l of all) {
        if (l.type !== type) continue;
        if (out(l)) { l.visible = false; continue; }
        (l.castShadow ? casters : lightOn(l) ? on : idle).push(l);
      }
      const picked = new Set(pickByRoom(on, n));
      let free = n - picked.size;
      for (const l of casters) l.visible = true;
      for (const l of on) l.visible = picked.has(l);
      for (const l of idle) { l.visible = free > 0; free--; }
    }
  }

  return {
    assignShadows,
    update,
    /** Every budgeted light (PointLight / SpotLight). */
    get lights() { return lights(); },
    /** Lights shaded right now (visible, in a shown group). */
    shadedCount: () => (local ? local.filter((l) => l.visible && shownInScene(l)).length : null),
    /** Choose the light slots again at the next update (daylight, settings changed). */
    invalidate() { sig = NaN; },
    /** Reassign the shadow slots now (settings changed, a GPU fault turned lamp shadows off). */
    reassignShadows() { litKey = ''; assignShadows(); },
  };
}
