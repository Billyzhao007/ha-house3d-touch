// house3d: dragging a curtain or a skylight shade in the model sets its position (three/world.js).
// Pure geometry: where the cover gathers when open and where it shuts, in the fixture's own frame,
// and whether a drag on screen runs along that way.
import * as THREE from 'three';

const rad = THREE.MathUtils.degToRad;

/**
 * The cover's open and shut ends in its local frame: { gather, shut } (THREE.Vector3). `localX` is
 * where the press met it (local x): a centre-opening curtain is dragged by the half pressed.
 * Skylight shades slide along their (tilted) depth; roller and day-night shades go up and down;
 * cloth curtains gather to one side ("open": left | right), both sides (default) or the centre.
 */
export function coverEnds(cfg, localX = 0) {
  if (cfg.type === 'skylight') {
    const D = cfg.depth ?? 1;
    const y = cfg.y ?? 2.8;
    const tilt = -rad(cfg.tilt ?? 0);
    return {
      gather: new THREE.Vector3(0, y + (D / 2) * Math.sin(tilt), (-D / 2) * Math.cos(tilt)),
      shut: new THREE.Vector3(0, y - (D / 2) * Math.sin(tilt), (D / 2) * Math.cos(tilt)),
    };
  }
  const kind = cfg.kind || 'cloth';
  const W = cfg.length ?? 1.2;
  const top = cfg.y ?? 2.6;
  const bottom = cfg.bottom ?? 0.02;
  const mid = (top + bottom) / 2;
  const side = localX < 0 ? -1 : 1;
  const at = (x, y) => new THREE.Vector3(x, y, 0.2);
  if (kind === 'roller' || kind === 'dayNight') return { gather: at(0, top), shut: at(0, bottom) };
  if (cfg.open === 'left') return { gather: at(-W / 2, mid), shut: at(W / 2, mid) };
  if (cfg.open === 'right') return { gather: at(W / 2, mid), shut: at(-W / 2, mid) };
  if (cfg.open === 'center') return { gather: at(0, mid), shut: at((side * W) / 2, mid) };
  return { gather: at((side * W) / 2, mid), shut: at(0, mid) };
}

/**
 * The screen direction that opens the cover (from its shut end `b` to its open end `a`, CSS px)
 * and how many px is fully open, if the drag's first movement (dx, dy) runs along it (within ~45°);
 * else null (the drag turns the view). Shorter than 24 px on screen: too small to drag.
 */
export function dragAxis(a, b, dx, dy) {
  if (!a || !b) return null;
  const len = Math.hypot(a.x - b.x, a.y - b.y);
  if (len < 24) return null;
  const dir = { x: (a.x - b.x) / len, y: (a.y - b.y) / len };
  const along = Math.abs(dx * dir.x + dy * dir.y) / Math.max(1, Math.hypot(dx, dy));
  return along > 0.7 ? { dir, len } : null;
}
