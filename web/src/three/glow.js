// house3d: a lean bloom ("glow") for slow GPUs (first case: Galaxy Tab S3, Adreno 530).
//
// UnrealBloomPass draws a five-level mip chain from half resolution with wide kernels into a
// 4x MSAA half-float target; on the Tab S3 that halves the frame rate by itself. This keeps the
// same idea at a fraction of the cost:
//   scene -> half-float target (optional MSAA)
//   bright pass + 4x downsample -> 1/4 res, 9-tap blur (H+V)
//   2x downsample -> 1/8 res, blur;  2x downsample -> 1/16 res, blur
//   composite scene + glow, tone-mapped and sRGB-encoded straight onto the canvas.
// About 8 tiny full-screen draws on top of the scene, all but the last at <= 1/16 of the pixels.
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

// 4 bilinear taps covering a 4x4 block: a box-filtered downsample. With a threshold > 0 it also
// keeps only what is brighter than it (soft knee), as the glow source.
const DOWN = /* glsl */ `
uniform sampler2D tex;
uniform vec2 texel;
uniform float threshold;
uniform float knee;
varying vec2 vUv;
void main() {
  vec3 c = 0.25 * (texture2D(tex, vUv + texel * vec2(-1.0, -1.0)).rgb + texture2D(tex, vUv + texel * vec2(1.0, -1.0)).rgb
                 + texture2D(tex, vUv + texel * vec2(-1.0, 1.0)).rgb + texture2D(tex, vUv + texel * vec2(1.0, 1.0)).rgb);
  if (threshold > 0.0) {
    float l = max(c.r, max(c.g, c.b));
    float s = clamp(l - threshold + knee, 0.0, 2.0 * knee);
    s = s * s / (4.0 * knee + 1e-4);
    c *= max(s, l - threshold) / max(l, 1e-4);
  }
  gl_FragColor = vec4(c, 1.0);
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

const COMPOSITE = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tPrev;  // house3d: the last soft (moving) frame, faded out after a sharp redraw
uniform float mixAmt;     // 0 = tPrev, 1 = tScene
uniform sampler2D tGlow0;
uniform sampler2D tGlow1;
uniform sampler2D tGlow2;
uniform float strength;
varying vec2 vUv;
void main() {
  vec3 glow = texture2D(tGlow0, vUv).rgb + texture2D(tGlow1, vUv).rgb + texture2D(tGlow2, vUv).rgb;
  vec3 base = mix(texture2D(tPrev, vUv).rgb, texture2D(tScene, vUv).rgb, mixAmt);
  gl_FragColor = vec4(base + strength * glow, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const target = (w, h, opts = {}) => new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
  type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, ...opts,
});

export class LiteBloom {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {{ strength?: number, threshold?: number, knee?: number, samples?: number }} opts
   *   strength/threshold as UnrealBloomPass (0.34 / 1.0 match the full path's look);
   *   samples = MSAA of the scene target (0 = none).
   */
  constructor(renderer, { strength = 0.34 * 0.6 * 1.6, threshold = 1.0, knee = 0.5, samples = 0 } = {}) {
    this.renderer = renderer;
    this.samples = samples;
    // Two scene targets: after a sharp redraw (dynamic resolution) the other one still holds the
    // last soft frame, which the composite fades out (startFade).
    this.sceneA = target(4, 4, { depthBuffer: true, samples });
    this.sceneB = target(4, 4, { depthBuffer: true, samples });
    this.scene = this.sceneA;
    this.prev = null;
    this.fadeStart = 0;
    this.fadeMs = 0;
    this.levels = [0, 1, 2].map(() => ({ a: target(4, 4), b: target(4, 4) }));
    this.down = new THREE.ShaderMaterial({
      uniforms: { tex: { value: null }, texel: { value: new THREE.Vector2() }, threshold: { value: threshold }, knee: { value: knee } },
      vertexShader: VERT, fragmentShader: DOWN, depthTest: false, depthWrite: false, toneMapped: false,
    });
    this.blur = new THREE.ShaderMaterial({
      uniforms: { tex: { value: null }, dir: { value: new THREE.Vector2() } },
      vertexShader: VERT, fragmentShader: BLUR, depthTest: false, depthWrite: false, toneMapped: false,
    });
    this.comp = new THREE.ShaderMaterial({
      uniforms: {
        tScene: { value: this.scene.texture }, tPrev: { value: this.scene.texture }, mixAmt: { value: 1 }, strength: { value: strength },
        tGlow0: { value: this.levels[0].a.texture }, tGlow1: { value: this.levels[1].a.texture }, tGlow2: { value: this.levels[2].a.texture },
      },
      vertexShader: VERT, fragmentShader: COMPOSITE, depthTest: false, depthWrite: false,
    });
    this.threshold = threshold;
    this.quad = new FullScreenQuad(null);
  }

  /**
   * Size in drawing-buffer pixels (CSS size x pixel ratio). keepPrev: keep the current image (for
   * a crossfade into the next frame) by drawing the next frames into the other scene target.
   */
  setSize(w, h, keepPrev = false) {
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    if (keepPrev) {
      this.prev = this.scene;
      this.scene = this.scene === this.sceneA ? this.sceneB : this.sceneA;
    } else {
      this.prev = null;
    }
    this.scene.setSize(w, h);
    this.comp.uniforms.tScene.value = this.scene.texture;
    let lw = Math.ceil(w / 4), lh = Math.ceil(h / 4);
    for (const l of this.levels) {
      l.a.setSize(lw, lh);
      l.b.setSize(lw, lh);
      lw = Math.max(1, Math.ceil(lw / 2));
      lh = Math.max(1, Math.ceil(lh / 2));
    }
  }

  pass(material, out) {
    this.quad.material = material;
    this.renderer.setRenderTarget(out);
    this.quad.render(this.renderer);
  }

  /** Fade from the image kept by setSize(…, true) to the new frames over `ms`. */
  startFade(ms) {
    if (!this.prev || !(ms > 0)) { this.prev = null; return; }
    this.fadeStart = performance.now();
    this.fadeMs = ms;
  }

  get fading() { return Boolean(this.prev) && performance.now() - this.fadeStart < this.fadeMs; }

  render(scene, camera) {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    r.setRenderTarget(this.scene);
    r.render(scene, camera);

    const d = this.down.uniforms, b = this.blur.uniforms;
    for (let i = 0; i < this.levels.length; i++) {
      const l = this.levels[i];
      const src = i === 0 ? this.scene : this.levels[i - 1].a;
      d.tex.value = src.texture;
      d.texel.value.set(1 / src.width, 1 / src.height);
      d.threshold.value = i === 0 ? this.threshold : 0;
      this.pass(this.down, l.a);
      b.tex.value = l.a.texture; b.dir.value.set(1 / l.a.width, 0);
      this.pass(this.blur, l.b);
      b.tex.value = l.b.texture; b.dir.value.set(0, 1 / l.b.height);
      this.pass(this.blur, l.a);
    }
    const c = this.comp.uniforms;
    let m = 1;
    if (this.prev) {
      const t = (performance.now() - this.fadeStart) / Math.max(1, this.fadeMs);
      if (t >= 1) this.prev = null;
      else m = t * t * (3 - 2 * t); // smoothstep
    }
    c.tPrev.value = (this.prev || this.scene).texture;
    c.mixAmt.value = m;
    this.pass(this.comp, prev);
  }

  dispose() {
    this.sceneA.dispose();
    this.sceneB.dispose();
    for (const l of this.levels) { l.a.dispose(); l.b.dispose(); }
    this.down.dispose();
    this.blur.dispose();
    this.comp.dispose();
    this.quad.dispose();
  }
}
