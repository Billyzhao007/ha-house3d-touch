import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { pickByRoom, slotsOf, chooseCasters, createLightBudget } from '../src/three/lightbudget.js';

let n = 0;
const light = (kind, room, { max = 1, intensity = 1, type = 'SpotLight', canShadow = false } = {}) =>
  ({ uuid: `u${n++}`, type, intensity, userData: { kind, room, max, canShadow } });

describe('light slots (three/lightbudget.js)', () => {
  it('slots per type: 60 % spot lights, at least 4 in all', () => {
    expect([slotsOf('SpotLight', 20), slotsOf('PointLight', 20)]).toEqual([12, 8]);
    expect([slotsOf('SpotLight', 2), slotsOf('PointLight', 2)]).toEqual([3, 1]);
    expect(slotsOf('SpotLight', undefined)).toBe(12);
  });

  it('every lit room gets a light before any room gets a second', () => {
    const a = [light('lamp', 'a', { max: 5 }), light('lamp', 'a', { max: 4 }), light('lamp', 'a', { max: 3 })];
    const b = [light('lamp', 'b', { max: 1 })];
    const c = [light('lamp', 'c', { max: 2 }), light('lamp', 'c', { max: 1 })];
    const picked = pickByRoom([...a, ...b, ...c], 4);
    expect(new Set(picked.map((l) => l.userData.room))).toEqual(new Set(['a', 'b', 'c']));
    expect(picked).toContain(a[0]); // each room's strongest first
    expect(picked).toContain(c[0]);
    expect(picked.slice(0, 3).map((l) => l.userData.room)).toEqual(['a', 'c', 'b']); // the strongest room first
  });

  it('lamps before ACs before daylight', () => {
    const day = light('day', 'x', { intensity: 8 });
    const ac = light('ac', 'y');
    const lamp = light('lamp', 'z', { max: 0.1 });
    expect(pickByRoom([day, ac, lamp], 2)).toEqual([lamp, ac]);
  });

  it('fewer lit than slots: all of them; no slots: none', () => {
    const lit = [light('lamp', 'a'), light('lamp', 'a')];
    expect(pickByRoom(lit, 5)).toBe(lit);
    expect(pickByRoom(lit, 0)).toEqual([]);
  });
});

describe('shadow casters', () => {
  const unit = (id, room, type, goal, lightType = 'SpotLight') => {
    const l = light('lamp', room, { type: lightType, canShadow: true });
    return { cfg: { id, room, type }, goal, lights: [l], l };
  };

  it('lamps that are on first, one per room first, then by priority', () => {
    const units = [
      unit('strip-a', 'a', 'strip', 1),
      unit('ceil-a', 'a', 'ceiling', 1),
      unit('ceil-b', 'b', 'ceiling', 0),
      unit('pend-c', 'c', 'pendant', 1),
      unit('down-c', 'c', 'downlight', 1),
    ];
    const by = Object.fromEntries(units.map((u) => [u.cfg.id, u.l]));
    const two = chooseCasters(units, { SpotLight: 2, PointLight: 0 });
    expect(two).toEqual(new Set([by['ceil-a'], by['pend-c']])); // on, one per room, ceiling before pendant
    const four = chooseCasters(units, { SpotLight: 4, PointLight: 0 });
    expect(four.has(by['ceil-b'])).toBe(true); // off, but the only lamp of its room…
    expect(four.has(by['strip-a'])).toBe(false); // …before a second one in a room
  });

  it('point and spot counts are filled separately', () => {
    const units = [unit('p', 'a', 'ceiling', 1, 'PointLight'), unit('s', 'a', 'downlight', 1)];
    const chosen = chooseCasters(units, { SpotLight: 1, PointLight: 0 });
    expect([...chosen].map((l) => l.type)).toEqual(['SpotLight']);
  });
});

describe('the light budget on a scene (createLightBudget)', () => {
  // A floor of lamps: each a SpotLight (or PointLight) in the scene, its unit on or off.
  function setup({ slots = 4, windowLight = true } = {}) {
    const scene = new THREE.Scene();
    const floor = new THREE.Group();
    scene.add(floor);
    const lamps = new Map();
    const shadowLights = [];
    const add = (id, room, { type = 'SpotLight', on = true, canShadow = false, lampType = 'downlight' } = {}) => {
      const l = type === 'SpotLight' ? new THREE.SpotLight(0xffffff, on ? 1 : 0) : new THREE.PointLight(0xffffff, on ? 1 : 0);
      const unit = { cfg: { id, room, level: 'f1', type: lampType }, goal: on ? 1 : 0, lightOn: on, lights: [l] };
      Object.assign(l.userData, { kind: 'lamp', unit, room, canShadow, max: 1 });
      floor.add(l);
      lamps.set(id, unit);
      if (canShadow) shadowLights.push(l);
      return { l, unit };
    };
    const beam = new THREE.SpotLight(0xffffff, 3);
    Object.assign(beam.userData, { kind: 'day', room: 'a' });
    const G = { lightSlots: slots, lampShadows: true, lampShadowCap: 8, shadowMix: true, windowLight };
    const renderer = { capabilities: { maxTextures: 16 }, shadowMap: { needsUpdate: false } };
    const make = () => {
      scene.add(beam);
      return createLightBudget({ renderer, scene, G, lamps, shadowLights, level: () => ({ id: 'f1' }), daylight: new Set([beam]) });
    };
    return { scene, floor, add, beam, G, make };
  }

  it('casters always shaded; lit lamps fill the slots a room at a time; idle ones the rest', () => {
    const s = setup({ slots: 4 }); // 3 spot slots, 1 point slot
    const cast = s.add('cast', 'a', { canShadow: true, lampType: 'ceiling' });
    const lit = ['a1', 'a2', 'b1', 'c1'].map((id) => s.add(id, id[0]));
    const idle = s.add('idle', 'd', { type: 'PointLight', on: false });
    const budget = s.make();
    budget.update();
    expect(cast.l.castShadow).toBe(true);
    expect(cast.l.visible).toBe(true);
    const shown = lit.filter((x) => x.l.visible).map((x) => x.unit.cfg.id);
    // 3 spot slots for 4 lit lamps and a lit window beam: lamps first, one per room first
    expect(shown).toEqual(['a1', 'b1', 'c1']);
    expect(s.beam.visible).toBe(false);
    expect(idle.l.visible).toBe(true); // the point slot, filled with an idle light
    expect(budget.shadedCount()).toBe(5);
  });

  it('window beams are out while windowLight is off; hidden floors are out', () => {
    const s = setup({ slots: 10, windowLight: false });
    const a = s.add('a', 'a');
    const budget = s.make();
    budget.update();
    expect(s.beam.visible).toBe(false);
    expect(a.l.visible).toBe(true);
    s.floor.visible = false;
    budget.update();
    expect(a.l.visible).toBe(false);
  });

  it('a stair climb: the other floor\'s lamps are on show but take no slot', () => {
    const s = setup({ slots: 4 });
    const here = ['a', 'b'].map((id) => s.add(id, id));
    const there = s.add('up', 'c'); // on show already (the climb target), lit
    there.unit.cfg.level = 'f2';
    const budget = s.make();
    budget.update();
    expect(there.l.visible).toBe(false);
    expect(here.every((x) => x.l.visible)).toBe(true);
    there.unit.cfg.level = 'f1'; // arrived: it lights up
    budget.update();
    expect(there.l.visible).toBe(true);
  });

  it('a stair climb: the other floor\'s ACs (tagged with their unit, as world.js does) take no slot either', () => {
    const s = setup({ slots: 4 });
    const here = s.add('a', 'a');
    const wash = new THREE.PointLight(0xffffff, 1); // an AC's wash light, on
    const ac = { cfg: { id: 'ac-up', room: 'c', level: 'f2' } };
    Object.assign(wash.userData, { kind: 'ac', unit: ac, room: 'c' });
    s.floor.add(wash); // on show already (the climb target)
    const budget = s.make();
    budget.update();
    expect(wash.visible).toBe(false);
    expect(here.l.visible).toBe(true);
    ac.cfg.level = 'f1'; // arrived
    budget.update();
    expect(wash.visible).toBe(true);
  });

  it('chooses again only when what is on changes (or when asked)', () => {
    const s = setup({ slots: 4 });
    const lamps = ['a', 'b', 'c', 'd'].map((id) => s.add(id, id));
    const budget = s.make();
    budget.update();
    const first = lamps.map((x) => x.l.visible);
    lamps.forEach((x) => { x.l.visible = true; }); // tampered: an unchanged scene keeps the choice
    budget.update();
    expect(lamps.map((x) => x.l.visible)).toEqual([true, true, true, true]);
    budget.invalidate();
    budget.update();
    expect(lamps.map((x) => x.l.visible)).toEqual(first);
    // a lamp switching off frees its slot for the next one
    const on = lamps.find((x) => x.l.visible);
    on.l.intensity = 0; on.unit.goal = 0; on.unit.lightOn = false;
    budget.update();
    expect(lamps.filter((x) => x.l.visible && x.l.intensity > 0).length).toBe(3);
    expect(on.l.visible).toBe(false); // no slot left for an idle light
  });
});
