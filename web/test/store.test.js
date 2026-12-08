import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createStore } from '../src/store.js';
import { bindPlan } from '../src/ha.js';
import { plan, fakeHass } from './fixtures.js';

// The store against a fake Home Assistant: commands go out through ha.js, reports come back as
// applyRemote patches (what ha.js watch() would send).
let hass, store, errors;
const flush = () => vi.advanceTimersByTimeAsync(0);
const remote = (lights = {}, acs = {}) => store.applyRemote({ lights, acs });

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  hass = fakeHass({
    'light.living': { entity_id: 'light.living', state: 'off', attributes: {} },
    'light.downs': { entity_id: 'light.downs', state: 'off', attributes: {} },
    'cover.living': { entity_id: 'cover.living', state: 'closed', attributes: { current_position: 0 } },
    'cover.pair': { entity_id: 'cover.pair', state: 'closed', attributes: { current_position: 0 } },
    'switch.plug': { entity_id: 'switch.plug', state: 'off' },
    'climate.living': { entity_id: 'climate.living', state: 'off', attributes: { hvac_modes: ['off', 'heat', 'cool'] } },
    'light.bed': { entity_id: 'light.bed', state: 'unavailable' },
  });
  window.__HASS__ = hass;
  const config = plan();
  bindPlan(config);
  store = createStore(config);
  errors = [];
  store.onDeviceError = (id, message, kind) => errors.push([id, kind]);
  store.onSettled = vi.fn();
});
afterEach(() => { delete window.__HASS__; vi.useRealTimers(); });

describe('commands and the intent hold (store.js)', () => {
  it('switches at once on screen and sends one service call', async () => {
    store.setLight('l1', { on: true, brightness: 0.6 });
    expect(store.state.lights.l1).toMatchObject({ on: true, brightness: 0.6 });
    await flush();
    expect(hass.calls).toEqual([['light', 'turn_on', { brightness_pct: 60 }, 'light.living']]);
    expect(store.status('l1')).toBe('pending');
  });

  it('holds what was asked against older reports until the device confirms it', async () => {
    store.setLight('l1', { on: true, brightness: 0.6 });
    await flush();
    remote({ l1: { on: false } }); // the state from before the command
    expect(store.state.lights.l1.on).toBe(true);
    remote({ l1: { on: true, brightness: 0.6 } }); // confirmed
    await vi.advanceTimersByTimeAsync(400); // the cool-down: nothing more in flight
    expect(store.status('l1')).toBeNull();
    await vi.advanceTimersByTimeAsync(3000); // the hold is over: reports apply again
    remote({ l1: { on: false } });
    expect(store.state.lights.l1.on).toBe(false);
    expect(errors).toEqual([]);
  });

  it('merges a slider drag into one follow-up command per cool-down', async () => {
    store.setLight('l1', { on: true, brightness: 0.3 });
    for (const b of [0.4, 0.5, 0.6, 0.7]) store.setLight('l1', { brightness: b });
    await flush();
    expect(hass.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(350);
    expect(hass.calls).toHaveLength(2);
    expect(hass.calls[1][2]).toEqual({ brightness_pct: 70 });
  });

  it('rolls back a refused change and reports it', async () => {
    hass.refuse = Object.assign(new Error('nope'), {});
    store.setLight('l1', { on: true });
    await flush();
    expect(store.state.lights.l1.on).toBe(false);
    expect(store.status('l1')).toBe('failed');
    expect(errors).toEqual([['l1', 'refused']]);
    await vi.advanceTimersByTimeAsync(20000);
    expect(store.status('l1')).toBeNull();
    expect(errors).toEqual([['l1', 'refused']]); // reported once: the refused value is not waited for
  });

  it('a command never reported done shows as failed (timeout) after the hold and the check', async () => {
    store.setLight('l1', { on: true });
    await vi.advanceTimersByTimeAsync(300 + 2500 + 10); // cool-down, then the hold ends
    expect(store.onSettled).toHaveBeenCalledWith('l1');
    expect(store.status('l1')).toBe('pending'); // still waiting for a report
    await vi.advanceTimersByTimeAsync(6000);
    expect(errors).toEqual([['l1', 'timeout']]);
    expect(store.status('l1')).toBe('failed');
  });

  it('a late report of the asked state passes the check', async () => {
    store.setLight('l1', { on: true });
    await vi.advanceTimersByTimeAsync(2900);
    remote({ l1: { on: true } });
    expect(store.status('l1')).toBeNull();
    await vi.advanceTimersByTimeAsync(7000);
    expect(errors).toEqual([]);
  });

  it('an offline device is never pretended switched', async () => {
    expect(store.status('b1')).toBe('offline');
    store.setLight('b1', { on: true });
    await flush();
    expect(store.state.lights.b1.on).toBe(false);
    expect(hass.calls).toEqual([]);
    expect(errors).toEqual([['b1', 'offline']]);
  });

  it('a simulated device has no status', () => {
    store.setLight('k1', { on: true });
    expect(store.status('k1')).toBeNull();
  });
});

describe('covers (curtains): target held while the motor moves', () => {
  it('keeps the target while moving, adopts where it stopped', async () => {
    store.setLight('c2', { on: true, brightness: 1 });
    expect(store.state.lights.c3).toMatchObject({ on: true, brightness: 1 }); // the other panel of the same motor
    await flush();
    expect(hass.calls).toEqual([['cover', 'set_cover_position', { position: 100 }, 'cover.pair']]);
    await vi.advanceTimersByTimeAsync(400);
    remote({ c2: { on: true, brightness: 0.3, moving: true }, c3: { on: true, brightness: 0.3, moving: true } });
    expect(store.state.lights.c2.brightness).toBe(1);
    await vi.advanceTimersByTimeAsync(20000); // a long travel: still held
    remote({ c2: { on: true, brightness: 0.8, moving: true } });
    expect(store.state.lights.c2.brightness).toBe(1);
    remote({ c2: { on: true, brightness: 0.6, moving: false } }); // stopped there (on purpose)
    expect(store.state.lights.c2.brightness).toBe(0.6);
    expect(store.status('c2')).toBeNull();
    await vi.advanceTimersByTimeAsync(10000);
    expect(errors).toEqual([]);
  });

  it('a cover that never starts moving is released after a while and checked', async () => {
    store.setLight('c2', { on: true, brightness: 0.5 });
    await vi.advanceTimersByTimeAsync(300 + 6000 + 10);
    expect(store.status('c2')).toBe('pending');
    remote({ c2: { on: true, brightness: 0.5, moving: false } });
    expect(store.status('c2')).toBeNull();
  });

  it('a day-night shade switched off goes to its private position (pos = closedAt)', async () => {
    store.setLight('c1', { on: true });
    expect(store.state.lights.c1.pos).toBe(1);
    await vi.advanceTimersByTimeAsync(400);
    store.setLight('c1', { on: false });
    expect(store.state.lights.c1).toMatchObject({ on: false, pos: 0.1 });
    await flush();
    expect(hass.calls.at(-1)).toEqual(['cover', 'set_cover_position', { position: 10 }, 'cover.living']);
  });
});

describe('dumb devices, bulk, scenes, ACs', () => {
  it('a dumb device switches its power source and shows its state', async () => {
    store.setLight('fan', { on: true });
    expect(store.state.lights.plug.on).toBe(true);
    expect(store.state.lights.fan.on).toBe(true);
    await flush();
    expect(hass.calls).toEqual([['switch', 'turn_on', {}, 'switch.plug']]);
  });

  it('"all lights" leaves curtains, plates and devices alone', () => {
    store.setAllLights(true);
    const on = Object.entries(store.state.lights).filter(([, s]) => s.on).map(([id]) => id).sort();
    expect(on).toEqual(['b1', 'k1', 'l1', 'l2', 'l3'].filter((id) => id !== 'b1')); // b1 is offline
    expect(store.summary()).toMatchObject({ lightsOn: 4, lightsTotal: 5 });
  });

  it('an on/off scene toggles its lamps', () => {
    store.applyScene('eve');
    expect(store.state.lights.l1).toMatchObject({ on: true, brightness: 0.5 });
    expect(store.sceneActive('eve')).toBe(true);
    store.applyScene('eve');
    expect(store.state.lights.l1.on).toBe(false);
    expect(store.state.lights.k1.on).toBe(false);
    expect(store.sceneActive('eve')).toBe(false);
  });

  it('an AC target is clamped to its limits and the mode sent by name', async () => {
    store.setAC('ac1', { on: true, mode: 'heat', target: 35 });
    expect(store.state.acs.ac1.target).toBe(30);
    await flush();
    expect(hass.calls.map((c) => [c[1], c[2]])).toEqual([['set_hvac_mode', { hvac_mode: 'heat' }], ['set_temperature', { temperature: 30 }]]);
  });

  it('reported AC features replace the defaults', () => {
    expect(store.acFeatures('ac1').modes).toEqual(['cool', 'heat', 'dry', 'fan', 'auto']);
    store.applyRemote({ features: { ac1: { modes: ['cool'], fans: [], swing: false, sleep: false, eco: false } } });
    expect(store.acFeatures('ac1').modes).toEqual(['cool']);
  });
});
