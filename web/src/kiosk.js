// house3d: full screen inside Home Assistant, per device.
//
// House 3D is framed by Home Assistant on the same origin, so it can reach into the frontend's
// DOM (as the HACS "kiosk-mode" plugin does) and hide the top bar and the sidebar while it is open.
// The choice is remembered in this device's storage only, so it applies on the phone or tablet
// where it was switched on and nowhere else. Leaving House 3D puts everything back.

const KEY = 'house3d:kiosk';
const STYLE_ID = 'house3d-kiosk';

// HA 2026.9+ reserves the sidebar with --ha-sidebar-width (56px collapsed, 256px expanded) on
// home-assistant-main's :host, used by ha-drawer's .sidebar-shell width and .app-content padding;
// older versions used --mdc-drawer-width. Both are zeroed.
const MAIN_CSS = `
  :host { --ha-sidebar-width: 0px !important; --ha-top-app-bar-width: 100% !important;
          --mdc-drawer-width: 0px !important; --mdc-top-app-bar-width: 100% !important; }
  ha-sidebar { display: none !important; }
  ha-drawer { --ha-sidebar-width: 0px !important; --mdc-drawer-width: 0px !important; }
  partial-panel-resolver { --ha-top-app-bar-width: 100% !important; --mdc-top-app-bar-width: 100% !important; }
`;
const ROOT_CSS = `
  :host { --header-height: 0px !important; }
  .header, app-header, ha-app-layout > app-header, .toolbar { display: none !important; }
  #view, hui-view-container { padding-top: 0 !important; min-height: 100vh !important; }
`;

// The shadow roots to style: home-assistant-main (sidebar) and hui-root (dashboard header).
function roots() {
  try {
    const ha = window.parent !== window && window.parent.document.querySelector('home-assistant');
    const main = ha?.shadowRoot?.querySelector('home-assistant-main')?.shadowRoot;
    const lovelace = main?.querySelector('ha-panel-lovelace');
    const root = lovelace?.shadowRoot?.querySelector('hui-root')?.shadowRoot;
    return { main, root };
  } catch {
    return {}; // not framed by Home Assistant (or another origin)
  }
}

function inject(shadow, css) {
  if (!shadow || shadow.getElementById(STYLE_ID)) return Boolean(shadow);
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = css;
  shadow.appendChild(style);
  return true;
}

function remove(shadow) {
  shadow?.getElementById(STYLE_ID)?.remove();
}

export const kioskWanted = () => {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
};

/** Hides Home Assistant's bars. Returns false when they could not be found (another HA layout). */
export function applyKiosk() {
  const { main, root } = roots();
  const a = inject(main, MAIN_CSS);
  const b = inject(root, ROOT_CSS);
  return a && b;
}

export function clearKiosk() {
  const { main, root } = roots();
  remove(main);
  remove(root);
}

// The app / browser full screen (status and navigation bars) needs a tap: only from the button.
function requestFull() {
  try {
    const el = window.parent.document.documentElement;
    if (!window.parent.document.fullscreenElement) el.requestFullscreen?.({ navigationUI: 'hide' })?.catch?.(() => {});
  } catch { /* not allowed here */ }
}
function exitFull() {
  try { if (window.parent.document.fullscreenElement) window.parent.document.exitFullscreen?.()?.catch?.(() => {}); } catch { /* */ }
}

/** Switches full screen on or off for this device; says whether the bars could be hidden. */
export function toggleKiosk() {
  const on = !kioskWanted();
  try { if (on) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY); } catch { /* private mode */ }
  if (on) { requestFull(); return { on, ok: applyKiosk() }; }
  clearKiosk();
  exitFull();
  return { on, ok: true };
}

/** At start: re-apply this device's choice, and always put Home Assistant back on leaving. */
export function initKiosk() {
  if (kioskWanted()) {
    // the dashboard may still be rendering: try a few times
    let n = 0;
    const t = setInterval(() => { if (applyKiosk() || ++n > 20) clearInterval(t); }, 250);
  }
  window.addEventListener('pagehide', clearKiosk);
}
