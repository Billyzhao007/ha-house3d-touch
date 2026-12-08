// house3d: per-device display preferences (this browser / app only): layout, graphics, night look.
import { QUALITY } from './three/quality.js';
import { NIGHT_LOOK_NAMES, DEFAULT_NIGHT_LOOK } from './three/nightlook.js';

const LAYOUT_KEY = 'house3d:layout';
const GFX_KEY = 'house3d.gfx';
const NIGHT_KEY = 'house3d.night';

const read = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } };

/** 'split' | 'stack' pinned on this device, or null for automatic (a ?layout= in the URL wins). */
export function layoutPin() {
  const q = new URLSearchParams(location.search).get('layout');
  if (q === 'split' || q === 'stack') return q;
  const v = read(LAYOUT_KEY);
  return v === 'split' || v === 'stack' ? v : null;
}
export function setLayoutPin(v) {
  write(LAYOUT_KEY, v === 'split' || v === 'stack' ? v : null);
  window.dispatchEvent(new Event('house3d:layout'));
}

// Graphics: what the device starts with (from its GPU) plus what was changed on this device.
// pixelRatio = the most device pixels per CSS pixel to draw (1 = normal resolution).
// flatUI: no blur / shadows on the controls over the 3D view (html.lowpower, see style.css)
// house3d render path (three/world.js, post.js, batch.js, shaderpatch.js):
// batch: merge static geometry (fewer draw calls; needs a reload) · lightSlots: lights shaded at
// once (60 % spot lights; a fixed number, so switching lamps never recompiles a shader; a room's
// lamps without a slot are stood in for by the ones with) · msaa: MSAA samples of the scene
// (0 / 2 / 4) · fxaa: edge smoothing after the scene where msaa is 0 · glowMinPx: the smallest a
// lamp's glow is drawn, CSS px (steady lamp dots and strips from afar; 0 = off) · lampShadowCap:
// most lamps casting shadows (lamps that are on first) · lightCull: lights skipped where they do
// not reach (same image) · fastShaders: one-tap lamp shadows (slightly firmer edges) · both
// three/shaderpatch.js, need a reload · motionPixelRatio: the lowest pixel ratio dynamic
// resolution may draw at while the camera moves (it follows the frame times; null = always
// pixelRatio); once still the stage redraws at pixelRatio · maxFps: frame-rate cap (0 = none; 60
// halves the work on 120 Hz phones; live) · sharpFade: ms to crossfade from the soft moving image
// to the sharp redraw (0 = instant; live) · shadowMix: false = never a lamp's cube shadow next to a
// sun/spot shadow (Adreno 530 driver bug: black stage; live) · taa: temporal anti-aliasing
// (three/taa.js: thin railings, frames and lamp strips hold still while the camera moves; a few
// frames more are drawn after it stops; live).
// Low = measured on the Tab S3 (Adreno 530), screen visible: 58 fps at 1x with the lean glow, sun
// + 2 lamp shadows; 48 / 39 / 32 fps at 1.25x / 1.5x / native 1.75x. So it may move at 1x and
// redraws sharp (native) when still; no MSAA there (it cost more than everything else).
// Balanced = A12-class tablets and phones: native resolution when still, dynamic resolution down
// to 1x while moving, 8 light slots + 3 lamp shadows (spot lamps), FXAA instead of MSAA (a 4x
// MSAA HDR target at 2224x1668 alone is ~130 MB).
// Full = recent phones / M-series class: 4x MSAA + TAA, 16 light slots + 8 lamp shadows, dynamic
// resolution down to 1.5x only when frames run late.
const GFX_LOW = { pixelRatio: 2, motionPixelRatio: 1, glow: true, msaa: 0, fxaa: true, glowMinPx: 2, lampShadows: true,
  lampShadowCap: 2, sunShadows: true, sunDetail: 1024, windowLight: false, flatUI: true, batch: true, lightSlots: 4,
  lightCull: true, fastShaders: true, maxFps: 0, sharpFade: 150, shadowMix: false, taa: false };
const GFX_BALANCED = { pixelRatio: 2, motionPixelRatio: 1, glow: true, msaa: 0, fxaa: true, glowMinPx: 2, lampShadows: true,
  lampShadowCap: 3, sunShadows: true, sunDetail: 1024, windowLight: true, flatUI: false, batch: true, lightSlots: 8,
  lightCull: true, fastShaders: true, maxFps: 0, sharpFade: 150, shadowMix: true, taa: false };
const GFX_FULL = { pixelRatio: 2, motionPixelRatio: 1.5, glow: true, msaa: 4, fxaa: false, glowMinPx: 2, lampShadows: true,
  lampShadowCap: 8, sunShadows: true, sunDetail: 2048, windowLight: true, flatUI: false, batch: true, lightSlots: 16,
  lightCull: true, fastShaders: false, maxFps: 0, sharpFade: 0, shadowMix: true, taa: true };
export const GFX_PRESETS = { low: { ...GFX_LOW }, balanced: { ...GFX_BALANCED }, full: { ...GFX_FULL } };
export const GFX_DEFAULTS = { ...GFX_PRESETS[QUALITY.tier] };
// settings stored by older versions (glowLite, antialias, lightBudget, glowSamples) no longer apply
const KNOWN = new Set(Object.keys(GFX_FULL));
function changed() {
  try { return Object.fromEntries(Object.entries(JSON.parse(read(GFX_KEY) || '{}') || {}).filter(([k]) => KNOWN.has(k))); } catch { return {}; }
}
export const gfx = () => ({ ...GFX_DEFAULTS, ...changed() });
export function setGfx(patch) { write(GFX_KEY, JSON.stringify({ ...changed(), ...patch })); return gfx(); }
export function resetGfx() { write(GFX_KEY, null); return gfx(); }
export const gfxCustomised = () => Object.keys(changed()).length > 0;

/** The night look on this device: 'soft' (the default) | 'bright' (three/nightlook.js). */
export function nightLook() {
  const v = read(NIGHT_KEY);
  return NIGHT_LOOK_NAMES.includes(v) ? v : DEFAULT_NIGHT_LOOK;
}
/** Keeps the night look on this device (the default is stored as nothing); returns what applies. */
export function setNightLook(v) {
  write(NIGHT_KEY, NIGHT_LOOK_NAMES.includes(v) && v !== DEFAULT_NIGHT_LOOK ? v : null);
  return nightLook();
}

/** house3d: puts this device's UI preferences on the page: html.lowpower while flatUI is on. */
export function applyUiPrefs() {
  document.documentElement.classList.toggle('lowpower', Boolean(gfx().flatUI));
}
