import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { lightReading, acReading, callsFor, bindPlan, watch, command, entityOffline, sunPosition } from '../src/ha.js';
import { plan, fakeHass } from './fixtures.js';

describe('Home Assistant state -> light patch (lightReading)', () => {
  it('offline entities report nothing', () => {
    expect(lightReading(null)).toBeNull();
    expect(lightReading({ entity_id: 'light.a', state: 'unavailable' })).toBeNull();
    expect(lightReading({ entity_id: 'light.a', state: 'unknown' })).toBeNull();
  });
  it('a dimmable white lamp: brightness 0..1 (at least 5 %), colour temperature clamped', () => {
    expect(lightReading({ entity_id: 'light.a', state: 'on', attributes: { brightness: 255, color_mode: 'color_temp', color_temp_kelvin: 9000 } }))
      .toEqual({ on: true, brightness: 1, temp: 6500, color: null });
    expect(lightReading({ entity_id: 'light.a', state: 'on', attributes: { brightness: 1 } }).brightness).toBe(0.05);
    expect(lightReading({ entity_id: 'light.a', state: 'off', attributes: { brightness: 200 } })).toEqual({ on: false });
  });
  it('a colour lamp reports its rgb as hex', () => {
    expect(lightReading({ entity_id: 'light.a', state: 'on', attributes: { color_mode: 'hs', rgb_color: [255, 128, 0] } }).color).toBe('#ff8000');
  });
  it('a cover: open = on, position = brightness (>= 1 %), moving while opening/closing', () => {
    expect(lightReading({ entity_id: 'cover.c', state: 'opening', attributes: { current_position: 40 } })).toEqual({ on: true, brightness: 0.4, moving: true });
    expect(lightReading({ entity_id: 'cover.c', state: 'closed', attributes: { current_position: 0 } })).toEqual({ on: false, moving: false });
    expect(lightReading({ entity_id: 'cover.c', state: 'open', attributes: {} })).toEqual({ on: true, brightness: 1, moving: false });
    expect(lightReading({ entity_id: 'cover.c', state: 'closed', attributes: {} })).toEqual({ on: false, moving: false });
  });
  it('a media player is on unless off or standby', () => {
    expect(lightReading({ entity_id: 'media_player.tv', state: 'playing' })).toEqual({ on: true });
    expect(lightReading({ entity_id: 'media_player.tv', state: 'standby' })).toEqual({ on: false });
  });
});

describe('Home Assistant climate -> AC patch (acReading)', () => {
  const climate = (state, attributes) => ({ entity_id: 'climate.x', state, attributes });
  it('maps hvac modes (heat_cool = auto, fan_only = fan) and lists only supported ones', () => {
    const r = acReading(climate('heat_cool', { hvac_modes: ['off', 'heat_cool', 'fan_only', 'cool'], temperature: 23 }));
    expect(r.ac).toMatchObject({ on: true, mode: 'auto', target: 23 });
    expect(r.features.modes).toEqual(['cool', 'fan', 'auto']);
  });
  it('off, idle and a target range', () => {
    expect(acReading(climate('off', { hvac_modes: ['off', 'cool'] })).ac).toMatchObject({ on: false, idle: false });
    const r = acReading(climate('heat', { hvac_modes: ['heat'], hvac_action: 'idle', target_temp_low: 20, target_temp_high: 25, current_temperature: 21.5 }));
    expect(r.ac).toMatchObject({ on: true, idle: true, mode: 'heat', target: 23, roomTemp: 21.5 });
  });
  it('fan aliases (Sensi: auto / on / circulate), swing and presets', () => {
    const r = acReading(climate('cool', { hvac_modes: ['cool'], fan_modes: ['auto', 'on', 'Circulate'], fan_mode: 'on',
      swing_modes: ['on', 'off'], swing_mode: 'off', preset_modes: ['none', 'eco'], preset_mode: 'eco' }));
    expect(r.ac).toMatchObject({ fan: 'high', swing: 'off', eco: true });
    expect(r.ac.sleep).toBeUndefined();
    expect(r.features).toMatchObject({ fans: ['auto', 'low', 'high'], swing: true, eco: true, sleep: false });
  });
});

describe('panel patch -> service calls (callsFor)', () => {
  it('switches, fans and media players: on / off only', () => {
    expect(callsFor('switch.p', { on: true })).toEqual([['switch', 'turn_on', { entity_id: 'switch.p' }]]);
    expect(callsFor('media_player.tv', { brightness: 0.5 })).toEqual([]);
  });
  it('lights: off, brightness %, kelvin, rgb', () => {
    expect(callsFor('light.a', { on: false })).toEqual([['light', 'turn_off', { entity_id: 'light.a' }]]);
    expect(callsFor('light.a', { on: true, brightness: 0.426, temp: 3000.4 }))
      .toEqual([['light', 'turn_on', { entity_id: 'light.a', brightness_pct: 43, color_temp_kelvin: 3000 }]]);
    expect(callsFor('light.a', { color: '#00ff80' })[0][2].rgb_color).toEqual([0, 255, 128]);
    expect(callsFor('light.a', {})).toEqual([]);
  });
  it('lights fade through script.light_soft_fade when it exists (brightness always sent)', () => {
    const states = { 'script.light_soft_fade': { state: 'off' } };
    const on = { state: 'on', attributes: { color_mode: 'color_temp', color_temp_kelvin: 2700, brightness: 128 } };
    const [call] = callsFor('light.a', { brightness: 0.5 }, { brightness: 0.4 }, on, states);
    expect(call).toEqual(['script', 'turn_on', { entity_id: 'script.light_soft_fade', variables: { lights: 'light.a', to: { kelvin: 2700, brightness: 128 }, seconds: 0.6 } }]);
    // a plain "on" stays instant
    expect(callsFor('light.a', { on: true }, null, on, states)).toEqual([['light', 'turn_on', { entity_id: 'light.a' }]]);
  });
  it('covers: a position (pos wins over brightness) or open / close', () => {
    expect(callsFor('cover.c', { brightness: 0.5, pos: 0.07 })).toEqual([['cover', 'set_cover_position', { entity_id: 'cover.c', position: 7 }]]);
    expect(callsFor('cover.c', { on: false })).toEqual([['cover', 'close_cover', { entity_id: 'cover.c' }]]);
  });
  it('climate: off, on guesses heat or cool from the room, mode names, fan alias, swing, presets', () => {
    const st = { state: 'off', attributes: { hvac_modes: ['off', 'heat', 'cool', 'fan_only'], fan_modes: ['auto', 'quiet', 'on'] } };
    expect(callsFor('climate.x', { on: false }, {}, st)).toEqual([['climate', 'set_hvac_mode', { entity_id: 'climate.x', hvac_mode: 'off' }]]);
    expect(callsFor('climate.x', { on: true }, { roomTemp: 18, target: 22 }, st)[0][2].hvac_mode).toBe('heat');
    expect(callsFor('climate.x', { on: true }, { roomTemp: 28, target: 22 }, st)[0][2].hvac_mode).toBe('cool');
    const calls = callsFor('climate.x', { mode: 'fan', target: 25, fan: 'low', swing: 'swing', eco: false }, {}, st);
    expect(calls.map((c) => [c[1], c[2]])).toEqual([
      ['set_hvac_mode', { entity_id: 'climate.x', hvac_mode: 'fan_only' }],
      ['set_temperature', { entity_id: 'climate.x', temperature: 25 }],
      ['set_fan_mode', { entity_id: 'climate.x', fan_mode: 'quiet' }],
      ['set_swing_mode', { entity_id: 'climate.x', swing_mode: 'on' }],
      ['set_preset_mode', { entity_id: 'climate.x', preset_mode: 'none' }],
    ]);
  });
});

describe('the live link (bindPlan, watch, command)', () => {
  let hass;
  beforeEach(() => {
    vi.useFakeTimers();
    hass = fakeHass({
      'light.living': { entity_id: 'light.living', state: 'on', attributes: { brightness: 128 } },
      'cover.living': { entity_id: 'cover.living', state: 'open', attributes: { current_position: 5 } },
      'climate.living': { entity_id: 'climate.living', state: 'cool', attributes: { hvac_modes: ['off', 'cool'], temperature: 24 } },
      'light.bed': { entity_id: 'light.bed', state: 'unavailable' },
    });
    window.__HASS__ = hass;
    bindPlan(plan());
  });
  afterEach(() => { delete window.__HASS__; vi.useRealTimers(); });

  it('reports every linked item once, then only what changed', () => {
    const updates = [];
    const stop = watch((u) => updates.push(u), { interval: 250 });
    expect(updates).toHaveLength(1);
    expect(updates[0].lights.l1).toEqual({ on: true, brightness: 128 / 255 });
    expect(updates[0].acs.ac1).toMatchObject({ on: true, mode: 'cool', target: 24 });
    vi.advanceTimersByTime(500);
    expect(updates).toHaveLength(1); // nothing changed
    hass.states['light.living'] = { entity_id: 'light.living', state: 'off', attributes: {} };
    vi.advanceTimersByTime(250);
    expect(updates).toHaveLength(2);
    expect(Object.keys(updates[1].lights)).toEqual(['l1']);
    stop();
  });

  it('a day-night shade is "on" only above its private position (closedAt); pos keeps where it is', () => {
    const updates = [];
    const stop = watch((u) => updates.push(u));
    expect(updates[0].lights.c1).toMatchObject({ on: false, pos: 0.05 });
    hass.states['cover.living'] = { entity_id: 'cover.living', state: 'open', attributes: { current_position: 60 } };
    vi.advanceTimersByTime(250);
    expect(updates[1].lights.c1).toMatchObject({ on: true, pos: 0.6 });
    stop();
  });

  it('closing a day-night shade sends it to its private position, not fully closed', async () => {
    await command({ id: 'c1', patch: { on: false }, state: {} });
    expect(hass.calls).toEqual([['cover', 'set_cover_position', { position: 10 }, 'cover.living']]);
  });

  it('an unavailable entity is offline; a simulated item never is', () => {
    expect(entityOffline('b1')).toBe(true);
    expect(entityOffline('l1')).toBe(false);
    expect(entityOffline('k1')).toBe(false);
  });
});

describe('sun position from the clock (sunPosition)', () => {
  it('equinox noon at the equator: the sun is overhead; midnight: far below', () => {
    expect(sunPosition(new Date(Date.UTC(2026, 2, 20, 12, 7)), 0, 0).elevation).toBeGreaterThan(85);
    expect(sunPosition(new Date(Date.UTC(2026, 2, 20, 0, 7)), 0, 0).elevation).toBeLessThan(-80);
  });
  it('morning sun in the east, afternoon in the west (Shanghai, June)', () => {
    const am = sunPosition(new Date(Date.UTC(2026, 5, 21, 0, 0)), 31.2, 121.5); // 08:00 local
    const pm = sunPosition(new Date(Date.UTC(2026, 5, 21, 8, 0)), 31.2, 121.5); // 16:00 local
    expect(am.azimuth).toBeGreaterThan(45);
    expect(am.azimuth).toBeLessThan(135);
    expect(pm.azimuth).toBeGreaterThan(225);
    expect(pm.azimuth).toBeLessThan(315);
  });
});
