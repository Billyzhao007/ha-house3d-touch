// house3d: the countdown badge over a device with an auto-off timer: a ring that drains as the
// time runs out, the time left in the middle. Constant size on screen, seen through walls.
import * as THREE from 'three';
import { T } from '../ui/strings.js';

const PX = 128;
const SIZE = 0.024; // of the distance to the camera: ~5.6 % of the view's height (fov 24°)

export function makeTimerBadge() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PX;
  const ctx = canvas.getContext('2d');
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false, sizeAttenuation: false }));
  sprite.scale.setScalar(SIZE);
  sprite.renderOrder = 11;
  sprite.visible = false;
  let drawn = '';

  /** Draws { left, total } (seconds); returns true when the picture changed. */
  function set(t) {
    const frac = Math.max(0, Math.min(1, t.left / (t.total || t.left || 1)));
    const text = T.badgeLeft(Math.max(0, Math.ceil(t.left)));
    const last = t.left < 60;
    const sig = `${text}|${Math.round(frac * 240)}|${last}`;
    if (sig === drawn) return false;
    drawn = sig;
    const c = PX / 2;
    ctx.clearRect(0, 0, PX, PX);
    ctx.beginPath(); ctx.arc(c, c, 60, 0, Math.PI * 2); ctx.fillStyle = 'rgba(12, 16, 24, 0.82)'; ctx.fill();
    ctx.lineWidth = 9; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.arc(c, c, 50, 0, Math.PI * 2); ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)'; ctx.stroke();
    ctx.beginPath(); ctx.arc(c, c, 50, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * frac);
    ctx.strokeStyle = last ? '#ff8a5c' : '#ffc24d'; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `700 ${text.length > 3 ? 30 : 36}px system-ui, sans-serif`;
    ctx.fillText(text, c, c - 6);
    ctx.font = '600 17px system-ui, sans-serif'; ctx.globalAlpha = 0.7;
    ctx.fillText(T.badgeOff, c, c + 24);
    ctx.globalAlpha = 1;
    tex.needsUpdate = true;
    return true;
  }
  return { sprite, set };
}
