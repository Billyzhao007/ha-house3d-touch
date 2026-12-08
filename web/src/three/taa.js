// house3d: temporal anti-aliasing (G.taa, the full tier), used by three/post.js.
//
// Railings (1.8 cm balusters), window mullions, glass-house and pergola frames and lamp strips are
// thinner than a pixel from the orbit view: as the camera turns they fall on a pixel or between
// two, and MSAA's 4 samples cannot hold them still — their edges crawl and flicker. Here each
// frame is blended into a history of the frames before it, so a moving camera samples every
// thin part at many sub-pixel positions (the motion itself is the jitter):
//   - each pixel finds where it was last frame from the scene depth and the camera's previous
//     view-projection (the model is static, the camera is what moves) and reads the history there
//     (Catmull-Rom, so repeated resampling stays sharp);
//   - the history is clipped to the 3x3 neighbourhood of the new frame (variance clipping in YCoCg,
//     on Karis-weighted colour so a lamp cannot dominate): a lamp switching, a curtain moving or a
//     wall uncovering what was behind it shows at once instead of leaving a ghost;
//   - the new frame's weight: 0.1 while the camera moves (about 10 frames averaged), 0.25 while
//     something in the scene changes (world.js `reactive`: lamps fading, walls sinking), 1 after a
//     cut (floor switch, walk mode, resize, the sharp redraw after dynamic resolution) or off the
//     history's edge;
//   - once the camera and the scene are still, SETTLE more frames ramp the weight 1/4, 1/3, 1/2, 1
//     (the stage keeps drawing while `settling`): the still picture is exactly the plain MSAA frame
//     (no drift from the history's 11/10-bit storage, measured ~1 % darker otherwise), reached
//     without a pop. Then nothing is drawn, as before: idle stays at zero draws.
// No sub-pixel jitter: measured, a jittered projection left a 0.1-weight shimmer on every edge
// while moving slowly (worse than no TAA at all), and a still camera does not shimmer anyway.
// The history has the full output size (dynamic resolution draws less of the scene target; this
// pass upsamples it), so the glow and the composite read it at 1:1.
import * as THREE from 'three';

const MOVING = 0.1;     // weight of the new frame while the camera moves
const REACTIVE = 0.25;  // …while something in the scene changes
export const SETTLE = 4; // frames drawn after everything stopped, ending on the plain frame

/**
 * How much of the new frame goes into the history. n: frames accumulated so far (0 = none);
 * moving: the camera moved since the last frame; reactive: something in the scene changed;
 * still: frames drawn since the last moving / reactive one (the settle ramp: 1/4, 1/3, 1/2, 1).
 */
export function blendWeight(n, { moving = false, reactive = false, still = SETTLE } = {}) {
  if (n <= 0) return 1;
  if (reactive) return Math.max(1 / (n + 1), REACTIVE);
  if (moving) return Math.max(1 / (n + 1), MOVING);
  return still < SETTLE ? Math.max(1 / (n + 1), 1 / (SETTLE - still)) : 1;
}

/** True when two matrices (THREE.Matrix4) differ by more than float noise. */
export function matricesDiffer(a, b) {
  for (let i = 0; i < 16; i++) if (Math.abs(a.elements[i] - b.elements[i]) > 1e-7 * (1 + Math.abs(a.elements[i]))) return true;
  return false;
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

const FRAG = /* glsl */ `
uniform sampler2D tCurrent;   // this frame (HDR), drawn in [0, curScale] of its texture
uniform sampler2D tDepth;     // its depth
uniform sampler2D tHistory;   // the accumulated image so far (HDR, full size)
uniform vec2 curScale;
uniform vec2 curTexel;        // one texel of tCurrent
uniform vec2 histSize;        // tHistory in pixels
uniform mat4 reproject;       // this frame's NDC -> last frame's clip space
uniform float alpha;          // weight of the new frame
varying vec2 vUv;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 toP(vec3 c) { return c / (1.0 + luma(c)); }            // HDR -> bounded (Karis)
vec3 fromP(vec3 c) { return c / max(1.0 - luma(c), 1e-4); }
vec3 toYCoCg(vec3 c) { return vec3(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b); }
vec3 fromYCoCg(vec3 c) { return vec3(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }

vec2 clampCur(vec2 uv) { return clamp(uv, 0.5 * curTexel, curScale - 0.5 * curTexel); }
vec3 cur(vec2 uv) { return toYCoCg(toP(texture2D(tCurrent, clampCur(uv)).rgb)); }

// Catmull-Rom history sample in 5 bilinear taps (sharp under sub-pixel motion, unlike bilinear).
vec3 history(vec2 uv) {
  vec2 p = uv * histSize;
  vec2 t1 = floor(p - 0.5) + 0.5;
  vec2 f = p - t1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 t0 = (t1 - 1.0) / histSize, t3 = (t1 + 2.0) / histSize, t12 = (t1 + w2 / w12) / histSize;
  vec3 c = texture2D(tHistory, vec2(t12.x, t0.y)).rgb * (w12.x * w0.y)
    + texture2D(tHistory, vec2(t0.x, t12.y)).rgb * (w0.x * w12.y)
    + texture2D(tHistory, t12).rgb * (w12.x * w12.y)
    + texture2D(tHistory, vec2(t3.x, t12.y)).rgb * (w3.x * w12.y)
    + texture2D(tHistory, vec2(t12.x, t3.y)).rgb * (w12.x * w3.y);
  float w = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  return max(c / w, vec3(0.0));
}

// Pulls q towards the centre of the box [lo, hi] until it is inside.
vec3 clipBox(vec3 lo, vec3 hi, vec3 q) {
  vec3 c = 0.5 * (hi + lo);
  vec3 e = 0.5 * (hi - lo) + 1e-5;
  vec3 v = q - c;
  vec3 a = abs(v / e);
  float m = max(a.x, max(a.y, a.z));
  return m > 1.0 ? c + v / m : q;
}

void main() {
  vec2 uv = vUv * curScale;
  vec3 c0 = cur(uv);
  vec3 outP = c0;
  if (alpha < 1.0) {
    // the static model: where this pixel's surface was last frame (its depth, the camera's move)
    float d = texture2D(tDepth, clampCur(uv)).r;
    vec4 prev = reproject * vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
    vec2 puv = prev.xy / prev.w * 0.5 + 0.5;
    if (all(greaterThanEqual(puv, vec2(0.0))) && all(lessThanEqual(puv, vec2(1.0)))) {
      // the neighbourhood: the pixel and its 4 neighbours
      vec3 n = cur(uv + vec2(0.0, curTexel.y)), s = cur(uv - vec2(0.0, curTexel.y));
      vec3 e = cur(uv + vec2(curTexel.x, 0.0)), w = cur(uv - vec2(curTexel.x, 0.0));
      vec3 mn = min(c0, min(min(n, s), min(e, w))), mx = max(c0, max(max(n, s), max(e, w)));
      vec3 mu = (c0 + n + s + e + w) * 0.2;
      vec3 sigma = sqrt(max((c0 * c0 + n * n + s * s + e * e + w * w) * 0.2 - mu * mu, vec3(0.0)));
      // the box always holds this frame's own colour: a still camera converges to the plain frame
      vec3 lo = min(max(mu - 1.25 * sigma, mn), c0), hi = max(min(mu + 1.25 * sigma, mx), c0);
      vec3 h = clipBox(lo, hi, toYCoCg(toP(history(puv))));
      outP = mix(h, c0, alpha);
    }
  }
  gl_FragColor = vec4(fromP(fromYCoCg(outP)), 1.0);
}`;

export class TemporalAA {
  /** @param {object} targetOpts the scene target's type/format (the history keeps HDR the same way) */
  constructor(targetOpts) {
    const mk = () => new THREE.WebGLRenderTarget(4, 4, { ...targetOpts, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    this.read = mk();
    this.write = mk();
    this.n = 0;            // frames in the history (0 = none)
    this.still = SETTLE;   // frames drawn since the camera or the scene last moved (settled at SETTLE)
    this.prevVP = new THREE.Matrix4();
    this.curVP = new THREE.Matrix4();
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, depthTest: false, depthWrite: false,
      uniforms: {
        tCurrent: { value: null }, tDepth: { value: null }, tHistory: { value: null },
        curScale: { value: new THREE.Vector2(1, 1) }, curTexel: { value: new THREE.Vector2() }, histSize: { value: new THREE.Vector2() },
        reproject: { value: new THREE.Matrix4() }, alpha: { value: 1 },
      },
    });
  }

  setSize(w, h) {
    this.read.setSize(w, h);
    this.write.setSize(w, h);
    this.reset();
  }

  /** Forget the history: the next frame starts afresh (and is the plain frame: nothing to settle). */
  reset() { this.n = 0; this.still = SETTLE; }

  /** True while the settle ramp after a movement is not done: the stage must keep drawing. */
  get settling() { return this.still < SETTLE; }

  /** The accumulated image (after resolve()). */
  get texture() { return this.read.texture; }

  /**
   * Blends the frame just drawn with `camera` into the history. scene: the scene target (with a
   * depthTexture); sx, sy: the drawn share of it (dynamic resolution); reactive: the scene itself
   * changed this frame. pass(material, target) draws a full-screen pass.
   */
  resolve(pass, scene, camera, sx, sy, { reactive = false } = {}) {
    this.curVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const moving = this.n > 0 && matricesDiffer(this.curVP, this.prevVP);
    // (the sharp redraw after dynamic resolution is a still frame: the ramp crossfades to it)
    const u = this.material.uniforms;
    if (moving || reactive) this.still = 0;
    u.alpha.value = blendWeight(this.n, { moving, reactive, still: this.still });
    if (!moving && !reactive && this.n > 0) this.still++;
    u.tCurrent.value = scene.texture;
    u.tDepth.value = scene.depthTexture;
    u.tHistory.value = this.read.texture;
    u.curScale.value.set(sx, sy);
    u.curTexel.value.set(1 / scene.width, 1 / scene.height);
    u.histSize.value.set(this.read.width, this.read.height);
    // this frame's NDC -> world -> last frame's clip space
    u.reproject.value.copy(this.curVP).invert().premultiply(this.prevVP);
    pass(this.material, this.write);
    [this.read, this.write] = [this.write, this.read];
    this.prevVP.copy(this.curVP);
    this.n++;
  }

  /** Bytes of GPU memory (two history buffers of `bpp` bytes a pixel). */
  memory(bpp) { return this.read.width * this.read.height * bpp * 2; }

  dispose() {
    this.read.dispose();
    this.write.dispose();
    this.material.dispose();
  }
}
