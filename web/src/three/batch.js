// house3d: static batching for devices that are short on CPU (first case: Galaxy Tab S3, where
// every draw call costs ~27 µs of JavaScript in the WebView and the scene had ~920 of them).
//
// batchStatic() merges the meshes under a root that never change after build into one mesh per
// material class, so a frame costs tens of draw calls instead of hundreds:
// - A "scope" is the root or any descendant that moves, scales or toggles at runtime (a wall
//   side that sinks, a spinning fan). Meshes merge into their nearest scope, with their transform
//   relative to it baked into the vertices, so the scope's own changes still apply.
// - Static, opaque materials that differ only in colour share one merged mesh: the colour goes
//   into vertex colours. Transparent, shadow-only and "live" materials (changed at runtime, e.g.
//   window glass, glowing lamp parts) are merged per material object and kept as they are, so
//   changing them still changes everything drawn with them.
// - The originals stay in the scene, hidden: raycasting (room picking) ignores visibility.
import * as THREE from 'three';

const MAPS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'alphaMap', 'bumpMap', 'lightMap'];
const hasMaps = (m) => MAPS.some((k) => m[k]);
const isLive = (m) => m.userData?.live === true;

function bakeable(m) {
  return !isLive(m) && !m.transparent && m.colorWrite !== false && !!m.color
    && (m.isMeshStandardMaterial || m.isMeshBasicMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial);
}

function keyOf(m) {
  if (!bakeable(m)) return `id|${m.uuid}`;
  return ['bake', m.type, ...MAPS.map((k) => m[k]?.uuid || ''), m.roughness, m.metalness, m.emissive?.getHexString(),
    m.emissiveIntensity, m.side, m.flatShading, m.alphaTest, m.depthWrite, m.depthTest, m.toneMapped, m.fog, m.wireframe,
    m.polygonOffset, m.polygonOffsetFactor, m.polygonOffsetUnits, m.vertexColors].join('|');
}

/**
 * @param {THREE.Object3D} root
 * @param {{ isScope?: (o: THREE.Object3D) => boolean, skip?: (m: THREE.Mesh) => boolean }} [opts]
 *   isScope: true for descendants that change at runtime (merges never cross them).
 *   skip: true for meshes to leave alone entirely.
 * @returns {{ made: THREE.Mesh[], originals: THREE.Mesh[], dispose(): void }}
 */
export function batchStatic(root, { isScope = () => false, skip = () => false } = {}) {
  root.updateWorldMatrix(true, true); // parents too: the originals keep these world matrices
  const scopeOf = (o) => { for (let p = o.parent; p; p = p.parent) if (p === root || isScope(p)) return p; return root; };
  // A mesh hidden at build time (or under a hidden node inside its scope) stays as it is.
  const shown = (o, scope) => { for (let p = o; p && p !== scope; p = p.parent) if (!p.visible) return false; return true; };

  const meshes = [];
  root.traverse((o) => {
    if (o.isMesh && !o.isInstancedMesh && !o.isSkinnedMesh && !o.isBatchedMesh && !o.morphTargetInfluences) meshes.push(o);
  });

  const buckets = new Map(); // scope -> Map(key -> bucket)
  const originals = [];
  const temp = [];
  const rel = new THREE.Matrix4();
  for (const m of meshes) {
    if (isScope(m) || skip(m) || m.userData.batched) continue;
    const scope = scopeOf(m);
    if (!shown(m, scope)) continue;
    const src = m.geometry;
    if (!src?.attributes?.position || src.attributes.position.itemSize !== 3 || src.isInstancedBufferGeometry) continue;
    const g = src.index ? src.toNonIndexed() : src.clone();
    temp.push(g);
    if (!g.attributes.normal) g.computeVertexNormals();
    rel.copy(scope.matrixWorld).invert().multiply(m.matrixWorld);
    g.applyMatrix4(rel);
    const flip = rel.determinant() < 0;
    const n = g.attributes.position.count;
    const mats = [].concat(m.material);
    const groups = Array.isArray(m.material) && g.groups.length ? g.groups : [{ start: 0, count: n, materialIndex: 0 }];
    let used = false;
    for (const gr of groups) {
      const mat = mats[gr.materialIndex];
      if (!mat) continue;
      const count = Math.min(gr.count, n - gr.start);
      if (count <= 0) continue;
      const key = `${keyOf(mat)}|${m.castShadow}|${m.receiveShadow}|${m.renderOrder}|${m.layers.mask}`;
      if (!buckets.has(scope)) buckets.set(scope, new Map());
      const sb = buckets.get(scope);
      if (!sb.has(key)) sb.set(key, { mat, bake: bakeable(mat), cast: m.castShadow, recv: m.receiveShadow, order: m.renderOrder, layers: m.layers.mask, parts: [] });
      sb.get(key).parts.push({ g, start: gr.start, count, color: mat.color, vc: mat.vertexColors, flip });
      used = true;
    }
    if (used) originals.push(m);
  }

  const made = [];
  const owned = []; // geometries and baked materials this batch created (freed by dispose)
  for (const [scope, sb] of buckets) {
    for (const b of sb.values()) {
      const total = b.parts.reduce((s, p) => s + p.count, 0);
      const needUv = hasMaps(b.mat);
      const pos = new Float32Array(total * 3);
      const nor = new Float32Array(total * 3);
      const uv = needUv ? new Float32Array(total * 2) : null;
      const col = b.bake ? new Float32Array(total * 3) : null;
      let o = 0;
      for (const p of b.parts) {
        const P = p.g.attributes.position, N = p.g.attributes.normal, U = p.g.attributes.uv, C = p.g.attributes.color;
        for (let i = 0; i < p.count; i++) {
          // A mirrored part (negative determinant) has its triangles wound the other way round.
          let s = p.start + i;
          if (p.flip) { const t = i % 3; if (t) s += t === 1 ? 1 : -1; }
          const d = o + i;
          pos[d * 3] = P.getX(s); pos[d * 3 + 1] = P.getY(s); pos[d * 3 + 2] = P.getZ(s);
          nor[d * 3] = N.getX(s); nor[d * 3 + 1] = N.getY(s); nor[d * 3 + 2] = N.getZ(s);
          if (uv) { uv[d * 2] = U ? U.getX(s) : 0; uv[d * 2 + 1] = U ? U.getY(s) : 0; }
          if (col) {
            let r = p.color.r, gg = p.color.g, bb = p.color.b;
            if (p.vc && C) { r *= C.getX(s); gg *= C.getY(s); bb *= C.getZ(s); }
            col[d * 3] = r; col[d * 3 + 1] = gg; col[d * 3 + 2] = bb;
          }
        }
        o += p.count;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      if (uv) geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      if (col) geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.computeBoundingSphere();
      geo.computeBoundingBox();
      owned.push(geo);
      let mat = b.mat;
      if (b.bake) {
        mat = b.mat.clone();
        mat.vertexColors = true;
        mat.color.setRGB(1, 1, 1);
        owned.push(mat);
      }
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = b.cast;
      mesh.receiveShadow = b.recv;
      mesh.renderOrder = b.order;
      mesh.layers.mask = b.layers;
      mesh.userData.batched = true;
      if (b.mat.colorWrite === false) mesh.userData.blocker = true; // drawn only into shadow maps
      mesh.matrixAutoUpdate = false; // identity in its scope, never changes
      scope.add(mesh);
      made.push(mesh);
    }
  }
  for (const g of temp) g.dispose();
  // Hidden originals keep the world matrix they have now (still right for raycasting: nothing
  // here moves) and stop being recomputed every frame (~600 of them on the Tab S3: ~1 ms).
  for (const m of originals) { m.visible = false; m.matrixAutoUpdate = false; m.matrixWorldAutoUpdate = false; }

  return {
    made,
    originals,
    dispose() {
      for (const m of made) m.removeFromParent();
      for (const m of originals) { m.visible = true; m.matrixAutoUpdate = true; m.matrixWorldAutoUpdate = true; }
      for (const x of owned) x.dispose();
      made.length = 0;
    },
  };
}
