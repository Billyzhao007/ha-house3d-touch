import { loadRawConfig, normalize, isLinked } from './config.js';
import { createStore } from './store.js';
import { createWorld } from './three/world.js';
import { createPanel } from './ui/panel.js';
import { createAgent } from './agent/tools.js';
import { h, openMenu } from './ui/dom.js';
import { phoneLayout, sameLayout } from './ui/layout.js';
import { icon } from './ui/icons.js';
import { isNative, isPhone, post, incoming, haptic } from './bridge.js';
import { publishWidgets, runWidgetAction } from './widgets.js';
import { bindPlan, watch, resync, resyncAll, findGroups, setGroup, watchSun, watchPresence, watchConnection } from './ha.js';
import { ZONE_COLORS } from './three/zones.js';
import { initKiosk, toggleKiosk, kioskWanted } from './kiosk.js';
import { createMini, isCover, setCover, toggleCover, coverPos } from './ui/mini.js';
import { createTouchFx } from './ui/touchfx.js';
import { layoutPin, applyUiPrefs } from './prefs.js';
applyUiPrefs(); // house3d: html.lowpower (flat controls over the 3D view) on low-power devices
import { initWake } from './wake.js';
import { watchTimers } from './timers.js';
import { T } from './ui/strings.js';
import { startCoach } from './ui/coach.js';

const DEMO_PLANS = [
  { id: 'home', name: 'Demo · Apartment' },
  { id: 'studio', name: 'Demo · Studio' },
  { id: 'house', name: 'Demo · House on two floors' },
];
const STAGE_INSETS = [62, 50]; // header above, panel overlap below

const app = document.getElementById('app');
if (isNative) document.documentElement.classList.add('native');
if (isPhone) document.documentElement.classList.add('ios');

// house3d: phones and tablets put the 3D model first: it takes the screen, the cards wait behind
// the list button, devices are worked in the model itself (ui/mini.js). A desktop keeps the side
// panel. ?ui=model or ?ui=panel picks one in a browser.
const uiQuery = new URLSearchParams(location.search).get('ui');
const modelFirst = isPhone && (uiQuery === 'model'
  || (uiQuery !== 'panel' && (matchMedia('(pointer: coarse)').matches || innerWidth < 700)));
if (modelFirst) document.documentElement.classList.add('model');

// ?safeTop=62&safeBottom=34 stands in for a phone's safe areas when its layout is looked at in a browser.
for (const edge of ['top', 'bottom']) {
  const px = Number(new URLSearchParams(location.search).get(edge === 'top' ? 'safeTop' : 'safeBottom'));
  if (isPhone && px) document.documentElement.style.setProperty(`--safe-${edge}-preview`, `${px}px`);
}

// Height of the status bar / Dynamic Island (top) or the home indicator (bottom) on a phone; 0 everywhere else.
function safeArea(edge = 'top') {
  const probe = document.body.appendChild(h('div', { style: { position: 'fixed', paddingTop: `var(--safe-${edge}-preview, env(safe-area-inset-${edge}, 0px))` } }));
  const px = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return px;
}

function openEditor() {
  const u = new URL(location.href);
  u.searchParams.set('mode', 'editor');
  location.href = u.toString();
}

function fatal(title, error) {
  console.error(error);
  app.replaceChildren(h('div.fatal', { role: 'alert' }, h('h1', title),
    T.fatalBody,
    h('code', String(error?.message || error))));
  post('ready', { error: String(error?.message || error) });
}

async function boot() {
  let config;
  let raw;
  try {
    raw = await loadRawConfig();
    config = normalize(structuredClone(raw));
  } catch (error) {
    fatal(T.fatalTitle, error);
    return;
  }

  const store = createStore(config);
  bindPlan(config);
  const linked = [...config.lights, ...config.acs].some(isLinked);
  // Never invent a starting state for real hardware: it reports its own.
  if (!store.restored && !linked) {
    // First launch: start with something worth looking at.
    const first = config.scenes.find((s) => s.id === 'cozy') || config.scenes[1] || config.scenes[0];
    if (first) store.applyScene(first.id);
    if (config.acs[0]) store.setAC(config.acs[0].id, { on: true, target: 23 });
  }

  let world;
  let mini = null;
  let applyInsets = () => {};
  let contextMove = false; // house3d: presence is changing the floor (not saved as this device's choice)
  const kiosk = () => {
    const { on, ok } = toggleKiosk();
    panel.setKioskIcon(on);
    panel.toast(!ok ? T.kioskNoBars : on ? T.kioskOnDone : T.kioskOffDone, !ok ? 'error' : 'info');
  };
  const panel = createPanel(app, config, store, {
    modelFirst,
    onFocus: (target) => world?.focus(target),
    onLayout: () => applyInsets(),
    onWalk: (on) => (on ? world?.enterWalk() : world?.exitWalk()),
    onMenu: (anchor, reason) => {
      if (reason === 'escape') { if (world?.walking) world.exitWalk(); else post('close'); }
      else if (reason === 'agent') post('openAgent');
      else if (reason === 'kiosk') kiosk();
      else if (reason === 'layout') panel.openSheet({ kind: 'display' }); // layout, graphics, refresh
      else if (reason === 'more') {
        // house3d: the model-first header's one entry to settings and the editor
        openMenu(panel.anchorMenu, anchor, [
          { label: T.editPlan, action: () => openEditor() },
          { label: T.display, action: () => panel.openSheet({ kind: 'display' }) },
          { label: kioskWanted() ? T.kioskOff : T.kioskOn, action: kiosk },
        ]);
      }
      else openEditor(); // house3d: the menu button opens the plan editor
    },
  });

  try {
    world = createWorld(panel.canvas, config, store, {
      level: savedLevel(config),
      onLevel(id) {
        panel.levelShown(id);
        // the floor this device last looked at; not when presence chose it (context below)
        if (!contextMove) try { localStorage.setItem(levelKey(config), id); } catch { /* private mode */ }
      },
      onHover: panel.showTooltip,
      onView: panel.viewMoved,
      onPick: (target) => handlePick(target),
      onAmbiguous: (targets, at, mode) => {
        if (mini?.consumed()) return null;
        return panel.choose(targets, at, (t) => (mode === 'hold' ? holdTarget(t) : handlePick(t)), {
          onHover: (t) => { if (t?.kind === 'light') world.highlight(t.id, 1.2); },
        });
      },
      // house3d: press and hold in 3D = small controls beside the device (ui/mini.js)
      onHold: (target) => holdTarget(target),
      // house3d: a curtain dragged in the model: its controls show the position, which is sent on release
      onCover(id, v, phase) {
        const cfg = store.lightCfg.get(id);
        if (phase === 'move') { if (mini.target?.id !== id) mini.open({ kind: 'light', id }); mini.preview(id, v); }
        else if (phase === 'end') { haptic('light'); setCover(store, cfg, v); }
        else mini.preview(id, coverPos(cfg, store.state.lights[id]));
      },
      // house3d: a double tap on a room's floor frames that room and opens its room card (again:
      // the whole floor). A room without a chip (a closet) is framed by the model alone.
      onRoomZoom(id) {
        mini.close();
        if (!panel.zoomRoom(id)) world.focus(id ? { kind: 'room', id } : null);
      },
      // house3d: a long press on a floor with no device near walks in there
      onWalkAt: ({ x, z }) => { haptic('medium'); mini.close(); world.enterWalk({ x, z }); },
      isConsumed: () => Boolean(mini?.consumed()),
      feedback: createTouchFx(document.body),
      onWalk(on) {
        mini?.close();
        panel.setWalking(on);
        document.documentElement.classList.toggle('walking', on);
        applyInsets();
      },
      onWalkRoom: (r) => panel.setWalkRoom(r),
    });
    function holdTarget(target) {
        if (target.kind === 'ac') { mini.open(target); return; }
        const cfg = store.lightCfg.get(target.id);
        if (cfg.dumb || (cfg.plate && !isLinked(cfg))) { handlePick(target); return; } // nothing to adjust: show its switch
        mini.open({ kind: 'light', id: target.id });
    }
    function handlePick(target) {
        if (mini.consumed()) return; // that tap only closed the floating controls
        if (!target) { mini.close(); return; }
        if (target.kind === 'light') {
          const cfg = store.lightCfg.get(target.id);
          // house3d: a dumb device shows which wall plate powers it, instead of switching.
          if (cfg.dumb) {
            const src = cfg.poweredBy && store.lightCfg.get(cfg.poweredBy);
            if (src) world.highlight(src.id);
            panel.toast(src ? T.poweredBy(cfg.name, src.name, !isLinked(src)) : T.noSource(cfg.name));
            return;
          }
          if (cfg.plate && !isLinked(cfg)) {
            world.highlight(cfg.id, 2);
            const powers = config.lights.filter((l) => l.poweredBy === cfg.id).map((l) => l.name);
            panel.toast(T.plainSwitch(cfg.name, powers.join('、')));
            for (const l of config.lights) if (l.poweredBy === cfg.id) world.highlight(l.id, 2);
            return;
          }
          // house3d: a tap opens or closes a curtain (a day-night shade: to its private position)
          if (isCover(cfg)) { haptic('light'); toggleCover(store, cfg); return; }
          panel.confirmPower(cfg, !store.state.lights[target.id].on, () => {
            haptic('light');
            store.toggleLight(target.id);
            // Switching a plate shows what it powers.
            for (const l of config.lights) if (l.poweredBy === target.id) world.highlight(l.id, 2);
          });
        }
        else if (target.kind === 'ac') mini.open(target);
        // house3d: a tap on a floor picks its room only beside the cards (desktop); in the model-first
        // layout a missed tap does nothing (a double tap frames the room)
        else if (target.kind === 'room' && !world.walking && !modelFirst) panel.selectRoom(target.id);
    }
    mini = createMini({
      host: panel.anchorMenu, canvas: panel.canvas, world, store,
      onMore: (t) => { mini.close(); panel.openSheet(t); },
      onPower: (id) => panel.toggleLight(id),
      onAcPower: (id) => {
        const on = !store.state.acs[id].on;
        panel.confirmPower(store.acCfg.get(id), on, () => { haptic('medium'); store.setAC(id, { on }); });
      },
    });
  } catch (error) {
    fatal(T.fatal3d, error);
    return;
  }

  panel.attach(world);
  initKiosk(); // this device's full-screen choice


  // house3d: open where the person is. The room a presence sensor saw someone in most recently is
  // marked on its chip ("you are here"); while nothing has been touched since the panel was shown
  // (CONTEXT_MS), the model goes to that floor and says so for a moment. A touch, a key or the wheel
  // ends that: the camera never moves under a finger. Without presence the floor last looked at on
  // this device stays (savedLevel).
  const CONTEXT_MS = 15000;
  const seen = new Map(); // sensor id -> { room, level, since }
  let shownAt = performance.now();
  let touchedAt = -Infinity;
  let hinted = false;
  let contextTimer = 0;
  for (const t of ['pointerdown', 'wheel', 'keydown']) window.addEventListener(t, () => { touchedAt = performance.now(); }, { capture: true, passive: true });
  function sawPresence(id, s) {
    const cfg = store.lightCfg.get(id);
    if (!cfg) return;
    seen.set(id, { room: cfg.room, level: cfg.level, since: s.present || s.inBed ? s.since ?? 0 : null });
    clearTimeout(contextTimer);
    contextTimer = setTimeout(placeContext, 60); // one decision for a burst of sensor reports
  }
  function placeContext() {
    const here = [...seen.values()].filter((p) => p.since != null).sort((a, b) => b.since - a.since)[0] || null;
    const fresh = touchedAt < shownAt && performance.now() - shownAt < CONTEXT_MS;
    if (!here || !fresh || world.walking || panel.roomBar.selected) { panel.setHere(here?.room || null); return; }
    if (world.level !== here.level) {
      contextMove = true;
      try { world.setLevel(here.level); } finally { contextMove = false; }
    }
    panel.setHere(here.room, { hint: !hinted });
    hinted = true;
  }
  const reshown = () => { shownAt = performance.now(); hinted = false; placeContext(); };

  // house3d: people seen by presence sensors; the floor opens where someone is (context above).
  // Subscribed only now: the first report arrives synchronously, and sawPresence needs `seen` etc.
  // (subscribing earlier threw a TDZ error with real sensors and stopped the boot: an empty model)
  watchPresence(config, (id, s) => { world.setPresence(id, s); sawPresence(id, s); });

  // house3d: the link to Home Assistant: a banner while it is down; when it is back, every device
  // reports again (what changed meanwhile shows) and a short note says so.
  let conn = 'none';
  watchConnection((next) => {
    const was = conn;
    conn = next;
    panel.setConnection(next);
    if (next === 'ok' && was === 'lost') { resyncAll(); panel.toast(T.connBack); }
  });

  // house3d: auto-off timers (a plug's own, a countdown number, an automation): tiles, sheets and
  // a badge in 3D. Two items on one entity (a bike and its charger's plug) get one badge, on the device.
  let badgeOf = new Map();
  watchTimers(config, {
    sources(src) {
      panel.setTimerSources(src);
      const byEntity = new Map();
      for (const [id, s] of src) byEntity.set(s.entity, [...(byEntity.get(s.entity) || []), id]);
      badgeOf = new Map();
      for (const ids of byEntity.values()) {
        const devices = ids.filter((id) => !config.lights.find((l) => l.id === id)?.plate);
        for (const id of devices.length ? devices : ids) badgeOf.set(id, true);
      }
    },
    tick(active) {
      panel.setTimers(active);
      world.setTimers(new Map([...active].filter(([id]) => badgeOf.has(id))));
    },
  });

  // house3d: sunlight from Home Assistant's sun.sun (?sun=azimuth,elevation tries a position)
  const sunQ = new URLSearchParams(location.search).get('sun');
  if (sunQ) { const [az, el] = sunQ.split(',').map(Number); world.setSun({ azimuth: az, elevation: el }); } else watchSun((s) => world.setSun(s));

  // house3d: Home Assistant groups -> rounded floor zones + chips (hover shows, tap switches).
  const groups = findGroups(config).map((g, i) => ({ ...g, color: ZONE_COLORS[i % ZONE_COLORS.length] }));
  if (groups.length) {
    world.setGroups(groups);
    panel.setGroups(groups, {
      toggle: (g, on) => setGroup(g.id, on).catch((e) => panel.toast(`${g.name}: ${e.message || e}`)),
      show: (g, on) => world.showGroup(g.id, on),
    });
  }

  // A phone stacks the stage over the controls; a wide or folded one (iPhone Duo) may put
  // them side by side or break them at the fold (ui/layout.js). The native app reports
  // the fold whenever the hinge moves.
  const root = document.documentElement;
  // ?fold=455,0,40,669 stands in for a half-folded iPhone Duo's fold (x,y,width,height) in a browser.
  const [fx, fy, fw, fh] = (new URLSearchParams(location.search).get('fold') || '').split(',').map(Number);
  let fold = window.__HOUSE_BOOT__?.fold || (fh ? { x: fx, y: fy, width: fw, height: fh } : null);
  let layout = null;
  let wasWide = innerWidth >= 600;
  function applyLayout() {
    if (!isPhone) return;
    const next = phoneLayout(innerWidth, innerHeight, fold, layoutPin());
    const wide = innerWidth >= 600;
    // Opening a Duo replays the sweep the panel plays when it appears.
    if (layout && wide && !wasWide) world.intro();
    wasWide = wide;
    if (sameLayout(layout, next)) return;
    const moved = layout && layout.kind !== next.kind;
    layout = next;
    root.classList.toggle('split', next.kind === 'split');
    root.classList.toggle('table', next.kind === 'table');
    for (const [name, px] of [['--split-start', next.start], ['--split-end', next.end]]) {
      if (px == null) root.style.removeProperty(name);
      else root.style.setProperty(name, `${Math.round(px)}px`);
    }
    if (moved) { panel.relayout(); applyInsets(); }
  }
  incoming.setFold = (rect) => { fold = rect || null; applyLayout(); };
  // house3d: the header's layout button pins side-by-side or stacked (remembered per browser).
  window.addEventListener('house3d:layout', applyLayout);
  window.addEventListener('resize', applyLayout);
  applyLayout();

  // On a phone the header sits lower (status bar) but is closer to the model; with the
  // stage to itself (beside the controls, or above the fold) nothing covers its foot.
  // The floor buttons of a home on several floors sit under the model: it moves up clear of them.
  // house3d: the model-first layout (no cards, no sheet) frames the model between the header and
  // the floor buttons at the foot of the screen.
  const floorsInset = config.levels.length > 1 ? 44 : 0;
  let insets = '';
  applyInsets = () => {
    const card = panel.card;
    let top;
    let bottom;
    // house3d: the room bar, its card and the floor buttons (the dock) at the foot of the stage
    if (isPhone && card.classList.contains('model-view') && !card.classList.contains('detail')) {
      top = 56 + safeArea('top');
      bottom = Math.max(floorsInset + 22 + safeArea('bottom'), panel.dockHeight() + 10);
    } else if (isPhone) { top = 50 + safeArea('top'); bottom = (layout?.kind === 'stack' ? 36 : 0) + floorsInset; }
    else { top = STAGE_INSETS[0]; bottom = STAGE_INSETS[1] + floorsInset; }
    const key = `${Math.round(top)}|${Math.round(bottom)}`;
    if (key === insets) return; // the same: no reframing
    insets = key;
    world.setInsets(top, bottom);
  };
  applyInsets();
  new ResizeObserver(() => { insets = ''; if (isPhone) applyInsets(); else world.resize(); }).observe(panel.canvas);

  // house3d: with Reduce Motion the camera sweep and staggered light-up are left out
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const show = () => { world.setRunning(true); if (!calm.matches) world.intro(); reshown(); };
  const hide = () => { world.setRunning(false); };
  incoming.shown = show;
  incoming.hidden = () => { hide(); panel.closeSheet(); if (panel.room !== 'all') panel.selectRoom('all'); };
  incoming.setNotch = (x) => panel.setNotch(x);
  if (isPhone) {
    // Swiping in from the left edge goes back from a device sheet, as it does everywhere on iOS
    // (beside the 3D stage, from the sheet's own left edge).
    let edge = null;
    window.addEventListener('pointerdown', (ev) => {
      const left = layout?.kind === 'split' ? layout.end : 0;
      edge = ev.clientX >= left && ev.clientX - left < 28 ? { x: ev.clientX, y: ev.clientY } : null;
    }, true);
    window.addEventListener('pointerup', (ev) => {
      const swiped = edge && ev.clientX - edge.x > 56 && Math.abs(ev.clientY - edge.y) < 80;
      edge = null;
      if (swiped && panel.closeSheet()) haptic('light');
    }, true);
    window.addEventListener('pointercancel', () => { edge = null; }, true);
  }
  incoming.applyRemote = (update) => store.applyRemote(update);
  store.onSettled = resync; // a settled command: show what the device really did
  watch((update) => store.applyRemote(update)); // live Home Assistant state
  incoming.adopt = (state) => store.adopt(state);
  incoming.share = () => store.share();
  // Widgets and controls: what they changed while the app was away is run here, where it
  // reaches the devices; a widget's tap on a lamp or a scene opens that in the panel.
  incoming.widget = (actions) => {
    store.source = 'Widget';
    try {
      for (const action of [].concat(actions)) runWidgetAction(store, config, action);
    } finally {
      store.source = null;
    }
  };
  incoming.openDevice = (id) => {
    if (store.acCfg.has(id)) panel.openSheet({ kind: 'ac', id });
    else if (store.lightCfg.has(id)) panel.openSheet({ kind: 'light', id });
    else if (config.rooms.some((r) => r.id === id)) { panel.closeSheet(); panel.selectRoom(id); }
  };
  // AI Access: an AI assistant's requests are run here, where the state of every device lives.
  const agent = createAgent({
    store, config, raw,
    render: (room) => renderShot(config, store, room),
    onAction: ({ client, summary }) => { if (summary) panel.toast(summary, { ai: client || 'AI' }); },
  });
  incoming.agent = async (request) => {
    store.source = request.client || 'AI'; // the other views say who made the change
    try {
      return JSON.stringify(await agent.handle(request));
    } finally {
      store.source = null;
    }
  };
  incoming.agentLive = (live) => panel.setAgentLive(Boolean(live));
  panel.setAgentLive(Boolean(window.__HOUSE_BOOT__?.agentLive));
  // 'on', 'off' or 'needsApproval' (switched on, waiting to be allowed in System Settings).
  let openAtLogin = window.__HOUSE_BOOT__?.openAtLogin || 'off';
  incoming.openAtLogin = (state) => { openAtLogin = state; };

  // house3d: a device that refused a change, never did it, or is offline: its control shows it
  // (store.status) and a message says which and why. While the connection is down the banner says
  // it for all of them.
  store.onDeviceError = (id, message, kind) => {
    haptic('error');
    if (conn === 'lost') return;
    const name = store.lightCfg.get(id)?.name || store.acCfg.get(id)?.name || id;
    const text = kind === 'offline' ? T.errOffline(name) : kind === 'mismatch' ? T.errMismatch(name)
      : kind === 'timeout' ? T.errTimeout(name) : T.errRefused(name, message);
    panel.toast(text, 'error');
  };
  // The loop pauses whenever the page is hidden; any sign of life resumes it. house3d: back after a
  // while away, the panel looks for the person again (they may be in another room now).
  let hiddenAt = 0;
  const resume = () => { if (!document.hidden) world.setRunning(true); };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = performance.now(); hide(); return; }
    resume();
    if (performance.now() - hiddenAt > 60000) reshown();
  });
  for (const type of ['focus', 'pageshow', 'pointermove', 'pointerdown']) window.addEventListener(type, resume, { passive: true });

  // House Control's plan menu of its native shell (never shown here: isNative is false); kept as
  // upstream has it so the fork merges cleanly.
  // eslint-disable-next-line no-unused-vars
  function planMenu(anchor) {
    const current = window.__HOUSE_BOOT__?.plan ?? (new URLSearchParams(location.search).get('plan') || 'home');
    const items = DEMO_PLANS.map((p) => ({
      label: p.name,
      selected: p.id === current,
      icon: p.id === current ? icon('check', 16, 2.4) : null,
      action: () => {
        if (isNative) post('selectPlan', { plan: p.id });
        else location.search = `?plan=${p.id}`;
      },
    }));
    if (window.__HOUSE_BOOT__?.hasCustomPlan) {
      items.unshift({
        label: 'My home',
        selected: current === 'custom',
        icon: current === 'custom' ? icon('check', 16, 2.4) : null,
        action: () => post('selectPlan', { plan: 'custom' }),
      });
    }
    if (isNative) {
      items.push('-',
        { label: 'Edit home…', action: () => post('openEditor') },
        { label: 'AI access…', action: () => post('openAgent') },
        { label: 'Load floor plan…', action: () => post('loadPlan') },
        { label: 'Reveal plan file', action: () => post('revealPlan') },
        '-',
        {
          label: openAtLogin === 'needsApproval' ? 'Open at login — allow in Settings…' : 'Open at login',
          icon: openAtLogin === 'on' ? icon('check', 16, 2.4) : null,
          action: () => post('setOpenAtLogin', { on: openAtLogin !== 'on' }),
        },
        { label: 'Settings…', action: () => post('openSettings') },
        { label: 'Quit House Control', action: () => post('quit') });
    }
    openMenu(panel.anchorMenu, anchor, items);
  }

  // ⌘, opens the Mac's Settings window, as in every Mac app (the panel has no menu bar of its own).
  if (isNative && !isPhone) {
    window.addEventListener('keydown', (ev) => {
      if (ev.metaKey && ev.key === ',') { ev.preventDefault(); post('openSettings'); }
    });
  }

  const opened = window.__HOUSE_BOOT__?.openDevice || new URLSearchParams(location.search).get('device');
  if (store.acCfg.has(opened)) panel.openSheet({ kind: 'ac', id: opened });
  else if (store.lightCfg.has(opened)) panel.openSheet({ kind: 'light', id: opened });

  if (!isNative) show();
  post('ready', { summary: store.summary() });
  if (isNative) publishWidgets(config, store);
  window.__house = { store, world, panel, config, mini }; // handy in the dev console and browser tests
  startCoach({ panel, host: panel.anchorMenu });
}

// The floor a home on several floors was last looked at, kept per home.
const levelKey = (config) => `house.level:${config.name}`;
function savedLevel(config) {
  try { return localStorage.getItem(levelKey(config)); } catch { return null; }
}

// A still of the 3D model for an AI checking its own edit: a second, off-screen world
// rendered once and thrown away, so the panel's own view is left as it is.
async function renderShot(config, store, room) {
  const canvas = h('canvas', { style: { width: '100%', height: '100%', display: 'block' } });
  const holder = h('div', { style: { position: 'fixed', left: '-4000px', top: '0', width: '880px', height: '660px', pointerEvents: 'none' } }, canvas);
  document.body.append(holder);
  let shot;
  try {
    shot = createWorld(canvas, config, store, { onHover() {}, onPick() {} });
    shot.setInsets(0, 0);
    if (room) shot.focus({ kind: 'room', id: room });
    shot.settle(8);
    return canvas.toDataURL('image/jpeg', 0.86);
  } finally {
    shot?.dispose();
    holder.remove();
  }
}

initWake(); // Browser Mod's black screen: wake it from inside this frame, never act on the wake-up tap

const mode = window.__HOUSE_BOOT__?.mode || new URLSearchParams(location.search).get('mode') || 'panel';
if (mode === 'editor') {
  document.documentElement.classList.add('mode-editor');
  import('./editor/editor.js').then((m) => m.bootEditor(app)).catch((e) => fatal(T.fatalEditor, e));
} else if (mode === 'agent') {
  import('./agent/console.js').then((m) => m.bootConsole(app)).catch((e) => fatal(T.fatalAgent, e));
} else if (mode === 'island') {
  document.documentElement.classList.add('mode-island');
  import('./island/island.js').then((m) => m.bootIsland(app)).catch((e) => console.error(e));
} else {
  // house3d: a boot that throws after the UI is up must not leave a live-looking but dead panel
  boot().catch((e) => { console.error(e); fatal(T.fatal3d, e); });
}
