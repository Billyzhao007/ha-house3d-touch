// house3d: sky, sun and moon of the 3D stage (three/world.js): the sky gradient behind the model,
// the night ambience (hemisphere light + a moon that turns with the camera), the sun from Home
// Assistant's sun.sun turned to the plan by its true north, daylight through each window (a soft
// beam onto the floor in front of it) and the bounced daylight each room with windows gets
// (carried by the room light, three/roomlight.js), the glass glow, the exposure by day and night.
import * as THREE from 'three';
import { lookParams, DEFAULT_NIGHT_LOOK } from './nightlook.js';

const rad = THREE.MathUtils.degToRad;
const clamp = THREE.MathUtils.clamp;
const DAY_FILL = 0.5;

/**
 * The windows of each room with daylight behind them: Map(room id -> [{ nx, nz, area, level, mid,
 * len, sill, head }]), (nx, nz) the outward normal. A window between two rooms (an inner wall) has
 * no daylight and is left out.
 */
export function windowsByRoom(config) {
  const roomWindows = new Map();
  for (const o of config.openings) {
    if (o.type !== 'window') continue;
    const alongX = o.from[1] === o.to[1];
    const len = Math.abs(alongX ? o.to[0] - o.from[0] : o.to[1] - o.from[1]);
    const mid = [(o.from[0] + o.to[0]) / 2, (o.from[1] + o.to[1]) / 2];
    const inside = (x, z) => config.roomParts.find((r) => r.level === o.level && x > r.x && x < r.x + r.w && z > r.z && z < r.z + r.d);
    for (const sgn of [1, -1]) {
      const nx = alongX ? 0 : sgn, nz = alongX ? sgn : 0;      // try both sides of the wall
      const r = inside(mid[0] - nx * 0.15, mid[1] - nz * 0.15); // the room is behind the outward normal
      if (!r || inside(mid[0] + nx * 0.15, mid[1] + nz * 0.15)) continue; // an inner wall: no daylight
      if (!roomWindows.has(r.id)) roomWindows.set(r.id, []);
      roomWindows.get(r.id).push({ nx, nz, area: len * Math.max(0.3, (o.head ?? 2.1) - (o.sill ?? 0.85)), level: o.level,
        mid, len, sill: o.sill ?? 0.85, head: o.head ?? 2.1 });
    }
  }
  return roomWindows;
}

/**
 * The sun's direction (unit vector, y up) for HA's { azimuth, elevation } (degrees, azimuth from
 * true north, clockwise) on a plan whose up is `north` degrees clockwise from true north; and how
 * much of a day it is: `up` (sin of the elevation, 0 under the horizon), `day` (0 at the horizon,
 * 1 from 25°), `el` (radians; -1 without a sun).
 */
export function sunGeometry(sunState, north = 0) {
  const N = rad(north);
  const northDir = new THREE.Vector3(Math.sin(N), 0, -Math.cos(N));
  const eastDir = new THREE.Vector3(Math.cos(N), 0, Math.sin(N));
  const el = sunState ? rad(sunState.elevation) : -1;
  const up = Math.max(0, Math.sin(el));
  const day = Math.min(1, Math.max(0, sunState ? sunState.elevation / 25 : 0));
  const az = sunState ? rad(sunState.azimuth) : 0;
  const dir = northDir.clone().multiplyScalar(Math.cos(az)).addScaledVector(eastDir, Math.sin(az))
    .multiplyScalar(Math.cos(el)).setY(Math.sin(el)).normalize();
  return { dir, up, day, el, northDir };
}

// A soft round glow (the sun disc) or a letter on a dark disc (the north mark), as a texture.
function glowTexture(color, text = null) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  if (text) {
    g.fillStyle = 'rgba(10,14,24,.75)'; g.beginPath(); g.arc(64, 64, 46, 0, Math.PI * 2); g.fill();
    g.fillStyle = color; g.font = 'bold 64px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, 64, 68);
  } else {
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, color); grad.addColorStop(0.25, color); grad.addColorStop(1, 'rgba(255,200,120,0)');
    g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * @param {object} o
 * @param {THREE.Scene} o.scene
 * @param {THREE.WebGLRenderer} o.renderer   its tone-mapping exposure follows the day
 * @param {object} o.config
 * @param {object} o.G                        graphics settings (prefs.js gfx()): sunShadows, sunDetail, windowLight
 * @param {THREE.Vector3} o.center            the plan's centre (y 0)
 * @param {number} o.span                     the plan's larger side, metres
 * @param {string} o.background               the stage colour (the night sky)
 * @param {() => object} o.level              the floor on show
 * @param {Map} o.levelById
 * @param {{ setDaylight: Function }} o.roomLight
 * @param {THREE.Material[]} o.glass          each floor's window glass material
 * @param {(p: object) => void} [o.onLook]    the night look's values at this daylight
 *                                            (three/nightlook.js lookParams), on every change
 */
export function createDaylight({ scene, renderer, config, G, center, span, background, level, levelById, roomLight, glass, onLook = () => {} }) {
  const baseAz = config.camera.azimuth;

  // The sky behind the model (paint, from place): at night the stage colour, darkest at the top;
  // by day a soft blue that lightens towards the horizon, warm near sunset. The top stays mid-blue
  // so the header's white text over the stage keeps its contrast.
  const skyCanvas = document.createElement('canvas');
  skyCanvas.width = 1;
  skyCanvas.height = 128;
  const skyTex = new THREE.CanvasTexture(skyCanvas);
  skyTex.colorSpace = THREE.SRGBColorSpace;
  scene.background = skyTex;
  const SKY = {
    nightTop: new THREE.Color(background), nightLow: new THREE.Color(background).lerp(new THREE.Color('#1b2542'), 0.6),
    dayTop: new THREE.Color('#3f679c'), dayLow: new THREE.Color('#b9cfe6'), dusk: new THREE.Color('#e2a77c'),
  };
  const skyTop = new THREE.Color();
  const skyLow = new THREE.Color();
  function paintSky(day) {
    skyTop.copy(SKY.nightTop).lerp(SKY.dayTop, day);
    skyLow.copy(SKY.nightLow).lerp(SKY.dayLow, day).lerp(SKY.dusk, 1.6 * day * (1 - day));
    const g = skyCanvas.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 0, skyCanvas.height);
    grad.addColorStop(0, `#${skyTop.getHexString()}`);
    grad.addColorStop(1, `#${skyLow.getHexString()}`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 1, skyCanvas.height);
    skyTex.needsUpdate = true;
  }

  // Night-time ambience: enough to read the model with every lamp off.
  const sky = new THREE.HemisphereLight(0x8ea6ff, 0x0b0e17, 0.42);
  scene.add(sky);
  const moon = new THREE.DirectionalLight(0xa9c0ff, 0.6);
  // no moon shadows: the sun's hidden roof would put every room in the moon's shadow
  moon.castShadow = false;
  moon.shadow.mapSize.set(2048, 2048);
  const sc = moon.shadow.camera;
  sc.left = sc.bottom = -span * 0.85;
  sc.right = sc.top = span * 0.85;
  sc.near = 1;
  sc.far = 30;
  moon.shadow.bias = -0.0008;
  moon.shadow.normalBias = 0.04;
  moon.shadow.radius = 4;
  scene.add(moon, moon.target);

  // The sun, from Home Assistant's sun.sun, turned to the plan by its true north.
  const sun = new THREE.DirectionalLight(0xffe7c2, 0);
  sun.castShadow = Boolean(G.sunShadows); // casting by night too (shadow counts stay put; lightCull skips it)
  sun.shadow.mapSize.setScalar(G.sunDetail);
  Object.assign(sun.shadow.camera, { left: -span * 0.85, bottom: -span * 0.85, right: span * 0.85, top: span * 0.85, near: 1, far: 40 });
  sun.shadow.bias = -0.0008;
  sun.shadow.normalBias = 0.04;
  sun.shadow.radius = 3;
  scene.add(sun, sun.target);

  // Bounced daylight: rooms with windows get a soft fill, more when the sun faces their windows
  // (a cheap stand-in for global illumination; the sun's own beam only enters through glass).
  // Carried by the room light (three/roomlight.js), not by a point light per room: those
  // competed with the lamps for the light budget, so by day most rooms got none.
  const roomWindows = windowsByRoom(config);
  const fills = [...roomWindows].map(([id, wins]) => ({ id, wins, level: config.roomParts.find((r) => r.id === id).level, color: new THREE.Color() }));
  // Daylight through each window: a soft, wide, shadowless beam from the glass onto the floor in
  // front of it. Sky light always (by day); much more, and warm, when the sun faces the window.
  const windowBeams = [];
  for (const [id, wins] of roomWindows) {
    for (const w of wins) {
      const lvl = levelById.get(w.level);
      const y = lvl.elevation + (w.sill + w.head) / 2;
      const beam = new THREE.SpotLight(0xdfeaff, 0, 7, 1.05, 1, 1.6);
      beam.position.set(w.mid[0] + w.nx * 0.25, y, w.mid[1] + w.nz * 0.25);
      beam.target.position.set(w.mid[0] - w.nx * 2.4, lvl.elevation, w.mid[1] - w.nz * 2.4);
      beam.castShadow = false;
      Object.assign(beam.userData, { kind: 'day', room: id });
      beam.visible = G.windowLight; // hidden lights cost nothing in the shaders
      scene.add(beam, beam.target);
      windowBeams.push({ beam, w, level: lvl.id });
    }
  }
  const beams = new Set(windowBeams.map((b) => b.beam));

  const sunDisc = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture('#fff1c9'), transparent: true, depthWrite: false, toneMapped: false }));
  sunDisc.scale.setScalar(span * 0.08); // a sun, not a blot over the sky
  sunDisc.visible = false;
  scene.add(sunDisc);
  // an "N" on the base, on the true-north side of the model
  const northMark = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture('#ff6b5a', 'N'), transparent: true, depthWrite: false }));
  northMark.scale.setScalar(0.9);
  northMark.visible = false; // house3d: no "N" on the model
  scene.add(northMark);

  let sunState = null;
  let lookName = DEFAULT_NIGHT_LOOK; // house3d: the night look (setLook)
  const DAYLIGHT = config.daylight ?? 1; // plan-wide daylight strength
  const fillWarm = new THREE.Color('#ffe2b8');
  const skyDay = new THREE.Color('#bcd4ff');
  const beamWarm = new THREE.Color('#ffd7a0');
  const sunWarm = new THREE.Color('#fff3dc');
  const glassDay = new THREE.Color('#e6f0ff');
  const discDay = new THREE.Color('#ffffff');

  // Everything the sun lights, for the floor on show.
  function place() {
    const lv = level();
    const base = new THREE.Vector3(center.x, lv.elevation, center.z);
    const { dir, up, day, el, northDir } = sunGeometry(sunState, config.north || 0);
    const look = lookParams(lookName, day); // exposure, glow, room light, moon and sky by night
    northMark.position.copy(base).addScaledVector(northDir, span * 0.5 + 0.45).setY(lv.elevation + 0.35);
    sun.position.copy(base).addScaledVector(dir, 18);
    sun.target.position.copy(base);
    sun.intensity = up > 0 ? (0.6 + 2.6 * day) * DAYLIGHT : 0;
    // bounced daylight in rooms with windows: some from the sky always, more from sun on the glass
    for (const f of fills) {
      let skyArea = 0, direct = 0;
      for (const w of f.wins) {
        skyArea += w.area;
        direct += w.area * Math.max(0, w.nx * dir.x + w.nz * dir.z);
      }
      // glass walls (10+ m² of window) would make the fill blinding; past ~2.5 it only washes out
      // (the old fill light's intensity; DAY_FILL turns it into about the irradiance it gave its room)
      const e = up > 0 ? Math.min(2.5, day * (0.2 * skyArea + 0.8 * direct)) * DAYLIGHT * DAY_FILL : 0;
      f.color.set('#dfe9ff').lerp(fillWarm, Math.min(1, direct / Math.max(skyArea, 0.01)));
      roomLight.setDaylight(f.level, f.id, f.color, e);
    }
    sun.color.set('#ff9a52').lerp(sunWarm, day);
    moon.intensity = look.moon;
    // daylight comes in through the windows, not from everywhere — but rooms by day are bright:
    // the sky light carries the light bounced around inside, which the lights above leave out
    sky.intensity = look.sky;
    renderer.toneMappingExposure = look.exposure; // the eye's adaptation: brighter by day
    roomLight.setLook(look);
    onLook(look);
    for (const { beam, w, level: lid } of windowBeams) {
      const facing = Math.max(0, w.nx * dir.x + w.nz * dir.z) * Math.cos(el);
      beam.intensity = up > 0 && lid === lv.id ? Math.min(8, day * w.area * (2.2 + 9 * facing)) * DAYLIGHT : 0;
      beam.color.set('#dfeaff').lerp(beamWarm, Math.min(1, facing * 1.5));
    }
    for (const g of glass) {
      g.emissive.set('#3d5fae').lerp(glassDay, day);
      g.emissiveIntensity = (0.5 + 1.1 * day) * Math.min(1, DAYLIGHT + 0.2);
      g.opacity = 0.22 + 0.25 * day;
    }
    sky.color.set('#8ea6ff').lerp(skyDay, day);
    sunDisc.visible = up > 0;
    sunDisc.position.copy(base).addScaledVector(dir, span * 1.15);
    sunDisc.material.color.set('#ffb36b').lerp(discDay, day);
    // the sky brightens from civil twilight (4° under the horizon) to full day at 18°
    paintSky(sunState ? clamp((sunState.elevation + 4) / 22, 0, 1) : 0);
  }

  return {
    sun,
    /** The window beams (SpotLights): the light budget leaves them out when G.windowLight is off. */
    beams,

    /** The floor on show changed: the moon aims at it, the sun lights it. */
    showLevel() {
      const lv = level();
      moon.target.position.set(center.x, lv.elevation, center.z);
      place();
    },

    // The moon goes round with the camera, steep and from the viewer's side, so the faces we
    // look at stay readable. Its shadows catch up when the camera comes to rest.
    aimMoon(az) {
      const a = rad(baseAz);
      const x = Math.sin(a) * 3.2 + 1.5;
      const z = Math.cos(a) * 3.2 - 1.5;
      const turn = rad(az - baseAz);
      const c = Math.cos(turn);
      const s = Math.sin(turn);
      moon.position.set(center.x + x * c + z * s, level().elevation + 10, center.z + z * c - x * s);
    },

    /** Home Assistant's sun ({ azimuth, elevation } in degrees), or null (night). */
    setSun(s) {
      sunState = s && Number.isFinite(s.azimuth) && Number.isFinite(s.elevation) ? s : null;
      place();
    },

    /** The night look: 'soft' | 'bright' (three/nightlook.js). */
    setLook(name) {
      lookName = name;
      place();
    },

    /** Display settings changed (sunShadows, sunDetail). */
    setGraphics(patch) {
      if ('sunShadows' in patch) sun.castShadow = Boolean(G.sunShadows);
      if ('sunDetail' in patch) {
        sun.shadow.mapSize.setScalar(G.sunDetail);
        sun.shadow.map?.dispose();
        sun.shadow.map = null;
      }
    },
  };
}
