// house3d: render quality for this device.
//
// Old mobile GPUs (the Galaxy Tab S3's Adreno 530 in the HA app's WebView) can't keep up with the
// full path (bloom post-processing into a 4x MSAA half-float target at up to 2x resolution, and up
// to 8 shadow-casting lamps), so they get a low-power path, picked automatically from the GPU name.
// The dashboard's frame URL is fixed, so the choice can also be pinned per device: in the editor
// (Home settings -> Graphics) or with ?quality=low|high (?quality=auto forgets the pin).

const KEY = 'house3d.quality';
const OLD_GPU = /Adreno \(TM\) [2-5]\d\d\b|Mali-(T|G5[12]\b|G7[12]\b)|PowerVR/i;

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

/** 'low' | 'high' pinned on this device, or null for automatic. */
export function pinnedQuality() {
  try { const v = localStorage.getItem(KEY); return v === 'low' || v === 'high' ? v : null; } catch { return null; }
}

export function pinQuality(v) {
  try { if (v === 'low' || v === 'high') localStorage.setItem(KEY, v); else localStorage.removeItem(KEY); } catch { /* private mode */ }
}

function decide() {
  const q = new URLSearchParams(location.search).get('quality');
  if (q === 'low' || q === 'high' || q === 'auto') pinQuality(q === 'auto' ? null : q);
  const gpu = gpuName();
  const pinned = pinnedQuality();
  if (pinned) return { low: pinned === 'low', source: 'pinned', gpu };
  const lowMemory = Number.isFinite(navigator.deviceMemory) && navigator.deviceMemory <= 2;
  return { low: OLD_GPU.test(gpu) || lowMemory, source: 'auto', gpu };
}

export const QUALITY = decide();
// shows in `adb logcat | grep house3d` on Android (WebView console lines go to logcat)
console.info(`[house3d] quality: ${QUALITY.low ? 'low' : 'high'} (${QUALITY.source}; GPU: ${QUALITY.gpu || 'unknown'})`);
