// house3d: Browser Mod's screensaver and House 3D's frame.
//
// Browser Mod blanks the screen with a black overlay on the top-level Home Assistant page that
// lets touches through (pointer-events: none) and wakes on pointerdown / pointermove / keydown on
// the TOP window. With House 3D on screen a touch lands in this frame instead, so (1) the screen
// never wakes and (2) the blind tap switches whatever is under it. So, from inside the frame:
//   - while the overlay is dark: pass the touch up to the top window (Browser Mod wakes and tells
//     Home Assistant) and swallow the whole tap here, so the wake-up tap switches nothing;
//   - while it is not: pass taps and keys up (at most once a second) so Browser Mod's idle timer
//     sees that someone is using the screen.

const SWALLOW_MS = 900; // the rest of a wake-up tap (pointerup, click…) is swallowed too
let swallowUntil = 0;
let lastForward = 0;

function topWindow() {
  try { return window.parent !== window && window.parent.document ? window.parent : null; } catch { return null; }
}

function blackedOut(top) {
  try { return Boolean(top.document.querySelector('.browser-mod-blackout')?.hasAttribute('dark')); } catch { return false; }
}

function forward(top, type) {
  try {
    const Ctor = type.startsWith('key') ? top.KeyboardEvent : top.PointerEvent || top.MouseEvent;
    top.dispatchEvent(new Ctor(type, { bubbles: true }));
  } catch { /* the top page went away */ }
}

const swallow = (e) => { if (e.cancelable) e.preventDefault(); e.stopImmediatePropagation(); };

export function initWake() {
  const top = topWindow();
  if (!top) return; // opened on its own, not inside Home Assistant
  for (const type of ['pointerdown', 'pointermove', 'keydown']) {
    window.addEventListener(type, (e) => {
      const now = performance.now();
      if (blackedOut(top)) {
        forward(top, type);
        swallowUntil = now + SWALLOW_MS;
        swallow(e);
        return;
      }
      if (now < swallowUntil) { swallow(e); return; }
      if (type !== 'pointermove' && now - lastForward > 1000) { lastForward = now; forward(top, type); }
    }, { capture: true, passive: false });
  }
  for (const type of ['pointerup', 'pointercancel', 'click', 'dblclick', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'contextmenu', 'keyup']) {
    window.addEventListener(type, (e) => {
      if (performance.now() < swallowUntil || blackedOut(top)) swallow(e);
    }, { capture: true, passive: false });
  }
}
