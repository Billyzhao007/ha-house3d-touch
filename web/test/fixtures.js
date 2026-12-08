// house3d: a small two-floor plan for the unit tests: lamps (one entity shared by two downlights),
// a day-night shade and a two-panel curtain on Home Assistant covers, an AC, a smart plug powering a
// dumb fan, a simulated pendant, windows (one on an outer wall, one between two rooms) and a scene.
import { normalize } from '../src/config.js';

const ha = (id) => ({ service: 'homeassistant', id });

export const RAW = {
  name: 'Test home',
  levels: [{ id: 'f1', name: '一楼' }, { id: 'f2', name: '二楼', wallHeight: 3 }],
  rooms: [
    { id: 'living', name: '客厅', rect: [0, 0, 6, 5], level: 'f1' },
    { id: 'nook', partOf: 'living', rect: [0, 5, 2, 2], level: 'f1' },
    { id: 'kitchen', name: '厨房', rect: [6, 0, 4, 5], level: 'f1' },
    { id: 'bed', name: '卧室', rect: [0, 0, 5, 4], level: 'f2' },
  ],
  openings: [
    { type: 'window', from: [1, 0], to: [3, 0], level: 'f1' }, // the living room's outer wall (z = 0)
    { type: 'window', from: [6, 1], to: [6, 3], level: 'f1' }, // between the living room and the kitchen
  ],
  furniture: [{ type: 'nightstand', pos: [1, 1], level: 'f2' }],
  lights: [
    { id: 'l1', room: 'living', type: 'ceiling', pos: [3, 2.5], capabilities: ['brightness', 'temp'], link: ha('light.living') },
    { id: 'l2', room: 'living', type: 'downlight', pos: [1, 1], capabilities: ['brightness'], link: ha('light.downs') },
    { id: 'l3', room: 'nook', type: 'downlight', pos: [1, 6], capabilities: ['brightness'], link: ha('light.downs') },
    { id: 'k1', room: 'kitchen', type: 'pendant', pos: [8, 2], capabilities: ['brightness', 'color'] },
    { id: 'c1', room: 'living', type: 'curtain', kind: 'dayNight', closedAt: 0.1, pos: [2, 0.1], capabilities: ['brightness'], link: ha('cover.living') },
    { id: 'c2', room: 'living', type: 'curtain', pos: [4, 0.1], capabilities: ['brightness'], link: ha('cover.pair') },
    { id: 'c3', room: 'living', type: 'curtain', pos: [5, 0.1], capabilities: ['brightness'], link: ha('cover.pair') },
    { id: 'plug', room: 'kitchen', type: 'outlet', pos: [9.8, 2], link: ha('switch.plug') },
    { id: 'fan', room: 'kitchen', type: 'floorFan', pos: [8, 4], poweredBy: 'plug' },
    { id: 'p1', room: 'bed', type: 'presence', pos: [1, 1] },
    { id: 'b1', room: 'bed', type: 'table', pos: [3, 3], capabilities: ['brightness'], link: ha('light.bed') },
  ],
  acs: [{ id: 'ac1', room: 'living', pos: [0.1, 2], wall: 'west', link: ha('climate.living') }],
  scenes: [{ id: 'eve', name: '晚上', toggle: true, lights: { l1: { on: true, brightness: 0.5 }, k1: { on: true } } }],
};

export const plan = () => normalize(structuredClone(RAW));

/** A Home Assistant frontend stand-in: `states`, and callService recording each call (or refusing). */
export function fakeHass(states = {}) {
  const hass = {
    states,
    connected: true,
    calls: [],
    refuse: null, // an Error to reject the next calls with
    async callService(domain, service, data, target) {
      hass.calls.push([domain, service, data, target?.entity_id]);
      if (hass.refuse) throw hass.refuse;
    },
  };
  return hass;
}
