// house3d: people seen by presence sensors (e.g. LD2410 radars), drawn as a soft glowing figure.
//
// A "presence" item in the plan is the sensor: where it is and which way it faces (rot). Live:
//   present  -> a figure stands at `distance` metres in front of the sensor (kept inside its room),
//               or in the middle of the room when the sensor reports no distance;
//   moving   -> it sways a little; still -> it stands still;
//   inBed    -> it lies on the bed nearest the sensor, in the same room.
import * as THREE from 'three';

const FADE = 4; // per second

function figure() {
  const mat = new THREE.MeshStandardMaterial({ color: '#7fd4ff', emissive: '#3aa8e0', emissiveIntensity: 0.55,
    roughness: 0.5, transparent: true, opacity: 0, depthWrite: false });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.16, 0.78, 6, 16), mat);
  body.position.y = 0.16 + 0.39 + 0.04;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.12, 20, 14), mat);
  head.position.y = 1.08 + 0.12;
  const person = new THREE.Group();   // standing: feet at y = 0, facing +z
  person.add(body, head);
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.22, 0.3, 40),
    new THREE.MeshBasicMaterial({ color: '#7fd4ff', transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide }));
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.01;
  const g = new THREE.Group();
  g.add(person, ring);
  g.visible = false;
  return { g, person, mat, ring };
}

/** Figures for every presence sensor of the plan. `levelGroup(id)` gives a floor's group. */
export function createPresence(config, levelGroup) {
  const figures = new Map();
  const beds = config.furniture.filter((f) => f.type === 'bed' && Array.isArray(f.pos));
  const partsOf = (room) => config.roomParts.filter((r) => r.id === room);
  // house3d: rooms with "showHuman": false never draw a figure (the sensor's LED still lights)
  const noHuman = new Set(config.rooms.filter((r) => r.showHuman === false).map((r) => r.id));
  const inRoom = (parts, x, z) => parts.find((r) => x >= r.x && x <= r.x + r.w && z >= r.z && z <= r.z + r.d);

  for (const cfg of config.lights.filter((l) => l.type === 'presence')) {
    const f = figure();
    levelGroup(cfg.level)?.add(f.g);
    figures.set(cfg.id, { cfg, ...f, state: null, level: 0, goal: 0, clock: 0, target: new THREE.Vector3(), lying: false });
  }

  // Where the figure goes for a sensor state; null hides it.
  function place(fig, s) {
    const { cfg } = fig;
    const parts = partsOf(cfg.room);
    if (s.inBed) {
      const bed = beds.filter((b) => inRoom(parts, b.pos[0], b.pos[1]))
        .sort((a, b) => Math.hypot(a.pos[0] - cfg.pos[0], a.pos[1] - cfg.pos[1]) - Math.hypot(b.pos[0] - cfg.pos[0], b.pos[1] - cfg.pos[1]))[0];
      if (bed) {
        fig.lying = true;
        fig.target.set(bed.pos[0], 0.5, bed.pos[1]); // on the mattress
        fig.yaw = THREE.MathUtils.degToRad(bed.rot || 0);
        return true;
      }
    }
    fig.lying = false;
    const a = THREE.MathUtils.degToRad(cfg.rot || 0);
    let x, z;
    if (Number.isFinite(s.distance) && s.distance > 0) {
      x = cfg.pos[0] + Math.sin(a) * s.distance;
      z = cfg.pos[1] + Math.cos(a) * s.distance;
    } else if (Array.isArray(cfg.spot)) {
      // house3d: a sensor without distance stands its figure where it watches ("spot": [x, z]),
      // so two sensors in one room (a shower and a toilet) do not share the room's centre
      [x, z] = cfg.spot;
    } else {
      const r = parts[0];
      x = r ? r.x + r.w / 2 : cfg.pos[0];
      z = r ? r.z + r.d / 2 : cfg.pos[1];
    }
    // keep it inside the room (the part it is nearest to), 0.3 m off the walls
    let best = null;
    for (const r of parts) {
      const cx = Math.min(Math.max(x, r.x + 0.3), r.x + r.w - 0.3);
      const cz = Math.min(Math.max(z, r.z + 0.3), r.z + r.d - 0.3);
      const d = Math.hypot(cx - x, cz - z);
      if (!best || d < best.d) best = { d, cx, cz };
    }
    if (best) { x = best.cx; z = best.cz; }
    fig.target.set(x, parts[0]?.floorY || 0, z); // house3d: a sunken room's floor
    fig.yaw = Math.atan2(cfg.pos[0] - x, cfg.pos[1] - z); // faces the sensor
    return true;
  }

  return {
    figures,
    /** s = { present, moving, distance (m), inBed } */
    set(id, s) {
      const fig = figures.get(id);
      if (!fig) return;
      fig.state = s;
      const show = !noHuman.has(fig.cfg.room) && Boolean(s && (s.present || s.inBed)) && place(fig, s);
      fig.goal = show ? 1 : 0;
      if (show && fig.level < 0.01) fig.g.position.copy(fig.target); // appear in place
    },
    /** Returns true while something moves. */
    update(dt) {
      let active = false;
      for (const fig of figures.values()) {
        const k = 1 - Math.exp(-dt * FADE);
        if (Math.abs(fig.goal - fig.level) > 0.003) { fig.level += (fig.goal - fig.level) * k; active = true; } else fig.level = fig.goal;
        fig.g.visible = fig.level > 0.01;
        if (!fig.g.visible) continue;
        fig.mat.opacity = 0.85 * fig.level;
        fig.ring.material.opacity = (fig.lying ? 0 : 0.55) * fig.level;
        const d = fig.target.clone().sub(fig.g.position);
        if (d.length() > 0.005) { fig.g.position.addScaledVector(d, 1 - Math.exp(-dt * 3)); active = true; }
        fig.g.rotation.y = fig.yaw || 0;
        fig.person.rotation.x = fig.lying ? -Math.PI / 2 : 0;
        // lying: feet at +z, head at -z (the headboard end), centred on the bed (the body is ~1.32 m)
        fig.person.position.set(0, fig.lying ? 0.18 : 0, fig.lying ? 0.66 : 0);
        if (fig.state?.moving && !fig.lying) {
          fig.clock += dt;
          fig.person.rotation.z = Math.sin(fig.clock * 3.2) * 0.06;
          fig.person.position.y = Math.abs(Math.sin(fig.clock * 3.2)) * 0.03;
          active = true;
        } else fig.person.rotation.z = 0;
      }
      return active;
    },
  };
}
