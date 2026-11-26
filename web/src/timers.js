// house3d: auto-off timers of the plan's linked devices, found in Home Assistant with nothing to
// configure. Three kinds:
//   tplink     the plug's own auto-off (TP-Link / Tapo): on the same device a switch "Auto-off
//              enabled", a number "Turn off in" (minutes) and a timestamp sensor "Auto-off at"
//   countdown  a countdown number on the same device (Tuya / localtuya "Timer"): seconds left, 0 = none
//   automation "when it turns on: wait D, turn it off" (a delay) or "on for D: turn it off" (a `for`)
// watchTimers() reports, every second, which items are counting down: { left, total } in seconds.
import { getHass } from './ha.js';

const list = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const objectId = (eid) => eid.split('.')[1] || '';
const isOn = (s) => Boolean(s) && !['off', 'unavailable', 'unknown', 'standby'].includes(s.state);
const UNIT = { s: 1, sec: 1, min: 60, h: 3600 };

/** A Home Assistant duration (seconds, "HH:MM:SS", or { hours, minutes, ... }) in seconds; null if templated. */
function seconds(d) {
  if (d == null) return null;
  if (typeof d === 'number') return d;
  if (typeof d === 'string') {
    if (d.includes('{')) return null;
    const p = d.split(':').map(Number);
    if (p.some((n) => !Number.isFinite(n))) return null;
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p.length === 2 ? p[0] * 3600 + p[1] * 60 : p[0];
  }
  if (typeof d === 'object') {
    const v = (k) => Number(d[k]) || 0;
    return v('days') * 86400 + v('hours') * 3600 + v('minutes') * 60 + v('seconds') + v('milliseconds') / 1000;
  }
  return null;
}

/** Every linked item that has a timer: Map(item id -> { entity, tplink?, countdown?, autos[] }). */
export async function findTimers(config) {
  const hass = getHass();
  const out = new Map();
  if (!hass?.states) return out;
  const st = hass.states;
  const reg = hass.entities || {};
  const byDevice = new Map();
  for (const [eid, e] of Object.entries(reg)) if (e?.device_id) byDevice.set(e.device_id, [...(byDevice.get(e.device_id) || []), eid]);
  const siblings = (eid) => (reg[eid]?.device_id ? byDevice.get(reg[eid].device_id) || [] : []);
  const key = (eid) => reg[eid]?.translation_key;

  // automations that switch something off a while after it comes on
  const autos = new Map(); // entity -> [{ automation, name, delay, mode }]
  const autoIds = Object.keys(st).filter((e) => e.startsWith('automation.'));
  const configs = await Promise.all(autoIds.map((e) => hass.callWS?.({ type: 'automation/config', entity_id: e }).then((r) => [e, r?.config], () => [e, null])));
  let uuid = null; // entity registry id -> entity id (device triggers and actions name entities that way)
  const needsUuid = configs.some(([, c]) => c && JSON.stringify(c).includes('"device_id"'));
  if (needsUuid) {
    try { uuid = new Map((await hass.callWS({ type: 'config/entity_registry/list' })).map((r) => [r.id, r.entity_id])); } catch { uuid = new Map(); }
  }
  const resolve = (x) => (typeof x !== 'string' ? null : x.includes('.') ? x : uuid?.get(x) || null);
  const ents = (x) => list(x).map(resolve).filter(Boolean);
  const turnsOff = (a, E) => {
    const svc = a.action ?? a.service;
    if (typeof svc === 'string' && /\.turn_off$/.test(svc)) return [...ents(a.target?.entity_id), ...ents(a.entity_id), ...ents(a.data?.entity_id)].includes(E);
    return a.type === 'turn_off' && resolve(a.entity_id) === E;
  };
  for (const [eid, cfg] of configs) {
    if (!cfg) continue;
    const acts = list(cfg.actions ?? cfg.action).filter((a) => a && a.enabled !== false);
    for (const t of list(cfg.triggers ?? cfg.trigger)) {
      if (!t || t.enabled === false) continue;
      const kind = t.trigger ?? t.platform;
      const turnsOn = (kind === 'state' && String(t.to) === 'on') || (kind === 'device' && t.type === 'turned_on');
      if (!turnsOn) continue;
      for (const E of ents(t.entity_id)) {
        const off = acts.findIndex((a) => turnsOff(a, E));
        if (off < 0) continue;
        const forS = seconds(t.for);
        let entry = null;
        if (forS) entry = { mode: 'for', delay: forS };
        else {
          const d = acts.slice(0, off).filter((a) => a.delay != null).reduce((s, a) => s + (seconds(a.delay) ?? NaN), 0);
          if (d > 0) entry = { mode: 'delay', delay: d };
        }
        if (entry) autos.set(E, [...(autos.get(E) || []), { ...entry, automation: eid, name: st[eid]?.attributes?.friendly_name || cfg.alias || eid }]);
      }
    }
  }

  for (const l of config.lights) {
    const E = l.link?.service === 'homeassistant' ? l.link.id : null;
    if (!E) continue;
    const sib = siblings(E);
    const obj = objectId(E);
    const find = (tk, fallback) => sib.find((e) => key(e) === tk) || (st[fallback] ? fallback : null);
    const src = { entity: E, autos: autos.get(E) || [] };
    const at = find('auto_off_at', `sensor.${obj}_auto_off_at`);
    if (at) src.tplink = { at, enabled: find('auto_off_enabled', `switch.${obj}_auto_off_enabled`), minutes: find('auto_off_minutes', `number.${obj}_turn_off_in`) };
    // a countdown number on the same device; with several, the one named most like this switch
    const counts = sib.filter((e) => e.startsWith('number.') && /timer|countdown/i.test(`${e} ${reg[e]?.name || ''}`));
    const common = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };
    const cd = counts.sort((a, b) => common(objectId(b), obj) - common(objectId(a), obj))[0];
    if (cd) src.countdown = cd;
    if (src.tplink || src.countdown || src.autos.length) out.set(l.id, src);
  }
  return out;
}

/** Is this source counting down now? { left, total, how } in seconds, or null. `memo` keeps countdown totals. */
export function timerNow(src, st, now = Date.now(), memo = new Map()) {
  const dev = st[src.entity];
  if (!isOn(dev)) return null;
  const cands = [];
  if (src.tplink && (!src.tplink.enabled || st[src.tplink.enabled]?.state === 'on')) {
    const ends = Date.parse(st[src.tplink.at]?.state);
    const mins = Number(st[src.tplink.minutes]?.state);
    if (ends > now) cands.push({ ends, total: Number.isFinite(mins) && mins > 0 ? mins * 60 : 0, how: 'Auto-off' });
  }
  if (src.countdown) {
    const n = st[src.countdown];
    const v = Number(n?.state) * (UNIT[n?.attributes?.unit_of_measurement] || 1);
    if (v > 0) {
      const ends = Date.parse(n.last_updated) + v * 1000;
      const m = memo.get(src.countdown);
      const total = m && m.since === dev.last_changed ? Math.max(m.total, v) : v; // the longest seen while on
      memo.set(src.countdown, { since: dev.last_changed, total });
      if (ends > now) cands.push({ ends, total, how: 'Timer' });
    }
  }
  for (const a of src.autos) {
    const au = st[a.automation];
    if (!au || au.state !== 'on') continue;
    let ends = null;
    if (a.mode === 'for') ends = Date.parse(dev.last_changed) + a.delay * 1000;
    else if (au.attributes?.current > 0) {
      const lt = Date.parse(au.attributes.last_triggered);
      if (lt >= Date.parse(dev.last_changed) - 10000) ends = lt + a.delay * 1000; // started by this turn-on
    }
    if (ends > now) cands.push({ ends, total: a.delay, how: a.name });
  }
  if (!cands.length) return null;
  const c = cands.sort((x, y) => x.ends - y.ends)[0];
  const left = (c.ends - now) / 1000;
  return { left, total: Math.max(c.total, left), how: c.how };
}

/** Short and long forms of a time left: "2h05" / "42m" / "45s", and "2:05:10" / "42:10". */
export function shortLeft(s) {
  s = Math.max(0, Math.ceil(s));
  if (s >= 3600) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
  if (s >= 60) return `${Math.ceil(s / 60)}m`;
  return `${s}s`;
}
export function longLeft(s) {
  s = Math.max(0, Math.ceil(s));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${mm}:${p(ss)}`;
}
/** "2 h 5 min" for durations people set. */
export function spoken(s) {
  const hh = Math.floor(s / 3600), mm = Math.round((s % 3600) / 60);
  return [hh ? `${hh} h` : '', mm ? `${mm} min` : ''].filter(Boolean).join(' ') || '0 min';
}

/**
 * Watches the timers: `sources(map)` once found (and again every 10 minutes: automations change),
 * `tick(map)` every second with the items counting down: Map(item id -> { left, total, how }).
 */
export function watchTimers(config, { sources, tick }, { interval = 1000 } = {}) {
  let src = new Map();
  const memo = new Map();
  let stopped = false;
  const refind = async () => {
    try { src = await findTimers(config); } catch { src = new Map(); }
    if (!stopped) sources?.(src);
  };
  refind();
  const again = setInterval(refind, 10 * 60 * 1000);
  const t = setInterval(() => {
    const st = getHass()?.states;
    if (!st || !src.size) return;
    const active = new Map();
    for (const [id, s] of src) {
      const now = timerNow(s, st, Date.now(), memo);
      if (now) active.set(id, now);
    }
    tick?.(active);
  }, interval);
  return () => { stopped = true; clearInterval(t); clearInterval(again); };
}
