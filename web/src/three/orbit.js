// house3d: the orbit camera of the 3D stage (three/world.js): where it looks from (azimuth,
// elevation, distance, target), how a floor, a room or an AC is framed, and how gestures move it.
// - Direct manipulation: while a finger is down the view follows it exactly (no easing); the spot
//   under two fingers (or the trackpad pointer) stays under them through pan, pinch and twist, and
//   a one-finger turn or tilt orbits the view's target — the framed centre — in place.
// - Momentum: a flick keeps turning / panning / zooming and dies away (time constants TAU_TURN
//   for turns, TAU for pans and zooms).
// - Limits stretch: past the closest / farthest zoom, the floor's edge or the tilt limits a pull
//   meets growing resistance (rubber band) and springs back when let go.
// - Framing: the floor fills the usable viewport; a portrait screen turns the plan's default
//   azimuth by 90° when that frames the house larger (its long side along the screen's), and a
//   view nobody has moved follows the screen when it rotates or unfolds.
import * as THREE from 'three';

const rad = THREE.MathUtils.degToRad;
const clamp = THREE.MathUtils.clamp;
export const EL_MIN = 6;   // almost level with the floor
export const EL_MAX = 85;  // leave room for the soft stop without flipping over the pole
const PAN_MARGIN = 1;      // metres the view's centre may go past the edge of the floor
export const ORBIT_PER_PX = 0.45; // ~180° across a 402 CSS px phone
export const TILT_PER_PX = 0.24;  // ~330 px from floor level to overhead
const CLOSEST_VIEW = 2.8;  // metres of floor across the screen's short side at the closest zoom
const FARTHEST = 1.3;      // the farthest zoom shows the whole floor this many times smaller than fitting
const TAU_TURN = 0.20;      // turn / tilt momentum: a 1000 px/s flick keeps turning ~90°
const TAU = 0.12;           // pan / zoom momentum: a shorter glide to a stop
const BRAKE = 0.05;        // past a limit, momentum dies within this (s)
const STRETCH = { el: 4, lz: 0.45 }; // at full tilt stretch the eye is still above the floor / below the pole
const GLIDE_RATE = 5.5;    // 1/s: a reframing (room, device, reset) glides there
const SPRING_RATE = 9;     // 1/s: back inside the limits after a stretch
const PORTRAIT_GAIN = 0.9; // turn the default view only if it frames the house this much closer

// Past [lo, hi] a pull moves less the further it goes (the iOS rubber band).
function stretch(x, lo, hi, dim) {
  const band = (o) => (1 - 1 / ((o * 0.55) / dim + 1)) * dim;
  return x < lo ? lo - band(lo - x) : x > hi ? hi + band(x - hi) : x;
}
// The same direction as `az`, the fewest degrees from `from`, so a full turn is not unwound.
export const nearestAz = (az, from) => from + ((((az - from) % 360) + 540) % 360) - 180;

/**
 * @param {object} o
 * @param {THREE.PerspectiveCamera} o.camera  its projection (fov, aspect, view offset) is set by the world
 * @param {object} o.config
 * @param {() => object} o.level             the floor on show
 * @param {(focus) => { box: THREE.Box3, fill: number, az?: number, el?: number }} o.view
 *        what a focus (null = the floor) frames, and from where if it has its own angle
 * @param {() => { top: number, bottom: number, width: number, height: number }} o.viewport
 * @param {(moved: boolean) => void} o.onView  whether the camera is away from its default view
 */
export function createOrbit({ camera, config, level, view, viewport, onView }) {
  const baseAz = config.camera.azimuth;
  const baseEl = config.camera.elevation;
  const center = new THREE.Vector3((config.bounds.minX + config.bounds.maxX) / 2, 0, (config.bounds.minZ + config.bounds.maxZ) / 2);
  let defaultAz = baseAz; // the plan's azimuth, or turned 90° for a portrait screen (chooseAz)

  const rig = {
    az: baseAz, el: baseEl, dist: 30, target: center.clone(),
    goal: { az: baseAz, el: baseEl, dist: 30, target: center.clone() },
    zoom: 1, focus: null,
    pan: new THREE.Vector3(), // the view's centre, moved off what it is framing
    framed: center.clone(),   // the centre of what it is framing
  };
  // Where the person has put the camera: a room is framed from this angle, and leaving a room
  // or a device goes back to this whole view.
  const home = { az: baseAz, el: baseEl, zoom: 1, pan: new THREE.Vector3() };
  const lim = { zMin: 0.3, zMax: 1.3, x0: 0, x1: 0, z0: 0, z1: 0 };
  let loose = false;  // a gesture or momentum: limits stretch instead of stopping
  let held = false;   // a finger / button / trackpad pinch drives the view: it follows exactly
  let easeUntil = 0;  // wheel steps glide at easeRate until then
  let easeRate = 0;
  let springing = false;
  let grab = null;    // the view when the current gesture began, and its raw (unstretched) values
  let coast = null;   // momentum after a flick
  let viewMoved = false;
  let px = 0;         // on-screen movement of the last frame (CSS px), for dynamic resolution

  const v = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  function basis(az, el) {
    const a = rad(az);
    const e = rad(el);
    fwd.set(-Math.sin(a) * Math.cos(e), -Math.sin(e), -Math.cos(a) * Math.cos(e));
    right.set(Math.cos(a), 0, -Math.sin(a));
    up.crossVectors(right, fwd);
  }

  // Smallest distance at which `box` fits the usable part of the viewport.
  function fitDistance(box, az, el, fill) {
    basis(az, el);
    const { top, bottom, height } = viewport();
    const c = box.getCenter(new THREE.Vector3());
    const usableH = Math.max(0.3, (height - top - bottom) / height);
    const tanV = Math.tan(rad(camera.fov / 2)) * fill * usableH;
    const tanH = Math.tan(rad(camera.fov / 2)) * camera.aspect * fill;
    let dist = 0;
    for (let i = 0; i < 8; i++) {
      v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(c);
      const depth = v.dot(fwd);
      dist = Math.max(dist, Math.abs(v.dot(right)) / tanH - depth, Math.abs(v.dot(up)) / tanV - depth);
    }
    return { dist, center: c };
  }

  // The default azimuth for this screen: the plan's, unless turning the view (by up to 100°, in 5°
  // steps) shows the whole house clearly larger, as on a portrait phone, where looking along the
  // plan's long side puts it up the screen. Near-ties go to the angle closest to the plan's.
  function chooseAz() {
    const b = config.bounds;
    const box = new THREE.Box3(new THREE.Vector3(b.minX, 0, b.minZ), new THREE.Vector3(b.maxX, 3, b.maxZ));
    const fit = (az) => fitDistance(box, az, baseEl, 0.96).dist;
    const options = [];
    for (let k = -20; k <= 20; k++) options.push({ az: baseAz + k * 5, d: fit(baseAz + k * 5) });
    const least = Math.min(...options.map((o) => o.d));
    if (least > options[20].d * PORTRAIT_GAIN) return baseAz;
    return options.filter((o) => o.d <= least * 1.04).sort((p, q) => Math.abs(p.az - baseAz) - Math.abs(q.az - baseAz))[0].az;
  }

  // A gesture supplies a distance so turning does not refit (and resize) the house.
  function frame(distance = null, boundPan = true) {
    const lv = level();
    const f = view(rig.focus);
    const { dist: fit, center: c } = fitDistance(f.box, rig.goal.az, rig.goal.el, f.fill);
    const floor = rig.focus ? view(null) : null;
    const whole = floor ? fitDistance(floor.box, rig.goal.az, rig.goal.el, floor.fill).dist : fit;
    const tan = Math.tan(rad(camera.fov / 2));
    const closest = CLOSEST_VIEW / (2 * tan * Math.min(1, camera.aspect));
    // the closest and farthest the camera may be, in metres (and as zoom factors of this framing)
    lim.dMin = Math.min(fit, closest);
    lim.dMax = Math.max(fit, whole * FARTHEST);
    lim.zMin = lim.dMin / fit;
    lim.zMax = lim.dMax / fit;
    if (distance != null) rig.zoom = distance / fit;
    if (!loose) rig.zoom = clamp(rig.zoom, lim.zMin, lim.zMax);
    rig.goal.dist = fit * rig.zoom;
    rig.framed.copy(c);
    const b = lv.bounds;
    lim.x0 = b.minX - PAN_MARGIN; lim.x1 = b.maxX + PAN_MARGIN;
    lim.z0 = b.minZ - PAN_MARGIN; lim.z1 = b.maxZ + PAN_MARGIN;
    rig.goal.target.copy(c).add(rig.pan);
    if (!loose && boundPan) {
      rig.goal.target.x = clamp(rig.goal.target.x, lim.x0, lim.x1);
      rig.goal.target.z = clamp(rig.goal.target.z, lim.z0, lim.z1);
      rig.pan.subVectors(rig.goal.target, c);
    }
    if (!loose) rig.goal.el = clamp(rig.goal.el, EL_MIN, EL_MAX);
  }
  const distOf = (ld) => Math.exp(stretch(ld, Math.log(lim.dMin), Math.log(lim.dMax), STRETCH.lz));

  // The camera at the goal pose (two-finger gestures look through it).
  const eye = new THREE.PerspectiveCamera();
  const ndc = new THREE.Vector3();
  // The floor under canvas point (sx, sy), or null near or above the horizon.
  function floorAt(sx, sy, out = new THREE.Vector3()) {
    const g = rig.goal;
    basis(g.az, g.el);
    eye.position.copy(g.target).addScaledVector(fwd, -g.dist);
    eye.up.set(0, 1, 0);
    eye.lookAt(g.target);
    eye.updateMatrixWorld();
    const { width, height } = viewport();
    ndc.set((sx / width) * 2 - 1, -(sy / height) * 2 + 1, 0.5).applyMatrix4(camera.projectionMatrixInverse).applyMatrix4(eye.matrixWorld);
    const dir = ndc.sub(eye.position).normalize();
    if (dir.y > -0.03) return null;
    const t = (level().elevation - eye.position.y) / dir.y;
    return out.copy(eye.position).addScaledVector(dir, t);
  }
  // Moves the view so that world `spot` is under canvas point (sx, sy). Returns the raw pan.
  const tmp = new THREE.Vector3();
  function panFor(spot, sx, sy, base, distance = null) {
    rig.pan.copy(base);
    frame(distance);
    const p = floorAt(sx, sy, tmp);
    return p ? base.clone().set(base.x + spot.x - p.x, base.y, base.z + spot.z - p.z) : base.clone();
  }
  // Shows a raw pan, stretched past the floor's edges.
  function showPan(raw) {
    const dim = 0.5 + rig.goal.dist * 0.04;
    rig.pan.set(stretch(rig.framed.x + raw.x, lim.x0, lim.x1, dim) - rig.framed.x, raw.y, stretch(rig.framed.z + raw.z, lim.z0, lim.z1, dim) - rig.framed.z);
    rig.goal.target.copy(rig.framed).add(rig.pan);
  }

  // Tells the page whether the camera is somewhere it can be sent back from.
  function reportView() {
    const off = Math.abs(nearestAz(rig.goal.az, defaultAz) - defaultAz) > 1 || Math.abs(rig.goal.el - baseEl) > 1
      || Math.abs(rig.zoom - 1) > 0.01 || rig.pan.lengthSq() > 0.01;
    if (off !== viewMoved) { viewMoved = off; onView(off); }
  }
  // The person moved the camera: remember it, so it is still there after a room or a device.
  function userMoved() {
    if (rig.focus?.kind !== 'ac') { home.az = rig.goal.az; home.el = clamp(rig.goal.el, EL_MIN, EL_MAX); }
    if (!rig.focus) { home.zoom = clamp(rig.zoom, lim.zMin, lim.zMax); home.pan.copy(rig.pan).setY(0); }
    reportView();
  }
  // Back inside the limits (they spring back), the gesture over.
  function settle() {
    const stretched = loose;
    loose = false;
    held = false;
    // Re-targeting along the sightline isn't a pan. A re-targeted pivot at a pan
    // limit must not slide back into bounds on release; only a stretched pan springs.
    const boundPan = grab ? grab.sx != null : coast?.kind !== 'orbit';
    coast = null;
    grab = null;
    // A clamped re-target (grab) may leave the pivot off the framed height; it eases back now.
    rig.pan.y = 0;
    frame(null, boundPan);
    if (stretched) springing = true;
    userMoved();
  }

  function stepCoast(dt) {
    const c = coast;
    const decay = (tau) => Math.exp(-dt / tau);
    rig.goal.az += c.vaz * dt;
    c.vaz *= decay(TAU_TURN);
    if (c.kind === 'orbit') {
      c.el += c.vel * dt;
      c.vel *= decay(c.el < EL_MIN || c.el > EL_MAX ? BRAKE : TAU_TURN);
      rig.goal.el = stretch(c.el, EL_MIN, EL_MAX, STRETCH.el);
      frame(c.dist);
    } else {
      c.ld += c.vlz * dt;
      const zOut = c.ld < Math.log(lim.dMin) || c.ld > Math.log(lim.dMax);
      c.vlz *= decay(zOut ? BRAKE : TAU);
      c.anchor.x += c.vpan.x * dt;
      c.anchor.z += c.vpan.z * dt;
      const t = rig.framed.clone().add(c.pan);
      const pOut = t.x < lim.x0 || t.x > lim.x1 || t.z < lim.z0 || t.z > lim.z1;
      c.vpan.multiplyScalar(decay(pOut ? BRAKE : TAU));
      c.pan = panFor(c.anchor, c.sx, c.sy, c.pan, distOf(c.ld));
      showPan(c.pan);
    }
    const still = Math.abs(c.vaz) < 2 && Math.abs(c.vel || 0) < 2 && Math.abs(c.vlz || 0) < 0.02 && (!c.vpan || c.vpan.length() < 0.03);
    if (still) settle();
    else userMoved();
  }

  const orbit = {
    rig,
    home,
    get defaultAz() { return defaultAz; },
    get baseEl() { return baseEl; },
    get held() { return held; },
    get coasting() { return Boolean(coast); },
    get px() { return px; },
    frame,
    reportView,
    userMoved,

    /** The canvas or its insets changed (the world has set the camera's projection). */
    resized() {
      const az = chooseAz();
      if (az !== defaultAz) {
        // A view nobody has moved follows the screen (a phone turned, a foldable unfolded); one
        // that was moved stays where it is: the same spot in the middle, the same relative zoom.
        const untouched = !viewMoved && home.az === nearestAz(defaultAz, home.az);
        defaultAz = az;
        if (untouched) {
          home.az = nearestAz(az, home.az);
          if (rig.focus?.kind !== 'ac') rig.goal.az = nearestAz(az, rig.goal.az);
        }
      }
      frame();
      reportView();
    },

    // --- gestures (sx, sy: canvas px) ---
    /** A gesture begins: momentum stops, the view follows the fingers from here. */
    grab(sx = null, sy = null) {
      coast = null;
      springing = false;
      loose = true;
      held = true;
      if (sx == null) {
        // world centres the optical axis between header and dock. Re-target along that axis,
        // from the *displayed* target to the framed centre's height, even if a room/zoom glide
        // is mid-flight; growing the radius by the same distance leaves the eye and picture
        // unchanged. The clamps keep the pivot inside the pan limits and the distance inside
        // the zoom limits; a clamped pivot stays off the framed height (the pan keeps its y, so
        // the picture does not jump) until settle() eases it back.
        rig.goal.az = rig.az;
        rig.goal.el = rig.el;
        basis(rig.az, rig.el);
        const reach = (lo, hi, p, d) => (d > 1e-6 ? (hi - p) / d : d < -1e-6 ? (lo - p) / d : Infinity);
        const back = (lo, hi, p, d) => (d > 1e-6 ? (lo - p) / d : d < -1e-6 ? (hi - p) / d : -Infinity);
        let along = (rig.framed.y - rig.target.y) / fwd.y;
        along = clamp(along,
          Math.max(back(lim.x0, lim.x1, rig.target.x, fwd.x), back(lim.z0, lim.z1, rig.target.z, fwd.z)),
          Math.min(reach(lim.x0, lim.x1, rig.target.x, fwd.x), reach(lim.z0, lim.z1, rig.target.z, fwd.z)));
        along = clamp(along, lim.dMin - rig.dist, Math.max(0, lim.dMax - rig.dist));
        rig.target.addScaledVector(fwd, along);
        rig.dist += along;
        rig.pan.subVectors(rig.target, rig.framed);
        frame(rig.dist);
      }
      grab = { az: rig.goal.az, el: rig.goal.el, ld: Math.log(rig.goal.dist), dist: rig.goal.dist, pan: rig.pan.clone(), spot: null, sx, sy };
      grab.rawEl = grab.el;
      grab.rawLd = grab.ld;
      grab.rawPan = grab.pan.clone();
      if (sx != null) grab.spot = floorAt(sx, sy);
    },
    /** One finger: turn (sx) and tilt (sy) by px dragged since the grab, about the view's target. */
    orbitBy(dx, dy) {
      if (!grab) orbit.grab();
      rig.goal.az = grab.az - dx * ORBIT_PER_PX;
      grab.rawEl = grab.el + dy * TILT_PER_PX;
      rig.goal.el = stretch(grab.rawEl, EL_MIN, EL_MAX, STRETCH.el);
      frame(grab.dist);
      userMoved();
    },
    /** Two fingers: the spot under the grab point stays under (sx, sy); scale / rotation since the grab. */
    transform(sx, sy, scale, rotation) {
      if (!grab) orbit.grab(sx, sy);
      rig.goal.az = grab.az + rotation;
      grab.rawLd = grab.ld - Math.log(scale);
      const distance = distOf(grab.rawLd);
      if (grab.spot) {
        grab.rawPan = panFor(grab.spot, sx, sy, grab.pan, distance);
        showPan(grab.rawPan);
      } else frame(distance);
      userMoved();
    },
    /** Let go: what is moving keeps moving for a moment (velocities: deg/s, ln zoom/s, canvas px/s). */
    release({ az = 0, el = 0, lz = 0, vx = 0, vy = 0, sx = null, sy = null } = {}) {
      if (!grab) { settle(); return; }
      const fast = Math.abs(az) > 12 || Math.abs(el) > 12 || Math.abs(lz) > 0.25 || Math.hypot(vx, vy) > 60;
      if (!fast) { settle(); return; }
      held = false;
      if (grab.spot == null || sx == null) {
        coast = { kind: 'orbit', vaz: clamp(az, -600, 600), vel: clamp(el, -400, 400), el: grab.rawEl, dist: grab.dist };
      } else {
        const h = 0.05;
        const s0 = floorAt(sx, sy);
        const s1 = floorAt(sx - clamp(vx, -5000, 5000) * h, sy - clamp(vy, -5000, 5000) * h);
        const vpan = s0 && s1 ? s1.sub(s0).multiplyScalar(1 / h).setY(0) : new THREE.Vector3();
        coast = { kind: 'transform', vaz: clamp(az, -360, 360), vlz: clamp(lz, -4, 4), ld: grab.rawLd, pan: grab.rawPan,
          anchor: s0 || rig.goal.target.clone(), vpan, sx, sy };
      }
      grab = null;
    },
    /** Stop any momentum (a tap, the walk mode). */
    stop() { if (coast || grab) settle(); },

    /** Trackpad scroll: the model moves with the fingers. */
    panBy(sx, sy, dx, dy) {
      if (coast) settle();
      const a = floorAt(sx, sy);
      const b = floorAt(sx + dx, sy + dy);
      if (!a || !b) return;
      rig.pan.x += b.x - a.x;
      rig.pan.z += b.z - a.z;
      frame();
      easeUntil = performance.now() + 160;
      easeRate = 30;
      userMoved();
    },
    /** Zoom by `factor` (> 1 = out) about canvas point (sx, sy). rate: how quickly it glides there. */
    zoomAt(factor, sx, sy, rate = 30) {
      if (coast) settle();
      const spot = floorAt(sx, sy);
      rig.zoom = clamp(rig.zoom * factor, lim.zMin, lim.zMax);
      frame();
      if (spot) { rig.pan.copy(panFor(spot, sx, sy, rig.pan)); frame(); }
      easeUntil = performance.now() + 220;
      easeRate = rate;
      userMoved();
    },

    // --- framing ---
    focus(next) {
      coast = null; grab = null; loose = false; held = false;
      rig.focus = next;
      rig.zoom = next ? 1 : home.zoom;
      if (next) rig.pan.set(0, 0, 0);
      else rig.pan.copy(home.pan);
      const f = view(next);
      rig.goal.az = nearestAz(f.az ?? home.az, rig.goal.az);
      rig.goal.el = f.el ?? home.el;
      frame();
      reportView();
    },
    /** Back to the default view, of whatever is in focus. */
    reset() {
      coast = null; grab = null; loose = false; held = false;
      home.az = defaultAz; home.el = baseEl; home.zoom = 1; home.pan.set(0, 0, 0);
      rig.zoom = 1;
      rig.pan.set(0, 0, 0);
      const f = view(rig.focus);
      rig.goal.az = nearestAz(f.az ?? defaultAz, rig.goal.az);
      rig.goal.el = f.el ?? baseEl;
      frame();
      reportView();
    },
    /** The camera sweep the panel plays when it appears. */
    intro() {
      frame();
      rig.az = rig.goal.az - 16;
      rig.el = rig.goal.el + 9;
      rig.dist = rig.goal.dist * 1.28;
      rig.target.copy(rig.goal.target);
    },

    /** Moves the camera towards its goal. Returns true while it moves. */
    update(dt, instant = false) {
      if (coast) stepCoast(dt);
      const g = rig.goal;
      const rate = instant || held || coast ? Infinity
        : performance.now() < easeUntil ? easeRate : springing ? SPRING_RATE : GLIDE_RATE;
      const k = rate === Infinity ? 1 : 1 - Math.exp(-dt * rate);
      const delta = Math.abs(g.az - rig.az) + Math.abs(g.el - rig.el) + Math.abs(g.dist - rig.dist) * 2
        + rig.target.distanceTo(g.target) * 4;
      // how far the model moves on screen this frame, in CSS pixels (turn + tilt of a point half
      // the model's span from the centre, zoom, pan)
      const { height } = viewport();
      const focal = height / (2 * Math.tan(rad(camera.fov) / 2));
      const span = Math.max(config.bounds.maxX - config.bounds.minX, config.bounds.maxZ - config.bounds.minZ);
      const half = span * 0.5;
      px = (rad(Math.abs(g.az - rig.az) + Math.abs(g.el - rig.el)) * k * half / rig.dist
        + (Math.abs(g.dist - rig.dist) * k / rig.dist) * (half / rig.dist)
        + (rig.target.distanceTo(g.target) * k) / rig.dist) * focal;
      rig.az += (g.az - rig.az) * k;
      rig.el += (g.el - rig.el) * k;
      rig.dist += (g.dist - rig.dist) * k;
      rig.target.lerp(g.target, k);
      if (delta < 0.002) springing = false;
      basis(rig.az, rig.el);
      camera.position.copy(rig.target).addScaledVector(fwd, -rig.dist);
      camera.up.set(0, 1, 0);
      camera.lookAt(rig.target);
      return delta > 0.002 || Boolean(coast);
    },
  };
  return orbit;
}
