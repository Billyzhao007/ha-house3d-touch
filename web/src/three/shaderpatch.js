// house3d: cheaper lighting shaders. First case: Galaxy Tab S3 (Adreno 530): 42 -> 58 fps with
// two lamps casting shadows. Two independent parts:
//
// lightCull (same image; on in every preset): lights that do not reach a pixel are skipped.
//   three.js shades every light in every pixel and samples its shadow map even where the light
//   has faded to nothing. Here the shadow lookup and the BRDF run only when the light reaches
//   the pixel: point/spot lights `if ( directLight.visible )` (colour after distance / cone
//   falloff is not zero), directional lights (three calls them "sun" lights) when their colour is
//   not black, so the sun's 5-tap shadow costs nothing at night.
//
// oneTapLampShadows (low power only, slightly firmer shadow edges): a lamp's (point light's)
//   soft shadow takes one hardware-PCF tap (a bilinear 4-texel compare) instead of five.
//
// The patches edit three's global ShaderChunk text, so they apply to every program compiled
// afterwards in this page: call before the first render. Anchors are code, not comments (three's
// published build strips GLSL comments). A patch whose anchor is missing is skipped (logged),
// never half-applied; fastShaderState says what was applied.
import * as THREE from 'three';

let applied = null;
/** What applyShaderPatches() managed to patch (world.bench() reports it). */
export const fastShaderState = { pointLoop: false, spotLoop: false, sunLoop: false, pointShadowOneTap: false };
const RE_DIRECT = 'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );';

// Wraps the shadow lookup + RE_Direct of one light loop in `if ( <cond> ) { … }`.
function guardLoop(src, loopStart, infoCall, cond) {
  const a = src.indexOf(loopStart);
  if (a < 0) return null;
  const end = src.indexOf('#pragma unroll_loop_end', a);
  const info = src.indexOf(infoCall, a);
  const re = src.indexOf(RE_DIRECT, info);
  if (end < 0 || info < 0 || info > end || re < 0 || re > end) return null;
  const afterInfo = info + infoCall.length;
  const afterRe = re + RE_DIRECT.length;
  return `${src.slice(0, afterInfo)}\n\t\tif ( ${cond} ) { /* house3d: skip lights that do not reach this pixel */`
    + `${src.slice(afterInfo, afterRe)}\n\t\t} /* house3d */${src.slice(afterRe)}`;
}

/**
 * @param {{ lightCull?: boolean, oneTapLampShadows?: boolean }} opts
 * Applied once per page (the first world decides); later calls with other options are ignored.
 */
export function applyShaderPatches({ lightCull = false, oneTapLampShadows = false } = {}) {
  if (applied) return;
  applied = { lightCull, oneTapLampShadows };
  const C = THREE.ShaderChunk;

  if (lightCull) {
    let lights = C.lights_fragment_begin;
    const loops = [
      ['pointLoop', '#if ( NUM_POINT_LIGHTS > 0 ) && defined( RE_Direct )', 'getPointLightInfo( pointLight, geometryPosition, directLight );', 'directLight.visible'],
      ['spotLoop', '#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )', 'getSpotLightInfo( spotLight, geometryPosition, directLight );', 'directLight.visible'],
      ['sunLoop', '#if ( NUM_SUN_LIGHTS > 0 ) && defined( RE_Direct )', 'getSunLightInfo( sunLight, directLight );', 'any( greaterThan( directLight.color, vec3( 0.0 ) ) )'],
    ];
    for (const [key, start, info, cond] of loops) {
      const next = guardLoop(lights, start, info, cond);
      if (next) { lights = next; fastShaderState[key] = true; } else console.warn(`[house3d] lightCull: ${key} not found, left as is`);
    }
    C.lights_fragment_begin = lights;
  }

  if (oneTapLampShadows) {
    const sm = C.shadowmap_pars_fragment;
    const fn = sm.indexOf('float getPointShadow( samplerCubeShadow shadowMap');
    const next = fn < 0 ? -1 : sm.indexOf('float getPointShadow(', fn + 10);
    const a = fn < 0 ? -1 : sm.indexOf('float texelSize = shadowRadius / shadowMapSize.x;', fn);
    const b = a < 0 ? -1 : sm.indexOf(') * 0.2;', a);
    if (a > 0 && b > a && (next < 0 || b < next)) {
      C.shadowmap_pars_fragment = `${sm.slice(0, a)}/* house3d: one hardware-PCF tap (bilinear 4-texel compare) instead of five */\n`
        + `\t\t\tshadow = texture( shadowMap, vec4( bd3D, dp ) );${sm.slice(b + ') * 0.2;'.length)}`;
      fastShaderState.pointShadowOneTap = true;
    } else {
      console.warn('[house3d] oneTapLampShadows: point-shadow PCF not found, left as is');
    }
  }
}

/** The patches this page actually runs with (null before the first world). */
export const shaderPatchesApplied = () => applied;
