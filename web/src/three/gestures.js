// house3d: the gesture recogniser of the 3D stage. Turns pointer, wheel and Safari gesture events
// into what the person means, and nothing more (three/world.js decides what each does):
//   down(p)                 first finger / the mouse pressed (for instant pressed feedback)
//   tap(p)                  released without moving; p.count = 2 for the second of a double tap
//   hold(p)                 pressed and held still (per device: iOS 450 ms, Android 400, mouse 550)
//   dragStart/drag/dragEnd  one finger or the left mouse button moving (p.dx/dy from the press,
//                           p.sx/sy from where the drag began, p.mx/my since the last event);
//                           dragEnd(p, velocity px/s, cancelled)
//   transformStart/transform/transformEnd
//                           two or more fingers (or the right / middle mouse button, Shift-drag):
//                           t = { x0, y0 (centroid at the start), x, y, scale, rotation (deg, clockwise) };
//                           a finger added or lifted restarts it from where things are (no jump);
//                           transformEnd(t, velocity { x, y px/s, scale ln/s, rotation deg/s })
//   twoTap(c)               two fingers tapped together
//   cancel()                a press that will be neither tap nor hold (a second finger came)
//   wheel(w)                { mode: 'pan' | 'zoom' | 'pinch', dx, dy, x, y }
//   magnify(phase, g)       a trackpad pinch / rotation in Safari: { scale, rotation, x, y }
//   hover(p | null)         a mouse moving with no button down
// Coordinates are client px. Once a second finger has touched, the press can no longer become a
// tap or a hold: gestures never toggle a device.
const ANDROID = /Android/i.test(navigator.userAgent);
const SLOP = { touch: ANDROID ? 8 : 10, pen: 6, mouse: 4 };          // px a press may wander and stay a tap
const HOLD_MS = { touch: ANDROID ? 400 : 450, pen: 450, mouse: 550 };
const DOUBLE_MS = 300;
const DOUBLE_PX = { touch: 36, pen: 24, mouse: 10 };
const TWO_TAP_MS = 280;
const TWIST_DEADBAND = 12; // degrees a pinch may twist before it starts to rotate the model
const VELOCITY_WINDOW = 90; // ms of samples a release velocity is measured over
const STALE_MS = 60;        // a finger that paused this long before lifting has no velocity

const kindOf = (ev) => (ev.pointerType === 'mouse' ? 'mouse' : ev.pointerType === 'pen' ? 'pen' : 'touch');

export function createGestures(el, h) {
  const pts = new Map(); // pointerId -> { x, y }
  let s = null;          // the current session (first press to last release)
  let lastTap = null;    // { t, x, y, count }
  let hoverRaf = 0;
  let hoverAt = null;

  const now = () => performance.now();
  const pointsOf = () => [...pts.values()];
  function centroid() {
    const p = pointsOf();
    let x = 0, y = 0;
    for (const q of p) { x += q.x; y += q.y; }
    return { x: x / p.length, y: y / p.length };
  }
  function spread(c) {
    const p = pointsOf();
    if (p.length < 2) return 1;
    let d = 0;
    for (const q of p) d += Math.hypot(q.x - c.x, q.y - c.y);
    return Math.max(8, d / p.length);
  }
  const angle = () => {
    const [a, b] = pointsOf();
    return b ? (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI : 0;
  };

  // Velocity of a sampled channel set over the last VELOCITY_WINDOW ms, per second.
  function velocity(samples, keys) {
    const out = Object.fromEntries(keys.map((k) => [k, 0]));
    if (samples.length < 2) return out;
    const last = samples[samples.length - 1];
    if (now() - last.t > STALE_MS) return out;
    let first = last;
    for (let i = samples.length - 2; i >= 0 && last.t - samples[i].t <= VELOCITY_WINDOW; i--) first = samples[i];
    const dt = (last.t - first.t) / 1000;
    if (dt < 0.008) return out;
    for (const k of keys) out[k] = (last[k] - first[k]) / dt;
    return out;
  }
  const sample = (list, v) => { list.push({ t: now(), ...v }); if (list.length > 24) list.shift(); };

  // --- transform (two or more fingers, or a mouse pan) ---
  function beginTransform() {
    const c = centroid();
    s.tf = { x0: c.x, y0: c.y, spread0: spread(c), a0: angle(), turn: 0, samples: [] };
    s.mode = 'transform';
    h.transformStart?.(transformInfo());
  }
  function transformInfo() {
    const c = centroid();
    const tf = s.tf;
    let rotation = 0;
    if (pts.size >= 2 && !s.mousePan) {
      // unwrap: the angle between the first two fingers, accumulated across ±180°
      const a = angle();
      let d = a - tf.a0 - tf.turn;
      d = ((((d + 180) % 360) + 360) % 360) - 180;
      tf.turn += d;
      // A parallel swipe reports its two pointer moves separately. Returning to the
      // original angle must undo any transient twist, not leave a deadband-sized turn.
      rotation = Math.sign(tf.turn) * Math.max(0, Math.abs(tf.turn) - TWIST_DEADBAND);
    }
    const scale = s.mousePan ? 1 : spread(c) / tf.spread0;
    return { x0: tf.x0, y0: tf.y0, x: c.x, y: c.y, scale, rotation, fingers: pts.size };
  }
  function moveTransform() {
    const t = transformInfo();
    sample(s.tf.samples, { x: t.x, y: t.y, ls: Math.log(t.scale), r: t.rotation });
    h.transform?.(t);
  }
  function endTransform(withVelocity) {
    const t = transformInfo();
    const v = withVelocity ? velocity(s.tf.samples, ['x', 'y', 'ls', 'r']) : { x: 0, y: 0, ls: 0, r: 0 };
    h.transformEnd?.(t, { x: v.x, y: v.y, scale: v.ls, rotation: v.r });
  }

  // --- one pointer ---
  function pointerInfo(ev) {
    const p = { x: ev.clientX, y: ev.clientY, type: s.type, dx: ev.clientX - s.x0, dy: ev.clientY - s.y0 };
    if (s.drag) { p.sx = ev.clientX - s.drag.x; p.sy = ev.clientY - s.drag.y; p.mx = ev.clientX - s.drag.lx; p.my = ev.clientY - s.drag.ly; }
    p.held = s.held;
    return p;
  }

  function onDown(ev) {
    if (s && s.type === 'mouse' && kindOf(ev) === 'mouse') return; // a second mouse button: ignore
    try { el.setPointerCapture(ev.pointerId); } catch { /* not an active pointer (already lifted) */ }
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY, x0: ev.clientX, y0: ev.clientY });
    if (!s) {
      const type = kindOf(ev);
      s = { type, x0: ev.clientX, y0: ev.clientY, t0: now(), mode: 'press', held: false, multi: false, drag: null, tf: null, hold: 0, twoTap: null, mousePan: false };
      if (hoverAt) { hoverAt = null; h.hover?.(null); }
      if (type === 'mouse' && (ev.button === 1 || ev.button === 2 || ev.shiftKey)) {
        s.mousePan = true;
        s.multi = true;
        beginTransform();
        return;
      }
      h.down?.({ x: ev.clientX, y: ev.clientY, type });
      s.hold = setTimeout(() => {
        if (!s || s.mode !== 'press') return;
        s.held = true;
        h.hold?.({ x: s.x0, y: s.y0, type: s.type });
      }, HOLD_MS[type]);
      return;
    }
    // another finger
    clearTimeout(s.hold);
    const wasPress = s.mode === 'press' && !s.multi;
    if (s.mode === 'press') h.cancel?.();
    else if (s.mode === 'drag') h.dragEnd?.(pointerInfo(ev), { x: 0, y: 0 }, true);
    else if (s.mode === 'transform') endTransform(false);
    if (pts.size === 2 && wasPress && now() - s.t0 < 200) s.twoTap = { t0: s.t0, ok: true };
    else if (pts.size > 2) s.twoTap = null;
    s.multi = true;
    s.drag = null;
    beginTransform();
  }

  function onMove(ev) {
    if (!s) {
      if (kindOf(ev) === 'mouse' && h.hover) {
        hoverAt = { x: ev.clientX, y: ev.clientY, type: 'mouse' };
        if (!hoverRaf) hoverRaf = requestAnimationFrame(() => { hoverRaf = 0; if (hoverAt && !s) h.hover(hoverAt); });
      }
      return;
    }
    const q = pts.get(ev.pointerId);
    if (!q) return;
    q.x = ev.clientX;
    q.y = ev.clientY;
    const slop = SLOP[s.type];
    if (s.twoTap && Math.hypot(q.x - q.x0, q.y - q.y0) > slop * 1.5) s.twoTap = null;
    if (s.mode === 'transform') { moveTransform(); return; }
    if (s.mode === 'press' || s.mode === 'rest') {
      const from = s.mode === 'rest' ? s.rest : { x: s.x0, y: s.y0 };
      if (Math.hypot(ev.clientX - from.x, ev.clientY - from.y) <= slop) return;
      clearTimeout(s.hold);
      // the drag goes on from here: the slop is not added to it, so nothing jumps
      s.drag = { x: ev.clientX, y: ev.clientY, lx: ev.clientX, ly: ev.clientY, samples: [] };
      s.mode = 'drag';
      h.dragStart?.(pointerInfo(ev));
    }
    if (s.mode === 'drag') {
      const p = pointerInfo(ev);
      sample(s.drag.samples, { x: ev.clientX, y: ev.clientY });
      h.drag?.(p);
      s.drag.lx = ev.clientX;
      s.drag.ly = ev.clientY;
    }
  }

  function onUp(ev, cancelled = false) {
    if (!s || !pts.has(ev.pointerId)) return;
    const left = pts.size - 1;
    const two = s.twoTap?.ok && !cancelled;
    // The release anchor is the final centroid of the pair, not the remaining finger.
    if (s.mode === 'transform') endTransform(left < 2 && !cancelled && !two);
    pts.delete(ev.pointerId);
    if (s.mode === 'transform') {
      if (left >= 2 || (left >= 1 && s.mousePan)) { beginTransform(); return; }
      if (left === 1) {
        // the finger left behind turns the model only once it moves on its own
        const [r] = pointsOf();
        s.mode = 'rest';
        s.rest = { x: r.x, y: r.y };
        return;
      }
      if (two && now() - s.twoTap.t0 < TWO_TAP_MS * 1.6) h.twoTap?.({ x: s.tf.x0, y: s.tf.y0, type: s.type });
    } else if (s.mode === 'rest') {
      if (left === 0 && two && now() - s.twoTap.t0 < TWO_TAP_MS * 1.6) h.twoTap?.({ x: s.tf.x0, y: s.tf.y0, type: s.type });
    } else if (s.mode === 'drag') {
      const v = cancelled ? { x: 0, y: 0 } : velocity(s.drag.samples, ['x', 'y']);
      h.dragEnd?.(pointerInfo(ev), v, cancelled);
    } else if (s.mode === 'press') {
      clearTimeout(s.hold);
      if (cancelled) h.cancel?.();
      else if (s.held) h.holdEnd?.({ x: ev.clientX, y: ev.clientY, type: s.type });
      else {
        const t = now();
        const p = { x: ev.clientX, y: ev.clientY, type: s.type, count: 1 };
        if (lastTap && lastTap.count === 1 && t - lastTap.t < DOUBLE_MS && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < DOUBLE_PX[s.type]) p.count = 2;
        lastTap = { t, x: p.x, y: p.y, count: p.count };
        s = null;
        h.tap?.(p);
        return;
      }
    }
    if (left === 0) s = null;
  }

  // --- wheel and Safari's trackpad gestures ---
  // Two fingers on a trackpad scroll (pan). A mouse wheel, which clicks by whole notches, zooms;
  // so does ⌘ / Ctrl with either, and a trackpad pinch in Chrome (Ctrl + wheel). One burst of
  // scrolling is all one or the other.
  let wheelMode = null;
  let wheelAt = 0;
  let magnifying = false;
  function onWheel(ev) {
    ev.preventDefault();
    if (magnifying) return; // Safari: the gesture events carry the pinch
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 400 : 1;
    const notch = ev.deltaMode === 1 || (ev.deltaX === 0 && ev.wheelDeltaY !== 0 && ev.wheelDeltaY % 120 === 0);
    if (ev.timeStamp - wheelAt > 160) wheelMode = notch ? 'zoom' : 'pan';
    wheelAt = ev.timeStamp;
    const mode = ev.ctrlKey || ev.metaKey ? (notch ? 'zoom' : 'pinch') : wheelMode;
    h.wheel?.({ mode, dx: ev.deltaX * unit, dy: ev.deltaY * unit, x: ev.clientX, y: ev.clientY });
  }
  const onGesture = (phase) => (ev) => {
    if (pts.size) return; // a touch pinch on iOS also fires these: the pointers have it
    ev.preventDefault();
    if (phase === 'start') magnifying = true;
    if (phase === 'end') magnifying = false;
    h.magnify?.(phase, { scale: ev.scale || 1, rotation: ev.rotation || 0, x: ev.clientX, y: ev.clientY });
  };

  // A two-finger swipe on the model must not reach the browser / app as a back gesture.
  const onTouch = (ev) => { if (ev.touches.length > 1) ev.preventDefault(); };
  const onLeave = () => { if (!s && hoverAt) { hoverAt = null; h.hover?.(null); } };
  const onContext = (ev) => ev.preventDefault();
  const listeners = [
    ['pointerdown', onDown], ['pointermove', onMove], ['pointerup', (ev) => onUp(ev)], ['pointercancel', (ev) => onUp(ev, true)],
    ['lostpointercapture', (ev) => { if (pts.has(ev.pointerId)) onUp(ev, true); }],
    ['pointerleave', onLeave], ['contextmenu', onContext],
    ['wheel', onWheel, { passive: false }],
    ['touchstart', onTouch, { passive: false }], ['touchmove', onTouch, { passive: false }],
    ['gesturestart', onGesture('start')], ['gesturechange', onGesture('change')], ['gestureend', onGesture('end')],
  ];
  for (const [type, fn, opts] of listeners) el.addEventListener(type, fn, opts);

  return {
    /** True while a finger or button is down. */
    get active() { return Boolean(s); },
    /** Forget the current press (e.g. the walk mode began under the finger). */
    reset() { if (s) clearTimeout(s.hold); s = null; pts.clear(); },
    dispose() {
      if (s) clearTimeout(s.hold);
      cancelAnimationFrame(hoverRaf);
      for (const [type, fn, opts] of listeners) el.removeEventListener(type, fn, opts);
    },
  };
}
