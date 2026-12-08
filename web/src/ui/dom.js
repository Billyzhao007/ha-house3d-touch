import { haptic } from '../bridge.js';
import { T } from './strings.js';

// Minimal hyperscript helper: h('div.class', { onclick, style, ... }, ...children)
export function h(spec, props, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (props && (props instanceof Node || typeof props !== 'object' || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k === 'vars') for (const [name, val] of Object.entries(v)) el.style.setProperty(name, val);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Calls fn at most every `ms` while it keeps being called, and once more with the last value;
 *  call.flush() sends the last value now. */
export function throttle(fn, ms = 140) {
  let last = 0;
  let timer = 0;
  let pending = null;
  const run = () => { last = performance.now(); timer = 0; const a = pending; pending = null; fn(...a); };
  const call = (...a) => {
    pending = a;
    if (timer) return;
    const wait = ms - (performance.now() - last);
    if (wait <= 0) run(); else timer = setTimeout(run, wait);
  };
  call.flush = () => { if (timer) { clearTimeout(timer); run(); } };
  return call;
}

// Horizontal slider with a gradient fill that reveals under a chunky thumb.
// `detent` is how far the value travels between two haptic ticks on a phone.
// house3d: a slider for assistive technology too (role, value text from `format`, arrow / page /
// Home / End keys); onEnd(value) when a drag or a key press is done.
export function createSlider({ min, max, step = 1, value, gradient, compact = false, labels, onInput, detent = step,
  label = null, format = (v) => String(v), onEnd = () => {} }) {
  const fill = h('div.slider-fill');
  const thumb = h('div.slider-thumb');
  const track = h('div.slider-track', {
    vars: { '--gradient': gradient }, role: 'slider', tabindex: 0, 'aria-label': label,
    'aria-valuemin': min, 'aria-valuemax': max,
  }, fill, thumb);
  const el = h(`div.slider${compact ? '.compact' : ''}`, track,
    labels ? h('div.slider-scale', { 'aria-hidden': 'true' }, h('span', labels[0]), h('span', labels[1])) : null);

  let current = value;
  let notch = Math.round(value / detent);
  const input = (next) => {
    current = next;
    paint();
    const at = Math.round(next / detent);
    if (at !== notch) { notch = at; haptic('tick'); }
    onInput(current);
  };
  const paint = () => {
    el.style.setProperty('--p', String(clamp((current - min) / (max - min), 0, 1)));
    track.setAttribute('aria-valuenow', String(current));
    track.setAttribute('aria-valuetext', format(current));
  };
  new ResizeObserver(() => el.style.setProperty('--track-w', `${track.clientWidth}px`)).observe(track);
  track.addEventListener('keydown', (ev) => {
    const big = Math.max(step, detent, (max - min) / 10);
    const d = { ArrowRight: step, ArrowUp: step, ArrowLeft: -step, ArrowDown: -step, PageUp: big, PageDown: -big }[ev.key];
    const next = ev.key === 'Home' ? min : ev.key === 'End' ? max : d != null ? clamp(current + d, min, max) : null;
    if (next == null) return;
    ev.preventDefault();
    if (next !== current) { input(next); onEnd(next); }
  });

  const fromEvent = (ev) => {
    const r = track.getBoundingClientRect();
    const size = r.height; // the thumb is square
    const p = clamp((ev.clientX - r.left - size / 2) / (r.width - size), 0, 1);
    const raw = min + p * (max - min);
    return clamp(Math.round(raw / step) * step, min, max);
  };

  track.addEventListener('pointerdown', (ev) => {
    track.setPointerCapture(ev.pointerId);
    el.classList.add('dragging');
    const next = fromEvent(ev);
    if (next !== current) input(next);
  });
  track.addEventListener('pointermove', (ev) => {
    if (!el.classList.contains('dragging')) return;
    const next = fromEvent(ev);
    if (next !== current) input(next);
  });
  const end = () => { if (!el.classList.contains('dragging')) return; el.classList.remove('dragging'); onEnd(current); };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);

  paint();
  return {
    el,
    set(v) { if (v !== current && !el.classList.contains('dragging')) { current = v; notch = Math.round(v / detent); paint(); } },
  };
}

// Popup menu anchored to an element, opening upwards (the tiles sit at the bottom of the card).
// house3d: a menu for assistive technology too: focus moves into it (arrow keys step through the
// items) and back to its button when it closes.
export function openMenu(host, anchor, items, { onClose } = {}) {
  const menu = h('div.menu', { role: 'menu' });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    menu.classList.add('closing');
    if (menu.contains(document.activeElement)) anchor?.focus?.({ preventScroll: true });
    setTimeout(() => menu.remove(), 150);
    onClose?.();
  };
  const outside = (ev) => {
    if (menu.contains(ev.target)) return;
    if (anchor.contains(ev.target)) ev.stopPropagation(); // the click that would re-open it
    close();
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') { ev.stopPropagation(); close(); return; }
    const all = [...menu.querySelectorAll('button')];
    const at = all.indexOf(document.activeElement);
    const to = ev.key === 'ArrowDown' ? (at + 1) % all.length : ev.key === 'ArrowUp' ? (at - 1 + all.length) % all.length : -1;
    if (to >= 0) { ev.preventDefault(); all[to].focus(); }
  };

  for (const item of items) {
    if (item === '-') { menu.append(h('hr', { role: 'separator' })); continue; }
    menu.append(h(`button${item.selected ? '.selected' : ''}`, {
      role: item.selected != null ? 'menuitemradio' : 'menuitem', 'aria-checked': item.selected != null ? String(Boolean(item.selected)) : null,
      onclick: () => { close(); item.action(); },
    }, h('span', item.label), item.icon));
  }

  host.append(menu);
  const hr = host.getBoundingClientRect();
  const ar = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const below = ar.top - hr.top < mh + 16;
  const left = clamp(ar.right - hr.left - mw, 10, hr.width - mw - 10);
  menu.style.left = `${left}px`;
  menu.style.top = below ? `${ar.bottom - hr.top + 8}px` : `${ar.top - hr.top - mh - 8}px`;
  const ox = clamp(((ar.left + ar.width / 2 - hr.left - left) / mw) * 100, 10, 90);
  menu.style.setProperty('--origin', `${ox}% ${below ? '0%' : '100%'}`);

  setTimeout(() => {
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onKey, true);
    menu.querySelector('button')?.focus({ preventScroll: true });
  }, 0);
  return close;
}

/* ---------- colour helpers + picker ---------- */

export function hexToHsv(hex) {
  const n = parseInt(String(hex).replace('#', ''), 16);
  if (Number.isNaN(n)) return null;
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let hue = 0;
  if (d > 0) {
    if (max === r) hue = ((g - b) / d) % 6;
    else if (max === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue = (hue * 60 + 360) % 360;
  }
  return { h: hue, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToHex(hue, s, v = 1) {
  const f = (k) => {
    const x = (k + hue / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(x, 4 - x, 1))) * 255).toString(16).padStart(2, '0');
  };
  return `#${f(5)}${f(3)}${f(1)}`;
}

// Hue runs left to right, saturation fades towards white at the bottom.
// Brightness is not part of the pad: the lamp's own brightness slider owns it.
const PAD_MIN_SAT = 0.12;

export function createColorPad({ value, onInput }) {
  const thumb = h('div.pad-thumb');
  const el = h('div.pad', { role: 'slider', tabindex: 0, 'aria-label': T.colour }, thumb);
  let dragging = false;

  const place = (x, y, hex) => {
    el.classList.remove('empty');
    thumb.style.left = `${x * 100}%`;
    thumb.style.top = `${y * 100}%`;
    thumb.style.background = hex;
  };
  const show = (hex) => {
    const c = hex && hexToHsv(hex);
    if (!c) { el.classList.add('empty'); return; }
    place(c.h / 360, clamp((1 - c.s) / (1 - PAD_MIN_SAT), 0, 1), hsvToHex(c.h, c.s, 1));
  };
  const pick = (ev) => {
    const r = el.getBoundingClientRect();
    const x = clamp((ev.clientX - r.left) / r.width, 0, 1);
    const y = clamp((ev.clientY - r.top) / r.height, 0, 1);
    const hex = hsvToHex(Math.min(359.9, x * 360), 1 - y * (1 - PAD_MIN_SAT), 1);
    place(x, y, hex);
    onInput(hex);
  };

  el.addEventListener('pointerdown', (ev) => {
    try { el.setPointerCapture(ev.pointerId); } catch { /* capture is a nicety, not a requirement */ }
    dragging = true;
    el.classList.add('dragging');
    pick(ev);
  });
  el.addEventListener('pointermove', (ev) => { if (dragging) pick(ev); });
  const end = () => { dragging = false; el.classList.remove('dragging'); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  el.addEventListener('keydown', (ev) => {
    const step = { ArrowLeft: [-0.02, 0], ArrowRight: [0.02, 0], ArrowUp: [0, -0.05], ArrowDown: [0, 0.05] }[ev.key];
    if (!step) return;
    ev.preventDefault();
    const x = clamp((parseFloat(thumb.style.left) || 0) / 100 + step[0], 0, 1);
    const y = clamp((parseFloat(thumb.style.top) || 0) / 100 + step[1], 0, 1);
    const hex = hsvToHex(Math.min(359.9, x * 360), 1 - y * (1 - PAD_MIN_SAT), 1);
    place(x, y, hex);
    onInput(hex);
  });

  show(value);
  return { el, set(hex) { if (!dragging) show(hex); } };
}

/* ---------- hold to confirm ---------- */

// house3d: a destructive "switch everything off" button that acts only on a long press
// (ms, 600 by default): while pressed a fill sweeps over the button (--hold, 0..1, styled in
// style.css), on completion a haptic fires and onConfirm runs, exactly once. Letting go early
// cancels and says why (toast(T.holdToOff) by default); sliding off the button cancels silently.
// A plain tap does nothing but the toast. Enter / Space held down works for the keyboard, and
// VoiceOver's double-tap-and-hold arrives as the same pointer events; a VoiceOver double-tap
// (a bare click) gets the toast, and aria-description says how to confirm. onTap replaces the
// toast for a tap where tapping still means something (the desktop all-on/all-off button).
export function holdToConfirm(button, onConfirm, { ms = 600, toast, onTap = () => toast(T.holdToOff), hint = T.holdToConfirmHint } = {}) {
  const raf = globalThis.requestAnimationFrame?.bind(globalThis) || ((f) => setTimeout(f, 16));
  const caf = globalThis.cancelAnimationFrame?.bind(globalThis) || clearTimeout;
  let state = 'idle'; // idle | holding | done
  let timer = 0;
  let frame = 0;
  let started = 0;
  let pid = null;
  let sawPointerAt = -Infinity; // ignore the compatibility click just after pointerup, not a later VoiceOver activation
  button.classList.add('holdable');
  button.setAttribute('aria-description', hint);
  const paint = (v) => {
    button.style.setProperty('--hold', v.toFixed(3));
    button.classList.toggle('holding', v > 0 && v < 1);
  };
  const tick = () => {
    if (state !== 'holding') return;
    paint(Math.min(0.999, (Date.now() - started) / ms));
    frame = raf(tick);
  };
  // while pressed only: the app going away (tab hidden, window blurred) cancels the hold;
  // added on press and removed on release so nothing accumulates across re-renders
  const doc = button.ownerDocument;
  function interrupt() {
    if (pid !== null) { pid = null; sawPointerAt = Date.now(); }
    cancel();
  }
  const onVis = () => { if (doc.hidden) interrupt(); };
  function start() {
    if (state === 'holding') return;
    state = 'holding';
    started = Date.now();
    paint(0.01);
    timer = setTimeout(confirm, ms);
    frame = raf(tick);
    doc.addEventListener('visibilitychange', onVis);
    doc.defaultView.addEventListener('blur', interrupt);
  }
  function unwatch() {
    doc.removeEventListener('visibilitychange', onVis);
    doc.defaultView.removeEventListener('blur', interrupt);
  }
  function cancel({ tap = false } = {}) {
    if (state !== 'holding') return;
    state = 'idle';
    clearTimeout(timer);
    caf(frame);
    paint(0);
    unwatch();
    if (tap) onTap();
  }
  function confirm() {
    state = 'done';
    caf(frame);
    paint(1);
    unwatch();
    haptic('medium');
    onConfirm();
    setTimeout(() => { if (state === 'done') { state = 'idle'; paint(0); } }, 200);
  }
  button.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || pid !== null) return;
    pid = e.pointerId;
    button.setPointerCapture?.(e.pointerId);
    start();
  });
  button.addEventListener('pointermove', (e) => {
    if (state !== 'holding' || e.pointerId !== pid) return;
    const r = button.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) cancel();
  });
  function release(e) {
    if (pid !== e.pointerId) return;
    sawPointerAt = Date.now();
    pid = null;
    cancel({ tap: e.type === 'pointerup' });
  }
  button.addEventListener('pointerup', release);
  button.addEventListener('pointercancel', release);
  button.addEventListener('lostpointercapture', release);
  button.addEventListener('blur', interrupt);
  button.addEventListener('contextmenu', (e) => e.preventDefault());
  const key = (e) => e.key === ' ' || e.key === 'Enter' || e.key === 'Spacebar';
  button.addEventListener('keydown', (e) => {
    if (!key(e)) return;
    e.preventDefault(); // no click, no scroll: the hold is the action
    if (!e.repeat) start();
  });
  button.addEventListener('keyup', (e) => {
    if (!key(e)) return;
    e.preventDefault();
    cancel({ tap: true });
  });
  // a bare click is VoiceOver's double-tap (a pointer or a key already said what happened)
  button.addEventListener('click', (e) => {
    e.preventDefault();
    if (Date.now() - sawPointerAt < 500) return;
    onTap();
  });
}
