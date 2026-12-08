// house3d: the stage's one render path after the scene (every quality tier):
//
//   scene -> HDR target (R11G11B10F, or half float; optional MSAA), drawn at `scale` of its size
//            (dynamic resolution: a smaller viewport of the same buffers, nothing reallocated)
//   TAA (optional, three/taa.js): the frame blended into a full-size history by the camera's
//            move (its depth kept in a texture), so thin railings and frames hold still in motion
//   glow:  bright pass + 4x downsample (Karis-weighted, so a lone bright pixel cannot flare)
//          -> 1/4 res, 9-tap blur (H+V), then 1/8, 1/16, 1/32 the same way; strength and
//          threshold follow the night look (setGlow)
//   composite: scene or TAA history (scaled back up) + glow, optional FXAA, tone mapping and
//          sRGB, onto the canvas.
//
// It replaced three's EffectComposer + UnrealBloomPass (two full-size 4x MSAA half-float targets
// plus a five-level mip chain: ~300 MB of GPU memory at 2x on an iPad) and the "lean glow" of
// low power, which it generalises. All passes but the composite run at <= 1/16 of the pixels.
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { TemporalAA } from './taa.js';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

// 4 bilinear taps covering a 4x4 block of the source (a box-filtered downsample). The first
// level (threshold > 0) keeps only what is brighter than the threshold (soft knee) and weights
// each tap by 1 / (1 + luma) (Karis average): a sub-pixel bright dot that a camera move turns on
// and off cannot pump the glow of a whole region. uvScale maps to the drawn part of the source.
const DOWN = /* glsl */ `
uniform sampler2D tex;
uniform vec2 texel;
uniform vec2 uvScale;
uniform float threshold;
uniform float knee;
varying vec2 vUv;
vec3 tap(vec2 o) { return texture2D(tex, (vUv + texel * o) * uvScale).rgb; }
void main() {
  vec3 a = tap(vec2(-1.0, -1.0)), b = tap(vec2(1.0, -1.0)), c = tap(vec2(-1.0, 1.0)), d = tap(vec2(1.0, 1.0));
  vec3 col;
  if (threshold > 0.0) {
    vec4 w = 1.0 / (1.0 + vec4(max(a.r, max(a.g, a.b)), max(b.r, max(b.g, b.b)), max(c.r, max(c.g, c.b)), max(d.r, max(d.g, d.b))));
    col = (a * w.x + b * w.y + c * w.z + d * w.w) / (w.x + w.y + w.z + w.w);
    float l = max(col.r, max(col.g, col.b));
    float s = clamp(l - threshold + knee, 0.0, 2.0 * knee);
    s = s * s / (4.0 * knee + 1e-4);
    col *= max(s, l - threshold) / max(l, 1e-4);
  } else {
    col = 0.25 * (a + b + c + d);
  }
  gl_FragColor = vec4(col, 1.0);
}`;

// 9-tap Gaussian in 5 fetches (linear sampling between texels).
const BLUR = /* glsl */ `
uniform sampler2D tex;
uniform vec2 dir;
varying vec2 vUv;
void main() {
  vec3 c = texture2D(tex, vUv).rgb * 0.2270270270;
  c += (texture2D(tex, vUv + dir * 1.3846153846).rgb + texture2D(tex, vUv - dir * 1.3846153846).rgb) * 0.3162162162;
  c += (texture2D(tex, vUv + dir * 3.2307692308).rgb + texture2D(tex, vUv - dir * 3.2307692308).rgb) * 0.0702702703;
  gl_FragColor = vec4(c, 1.0);
}`;

// FXAA (after Lottes' FXAA 3.11, the cheap 5-tap edge search): used where the scene has no MSAA.
// Edges are found on tone-mapped luma (x / (1 + x)), so bright lamps do not count as edges.
const COMPOSITE = /* glsl */ `
uniform sampler2D tScene;
uniform vec2 sceneScale;  // the drawn part of tScene (dynamic resolution)
uniform vec2 sceneTexel;  // one pixel of tScene
uniform sampler2D tPrev;  // the last soft (moving) frame, faded out after a sharp redraw
uniform vec2 prevScale;
uniform float mixAmt;     // 0 = tPrev, 1 = tScene
uniform sampler2D tGlow0;
uniform sampler2D tGlow1;
uniform sampler2D tGlow2;
uniform sampler2D tGlow3;
uniform float strength;
uniform float fxaa;
varying vec2 vUv;
float lumaOf(vec3 c) { float l = dot(c, vec3(0.299, 0.587, 0.114)); return l / (1.0 + l); }
vec3 sceneAt(vec2 uv) { return texture2D(tScene, uv * sceneScale).rgb; }
vec3 sceneAA() {
  vec3 m = sceneAt(vUv);
  if (fxaa < 0.5) return m;
  vec2 px = sceneTexel / sceneScale; // one drawn pixel, in vUv units
  float lN = lumaOf(sceneAt(vUv + vec2(0.0, px.y))), lS = lumaOf(sceneAt(vUv - vec2(0.0, px.y)));
  float lE = lumaOf(sceneAt(vUv + vec2(px.x, 0.0))), lW = lumaOf(sceneAt(vUv - vec2(px.x, 0.0)));
  float lM = lumaOf(m);
  float lo = min(lM, min(min(lN, lS), min(lE, lW)));
  float hi = max(lM, max(max(lN, lS), max(lE, lW)));
  float range = hi - lo;
  if (range < max(0.0312, hi * 0.125)) return m;
  vec2 dir = vec2(-((lN + lS) - (lE + lW)), (lN + lW) - (lS + lE)); // across the edge
  float reduce = max((lN + lS + lE + lW) * 0.03125, 1.0 / 128.0);
  dir = clamp(dir / (min(abs(dir.x), abs(dir.y)) + reduce), -4.0, 4.0) * px;
  vec3 a = 0.5 * (sceneAt(vUv + dir * (1.0 / 3.0 - 0.5)) + sceneAt(vUv + dir * (2.0 / 3.0 - 0.5)));
  vec3 b = a * 0.5 + 0.25 * (sceneAt(vUv - dir * 0.5) + sceneAt(vUv + dir * 0.5));
  float lB = lumaOf(b);
  return (lB < lo || lB > hi) ? a : b;
}
void main() {
  vec3 base = sceneAA();
  if (mixAmt < 1.0) base = mix(texture2D(tPrev, vUv * prevScale).rgb, base, mixAmt);
  vec3 glow = texture2D(tGlow0, vUv).rgb + texture2D(tGlow1, vUv).rgb + texture2D(tGlow2, vUv).rgb + texture2D(tGlow3, vUv).rgb;
  gl_FragColor = vec4(base + strength * glow, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const LEVELS = 4;

export class PostPipeline {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {{ samples?: number, fxaa?: boolean, taa?: boolean, strength?: number, threshold?: number, knee?: number }} opts
   *   samples: MSAA of the scene target (0 = none); fxaa: edge smoothing in the composite (only
   *   where samples is 0 and taa is off); taa: temporal anti-aliasing (three/taa.js) between the
   *   scene and the glow; threshold/knee: what glows (linear HDR, before tone mapping).
   */
  constructor(renderer, { samples = 0, fxaa = false, taa = false, strength = 0.3, threshold = 1.1, knee = 0.6 } = {}) {
    this.renderer = renderer;
    this.samples = samples;
    this.fxaa = fxaa && !samples && !taa;
    // R11G11B10F holds the HDR scene in 4 bytes a pixel (half float: 8) where it can be drawn into.
    const r11 = renderer.extensions.has('EXT_color_buffer_float');
    this.sceneOpts = r11 ? { type: THREE.UnsignedInt101111Type, format: THREE.RGBFormat } : { type: THREE.HalfFloatType };
    // TAA reprojects with the scene depth: the scene target keeps it in a texture (MSAA: resolved too)
    this.taa = taa ? new TemporalAA(this.sceneOpts) : null;
    this.scene = this.makeSceneTarget();
    this.other = null;   // a second scene target, made on the first crossfade (keepForFade)
    this.prev = null;    // the target holding the soft frame being faded out
    this.prevScale = 1;
    this.fadeStart = 0;
    this.fadeMs = 0;
    this.width = 1;
    this.height = 1;
    this.levels = Array.from({ length: LEVELS }, () => ({ a: this.target(4, 4), b: this.target(4, 4) }));
    const common = { vertexShader: VERT, depthTest: false, depthWrite: false, toneMapped: false };
    this.down = new THREE.ShaderMaterial({
      ...common, fragmentShader: DOWN,
      uniforms: { tex: { value: null }, texel: { value: new THREE.Vector2() }, uvScale: { value: new THREE.Vector2(1, 1) }, threshold: { value: threshold }, knee: { value: knee } },
    });
    this.blur = new THREE.ShaderMaterial({ ...common, fragmentShader: BLUR, uniforms: { tex: { value: null }, dir: { value: new THREE.Vector2() } } });
    this.comp = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: COMPOSITE, depthTest: false, depthWrite: false,
      uniforms: {
        tScene: { value: null }, sceneScale: { value: new THREE.Vector2(1, 1) }, sceneTexel: { value: new THREE.Vector2() },
        tPrev: { value: null }, prevScale: { value: new THREE.Vector2(1, 1) }, mixAmt: { value: 1 },
        strength: { value: strength }, fxaa: { value: this.fxaa ? 1 : 0 },
        ...Object.fromEntries(this.levels.map((l, i) => [`tGlow${i}`, { value: l.a.texture }])),
      },
    });
    this.threshold = threshold;
    this.quad = new FullScreenQuad(null);
    this.black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.black.needsUpdate = true;
  }

  target(w, h, opts = {}) {
    return new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
      type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, ...opts,
    });
  }

  makeSceneTarget() {
    const depthTexture = this.taa ? new THREE.DepthTexture(this.width || 4, this.height || 4) : null;
    const t = this.target(this.width || 4, this.height || 4, { ...this.sceneOpts, depthBuffer: true, depthTexture, samples: this.samples });
    t.scissorTest = true;
    return t;
  }

  /** The render target the scene is drawn into (three compiles materials for it: see three/warmup.js). */
  get sceneTarget() { return this.scene; }

  /** Size in drawing-buffer pixels (CSS size x pixel ratio): the sharp size. */
  setSize(w, h) {
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.scene.setSize(w, h);
    this.other?.setSize(w, h);
    this.prev = null;
    this.taa?.setSize(w, h);
    let lw = Math.ceil(w / 4), lh = Math.ceil(h / 4);
    for (const l of this.levels) {
      l.a.setSize(lw, lh);
      l.b.setSize(lw, lh);
      lw = Math.max(1, Math.ceil(lw / 2));
      lh = Math.max(1, Math.ceil(lh / 2));
    }
  }

  /** Before drawing a sharp frame after soft ones: keep the soft one to fade it out (see startFade). */
  keepForFade(prevScale) {
    if (this.taa) return; // TAA blends from frame to frame by itself
    if (!this.other) { this.other = this.makeSceneTarget(); this.other.setSize(this.width, this.height); }
    this.prev = this.scene;
    this.prevScale = prevScale;
    this.scene = this.other;
    this.other = this.prev;
  }

  /** Fade from the frame kept by keepForFade() to the new frames over `ms`. */
  startFade(ms) {
    if (!this.prev || !(ms > 0)) { this.prev = null; return; }
    this.fadeStart = performance.now();
    this.fadeMs = ms;
  }

  /** The glow: strength (how much is added) and threshold (linear HDR level that starts glowing). */
  setGlow({ strength, threshold }) {
    if (Number.isFinite(strength)) this.comp.uniforms.strength.value = strength;
    if (Number.isFinite(threshold)) this.threshold = threshold;
  }

  /** More frames are owed: the soft -> sharp crossfade runs, or TAA's settle ramp (three/taa.js). */
  get fading() { return (Boolean(this.prev) && performance.now() - this.fadeStart < this.fadeMs) || Boolean(this.taa?.settling); }

  pass(material, out) {
    this.quad.material = material;
    this.renderer.setRenderTarget(out);
    this.quad.render(this.renderer);
  }

  /**
   * @param {{ scale?: number, glow?: boolean, reactive?: boolean, cut?: boolean }} opts scale: share of the size drawn (dynamic
   *   resolution, 0 < scale <= 1); glow: false skips the glow passes; reactive: the scene changed
   *   this frame (lamps fading, things moving): TAA takes the new frame up faster; cut: the picture
   *   changed wholesale (another floor, walk mode): TAA starts afresh.
   */
  render(scene, camera, { scale = 1, glow = true, reactive = false, cut = false } = {}) {
    const r = this.renderer;
    const out = r.getRenderTarget();
    const w = Math.max(1, Math.round(this.width * scale));
    const h = Math.max(1, Math.round(this.height * scale));
    let sx = w / this.width, sy = h / this.height;
    const t = this.scene;
    t.viewport.set(0, 0, w, h);
    t.scissor.set(0, 0, w, h);
    r.setRenderTarget(t);
    r.render(scene, camera);
    // the image the glow and the composite read: the scene (its drawn part), or TAA's full-size history
    let src = t.texture, sw = w, sh = h;
    if (this.taa) {
      if (cut) this.taa.reset();
      this.taa.resolve((m, o) => this.pass(m, o), t, camera, sx, sy, { reactive });
      src = this.taa.texture;
      sx = sy = 1;
      sw = this.width;
      sh = this.height;
    }

    if (glow) {
      const d = this.down.uniforms, b = this.blur.uniforms;
      for (let i = 0; i < this.levels.length; i++) {
        const l = this.levels[i];
        const prev = i > 0 ? this.levels[i - 1].a : null;
        d.tex.value = prev ? prev.texture : src;
        // the first level reads the drawn part of the scene; its taps keep covering a 4x4 block of it
        if (!prev) { d.texel.value.set(1 / sw, 1 / sh); d.uvScale.value.set(sx, sy); } else { d.texel.value.set(1 / prev.width, 1 / prev.height); d.uvScale.value.set(1, 1); }
        d.threshold.value = i === 0 ? this.threshold : 0;
        this.pass(this.down, l.a);
        b.tex.value = l.a.texture; b.dir.value.set(1 / l.a.width, 0);
        this.pass(this.blur, l.b);
        b.tex.value = l.b.texture; b.dir.value.set(0, 1 / l.b.height);
        this.pass(this.blur, l.a);
      }
    }
    const c = this.comp.uniforms;
    c.tScene.value = src;
    c.sceneScale.value.set(sx, sy);
    c.sceneTexel.value.set(1 / this.width, 1 / this.height);
    for (let i = 0; i < this.levels.length; i++) c[`tGlow${i}`].value = glow ? this.levels[i].a.texture : this.black;
    let m = 1;
    if (this.prev) {
      const k = (performance.now() - this.fadeStart) / Math.max(1, this.fadeMs);
      if (k >= 1) this.prev = null;
      else m = k * k * (3 - 2 * k); // smoothstep
    }
    c.tPrev.value = this.prev ? this.prev.texture : src;
    c.prevScale.value.set(this.prevScale, this.prevScale);
    c.mixAmt.value = m;
    this.pass(this.comp, out);
  }

  /** Bytes of GPU memory these targets hold (an estimate: MSAA buffers + resolve + depth texture + TAA history + glow chain). */
  memory() {
    const px = this.width * this.height;
    const bpp = this.sceneOpts.type === THREE.HalfFloatType ? 8 : 4;
    const one = px * (this.samples ? (bpp + 4) * this.samples + bpp : bpp + 4) + (this.taa ? px * 4 : 0);
    let glow = 0;
    for (const l of this.levels) glow += l.a.width * l.a.height * 8 * 2;
    return one * (this.other ? 2 : 1) + glow + (this.taa ? this.taa.memory(bpp) : 0);
  }

  dispose() {
    this.scene.dispose();
    this.other?.dispose();
    for (const l of this.levels) { l.a.dispose(); l.b.dispose(); }
    this.down.dispose();
    this.blur.dispose();
    this.comp.dispose();
    this.quad.dispose();
    this.black.dispose();
    this.taa?.dispose();
  }
}
