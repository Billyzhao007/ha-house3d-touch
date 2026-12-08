import { describe, it, expect, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalize, ConfigError, levelsOf, SLAB, hasFixedColour, ledState, surfaceUnder } from '../src/config.js';
import { RAW, plan } from './fixtures.js';

const bad = (patch) => () => normalize({ ...structuredClone(RAW), ...patch }, { strictCameras: true });

describe('plan config parsing (config.js normalize)', () => {
  it('defaults an unlinked camera and places a room-part camera on its main room’s floor', () => {
    const rooms = [...RAW.rooms, { id: 'alcove', partOf: 'bed', rect: [0, 4, 1, 1] }];
    const plain = { id: 'cam', room: 'alcove', pos: [0.5, 4.2] };
    const linked = { ...plain, id: 'cam2', name: 'Doorway', entity: 'camera.doorway', y: 0, rot: -90, tilt: 0, fov: 110 };
    expect(normalize({ ...RAW, rooms, cameras: [plain, linked] }).cameras).toEqual([
      { ...plain, room: 'bed', level: 'f2', name: 'cam', y: 2.4, rot: 0, tilt: 30, fov: 90 },
      { ...linked, room: 'bed', level: 'f2' },
    ]);
  });

  it('loads the daily panel plan despite a camera whose room was deleted', () => {
    const valid = { id: 'cam', room: 'bed', pos: [1, 2] };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const config = normalize({ ...RAW, cameras: [{ ...valid, room: 'removed' }, valid] });
      expect(config.cameras).toEqual([expect.objectContaining({ ...valid, level: 'f2' })]);
      expect(config.lights).toEqual(plan().lights);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown room "removed"'));
      expect(normalize({ ...RAW, cameras: {} }).cameras).toEqual([]);
    } finally { warn.mockRestore(); }
  });

  it('rejects cameras with an unknown room, a duplicate id or an invalid position', () => {
    const camera = { id: 'cam', room: 'living', pos: [1, 2] };
    expect(bad({ cameras: [{ ...camera, room: 'attic' }] })).toThrow(/unknown room "attic"/);
    expect(bad({ cameras: [camera, camera] })).toThrow(/Duplicate id "cam"/);
    expect(bad({ cameras: [{ ...camera, id: 'l1' }] })).toThrow(/Duplicate id "l1"/);
    expect(bad({ cameras: [{ ...camera, pos: [1] }] })).toThrow(/"pos"/);
  });

  it('rejects non-string entities and entities outside the camera domain', () => {
    for (const entity of [false, ['camera.front'], 'light.front']) {
      expect(bad({ cameras: [{ id: 'cam', room: 'living', pos: [1, 2], entity }] })).toThrow(/camera\.\* entity/);
    }
  });

  it('stacks the floors: elevation = wall height + slab below', () => {
    const c = plan();
    expect(c.levels.map((l) => [l.id, l.elevation, l.wallHeight])).toEqual([['f1', 0, 2.6], ['f2', 2.6 + SLAB, 3]]);
    expect(levelsOf({})).toEqual([{ id: 'main', name: 'Ground floor' }]);
  });

  it('merges a room part into its main room (bounding box, lamps on the main room)', () => {
    const c = plan();
    const living = c.rooms.find((r) => r.id === 'living');
    expect([living.x, living.z, living.w, living.d]).toEqual([0, 0, 6, 7]);
    expect(c.rooms.some((r) => r.id === 'nook')).toBe(false);
    expect(c.roomParts.filter((p) => p.id === 'living').map((p) => p.part)).toEqual(['living', 'nook']);
    expect(c.lights.find((l) => l.id === 'l3').room).toBe('living');
  });

  it('per-floor bounds and the whole-home bounds', () => {
    const c = plan();
    expect(c.levels[0].bounds).toEqual({ minX: 0, minZ: 0, maxX: 10, maxZ: 7 });
    expect(c.levels[1].bounds).toEqual({ minX: 0, minZ: 0, maxX: 5, maxZ: 4 });
    expect(c.bounds).toEqual({ minX: 0, minZ: 0, maxX: 10, maxZ: 7 });
  });

  it('classifies plates, dumb devices and devices; a lamp gets its room’s floor', () => {
    const c = plan();
    const by = Object.fromEntries(c.lights.map((l) => [l.id, l]));
    expect(by.plug).toMatchObject({ plate: true, dumb: false, capabilities: [] });
    expect(by.fan).toMatchObject({ dumb: true, device: true, poweredBy: 'plug', capabilities: [] });
    expect(by.c1).toMatchObject({ device: true, dumb: false, capabilities: ['brightness'] }); // a curtain keeps its position
    expect(by.k1).toMatchObject({ plate: false, dumb: false, device: false });
    expect(by.b1.level).toBe('f2');
  });

  it('snaps a wall plate onto the nearest real wall, facing into the room', () => {
    const plug = plan().lights.find((l) => l.id === 'plug');
    expect(plug.pos).toEqual([10, 2]);
    expect(plug.rot).toBe(-90);
    expect(plug.y).toBe(0.3);
  });

  it('stands a resting device on the furniture top under it', () => {
    const p1 = plan().lights.find((l) => l.id === 'p1');
    expect(p1.surface).toEqual({ type: 'nightstand', top: 0.5 });
    expect(p1.y).toBeCloseTo(0.525, 6);
    expect(surfaceUnder([3, 3], RAW.furniture)).toBeNull();
  });

  it('defaults: camera, AC limits, scenes', () => {
    const c = plan();
    expect(c.camera).toEqual({ azimuth: 34, elevation: 47 });
    expect(c.acs[0]).toMatchObject({ min: 16, max: 30, type: 'ac', level: 'f1', y: 2.2 });
    expect(c.scenes[0]).toMatchObject({ id: 'eve', toggle: true, icon: 'sun', acs: {} });
  });

  it('fixed-colour lamps show their "led" colour', () => {
    expect(hasFixedColour({ type: 'ceiling', capabilities: ['brightness'] })).toBe(true);
    expect(hasFixedColour({ type: 'ceiling', capabilities: ['temp'] })).toBe(false);
    expect(ledState({ led: '#ff0000' })).toEqual({ color: '#ff0000' });
    expect(ledState({ led: 9000 })).toEqual({ temp: 6500, color: null });
    expect(ledState({})).toEqual({ temp: 3000, color: null });
  });

  it('rejects broken plans with a ConfigError that names the problem', () => {
    expect(() => normalize(null)).toThrow(ConfigError);
    expect(bad({ rooms: [] })).toThrow(/at least one room/);
    expect(bad({ rooms: [...RAW.rooms, { id: 'living', rect: [0, 0, 1, 1] }] })).toThrow(/Duplicate id "living"/);
    expect(bad({ rooms: [{ id: 'x', rect: [0, 0, 0, 1] }] })).toThrow(/empty rect/);
    expect(bad({ rooms: [...RAW.rooms, { id: 'y', partOf: 'nope', rect: [0, 0, 1, 1] }] })).toThrow(/unknown room "nope"/);
    expect(bad({ rooms: [...RAW.rooms, { id: 'z', rect: [0, 0, 1, 1], level: 'f9' }] })).toThrow(/unknown floor "f9"/);
    expect(bad({ openings: [{ from: [0, 0], to: [1, 1] }] })).toThrow(/axis-aligned/);
    expect(bad({ lights: [{ id: 'q', room: 'living', type: 'laser', pos: [0, 0] }] })).toThrow(/unknown type "laser"/);
    expect(bad({ lights: [{ id: 'q', room: 'attic', type: 'ceiling', pos: [0, 0] }] })).toThrow(/unknown room "attic"/);
    expect(bad({ lights: [{ id: 'q', room: 'living', type: 'tv', pos: [0, 0], poweredBy: 'ghost' }] })).toThrow(/unknown "ghost"/);
    expect(bad({ acs: [{ id: 'a', room: 'living', pos: [0, 0], wall: 'up' }] })).toThrow(/"wall"/);
  });

  it('every bundled plan (public/plans) parses', () => {
    const dir = join(import.meta.dirname, '..', 'public', 'plans');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const c = normalize(JSON.parse(readFileSync(join(dir, f), 'utf8')));
      expect(c.rooms.length, f).toBeGreaterThan(0);
      for (const l of c.lights) expect(c.levels.some((lv) => lv.id === l.level), `${f}: ${l.id}`).toBe(true);
    }
  });
});
