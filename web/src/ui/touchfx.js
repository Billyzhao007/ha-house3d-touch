// house3d: touch-down feedback on the 3D stage, drawn in the page (not in WebGL) so it shows on
// the very next frame whatever the scene costs to draw:
// - press(items): a ring round the device the finger is on (its effective target, at least 44 pt),
//   or faint rings round each device the touch may mean when it is ambiguous;
// - confirm(): the tap was taken (the ring pops and fades);
// - clear(): the press became a drag, a pinch or nothing (the rings fade at once).
// Items are { x, y (client px), size (px), chosen }.
import { h } from './dom.js';

export function createTouchFx(host) {
  const layer = h('div.touchfx', { 'aria-hidden': 'true' });
  host.append(layer);
  let timer = 0;

  function press(items) {
    clearTimeout(timer);
    layer.replaceChildren(...items.map((it) => h(`div.touchfx-ring${it.chosen ? '.chosen' : ''}`, {
      style: { left: `${it.x}px`, top: `${it.y}px`, width: `${it.size}px`, height: `${it.size}px` },
    })));
    layer.classList.remove('out', 'done');
    layer.classList.add('in');
  }
  function fade(cls, ms) {
    if (!layer.childElementCount) return;
    layer.classList.remove('in');
    layer.classList.add(cls);
    clearTimeout(timer);
    timer = setTimeout(() => { layer.replaceChildren(); layer.classList.remove(cls); }, ms);
  }
  return {
    press,
    confirm: () => fade('done', 320),
    clear: () => fade('out', 160),
  };
}
