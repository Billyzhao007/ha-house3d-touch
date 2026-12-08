// house3d: first-run hints. One small card at a time, above the room bar (in thumb reach), never
// blocking the model: press and hold, double tap into a room, two-finger gestures; the walk mode's
// hint on the first walk. Each is shown once per device ("知道了"), or all are put away ("不再提示").
// Left out with ?record and ?coach=0 (screenshots, benchmarks).
import { h } from './dom.js';
import { icon } from './icons.js';
import { T } from './strings.js';

const KEY = 'house3d:coach';
const FIRST = ['hold', 'room', 'gestures'];
const ICON = { hold: 'hand', room: 'room', gestures: 'move', walk: 'walk' };
const START_MS = 2500; // after the intro, once the screen has settled
const GAP_MS = 700;

const readSeen = () => { try { return new Set(JSON.parse(localStorage.getItem(KEY) || '[]')); } catch { return new Set(); } };
const writeSeen = (s) => { try { localStorage.setItem(KEY, JSON.stringify([...s])); } catch { /* private mode */ } };

export function startCoach({ panel, host }) {
  const q = new URLSearchParams(location.search);
  if (q.has('record') || q.get('coach') === '0') return;
  const seen = readSeen();
  const queue = FIRST.filter((id) => !seen.has(id));
  let current = null;
  let timer = 0;
  let down = 0; // fingers on the screen: a hint never appears under a gesture
  window.addEventListener('pointerdown', () => { down++; }, true);
  for (const t of ['pointerup', 'pointercancel']) window.addEventListener(t, () => { down = Math.max(0, down - 1); }, true);

  const busy = () => down > 0 || host.querySelector('.mini:not(.hidden), .ring:not(.hidden), .confirm:not(.hidden), .menu, .room-card:not([hidden])')
    || panel.card.classList.contains('detail') || !panel.card.classList.contains('model-view') && !panel.card.classList.contains('walking');
  // a hint showing steps aside (unseen, for later) when controls open over it
  setInterval(() => {
    if (!current || !busy() || down > 0) return;
    host.querySelector('.coach')?.remove();
    current = null;
    later(4000);
  }, 800);
  function later(ms = GAP_MS) { clearTimeout(timer); timer = setTimeout(next, ms); }
  function next() {
    if (current) return;
    const walking = panel.card.classList.contains('walking');
    const id = walking ? (seen.has('walk') ? null : 'walk') : queue.find((x) => !seen.has(x));
    if (!id) return;
    if (busy()) { later(1500); return; }
    show(id);
  }

  function show(id) {
    const text = T.coach[id];
    const done = (all) => {
      if (all) for (const x of [...FIRST, 'walk']) seen.add(x); else seen.add(id);
      writeSeen(seen);
      el.classList.add('out');
      setTimeout(() => el.remove(), 220);
      current = null;
      if (!all) later();
    };
    const ok = h('button.coach-ok', { onclick: () => done(false) }, T.coachOk);
    const el = h(`div.coach.coach-${id}`, { role: 'dialog', 'aria-labelledby': `coach-${id}` },
      h('div.coach-icon', { 'aria-hidden': 'true' }, icon(ICON[id], 20, 2)),
      h('div.coach-text', h('div.coach-title', { id: `coach-${id}` }, text.title), h('div.coach-body', text.body)),
      h('div.coach-actions', h('button.coach-skip', { onclick: () => done(true) }, T.coachSkip), ok));
    current = id;
    host.append(el);
  }

  // the walk mode's hint: on the first walk (the card's class says when it begins)
  new MutationObserver(() => {
    const walking = panel.card.classList.contains('walking');
    if (current && current !== 'walk' && walking) { host.querySelector('.coach')?.remove(); current = null; }
    if (current === 'walk' && !walking) { host.querySelector('.coach')?.remove(); current = null; }
    if (walking && !seen.has('walk')) later(900);
  }).observe(panel.card, { attributes: true, attributeFilter: ['class'] });

  later(START_MS);
}
