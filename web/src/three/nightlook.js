// house3d: the night look (Display sheet 「夜景：柔和 / 明亮」, prefs.js nightLook(), per device).
//
// soft   = the v3 look: darker and warmer, small glow (the default).
// bright = closer to the look before v3: brighter floors (more exposure and a stronger room
//          light), more glow on lit lamps (twice the strength, with a higher threshold so the
//          brighter floors themselves do not haze), a garden that reads (more moon and sky light,
//          more of a garden lamp's light kept in its pools).
// The values are for full night; by day both looks are the same (lookParams blends towards the
// day values as the sun rises, by sunGeometry's `day`, 0 at the horizon .. 1 from 25°). Every
// value is a uniform or a light intensity: switching never compiles a shader.
export const NIGHT_LOOKS = {
  soft: { exposure: 1.05, glow: 0.3, threshold: 1.1, roomLight: 1, outdoor: 0.25, sky: 0.42, moon: 0.6 },
  bright: { exposure: 1.2, glow: 0.6, threshold: 1.3, roomLight: 1.4, outdoor: 0.45, sky: 0.6, moon: 0.85 },
};
export const NIGHT_LOOK_NAMES = Object.keys(NIGHT_LOOKS);
export const DEFAULT_NIGHT_LOOK = 'soft';

// By day (day = 1) every look ends here.
const DAY = { exposure: 1.25, glow: 0.3, threshold: 1.1, roomLight: 1, outdoor: 0.25, sky: 1.17, moon: 0 };

/** The look's values at daylight `day` (0 night .. 1 day); an unknown name is the default. */
export function lookParams(name, day = 0) {
  const n = NIGHT_LOOKS[name] || NIGHT_LOOKS[DEFAULT_NIGHT_LOOK];
  const k = Math.min(1, Math.max(0, day));
  const out = {};
  for (const key of Object.keys(DAY)) out[key] = n[key] + (DAY[key] - n[key]) * k;
  return out;
}
