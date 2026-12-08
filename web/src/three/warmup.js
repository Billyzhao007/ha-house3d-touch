// house3d: warm-up of the 3D stage (three/world.js). A floor's materials compile for its own
// lighting layout (its number of lamp shadows of each kind) the first time it is shown, its walk
// shell (house.js buildShell) is built on the first walk there, and three.js uploads a mesh's
// vertex buffers the first time it is drawn: on an A12 that stalled the first floor switch and the
// first walk for up to a second. So after the first frame, one floor per idle moment (the floor
// on show first):
//  1. its walk shell is built and every material compiled for that floor's layout (shells
//     included: compile goes through hidden objects too) — off the main thread where the browser
//     has KHR_parallel_shader_compile; the floor is only pretended to be on show for the call;
//  2. the floor — walk shell and indoor furniture included — is drawn once from above into a 1 x 1
//     target with one plain override material: every geometry's buffers go up (all their
//     attributes, whatever the material uses), and no shadow map or lit program is touched.
import * as THREE from 'three';

const whenIdle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 80));

/**
 * @param {object} o
 * @param {THREE.WebGLRenderer} o.renderer
 * @param {THREE.Scene} o.scene
 * @param {THREE.Camera} o.camera
 * @param {object[]} o.levels                 every floor of the plan
 * @param {() => object} o.level              the floor on show (warmed first)
 * @param {() => THREE.WebGLRenderTarget} o.sceneTarget  where materials are drawn (three/post.js: linear, no tone mapping)
 * @param {(lv, fn) => any} o.asFloor         runs fn() with lv pretended to be the floor on show, then puts everything back
 * @param {(lv) => { shell: THREE.Object3D, inside: THREE.Object3D }} o.parts  the floor's walk shell (built if need be) and indoor furniture
 * @param {THREE.Vector3} o.center
 * @param {number} o.span
 * @param {() => boolean} o.disposed
 */
export function createWarmUp({ renderer, scene, camera, levels, level, sceneTarget, asFloor, parts, center, span, disposed }) {
  const stats = { floors: 0, ms: 0 }; // floors warmed, ms the main thread spent on it (graphics.warmup)
  const timed = (fn) => {
    const t0 = performance.now();
    try { return fn(); } finally { stats.ms = Math.round(stats.ms + performance.now() - t0); }
  };

  const compileFor = (lv) => timed(() => asFloor(lv, () => {
    renderer.setRenderTarget(sceneTarget());
    return renderer.compileAsync(scene, camera);
  }));

  const uploadCam = new THREE.PerspectiveCamera(2 * THREE.MathUtils.radToDeg(Math.atan((span * 0.8) / 40)), 1, 1, 100);
  const uploadMat = new THREE.MeshBasicMaterial();
  function uploadFor(lv) {
    const target = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: true });
    const { shell, inside } = parts(lv);
    const shadowsDue = renderer.shadowMap.needsUpdate;
    try {
      timed(() => asFloor(lv, () => {
        shell.visible = true;
        inside.visible = true;
        uploadCam.position.set(center.x, lv.elevation + 40, center.z);
        uploadCam.lookAt(center.x, lv.elevation, center.z);
        uploadCam.updateMatrixWorld();
        renderer.shadowMap.needsUpdate = false;
        scene.overrideMaterial = uploadMat;
        renderer.setRenderTarget(target);
        renderer.render(scene, uploadCam);
      }));
    } finally {
      scene.overrideMaterial = null;
      renderer.shadowMap.needsUpdate = shadowsDue; // asFloor put the floor (shell, furniture) back
      target.dispose();
    }
  }

  let started = false;
  return {
    stats,
    /** Starts warming every floor, one per idle moment (once; later calls do nothing). */
    start() {
      if (started) return;
      started = true;
      const first = level();
      const queue = [first, ...levels.filter((l) => l !== first)];
      const next = () => {
        const lv = queue.shift();
        if (!lv || disposed()) return;
        parts(lv);
        compileFor(lv).catch(() => {}).finally(() => whenIdle(() => {
          if (!disposed()) { uploadFor(lv); stats.floors++; }
          whenIdle(next);
        }));
      };
      whenIdle(next);
    },
  };
}
