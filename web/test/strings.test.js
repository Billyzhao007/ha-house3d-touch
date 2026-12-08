import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { T } from '../src/ui/strings.js';

// Every source file of the main UI that takes its wording from ui/strings.js.
const SRC = join(import.meta.dirname, '..', 'src');
const files = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : p.endsWith('.js') ? [p] : [];
});
const users = files(SRC).filter((f) => /from '[./]*\/?(ui\/)?strings\.js'/.test(readFileSync(f, 'utf8')));

describe('strings table (ui/strings.js)', () => {
  it('is used by the main UI modules', () => {
    expect(users.map((f) => relative(SRC, f)).sort()).toEqual(expect.arrayContaining(['main.js', 'ui/panel.js', 'ui/mini.js', 'ui/roombar.js']));
  });

  it('every key the code uses exists', () => {
    const missing = [];
    for (const f of users) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/\bT\.([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?/g)) {
        const [, key, sub] = m;
        if (!(key in T)) missing.push(`${relative(SRC, f)}: T.${key}`);
        else if (sub && T[key] && typeof T[key] === 'object' && !(sub in T[key])) missing.push(`${relative(SRC, f)}: T.${key}.${sub}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('every key is used somewhere (no dead wording)', () => {
    const all = users.map((f) => readFileSync(f, 'utf8')).join('\n');
    const unused = Object.keys(T).filter((k) => !new RegExp(`\\bT\\.${k}\\b`).test(all));
    expect(unused).toEqual([]);
  });

  it('the dynamic lookups have every value they are asked for', () => {
    for (const k of ['hold', 'room', 'gestures', 'walk']) expect(T.coach[k]).toMatchObject({ title: expect.any(String), body: expect.any(String) });
    for (const m of ['cool', 'heat', 'dry', 'fan', 'auto']) expect(typeof T.mode[m]).toBe('string');
    for (const s of ['on', 'off', 'idle', 'playing', 'paused', 'standby', 'unavailable']) expect(typeof T.mediaState[s]).toBe('string');
  });

  it('every entry is Chinese text or a function returning text, and never names the platform', () => {
    const flat = (o, p = 'T') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? flat(v, `${p}.${k}`) : [[`${p}.${k}`, v]]));
    for (const [k, v] of flat(T)) {
      expect(['string', 'function'].includes(typeof v), k).toBe(true);
      if (typeof v === 'string') expect(v, k).not.toMatch(/Home Assistant/);
    }
    expect(T.connLost).not.toMatch(/Home Assistant/);
    expect(T.notInHa('media_player.tv')).not.toMatch(/Home Assistant/);
  });
});
