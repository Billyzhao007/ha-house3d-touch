// The control panel that lives in the menu bar popover: header, scenes, rooms,
// device tiles and the detail sheets for a light or an AC.
import * as THREE from 'three';
import { h, clamp, createSlider, createColorPad, openMenu, holdToConfirm } from './dom.js';
import { icon } from './icons.js';
import { lightColor } from '../three/lights.js';
import { MODE_COLORS } from '../three/ac.js';
import { AC_SWINGS } from '../store.js';
import { haptic, isPhone } from '../bridge.js';
import { isLinked } from '../config.js';
import { entityState, mediaCall, serviceCall, deviceModel } from '../ha.js';
import { shortLeft, longLeft, spoken } from '../timers.js';
import { kioskWanted } from '../kiosk.js';
import { layoutPin, setLayoutPin, gfx, setGfx, resetGfx, GFX_PRESETS, gfxCustomised, applyUiPrefs, nightLook, setNightLook } from '../prefs.js';
import { QUALITY, TIER_NAMES } from '../three/quality.js';
import { coverPos, statusWord } from './mini.js';
import { createRoomBar } from './roombar.js';
import { T } from './strings.js';

const MODE_LABEL = T.mode;
const FAN_LABEL = T.fan;
const SWING_LABEL = T.swing;
const SWATCHES = ['#ff5a4f', '#ff9a3c', '#ffd84a', '#5fe08a', '#42d6e8', '#4f8dff', '#8b5cff', '#ff5fc4'];

const TEMP_GRADIENT = 'linear-gradient(90deg, #2f7df6 0%, #58b4f5 34%, #f3e2c0 62%, #f6a54a 82%, #f0762c 100%)';
const DIM_GRADIENT = 'linear-gradient(90deg, #4a4f5e 0%, #b9a98c 45%, #ffe2b0 100%)';
const KELVIN_GRADIENT = 'linear-gradient(90deg, #ff9438 0%, #ffbd7a 30%, #ffe2c2 62%, #dfe9ff 100%)';

const NAVY = new THREE.Color('#17274f');
const tmp = new THREE.Color();
const css = (c) => `#${c.getHexString()}`;

function lightStatus(cfg, s) {
  if (cfg.type === 'bike') return s.on ? T.charging : T.notCharging; // house3d: its charger's plug
  if (!s.on) return T.offState;
  // house3d: a ceiling fan runs only what its pull-strings leave on
  if (cfg.type === 'ceilingFan') return T.fanState(cfg.hasLight !== false && cfg.lightString !== 'off', cfg.fanString !== 'off');
  return cfg.capabilities.includes('brightness') ? `${Math.round(s.brightness * 100)}%` : T.onState;
}

// house3d: a device's state in the chooser (short, like the floating controls), and what its last
// command is doing (sending / not done / offline).
function choiceStateOf(t, cfg, state, status) {
  const word = statusWord(status);
  const withStatus = (s) => (word ? `${s} · ${word}` : s);
  if (t.kind === 'ac') {
    const s = state.acs[t.id];
    return withStatus(s?.on ? `${T.mode[s.mode] || s.mode} ${Math.round(s.target)}°` : T.off);
  }
  const s = state.lights[t.id];
  if (!s || !cfg) return '';
  if (cfg.type === 'curtain' || cfg.type === 'skylight') {
    const p = coverPos(cfg, s);
    return withStatus(p <= 0.01 ? T.coverClosed : p >= 0.99 ? T.coverOpen : T.coverPct(p));
  }
  if (!s.on) return withStatus(T.off);
  return withStatus(cfg.capabilities.includes('brightness') ? T.onPct(s.brightness) : T.on);
}

function acTemperatureColor(target, cfg) {
  const t = clamp((target - cfg.min) / (cfg.max - cfg.min), 0, 1);
  return tmp.set('#1c4fc0').lerp(new THREE.Color('#8a3d12'), t).clone();
}

// house3d: `modelFirst` (phones and tablets): the 3D view takes the screen and the list of cards
// waits behind the list button; onLayout() whenever that, a sheet or the room bar changes what
// covers the stage; onWalk(true / false) from the walk buttons (the room card's "walk here": the
// room is framed already) and the walk mode's exit.
export function createPanel(root, config, store, { onFocus, onMenu, modelFirst = false, onLayout = () => {}, onWalk = () => {} }) {
  const { state } = store;
  const ui = { room: 'all', sheet: null, level: config.levels[0].id };
  let world = null;
  const roomName = new Map(config.rooms.map((r) => [r.id, r.name]));
  const lamps = config.lights.filter((l) => !l.plate && !l.dumb && !l.device); // what "lights on" counts
  // house3d: auto-off timers: where each item's timer comes from, and which are counting down now
  let timerSources = new Map();
  let timers = new Map();
  const groupUpdaters = [];
  // A group is switched in Home Assistant as one, unless it holds a critical device: then every
  // other member is switched on its own and the critical one is left alone.
  function switchGroup(g, on) {
    const critical = g.members.filter((m) => store.lightCfg.get(m)?.critical);
    if (!critical.length) { groupHooks.toggle(g, on); return; }
    for (const m of g.members) if (!critical.includes(m)) store.setLight(m, { on });
    toast(T.groupLeft(g.name, critical.map((m) => store.lightCfg.get(m).name).join('、')), 'info');
  }
  let sheetTimer = 0;
  const isMedia = (cfg) => (cfg?.link?.id || '').startsWith('media_player.');
  let groupHooks = null;
  let groupsById = new Map();
  const roomLevel = new Map(config.rooms.map((r) => [r.id, r.level]));
  const multiLevel = config.levels.length > 1;

  /* ---------- skeleton ---------- */

  const canvas = h('canvas', { tabindex: -1, role: 'img', 'aria-label': T.canvas });
  const tooltip = h('div.tooltip', { 'aria-hidden': 'true' });
  const homeSub = h('div.home-sub', { role: 'status' });
  const power = h('button.round.power', { title: modelFirst ? T.allOff : T.everything, 'aria-label': modelFirst ? T.allOff : T.everything }, icon('power', 21, 2.2));
  holdToConfirm(power, () => toggleEverything(true), modelFirst ? { toast } : {
    onTap: () => toggleEverything(false), hint: T.holdToToggle,
  });
  // house3d: in the model-first layout the editor, display and full-screen entries share one menu
  const gear = h('button.round', { title: T.settings, 'aria-label': T.settings, 'aria-haspopup': 'menu', onclick: () => onMenu(gear, modelFirst ? 'more' : undefined) }, icon('settings', 17));
  // house3d: full screen inside Home Assistant (this device only)
  const fullBtn = h('button.round.extra', { title: T.kioskOn, 'aria-label': T.kioskOn, onclick: () => onMenu(fullBtn, 'kiosk') }, icon(kioskWanted() ? 'minimize' : 'maximize', 17));
  const layoutBtn = h('button.round.extra', { title: T.display, 'aria-label': T.display, onclick: () => onMenu(layoutBtn, 'layout') }, icon('split', 17));
  // house3d: the cards behind one button (model-first layout), and the walk mode
  let listOpen = false;
  const listBtn = h('button.round.list-btn', { hidden: !modelFirst, title: T.list, 'aria-label': T.list, 'aria-pressed': 'false', onclick: () => { haptic('tick'); setList(!listOpen); } }, icon('list', 17));
  // The walk mode's pill on the stage, under the header: "入户漫游" to step in, "退出漫游" and the
  // room the walk camera stands in while walking.
  const walkRoom = h('span.walk-room', { role: 'status' });
  const walkBar = h('div.walk-bar',
    h('button.walk-pill.walk-enter', { title: T.walkEnterTip, onclick: () => { haptic('tick'); onWalk(true); } }, icon('walk', 16, 2.2), h('span', T.walkEnter)),
    h('button.walk-pill.walk-exit', { onclick: () => { haptic('tick'); onWalk(false); } }, icon('exit', 16, 2.2), h('span', T.walkExit)),
    walkRoom);
  // Shown while an AI assistant has a link to this home (AI Access on the Mac).
  const aiBadge = h('button.ai-badge', { hidden: true, title: T.aiAccess, 'aria-label': T.aiAccess,
    onclick: () => onMenu(aiBadge, 'agent') }, icon('sparkles', 13, 2.2), h('span', 'AI'));

  const scenes = h('div.scenes');
  const groupsRow = h('div.groups'); // house3d: Home Assistant groups
  groupsRow.style.display = 'none';
  const rooms = h('div.rooms');
  const listTitle = h('span.title');
  const grid = h('div.grid');
  const panel = h('section.panel',
    scenes, groupsRow, rooms,
    h('div.list-head', listTitle,
      h('button.pill', { onclick: () => bulk(true) }, T.allOn),
      h('button.pill', { onclick: () => bulk(false) }, T.allOffShort)),
    h('div.devices', grid));
  const sheet = h('section.sheet.hidden');
  sheet.inert = true;
  const toastEl = h('div.panel-toast', { role: 'status', 'aria-live': 'polite' });
  // house3d: a function of its own (it was only a method of the returned panel, so the panel's own
  // toast(...) calls - media errors, "critical", the timer and Display notices - threw instead).
  // kind: 'info' (neutral), 'error' (red, a device or a service refused), or { ai: who } (what an
  // AI assistant did).
  function toast(text, kind = 'info') {
    const ai = kind?.ai || null;
    toastEl.replaceChildren(...(ai ? [h('span.toast-ai', icon('sparkles', 13, 2.2), ai), h('span', text)] : [text]));
    toastEl.classList.toggle('ai', Boolean(ai));
    toastEl.classList.toggle('error', kind === 'error');
    toastEl.classList.add('show');
    clearTimeout(toastEl.timer);
    toastEl.timer = setTimeout(() => toastEl.classList.remove('show'), kind === 'error' ? 4800 : 3200);
  }
  // house3d: the link to Home Assistant is down: a banner under the header until it is back
  const bannerText = h('span');
  const banner = h('div.conn-banner', { role: 'alert', hidden: true }, icon('offline', 16, 2.2), bannerText);
  const confirmEl = h('div.confirm.hidden'); // house3d: "Turn the TV off?"
  const ringEl = h('div.ring.hidden');          // house3d: "which one did you mean?"

  // A home on several floors: one button per floor under the 3D model, lowest first.
  const floorButtons = new Map();
  const floors = h('div.floors', { role: 'group', 'aria-label': T.floors, hidden: !multiLevel },
    config.levels.map((l) => {
      const count = h('span.count.zero', { 'aria-hidden': 'true' }, '0');
      const b = h('button.floor', { 'aria-label': l.name, onclick: () => { haptic('tick'); showLevel(l.id); } }, h('span', l.name), count);
      floorButtons.set(l.id, { b, count });
      return b;
    }));

  // Back from wherever the camera was moved to; only there while it is somewhere else.
  const viewReset = h('button.view-reset', {
    title: T.viewReset,
    'aria-label': T.viewReset,
    onclick: () => { haptic('tick'); world?.resetView(); },
  }, icon('fit', 15, 2));

  // house3d: the room bar and its room card (model-first layout), above the floor buttons: the
  // foot of the stage holds everything an everyday touch needs, in thumb reach (ui/roombar.js).
  const roomBar = createRoomBar({
    config, store, toast,
    onSelect(g) {
      if (ui.room !== 'all' || g) { ui.room = g && roomButtons.has(g.main) ? g.main : 'all'; layoutTiles(); }
      update();
      onFocus(g ? { kind: 'room', id: g.main } : null);
    },
    onWalk: () => onWalk(true),
    onList: (id) => { roomBar.close(); if (roomButtons.has(id)) ui.room = id; layoutTiles(); setList(true); },
  });
  roomBar.strip.hidden = true;
  const hereHint = h('div.here-hint', { hidden: true, 'aria-live': 'polite' });
  const dock = h('div.dock', hereHint, roomBar.card, modelFirst ? roomBar.strip : null, floors);
  // the dock's height decides how much of the stage the model is framed in
  new ResizeObserver(() => onLayout()).observe(dock);

  const clip = h('div.card-clip',
    h('div.stage', canvas, dock, viewReset, walkBar),
    h('div.tint'),
    h('header.top',
      h('div.home', h('div.home-badge', icon('home', 17)),
        h('div', h('div.home-name', config.name), homeSub)),
      aiBadge, fullBtn, layoutBtn, listBtn, gear, power),
    banner, tooltip, panel, sheet, toastEl, confirmEl, ringEl);
  const card = h(`div.card.booting${modelFirst ? '.model-view' : ''}`, h('div.notch'), clip);
  // house3d: the model-first layout shows the cards only while the list button is on. Hidden, the
  // cards are neither laid out nor updated (a floor switch or a store change costs no DOM work for
  // them); they catch up when the list opens.
  const cardsShown = () => !modelFirst || listOpen;
  function setList(open) {
    listOpen = open;
    card.classList.toggle('model-view', modelFirst && !open);
    listBtn.classList.toggle('on', open);
    listBtn.setAttribute('aria-pressed', String(open));
    listBtn.replaceChildren(icon(open ? 'map' : 'list', 17));
    listBtn.title = open ? T.listClose : T.list;
    listBtn.setAttribute('aria-label', listBtn.title);
    if (open) { roomBar.close(); if (tilesDirty) layoutTiles(); update(); }
    onLayout();
  }
  root.replaceChildren(card);

  /* ---------- scenes ---------- */

  const sceneButtons = new Map();
  for (const s of config.scenes) {
    const b = h('button.scene', { onclick: () => { haptic('medium'); store.applyScene(s.id); } }, icon(s.icon, 19), s.name);
    sceneButtons.set(s.id, b);
    scenes.append(b);
  }
  if (!config.scenes.length) scenes.style.display = 'none';

  /* ---------- rooms ---------- */

  // house3d: this device's room (a wall tablet in the living room): the panel opens on it and comes
  // back to it after HOME_IDLE without a touch, so other rooms' controls are one tap away, not shown.
  const HOME_KEY = 'house3d:room';
  const HOME_IDLE = 2 * 60 * 1000;
  const homeRoom = () => { try { return localStorage.getItem(HOME_KEY) || null; } catch { return null; } };
  const setHomeRoom = (id) => { try { if (id) localStorage.setItem(HOME_KEY, id); else localStorage.removeItem(HOME_KEY); } catch { /* private mode */ } };
  let lastTouch = Date.now();
  for (const t of ['pointerdown', 'keydown', 'wheel']) root.addEventListener(t, () => { lastTouch = Date.now(); }, { capture: true, passive: true });
  function goHome() {
    const home = homeRoom();
    if (home && roomButtons.has(home) && ui.room !== home) selectRoom(home);
  }
  setInterval(() => { if (!ui.sheet && homeRoom() && Date.now() - lastTouch > HOME_IDLE) goHome(); }, 15000);

  const roomButtons = new Map();
  for (const r of [{ id: 'all', name: T.all }, ...config.rooms.filter((x) => !x.hidden && x.active !== false)]) {
    const count = h('span.count.zero', '0');
    const b = h('button.room', { onclick: () => { haptic('tick'); selectRoom(r.id); } }, r.name, count);
    roomButtons.set(r.id, { b, count });
    rooms.append(b);
  }

  // Returns false for a room without a button (a closet or another hidden room).
  function selectRoom(id) {
    if (id !== 'all' && !roomButtons.has(id)) return false;
    if (ui.room === id) id = 'all';
    ui.room = id;
    layoutTiles();
    update();
    roomButtons.get(id).b.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    onFocus(id === 'all' ? null : { kind: 'room', id });
    return true;
  }

  // The model shows another floor; a room on a different one is let go.
  function showLevel(id) {
    if (ui.room !== 'all' && roomLevel.get(ui.room) !== id) { ui.room = 'all'; layoutTiles(); }
    roomBar.release();
    world?.setLevel(id);
    levelShown(id);
  }

  // house3d: this used to cost 18-45 ms on a laptop (more on an older tablet) per floor switch, all of
  // it in laying out the cards: with the cards hidden (model-first) only the floor buttons, the room
  // bar and the header change now; the cards are laid out when the list opens. Shown (desktop),
  // the whole home's cards are laid out once per floor (layoutTiles) and a switch only moves the
  // floor on show to the top.
  function levelShown(id) {
    if (ui.level === id) return;
    ui.level = id;
    roomBar.setLevel(id);
    if (multiLevel && ui.room === 'all') layoutTiles();
    update();
  }

  function inScope(cfg) {
    return ui.room === 'all' || cfg.room === ui.room;
  }

  function bulk(on) {
    haptic('medium');
    if (ui.room === 'all') { store.setAllLights(on); return; }
    for (const l of lamps) if (l.room === ui.room && !l.critical) store.setLight(l.id, { on });
  }

  function toggleEverything(confirmed) {
    const anyOn = lamps.some((l) => state.lights[l.id].on) || Object.values(state.acs).some((a) => a.on);
    if (!anyOn && !modelFirst) {
      if (!confirmed) haptic('medium');
      store.setAllLights(true);
      return;
    }
    if (!confirmed) { toast(T.holdToOff); return; }
    store.setAllLights(false);
    for (const id of Object.keys(state.acs)) if (!store.acCfg.get(id).critical) store.setAC(id, { on: false });
    if (modelFirst) toast(anyOn ? T.allOffDone : T.allOffAlready);
  }

  /* ---------- tiles ---------- */

  const tiles = new Map();
  let tilesDirty = true; // the cards need laying out again before they are shown
  const tileStatus = (el, id) => {
    const st = store.status(id);
    el.classList.toggle('pending', st === 'pending');
    el.classList.toggle('failed', st === 'failed' || st === 'offline');
    return st;
  };

  function lightTile(cfg) {
    const dimmable = cfg.capabilities.includes('brightness');
    // house3d: an auto-off timer also gives a plain device a sheet (timer sources arrive later)
    const hasSheet = () => cfg.capabilities.length > 0 || isMedia(cfg) || timerSources.has(cfg.id);
    const sub = h('div.tile-sub');
    // A phone has no room for the button: touching and holding the tile opens the sheet there.
    const more = !isPhone
      ? h('button.tile-more', { 'aria-label': T.tileSettings(cfg.name), onclick: (e) => { e.stopPropagation(); openSheet({ kind: 'light', id: cfg.id }); } }, icon('sliders', 15))
      : null;
    const el = h(`div.tile${dimmable ? '.dimmable' : ''}`, { role: 'button', tabindex: 0, 'aria-label': cfg.name },
      // house3d: an on/off-only light (or a lamp wired to a smart switch) is still a lamp, not a plug
      h('div.bubble', icon(cfg.plate || cfg.device || cfg.capabilities.length || /^(light|switch)\./.test(cfg.link?.id || '') ? cfg.type : 'plug', 19)),
      h('div.tile-text', h('div.tile-name', cfg.name), sub),
      cfg.critical ? h('span.tile-lock', { title: T.critical, 'aria-label': T.criticalShort }, icon('lock', 14, 2.2)) : null, // house3d
      more,
      h('div.tile-level'));

    // Tap toggles; dragging sideways dims (HomeKit-style).
    let gesture = null;
    el.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('.tile-more') || ev.button !== 0) return;
      el.setPointerCapture(ev.pointerId);
      const s = state.lights[cfg.id];
      gesture = { x: ev.clientX, y: ev.clientY, start: s.on ? s.brightness : 0, moved: false, step: null };
      el.classList.add('pressed');
      if (isPhone && hasSheet()) {
        gesture.hold = setTimeout(() => {
          if (!gesture || gesture.moved) return;
          gesture = null;
          el.classList.remove('pressed');
          haptic('medium');
          openSheet({ kind: 'light', id: cfg.id });
        }, 420);
      }
    });
    el.addEventListener('pointermove', (ev) => {
      if (!gesture) return;
      const dx = ev.clientX - gesture.x;
      if (Math.hypot(dx, ev.clientY - gesture.y) > 8) clearTimeout(gesture.hold);
      // A mostly vertical move is the list being scrolled, not a dim.
      if (!gesture.moved && dimmable && Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(ev.clientY - gesture.y)) {
        gesture.moved = true;
        el.classList.add('dragging');
      }
      if (gesture.moved) {
        const b = clamp(gesture.start + dx / el.clientWidth, 0, 1);
        const step = Math.round(b * 20);
        if (step !== gesture.step) { if (gesture.step !== null) haptic('tick'); gesture.step = step; }
        store.setLight(cfg.id, b < 0.04 ? { on: false } : { on: true, brightness: b });
      }
    });
    const finish = (ev) => {
      if (!gesture) return;
      const tapped = !gesture.moved && ev.type === 'pointerup';
      clearTimeout(gesture.hold);
      gesture = null;
      el.classList.remove('pressed', 'dragging');
      if (tapped) toggleLight(cfg.id);
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    el.addEventListener('keydown', (ev) => {
      if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); toggleLight(cfg.id); }
    });

    // house3d: every store change and floor switch updates every card; one whose content did not
    // change writes nothing to the page (rewriting ~200 cards cost ~10 ms of style and layout on a laptop)
    let shown = '';
    return {
      el, cfg, kind: 'light',
      update() {
        const s = state.lights[cfg.id];
        const color = css(lightColor(s, tmp));
        const level = s.on ? String(s.brightness) : '0';
        // On a phone the group heading above the tile already names the room.
        const t = timers.get(cfg.id);
        const word = statusWord(tileStatus(el, cfg.id));
        let status = t ? T.tileOffIn(lightStatus(cfg, s), shortLeft(t.left)) : lightStatus(cfg, s);
        if (word) status = `${status} · ${word}`;
        const text = ui.room === 'all' && !isPhone ? `${status} · ${roomName.get(cfg.room)}` : status;
        const sheet = more ? hasSheet() : false;
        const key = `${s.on}|${color}|${level}|${text}|${Boolean(t)}|${sheet}`;
        if (key === shown) return;
        shown = key;
        el.classList.toggle('on', s.on);
        el.style.setProperty('--c', color);
        el.style.setProperty('--level', level);
        sub.textContent = text;
        el.setAttribute('aria-pressed', String(s.on));
        el.classList.toggle('timing', Boolean(t));
        if (more) more.hidden = !sheet;
      },
    };
  }

  function acTile(cfg) {
    const sub = h('div.tile-sub');
    const value = h('div.value');
    const bubble = h('div.bubble');
    const step = (d) => (e) => {
      e.stopPropagation();
      haptic('tick');
      const s = state.acs[cfg.id];
      store.setAC(cfg.id, { on: true, target: s.target + d });
    };
    const el = h('div.tile.ac', { role: 'button', tabindex: 0, 'aria-label': cfg.name, onclick: () => openSheet({ kind: 'ac', id: cfg.id }) },
      bubble,
      h('div.tile-text', h('div.tile-name', cfg.name), sub),
      cfg.critical ? h('span.tile-lock', { title: T.critical, 'aria-label': T.criticalShort }, icon('lock', 14, 2.2)) : null, // house3d
      h('div.stepper',
        h('button', { 'aria-label': T.cooler, onclick: step(-1) }, icon('minus', 15, 2.2)),
        value,
        h('button', { 'aria-label': T.warmer, onclick: step(1) }, icon('plus', 15, 2.2))),
      h('button.mini-power', { 'aria-label': T.acPower(cfg.name), onclick: (e) => {
        e.stopPropagation();
        const on = !state.acs[cfg.id].on;
        confirmPower(cfg, on, () => { haptic('medium'); store.setAC(cfg.id, { on }); });
      } }, icon('power', 16, 2.2)));
    el.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') openSheet({ kind: 'ac', id: cfg.id }); });
    let shownMode = null;
    let shown = '';
    return {
      el, cfg, kind: 'ac',
      update() {
        const s = state.acs[cfg.id];
        const word = statusWord(tileStatus(el, cfg.id));
        const text = T.acTile(!s.on ? T.offState : s.idle ? T.idle : MODE_LABEL[s.mode], s.roomTemp.toFixed(isPhone ? 0 : 1)) + (word ? ` · ${word}` : '');
        const key = `${s.on}|${s.idle}|${s.mode}|${s.target}|${text}`;
        if (key === shown) return; // nothing changed: no page writes (see lightTile)
        shown = key;
        el.classList.toggle('on', s.on);
        el.classList.toggle('idle', s.on && s.idle);
        el.style.setProperty('--c', MODE_COLORS[s.mode]);
        // house3d: a thermostat shows a thermometer, not the AC's mode icon
        if (shownMode !== s.mode) { bubble.replaceChildren(icon(cfg.type === 'thermostat' ? 'thermo' : s.mode, 19)); shownMode = s.mode; }
        value.textContent = `${s.target}°`;
        sub.textContent = text;
      },
    };
  }

  for (const cfg of config.acs) tiles.set(cfg.id, acTile(cfg));
  // house3d: a tile is something you can switch. A plain (unlinked) wall plate, or a dumb device
  // whose power source is not smart, has none; it is still in the 3D model.
  const linkedIds = new Set(config.lights.filter((l) => isLinked(l)).map((l) => l.id));
  const plateIds = new Set(config.lights.filter((l) => l.plate).map((l) => l.id));
  // A dumb device gets a tile only when a smart plate (switch / plug) powers it; rear speakers
  // that follow the soundbar do not need a tile of their own.
  const switchable = (l) => (l.plate ? linkedIds.has(l.id) : l.dumb ? linkedIds.has(l.poweredBy) && plateIds.has(l.poweredBy) : true);
  // house3d: many fixtures can share one entity (a circuit of downlights): one tile per entity.
  const tiledEntities = new Set();
  for (const cfg of config.lights) {
    if (!switchable(cfg)) continue;
    const entity = cfg.link?.id;
    if (entity && tiledEntities.has(entity)) continue;
    if (entity) tiledEntities.add(entity);
    tiles.set(cfg.id, lightTile(cfg));
  }

  function toggleLight(id) {
    const cfg = store.lightCfg.get(id);
    confirmPower(cfg, !state.lights[id].on, () => {
      haptic('light');
      world?.lights.get(id)?.bump();
      store.toggleLight(id);
    });
  }

  // house3d: asking before a switch. A TV or a soundbar (any media player) asks both ways unless
  // its plan says "confirm": false; any device with "confirmOff": true asks before going off.
  const isMediaCfg = (cfg) => ['tv', 'soundbar'].includes(cfg?.type) || (cfg?.link?.id || '').startsWith('media_player.');
  const needsConfirm = (cfg, on) => (cfg?.confirm === true || (isMediaCfg(cfg) && cfg?.confirm !== false)) || (!on && cfg?.confirmOff === true);
  function confirmPower(cfg, on, run) {
    if (!needsConfirm(cfg, on)) { run(); return; }
    const back = document.activeElement;
    const close = () => {
      confirmEl.classList.add('hidden');
      confirmEl.replaceChildren();
      back?.focus?.({ preventScroll: true });
    };
    const yes = h('button.pill.primary', { onclick: () => { close(); run(); } }, on ? T.turnOn : T.turnOff);
    confirmEl.replaceChildren(h('div.confirm-box', { role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'confirm-title' },
      h('div.confirm-title', { id: 'confirm-title' }, T.confirmPower(cfg.name, on)),
      h('div.confirm-actions',
        h('button.pill', { onclick: close }, T.cancel),
        yes)));
    confirmEl.classList.remove('hidden');
    confirmEl.onclick = (e) => { if (e.target === confirmEl) close(); };
    confirmEl.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    yes.focus({ preventScroll: true });
  }

  // house3d: the whole home's cards on several floors sit in one block per floor (.level-block,
  // built once, in floor order), the floor on show first by CSS order (.current): a floor switch
  // toggles that class on two blocks, and no card leaves the page, is styled again or replays its
  // entrance. A room's cards (ui.room) are laid out flat, as on a single floor.
  let floorBlocks = null; // [{ id, el, nodes }] of the floors with cards, made on first use
  let gridShows = null;   // 'floors' (the blocks) | 'flat'
  function tileNodes(levelId, add, labels) {
    const nodes = [];
    for (const room of config.rooms) {
      if (room.level !== levelId || (ui.room !== 'all' && room.id !== ui.room)) continue;
      const devices = [...tiles.values()].filter((t) => t.cfg.room === room.id);
      if (!devices.length) continue;
      if (labels) nodes.push(h('div.group-label', room.name));
      for (const t of [...devices.filter((d) => d.kind === 'ac'), ...devices.filter((d) => d.kind === 'light')]) nodes.push(add(t));
    }
    return nodes;
  }
  const hintNode = () => (isPhone && config.lights.some((l) => l.capabilities.length && inScope(l)) ? h('div.grid-hint', T.holdHint) : null);

  function layoutTiles() {
    if (!cardsShown()) { tilesDirty = true; return; }
    tilesDirty = false;
    let i = 0;
    const add = (t) => { t.el.style.setProperty('--i', i++); return t.el; };
    if (multiLevel && ui.room === 'all') {
      if (!floorBlocks) {
        floorBlocks = config.levels.map((level) => {
          const nodes = tileNodes(level.id, (t) => t.el, true);
          return nodes.length ? { id: level.id, el: h('div.grid.level-block'), nodes: [h('div.level-label', level.name), ...nodes] } : null;
        }).filter(Boolean);
      }
      for (const b of floorBlocks) b.el.classList.toggle('current', b.id === ui.level);
      if (gridShows !== 'floors') {
        // the cards come back from a room's flat list: the floor on show animates in first
        const order = [...floorBlocks].sort((a, b) => (b.id === ui.level) - (a.id === ui.level));
        for (const b of order) for (const n of b.nodes) if (n.classList.contains('tile')) add({ el: n });
        for (const b of floorBlocks) b.el.replaceChildren(...b.nodes);
        const hint = hintNode();
        grid.classList.add('by-floor');
        grid.replaceChildren(...(floorBlocks.length ? floorBlocks.map((b) => b.el) : [h('div.group-label', T.noDevices)]), ...(hint ? [hint] : []));
        gridShows = 'floors';
      }
      grid.parentElement.scrollTop = 0;
      return;
    }
    gridShows = 'flat';
    grid.classList.remove('by-floor');
    const levels = [...config.levels].sort((a, b) => (b.id === ui.level) - (a.id === ui.level));
    const nodes = levels.flatMap((level) => tileNodes(level.id, add, ui.room === 'all'));
    if (!nodes.length) nodes.push(h('div.group-label', T.noDevices));
    else { const hint = hintNode(); if (hint) nodes.push(hint); }
    grid.replaceChildren(...nodes);
    grid.parentElement.scrollTop = 0;
  }

  /* ---------- sheets ---------- */

  let sheetView = null;

  function openSheet(target) {
    ui.sheet = target;
    if (target.kind === 'group') groupHooks?.show(groupsById.get(target.id), true);
    sheetView = target.kind === 'display' ? displaySheet() : target.kind === 'ac' ? acSheet(target.id) : target.kind === 'group' ? groupSheet(target.id)
      : isMedia(store.lightCfg.get(target.id)) ? mediaSheet(target.id) : lightSheet(target.id);
    // a media player's volume, track and source change without the store knowing: refresh while open
    clearInterval(sheetTimer);
    if (sheetView.live) sheetTimer = setInterval(() => sheetView?.update(), 1000);
    sheet.replaceChildren(...sheetView.nodes);
    panel.classList.add('hidden');
    sheet.classList.remove('hidden');
    panel.inert = true;
    sheet.inert = false;
    card.classList.add('detail');
    hideTooltip();
    if (target.kind !== 'display') onFocus(target.kind === 'ac' ? target : { kind: 'room', id: store.lightCfg.get(target.kind === 'group' ? groupsById.get(target.id).members[0] : target.id).room });
    update();
    onLayout();
  }

  function closeSheet() {
    if (!ui.sheet) return false;
    clearInterval(sheetTimer);
    if (ui.sheet.kind === 'group') groupHooks?.show(groupsById.get(ui.sheet.id), false);
    ui.sheet = null;
    sheetView = null;
    sheet.classList.add('hidden');
    panel.classList.remove('hidden');
    panel.inert = false;
    sheet.inert = true;
    card.classList.remove('detail');
    onFocus(ui.room === 'all' ? null : { kind: 'room', id: ui.room });
    update();
    onLayout();
    return true;
  }

  function sheetHead(name, sub, powerBtn) {
    return h('div.sheet-head',
      h('button.round', { 'aria-label': T.back, onclick: closeSheet }, icon('back', 19, 2.2)),
      h('div.sheet-title', h('div.sheet-name', name), sub),
      powerBtn);
  }

  function bigNumber(unit) {
    const num = h('span.num');
    const el = h('div.big', num, h('small', unit));
    let shown = null;
    return {
      el,
      set(value, off) {
        el.classList.toggle('off', off);
        if (value === shown) return;
        if (shown !== null) {
          num.classList.remove('tick-up', 'tick-down');
          void num.offsetWidth;
          num.classList.add(value > shown ? 'tick-up' : 'tick-down');
        }
        num.textContent = value;
        shown = value;
      },
    };
  }

  function acSheet(id) {
    const cfg = store.acCfg.get(id);
    const s = () => state.acs[id];
    const set = (patch) => store.setAC(id, patch);
    const acCfgOf = store.acCfg.get(id);
    const sub = h('div.sheet-sub');
    const powerBtn = h('button.round.power', { 'aria-label': T.power, onclick: () => { const on = !s().on; confirmPower(acCfgOf, on, () => { haptic('medium'); set({ on }); }); } }, icon('power', 21, 2.2));
    const big = bigNumber('°C');
    const eco = h('button.toggle-chip', { onclick: () => { haptic('light'); set({ eco: !s().eco }); } }, icon('leaf', 17), T.eco, h('span.switch'));
    const slider = createSlider({
      min: cfg.min, max: cfg.max, value: s().target, gradient: TEMP_GRADIENT,
      labels: [`${cfg.min}°`, `${cfg.max}°`],
      onInput: (v) => set({ on: true, target: v }),
    });

    const features = () => store.acFeatures(id);
    const option = (key, label, labels, values, iconName) => {
      const value = h('div.option-value');
      let holder = h('span');
      const el = h('button.option', { onclick: () => {
        el.classList.add('open');
        openMenu(clip, el, values().map((v) => ({
          label: labels[v], selected: s()[key] === v, icon: s()[key] === v ? icon('check', 16, 2.4) : null,
          action: () => { haptic('light'); set(key === 'mode' ? { on: true, mode: v } : { [key]: v }); },
        })), { onClose: () => el.classList.remove('open') });
      } }, holder, h('span.corner', icon('down', 15, 2.2)), h('div.option-label', label), value);
      let shown = null;
      return {
        el,
        update() {
          value.textContent = labels[s()[key]];
          const ic = iconName || s().mode;
          if (shown !== ic) {
            const next = icon(ic, 24, 1.6);
            holder.replaceWith(next);
            holder = next;
            shown = ic;
          }
        },
      };
    };

    const mode = option('mode', T.modeLabel, MODE_LABEL, () => features().modes, null);
    const fan = option('fan', T.fanLabel, FAN_LABEL, () => features().fans, 'fan');
    const swing = option('swing', T.airflow, SWING_LABEL, () => AC_SWINGS, 'wind');
    const sleepValue = h('div.option-value');
    const sleep = h('button.option', { onclick: () => { haptic('light'); set({ sleep: !s().sleep }); } },
      icon('moon', 24, 1.6), h('span.corner.dot'), h('div.option-label', T.sleep), sleepValue);
    const options = h('div.options', mode.el, fan.el, sleep, swing.el);

    return {
      nodes: [
        sheetHead(cfg.name, sub, powerBtn),
        h('div.readout', big.el, eco),
        h('div.slider-row',
          h('button.round', { 'aria-label': T.cooler, onclick: () => { haptic('tick'); set({ on: true, target: s().target - 1 }); } }, icon('minus', 18, 2.2)),
          slider.el,
          h('button.round', { 'aria-label': T.warmer, onclick: () => { haptic('tick'); set({ on: true, target: s().target + 1 }); } }, icon('plus', 18, 2.2))),
        options,
      ],
      update() {
        const a = s();
        // A real AC only shows the controls it has a function for.
        const f = features();
        const shown = [[mode.el, f.modes.length > 0], [fan.el, f.fans.length > 0], [sleep, f.sleep], [swing.el, f.swing]];
        for (const [el, on] of shown) el.hidden = !on;
        eco.hidden = !f.eco;
        options.style.gridTemplateColumns = `repeat(${shown.filter(([, on]) => on).length || 1}, 1fr)`;
        powerBtn.classList.toggle('on', a.on);
        sub.replaceChildren(icon('thermo', 14), T.roomLabel, h('b', `${a.roomTemp.toFixed(1)}°C`),
          h('span.live', { style: { background: a.on ? MODE_COLORS[a.mode] : 'rgba(255,255,255,.25)', boxShadow: a.on && !a.idle ? `0 0 8px ${MODE_COLORS[a.mode]}` : 'none' } }));
        big.set(a.target, !a.on);
        slider.set(a.target);
        eco.classList.toggle('on', a.eco);
        mode.update(); fan.update(); swing.update();
        sleep.classList.toggle('active', a.sleep);
        sleepValue.textContent = a.sleep ? T.on : T.off;
      },
    };
  }

  // house3d: the Display sheet: this device's layout and graphics (changed live where possible),
  // a frame-rate measurement, and a full reload that picks up new versions of the dashboard.
  function displaySheet() {
    const sub = h('div.sheet-sub');
    const g = () => (world ? world.graphics : gfx());
    let fps = null;
    const apply = (patch) => {
      setGfx(patch);
      applyUiPrefs();
      if (world?.setGraphics(patch)) toast(T.needsReload);
      view.update();
    };
    const pills = (options, get, set) => {
      const row = h('div.disp-seg');
      const draw = () => row.replaceChildren(...options.map(([v, label]) => h(`button.pill${get() === v ? '.on' : ''}`, { onclick: () => { haptic('tick'); set(v); } }, label)));
      return { el: row, draw };
    };
    // house3d: "Lock to 60 fps": maxFps 60 / 0 (0 = draw on every screen refresh), live
    const fpsLock = (() => {
      const b = h('button.disp-toggle', { onclick: () => { haptic('tick'); apply({ maxFps: (g().maxFps || 0) > 0 ? 0 : 60 }); } },
        h('span.disp-knob'), h('span', h('b', '锁定 60 帧'), h('small', '即使在 90/120 Hz 屏幕上也最多每秒绘制 60 次：更流畅、更省电')));
      return { el: b, draw: () => b.classList.toggle('on', (g().maxFps || 0) > 0) };
    })();
    const toggle = (key, label, note) => {
      const b = h('button.disp-toggle', { onclick: () => { haptic('tick'); apply({ [key]: !g()[key] }); } }, h('span.disp-knob'), h('span', h('b', label), note ? h('small', note) : null));
      return { el: b, draw: () => b.classList.toggle('on', Boolean(g()[key])) };
    };
    const layout = pills([[null, '自动'], ['split', '左右并排'], ['stack', '上下堆叠']], layoutPin, (v) => { setLayoutPin(v); view.update(); });
    const home = pills([[null, '全屋'], ...[...roomButtons.keys()].filter((id) => id !== 'all').map((id) => [id, roomName.get(id)])],
      homeRoom, (v) => { setHomeRoom(v); if (v) goHome(); view.update(); });
    // house3d: the night look (three/nightlook.js), kept on this device, live
    const night = pills([['soft', '柔和'], ['bright', '明亮']], nightLook, (v) => { world?.setNightLook(setNightLook(v)); view.update(); });
    const preset = pills([['low', '省电'], ['balanced', '均衡'], ['full', '全效果'], ['device', '设备默认']],
      () => (!gfxCustomised() ? 'device' : Object.entries(GFX_PRESETS).find(([, p]) => Object.entries(p).every(([k, v]) => gfx()[k] === v))?.[0] || null),
      (v) => {
        const next = v === 'device' ? resetGfx() : setGfx(GFX_PRESETS[v]);
        applyUiPrefs();
        if (world?.setGraphics({ ...next })) toast(T.needsReload);
        view.update();
      });
    const res = pills([[0.75, '0.75×'], [1, '1×'], [1.5, '1.5×'], [2, '2×']], () => gfx().pixelRatio, (v) => apply({ pixelRatio: v }));
    // house3d: dynamic resolution (world.js): while the camera moves it draws as sharp as the frame
    // times allow, but never below this ratio; [相同] = always at the ratio above
    const motionRes = pills([[1, '1×'], [1.25, '1.25×'], [1.5, '1.5×'], [null, '相同']],
      () => (gfx().motionPixelRatio > 0 ? gfx().motionPixelRatio : null), (v) => apply({ motionPixelRatio: v }));
    // house3d: how the sharp image replaces the soft moving one (sharpFade ms; 0 = at once), live
    const sharpen = pills([[0, '立即'], [150, '150 ms'], [300, '300 ms']], () => gfx().sharpFade ?? 0, (v) => apply({ sharpFade: v }));
    const sunDetail = pills([[512, '低'], [1024, '中'], [2048, '高']], () => gfx().sunDetail, (v) => apply({ sunDetail: v }));
    // house3d: the render path's own switches (three/world.js, post.js, batch.js, shaderpatch.js)
    const shadowCap = pills([[0, '0'], [1, '1'], [2, '2'], [4, '4'], [8, '8']], () => gfx().lampShadowCap, (v) => apply({ lampShadowCap: v }));
    const msaa = pills([[0, '关'], [2, '2×'], [4, '4×']], () => gfx().msaa ?? 0, (v) => apply({ msaa: v }));
    const slots = pills([[4, '4'], [8, '8'], [16, '16'], [32, '32']], () => gfx().lightSlots, (v) => apply({ lightSlots: v }));
    const perfToggles = [
      fpsLock,
      toggle('batch', '合并静态部件', '墙体、家具和灯具合并绘制；刷新后生效'),
      toggle('lightCull', '灯光剔除', '照不到的地方不计算该灯，画面不变；刷新后生效'),
      toggle('fastShaders', '快速灯光阴影', '每盏灯 1 次阴影采样（原为 5 次）；刷新后生效'),
    ];
    const toggles = [
      toggle('glow', '光晕', '亮着的灯周围的光晕'),
      toggle('lampShadows', '灯光阴影', '阴影只在切换楼层、开关灯或墙体动过后重算一次'),
      toggle('sunShadows', '日光阴影'),
      toggle('windowLight', '窗户光线', '柔和的日光光束'),
      toggle('fxaa', '边缘平滑（FXAA）', '多重采样关闭时使用，几乎不耗性能'),
      toggle('taa', '移动时防闪烁（TAA）', '转动视角时栏杆、窗框、灯带边缘不再闪烁；停下后多画 4 帧回到清晰画面'),
      toggle('flatUI', '扁平控件', '三维画面上的按钮不加模糊和阴影，旧平板上快很多'),
    ];
    const fpsOut = h('span.disp-fps', '—');
    // house3d: world.graphics.fault: set when the GPU failed and the render path fell back
    const faultNote = h('p.timer-note.disp-note.disp-fault');
    // house3d: Benchmark = world.bench(4): the camera turns for 4 s; fps, frame times, draw calls
    const measureBtn = h('button.pill', {
      onclick: async () => {
        if (!world) return;
        measureBtn.disabled = true;
        fpsOut.textContent = '正在测量 4 秒…';
        fps = world.bench ? await world.bench(4) : { fps: await world.measure(3) };
        measureBtn.disabled = false;
        view.update();
      },
    }, icon('activity', 14), '性能测试');
    const refresh = h('button.pill.primary.disp-refresh', {
      onclick: () => { try { window.parent.location.reload(); } catch { location.reload(); } },
    }, icon('rotate', 14), '刷新面板（加载更新）');
    const nodes = [sheetHead('显示设置', sub, null),
      h('div.field-label', h('span', '布局')), layout.el,
      h('div.field-label', h('span', '本设备默认房间')), home.el,
      h('p.timer-note.disp-note', '控制面板打开时显示该房间，2 分钟无操作后回到该房间。'),
      h('div.field-label', h('span', '夜景')), night.el,
      h('p.timer-note.disp-note', '柔和：更暗更暖，光晕小；明亮：地面更亮、亮灯光晕更大、花园更清楚。'),
      h('div.field-label', h('span', '本设备画质')), preset.el,
      h('div.field-label', h('span', '静止时分辨率（每屏幕点像素数）')), res.el,
      h('div.field-label', h('span', '移动时最低分辨率（按帧时间自动调整）')), motionRes.el,
      h('div.field-label', h('span', '停止后变清晰')), sharpen.el,
      h('div.disp-toggles', toggles.map((t) => t.el)),
      h('div.field-label', h('span', '日光阴影精度')), sunDetail.el,
      h('div.field-label', h('span', '性能')),
      h('div.disp-toggles', perfToggles.map((t) => t.el)),
      h('div.field-label', h('span', '投射阴影的灯，最多')), shadowCap.el,
      h('div.field-label', h('span', '同时照明的灯光数（其余灯只发光，房间亮度由「房间光」补足）')), slots.el,
      h('div.field-label', h('span', '多重采样抗锯齿（MSAA，旧平板较吃力）')), msaa.el,
      h('div.disp-row', measureBtn, fpsOut),
      faultNote,
      refresh,
      h('div.sheet-note', '仅保存在本设备。刷新会重新加载面板和三维模型，无需清除应用缓存即可看到新版本。')];
    const view = {
      nodes,
      update() {
        const cur = g();
        layout.draw(); home.draw(); night.draw(); preset.draw(); res.draw(); motionRes.draw(); sharpen.draw(); sunDetail.draw(); shadowCap.draw(); msaa.draw(); slots.draw();
        for (const t of [...toggles, ...perfToggles]) t.draw();
        sub.replaceChildren(`${QUALITY.gpu || '未知显卡'} · 启动为 ${TIER_NAMES[QUALITY.tier]} (${QUALITY.source})`);
        faultNote.hidden = !cur.fault;
        faultNote.textContent = cur.fault ? `画质已降级：${cur.fault}。刷新可重试。` : '';
        const size = cur.size ? `${cur.size[0]}×${cur.size[1]}` : '';
        const b = fps;
        fpsOut.textContent = b == null ? `绘制 ${size}， ${cur.drawnPixelRatio ?? '?'}×（屏幕 ${window.devicePixelRatio || 1}×）`
          : [`${b.fps} fps`, b.frameP90 != null ? `p90 ${b.frameP90} ms` : null, b.calls != null ? `${b.calls} 次绘制` : null,
            b.cpuMed != null ? `CPU ${b.cpuMed} ms` : null,
            b.renderPixelRatio ? `移动时 ${b.renderPixelRatio}×（${size}）` : `${size} at ${cur.drawnPixelRatio}×`,
            b.fastShaders ? `快速着色器 ${Object.values(b.fastShaders).filter(Boolean).length}/${Object.keys(b.fastShaders).length}` : null].filter(Boolean).join(' · ');
      },
    };
    return view;
  }

  // house3d: the sheet of a TV or a soundbar (a linked media_player): power (with the confirmation),
  // volume and mute, play/pause and skip, input source and sound mode, read live from Home Assistant.
  // house3d: the TV backlight follows the top of the picture (tools/onn/topcolor.sh on the Onn):
  // its switch, and the two helpers the script reads (how often it samples, how tall the top band is).
  // The "Onn topcolor keeper" automation passes them on to the TV while it is on.
  // The TV item's `tvColour: { interval, band, light, target, fade }` (written by tools/tv_setup.py) names its helpers
  // and the plan id of its lamp (whose `follow` is the switch); without it, these helpers and the first lamp with `follow`.
  // `target` is an input_select of light entity ids: the follow automation reads it for every colour, so picking a
  // lamp here swaps which light follows. `fade` (ms) is a native fade for lamps without a step script that are not
  // KAJPLATS; step scripts get none (Tapo ignores it), a KAJPLATS a guarded 0.4 s through its step script.
  const TV_COLOUR = { interval: 'input_number.tv_colour_interval', band: 'input_number.tv_colour_band',
    target: 'input_select.tv_backlight_target', fade: 'input_select.tv_colour_fade' };
  const tvColourIds = (tv) => (tv?.tvColour ? { ...tv.tvColour } : { ...TV_COLOUR });
  const tvFollower = (tv) => (tv?.tvColour ? config.lights.find((l) => l.id === tv.tvColour.light && l.follow) : config.lights.find((l) => l.follow));
  const colourLamps = () => config.lights.filter((l) => (l.capabilities || []).includes('color') && l.link?.service === 'homeassistant' && String(l.link.id || '').startsWith('light.'));
  const stepsOnly = (eid) => Boolean(entityState(`script.lamp_step_${String(eid).split('.')[1]}`)) || /KAJPLATS/i.test(deviceModel(eid));
  // the follow switch on a lamp's sheet: the TV whose target is this lamp now; the plan's `follow` lamp of a TV with
  // a target helper loses it once another lamp is picked (other `follow` uses stay)
  function followSwitchFor(cfg) {
    let claimed = false;
    for (const tv of config.lights) {
      if (tv.type !== 'tv') continue;
      const f = tvFollower(tv);
      const target = entityState(tvColourIds(tv).target)?.state;
      if (!f || !target) continue;
      if (target === cfg.link?.id) return f.follow;
      if (f.id === cfg.id) claimed = true;
    }
    return claimed ? null : cfg.follow || null;
  }
  function tvColourSection(tv) {
    const ids = tvColourIds(tv);
    if (!entityState(ids.interval) && !entityState(ids.band)) return null;
    const follower = tvFollower(tv);
    const set = (eid, value) => serviceCall('input_number', 'set_value', { value }, eid).catch((e) => toast(e.message || String(e), 'error'));
    const lampName = (eid) => config.lights.find((l) => l.link?.id === eid)?.name || entityState(eid)?.attributes?.friendly_name || eid;
    const targetNow = () => (entityState(ids.target) ? entityState(ids.target).state : null);
    const followName = h('b');
    const followBtn = follower ? h('button.disp-toggle', {
      onclick: (e) => { haptic('tick'); e.currentTarget.classList.toggle('on'); serviceCall('input_boolean', 'toggle', {}, follower.follow).catch((er) => toast(er.message || String(er), 'error')); },
    }, h('span.disp-knob'), h('span', followName, h('small', T.followTvNote))) : null;
    // which light follows: options the helper lacks are added first
    const pick = async (eid) => {
      const opts = entityState(ids.target)?.attributes?.options || [];
      try {
        if (!opts.includes(eid)) await serviceCall('input_select', 'set_options', { options: [...opts, eid] }, ids.target);
        await serviceCall('input_select', 'select_option', { option: eid }, ids.target);
      } catch (e) { toast(e.message || String(e), 'error'); }
    };
    const targetLabel = h('div.field-label', h('span', T.followLamp));
    const targetRow = h('div.tv-target');
    let targetShown = null;
    const drawTarget = () => {
      const cur = targetNow();
      targetLabel.style.display = targetRow.style.display = cur == null ? 'none' : '';
      const lamps = colourLamps();
      const key = JSON.stringify([cur, lamps.map((l) => [l.id, l.name])]);
      if (cur == null || key === targetShown) return;
      targetShown = key;
      const choices = lamps.filter((l, i) => lamps.findIndex((m) => m.link.id === l.link.id) === i).map((l) => [l.link.id, l.name]);
      if (!choices.some(([e]) => e === cur)) choices.push([cur, lampName(cur)]);
      if (choices.length <= 4) {
        targetRow.replaceChildren(h('div.disp-seg', ...choices.map(([e, name]) => h(`button.pill${e === cur ? '.on' : ''}`, { onclick: () => { haptic('tick'); pick(e); } }, name))));
      } else {
        const sel = h('select.media-select', { 'aria-label': T.followLamp, onchange: () => pick(sel.value) }, ...choices.map(([e, name]) => h('option', { value: e }, name)));
        sel.value = cur;
        targetRow.replaceChildren(sel);
      }
    };
    const choice = (eid, options) => {
      const row = h('div.disp-seg');
      let shown = null;
      const draw = () => {
        const v = Number(entityState(eid)?.state);
        if (v === shown) return;
        shown = v;
        row.replaceChildren(...options.map(([val, label]) => h(`button.pill${v === val ? '.on' : ''}`, { onclick: () => { haptic('tick'); set(eid, val); } }, label)));
      };
      return { row, draw };
    };
    const every = choice(ids.interval, [[0, T.fastest], [0.5, '0.5 秒'], [1, '1 秒'], [2, '2 秒'], [5, '5 秒']]);
    const band = choice(ids.band, [[10, '10 %'], [15, '15 %'], [25, '25 %'], [40, '40 %']]);
    const fade = choice(ids.fade, [[0, T.fadeOff], [150, '150 ms'], [300, '300 ms']]);
    const fadeLabel = h('div.field-label', h('span', T.fade));
    const fadeNote = h('p.timer-note', T.cantFade);
    const everyLabel = h('span');
    const bandLabel = h('span');
    const el = h('div.tv-colour', followBtn, targetLabel, targetRow, // house3d: the fade is an HA dropdown (input_select), not shown here
      h('div.field-label', h('span', T.sampleEvery), everyLabel), every.row,
      h('div.field-label', h('span', T.topBand), bandLabel), band.row,
      h('p.timer-note', T.tvNote));
    return {
      el,
      update() {
        followBtn?.classList.toggle('on', entityState(follower.follow)?.state === 'on');
        const cur = targetNow();
        if (followBtn) followName.textContent = T.followsPicture(cur ? lampName(cur) : follower.name);
        drawTarget();
        const fades = Boolean(cur && entityState(ids.fade));
        const can = fades && !stepsOnly(cur);
        fadeLabel.style.display = fade.row.style.display = can ? '' : 'none';
        fadeNote.style.display = fades && !can ? '' : 'none';
        if (fades && !can) {
          fadeNote.textContent = /KAJPLATS/i.test(deviceModel(cur))
            ? T.kajFade : T.cantFade;
        }
        if (can) fade.draw();
        every.draw(); band.draw();
        const iv = Number(entityState(ids.interval)?.state);
        const b = Number(entityState(ids.band)?.state);
        everyLabel.textContent = Number.isFinite(iv) ? T.sampleNow(iv) : '—';
        bandLabel.textContent = Number.isFinite(b) ? T.bandNow(b) : '—';
      },
    };
  }

  function mediaSheet(id) {
    const cfg = store.lightCfg.get(id);
    const entity = cfg.link.id;
    const st = () => entityState(entity);
    const call = (service, data) => mediaCall(entity, service, data).catch((e) => toast(T.errRefused(cfg.name, e.message || e.code || e), 'error'));
    const sub = h('div.sheet-sub');
    const powerBtn = h('button.round.power', { 'aria-label': T.power, onclick: () => toggleLight(id) }, icon('power', 21, 2.2));
    const big = bigNumber('%');
    const nodes = [sheetHead(cfg.name, sub, powerBtn), h('div.readout', big.el)];
    let pending = 0; // ignore Home Assistant's (older) volume for a moment after a drag
    const volume = createSlider({
      min: 0, max: 100, value: Math.round((st()?.attributes?.volume_level ?? 0) * 100), gradient: DIM_GRADIENT, detent: 5,
      onInput: (v) => { pending = Date.now(); big.set(v, false); clearTimeout(volume.t); volume.t = setTimeout(() => call('volume_set', { volume_level: v / 100 }), 150); },
    });
    const mute = h('button.round', { 'aria-label': T.mute, onclick: () => { haptic('tick'); call('volume_mute', { is_volume_muted: !st()?.attributes?.is_volume_muted }); } }, icon('speaker', 18));
    const volRow = h('div.slider-row', mute, volume.el,
      h('button.round', { 'aria-label': T.louder, onclick: () => { haptic('tick'); call('volume_up'); } }, icon('plus', 18)));
    const transport = h('div.media-transport',
      h('button.round', { 'aria-label': T.previous, onclick: () => call('media_previous_track') }, icon('skipBack', 18, 2.2)),
      h('button.round.play', { 'aria-label': T.playPause, onclick: () => { haptic('light'); call('media_play_pause'); } }, icon('play', 20, 2.2)),
      h('button.round', { 'aria-label': T.next, onclick: () => call('media_next_track') }, icon('skipFwd', 18, 2.2)));
    const playBtn = transport.children[1];
    const source = h('select.media-select', { onchange: () => call('select_source', { source: source.value }) });
    const soundMode = h('select.media-select', { onchange: () => call('select_sound_mode', { sound_mode: soundMode.value }) });
    const sourceRow = h('label.media-field', h('span', T.input), source);
    const modeRow = h('label.media-field', h('span', T.soundMode), soundMode);
    const now = h('div.sheet-note');
    // house3d: a TV remote: keys through a remote entity (Android TV Remote: DPAD_UP…), volume
    // through a script (e.g. the soundbar's CEC-over-ADB step script, steps: ±1). Arrows and volume
    // repeat while held.
    let remoteEl = null;
    let volEntity = null, vTrack = null, vPct = null, muteKey = null, remotePlay = null;
    if (cfg.remote || cfg.volumeScript) {
      const key = (k) => serviceCall('remote', 'send_command', { command: k }, cfg.remote).catch((e) => toast(T.remoteErr(e.message || e.code || e), 'error'));
      const vol = (n) => (cfg.volumeScript
        ? serviceCall('script', cfg.volumeScript.replace(/^script\./, ''), { steps: n })
        : mediaCall(entity, n > 0 ? 'volume_up' : 'volume_down')).catch((e) => toast(T.volumeErr(e.message || e.code || e), 'error'));
      const repeat = (label, ico, run, cls = '') => {
        let t = 0;
        const stop = () => { clearInterval(t); t = 0; };
        return h(`button.round${cls}`, {
          'aria-label': label,
          onpointerdown: (e) => { e.preventDefault(); haptic('tick'); run(); stop(); t = setInterval(run, 260); },
          onpointerup: stop, onpointerleave: stop, onpointercancel: stop,
          oncontextmenu: (e) => e.preventDefault(),
        }, ico);
      };
      const tap = (label, ico, run, cls = '') => h(`button.round${cls}`, { 'aria-label': label, onclick: () => { haptic('light'); run(); } }, ico);
      // house3d: shaped like a remote: a round D-pad with OK in the middle, the keys under it, and a
      // volume rocker beside it (+ on top, - at the bottom). With a volume script the level lives on
      // the soundbar in the same room: the rocker shows it, and dragging its track sets it there.
      volEntity = cfg.volumeScript
        ? config.lights.find((l) => l.type === 'soundbar' && l.room === cfg.room && l.link?.service === 'homeassistant' && l.link.id.startsWith('media_player.'))?.link.id || null
        : entity;
      const volTarget = volEntity;
      vTrack = h('div.vol-track', h('i.vol-fill'));
      vPct = h('span.vol-pct', '');
      muteKey = h('button.vol-mute', {
        'aria-label': T.mute, onclick: () => {
          if (!volTarget) return;
          haptic('tick');
          mediaCall(volTarget, 'volume_mute', { is_volume_muted: !entityState(volTarget)?.attributes?.is_volume_muted }).catch((e) => toast(T.muteErr(e.message || e.code || e), 'error'));
        },
      }, icon('volume', 20, 2));
      let drag = null;
      const levelAt = (ev) => { const r = vTrack.getBoundingClientRect(); return clamp(1 - (ev.clientY - r.top) / r.height, 0, 1); };
      const setLevel = (v) => { pending = Date.now(); vTrack.style.setProperty('--v', String(v)); vPct.textContent = `${Math.round(v * 100)}%`; };
      vTrack.addEventListener('pointerdown', (ev) => {
        if (!volTarget || entityState(volTarget)?.attributes?.volume_level == null) return;
        ev.preventDefault(); vTrack.setPointerCapture(ev.pointerId); drag = true; setLevel(levelAt(ev));
      });
      vTrack.addEventListener('pointermove', (ev) => { if (drag) setLevel(levelAt(ev)); });
      const endDrag = (ev) => {
        if (!drag) return;
        drag = null;
        const v = levelAt(ev);
        setLevel(v); haptic('tick');
        mediaCall(volTarget, 'volume_set', { volume_level: Math.round(v * 100) / 100 }).catch((e) => toast(T.volumeErr(e.message || e.code || e), 'error'));
      };
      vTrack.addEventListener('pointerup', endDrag);
      vTrack.addEventListener('pointercancel', () => { drag = null; });
      const dpad = cfg.remote ? h('div.dpad-ring',
        repeat(T.up, icon('up', 26, 2.4), () => key('DPAD_UP'), '.arrow.up'),
        repeat(T.left, icon('back', 26, 2.4), () => key('DPAD_LEFT'), '.arrow.left'),
        repeat(T.right, icon('next', 26, 2.4), () => key('DPAD_RIGHT'), '.arrow.right'),
        repeat(T.down, icon('down', 26, 2.4), () => key('DPAD_DOWN'), '.arrow.down'),
        tap(T.ok, h('span', T.ok), () => key('DPAD_CENTER'), '.ok')) : null;
      remotePlay = cfg.remote ? tap(T.playPause, icon('play', 20, 2.2), () => key('MEDIA_PLAY_PAUSE')) : null;
      const keys = cfg.remote ? h('div.remote-keys',
        tap(T.tvBack, icon('undo', 20, 2.2), () => key('BACK')),
        tap(T.tvHome, icon('home', 20, 2), () => key('HOME')),
        remotePlay) : null;
      remoteEl = h('div.remote-body',
        h('div.remote-main', dpad, keys),
        h('div.vol-pill',
          muteKey,
          repeat(T.volumeUp, icon('plus', 20, 2.4), () => vol(1), '.vol-key'),
          vTrack,
          repeat(T.volumeDown, icon('minus', 20, 2.4), () => vol(-1), '.vol-key'),
          vPct));
    }
    const tvColour = cfg.type === 'tv' ? tvColourSection(cfg) : null; // house3d
    const volLabel = h('div.field-label', h('span', T.volume));
    const playLabel = h('div.field-label', h('span', T.playback));
    nodes.push(...(remoteEl ? [h('div.field-label', h('span', T.remote)), remoteEl] : []), volLabel, volRow, playLabel, transport,
      ...(tvColour ? [h('div.field-label', h('span', T.backlight)), tvColour.el] : []), sourceRow, modeRow, now);
    const fill = (sel, list, cur) => {
      const key = JSON.stringify(list);
      if (sel.dataset.key !== key) { sel.dataset.key = key; sel.replaceChildren(...list.map((x) => h('option', { value: x }, x))); }
      if (cur != null && document.activeElement !== sel) sel.value = cur;
    };
    return {
      nodes,
      live: true,
      update() {
        const s = st();
        const a = s?.attributes || {};
        const on = state.lights[id].on;
        powerBtn.classList.toggle('on', on);
        const what = [a.app_name, a.media_title].filter(Boolean).join(' · ');
        sub.replaceChildren(roomName.get(cfg.room), ' · ', h('b', !s ? T.notFound : T.mediaState[s.state] || s.state),
          what ? ` · ${what}` : '');
        const hasVol = a.volume_level != null && !cfg.volumeScript;
        // house3d: with a remote, volume lives on the remote's rocker; no separate (orphaned) section
        const volSection = hasVol && !remoteEl;
        volRow.style.display = volLabel.style.display = volSection ? '' : 'none';
        if (volSection && Date.now() - pending > 2500) { volume.set(Math.round(a.volume_level * 100)); big.set(Math.round(a.volume_level * 100), !on || a.is_volume_muted); }
        if (!volSection) big.set(on ? 100 : 0, !on);
        nodes[1].style.display = remoteEl ? 'none' : ''; // the big % readout: the rocker shows the level
        mute.classList.toggle('on', Boolean(a.is_volume_muted));
        const playing = s?.state === 'playing';
        playBtn.replaceChildren(icon(playing ? 'pause' : 'play', 20, 2.2));
        remotePlay?.replaceChildren(icon(playing ? 'pause' : 'play', 20, 2.2));
        const media = ['playing', 'paused', 'buffering'].includes(s?.state) || Boolean(a.media_title);
        playLabel.style.display = transport.style.display = media ? '' : 'none';
        if (vTrack) {
          const vs = volEntity ? entityState(volEntity)?.attributes || {} : {};
          const known = vs.volume_level != null;
          vTrack.classList.toggle('unknown', !known);
          if (known && Date.now() - pending > 2500) { vTrack.style.setProperty('--v', String(vs.volume_level)); vPct.textContent = vs.is_volume_muted ? T.muted : `${Math.round(vs.volume_level * 100)}%`; }
          if (!known) vPct.textContent = '';
          muteKey.replaceChildren(icon(vs.is_volume_muted ? 'muted' : 'volume', 20, 2));
          muteKey.classList.toggle('on', Boolean(vs.is_volume_muted));
        }
        sourceRow.style.display = Array.isArray(a.source_list) && a.source_list.length ? '' : 'none';
        if (Array.isArray(a.source_list)) fill(source, a.source_list, a.source);
        modeRow.style.display = Array.isArray(a.sound_mode_list) && a.sound_mode_list.length ? '' : 'none';
        if (Array.isArray(a.sound_mode_list)) fill(soundMode, a.sound_mode_list, a.sound_mode);
        now.textContent = s ? `${entity}${a.source ? T.inputNow(a.source) : ''}` : T.notInHa(entity);
        tvColour?.update();
      },
    };
  }

  // house3d: a Home Assistant group's sheet: the lamp sheet, for all its members at once.
  function groupSheet(gid) {
    const g = groupsById.get(gid);
    const members = g.members.filter((m) => state.lights[m]);
    const caps = [...new Set(members.flatMap((m) => store.lightCfg.get(m).capabilities))];
    const lead = () => state.lights[members.find((m) => state.lights[m].on) || members[0]];
    return lightSheet(members[0], {
      name: g.name, caps, s: lead,
      set: (patch) => { for (const m of members) store.setLight(m, patch); },
      toggle: () => { haptic('light'); const on = !members.some((m) => state.lights[m].on); switchGroup(g, on); },
      sub: () => { const n = members.filter((m) => state.lights[m].on).length; return [T.groupSub(members.length), ' · ', h('b', T.groupOn(n))]; },
    });
  }

  // house3d: a device's auto-off timer in its sheet: time left (and a draining bar) while it runs,
  // and the timer's own controls: a plug's auto-off (on/off, minutes), a countdown (start/cancel).
  function timerSection(id) {
    const src = timerSources.get(id);
    if (!src) return null;
    const label = h('span.timer-text');
    const bar = h('i');
    const call = (domain, service, data, entity) => serviceCall(domain, service, data, entity).catch((e) => toast(e.message || String(e), 'error'));
    const parts = [h('div.timer-line', icon('clock', 15, 2.2), label), h('div.timer-bar', bar)];
    let autoBtn = null;
    let minsLabel = null;
    const tp = src.tplink;
    if (tp?.enabled || tp?.minutes) {
      const row = [];
      if (tp.enabled) {
        autoBtn = h('button.disp-toggle.timer-auto', { onclick: () => { haptic('tick'); call('switch', 'toggle', {}, tp.enabled); } },
          h('span.disp-knob'), h('span', h('b', T.autoOff), h('small', T.autoOffNote)));
        row.push(autoBtn);
      }
      if (tp.minutes) {
        minsLabel = h('span.timer-mins');
        const step = (d) => () => {
          const n = entityState(tp.minutes);
          const a = n?.attributes || {};
          const v = Math.min(a.max ?? 1440, Math.max(a.min ?? 1, (Number(n?.state) || 0) + d));
          haptic('tick');
          call('number', 'set_value', { value: v }, tp.minutes);
        };
        row.push(h('div.timer-step',
          h('button.round', { 'aria-label': T.less15, onclick: step(-15) }, icon('minus', 16, 2.4)),
          minsLabel,
          h('button.round', { 'aria-label': T.more15, onclick: step(15) }, icon('plus', 16, 2.4))));
      }
      parts.push(...row);
    }
    if (src.countdown) {
      const n = () => entityState(src.countdown);
      const unit = () => ({ s: 1, sec: 1, min: 60, h: 3600 }[n()?.attributes?.unit_of_measurement] || 1);
      const start = (sec) => () => { haptic('light'); call('number', 'set_value', { value: Math.round(sec / unit()) }, src.countdown); };
      parts.push(h('div.timer-pills', h('span.timer-pre', T.offIn),
        h('button.pill', { onclick: start(30 * 60) }, T.min30), h('button.pill', { onclick: start(3600) }, T.h1),
        h('button.pill', { onclick: start(2 * 3600) }, T.h2), h('button.pill', { onclick: start(0) }, T.cancel)));
    }
    for (const a of src.autos) parts.push(h('p.timer-note', T.autoNote(a.name, spoken(a.delay))));
    const el = h('div.timer-box', ...parts);
    return {
      el,
      update() {
        const t = timers.get(id);
        el.classList.toggle('running', Boolean(t));
        if (t) {
          label.replaceChildren(T.turnsOffIn, h('b', longLeft(t.left)), T.turnsOffAfter, h('span.timer-how', ` · ${t.how}`));
          bar.style.width = `${Math.max(0, Math.min(100, (t.left / t.total) * 100))}%`;
        } else {
          const en = tp?.enabled ? entityState(tp.enabled)?.state === 'on' : Boolean(tp);
          const mins = Number(entityState(tp?.minutes)?.state);
          label.replaceChildren(tp && en && mins > 0 ? T.autoOffAfter(spoken(mins * 60))
            : src.autos.length ? T.autoByAutomation : tp && !en ? T.autoOffIsOff : T.noTimer);
          bar.style.width = '0%';
        }
        autoBtn?.classList.toggle('on', entityState(tp.enabled)?.state === 'on');
        if (minsLabel) { const m = Number(entityState(tp.minutes)?.state); minsLabel.textContent = Number.isFinite(m) ? T.afterMins(spoken(m * 60)) : '—'; }
      },
    };
  }

  function lightSheet(id, group = null) {
    const cfg = group ? { ...store.lightCfg.get(id), name: group.name, capabilities: group.caps } : store.lightCfg.get(id);
    const s = group ? group.s : () => state.lights[id];
    const set = group ? group.set : (patch) => store.setLight(id, patch);
    const caps = cfg.capabilities;
    const sub = h('div.sheet-sub');
    const powerBtn = h('button.round.power', { 'aria-label': T.power, onclick: () => (group ? group.toggle() : toggleLight(id)) }, icon('power', 21, 2.2));
    const big = bigNumber('%');
    const nodes = [sheetHead(cfg.name, sub, powerBtn), h('div.readout', big.el)];
    const sliders = {};

    if (caps.includes('brightness')) {
      sliders.brightness = createSlider({
        min: 5, max: 100, value: Math.round(s().brightness * 100), gradient: DIM_GRADIENT, detent: 5,
        onInput: (v) => set({ on: true, brightness: v / 100 }),
      });
      nodes.push(h('div.slider-row',
        h('button.round', { 'aria-label': T.dimmer, onclick: () => { haptic('tick'); set({ on: true, brightness: s().brightness - 0.1 }); } }, icon('dim', 18)),
        sliders.brightness.el,
        h('button.round', { 'aria-label': T.brighter, onclick: () => { haptic('tick'); set({ on: true, brightness: s().brightness + 0.1 }); } }, icon('bright', 18))));
    }
    let kelvinLabel = null;
    if (caps.includes('temp')) {
      kelvinLabel = h('span');
      sliders.temp = createSlider({
        min: 2200, max: 6500, step: 100, value: s().temp, gradient: KELVIN_GRADIENT, compact: true, detent: 500,
        onInput: (v) => set({ on: true, temp: v }),
      });
      nodes.push(h('div.field-label', h('span', T.colourTemp), kelvinLabel), h('div.slider-row', sliders.temp.el));
    }
    // house3d: a lamp whose colour can follow something else (an input_boolean in HA, e.g. the TV
    // backlight following the TV picture): a switch for it at the top of the sheet.
    // house3d: with a swappable TV backlight (tvColour.target), the switch sits on the lamp that follows now.
    let followBtn = null;
    const followId = group ? null : followSwitchFor(cfg);
    if (followId) {
      followBtn = h('button.disp-toggle.follow', { onclick: () => { haptic('tick'); followBtn.classList.toggle('on'); serviceCall('input_boolean', 'toggle', {}, followId).catch((e) => toast(e.message || String(e), 'error')); } },
        h('span.disp-knob'), h('span', h('b', cfg.followLabel || T.followTv), h('small', T.followTvNote)));
      nodes.push(followBtn);
    }
    const timerBox = group ? null : timerSection(id);
    if (timerBox) nodes.push(timerBox.el);
    let swatches = [];
    let pad = null;
    let colorLabel = null;
    if (caps.includes('color')) {
      colorLabel = h('span');
      pad = createColorPad({ value: s().color, onInput: (c) => set({ on: true, color: c }) });
      swatches = SWATCHES.map((c) => h('button.swatch', { 'aria-label': T.colourOf(c), vars: { '--sw': c }, onclick: () => { haptic('light'); set({ on: true, color: c }); } }));
      nodes.push(h('div.field-label', h('span', T.colour), colorLabel), pad.el, h('div.swatches', swatches));
    } else {
      nodes.push(h('div.sheet-note', icon(cfg.type, 20),
        T.lightNote(roomName.get(cfg.room))));
    }

    return {
      nodes,
      live: Boolean(followBtn), // house3d: the follow switch is an HA helper the store doesn't watch
      update() {
        const l = s();
        powerBtn.classList.toggle('on', l.on);
        if (followBtn) followBtn.classList.toggle('on', entityState(followId)?.state === 'on');
        timerBox?.update();
        if (group) sub.replaceChildren(...group.sub());
        else sub.replaceChildren(roomName.get(cfg.room), ' · ', h('b', l.on ? T.onState : T.offState));
        big.set(caps.includes('brightness') ? Math.round(l.brightness * 100) : l.on ? 100 : 0, !l.on);
        sliders.brightness?.set(Math.round(l.brightness * 100));
        sliders.temp?.set(l.temp);
        if (kelvinLabel) kelvinLabel.textContent = l.color ? '—' : `${l.temp} K`;
        swatches.forEach((el, i) => el.classList.toggle('selected', l.color?.toLowerCase() === SWATCHES[i]));
        pad?.set(l.color);
        if (colorLabel) colorLabel.textContent = l.color ? l.color.toUpperCase() : T.white;
      },
    };
  }

  /* ---------- tooltip ---------- */

  function hideTooltip() { tooltip.classList.remove('show'); }

  function showTooltip(hit) {
    if (!hit) { hideTooltip(); return; }
    let name;
    let status;
    let on;
    let color;
    if (hit.kind === 'light') {
      const cfg = store.lightCfg.get(hit.id);
      const s = state.lights[hit.id];
      name = cfg.name; status = lightStatus(cfg, s); on = s.on; color = css(lightColor(s, tmp));
    } else {
      const cfg = store.acCfg.get(hit.id);
      const s = state.acs[hit.id];
      name = cfg.name; status = s.on ? `${s.idle ? T.idle : MODE_LABEL[s.mode]} ${s.target}°` : T.offState; on = s.on && !s.idle; color = MODE_COLORS[s.mode];
    }
    tooltip.replaceChildren(h('i.dot'), name, h('span', status));
    tooltip.classList.toggle('on', on);
    tooltip.style.setProperty('--dot', color);
    tooltip.style.left = `${clamp(hit.x, 70, card.clientWidth - 70)}px`;
    tooltip.style.top = `${Math.max(64, hit.y)}px`;
    tooltip.classList.add('show');
  }

  /* ---------- derived state ---------- */

  function mood() {
    if (ui.sheet?.kind === 'ac') {
      const a = state.acs[ui.sheet.id];
      if (!a.on) return NAVY.clone().multiplyScalar(0.8);
      if (a.mode === 'cool' || a.mode === 'heat' || a.mode === 'auto') return acTemperatureColor(a.target, store.acCfg.get(ui.sheet.id));
      return new THREE.Color(MODE_COLORS[a.mode]).multiplyScalar(0.38);
    }
    const sum = new THREE.Color(0, 0, 0);
    let weight = 0;
    for (const cfg of config.lights) {
      const s = state.lights[cfg.id];
      if (!s.on) continue;
      const w = cfg.capabilities.includes('brightness') ? s.brightness : 1;
      lightColor(s, tmp);
      sum.r += tmp.r * w; sum.g += tmp.g * w; sum.b += tmp.b * w;
      weight += w;
    }
    if (!weight) return NAVY.clone();
    sum.multiplyScalar(0.42 / weight);
    return NAVY.clone().lerp(sum, clamp(weight / 3.5, 0.25, 0.8));
  }

  const coverCfgs = config.lights.filter((l) => l.type === 'curtain' || l.type === 'skylight');
  function update() {
    const lights = lamps.map((l) => state.lights[l.id]);
    const onCount = lights.filter((l) => l.on).length;
    const acsOn = Object.values(state.acs).filter((a) => a.on);
    const anyOn = onCount > 0 || acsOn.length > 0;
    // house3d: curtains open at a glance (the private position of a day-night shade counts as closed)
    const coversOpen = coverCfgs.filter((c) => state.lights[c.id]?.on).length;

    // house3d: two unbreakable parts; in portrait they stack ("2 / 6" over "盏灯亮着")
    const head = T.homeLights(onCount, lights.length);
    const extra = [head.label, coversOpen ? T.homeCovers(coversOpen) : '', acsOn.length ? T.homeAc(acsOn[0].target) : ''].filter(Boolean).join(' · ');
    homeSub.replaceChildren(...[
      h('span.hs-count',
        h('span.live', { style: anyOn ? {} : { background: 'rgba(255,255,255,.25)', boxShadow: 'none' } }),
        h('b', head.count)),
      extra ? h('span.hs-label', extra) : null].filter(Boolean));
    power.classList.toggle('on', anyOn);

    for (const [id, { b, count }] of floorButtons) {
      b.classList.toggle('active', ui.level === id);
      b.setAttribute('aria-pressed', String(ui.level === id));
      const n = lamps.filter((l) => l.level === id && state.lights[l.id].on).length;
      count.textContent = n;
      count.classList.toggle('zero', n === 0);
      b.setAttribute('aria-label', T.floorLabel(config.levels.find((l) => l.id === id).name, n));
    }

    // the cards: only while they are shown (model-first: behind the list button)
    if (cardsShown()) {
      for (const [id, b] of sceneButtons) b.classList.toggle('active', store.sceneActive(id));
      for (const [id, { b, count }] of roomButtons) {
        b.classList.toggle('active', ui.room === id);
        const n = lamps.filter((l) => (id === 'all' || l.room === id) && state.lights[l.id].on).length;
        count.textContent = n;
        count.classList.toggle('zero', n === 0 || id === 'all');
      }
      const scoped = lamps.filter(inScope);
      const scopedOn = scoped.filter((l) => state.lights[l.id].on).length;
      listTitle.replaceChildren(h('b', ui.room === 'all' ? T.wholeHome : roomName.get(ui.room)), T.scopeCount(scopedOn, scoped.length));
      for (const t of tiles.values()) t.update();
      for (const fn of groupUpdaters) fn();
    }
    sheetView?.update();
    const m = css(mood());
    card.style.setProperty('--mood', m);
  }

  store.on(() => update());
  // house3d: a device's command status shows on its tile (and in its sheet's head via update)
  store.onStatus((id) => { if (cardsShown()) tiles.get(id)?.update(); });
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !closeSheet()) onMenu(null, 'escape');
  });

  layoutTiles();
  update();

  return {
    canvas,
    card,
    attach(w) { world = w; card.classList.remove('booting'); levelShown(w.level); roomBar.setLevel(w.level); goHome(); },
    /** house3d: the walk mode began or ended (setWalkRoom: the room the walk camera stands in). */
    setWalking(on) { card.classList.toggle('walking', on); if (on) roomBar.release(); if (!on) walkRoom.textContent = ''; },
    setWalkRoom(r) { walkRoom.textContent = r ? `${r.name}` : ''; walkRoom.hidden = !r; },
    /** house3d: a double tap on a room's floor (null: back out): its chip and card, the camera frames
     *  it. Returns false for a room without a chip (the model frames it alone). */
    zoomRoom(id) {
      if (!id) { roomBar.selectRoom(null); return true; }
      if (!modelFirst) return selectRoom(id);
      if (!roomBar.chipOf(id)) return false;
      roomBar.selectRoom(id);
      return true;
    },
    /** house3d: the room someone is in (presence), marked on its chip; `hint` shows "你在这里 · …" for a moment. */
    setHere(roomId, { hint = false } = {}) {
      roomBar.setHere(roomId);
      const name = roomBar.hereName();
      if (!hint || !name || !modelFirst) return;
      hereHint.replaceChildren(icon('person', 14, 2.4), h('span', T.hereHint(name)));
      hereHint.hidden = false;
      hereHint.classList.remove('show');
      void hereHint.offsetWidth;
      hereHint.classList.add('show');
      clearTimeout(hereHint.timer);
      hereHint.timer = setTimeout(() => { hereHint.hidden = true; }, 4200);
    },
    /** house3d: the link to Home Assistant: 'ok' | 'lost' | 'none' (+ offline: the device has no network). */
    setConnection(conn) {
      banner.hidden = conn !== 'lost';
      bannerText.textContent = navigator.onLine === false ? T.netOff : T.connLost;
      card.classList.toggle('disconnected', conn === 'lost');
    },
    /** house3d: CSS px at the foot of the stage covered by the room bar, its card and the floor buttons. */
    dockHeight() {
      if (!dock.offsetParent) return 0;
      const top = Math.min(...[...dock.children].filter((c) => c.offsetParent && !c.classList.contains('here-hint')).map((c) => c.getBoundingClientRect().top));
      return Number.isFinite(top) ? Math.max(0, canvas.getBoundingClientRect().bottom - top) : 0;
    },
    roomBar,
    /** house3d: where each item's auto-off timer comes from: Map(item id -> source). */
    setTimerSources(src) { timerSources = src; for (const id of src.keys()) tiles.get(id)?.update(); }, // a sheet opened later shows its timer
    /** house3d: the auto-off timers counting down now: Map(item id -> { left, total, how }). */
    setTimers(active) {
      const touched = new Set([...timers.keys(), ...active.keys()]);
      timers = active;
      for (const id of touched) tiles.get(id)?.update();
      if (ui.sheet?.kind === 'light' && (touched.has(ui.sheet.id) || timerSources.has(ui.sheet.id))) sheetView?.update();
    },
    /** The model went to another floor by itself (a room or a device on it was picked). */
    levelShown,
    viewMoved(moved) { viewReset.classList.toggle('show', moved); },
    showTooltip,
    openSheet,
    closeSheet,
    selectRoom,
    toggleLight,
    get room() { return ui.room; },
    setNotch(x) { card.style.setProperty('--notch-x', `${x}px`); },
    setAgentLive(live) { aiBadge.hidden = !live; },
    /** The stage and the controls moved (a Duo folded or opened): the controls settle in place. */
    relayout() {
      card.classList.remove('relayout');
      void card.offsetWidth; // restarts the animation
      card.classList.add('relayout');
      clearTimeout(card.relayoutTimer);
      card.relayoutTimer = setTimeout(() => card.classList.remove('relayout'), 600);
    },
    /** house3d: chips for Home Assistant groups. hooks: { toggle(group, on), show(group, on) } */
    setGroups(groups, hooks) {
      groupUpdaters.length = 0;
      groupHooks = hooks;
      groupsById = new Map(groups.map((g) => [g.id, g]));
      groupsRow.replaceChildren(...groups.map((g) => {
        const dot = h('span.group-dot', { style: { background: g.color } });
        const count = h('span.group-n');
        let hold = 0;
        let held = false;
        const b = h('button.group', {
          title: T.groupTitle(g.name, g.members.length),
          onclick: () => {
            if (held) { held = false; return; }
            haptic('medium');
            const on = !g.members.some((m) => state.lights[m]?.on);
            switchGroup(g, on);
            hooks.show(g, true); setTimeout(() => hooks.show(g, false), 1600);
          },
          onpointerdown: () => { held = false; hold = setTimeout(() => { held = true; haptic('medium'); openSheet({ kind: 'group', id: g.id }); }, 450); },
          onpointerup: () => clearTimeout(hold),
          onpointercancel: () => clearTimeout(hold),
          onpointerenter: () => hooks.show(g, true),
          onpointerleave: () => { clearTimeout(hold); if (ui.sheet?.id !== g.id) hooks.show(g, false); },
          oncontextmenu: (e) => e.preventDefault(),
        }, dot, h('span.group-name', g.name), count);
        groupUpdaters.push(() => {
          const n = g.members.filter((m) => state.lights[m]?.on).length;
          b.classList.toggle('on', n > 0);
          count.textContent = `${n}/${g.members.length}`;
        });
        return b;
      }));
      groupsRow.style.display = groups.length ? '' : 'none';
      update();
    },
    confirmPower,
    setKioskIcon(on) { fullBtn.replaceChildren(icon(on ? 'minimize' : 'maximize', 17)); },
    /**
     * house3d: "which one did you mean?": a short list beside the touch, nearest device first, each
     * row with its icon, name and state and a thin line to that device in the model. A finger still
     * down (a press and hold) can slide onto a row and lift to pick it. `targets`: { kind, id, x, y }
     * (the device on screen, client px). Returns { track(x, y), commit(x, y), close() }. A menu for
     * assistive technology: focus lands on the first row, arrow keys move, Escape closes, and focus
     * goes back to the model.
     */
    choose(targets, at, run, { onHover = () => {} } = {}) {
      const box = card.getBoundingClientRect();
      const list = targets.slice(0, 6);
      const rowTarget = new Map();
      let active = null;
      const back = document.activeElement && document.activeElement !== document.body ? document.activeElement : canvas;
      const close = () => {
        const inside = ringEl.contains(document.activeElement);
        ringEl.classList.add('hidden');
        ringEl.replaceChildren();
        onHover(null);
        if (inside) back.focus?.({ preventScroll: true });
      };
      const pick = (t) => { close(); haptic('light'); run(t); };
      const rows = list.map((t) => {
        const cfg = t.kind === 'ac' ? store.acCfg.get(t.id) : store.lightCfg.get(t.id);
        const on = t.kind === 'ac' ? state.acs[t.id]?.on : state.lights[t.id]?.on;
        const row = h(`button.choice${on ? '.on' : ''}`, {
          role: 'menuitem',
          onclick: (e) => { e.stopPropagation(); pick(t); },
          onpointerenter: () => onHover(t),
          onpointerleave: () => onHover(null),
        }, h('span.choice-icon', icon(t.kind === 'ac' ? (cfg?.type === 'thermostat' ? 'thermo' : 'ac') : cfg?.type || 'bulb', 17)),
        h('span.choice-text', h('span.choice-name', cfg?.name || t.id), h('span.choice-state', choiceStateOf(t, cfg, state, store.status(t.id)))));
        rowTarget.set(row, t);
        return row;
      });
      const menu = h('div.chooser', { role: 'menu', 'aria-label': T.choose }, ...rows);
      menu.addEventListener('keydown', (ev) => {
        const cur = rows.indexOf(document.activeElement);
        if (ev.key === 'Escape') { ev.stopPropagation(); close(); return; }
        const to = ev.key === 'ArrowDown' ? (cur + 1) % rows.length : ev.key === 'ArrowUp' ? (cur - 1 + rows.length) % rows.length : -1;
        if (to >= 0) { ev.preventDefault(); rows[to].focus(); onHover(rowTarget.get(rows[to])); }
      });
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.classList.add('chooser-lines');
      const cx = at.x - box.left, cy = at.y - box.top;
      ringEl.replaceChildren(svg, h('div.ring-dot', { style: { left: `${cx}px`, top: `${cy}px` } }), menu);
      ringEl.classList.remove('hidden');
      // beside the touch, on the side with room; the nearest device's row level with the finger
      const w = menu.offsetWidth, ht = menu.offsetHeight;
      const right = cx + 30 + w <= box.width - 8;
      const x = clamp(right ? cx + 30 : cx - 30 - w, 8, Math.max(8, box.width - w - 8));
      const y = clamp(cy - 26, 56, Math.max(56, box.height - ht - 8));
      menu.style.left = `${x}px`;
      menu.style.top = `${y}px`;
      for (const row of rows) {
        const t = rowTarget.get(row);
        if (!Number.isFinite(t.x)) continue;
        const rr = row.getBoundingClientRect();
        const fx = t.x - box.left, fy = t.y - box.top;
        const sx = (right ? rr.left : rr.right) - box.left, sy = rr.top + rr.height / 2 - box.top;
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        for (const [k, val] of Object.entries({ x1: sx, y1: sy, x2: fx, y2: fy })) line.setAttribute(k, String(Math.round(val)));
        const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        for (const [k, val] of Object.entries({ cx: fx, cy: fy, r: 4 })) dot.setAttribute(k, String(Math.round(val)));
        svg.append(line, dot);
      }
      ringEl.onpointerdown = (e) => { if (e.target === ringEl || e.target === svg || svg.contains(e.target)) close(); };
      haptic('medium');
      rows[0]?.focus({ preventScroll: true });
      const rowAt = (px, py) => document.elementFromPoint(px, py)?.closest?.('.choice') || null;
      return {
        track(px, py) {
          const r = rowAt(px, py);
          if (r === active) return;
          active?.classList.remove('active');
          active = r;
          if (r) { r.classList.add('active'); haptic('tick'); onHover(rowTarget.get(r)); } else onHover(null);
        },
        commit(px, py) { const r = rowAt(px, py); if (r && rowTarget.has(r)) pick(rowTarget.get(r)); },
        close,
      };
    },
    toast,
    anchorMenu: clip,
  };
}
