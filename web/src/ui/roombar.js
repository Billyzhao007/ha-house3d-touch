// house3d: the room bar (phones and tablets, the model-first layout). At the foot of the screen, in
// thumb reach, a row of chips for the rooms of the floor on show; each says at a glance whether the
// room's lights are on (a warm count), its curtains open (a blind) and an AC running (a dot in its
// mode's colour), and marks the room where someone is ("you are here"). A chip opens the room card
// right above it: every light of the room on / off and dimmed together, its curtains opened or
// closed together, its ACs, Home Assistant scenes of its area, walk in, the room's device list.
// Rooms of one floor with the same name (two parts of one study) share a chip.
import { h, clamp, createSlider, throttle, holdToConfirm } from './dom.js';
import { icon } from './icons.js';
import { haptic } from '../bridge.js';
import { T } from './strings.js';
import { isCover, coverPos, coverPatch, coverClosed } from './mini.js';
import { MODE_COLORS } from '../three/ac.js';
import { scenesFor, serviceCall } from '../ha.js';

const DIM_GRADIENT = 'linear-gradient(90deg, #4a4f5e 0%, #b9a98c 45%, #ffe2b0 100%)';
const isLamp = (l) => !l.plate && !l.dumb && !l.device; // what "lights on" counts (as the header)

/**
 * onSelect(group | null): a chip picked (the camera frames that room) or let go; onWalk(roomId),
 * onList(roomId): the card's buttons; toast(text, kind).
 */
export function createRoomBar({ config, store, onSelect, onWalk, onList, toast }) {
  const { state } = store;
  // ---------- the rooms, grouped per floor by name ----------
  const groups = [];
  const byRoom = new Map();
  for (const level of config.levels) {
    const byName = new Map();
    for (const r of config.rooms) {
      if (r.level !== level.id || r.hidden || r.active === false) continue;
      if (!byName.has(r.name)) byName.set(r.name, { key: `${level.id}|${r.name}`, name: r.name, level: level.id, rooms: [] });
      byName.get(r.name).rooms.push(r.id);
    }
    for (const g of byName.values()) {
      const inside = (x) => g.rooms.includes(x.room);
      g.lamps = config.lights.filter((l) => inside(l) && isLamp(l)).map((l) => l.id);
      g.dimmable = g.lamps.filter((id) => store.lightCfg.get(id).capabilities.includes('brightness'));
      g.covers = config.lights.filter((l) => inside(l) && isCover(l)).map((l) => l.id);
      g.acs = config.acs.filter(inside).map((a) => a.id);
      g.devices = [...g.lamps, ...g.covers, ...g.acs];
      if (!g.devices.length) continue;
      // its biggest part: what the camera frames and where "walk here" steps in
      g.main = g.rooms.map((id) => config.rooms.find((r) => r.id === id)).sort((a, b) => b.w * b.d - a.w * a.d)[0].id;
      groups.push(g);
      for (const id of g.rooms) byRoom.set(id, g);
    }
  }
  const lampOn = (id) => state.lights[id]?.on;
  const needsLight = (id) => !lampOn(id) && !store.lightCfg.get(id).critical;
  const coverOpen = (id) => coverPos(store.lightCfg.get(id), state.lights[id]) > coverClosed(store.lightCfg.get(id)) + 0.01;
  const counts = (g) => ({
    on: g.lamps.filter(lampOn).length,
    open: g.covers.filter(coverOpen).length,
    ac: g.acs.find((id) => state.acs[id]?.on) || null,
  });

  // ---------- chips ----------
  const strip = h('div.room-strip', { role: 'toolbar', 'aria-label': T.rooms });
  const chips = new Map(); // key -> { b, n, cov, ac, g }
  for (const g of groups) {
    const n = h('span.rc-n', { 'aria-hidden': 'true' });
    const cov = h('span.rc-cov', { 'aria-hidden': 'true' }, icon('curtain', 13, 2.2));
    const ac = h('span.rc-ac', { 'aria-hidden': 'true' });
    const b = h('button.room-chip', { 'aria-pressed': 'false', onclick: () => { haptic('tick'); tapChip(g); } },
      h('span.rc-here', { 'aria-hidden': 'true' }, icon('person', 13, 2.4)), h('span.rc-name', g.name), n, cov, ac);
    chips.set(g.key, { b, n, cov, ac, g });
  }

  let level = null;
  let selected = null; // the group framed (its chip pressed)
  let here = null;     // the group someone is in (presence)
  let cardOpen = false;

  function setLevel(id) {
    if (level === id) return;
    level = id;
    if (selected && selected.level !== id) { selected = null; closeCard(); }
    strip.replaceChildren(...groups.filter((g) => g.level === id).map((g) => chips.get(g.key).b));
    strip.hidden = !strip.children.length;
    update();
    const mark = chips.get((selected || here)?.key);
    if (mark && mark.g.level === id) reveal(mark.b);
  }
  // scrolls the strip (and only the strip) to show a chip
  function reveal(b) {
    const left = b.offsetLeft - (strip.clientWidth - b.offsetWidth) / 2;
    strip.scrollTo({ left: Math.max(0, left), behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  function tapChip(g) {
    if (selected === g && cardOpen) { select(null); return; }
    if (selected === g) { openCard(); return; }
    select(g);
  }
  /** Frames a room's group (null: the whole floor) and opens its card. */
  function select(g, { card = true } = {}) {
    selected = g;
    if (g && card) openCard(); else closeCard();
    if (g) reveal(chips.get(g.key).b);
    update();
    onSelect(g);
  }

  // ---------- the room card ----------
  const title = h('div.rcard-name', { id: 'rcard-name' });
  const sub = h('div.rcard-sub');
  const flag = h('div.rcard-status', { role: 'status', 'aria-live': 'polite' });
  const closeBtn = h('button.rcard-close', { 'aria-label': T.closeCard, onclick: () => closeCard() }, icon('close', 14, 2.4));
  // house3d: 全部打开 is a plain tap; 全部关闭 (dangerous) is a small secondary button that acts
  // only on a long press (holdToConfirm), so a stray thumb cannot kill the room's lights.
  const lightBtn = h('button.rcard-power', { onclick: () => turnLightsOn() }, icon('bulb', 18, 2.2), h('span', T.lightsOn));
  const offBtn = h('button.rcard-alloff', { 'aria-label': T.lightsOff, title: T.lightsOff }, icon('bulbOff', 16, 2));
  holdToConfirm(offBtn, () => turnLightsOff(), { toast });
  const sendDim = throttle((v) => {
    if (!selected) return;
    store.setLights(selected.dimmable, { on: true, brightness: v / 100 });
  }, 160);
  const dim = createSlider({
    min: 5, max: 100, value: 60, gradient: DIM_GRADIENT, compact: true, detent: 5, label: T.brightness,
    format: (v) => `${Math.round(v)}%`, onInput: sendDim, onEnd: () => sendDim.flush(),
  });
  const lightRow = h('div.rcard-row.rcard-lights', lightBtn, h('div.rcard-dim', dim.el), offBtn);
  const coverText = h('span.rcard-label');
  const coverRow = h('div.rcard-row.rcard-covers',
    h('span.rcard-ico', { 'aria-hidden': 'true' }, icon('curtain', 17, 2)), coverText,
    h('button.pill', { onclick: () => setCovers(true) }, T.coversOpen),
    h('button.pill', { onclick: () => setCovers(false) }, T.coversClose));
  const acRows = h('div.rcard-acs');
  const sceneRow = h('div.rcard-scenes', { role: 'group', 'aria-label': T.scenes });
  const walkBtn = h('button.pill.rcard-act', { onclick: () => { if (selected) { haptic('tick'); onWalk(selected.main); } } }, icon('walk', 15, 2.2), T.walkHere);
  const listBtn = h('button.pill.rcard-act', { onclick: () => { if (selected) { haptic('tick'); onList(selected.main); } } }, icon('list', 15, 2.2), T.roomList);
  const card = h('section.room-card', { role: 'dialog', 'aria-labelledby': 'rcard-name', hidden: true },
    h('div.rcard-head', h('div.rcard-title', title, sub, flag), closeBtn),
    lightRow, coverRow, acRows, sceneRow, h('div.rcard-acts', walkBtn, listBtn));
  let acViews = [];

  function openCard() {
    const g = selected;
    if (!g) return;
    const wasFocusedChip = document.activeElement === chips.get(g.key).b;
    title.textContent = g.name;
    lightRow.hidden = !g.lamps.length;
    dim.el.hidden = !g.dimmable.length;
    dim.el.querySelector('[role=slider]')?.setAttribute('aria-label', T.roomBrightness(g.name));
    coverRow.hidden = !g.covers.length;
    acViews = g.acs.map((id) => acRow(id));
    acRows.replaceChildren(...acViews.map((v) => v.el));
    const scenes = scenesFor([g.name]);
    sceneRow.replaceChildren(...scenes.map((s) => h('button.pill', {
      onclick: () => { haptic('medium'); serviceCall('scene', 'turn_on', {}, s.id).catch((e) => toast(T.sceneFailed(s.name, e.message || e), 'error')); },
    }, icon('sparkles', 14, 2), s.name)));
    sceneRow.hidden = !scenes.length;
    cardOpen = true;
    card.hidden = false;
    card.classList.remove('pop');
    void card.offsetWidth;
    card.classList.add('pop');
    update();
    if (wasFocusedChip) (lightRow.hidden ? closeBtn : lightBtn).focus({ preventScroll: true });
  }
  function closeCard() {
    if (!cardOpen) return;
    cardOpen = false;
    const inside = card.contains(document.activeElement);
    card.hidden = true;
    if (inside && selected) chips.get(selected.key)?.b.focus({ preventScroll: true });
    update();
  }

  // important (critical) devices stay out of both, as before
  function turnLightsOn() {
    const g = selected;
    if (!g) return;
    const targets = g.lamps.filter(needsLight);
    if (!targets.length) {
      const off = g.lamps.filter((id) => !lampOn(id));
      if (off.length) toast(T.roomCriticalOn(off.map((id) => store.lightCfg.get(id).name).join('、')), 'info');
      else toast(T.lightsAllOn);
      return;
    }
    haptic('medium');
    store.setLights(targets, { on: true });
  }
  function turnLightsOff() {
    const g = selected;
    if (!g) return; // the hold already gave its haptic
    const critical = g.lamps.filter((id) => store.lightCfg.get(id).critical);
    store.setLights(g.lamps.filter((id) => !critical.includes(id)), { on: false });
    if (critical.length) toast(T.roomCritical(critical.map((id) => store.lightCfg.get(id).name).join('、')), 'info');
  }
  function setCovers(open) {
    const g = selected;
    if (!g) return;
    haptic('light');
    store.setLights(g.covers, (id) => { const cfg = store.lightCfg.get(id); return coverPatch(cfg, open ? 1 : coverClosed(cfg)); });
  }

  function acRow(id) {
    const cfg = store.acCfg.get(id);
    const s = () => state.acs[id];
    const text = h('span.rcard-label');
    const value = h('span.rcard-temp');
    const power = h('button.rcard-acpower', { 'aria-label': T.acPower(cfg.name), onclick: () => { haptic('medium'); store.setAC(id, { on: !s().on }); } }, icon('power', 16, 2.2));
    const step = (d) => () => { haptic('tick'); store.setAC(id, { on: true, target: s().target + d }); };
    const el = h('div.rcard-row.rcard-ac',
      h('span.rcard-ico', { 'aria-hidden': 'true' }, icon(cfg.type === 'thermostat' ? 'thermo' : 'ac', 17, 2)), text,
      h('button.rcard-step', { 'aria-label': T.cooler, onclick: step(-1) }, icon('minus', 15, 2.4)), value,
      h('button.rcard-step', { 'aria-label': T.warmer, onclick: step(1) }, icon('plus', 15, 2.4)), power);
    return {
      el,
      update() {
        const a = s();
        text.textContent = `${cfg.name} · ${a.on ? (a.idle ? T.idle : T.mode[a.mode] || a.mode) : T.offState}`;
        value.textContent = `${a.target}°`;
        el.classList.toggle('on', a.on);
        el.style.setProperty('--mc', MODE_COLORS[a.mode] || MODE_COLORS.cool);
        power.classList.toggle('on', a.on);
        power.setAttribute('aria-pressed', String(a.on));
      },
    };
  }

  // ---------- state ----------
  // counted per Home Assistant entity: eight downlights on one circuit are one device
  function statusOf(ids) {
    const by = { pending: new Set(), failed: new Set(), offline: new Set() };
    for (const id of ids) {
      const st = store.status(id);
      if (st) by[st].add((store.lightCfg.get(id) || store.acCfg.get(id))?.link?.id || id);
    }
    return { pending: by.pending.size, failed: by.failed.size, offline: by.offline.size };
  }

  function update() {
    for (const { b, n, cov, ac, g } of chips.values()) {
      if (g.level !== level) continue;
      const c = counts(g);
      n.textContent = c.on ? String(c.on) : '';
      n.hidden = !c.on;
      cov.hidden = !c.open;
      ac.hidden = !c.ac;
      if (c.ac) ac.style.background = MODE_COLORS[state.acs[c.ac].mode] || MODE_COLORS.cool;
      b.classList.toggle('lit', c.on > 0);
      b.classList.toggle('active', selected === g);
      b.classList.toggle('here', here === g);
      b.setAttribute('aria-pressed', String(selected === g));
      b.setAttribute('aria-label', T.roomChip(g.name, c.on, c.open, here === g));
    }
    if (!cardOpen || !selected) return;
    const g = selected;
    const c = counts(g);
    sub.textContent = [g.lamps.length ? T.roomLights(c.on, g.lamps.length) : '', g.covers.length ? T.roomCovers(c.open, g.covers.length) : ''].filter(Boolean).join(' · ');
    lightBtn.setAttribute('aria-disabled', String(c.on === g.lamps.length));
    const lit = g.dimmable.filter(lampOn);
    if (lit.length) dim.set(Math.round(clamp(lit.reduce((s, id) => s + state.lights[id].brightness, 0) / lit.length, 0.05, 1) * 100));
    dim.el.classList.toggle('off', !lit.length);
    coverText.textContent = T.roomCovers(c.open, g.covers.length);
    for (const v of acViews) v.update();
    showStatus();
  }
  function showStatus() {
    if (!cardOpen || !selected) return;
    const st = statusOf(selected.devices);
    const parts = [st.pending ? T.pendingCount(st.pending) : '', st.failed ? T.failedCount(st.failed) : '', st.offline ? T.offlineCount(st.offline) : ''].filter(Boolean);
    flag.textContent = parts.join(' · ');
    flag.className = `rcard-status${st.failed || st.offline ? ' failed' : st.pending ? ' pending' : ''}`;
  }

  store.on(() => update());
  // a device's status: its chip's room card, if open, says so
  store.onStatus((id) => { if (cardOpen && selected?.devices.includes(id)) showStatus(); });

  return {
    strip,
    card,
    setLevel,
    update,
    /** The chip of a room (by plan room id) picked, as a double tap in the model does; null lets go. */
    selectRoom(roomId, opts) { select(roomId ? byRoom.get(roomId) || null : null, opts); },
    /** The room someone is in (a presence sensor's room id), or null. */
    setHere(roomId) {
      const g = roomId ? byRoom.get(roomId) || null : null;
      if (g === here) return;
      here = g;
      update();
      if (g && g.level === level && !selected) reveal(chips.get(g.key).b);
    },
    /** The name of the room someone is in, for the hint, or null. */
    hereName: () => here?.name || null,
    /** A chip's element (coach marks point at the strip), or null. */
    chipOf: (roomId) => chips.get(byRoom.get(roomId)?.key)?.b || null,
    get selected() { return selected; },
    get cardOpen() { return cardOpen; },
    close() { closeCard(); },
    /** Lets go of the room (the floor changed, the walk began). */
    release() { if (selected || cardOpen) { selected = null; closeCard(); update(); } },
  };
}
