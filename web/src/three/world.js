// The 3D stage: renderer, scene content, camera rig, picking, input and the per-frame loop.
// house3d: sky/sun/moon (daylight.js), the light budget (lightbudget.js), frame pacing (pacing.js)
// and the warm-up (warmup.js) live in their own modules; this file wires them together.
import * as THREE from 'three';
import { buildHouse, buildShell } from './house.js';
import { buildFurniture } from './furniture.js';
import { LightUnit } from './lights.js';
import { makeClimateUnit } from './ac.js';
import { buildZones } from './zones.js';
import { createPresence } from './presence.js';
import { batchStatic } from './batch.js';
import { PostPipeline } from './post.js';
import { createRoomLight } from './roomlight.js';
import { setGlowScreen } from './lights.js';
import { createDaylight } from './daylight.js';
import { createLightBudget } from './lightbudget.js';
import { createFrameCap, createDynRes, STILL_AFTER, STILL_PX } from './pacing.js';
import { createWarmUp } from './warmup.js';
import { coverEnds, dragAxis } from './coverdrag.js';
import { applyShaderPatches, shaderPatchesApplied, fastShaderState } from './shaderpatch.js';
import { createWalker } from './walk.js';
import { createOrbit, ORBIT_PER_PX, TILT_PER_PX } from './orbit.js';
import { createGestures } from './gestures.js';
import { createPicker } from './picking.js';
import { gfx, nightLook } from '../prefs.js';

export const STAGE_BG = '#0a0e1a';

const rad = THREE.MathUtils.degToRad;
const clamp = THREE.MathUtils.clamp;
const NO_FX = { press() {}, confirm() {}, clear() {} };

// house3d: onCover(id, position, 'move' | 'end' | 'cancel'): a curtain or skylight dragged in the model;
// onRoomZoom(room id | null): a double tap on a room's floor (null: on the room in focus, or a
// two-finger tap: back to the whole floor); onWalkAt({ x, z, room }): a long press on a floor;
// onWalk(on): the walk mode began or ended; onWalkRoom({ id, name } | null): the room the walk
// camera stands in; isConsumed(): the tap only closed something (the floating controls) and must
// do nothing else; feedback: touch-down rings (ui/touchfx.js).
export function createWorld(canvas, config, store, { onHover, onPick, onHold = null, onAmbiguous = null, onLevel = () => {}, onView = () => {}, level: firstLevel, background = STAGE_BG,
  onCover = null, onRoomZoom = null, onWalkAt = null, onWalk = () => {}, onWalkRoom = () => {}, isConsumed = () => false, feedback = NO_FX }) {
  // house3d: graphics settings for this device (prefs.js: from its GPU, changeable in the Display
  // panel). The canvas itself never multisamples: the scene is drawn into the post pipeline's
  // target (three/post.js), with MSAA there (G.msaa) or FXAA in its composite (G.fxaa).
  const G = gfx();
  // house3d: low power: cheaper light/shadow shaders (three/shaderpatch.js). Global to the page
  // and fixed once programs exist, so changing it needs a reload.
  // lightCull: same image, every preset. fastShaders: one-tap lamp shadows, low power only.
  applyShaderPatches({ lightCull: Boolean(G.lightCull), oneTapLampShadows: Boolean(G.fastShaders) });
  const shadersAtBoot = shaderPatchesApplied();
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, G.pixelRatio));
  // house3d: Khronos PBR Neutral keeps a lamp's colour and the materials' own colours (ACES greyed
  // the warm light and shifted hues). Exposure: daylight.js (1.05 at night, up to 1.25 by day).
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // the model is static: shadow maps are rendered once

  const scene = new THREE.Scene();
  const rec = {}; // house3d: tour recorder overrides ("?record"): pixelRatio (supersampling), moonAz (a fixed moon)

  const camera = new THREE.PerspectiveCamera(24, 1, 0.5, 120);

  const { minX, minZ, maxX, maxZ } = config.bounds;
  const center = new THREE.Vector3((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
  const span = Math.max(maxX - minX, maxZ - minZ);
  // A home on several floors shows one at a time, with the floors under it: `level` is it.
  const levelById = new Map(config.levels.map((l) => [l.id, l]));
  let level = levelById.get(firstLevel) || config.levels[0];

  const baseAz = config.camera.azimuth;

  /* ---------- content ---------- */

  const batches = []; // house3d: static merges (G.batch), freed on dispose
  let shadowFrames = 3; // shadow maps are rendered again for this many frames
  let wallsMoved = false; // the lamps' shadow maps are out of date
  let sceneCut = false; // house3d: the picture changes wholesale (another floor, walk mode): TAA starts afresh
  const floors = new Map(); // level id -> { group, house, inside (its indoor furniture) }
  const zoneMeshes = new Map(); // house3d: "level|group id" -> zone mesh
  const ZONE_IDLE = 0.15;
  for (const l of config.levels) {
    const group = new THREE.Group();
    group.position.y = l.elevation;
    const house = buildHouse(config, l);
    // Wall-height furniture stops just below the cut cap so an inset cabinet top cannot fight it.
    const wallH = Math.min(config.interiorWallHeight, l.wallHeight) - 0.005;
    const items = config.furniture.filter((f) => f.level === l.id).map((f) => (f.height === 'wall' ? { ...f, height: wallH } : f));
    // house3d: indoor and outdoor furniture apart: walking, a floor below shows only its outdoor part
    const indoor = (f) => Array.isArray(f.pos) && config.roomParts.some((r) => r.level === l.id && !r.outdoor
      && f.pos[0] > r.x && f.pos[0] < r.x + r.w && f.pos[1] > r.z && f.pos[1] < r.z + r.d);
    const inside = buildFurniture(items.filter(indoor));
    const outside = buildFurniture(items.filter((f) => !indoor(f)));
    group.add(house.group, inside, outside);
    scene.add(group);
    floors.set(l.id, { group, house, inside });
    // house3d: low power (G.batch): what never changes after build is merged into a few meshes
    // (three/batch.js): ~920 draw calls a frame became ~200 on the Tab S3. Each wall side that
    // sinks for the camera stays its own scope; the floors stay (hidden) as picking targets.
    if (G.batch) {
      batches.push(batchStatic(house.group, { isScope: (o) => o.parent === house.group && o.isGroup }));
      batches.push(batchStatic(inside), batchStatic(outside));
    }
  }
  // The invisible shadow blockers (sun roof, full-height walls) only matter while a shadow map is
  // drawn; merged, they are shown just for those frames (see draw()).
  const blockers = batches.flatMap((b) => b.made.filter((m) => m.userData.blocker));
  for (const m of blockers) m.visible = false;

  // house3d: the walk mode (three/walk.js): `walking` holds the orbit view to return to.
  let walking = null;
  const shells = new Map(); // level id -> full-height walls and ceilings (house.js buildShell), made on first walk
  const shellOf = (id) => {
    if (!shells.has(id)) { const s = buildShell(config, levelById.get(id)); floors.get(id).group.add(s); shells.set(id, s); }
    return shells.get(id);
  };
  const aboveOf = (l) => config.levels[config.levels.indexOf(l) + 1] || null;
  const belowOf = (l) => config.levels[config.levels.indexOf(l) - 1] || null;
  const hasVoid = (l) => config.roomParts.some((r) => r.level === l.id && r.floor === 'none');
  const walker = createWalker({
    config, camera,
    floorGroup: (id) => floors.get(id).group,
    level: () => level,
    goLevel: (id, how) => world.setLevel(id, how),
    onRoom: (r) => onWalkRoom(r),
  });

  const lights = new Map();
  const lampLights = new Map(); // house3d: level id -> its lamps' lights (the room light sums them)
  const presence = createPresence(config, (lid) => floors.get(lid)?.group); // people seen by presence sensors
  // A lamp's shadows only change when the walls do, and they are the costly ones: six faces a
  // lamp. They are drawn on request, the moon's whenever any shadow map is.
  const lampShadows = [];
  const lampShadowLights = []; // house3d: the lights behind lampShadows (the light budget reassigns them)
  for (const cfg of config.lights) {
    const unit = new LightUnit(cfg, levelById.get(cfg.level).wallHeight);
    lights.set(cfg.id, unit);
    // house3d: a curtain on an outer wall ("outer") hangs in that wall's group, so it sinks with
    // the wall when the camera looks through it
    const side = cfg.type === 'curtain' && cfg.outer
      ? floors.get(cfg.level).house.sideGroup(-Math.round(Math.sin(THREE.MathUtils.degToRad(cfg.rot || 0))), -Math.round(Math.cos(THREE.MathUtils.degToRad(cfg.rot || 0))))
      : null;
    (side || floors.get(cfg.level).group).add(unit.group);
    for (const l of unit.lights) {
      // house3d: for the light budget (lightbudget.js): whose light it is and which room it lights
      Object.assign(l.userData, { kind: 'lamp', unit, room: cfg.room ?? cfg.id });
      if (l.userData.canShadow) { l.shadow.autoUpdate = false; lampShadows.push(l.shadow); lampShadowLights.push(l); }
      if (!lampLights.has(cfg.level)) lampLights.set(cfg.level, []);
      lampLights.get(cfg.level).push(l);
    }
  }
  // house3d: every lit room reads lit, slot or not (three/roomlight.js). Patches the standard
  // material's shaders: made before anything is compiled.
  const roomLight = createRoomLight(config);

  const acs = new Map();
  for (const cfg of config.acs) {
    const unit = makeClimateUnit(cfg);
    acs.set(cfg.id, unit);
    floors.get(cfg.level).group.add(unit.group);
    // (unit: the light budget leaves a climb target's AC lights out until arrival, as its lamps)
    unit.group.traverse((o) => { if (o.isLight) Object.assign(o.userData, { kind: 'ac', unit, room: cfg.room ?? cfg.id }); });
  }
  // house3d: low power: lamps, devices and ACs are batched inside themselves too (they were 164
  // of the ~200 draw calls left). lights.js/ac.js tag what moves (userData.anim: the hover-scaled
  // model, fan blades, flaps, airflow) and what changes colour (material.userData.live: glows,
  // screens, LEDs); merges never cross an animated node and keep live materials as they are.
  if (G.batch) {
    const isScope = (o) => o.userData?.anim === true;
    for (const unit of [...lights.values(), ...acs.values()]) batches.push(batchStatic(unit.group, { isScope }));
  }
  let levelUnits = []; // house3d: the lamps, devices and ACs of the floor on show (what picking looks at)

  // The floors above the one on show are lifted off; the ones under it stay, unlit, as its base.
  // house3d: walking, the floor above stays too (seen up a stairwell or a double-height room), and
  // the floor on show and that one stand at full height with their ceilings. From inside, the
  // floors below show only through their windows and gardens (their outer walls, outdoor parts),
  // so their indoor furniture is not drawn — except the floor right under a stairwell or void of
  // the floor walked on, which shows through it.
  function showLevel({ quiet = false } = {}) {
    const above = walking ? aboveOf(level) : null;
    const seenBelow = walking && hasVoid(level) ? belowOf(level) : null;
    // Show units on either climb target before arrival. On descent the lower floor also
    // needs its interior and standing shell; the floor above already has both.
    const target = walking ? walker.climbingTo : null;
    const descending = target && levelById.get(target)?.elevation < level.elevation ? target : null;
    for (const [id, { group, house, inside }] of floors) {
      group.visible = levelById.get(id).elevation <= level.elevation || id === above?.id;
      inside.visible = !walking || id === level.id || id === above?.id || id === seenBelow?.id || id === descending;
      const shell = Boolean(walking) && (id === level.id || id === above?.id || id === descending);
      house.stand(shell);
      if (shell) shellOf(id).visible = true;
      else if (shells.has(id)) shells.get(id).visible = false;
    }
    levelUnits = [];
    for (const units of [lights, acs]) {
      for (const unit of units.values()) {
        const current = unit.cfg.level === level.id;
        unit.group.visible = current || unit.cfg.level === target;
        if (current) levelUnits.push(unit); // the destination is pickable only after arrival
      }
    }
    budget.assignShadows({ quiet });
    daylight.showLevel(); // the moon aims at the floor on show, the sun lights it
    shadowFrames = 1; // the walls standing up or sinking ask again when they stop (updateWalls)
    if (!quiet) sceneCut = true;
  }

  // house3d: sky, sun, moon and window daylight (three/daylight.js); the night look (prefs.js
  // nightLook, three/nightlook.js): its values at the current daylight land in `look`
  let look = null;
  const daylight = createDaylight({
    scene, renderer, config, G, center, span, background, level: () => level, levelById, roomLight,
    glass: [...floors.values()].map((f) => f.house.glass).filter(Boolean),
    onLook: (p) => { look = p; },
  });
  daylight.setLook(nightLook());
  // house3d: which lamps cast shadows and which lights are shaded (three/lightbudget.js)
  const budget = createLightBudget({ renderer, scene, G, lamps: lights, shadowLights: lampShadowLights, level: () => level, daylight: daylight.beams });
  showLevel();

  /* ---------- post-processing ---------- */

  // house3d: every frame goes through three/post.js: the scene into an HDR target (MSAA there:
  // G.msaa), temporal anti-aliasing (G.taa, three/taa.js), the glow (G.glow) and the composite
  // (FXAA when there is neither MSAA nor TAA: G.fxaa; tone mapping, sRGB) onto the canvas. Dynamic
  // resolution draws the scene into part of the same target.
  const makePost = () => new PostPipeline(renderer, { samples: G.msaa ?? 0, fxaa: Boolean(G.fxaa), taa: Boolean(G.taa) });
  let post = makePost();
  let sceneChanged = false; // house3d: something in the scene (not the camera) changed this frame (TAA takes it up faster)
  const bufferSize = new THREE.Vector2();
  let renderScale = 1; // share of the canvas resolution the scene is drawn at (dynamic resolution)

  let benchCpu = null; // house3d: world.bench() collects the CPU time of each draw here
  let benchDrawn = []; // …and when each draw started
  const benchInfo = { calls: 0, tris: 0 };
  // house3d: GPU health check. On the Tab S3 (3.8 GB RAM shared with the GPU) a second WebGL app
  // running at the same time (Chrome with the test harness) once left every frame failing with
  // GL_INVALID_OPERATION and the stage black, while a lamp's cube shadow met a 2D shadow. So every
  // ~2 s while drawing, ask GL for errors; on the 2nd failing check in a row free and rebuild the
  // shadow maps (that is what recovered it); on the 4th, lamps stop casting shadows for this session
  // (graphics.fault says so) rather than leave the panel black.
  const glCtx = renderer.getContext();
  let glCheckAt = 0;
  let glBad = 0;
  let glFault = null;
  function rebuildShadowMaps() {
    scene.traverse((o) => {
      if (o.isLight && o.shadow?.map) { o.shadow.map.dispose(); o.shadow.map = null; o.shadow.needsUpdate = true; }
    });
    renderer.shadowMap.needsUpdate = true;
    shadowFrames = 3;
  }
  function checkGpu(now) {
    if (now < glCheckAt) return;
    glCheckAt = now + 2000;
    const err = glCtx.getError();
    for (let i = 0; i < 8 && glCtx.getError() !== glCtx.NO_ERROR; i++) { /* drain the other flags */ }
    if (err !== glCtx.INVALID_OPERATION && err !== glCtx.OUT_OF_MEMORY) { glBad = 0; return; }
    glBad++;
    if (glBad === 2) {
      console.warn(`[house3d] GL error ${err} on every frame: freeing and rebuilding the shadow maps`);
      rebuildShadowMaps();
    } else if (glBad === 4 && G.lampShadows) {
      glFault = `lamp shadows off for this session (GL error ${err})`;
      console.warn(`[house3d] ${glFault}`);
      G.lampShadows = false;
      budget.reassignShadows();
      rebuildShadowMaps();
    }
  }

  // Draws a frame; returns the CPU time it took (ms; the GPU works on after that).
  const draw = (dt) => {
    const t0 = performance.now();
    if (benchCpu) benchDrawn.push(t0);
    if (benchCpu) renderer.info.reset();
    drawFrame(dt);
    const cpu = performance.now() - t0;
    checkGpu(t0 + cpu);
    if (benchCpu) {
      benchCpu.push(cpu);
      benchInfo.calls = renderer.info.render.calls;
      benchInfo.tris = renderer.info.render.triangles;
    }
    return cpu;
  };
  const drawFrame = () => {
    budget.update();
    roomLight.update(level.id, lampLights.get(level.id) || []);
    // house3d: lamp dots and strips keep a minimum size on screen (lights.js setGlowScreen)
    setGlowScreen((post.height * renderScale) / 2, (G.glowMinPx ?? 0) * prStill() * renderScale);
    post.setGlow({ strength: look.glow, threshold: look.threshold }); // the night look's glow
    // The merged shadow blockers are drawn only into shadow maps (colorWrite off): show them for
    // the frames that redraw a shadow map, so the other frames skip them.
    const shadowPass = blockers.length > 0 && renderer.shadowMap.needsUpdate;
    if (shadowPass) for (const m of blockers) m.visible = true;
    post.render(scene, camera, { scale: renderScale, glow: Boolean(G.glow), reactive: sceneChanged, cut: sceneCut });
    sceneChanged = sceneCut = false;
    if (shadowPass) for (const m of blockers) m.visible = false;
  };

  /* ---------- camera rig (three/orbit.js) ---------- */

  let rigPx = 0; // house3d: on-screen camera movement of the last frame (CSS px), see updateRig
  let width = 1;
  let height = 1;
  let topInset = 0;    // pixels at the top covered by the header
  let bottomInset = 0; // pixels at the bottom covered by the panel
  const v = new THREE.Vector3();

  // house3d: a framing box grown to take in the fixtures it is about (a garden lamp beyond the
  // rooms' outline must stay on screen, where it can be tapped).
  function withFixtures(box, keep) {
    for (const u of [...lights.values(), ...acs.values()]) {
      if (u.cfg.level !== level.id || !keep(u.cfg)) continue;
      box.expandByPoint(v.set(u.group.position.x, box.min.y, u.group.position.z));
    }
    return box;
  }
  // What a focus frames: the floor on show (null), a room, or an AC (seen from its own angle).
  function viewOf(f) {
    const y = level.elevation;
    const H = level.wallHeight;
    if (f?.kind === 'room') {
      const r = config.rooms.find((x) => x.id === f.id);
      const box = new THREE.Box3(new THREE.Vector3(r.x, y, r.z), new THREE.Vector3(r.x + r.w, y + H * 0.75, r.z + r.d));
      return { box: withFixtures(box, (c) => c.room === f.id), fill: 0.84 };
    }
    if (f?.kind === 'ac') {
      const unit = acs.get(f.id);
      const p = unit.group.getWorldPosition(new THREE.Vector3());
      const out = new THREE.Vector3(0, 0, 1).applyQuaternion(unit.group.quaternion);
      const box = new THREE.Box3().setFromCenterAndSize(
        new THREE.Vector3(p.x + out.x * 1.3, y + 1.25, p.z + out.z * 1.3), new THREE.Vector3(3.6, 2.6, 3.6));
      return { box, fill: 0.92, az: acView(unit.cfg), el: 30 };
    }
    const b = level.bounds;
    const box = new THREE.Box3(new THREE.Vector3(b.minX, y, b.minZ), new THREE.Vector3(b.maxX, y + H * 0.8, b.maxZ));
    return { box: withFixtures(box, () => true), fill: 0.96 };
  }
  const orbit = createOrbit({
    camera, config, level: () => level, view: viewOf, onView,
    viewport: () => ({ width, height, top: topInset, bottom: bottomInset }),
  });
  const rig = orbit.rig;

  let climbDressed = null; // the climb target showLevel last dressed (walker.climbingTo)
  function updateRig(dt, instant = false) {
    // house3d: walking, the walk camera has the view (three/walk.js)
    if (walking) {
      const moved = walker.update(dt);
      // a stair climb began or ended: dress / undress its target floor (a descent's shell + lamps)
      if (walker.climbingTo !== climbDressed) { climbDressed = walker.climbingTo; showLevel({ quiet: true }); }
      rigPx = moved ? 10 : 0;
      daylight.aimMoon(rec.moonAz ?? walker.yaw);
      return moved;
    }
    const moved = orbit.update(dt, instant);
    // Dynamic resolution redraws sharp as soon as this drops below half a pixel.
    rigPx = orbit.px;
    // house3d: a tall portrait stage (the model-first phone layout) frames a wide floor from far
    // away: the far plane keeps the whole model behind it
    const far = Math.max(120, Math.ceil((rig.dist + span * 1.5) / 20) * 20);
    if (camera.far !== far) { camera.far = far; camera.updateProjectionMatrix(); }
    const a = rad(rig.az);
    for (const { house } of floors.values()) house.view(Math.sin(a), Math.cos(a));
    daylight.aimMoon(rec.moonAz ?? rig.az);
    return moved;
  }

  // The outer walls follow the camera. The shadows wait for it to stop, so turning never stutters.
  function updateWalls(dt) {
    let active = false;
    for (const { house } of floors.values()) {
      const state = house.update(dt);
      if (state) active = true;
      if (state === 'stopped') wallsMoved = true;
    }
    return active;
  }

  /* ---------- state sync ---------- */

  function syncAll(opts = {}) {
    let i = 0;
    for (const [id, unit] of lights) {
      unit.apply(store.state.lights[id], { ...opts, delay: opts.stagger ? 0.25 + i++ * 0.06 : 0 });
    }
    for (const [id, unit] of acs) unit.apply(store.state.acs[id], opts);
    wake();
  }

  const unsubscribe = store.on((change) => {
    if (change.type === 'tick') return;
    if (change.type === 'light') lights.get(change.id).apply(store.state.lights[change.id]);
    else if (change.type === 'ac') acs.get(change.id).apply(store.state.acs[change.id]);
    else syncAll();
    wake();
  });

  /* ---------- picking (three/picking.js) ---------- */

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let hovered = null;

  const vSee = new THREE.Vector3();
  // house3d: walking, a device behind a wall cannot be picked through it
  const seesUnit = (u) => {
    if (!walking) return true;
    u.anchor(vSee);
    return walker.sees(vSee.x, vSee.z);
  };
  // Shown on screen: no hidden group above it (an outer wall sunk for the camera hides its curtains).
  const shownUnit = (u) => { for (let o = u.group; o; o = o.parent) if (!o.visible) return false; return true; };
  const unitRoots = new Set([...lights.values(), ...acs.values()].map((u) => u.group));
  const originals = new Set(batches.flatMap((b) => b.originals));
  const picker = createPicker({
    camera,
    viewport: () => ({ width, height }),
    units: () => levelUnits,
    sees: seesUnit,
    occluderRoot: () => (walking ? null : floors.get(level.id).group),
    isUnit: (o) => unitRoots.has(o),
    isOriginal: (m) => originals.has(m),
  });

  const canvasPoint = (p) => { const r = canvas.getBoundingClientRect(); return { x: p.x - r.left, y: p.y - r.top, left: r.left, top: r.top }; };
  function aim(sx, sy) {
    ndc.set((sx / width) * 2 - 1, -(sy / height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
  }
  // The room floor under canvas point (sx, sy): { room, point } or null.
  function floorUnder(sx, sy) {
    aim(sx, sy);
    const h = raycaster.intersectObjects(floors.get(level.id).house.floors, false)[0];
    return h ? { room: h.object.userData.id, point: h.point } : null;
  }
  // Candidates as the chooser wants them: client px of each device, nearest first.
  const choices = (many, c) => many.map((m) => ({ kind: m.kind, id: m.id, d: m.d, x: c.left + m.x, y: c.top + m.y }));

  // A world point on screen (CSS px on the canvas), or null behind the camera.
  const toScreen = (p) => {
    v.copy(p).project(camera);
    return v.z > 1 ? null : { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height };
  };

  /* house3d: dragging a curtain or a skylight shade along its way of opening sets its position. */
  const isCover = (cfg) => (cfg.type === 'curtain' || cfg.type === 'skylight') && !cfg.dumb;
  const coverUnits = (id) => {
    const entity = lights.get(id)?.cfg.link?.id;
    return [...lights.values()].filter((u) => u.cfg.id === id || (entity && u.cfg.link?.id === entity));
  };
  function previewCover(id, value) {
    for (const u of coverUnits(id)) { u.goal = value; u.delay = 0; }
    wake();
  }
  // Where a press at (sx, sy) meets a cover's hit box (else its anchor).
  function coverPoint(unit, sx, sy) {
    aim(sx, sy);
    return raycaster.intersectObject(unit.hit, false)[0]?.point.clone() || unit.anchor(new THREE.Vector3());
  }
  // The screen direction that opens the cover under `c.point`, and how many px is fully open,
  // if the first movement (dx, dy) runs along it; else null (the drag turns the view). (coverdrag.js)
  function coverAxis(c, dx, dy) {
    const unit = lights.get(c.id);
    const { gather, shut } = coverEnds(unit.cfg, unit.group.worldToLocal(c.point.clone()).x);
    return dragAxis(toScreen(unit.group.localToWorld(gather)), toScreen(unit.group.localToWorld(shut)), dx, dy);
  }
  function cancelCover(cover) {
    if (!cover?.axis) return;
    for (const u of coverUnits(cover.id)) u.apply(store.state.lights[u.cfg.id]);
    onCover?.(cover.id, null, 'cancel');
    wake();
  }

  function unitOf(t) {
    return t?.kind === 'light' ? lights.get(t.id) : t?.kind === 'ac' ? acs.get(t.id) : null;
  }

  function screenAnchor(t) {
    const unit = unitOf(t);
    if (!unit) return null;
    unit.anchor(v).project(camera);
    return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height };
  }

  // The device under the mouse (the 3D model grows a little); also the pressed device of a touch.
  let pressed = null;
  const lift = (t, on) => { const u = unitOf(t); if (u) u.hoverGoal = on ? 1 : 0; };
  const sameTarget = (a, b) => Boolean(a && b && a.kind === b.kind && a.id === b.id);
  function setHover(t) {
    if (sameTarget(hovered, t) || (!hovered && !t)) return;
    if (hovered && !sameTarget(hovered, pressed)) lift(hovered, false);
    hovered = t && t.kind !== 'room' ? t : null;
    if (hovered) lift(hovered, true);
    canvas.style.cursor = hovered ? 'pointer' : 'grab';
    onHover(hovered ? { ...hovered, ...screenAnchor(hovered) } : null);
    wake();
  }
  // Touch-down feedback: the device the finger is on lifts at once (and a ring shows its target),
  // or every device it may mean gets a faint ring.
  function showPress(res, c, type) {
    if (type === 'mouse') return;
    const ring = (m, chosen) => {
      const r = picker.reach(m.unit, type);
      return r && { x: c.left + r.x, y: c.top + r.y, size: r.size, chosen };
    };
    if (res.target) {
      pressed = res.target;
      lift(pressed, true);
      const item = ring(res.list[0], true);
      feedback.press(item ? [item] : []);
    } else if (res.many) {
      feedback.press(res.many.map((m) => ring(m, false)).filter(Boolean));
    }
    wake();
  }
  function endPress(taken) {
    if (pressed && !sameTarget(hovered, pressed)) lift(pressed, false);
    pressed = null;
    if (taken) feedback.confirm(); else feedback.clear();
    wake();
  }

  /* ---------- input (three/gestures.js) ---------- */

  // One finger turns the model (walking: looks around) or drags a curtain; two fingers move it,
  // pinch to zoom and twist to turn it, keeping what is under them under them; a mouse turns it
  // with the left button and moves it with the right / middle button or Shift.
  let press = null;    // the current press: { sx, sy, type, res, cover, held, chooser, mode }
  let floorTap = null; // a first tap on a floor, waiting to see whether a second follows
  let walkPinch = 1;
  const clearFloorTap = () => { if (floorTap) { clearTimeout(floorTap.timer); floorTap = null; } };

  // A double tap on a floor: into that room, or (on the room in focus) back out; elsewhere, closer.
  function roomZoom(f, c) {
    const back = f && rig.focus?.kind === 'room' && rig.focus.id === f.room;
    if (f && onRoomZoom) onRoomZoom(back ? null : f.room);
    else if (f) world.focus(back ? null : { kind: 'room', id: f.room });
    else orbit.zoomAt(1 / 1.8, c.x, c.y, 9);
    wake();
  }

  const gestures = createGestures(canvas, {
    down(p) {
      const c = canvasPoint(p);
      // a finger on a gliding view stops it, and that touch does nothing else
      if (!walking && orbit.coasting) { orbit.stop(); press = { stopper: true }; return; }
      const res = picker.resolve(c.x, c.y, p.type);
      press = { sx: c.x, sy: c.y, type: p.type, res, cover: null, held: false, chooser: null, mode: null };
      // house3d: a press on a curtain may become a drag that moves it (only where a drag sends it)
      const t = res.target;
      const ucfg = t?.kind === 'light' ? lights.get(t.id).cfg : null;
      if (onCover && ucfg && isCover(ucfg)) {
        const unit = lights.get(t.id);
        press.cover = { id: t.id, point: coverPoint(unit, c.x, c.y), v0: unit.goal, v: null, axis: null };
      }
      showPress(res, c, p.type);
    },
    cancel() {
      if (press && !press.stopper) endPress(false);
      press = null;
    },
    // house3d: pressing and holding a device opens its controls; several near: which one; a floor
    // with nothing near: walk in there.
    hold(p) {
      if (!press || press.stopper) return;
      press.held = true;
      const { target, many } = press.res;
      const c = canvasPoint(p);
      if (many && onAmbiguous) {
        endPress(false);
        press.chooser = onAmbiguous(choices(many, c), { x: p.x, y: p.y }, 'hold') || null;
      } else if (target && onHold) {
        endPress(true);
        unitOf(target)?.bump?.();
        onHold(target);
      } else if (!target && !many && !walking && onWalkAt && !isConsumed()) {
        const f = floorUnder(press.sx, press.sy);
        endPress(false);
        if (f) { clearFloorTap(); onWalkAt({ x: f.point.x, z: f.point.z, room: f.room }); }
      }
      wake();
    },
    holdEnd(p) {
      press?.chooser?.commit?.(p.x, p.y);
      press = null;
    },
    dragStart(p) {
      const pr = press || { stopper: false };
      press = pr;
      if (!pr.stopper) endPress(false);
      setHover(null);
      canvas.style.cursor = 'grabbing';
      // walking, curtains fill the view: a drag looks around unless the press held first.
      // house3d: a cover drag starts only from a press on the curtain itself — the picker grows
      // touch targets to a finger's size, but that halo is for taps; a drag from beside it orbits.
      if (pr.cover && (pr.held || !walking)) {
        aim(pr.sx, pr.sy);
        if (raycaster.intersectObject(lights.get(pr.cover.id).hit, false).length) pr.cover.axis = coverAxis(pr.cover, p.dx, p.dy);
      }
      if (pr.cover?.axis) pr.mode = 'cover';
      else if (pr.chooser?.track) pr.mode = 'choose';
      else if (walking) pr.mode = 'look';
      else { pr.mode = 'orbit'; orbit.grab(); }
      this.drag(p);
    },
    drag(p) {
      const pr = press;
      if (!pr) return;
      if (pr.mode === 'cover') {
        const { dir, len } = pr.cover.axis;
        pr.cover.v = clamp(pr.cover.v0 + (p.dx * dir.x + p.dy * dir.y) / len, 0, 1);
        previewCover(pr.cover.id, pr.cover.v);
        onCover?.(pr.cover.id, pr.cover.v, 'move');
      } else if (pr.mode === 'choose') pr.chooser.track(p.x, p.y);
      else if (pr.mode === 'look') walker.look(p.mx, p.my, height);
      else if (pr.mode === 'orbit') orbit.orbitBy(p.sx, p.sy);
      wake();
    },
    dragEnd(p, vel, cancelled) {
      const pr = press;
      press = null;
      canvas.style.cursor = 'grab';
      if (!pr) return;
      if (pr.mode === 'cover') {
        if (cancelled) cancelCover(pr.cover);
        else onCover?.(pr.cover.id, pr.cover.v ?? pr.cover.v0, 'end');
      } else if (pr.mode === 'choose') {
        if (!cancelled) pr.chooser.commit?.(p.x, p.y);
      } else if (pr.mode === 'orbit') {
        if (cancelled) orbit.stop();
        else orbit.release({ az: -vel.x * ORBIT_PER_PX, el: vel.y * TILT_PER_PX });
      }
      wake();
    },
    transformStart(t) {
      if (press && !press.stopper && !press.mode) endPress(false);
      press = null;
      clearFloorTap();
      setHover(null);
      canvas.style.cursor = 'grabbing';
      if (walking) { walkPinch = camera.fov; return; }
      const c = canvasPoint(t);
      orbit.grab(c.x, c.y);
    },
    transform(t) {
      if (walking) {
        walker.pinch(walkPinch, t.scale);
      } else {
        const c = canvasPoint(t);
        orbit.transform(c.x, c.y, t.scale, t.rotation);
      }
      wake();
    },
    transformEnd(t, vel) {
      canvas.style.cursor = 'grab';
      if (walking) return;
      const c = canvasPoint(t);
      orbit.release({ az: vel.rotation, lz: -vel.scale, vx: vel.x, vy: vel.y, sx: c.x, sy: c.y });
      wake();
    },
    // Two fingers tapped: out of the room in focus, or a step further away.
    twoTap(p) {
      if (walking) return;
      if (rig.focus?.kind === 'room') {
        if (onRoomZoom) onRoomZoom(null);
        else world.focus(null);
      } else {
        const c = canvasPoint(p);
        orbit.zoomAt(1.8, c.x, c.y, 9);
      }
      wake();
    },
    // A tap: a stair sign or doorway ring (walking), a device, a floor (twice: into that room), nothing.
    tap(p) {
      const pr = press;
      press = null;
      if (pr?.stopper) return;
      if (isConsumed()) { endPress(false); clearFloorTap(); return; } // it only closed the floating controls
      const c = canvasPoint(p);
      if (walking && walker.tapMarker(c.x, c.y, toScreen)) { endPress(false); wake(); return; }
      const res = pr?.res || picker.resolve(c.x, c.y, p.type);
      if (res.target) {
        clearFloorTap();
        endPress(true);
        if (res.target.kind === 'light') lights.get(res.target.id).bump();
        onPick(res.target);
        wake();
        return;
      }
      endPress(false);
      if (res.many && onAmbiguous) { clearFloorTap(); onAmbiguous(choices(res.many, c), { x: p.x, y: p.y }, 'tap'); wake(); return; }
      if (walking) {
        // a stair flight's treads — after the devices, so a lamp on the stairs keeps its tap
        if (walker.tapStairs(c.x, c.y, toScreen)) { wake(); return; }
        aim(c.x, c.y);
        if (!walker.tapFloor(raycaster.ray)) onPick(null);
        wake();
        return;
      }
      const f = floorUnder(c.x, c.y);
      if (p.count === 2 && floorTap) { clearFloorTap(); roomZoom(f, c); return; }
      clearFloorTap();
      if (!f) { onPick(null); floorTap = { timer: 0 }; return; }
      // a floor waits a moment for a second tap (a double tap goes into the room)
      const me = { timer: setTimeout(() => { if (floorTap === me) floorTap = null; onPick({ kind: 'room', id: f.room }); }, 280) };
      floorTap = me;
    },
    hover(p) {
      if (!p) { setHover(null); return; }
      const c = canvasPoint(p);
      const r = picker.resolve(c.x, c.y, 'mouse');
      const t = r.target || r.many?.[0] || null;
      setHover(t && { kind: t.kind, id: t.id });
    },
    // A trackpad scrolls the model, a mouse wheel or a pinch zooms it (walking: a wheel steps,
    // a pinch zooms the FOV like touch).
    wheel(w) {
      if (walking) {
        if (w.mode === 'pinch') walker.pinch(camera.fov, Math.exp(-w.dy * 0.0075));
        else walker.step(-w.dy * 0.004);
        wake();
        return;
      }
      const c = canvasPoint(w);
      if (w.mode === 'pan') orbit.panBy(c.x, c.y, w.dx, w.dy);
      else orbit.zoomAt(Math.exp(w.dy * (w.mode === 'pinch' ? 0.0075 : 0.0015)), c.x, c.y, w.mode === 'pinch' ? 40 : 12);
      wake();
    },
    // Safari's trackpad pinch and rotation.
    magnify(phase, g) {
      if (walking) {
        if (phase === 'start') walkPinch = camera.fov;
        else if (phase === 'change') walker.pinch(walkPinch, g.scale);
        wake();
        return;
      }
      const c = canvasPoint(g);
      if (phase === 'start') orbit.grab(c.x, c.y);
      else if (phase === 'change') orbit.transform(c.x, c.y, g.scale, g.rotation);
      else orbit.release();
      wake();
    },
  });
  canvas.style.cursor = 'grab';
  // house3d: walking, the keys move (WASD / arrows; Q E or ← → turn)
  const WALK_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
  const onKey = (ev) => {
    if (!walking || !WALK_KEYS.has(ev.code) || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.target?.closest?.('input, textarea, select, [contenteditable]')) return;
    ev.preventDefault();
    walker.key(ev.code, ev.type === 'keydown');
    wake();
  };
  const onBlur = () => { for (const k of WALK_KEYS) walker.key(k, false); };
  window.addEventListener('keydown', onKey);
  window.addEventListener('keyup', onKey);
  window.addEventListener('blur', onBlur);
  const frameListeners = new Set(); // house3d: run after each drawn frame (floating controls follow the model)
  /* ---------- loop ---------- */

  let raf = 0;
  let last = 0;
  let awake = 0;       // frames still owed after the last change
  let running = false;
  let sharpDue = false; // the camera stopped: the sharp redraw is owed
  let disposed = false;

  // house3d: warm-up (three/warmup.js): every floor's shaders compiled and buffers uploaded after
  // the first frame. asFloor runs fn() with `lv` pretended to be the floor on show (its lighting
  // layout), then puts back the floor, lights and shadow state as they were.
  function asFloor(lv, fn) {
    budget.update(false, true);
    const real = level;
    const frames = shadowFrames;
    const saved = budget.lights.map((l) => [l, l.visible, l.castShadow]);
    try {
      level = lv;
      showLevel({ quiet: true });
      budget.update(true, true);
      return fn();
    } finally {
      renderer.setRenderTarget(null);
      level = real;
      showLevel({ quiet: true });
      for (const [l, vis, cast] of saved) { l.visible = vis; l.castShadow = cast; }
      shadowFrames = frames;
      budget.invalidate();
    }
  }
  const warmup = createWarmUp({
    renderer, scene, camera, levels: config.levels, level: () => level, sceneTarget: () => post.sceneTarget, asFloor,
    parts: (lv) => ({ shell: shellOf(lv.id), inside: floors.get(lv.id).inside }),
    center, span, disposed: () => disposed,
  });

  function wake(frames = 2) {
    awake = Math.max(awake, frames);
    if (running && !raf) { last = performance.now(); frameCap.wake(); raf = requestAnimationFrame(frame); }
  }

  // house3d: frame-rate cap (G.maxFps) and dynamic resolution (three/pacing.js). While the camera
  // moves the scene is drawn at dynres.scale() of the canvas resolution, never below
  // G.motionPixelRatio (null: always sharp); lamps fading or fans spinning with the camera still
  // are drawn sharp.
  const frameCap = createFrameCap(() => G.maxFps);
  const prStill = () => rec.pixelRatio || Math.min(window.devicePixelRatio || 1, G.pixelRatio);
  const dynMin = () => (rec.pixelRatio || !(G.motionPixelRatio > 0) ? 1 : Math.min(1, G.motionPixelRatio / prStill()));
  const dynres = createDynRes({ min: dynMin, maxFps: () => G.maxFps });
  let stillFor = STILL_AFTER; // seconds the camera has been still

  function frame(now) {
    raf = 0;
    if (frameCap.skips(now)) { if (running) raf = requestAnimationFrame(frame); return; }
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    let active = updateRig(dt);
    stillFor = (active && rigPx >= STILL_PX) || gestures.active ? 0 : stillFor + dt;
    const moving = stillFor < STILL_AFTER;
    const scale = moving ? dynres.scale() : 1;
    if (!moving) dynres.still();
    if (scale !== renderScale) {
      // soft -> sharp crossfades over G.sharpFade ms; a new movement switches back at once
      if (scale > renderScale && G.sharpFade > 0) post.keepForFade(renderScale);
      const sharpen = scale > renderScale;
      renderScale = scale;
      if (sharpen) post.startFade(G.sharpFade);
      active = true; // redraw at the new resolution
    }
    if (post.fading) active = true; // keep drawing until the crossfade / TAA's settle ramp is done
    let changed = updateWalls(dt);
    for (const unit of lights.values()) changed = unit.update(dt) || changed;
    for (const unit of acs.values()) changed = unit.update(dt) || changed;
    changed = presence.update(dt) || changed;
    for (const m of zoneMeshes.values()) {
      const o = m.material.opacity;
      const g = m.userData.goal;
      if (Math.abs(o - g) > 0.005) { m.material.opacity = o + (g - o) * (1 - Math.exp(-dt * 8)); changed = true; }
      else if (o !== g) { m.material.opacity = g; changed = true; }
    }
    sceneChanged = changed;
    active = changed || active;
    // Shadow maps are redrawn on request (shadowFrames) and once the outer walls have stopped
    // moving (the sun and the lamps see the walls that stand).
    if (shadowFrames > 0 || (!active && wallsMoved)) {
      for (const shadow of lampShadows) shadow.needsUpdate = true;
      renderer.shadowMap.needsUpdate = true;
      shadowFrames = Math.max(0, shadowFrames - 1);
      wallsMoved = false;
      active = true;
    }
    sharpDue = moving;
    if (active || awake > 0) {
      const cpu = draw(dt);
      if (moving && dynMin() < 1) dynres.govern(now, cpu);
      awake = Math.max(0, awake - 1);
      if (hovered && active) onHover({ ...hovered, ...screenAnchor(hovered) });
      if (active) for (const fn of frameListeners) fn();
      warmup.start();
    }
    // Keep ticking (without drawing) until the sharp redraw after the camera stops is due.
    if (running && (active || awake > 0 || sharpDue || renderScale !== 1)) raf = requestAnimationFrame(frame);
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    width = r.width;
    height = r.height;
    // the canvas and the post targets stay at the sharp resolution; motion only draws less of them
    renderer.setPixelRatio(prStill());
    renderer.setSize(width, height, false);
    renderer.getDrawingBufferSize(bufferSize);
    post.setSize(bufferSize.x, bufferSize.y);
    camera.aspect = width / height;
    // Centre the model between header and panel by shifting the projection window (walking: the whole canvas).
    if (walking) camera.setViewOffset(width, height, 0, 0, width, height);
    else camera.setViewOffset(width, height, 0, -(topInset - bottomInset) / 2, width, height);
    camera.updateProjectionMatrix();
    if (!walking) orbit.resized();
    for (const fn of frameListeners) fn();
    wake(3);
  }

  // house3d: measure() / bench() turn the view: the orbit, or the walk camera while walking.
  const spinFrom = () => (walking ? walker.yaw : rig.goal.az);
  const spinTo = (deg) => {
    if (walking) walker.yaw = deg;
    else { rig.goal.az = deg; orbit.frame(); }
  };

  const world = {
    lights,
    acs,
    zoneMeshes, // house3d: for inspecting the group zones from the console

    setInsets(top, bottom) { topInset = top; bottomInset = bottom; resize(); },
    resize,

    get level() { return level.id; },

    // Shows another floor of the home (and the ones under it). house3d: walking, `how` is 'up' /
    // 'down' for the stairs (the walk camera glides there); from the floor buttons (no `how`) it
    // lands at that floor's stairs at once, never sliding through walls.
    setLevel(id, how = null) {
      const next = levelById.get(id);
      if (!next || next === level) return;
      const up = next.elevation > level.elevation;
      level = next;
      showLevel();
      if (walking) {
        walker.changedLevel(how || (up ? 'up' : 'down'), Boolean(how));
        wake(4);
        onLevel(level.id);
        return;
      }
      if (rig.focus && levelOf(rig.focus) !== level.id) rig.focus = null;
      orbit.stop();
      daylight.aimMoon(rig.az);
      orbit.frame();
      orbit.userMoved();
      wake(4);
      onLevel(level.id);
    },

    focus(next) {
      if (walking) return; // the walk camera stays where it is; the orbit view is restored on leaving
      const on = next && levelOf(next);
      if (on && on !== level.id) world.setLevel(on);
      orbit.focus(next);
      wake();
    },

    // house3d: auto-off countdowns: Map(item id -> { left, total }); items not in it show none
    setTimers(map) {
      let changed = false;
      for (const [id, unit] of lights) changed = unit.setTimer(map.get(id) || null) || changed;
      if (changed) wake(2);
    },

    // house3d: a presence sensor's live state { present, moving, distance (m), inBed }
    setPresence(id, s) {
      presence.set(id, s);
      lights.get(id)?.apply({ on: Boolean(s?.present || s?.inBed), brightness: 1, temp: 6500, color: '#7fd4ff' });
      wake(3);
    },

    // house3d: change graphics live (Display panel). Returns true if a reload is needed
    // (batch, fastShaders, lightCull: fixed when the stage is built).
    setGraphics(patch) {
      const batchWas = G.batch;
      Object.assign(G, patch);
      const newPost = 'msaa' in patch || 'fxaa' in patch || 'taa' in patch;
      if (newPost) { post.dispose(); post = makePost(); }
      if ('pixelRatio' in patch || 'motionPixelRatio' in patch || newPost) resize();
      if ('lampShadows' in patch || 'lampShadowCap' in patch || 'lightSlots' in patch || 'shadowMix' in patch) {
        budget.reassignShadows();
        for (const sh of lampShadows) sh.needsUpdate = true;
      }
      daylight.setGraphics(patch);
      budget.invalidate(); // windowLight, lightSlots: choose the lights again
      shadowFrames = 3;
      renderer.shadowMap.needsUpdate = true;
      wake(4);
      return ('batch' in patch && Boolean(patch.batch) !== Boolean(batchWas))
        || ('fastShaders' in patch && Boolean(patch.fastShaders) !== shadersAtBoot.oneTapLampShadows)
        || ('lightCull' in patch && Boolean(patch.lightCull) !== shadersAtBoot.lightCull);
    },
    get graphics() {
      return { ...G, drawnPixelRatio: Math.round(prStill() * renderScale * 100) / 100, motionScale: dynres.scale(), size: [Math.round(width), Math.round(height)], fault: glFault, warmup: { ...warmup.stats } };
    },

    // Frames per second while the camera turns for `seconds` (the stage only draws while moving).
    measure(seconds = 3) {
      return new Promise((resolve) => {
        const az0 = spinFrom();
        let frames = 0;
        const t0 = performance.now();
        const step = (now) => {
          frames++;
          spinTo(az0 + ((now - t0) / 1000) * 40);
          wake(2);
          if (now - t0 < seconds * 1000) requestAnimationFrame(step);
          else { spinTo(az0); wake(3); resolve(Math.round((frames / (now - t0)) * 10000) / 10); }
        };
        requestAnimationFrame(step);
      });
    },

    // house3d: a frame-time benchmark: orbits like measure() for `seconds` and reports the frame
    // intervals (median/p90/p99 ms), the CPU time of each draw and what one frame draws.
    bench(seconds = 4) {
      return new Promise((resolve) => {
        const az0 = spinFrom();
        const iv = [];
        let last = 0;
        benchCpu = [];
        benchDrawn = [];
        renderer.info.autoReset = false;
        const t0 = performance.now();
        const q = (a, p) => {
          const s = [...a].sort((x, y) => x - y);
          return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))] * 10) / 10 : null;
        };
        const step = (now) => {
          if (last) iv.push(now - last);
          last = now;
          spinTo(az0 + ((now - t0) / 1000) * 40);
          wake(2);
          if (now - t0 < seconds * 1000) { requestAnimationFrame(step); return; }
          const cpu = benchCpu;
          const drawnAt = benchDrawn;
          const gaps = drawnAt.slice(1).map((t, i) => t - drawnAt[i]);
          benchCpu = null;
          renderer.info.autoReset = true;
          spinTo(az0);
          wake(3);
          resolve({
            // frames actually drawn (a maxFps cap skips refreshes), and the time between them
            fps: Math.round((drawnAt.length / ((now - t0) / 1000)) * 10) / 10,
            frameMed: q(gaps, 0.5), frameP90: q(gaps, 0.9), frameP99: q(gaps, 0.99),
            maxFps: G.maxFps || 0,
            cpuMed: q(cpu, 0.5), cpuP90: q(cpu, 0.9),
            calls: benchInfo.calls, tris: benchInfo.tris, programs: renderer.info.programs?.length,
            lights: budget.shadedCount(),
            fastShaders: { ...fastShaderState },
            renderPixelRatio: Math.round(prStill() * renderScale * 100) / 100, // what the frames above were drawn at (dynamic resolution while turning)
            graphics: world.graphics,
          });
        };
        requestAnimationFrame(step);
      });
    },

    // house3d: the night look, 'soft' | 'bright' (Display sheet; prefs.js keeps it per device)
    setNightLook(name) {
      daylight.setLook(name);
      wake(3);
    },

    // house3d: Home Assistant's sun.sun ({ azimuth, elevation } in degrees), or null.
    setSun(s) {
      daylight.setSun(s);
      budget.invalidate(); // daylight on or off: choose the lights again
      renderer.shadowMap.needsUpdate = true; // the sun's map only (the lamps' maps update on request)
      wake(3);
    },

    // house3d: Home Assistant groups as rounded floor zones (faint; bright while highlighted).
    setGroups(groups) {
      for (const z of zoneMeshes.values()) { z.parent?.remove(z); z.material.map?.dispose(); z.material.dispose(); z.geometry.dispose(); }
      zoneMeshes.clear();
      for (const l of config.levels) {
        const { group, meshes } = buildZones(config, groups, l);
        floors.get(l.id).group.add(group);
        for (const [id, m] of meshes) { m.userData.goal = ZONE_IDLE; m.material.opacity = ZONE_IDLE; zoneMeshes.set(`${l.id}|${id}`, m); }
      }
      wake(3);
    },
    showGroup(id, on) {
      for (const [k, m] of zoneMeshes) if (k.endsWith(`|${id}`)) m.userData.goal = on ? 1 : ZONE_IDLE;
      wake();
    },

    // house3d: marks a fixture (the wall plate behind a dumb device) for a few seconds.
    highlight(id, seconds) {
      const unit = lights.get(id);
      if (!unit) return false;
      if (unit.cfg.level !== level.id) world.setLevel(unit.cfg.level);
      unit.highlight(seconds);
      wake();
      return true;
    },

    // house3d: the walk mode. Steps into the floor on show at (x, z), or else into the room in view
    // (the one framed, or the one at the middle of the view).
    enterWalk({ x = null, z = null } = {}) {
      if (walking) return;
      orbit.stop();
      if (x == null || z == null) {
        const parts = config.roomParts.filter((p) => p.level === level.id && (p.floor !== 'none' || p.outdoor) && !p.floorY && !p.outdoor);
        const t = rig.goal.target;
        const dist = (p) => Math.hypot(clamp(t.x, p.x, p.x + p.w) - t.x, clamp(t.z, p.z, p.z + p.d) - t.z);
        const focus = rig.focus?.kind === 'room' ? rig.focus.id : null;
        const room = (focus && parts.find((p) => p.id === focus)) || [...parts].sort((a, b) => dist(a) - dist(b))[0];
        if (!room) return;
        const part = parts.filter((p) => p.id === room.id).sort((a, b) => b.w * b.d - a.w * a.d)[0];
        x = part.x + part.w / 2;
        z = part.z + part.d / 2;
      }
      walking = {
        level: level.id, focus: rig.focus, zoom: rig.zoom, pan: rig.pan.clone(), az: rig.goal.az, el: rig.goal.el,
        fov: camera.fov, near: camera.near,
      };
      setHover(null);
      showLevel();
      walker.enter(x, z, rig.az);
      resize();
      onWalk(true);
      wake(4);
    },
    // Back to the orbit view the walk started from (its floor too).
    exitWalk() {
      if (!walking) return;
      const s = walking;
      walker.exit();
      walking = null;
      camera.fov = s.fov;
      camera.near = s.near;
      const back = level.id !== s.level;
      level = levelById.get(s.level);
      showLevel();
      rig.focus = s.focus;
      rig.zoom = s.zoom;
      rig.pan.copy(s.pan);
      rig.goal.az = s.az;
      rig.goal.el = s.el;
      resize(); // the projection window and the framing
      // pull back out of the house from where the walk was
      rig.az = s.az;
      rig.el = s.el;
      rig.target.copy(rig.goal.target);
      rig.dist = rig.goal.dist * 0.45;
      if (back) onLevel(level.id);
      onWalk(false);
      wake(4);
    },
    get walking() { return Boolean(walking); },
    // house3d: where a device is on the canvas (CSS px), for controls that float beside it.
    anchorOf(t) {
      const unit = unitOf(t);
      if (!unit) return null;
      unit.anchor(v);
      const shown = shownUnit(unit) && seesUnit(unit);
      v.project(camera);
      return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height, behind: v.z > 1,
        hidden: !shown || v.z > 1 || Math.abs(v.x) > 1.02 || Math.abs(v.y) > 1.02 };
    },
    /** house3d: `fn` runs after every frame drawn while something moves, and after a resize. Returns its remover. */
    onFrame(fn) { frameListeners.add(fn); return () => frameListeners.delete(fn); },
    // house3d: shows a curtain at `value` (0..1 open) before the position is sent.
    previewCover,

    // Back to the plan's own view (turned for a portrait screen), of whatever is in focus.
    resetView() {
      if (walking) return;
      orbit.reset();
      wake();
    },

    // Camera sweep + staggered light-up, played whenever the panel appears.
    intro() {
      syncAll({ instant: true });
      for (const unit of lights.values()) { unit.level = 0; unit.write(); }
      for (const unit of acs.values()) unit.power = 0;
      syncAll({ stagger: true });
      orbit.intro();
      wake(4);
    },

    setRunning(on) {
      running = on;
      if (on) wake(4);
      else if (raf) { cancelAnimationFrame(raf); raf = 0; }
    },

    dispose() {
      unsubscribe();
      running = false;
      disposed = true;
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', onBlur);
      gestures.dispose();
      clearFloorTap();
      frameListeners.clear();
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      post.dispose();
      roomLight.dispose();
      for (const b of batches) b.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },

    // Jump every running animation to its end state (used by tests and screenshots).
    settle(seconds = 6) {
      for (let t = 0; t < seconds; t += 0.05) {
        updateRig(0.05);
        updateWalls(0.05);
        for (const unit of lights.values()) unit.update(0.05);
        for (const unit of acs.values()) unit.update(0.05);
      }
      for (const shadow of lampShadows) shadow.needsUpdate = true;
      renderer.shadowMap.needsUpdate = true;
      draw(0);
    },
  };

  // Looking at an AC slightly from the side shows its airflow better.
  const acView = (cfg) => baseAz + (WALL_SIDE[cfg.wall] ?? 0);

  // The floor a room, a lamp or an AC is on.
  function levelOf(t) {
    if (t.kind === 'room') return config.rooms.find((r) => r.id === t.id)?.level;
    return (t.kind === 'ac' ? acs : lights).get(t.id)?.cfg.level;
  }

  syncAll({ instant: true });
  resize();
  updateRig(0, true);
  // house3d: "?record" (the tour video recorder, tools/tour): the camera rig and a forced redraw,
  // so a script can place the camera exactly each frame and capture the canvas right after drawing
  if (new URLSearchParams(location.search).has('record')) {
    window.__houseRec = {
      rig, camera, scene, THREE, rec, orbit, renderer,
      // house3d: what a tap at canvas point (x, y) would pick: [one target], the chooser's list, or []
      pickAt(x, y, type = 'touch') {
        const r = picker.resolve(x, y, type);
        return r.target ? [r.target] : r.many || [];
      },
      // shadows: redraw the shadow maps too (the moon follows the camera; lamps when they change)
      draw(dt = 0, { shadows = true, lampShadows: lamps = false } = {}) {
        if (shadows) renderer.shadowMap.needsUpdate = true;
        if (lamps) for (const s of lampShadows) s.needsUpdate = true;
        drawFrame(dt);
      },
      place(az, el, dist, target) {
        Object.assign(rig, { az, el, dist }); rig.target.set(...target);
        Object.assign(rig.goal, { az, el, dist }); rig.goal.target.set(...target);
        updateRig(0, true);
      },
    };
  }
  return world;
}

const WALL_SIDE = { north: -14, west: 14, south: 0, east: 0 };
