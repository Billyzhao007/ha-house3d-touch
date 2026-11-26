// house3d: bridge to Home Assistant instead of House Control's native shell.
// The UI behaves like the plain browser build (isNative stays false); the only native call
// that does anything is 'command', which goes to Home Assistant through ha.js.
import { command, getHass, listDevices, saveStoredPlan } from './ha.js';

export const isNative = false;

// The full-screen phone/tablet layout (3D beside or above the controls) suits a dashboard best.
const query = new URLSearchParams(location.search);
// The editor gets the desktop layout on a wide screen and the touch layout on a phone.
export const platform = query.get('platform') || (query.get('mode') === 'editor' && innerWidth >= 900 ? 'web' : 'ios');
export const isPhone = platform === 'ios';

/** True when device commands reach real hardware (we are framed by Home Assistant). */
export const canCommand = () => Boolean(getHass());

export function post() { /* no native shell to tell */ }

export function haptic() {}

// Entry points main.js attaches; ha.js feeds incoming.applyRemote.
export const incoming = (window.house = window.house || {});

export async function call(type, payload = {}) {
  if (type === 'command') return command(payload);
  if (type === 'services.info') return { homeassistant: { connected: canCommand(), name: 'This Home Assistant' } };
  if (type === 'devices.all') return { devices: listDevices(), errors: {} };
  if (type === 'savePlan') {
    await saveStoredPlan(payload.config);
    return { ok: true };
  }
  throw new Error('Not available in Home Assistant');
}
