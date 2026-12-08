// house3d: small controls that float beside a device in the 3D view (a long press on a lamp or a
// curtain, a tap on an AC): on / off, brightness and colour temperature as vertical pills (drag
// up or down, or tap a height; arrow keys with a keyboard or a screen reader's swipe), a curtain's
// position, an AC's power, mode and target. They follow the device while the camera moves; a tap
// anywhere else closes them; "more" opens the full sheet. The head says what the device is doing
// with the last command: sending, not done, offline (store.status).
import { h, clamp, throttle } from './dom.js';
import { icon } from './icons.js';
import { haptic } from '../bridge.js';
import { MODE_COLORS } from '../three/ac.js';
import { T } from './strings.js';

const DIM_GRADIENT = 'linear-gradient(0deg, #6b5a3e 0%, #d8b77e 45%, #ffe2b0 100%)';
const KELVIN_GRADIENT = 'linear-gradient(0deg, #ff9438 0%, #ffbd7a 30%, #ffe2c2 62%, #dfe9ff 100%)';
const COVER_GRADIENT = 'linear-gradient(0deg, #5d6a86 0%, #a9c2e8 100%)';
const MINI_MODES = ['cool', 'heat', 'fan'];
const T_MIN = 2200;
const T_MAX = 6500;

export const isCover = (cfg) => cfg?.type === 'curtain' || cfg?.type === 'skylight';

/** Where a curtain or skylight shade is (0 closed .. 1 open), as the model shows it. */
export function coverPos(cfg, s) {
  if (Number.isFinite(s.pos)) return s.pos;
  return s.on ? (cfg.capabilities.includes('brightness') ? s.brightness : 1) : 0;
}

/** The store patch that sends a curtain to `v` (0..1 open). One that only opens and closes goes the nearer way. */
export function coverPatch(cfg, v) {
  if (!cfg.capabilities.includes('brightness')) return { on: v >= 0.5 };
  if (cfg.kind === 'dayNight') {
    // its "on" is open past the private position; pos is where it really is (0 = all sheer)
    const c = cfg.closedAt ?? 0.05;
    return { on: v > c + 0.005, brightness: Math.max(0.01, v), pos: v };
  }
  return v <= 0.01 ? { on: false } : { on: true, brightness: v };
}

/** Where "closed" is for a curtain: a day-night shade's private position, else 0. */
export const coverClosed = (cfg) => (cfg.kind === 'dayNight' && cfg.capabilities.includes('brightness') ? cfg.closedAt ?? 0.05 : 0);

/** Sends a curtain to `v` (0..1 open). */
export function setCover(store, cfg, v) { store.setLight(cfg.id, coverPatch(cfg, v)); }

/** A tap on a curtain: open it, or close it (a day-night shade to its private position). */
export function toggleCover(store, cfg) {
  const now = coverPos(cfg, store.state.lights[cfg.id]);
  if (!cfg.capabilities.includes('brightness')) { store.toggleLight(cfg.id); return; }
  const c = coverClosed(cfg);
  setCover(store, cfg, now > c + 0.01 ? c : 1);
}

/** The words for a device's command status (store.status), or ''. */
export const statusWord = (st) => (st === 'pending' ? T.pending : st === 'failed' ? T.failed : st === 'offline' ? T.offline : '');

export function createMini({ host, canvas, world, store, onMore, onPower, onAcPower }) {
  const el = h('div.mini.hidden', { role: 'dialog', tabindex: -1 });
  const pin = h('div.mini-pin.hidden', { 'aria-hidden': 'true' });
  host.append(pin, el);
  let target = null;
  let view = null;
  let dragging = false;
  let consumedAt = 0;
  let returnFocus = null;

  // A vertical pill: drag up / down from where it is, or tap a height. A slider for assistive
  // technology: arrow keys / page keys / Home / End (VoiceOver: swipe up / down) step it.
  function pill({ label, gradient, value, format, onInput, onCommit, step = 0.05 }) {
    const fill = h('div.mini-fill');
    const text = h('div.mini-val', { 'aria-hidden': 'true' });
    const node = h('div.mini-pill', {
      vars: { '--g': gradient }, role: 'slider', tabindex: 0, 'aria-label': label,
      'aria-orientation': 'vertical', 'aria-valuemin': 0, 'aria-valuemax': 100,
    }, fill, text);
    let v = value;
    let start = null;
    const paint = () => {
      node.style.setProperty('--v', String(v));
      const shown = format(v);
      text.textContent = shown;
      node.setAttribute('aria-valuenow', String(Math.round(v * 100)));
      node.setAttribute('aria-valuetext', shown);
    };
    // one finger at a time: a second finger on the pill is ignored
    node.addEventListener('pointerdown', (ev) => {
      if (start) return;
      node.setPointerCapture(ev.pointerId);
      start = { id: ev.pointerId, y: ev.clientY, v, moved: false };
      dragging = true;
      node.classList.add('dragging');
    });
    node.addEventListener('pointermove', (ev) => {
      if (!start || ev.pointerId !== start.id) return;
      if (Math.abs(ev.clientY - start.y) > 4) start.moved = true;
      if (!start.moved) return;
      v = clamp(start.v - (ev.clientY - start.y) / node.clientHeight, 0, 1);
      paint();
      onInput(v);
    });
    const end = (ev, cancel = false) => {
      if (!start || ev.pointerId !== start.id) return;
      if (!start.moved && !cancel) {
        const r = node.getBoundingClientRect();
        v = clamp(1 - (ev.clientY - r.top) / r.height, 0, 1);
        paint();
        haptic('tick');
      }
      start = null;
      dragging = false;
      node.classList.remove('dragging');
      if (!cancel) onCommit(v);
    };
    node.addEventListener('pointerup', (ev) => end(ev));
    node.addEventListener('pointercancel', (ev) => end(ev, true));
    node.addEventListener('lostpointercapture', (ev) => end(ev, true));
    node.addEventListener('keydown', (ev) => {
      const d = { ArrowUp: step, ArrowRight: step, ArrowDown: -step, ArrowLeft: -step, PageUp: 0.25, PageDown: -0.25 }[ev.key];
      const to = ev.key === 'Home' ? 0 : ev.key === 'End' ? 1 : d != null ? clamp(v + d, 0, 1) : null;
      if (to == null) return;
      ev.preventDefault();
      v = to;
      paint();
      onCommit(v);
    });
    paint();
    return { el: h('div.mini-col', node, h('div.mini-label', { 'aria-hidden': 'true' }, label)), set(x) { if (!start) { v = x; paint(); } } };
  }

  // The head: the device's name, its state, and its command status (sending / not done / offline).
  function head(id, name) {
    const sub = h('div.mini-sub');
    const flag = h('div.mini-status', { role: 'status', 'aria-live': 'polite' });
    return {
      el: h('div.mini-head', h('div.mini-name', { id: 'mini-name' }, name), sub, flag),
      sub,
      status() {
        const st = store.status(id);
        flag.textContent = statusWord(st);
        flag.className = `mini-status${st ? ` ${st}` : ''}`;
        el.classList.toggle('pending', st === 'pending');
        el.classList.toggle('failed', st === 'failed' || st === 'offline');
      },
    };
  }
  const roundBtn = (name, label, onclick, extra = '') => h(`button.mini-btn${extra}`, { 'aria-label': label, title: label, onclick }, icon(name, 18, 2));

  function lampView(id) {
    const cfg = store.lightCfg.get(id);
    const s = () => store.state.lights[id];
    const caps = cfg.capabilities;
    const top = head(id, cfg.name);
    const power = roundBtn('power', T.power, () => onPower(id), '.power');
    const pills = [];
    let bright = null;
    let temp = null;
    if (caps.includes('brightness')) {
      const send = throttle((v) => store.setLight(id, v < 0.02 ? { on: false } : { on: true, brightness: Math.max(0.05, v) }));
      bright = pill({
        label: T.brightness, gradient: DIM_GRADIENT, value: s().on ? s().brightness : 0,
        format: (v) => (v < 0.02 ? T.off : `${Math.round(Math.max(0.05, v) * 100)}%`),
        onInput: send, onCommit: (v) => { send(v); send.flush(); },
      });
      pills.push(bright.el);
    }
    if (caps.includes('temp')) {
      const k = (t) => (t - T_MIN) / (T_MAX - T_MIN);
      const kelvin = (v) => Math.round((T_MIN + v * (T_MAX - T_MIN)) / 100) * 100;
      const send = throttle((v) => store.setLight(id, { on: true, temp: kelvin(v) }));
      temp = pill({
        label: T.colourTemp, gradient: KELVIN_GRADIENT, value: k(s().temp ?? 3000), format: (v) => `${kelvin(v)}K`,
        onInput: send, onCommit: (v) => { send(v); send.flush(); },
      });
      temp.k = k;
      pills.push(temp.el);
    }
    const nodes = [top.el];
    if (pills.length) nodes.push(h('div.mini-pills', pills));
    nodes.push(h('div.mini-foot', power, roundBtn('sliders', T.more, () => onMore({ kind: 'light', id }))));
    return {
      nodes,
      status: top.status,
      update() {
        const l = s();
        power.classList.toggle('on', l.on);
        power.setAttribute('aria-pressed', String(l.on));
        top.sub.textContent = !l.on ? T.offState : caps.includes('brightness') ? T.onPct(l.brightness) : T.onState;
        bright?.set(l.on ? l.brightness : 0);
        if (temp && !l.color) temp.set(temp.k(l.temp));
      },
    };
  }

  function coverView(id) {
    const cfg = store.lightCfg.get(id);
    const s = () => store.state.lights[id];
    const positional = cfg.capabilities.includes('brightness');
    const top = head(id, cfg.name);
    const word = (v) => (v <= 0.01 ? T.coverClosed : v >= 0.99 ? T.coverOpen : T.coverPct(v));
    let pos = null;
    if (positional) {
      pos = pill({
        label: cfg.type === 'skylight' ? T.shade : T.coverPos, gradient: COVER_GRADIENT, value: coverPos(cfg, s()), format: (v) => `${Math.round(v * 100)}%`,
        onInput: (v) => { world.previewCover(id, v); top.sub.textContent = word(v); },
        onCommit: (v) => setCover(store, cfg, v),
        step: 0.1,
      });
    }
    const chip = (label, v) => h('button.mini-chip', { onclick: () => { haptic('light'); world.previewCover(id, v); setCover(store, cfg, v); } }, label);
    const chips = cfg.kind === 'dayNight' && positional
      ? [chip(T.coverFull, 1), chip(T.coverPrivate, cfg.closedAt ?? 0.05), chip(T.coverSheer, 0)]
      : [chip(T.open, 1), chip(T.shut, 0)];
    const nodes = [top.el];
    if (pos) nodes.push(h('div.mini-pills', pos.el));
    nodes.push(h('div.mini-chips', chips));
    nodes.push(h('div.mini-foot', roundBtn('sliders', T.more, () => onMore({ kind: 'light', id }))));
    if (!positional) nodes.push(h('div.mini-note', T.coverOnlyOpenClose));
    return {
      nodes,
      status: top.status,
      update() {
        const v = coverPos(cfg, s());
        top.sub.textContent = word(v);
        pos?.set(v);
      },
      preview(v) { pos?.set(v); top.sub.textContent = word(v); },
    };
  }

  function acView(id) {
    const cfg = store.acCfg.get(id);
    const s = () => store.state.acs[id];
    const top = head(id, cfg.name);
    const power = roundBtn('power', T.power, () => onAcPower(id), '.power');
    const modes = MINI_MODES.filter((m) => store.acFeatures(id).modes.includes(m));
    const modeBtns = modes.map((m) => h('button.mini-mode', {
      'aria-label': T.mode[m], vars: { '--mc': MODE_COLORS[m] },
      onclick: () => { haptic('light'); store.setAC(id, { on: true, mode: m }); },
    }, icon(m, 16, 2), h('span', { 'aria-hidden': 'true' }, T.mode[m])));
    const value = h('div.mini-temp-val', { role: 'status' });
    const step = (d) => () => { haptic('tick'); store.setAC(id, { on: true, target: s().target + d }); };
    const nodes = [
      top.el,
      modeBtns.length > 1 ? h('div.mini-modes', { role: 'group', 'aria-label': T.modeLabel }, modeBtns) : null,
      h('div.mini-temp', roundBtn('minus', T.cooler, step(-1)), value, roundBtn('plus', T.warmer, step(1))),
      h('div.mini-foot', power, roundBtn('sliders', T.more, () => onMore({ kind: 'ac', id }))),
    ];
    return {
      nodes,
      status: top.status,
      update() {
        const a = s();
        power.classList.toggle('on', a.on);
        power.setAttribute('aria-pressed', String(a.on));
        el.style.setProperty('--mc', a.on ? MODE_COLORS[a.mode] || MODE_COLORS.cool : 'rgba(255,255,255,.35)');
        const room = Number.isFinite(a.roomTemp) ? T.roomTemp(Math.round(a.roomTemp)) : '';
        top.sub.textContent = a.on ? `${a.idle ? T.idle : T.mode[a.mode] || a.mode}${room ? ` · ${room}` : ''}` : `${T.offState}${room ? ` · ${room}` : ''}`;
        value.textContent = `${a.target}°`;
        value.classList.toggle('off', !a.on);
        modes.forEach((m, i) => { modeBtns[i].classList.toggle('on', a.on && a.mode === m); modeBtns[i].setAttribute('aria-pressed', String(a.on && a.mode === m)); });
      },
    };
  }

  // house3d: placed again only when the model moved (world.onFrame) or the window changed size;
  // the layout around it is measured once per open / resize, not every frame. It stays between
  // the header and the room bar / floor buttons at the foot of the stage.
  let box = null;
  let unFrame = null;
  function measure() {
    const hr = host.getBoundingClientRect();
    const cr = canvas.getBoundingClientRect();
    const topEl = host.querySelector('.top');
    const dock = host.querySelector('.dock');
    const dockTop = dock?.offsetParent ? Math.min(...[...dock.children].filter((c) => c.offsetParent).map((c) => c.getBoundingClientRect().top), Infinity) : Infinity;
    box = {
      cx: cr.left - hr.left, cy: cr.top - hr.top,
      top: Math.max(cr.top - hr.top, topEl ? topEl.getBoundingClientRect().bottom - hr.top : 0) + 6,
      bottom: Math.min(cr.bottom - hr.top, dockTop - hr.top) - 8,
      left: cr.left - hr.left + 8,
      right: cr.right - hr.left - 8,
      w: el.offsetWidth,
      h: el.offsetHeight,
    };
  }
  function place() {
    if (!target) return;
    const a = world.anchorOf(target);
    if (!a) { close(); return; }
    if (!box) measure();
    const ax = box.cx + a.x;
    const ay = box.cy + a.y;
    let x = ax + 26;
    if (x + box.w > box.right) x = ax - 26 - box.w;
    x = clamp(x, box.left, Math.max(box.left, box.right - box.w));
    const y = clamp(ay - box.h / 2, box.top, Math.max(box.top, box.bottom - box.h));
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    // behind the (walk) camera the projection mirrors: hide rather than jump
    el.style.visibility = a.behind ? 'hidden' : '';
    pin.classList.toggle('hidden', a.hidden);
    pin.style.transform = `translate(${Math.round(ax)}px, ${Math.round(ay)}px)`;
  }
  window.addEventListener('resize', () => { box = null; place(); });

  function open(t) {
    if (target && target.kind === t.kind && target.id === t.id) return;
    close();
    target = { kind: t.kind, id: t.id };
    const cfg = t.kind === 'light' ? store.lightCfg.get(t.id) : null;
    view = t.kind === 'ac' ? acView(t.id) : isCover(cfg) ? coverView(t.id) : lampView(t.id);
    el.replaceChildren(h('button.mini-close', { 'aria-label': T.close, onclick: close }, icon('close', 14, 2.4)), ...view.nodes.filter(Boolean));
    el.setAttribute('aria-labelledby', 'mini-name');
    el.classList.toggle('ac', t.kind === 'ac');
    view.update();
    view.status();
    el.classList.remove('hidden');
    el.classList.remove('pop');
    void el.offsetWidth;
    el.classList.add('pop');
    box = null;
    unFrame = world.onFrame(place);
    place();
    // a screen reader (or a keyboard) lands in the controls; closing goes back where it was
    returnFocus = document.activeElement && document.activeElement !== document.body ? document.activeElement : canvas;
    el.focus({ preventScroll: true });
  }

  function close() {
    if (!target) return;
    target = null;
    view = null;
    dragging = false;
    unFrame?.();
    unFrame = null;
    el.style.visibility = '';
    el.classList.add('hidden');
    el.classList.remove('pending', 'failed');
    pin.classList.add('hidden');
    el.style.removeProperty('--mc');
    if (el.contains(document.activeElement)) returnFocus?.focus?.({ preventScroll: true });
    returnFocus = null;
  }

  store.on(() => { if (target && !dragging) view?.update(); });
  store.onStatus((id) => { if (target?.id === id) view?.status(); });

  // A tap outside closes the controls, and that tap does nothing else (see consumed()).
  let down = null;
  document.addEventListener('pointerdown', (ev) => {
    down = target && !el.contains(ev.target) && !ev.target.closest?.('.menu, .confirm, .ring') ? { x: ev.clientX, y: ev.clientY } : null;
  }, true);
  document.addEventListener('pointerup', (ev) => {
    if (down && target && Math.hypot(ev.clientX - down.x, ev.clientY - down.y) < 8) { close(); consumedAt = performance.now(); }
    down = null;
  }, true);
  window.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && target) { ev.stopImmediatePropagation(); close(); } }, true);

  return {
    open,
    close,
    get target() { return target; },
    /** True right after a tap that only closed the controls: the 3D view should not act on it. */
    consumed: () => performance.now() - consumedAt < 450,
    /** A curtain being dragged in the model: show where it is going. */
    preview(id, v) { if (target?.kind === 'light' && target.id === id) view?.preview?.(v); },
  };
}
