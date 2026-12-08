import { post, call, canCommand, isLive, isOffline } from './bridge.js';
import { hasFixedColour, ledState } from './config.js';

const STORAGE_KEY = 'house-control:state:v1';

export const AC_MODES = ['cool', 'heat', 'dry', 'fan', 'auto'];
export const AC_FANS = ['auto', 'low', 'medium', 'high', 'turbo'];
export const AC_SWINGS = ['swing', 'l1', 'l2', 'l3', 'l4', 'l5', 'off'];

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function defaultLight(cfg) {
  return { on: false, brightness: 0.8, temp: 3000, color: cfg.color || null };
}

// house3d: plain lamps (not plates, not dumb devices) are what "all lights" and scenes' "*" mean.
const isLamp = (cfg) => !cfg.plate && !cfg.dumb && !cfg.device;
// house3d: "critical" devices (a fridge's or a server's plug…) are never switched in bulk.
const bulk = (cfg) => isLamp(cfg) && !cfg.critical;

function defaultAC(cfg, outdoor) {
  return {
    on: false, target: 24, mode: 'cool', fan: 'auto', swing: 'swing',
    sleep: false, eco: false, roomTemp: Math.min(outdoor - 2, 27),
    // On but not running right now (a real thermostat says so); never sent to a device.
    idle: false,
  };
}

export function createStore(config) {
  const listeners = new Set();
  const lightCfg = new Map(config.lights.map((l) => [l.id, l]));
  const acCfg = new Map(config.acs.map((a) => [a.id, a]));

  const state = { lights: {}, acs: {}, scene: null };
  for (const l of config.lights) state.lights[l.id] = defaultLight(l);
  for (const a of config.acs) state.acs[a.id] = defaultAC(a, config.outdoorTemp);
  // What each real AC can do, as reported by the native side. A simulated AC can do everything.
  const features = {};

  let restored = false;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved && saved.home === config.name) {
      for (const [id, s] of Object.entries(saved.lights || {})) if (state.lights[id]) Object.assign(state.lights[id], s);
      for (const [id, s] of Object.entries(saved.acs || {})) if (state.acs[id]) Object.assign(state.acs[id], s);
      for (const [id, f] of Object.entries(saved.features || {})) if (state.acs[id]) features[id] = f;
      state.scene = saved.scene || null;
      restored = true;
    }
  } catch { /* storage unavailable: start from defaults */ }

  for (const l of config.lights) if (hasFixedColour(l)) Object.assign(state.lights[l.id], ledState(l));

  let saveTimer = 0;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ home: config.name, ...state, features }));
      } catch { /* ignore */ }
    }, 200);
  }

  // A dumb device shows the on/off state of whatever powers it.
  const dumb = config.lights.filter((l) => l.dumb && l.poweredBy);
  function mirror() {
    for (const d of dumb) state.lights[d.id].on = Boolean(state.lights[d.poweredBy]?.on);
  }

  function emit(change) {
    mirror();
    for (const fn of listeners) fn(change);
    if (change.type !== 'tick') {
      persist();
      post('summary', summary());
      // The native shell passes this on to its other views of the same home (the panel
      // and the island each run their own store), which adopt it without re-sending.
      if (!change.adopted) post('state', { lights: state.lights, acs: state.acs, scene: state.scene, source: change.source ?? store.source ?? null });
    }
  }

  // One command per device is in flight at a time. Whatever changes meanwhile is merged
  // into a single follow-up, so dragging a slider costs a couple of requests (or infrared
  // key presses) instead of dozens. A change the device refuses is rolled back.
  const COOL_DOWN = { light: 300, ac: 900 };
  const outbox = new Map();

  // house3d: what this view last asked each device for. Until the device reports it (or has had
  // HOLD ms after its last command to do so), Home Assistant's older values - the previous step of
  // a slider drag, the middle of a fade - must not overwrite it, or the control snaps back. When
  // the hold ends, onSettled asks for the device's real state again: a command a cloud device
  // silently dropped then shows as not done instead of looking done forever.
  const HOLD = { light: 2500, ac: 6000 };
  // house3d: a curtain motor travels for 10-30 s and reports positions on the way. Its target is
  // held until Home Assistant says it has stopped moving (after it was seen moving), or for
  // COVER_START if it never reports moving, and never longer than COVER_MAX.
  const COVER_START = 6000;
  const COVER_MAX = 120000;
  const intent = new Map(); // id -> { want: { key: value }, timer, cover, moved }; fixtures on one cover entity share one
  const isCoverCfg = (cfg) => cfg?.type === 'curtain' || cfg?.type === 'skylight';
  // house3d: the other fixtures on the same cover entity (the two halves of one curtain…)
  const coverSiblings = new Map();
  for (const l of config.lights) {
    if (!isCoverCfg(l) || !l.link?.id) continue;
    const ids = config.lights.filter((o) => o !== l && isCoverCfg(o) && o.link?.id === l.link.id).map((o) => o.id);
    if (ids.length) coverSiblings.set(l.id, ids);
  }
  // Devices report back slightly different numbers than were sent (4200 K -> 4201 K, a colour after
  // HSV rounding): close enough counts as confirmed, so the control does not jump when the hold ends.
  const rgbOfHex = (x) => (typeof x === 'string' && /^#[0-9a-f]{6}$/i.test(x) ? [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16)) : null);
  const same = (a, b, key) => {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < (key === 'temp' ? 60 : key === 'target' ? 0.5 : 0.015); // K, °, 0-1
    const ra = rgbOfHex(a), rb = rgbOfHex(b);
    return Boolean(ra && rb && ra.every((v, i) => Math.abs(v - rb[i]) <= 8));
  };
  function hold(id, keys) {
    const g = intent.get(id) || { want: {}, timer: 0, cover: isCoverCfg(lightCfg.get(id)), moved: false };
    Object.assign(g.want, keys);
    g.moved = false; // a new command: wait for the motor to start again
    clearTimeout(g.timer); g.timer = 0; // held for as long as a command is in flight
    intent.set(id, g);
    for (const s of g.cover ? coverSiblings.get(id) || [] : []) intent.set(s, g);
  }
  function settle(g) {
    clearTimeout(g.timer);
    let first = true; // the fixtures of one cover share g: one check, one message
    for (const [k, x] of [...intent]) {
      if (x !== g) continue;
      intent.delete(k);
      // house3d: asked for and never reported: check the device's real state at the next report
      // (onSettled asks for it) instead of letting the control look done. A curtain that moved and
      // stopped somewhere else was stopped on purpose.
      const checked = g.cover ? COVER_CHECKED : CHECKED;
      if (first && Object.keys(g.want).some((key) => checked.has(key)) && isLive(k) && !(g.cover && g.moved)) expect(k, { ...g.want });
      first = false;
      store.onSettled?.(k);
      statusChanged(k);
    }
  }
  function arm(g, ms) {
    clearTimeout(g.timer);
    g.timer = setTimeout(() => settle(g), ms);
  }
  function release(kind, id) {
    const g = intent.get(id);
    if (!g) return;
    if (!g.cover) { arm(g, HOLD[kind]); return; }
    clearTimeout(g.timer);
    g.timer = setTimeout(() => (g.moved ? arm(g, COVER_MAX) : settle(g)), COVER_START);
  }
  /** A remote patch minus the keys a local change still owns. */
  function screen(id, patch) {
    check(id, patch);
    const g = intent.get(id);
    if (!g) return patch;
    if (g.cover && 'moving' in patch) {
      if (patch.moving) g.moved = true;
      else if (g.moved && g.timer) { settle(g); return patch; } // stopped where it stopped (no command in flight)
    }
    const out = {};
    const had = Object.keys(g.want).length;
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in g.want)) out[k] = v;
      else if (same(v, g.want[k], k) && !(g.cover && patch.moving)) { delete g.want[k]; out[k] = v; } // confirmed by the device
    }
    if (had && !Object.keys(g.want).length) statusChanged(id);
    return out;
  }

  // house3d: what each live device is doing with this view's commands, for the controls to show:
  // 'pending' (sent, not yet reported back), 'failed' (refused, or never done: shown for a few
  // seconds after the control fell back to the device's real state), 'offline' (unavailable).
  const statusFns = new Set();
  const failed = new Map();  // id -> timer that clears the failure
  const verify = new Map();  // id -> { want, timer, off }: a settled command waiting for the device's real state
  const FAILED_SHOW = 6000;
  // a slow device (a Zigbee group, a cloud lamp) may report a few seconds late: still 'pending'
  // until then, 'failed' only if it has not got there by the end
  const VERIFY_WAIT = 6000;
  function statusChanged(id) { if (isLive(id)) for (const fn of statusFns) fn(id); }
  function fail(id, kind, message = '') {
    clearTimeout(failed.get(id));
    failed.set(id, setTimeout(() => { failed.delete(id); statusChanged(id); }, FAILED_SHOW));
    statusChanged(id);
    store.onDeviceError?.(id, message, kind);
  }
  function expect(id, want) {
    clearTimeout(verify.get(id)?.timer);
    const v = { want, off: false };
    v.timer = setTimeout(() => { verify.delete(id); fail(id, v.off ? 'mismatch' : 'timeout'); }, VERIFY_WAIT);
    verify.set(id, v);
  }
  // A report after a settled command: has the device got where it was asked to go? Only what a
  // person notices is checked (power, an AC's mode and target, a curtain's position): colours and
  // white levels come back converted and rounded, and a lamp a little off is not a failure.
  const CHECKED = new Set(['on', 'mode', 'target']);
  const COVER_CHECKED = new Set(['on', 'brightness', 'pos']);
  function check(id, patch) {
    const v = verify.get(id);
    if (!v) return;
    const keys = isCoverCfg(lightCfg.get(id)) ? COVER_CHECKED : CHECKED;
    const off = Object.entries(v.want).some(([k, want]) => keys.has(k) && k in patch && !same(patch[k], want, k));
    if (off) { v.off = true; return; } // not there (yet): the timer decides
    clearTimeout(v.timer);
    verify.delete(id);
    statusChanged(id);
  }

  function transmit(kind, id, patch) {
    if (!canCommand()) return Promise.resolve();
    const current = kind === 'light' ? state.lights[id] : state.acs[id];
    const sent = call('command', { kind, id, patch, state: { ...current } });
    // Never let a lost reply block the device for good.
    return Promise.race([sent, new Promise((resolve) => setTimeout(resolve, 20000))]);
  }

  function dispatch(kind, id, patch, before) {
    const slot = outbox.get(id);
    if (slot) {
      slot.pending = { ...slot.pending, ...patch };
      slot.before = { ...before, ...slot.before }; // the oldest value is the one to return to
      return;
    }
    const entry = { pending: null, before: null };
    outbox.set(id, entry);
    // a new command: an earlier failure or check no longer applies
    if (failed.has(id)) { clearTimeout(failed.get(id)); failed.delete(id); }
    if (verify.has(id)) { clearTimeout(verify.get(id).timer); verify.delete(id); }
    statusChanged(id);
    run(kind, id, patch, before, entry);
  }

  function run(kind, id, patch, before, entry) {
    const started = performance.now();
    transmit(kind, id, patch)
      .catch((error) => rollback(kind, id, patch, before, entry, error))
      .then(() => setTimeout(() => {
        if (!entry.pending) { outbox.delete(id); release(kind, id); statusChanged(id); return; }
        const [next, prior] = [entry.pending, entry.before];
        entry.pending = entry.before = null;
        run(kind, id, next, prior, entry);
      }, Math.max(0, COOL_DOWN[kind] - (performance.now() - started))));
  }

  function rollback(kind, id, patch, before, entry, error) {
    const current = kind === 'light' ? state.lights[id] : state.acs[id];
    // house3d: what was refused is no longer asked for: the hold must not screen out reports of
    // it, nor the check after the hold wait for it (that reported the refusal a second time,
    // as "no response", 9 s later)
    const g = intent.get(id);
    let any = false;
    for (const key of error.detail?.failed || Object.keys(patch)) {
      if (!(key in patch)) continue;
      // Changed again in the meantime: that follow-up now falls back to the last good value.
      if (entry.pending && key in entry.pending) { entry.before[key] = before[key]; continue; }
      if (g) delete g.want[key];
      if (current[key] !== patch[key]) continue; // a real device reported something newer
      current[key] = before[key];
      any = true;
    }
    if (any) emit({ type: kind, id, reverted: true });
    fail(id, 'refused', error?.message || String(error));
  }

  function sanitizeLight(id, patch) {
    const cfg = lightCfg.get(id);
    const caps = cfg.capabilities;
    // house3d: a curtain's brightness is its position and may go right down; "pos" is where a
    // day-night shade really is when "on" only says whether it is open past its private position
    const cover = cfg.type === 'curtain' || cfg.type === 'skylight';
    const out = {};
    if ('on' in patch) out.on = Boolean(patch.on);
    if ('brightness' in patch && caps.includes('brightness')) out.brightness = clamp(patch.brightness, cover ? 0.01 : 0.05, 1);
    if ('pos' in patch && cover) out.pos = clamp(patch.pos, 0, 1);
    // house3d: a day-night shade switched from a tile or the sheet (no "pos"): where it goes is
    // its position too (closed = its private position), so the model and the mini follow
    else if (cfg.kind === 'dayNight' && ('on' in out || 'brightness' in out)) {
      out.pos = out.on === false ? cfg.closedAt ?? 0.05 : 'brightness' in out ? out.brightness : 1;
    }
    if ('temp' in patch && caps.includes('temp')) { out.temp = clamp(patch.temp, 2200, 6500); out.color = null; }
    if ('color' in patch && caps.includes('color')) out.color = patch.color;
    return out;
  }

  function writeLight(id, patch, { remote = false } = {}) {
    const cur = state.lights[id];
    if (!cur) return false;
    if (!remote && isOffline(id)) return false; // house3d: nothing can reach it; never pretend it was switched
    const clean = sanitizeLight(id, patch);
    // Only what actually changed is worth sending to the device.
    const diff = Object.fromEntries(Object.entries(clean).filter(([k, v]) => cur[k] !== v));
    // Learned IR power is an estimate. Explicit room/scene commands must reach
    // the blaster even if a handheld remote changed the actual lamp meanwhile.
    if (!remote && lightCfg.get(id).tuya?.sceneSwitch && 'on' in clean) diff.on = clean.on;
    if (!Object.keys(diff).length) return false;
    const before = Object.fromEntries(Object.keys(diff).map((k) => [k, cur[k]]));
    Object.assign(cur, clean);
    if (!remote) { hold(id, diff); dispatch('light', id, diff, before); }
    return true;
  }

  // house3d: the other fixtures of one cover entity show what was just asked of it too (they are
  // one motor); their state is not sent again. Returns the ids changed.
  function mirrorCover(id) {
    const changed = [];
    for (const s of coverSiblings.get(id) || []) {
      const cur = state.lights[s];
      const src = state.lights[id];
      if (!cur || ['on', 'brightness', 'pos'].every((k) => cur[k] === src[k])) continue;
      for (const k of ['on', 'brightness', 'pos']) if (k in src) cur[k] = src[k];
      changed.push(s);
    }
    return changed;
  }

  function writeAC(id, patch, { remote = false } = {}) {
    const cur = state.acs[id];
    const cfg = acCfg.get(id);
    if (!cur) return false;
    if (!remote && isOffline(id)) return false;
    const clean = { ...patch };
    if ('target' in clean) clean.target = clamp(Math.round(clean.target), cfg.min, cfg.max);
    // Switched on here: running until the thermostat says otherwise at the next poll.
    if (!remote && clean.on === true && !cur.on) clean.idle = false;
    const diff = Object.fromEntries(Object.entries(clean).filter(([k, v]) => cur[k] !== v));
    if (!Object.keys(diff).length) return false;
    const before = Object.fromEntries(Object.keys(diff).map((k) => [k, cur[k]]));
    Object.assign(cur, clean);
    const { roomTemp, idle, ...sendable } = diff;
    if (!remote && Object.keys(sendable).length) { hold(id, sendable); dispatch('ac', id, sendable, before); }
    return true;
  }

  // The devices a scene switches on: named ones, or every one when "*" turns them on.
  function sceneTargets(scene, kind = 'lights') {
    const rules = scene[kind] || {};
    const all = Object.keys(kind === 'lights' ? state.lights : state.acs);
    const star = (id) => (kind === 'lights' ? (bulk(lightCfg.get(id)) ? rules['*']?.on : undefined)
      : acCfg.get(id)?.critical ? undefined : rules['*']?.on);
    return all.filter((id) => (rules[id]?.on ?? star(id)) === true);
  }

  function summary() {
    const lights = Object.entries(state.lights).filter(([id]) => isLamp(lightCfg.get(id))).map(([, l]) => l);
    const acs = Object.entries(state.acs).filter(([, a]) => a.on);
    return {
      lightsOn: lights.filter((l) => l.on).length,
      lightsTotal: lights.length,
      acOn: acs.length,
      acTarget: acs.length ? acs[0][1].target : null,
      acMode: acs.length ? acs[0][1].mode : null,
    };
  }

  const store = {
    state,
    config,
    restored,
    lightCfg,
    acCfg,
    summary,
    /** Set by the UI: called with (device id, message, kind) when a real device refuses a change
     *  (kind 'refused'), never reports it done ('timeout'), reports something else ('mismatch') or
     *  is offline ('offline'). */
    onDeviceError: null,

    /** house3d: 'pending' | 'failed' | 'offline' | null for a device (null for simulated ones). */
    status(id) {
      if (!isLive(id)) return null;
      if (isOffline(id)) return 'offline';
      if (failed.has(id)) return 'failed';
      const g = intent.get(id);
      return outbox.has(id) || verify.has(id) || (g && Object.keys(g.want).length) ? 'pending' : null;
    },
    /** house3d: fn(id) whenever a device's status() may have changed. Returns its remover. */
    onStatus(fn) { statusFns.add(fn); return () => statusFns.delete(fn); },
    /** Who is changing things right now when it is not the person at this screen ("ChatGPT"…). */
    source: null,

    /** What the panel may offer for this AC: modes, fan speeds, and the optional extras. */
    acFeatures(id) {
      return features[id] || { modes: AC_MODES, fans: AC_FANS, sleep: true, eco: true, swing: true };
    },

    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    setLight(id, patch) {
      const cfg = lightCfg.get(id);
      // A dumb device has no switch of its own: its power source is switched instead.
      if (cfg?.dumb) {
        if (cfg.poweredBy && 'on' in patch) store.setLight(cfg.poweredBy, { on: patch.on });
        return;
      }
      if (isOffline(id)) { fail(id, 'offline'); return; }
      if (writeLight(id, patch)) {
        state.scene = null;
        emit({ type: 'light', id });
        for (const s of mirrorCover(id)) emit({ type: 'light', id: s });
      }
    },
    toggleLight(id) { store.setLight(id, { on: !state.lights[id].on }); },

    setAllLights(on) {
      let any = false;
      for (const id of Object.keys(state.lights)) if (bulk(lightCfg.get(id))) any = writeLight(id, { on }) || any;
      if (any) { state.scene = null; emit({ type: 'bulk' }); }
    },

    /** house3d: several lights at once (a room's): patch, or patch(id) for each; one change event.
     *  Offline ones are left out (the room card counts them). */
    setLights(ids, patch) {
      let any = false;
      for (const id of ids) {
        const p = typeof patch === 'function' ? patch(id) : patch;
        if (p && !lightCfg.get(id)?.dumb) any = writeLight(id, p) || any;
      }
      for (const id of ids) mirrorCover(id);
      if (any) { state.scene = null; emit({ type: 'bulk' }); }
    },

    setAC(id, patch) {
      if (isOffline(id)) { fail(id, 'offline'); return; }
      if (writeAC(id, patch)) emit({ type: 'ac', id });
    },

    /** True while a scene is in force: an on/off scene while any lamp it turns on is lit. */
    sceneActive(sceneId) {
      const scene = config.scenes.find((s) => s.id === sceneId);
      if (!scene?.toggle) return state.scene === sceneId;
      return sceneTargets(scene).some((id) => state.lights[id]?.on);
    },

    applyScene(sceneId) {
      const scene = config.scenes.find((s) => s.id === sceneId);
      if (!scene) return;
      // An on/off scene ("Living room") a second time turns its lamps (and ACs) off again.
      if (scene.toggle && store.sceneActive(sceneId)) {
        for (const id of sceneTargets(scene)) writeLight(id, { on: false });
        for (const id of sceneTargets(scene, 'acs')) writeAC(id, { on: false });
        if (state.scene === sceneId) state.scene = null;
        emit({ type: 'bulk' });
        return;
      }
      for (const id of Object.keys(state.lights)) {
        if (lightCfg.get(id).dumb) continue;
        const patch = { ...(bulk(lightCfg.get(id)) ? scene.lights['*'] || {} : {}), ...(scene.lights[id] || {}) };
        // A scene that sets a white temperature should not be overridden by a stale colour.
        if (!('color' in patch) && 'temp' in patch) patch.color = null;
        writeLight(id, patch);
      }
      for (const id of Object.keys(state.acs)) {
        const patch = { ...(acCfg.get(id).critical ? {} : scene.acs['*'] || {}), ...(scene.acs[id] || {}) };
        if (Object.keys(patch).length) writeAC(id, patch);
      }
      state.scene = sceneId;
      emit({ type: 'bulk', scene: sceneId });
    },

    /** Reports the state again, for a view that has only just started. */
    share() { post('state', { lights: state.lights, acs: state.acs, scene: state.scene }); },

    // The state of another view of this home (see emit). Nothing goes to the devices:
    // the view where the change was made has already sent it.
    adopt(other) {
      let any = false;
      for (const [id, s] of Object.entries(other.lights || {})) any = writeLight(id, s, { remote: true }) || any;
      for (const [id, s] of Object.entries(other.acs || {})) any = writeAC(id, s, { remote: true }) || any;
      const scene = other.scene ?? null;
      if (scene !== state.scene) { state.scene = scene; any = true; }
      if (any) emit({ type: 'bulk', remote: true, adopted: true, source: other.source || null });
    },

    // State reported by real devices (native provider). Never echoed back as a command.
    applyRemote(update) {
      let any = false;
      for (const [id, patch] of Object.entries(update.lights || {})) any = writeLight(id, screen(id, patch), { remote: true }) || any;
      for (const [id, patch] of Object.entries(update.acs || {})) any = writeAC(id, screen(id, patch), { remote: true }) || any;
      for (const [id, f] of Object.entries(update.features || {})) {
        if (!state.acs[id] || JSON.stringify(features[id]) === JSON.stringify(f)) continue;
        features[id] = f;
        any = true;
      }
      if (any) emit({ type: 'bulk', remote: true });
    },
  };

  // Without real sensors the room temperature is simulated: it drifts towards the
  // set-point while an AC runs and back towards the outdoor-ish ambient when it is off.
  setInterval(() => {
    let any = false;
    for (const [id, a] of Object.entries(state.acs)) {
      const cfg = acCfg.get(id);
      if (cfg.tuya?.sensorId || cfg.sensor?.id || cfg.link?.id) continue; // a real sensor or unit reports this room
      const ambient = Math.min(config.outdoorTemp - 2, 27);
      const goal = a.on && a.mode !== 'fan' ? a.target : ambient;
      const step = a.on ? 0.2 : 0.1;
      const next = Math.abs(goal - a.roomTemp) <= step ? goal : a.roomTemp + Math.sign(goal - a.roomTemp) * step;
      if (next !== a.roomTemp) { a.roomTemp = Math.round(next * 10) / 10; any = true; }
    }
    if (any) { for (const fn of listeners) fn({ type: 'tick' }); persist(); }
  }, 3000);

  return store;
}
