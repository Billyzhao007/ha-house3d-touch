// house3d: per-device display preferences (this browser / app only): layout and graphics.
import { QUALITY } from './three/quality.js';

const LAYOUT_KEY = 'house3d:layout';
const GFX_KEY = 'house3d.gfx';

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
// house3d render path (three/world.js, batch.js, glow.js):
// batch: merge static geometry (fewer draw calls; needs a reload) · lightBudget: lights that are
// off leave the shaders (fixed slots) · glowLite: the lean bloom instead of UnrealBloom ·
// glowSamples: MSAA of the lean bloom's scene target · lampShadowCap: most lamps casting shadows
// (slots go to lamps that are on first when lightBudget is on) · lightCull: lights skipped where
// they do not reach (same image) · fastShaders: one-tap lamp shadows (slightly firmer edges) ·
// both three/shaderpatch.js, need a reload · motionPixelRatio: pixel ratio while the camera moves
// (null = pixelRatio always); once still the stage redraws at pixelRatio · maxFps: frame-rate
// cap (0 = none; 60 halves the work on 120 Hz phones; live) · sharpFade: ms to crossfade from the
// soft moving image to the sharp redraw (lean glow only; 0 = instant; live) · shadowMix: false =
// never a lamp's cube shadow next to a sun/spot shadow (Adreno 530 driver bug: black stage; live).
// Low = measured on the Tab S3 (Adreno 530), screen visible: 58 fps at 1x with lean glow, sun +
// 2 lamp shadows; 48 / 39 / 32 fps at 1.25x / 1.5x / native 1.75x. So it moves at 1x and redraws
// sharp (native) when still. antialias stays off there: MSAA cost more than everything else.
// Full keeps its look; it only takes the parts that draw the same image (batch, lightBudget,
// lightCull), which cut the work (and heat) on every device.
const GFX_LOW = { pixelRatio: 2, motionPixelRatio: 1, glow: true, glowLite: true, glowSamples: 0, lampShadows: true, lampShadowCap: 2,
  sunShadows: true, sunDetail: 1024, windowLight: false, antialias: false, flatUI: true, batch: true, lightBudget: true,
  lightCull: true, fastShaders: true, maxFps: 0, sharpFade: 150, shadowMix: false };
const GFX_FULL = { pixelRatio: 2, motionPixelRatio: null, glow: true, glowLite: false, glowSamples: 0, lampShadows: true,
  lampShadowCap: 8, sunShadows: true, sunDetail: 2048, windowLight: true, antialias: false, flatUI: false, batch: true,
  lightBudget: true, lightCull: true, fastShaders: false, maxFps: 0, sharpFade: 0, shadowMix: true };
export const GFX_DEFAULTS = QUALITY.low ? { ...GFX_LOW } : { ...GFX_FULL };
export const GFX_PRESETS = { low: { ...GFX_LOW }, full: { ...GFX_FULL } };
function changed() { try { return JSON.parse(read(GFX_KEY) || '{}') || {}; } catch { return {}; } }
export const gfx = () => ({ ...GFX_DEFAULTS, ...changed() });
export function setGfx(patch) { write(GFX_KEY, JSON.stringify({ ...changed(), ...patch })); return gfx(); }
export function resetGfx() { write(GFX_KEY, null); return gfx(); }
export const gfxCustomised = () => Object.keys(changed()).length > 0;

/** house3d: puts this device's UI preferences on the page: html.lowpower while flatUI is on. */
export function applyUiPrefs() {
  document.documentElement.classList.toggle('lowpower', Boolean(gfx().flatUI));
}
