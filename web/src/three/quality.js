// house3d: render quality tier for this device: 'low' | 'balanced' | 'full' (presets in prefs.js).
//
// - low: old mobile GPUs (the Galaxy Tab S3's Adreno 530 in the HA app's WebView), picked from the
//   GPU name.
// - balanced: mid GPUs, among them A12-era iPads and iPhones.
//   Every Apple GPU reports itself as "Apple GPU", so the A12-era iPads and iPhones are told apart
//   by their screen class (these screens only came with A9–A13 chips, plus the 12/13 mini).
// - full: everything else (recent iPhones, M-series Macs, desktop GPUs).
// The dashboard's frame URL is fixed, so the choice can also be pinned per device: in the editor
// (Home settings -> Graphics) or with ?quality=low|balanced|high (?quality=auto forgets the pin).

const KEY = 'house3d.quality';
const OLD_GPU = /Adreno \(TM\) [2-5]\d\d\b|Mali-(T|G5[12]\b|G7[12]\b)|PowerVR/i;
const MID_GPU = /Adreno \(TM\) 6[0-4]\d\b|Mali-G(57|68|76|77|78)\b|Maleoon/i;
// short x long side in CSS px: iPad mini 5 / iPad 5-6 (768x1024), iPad 7-9 (810x1080), iPad Air 3 /
// iPad Pro 10.5 (834x1112), iPhone 8 / SE 2-3 (375x667), 8 Plus (414x736), X / XS / 11 Pro / 12-13
// mini (375x812), XR / XS Max / 11 / 11 Pro Max (414x896)
const OLD_APPLE_SCREENS = new Set(['768x1024', '810x1080', '834x1112', '375x667', '414x736', '375x812', '414x896']);

function gpuName() {
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return name;
  } catch {
    return '';
  }
}

function oldApple(gpu) {
  if (!/Apple GPU/i.test(gpu) || !(navigator.maxTouchPoints > 1)) return false; // a Mac has no touch screen
  const s = [screen.width, screen.height].sort((a, b) => a - b).join('x');
  return OLD_APPLE_SCREENS.has(s);
}

const PINS = { low: 'low', balanced: 'balanced', high: 'full' };

/** 'low' | 'balanced' | 'high' pinned on this device, or null for automatic. */
export function pinnedQuality() {
  try { const v = localStorage.getItem(KEY); return v in PINS ? v : null; } catch { return null; }
}

export function pinQuality(v) {
  try { if (v in PINS) localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch { /* private mode */ }
}

function decide() {
  const q = new URLSearchParams(location.search).get('quality');
  if (q in PINS || q === 'auto') pinQuality(q === 'auto' ? null : q);
  const gpu = gpuName();
  const pinned = pinnedQuality();
  if (pinned) return { tier: PINS[pinned], source: 'pinned', gpu };
  const lowMemory = Number.isFinite(navigator.deviceMemory) && navigator.deviceMemory <= 2;
  const tier = OLD_GPU.test(gpu) || lowMemory ? 'low' : MID_GPU.test(gpu) || oldApple(gpu) ? 'balanced' : 'full';
  return { tier, source: 'auto', gpu };
}

export const QUALITY = decide();
/** Names of the tiers, as the Display panel shows them. */
export const TIER_NAMES = { low: '省电', balanced: '均衡', full: '全效果' };
// shows in `adb logcat | grep house3d` on Android (WebView console lines go to logcat)
console.info(`[house3d] quality: ${QUALITY.tier} (${QUALITY.source}; GPU: ${QUALITY.gpu || 'unknown'})`);
