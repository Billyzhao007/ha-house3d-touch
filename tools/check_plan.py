"""Checks a House 3D floor plan for layout mistakes: furniture through walls or into each other, seats
that face nowhere, beds floating off the wall, blocked doors, windows on inner walls, unreachable rooms.

Usage:  python tools/check_plan.py web/public/plans/demo.json
Prints one line per violation and exits 1 if there are any (0 when the plan is clean).

Geometry it relies on (read from the app, keep in sync):
  * web/src/three/house.js: walls are centred on the room lines; exterior 0.20 m thick, interior 0.10 m.
    So the inner face of a wall is 0.10 m (exterior) or 0.05 m (interior) inside the room rectangle.
    "Clearance from the walls" below is measured from that inner face, not from the room line.
  * web/src/three/furniture.js: every piece is centred on `pos`, faces +z before `rot`, and three.js
    turns it with rotation.y = rot, so its front is (sin rot, cos rot) and its back is the -z side.
    footprint() gives [width, depth]; where the 3D model is bigger than footprint() the real extent is
    used (see BODY): the bed's headboard is width + 0.16 wide, a desk's chair reaches 0.72 m in front
    of the desk centre, an island's stools 0.79 m.
  * web/src/three/lights.js: device models (sizes in DEVICE_SIZE), also facing +z.
  * web/src/config.js normalize(): run with node on the plan, so plates come back snapped to their
    wall and resting devices (TV, soundbar, table lamp, speaker...) with the furniture they stand on.

Rules (the ones from the brief, plus a few that follow from the same code):
  1. Furniture lies inside its room with >= 0.06 m from every wall face. Wall-mounted pieces
     (WALL_MOUNTED) touch the wall behind them with their back (within 0.02 m, never through it).
     Floor-standing devices (washer, fridge, bike, floor lamp...) follow the same clearance rule.
  2. No two footprints overlap. Allowed: a rug under seating, tables and beds (RUG_OK); the chairs of
     a diningSet are part of that one item. A device may overlap only the furniture it stands on
     (config.js RESTING / surfaceUnder), and must sit fully on that top.
  3. Sofas and armchairs face a TV or a coffee table in their room (front within 30 deg of the
     direction to its centre). A bed's headboard (-z side) is against a wall (<= 0.15 m from its face,
     no door or open gap behind it). Desks, dressers, wardrobes, kitchens, TV stands, TVs face into the
     room (back to the nearest wall). Nothing but rugs within 0.7 m of a door's opening, on either
     side; a wide open passage (> 1.2 m) keeps at least a 0.9 m wide lane that clear.
  4. Every room is reachable through doors / open passages, there is an outside door, windows are on
     exterior walls only, every opening lies on a wall, and normalize() does not throw.
  Also: plates sit on a wall of their room and are not hidden behind tall furniture; a thermostat
  hangs on an exterior wall (inner walls are drawn only interiorWallHeight tall, 1.25 m); tall pieces
  do not stand in front of a window; scenes name existing devices; entity ids look like domain.object.

What this cannot check (judged on the rendered images instead): whether a room looks crowded or
empty, whether lamps light the right places, whether names are generic, and the exact outline of
organic models (plant leaves can spread past their 0.45 m footprint). Facing is measured between
centres, so a seat that faces the TV's end rather than its middle still passes within 30 deg.
"""
import json
import math
import pathlib
import re
import subprocess
import sys

EXT_HALF, INT_HALF = 0.10, 0.05   # half wall thickness (house.js EXT_T / INT_T)
CLEAR = 0.06                      # rule 1 clearance from a wall face
TOUCH = 0.02                      # a wall-mounted back may stand this far off the face
BED_WALL = 0.15                   # a headboard this close to a wall face is "against" it
DOOR_CLEAR = 0.7
LANE = 0.9                        # the lane a wide open passage must keep clear
FACING = 30.0                     # degrees
OVERLAP_EPS = 0.005               # penetration below this is touching, not overlapping

# rule 1 names tv, dresser, wardrobe, kitchen, bookshelf, sideboard; a TV stand, a vanity (its mirror is
# on its back) and a toilet (cistern) belong against a wall for the same reason.
WALL_MOUNTED = {'tv', 'tvStand', 'dresser', 'wardrobe', 'kitchen', 'bookshelf', 'sideboard', 'vanity', 'toilet'}
FACE_INTO_ROOM = WALL_MOUNTED | {'desk'}
SEATS = {'sofa', 'armchair'}
RUG_OK = {'sofa', 'armchair', 'coffeeTable', 'diningSet', 'desk', 'bed', 'nightstand', 'island'}

# Heights (m) of the tall parts, for "blocks a window" and "hides a wall switch".
HEIGHT = {'wardrobe': lambda f: f.get('height', 2.1), 'bookshelf': lambda f: f.get('height', 1.8),
          'kitchen': lambda f: 1.84 if f.get('upper', True) else 0.9, 'fridge': lambda f: 1.92,
          'tv': lambda f: 0.46 + 0.62 * (f.get('width') or 1.7) * 0.84 * 0.5625, 'vanity': lambda f: 1.88,
          'dresser': lambda f: 1.02, 'stairs': lambda f: 3.0, 'bed': lambda f: 1.02, 'plant': lambda f: f.get('height', 1.2)}


def body(f, extended=True):
    """Local outline of a furniture piece: (half width, z min, z max), +z = front.
    extended=False gives the plain top (no desk chair / island stools), for things standing on it."""
    w = f.get('width')
    t = f['type']
    sizes = {
        'rug': tuple(f.get('size') or [2, 1.4]), 'sofa': (w or 2.2, 0.95), 'armchair': (0.92, 0.88),
        'coffeeTable': (w or 1.1, 0.58), 'tv': (w or 1.7, 0.4), 'tvStand': (w or 1.5, 0.4),
        'sideboard': (w or 1.6, 0.42), 'diningSet': (w or 1.8, 1.9), 'island': (w or 2, 1.1),
        'kitchen': (w or 3, 0.62), 'fridge': (0.7, 0.68), 'bed': ((w or 1.6) + 0.16, 2.14),
        'nightstand': (0.46, 0.4), 'dresser': (w or 1.3, 0.45), 'plant': (0.45, 0.45), 'vanity': (w or 1, 0.5),
        'bathtub': (1.7, 0.78), 'toilet': (0.4, 0.66), 'desk': (w or 1.4, 0.65), 'wardrobe': (w or 1.6, 0.6),
        'bookshelf': (w or 1, 0.32), 'stairs': (w or 1, f.get('depth') or 2.8),
    }
    sw, sd = sizes.get(t, (0.6, 0.6))
    z0, z1 = -sd / 2, sd / 2
    if extended and t == 'desk':
        z1 = 0.72          # its chair (furniture.js: chair at z 0.5, 0.44 deep)
    if extended and t == 'island':
        z1 = 0.79          # its stools
    return sw / 2, z0, z1


def _mulberry32(seed):
    """kit.js rng(): the seeded random numbers the plant builder uses."""
    s = (seed & 0xFFFFFFFF) or 1

    def imul(a, b):
        return ((a & 0xFFFFFFFF) * (b & 0xFFFFFFFF)) & 0xFFFFFFFF

    def nxt():
        nonlocal s
        s = (s + 0x6D2B79F5) & 0xFFFFFFFF
        t = imul(s ^ (s >> 15), 1 | s)
        t = ((t + imul(t ^ (t >> 7), 61 | t)) & 0xFFFFFFFF) ^ t
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296
    return nxt


def plant_leaves(f):
    """World [x0, z0, x1, z1] box around a plant's leaves (furniture.js plant(), same seed), which
    spread past its 0.45 m footprint. Leaves sit 0.5 m up and higher, so they matter against walls."""
    height = f.get('height', 1.2)
    rand = _mulberry32(round(height * 1000))
    count = round(6 + height * 5)
    a0 = math.radians(f.get('rot', 0) or 0)
    xs, zs = [-0.17, 0.17], [-0.17, 0.17]     # the pot
    for i in range(count):
        t = i / (count - 1)
        spread = 0.28 * math.sin(math.pi * (0.25 + t * 0.7))
        a = rand() * math.pi * 2
        r = 0.13 + rand() * 0.1
        lx = math.cos(a) * spread * rand()
        lz = math.sin(a) * spread * rand()
        rand()                                   # scale.y
        wx = lx * math.cos(a0) + lz * math.sin(a0)
        wz = -lx * math.sin(a0) + lz * math.cos(a0)
        xs += [wx - r, wx + r]
        zs += [wz - r, wz + r]
    x, z = f['pos']
    return [x + min(xs), z + min(zs), x + max(xs), z + max(zs)]


# Devices: (width, depth) seen from above before rot, from the models in lights.js.
DEVICE_SIZE = {
    'floor': (0.38, 0.38), 'table': (0.25, 0.25), 'fan': (0.4, 0.4), 'floorFan': (0.4, 0.22),
    'speaker': (0.24, 0.24), 'washer': (0.6, 0.63), 'dryer': (0.6, 0.63), 'fridge': (0.7, 0.7),
    'bike': (0.62, 1.86), 'presence': (0.07, 0.03), 'soundbar': None, 'tv': None, 'appliance': None,
}
DEVICE_HEIGHT = {'fridge': 1.92, 'washer': 0.85, 'dryer': 0.85, 'bike': 1.1}   # floor lamps / fans are thin
ON_SURFACE_ONLY = {'table', 'tv', 'soundbar'}   # these must stand on furniture


def device_size(l):
    t = l['type']
    if t == 'tv':
        return ((l.get('length') or 1.25) + 0.03, 0.2 if l.get('surface') else 0.04)
    if t == 'soundbar':
        return ((l.get('length') or 1.2), 0.12)
    if t == 'appliance':
        s = l.get('length') or 0.4
        return (s, s)
    if t == 'speaker' and l.get('surface'):
        return (0.14, 0.13)
    return DEVICE_SIZE.get(t)


# ---------- geometry ----------

def front_of(rot):
    a = math.radians(rot or 0)
    return (math.sin(a), math.cos(a))


def polygon(pos, hw, z0, z1, rot):
    """World corners of a local box [-hw, hw] x [z0, z1] turned like three.js rotation.y = rot."""
    a = math.radians(rot or 0)
    c, s = math.cos(a), math.sin(a)
    out = []
    for lx, lz in ((-hw, z0), (hw, z0), (hw, z1), (-hw, z1)):
        out.append((pos[0] + lx * c + lz * s, pos[1] - lx * s + lz * c))
    return out


def rect_poly(x0, z0, x1, z1):
    return [(x0, z0), (x1, z0), (x1, z1), (x0, z1)]


def penetration(p, q):
    """Smallest overlap depth of two convex polygons along their edge normals (<= 0: apart)."""
    best = math.inf
    for poly in (p, q):
        for i in range(len(poly)):
            x1, z1 = poly[i]
            x2, z2 = poly[(i + 1) % len(poly)]
            nx, nz = z2 - z1, x1 - x2
            n = math.hypot(nx, nz) or 1
            nx, nz = nx / n, nz / n
            pa = [x * nx + z * nz for x, z in p]
            qa = [x * nx + z * nz for x, z in q]
            best = min(best, min(max(pa), max(qa)) - max(min(pa), min(qa)))
    return best


def angle_between(v, w):
    a = math.degrees(math.atan2(v[0], v[1]) - math.atan2(w[0], w[1]))
    return abs((a + 180) % 360 - 180)


def inside_rect(pt, r, eps=1e-6):
    return r['x'] - eps <= pt[0] <= r['x'] + r['w'] + eps and r['z'] - eps <= pt[1] <= r['z'] + r['d'] + eps


def poly_inside(poly, r, eps=1e-6):
    return all(inside_rect(p, r, eps) for p in poly)


# ---------- the building ----------

class Building:
    def __init__(self, cfg):
        self.parts = cfg['roomParts']
        self.rooms = {r['id']: r for r in cfg['rooms']}
        self.openings = cfg['openings']

    def room_at(self, pt):
        for p in self.parts:
            if p['x'] < pt[0] < p['x'] + p['w'] and p['z'] < pt[1] < p['z'] + p['d']:
                return p['id']
        return None

    def parts_of(self, room):
        return [p for p in self.parts if p['id'] == room]

    def walls(self, room):
        """Wall pieces around a room: dicts with axis ('x' = runs along x at z = c), c, a, b,
        inward normal n, half thickness (0 where there is no wall), kind and opening type."""
        out = []
        for p in self.parts_of(room):
            edges = [('x', p['z'], p['x'], p['x'] + p['w'], (0, 1)), ('x', p['z'] + p['d'], p['x'], p['x'] + p['w'], (0, -1)),
                     ('z', p['x'], p['z'], p['z'] + p['d'], (1, 0)), ('z', p['x'] + p['w'], p['z'], p['z'] + p['d'], (-1, 0))]
            for axis, c, a, b, n in edges:
                cuts = {a, b}
                for o in self.openings:
                    oa, ob = self._span(o, axis, c)
                    if oa is not None:
                        cuts.update(v for v in (oa, ob) if a < v < b)
                for q in self.parts:
                    if q is p:
                        continue
                    qa, qb = (q['x'], q['x'] + q['w']) if axis == 'x' else (q['z'], q['z'] + q['d'])
                    cuts.update(v for v in (qa, qb) if a < v < b)
                cuts = sorted(cuts)
                for s, e in zip(cuts, cuts[1:]):
                    if e - s < 1e-6:
                        continue
                    mid = (s + e) / 2
                    pt = (mid, c) if axis == 'x' else (c, mid)
                    outside = (pt[0] - n[0] * 0.03, pt[1] - n[1] * 0.03)
                    other = self.room_at(outside)
                    kind = 'exterior' if other is None else ('same' if other == room else 'interior')
                    opening = None
                    for o in self.openings:
                        oa, ob = self._span(o, axis, c)
                        if oa is not None and oa - 1e-6 <= mid <= ob + 1e-6:
                            opening = o['type']
                    half = 0 if kind == 'same' or opening == 'open' else (EXT_HALF if kind == 'exterior' else INT_HALF)
                    out.append({'axis': axis, 'c': c, 'a': s, 'b': e, 'n': n, 'half': half, 'kind': kind,
                                'opening': opening, 'other': other})
        return out

    @staticmethod
    def _span(o, axis, c):
        (x1, z1), (x2, z2) = o['from'], o['to']
        if axis == 'x' and abs(z1 - c) < 1e-6 and abs(z2 - c) < 1e-6:
            return min(x1, x2), max(x1, x2)
        if axis == 'z' and abs(x1 - c) < 1e-6 and abs(x2 - c) < 1e-6:
            return min(z1, z2), max(z1, z2)
        return None, None


def along(poly, w):
    vals = [p[0] if w['axis'] == 'x' else p[1] for p in poly]
    return min(vals), max(vals)


def gap_to(poly, w):
    """Distance from a wall line into the room of the polygon's nearest corner."""
    if w['axis'] == 'x':
        return min((p[1] - w['c']) * w['n'][1] for p in poly)
    return min((p[0] - w['c']) * w['n'][0] for p in poly)


def overlaps_along(poly, w, eps=1e-4):
    lo, hi = along(poly, w)
    return hi > w['a'] + eps and lo < w['b'] - eps


# ---------- the checks ----------

def run_normalize(plan_path):
    web = pathlib.Path(__file__).resolve().parent.parent / 'web'
    js = ("import { normalize } from './src/config.js'; import fs from 'fs';"
          "const raw = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));"
          "try { process.stdout.write(JSON.stringify(normalize(structuredClone(raw)))); }"
          "catch (e) { process.stdout.write(JSON.stringify({ __error: String(e && e.message || e) })); }")
    res = subprocess.run(['node', '--input-type=module', '-e', js, str(pathlib.Path(plan_path).resolve())],
                         cwd=web, capture_output=True, text=True, encoding='utf-8')
    if res.returncode != 0 or not res.stdout.strip():
        return {'__error': (res.stderr or 'node produced no output').strip().splitlines()[-1]}
    return json.loads(res.stdout)


def check(plan_path):
    raw = json.loads(pathlib.Path(plan_path).read_text(encoding='utf-8'))
    bad = []

    def say(msg):
        if msg not in bad:   # a wall cut in pieces by a window would repeat it
            bad.append(msg)

    cfg = run_normalize(plan_path)
    if '__error' in cfg:
        say(f"[4] normalize() throws: {cfg['__error']}")
        return bad, raw, None
    B = Building(cfg)
    levels = {l['id'] for l in cfg['levels']}
    if len(levels) > 1:
        say('[-] several floors: this checker handles one floor only')

    def label(f, i):
        return f"furniture #{i + 1} {f['type']} @{f['pos']}"

    # ----- furniture: room, walls (rule 1) -----
    items = []   # (label, kind, poly, room, record)
    for i, f in enumerate(raw.get('furniture', [])):
        hw, z0, z1 = body(f)
        poly = polygon(f['pos'], hw, z0, z1, f.get('rot', 0))
        room = B.room_at(f['pos'])
        lab = label(f, i)
        if room is None:
            say(f'[1] {lab}: its centre is in no room')
            continue
        items.append((lab, f['type'], poly, room, f))

    for lab, t, poly, room, f in items:
        parts = B.parts_of(room)
        if not any(poly_inside(poly, p) for p in parts) and len(parts) == 1:
            say(f'[1] {lab}: sticks out of {room}')
        front = front_of(f.get('rot', 0))
        wall_mounted = t in WALL_MOUNTED
        back_walls = []
        for w in B.walls(room):
            if w['kind'] == 'same' or not overlaps_along(poly, w):
                continue
            g = gap_to(poly, w)
            behind = front[0] * w['n'][0] + front[1] * w['n'][1] > math.cos(math.radians(1))
            if wall_mounted and behind:
                back_walls.append((w, g))
                continue
            need = w['half'] + CLEAR if w['half'] else CLEAR
            if g < need - 1e-6:
                where = f"{w['kind']} wall" if w['half'] else 'room edge (open)'
                say(f'[1] {lab}: {g - w["half"]:.3f} m from the {where} at {w["axis"] == "x" and "z" or "x"}={w["c"]} (needs {CLEAR})')
        if t == 'plant':
            leaves = rect_poly(*plant_leaves(f))
            for w in B.walls(room):
                if w['kind'] != 'same' and w['half'] and overlaps_along(leaves, w) and gap_to(leaves, w) < w['half'] + 0.02:
                    say(f'[1] {lab}: its leaves reach {w["half"] - gap_to(leaves, w):.2f} m into the {w["kind"]} wall at {w["c"]}')
        if wall_mounted:
            if abs(f.get('rot', 0)) % 90 > 1e-6:
                say(f'[1] {lab}: wall-mounted but not square to the walls (rot {f.get("rot")})')
            walls_behind = [(w, g) for w, g in back_walls if w['half'] > 0]
            if not walls_behind:
                say(f'[1] {lab}: wall-mounted but there is no wall behind it')
            else:
                for w, g in walls_behind:
                    if g < w['half'] - 1e-3:
                        say(f'[1] {lab}: its back goes {w["half"] - g:.3f} m into the wall at {w["c"]}')
                    elif g > w['half'] + TOUCH:
                        say(f'[1] {lab}: its back is {g - w["half"]:.3f} m off the wall at {w["c"]} (should touch)')
                    if w['opening'] in ('door', 'open'):
                        say(f'[1] {lab}: stands against a {w["opening"]} opening')

    # ----- furniture overlaps (rule 2) -----
    for i in range(len(items)):
        for j in range(i + 1, len(items)):
            la, ta, pa, _, _ = items[i]
            lb, tb, pb, _, _ = items[j]
            d = penetration(pa, pb)
            if d <= OVERLAP_EPS:
                continue
            if 'rug' in (ta, tb) and (tb if ta == 'rug' else ta) in RUG_OK:
                continue
            say(f'[2] {la} overlaps {lb} by {d:.3f} m')

    # ----- devices -----
    lights = cfg['lights']
    devices = []   # floor-standing: (label, type, poly, room, light)
    plates = []
    for l in lights:
        lab = f"light {l['id']} ({l['type']})"
        if not any(inside_rect(l['pos'], p, 0.001) for p in B.parts_of(l['room'])):
            say(f'[1] {lab}: pos {l["pos"]} is outside its room {l["room"]}')
        if l.get('plate'):
            plates.append((lab, l))
            continue
        size = device_size(l)
        if size is None:
            continue   # ceiling lamps, strips: nothing on the floor
        poly = polygon(l['pos'], size[0] / 2, -size[1] / 2, size[1] / 2, l.get('rot', 0))
        surface = l.get('surface')
        if l['type'] in ON_SURFACE_ONLY and not surface and l.get('ySnap') is not False:
            say(f'[2] {lab}: should stand on furniture but has nothing under it')
        if surface:
            # what it stands on: the pieces of that type whose top is under its pos (config.js surfaceUnder)
            under = [(lab2, f2) for lab2, t2, poly2, room2, f2 in items if t2 == surface['type']
                     and _point_in(polygon(f2['pos'], *body(f2, extended=False), f2.get('rot', 0)), l['pos'])]
            tops = [polygon(f2['pos'], *body(f2, extended=False), f2.get('rot', 0)) for _, f2 in under]
            if not any(all(_point_in(top, p) for p in poly) for top in tops):
                say(f'[2] {lab}: hangs over the edge of the {surface["type"]} it stands on')
            for lab2, t2, poly2, room2, f2 in items:
                if t2 == 'rug' or any(f2 is u for _, u in under):
                    continue
                d = penetration(poly, poly2)
                if d > OVERLAP_EPS:
                    say(f'[2] {lab} (on a {surface["type"]}) overlaps {lab2} by {d:.3f} m')
            continue
        if l['type'] == 'presence':
            continue   # on a wall or a shelf at its y: nothing on the floor
        devices.append((lab, l['type'], poly, l['room'], l))

    for lab, t, poly, room, l in devices:
        for w in B.walls(room):
            if w['kind'] == 'same' or not overlaps_along(poly, w):
                continue
            g = gap_to(poly, w)
            need = w['half'] + CLEAR if w['half'] else CLEAR
            if g < need - 1e-6:
                say(f'[1] {lab}: {g - w["half"]:.3f} m from the {w["kind"]} wall at {w["c"]} (needs {CLEAR})')
        for lab2, t2, poly2, room2, f2 in items:
            if t2 == 'rug':
                continue
            d = penetration(poly, poly2)
            if d > OVERLAP_EPS:
                say(f'[2] {lab} overlaps {lab2} by {d:.3f} m')
    for i in range(len(devices)):
        for j in range(i + 1, len(devices)):
            d = penetration(devices[i][2], devices[j][2])
            if d > OVERLAP_EPS:
                say(f'[2] {devices[i][0]} overlaps {devices[j][0]} by {d:.3f} m')

    # wall plates: on a wall of their room (normalize() snaps them only from within 0.6 m), not in a
    # door / window gap, not behind a tall piece standing against that wall
    tall = [(lab2, poly2, room2, HEIGHT[t2](f2) if t2 in HEIGHT else 0.9) for lab2, t2, poly2, room2, f2 in items
            if t2 in HEIGHT or t2 in WALL_MOUNTED]
    tall += [(lab2, poly2, room2, DEVICE_HEIGHT[t2]) for lab2, t2, poly2, room2, _ in devices if t2 in DEVICE_HEIGHT]
    for lab, l in plates:
        x, z = l['pos']
        on_wall = [w for w in B.walls(l['room']) if w['kind'] != 'same'
                   and w['a'] - 1e-6 <= (x if w['axis'] == 'x' else z) <= w['b'] + 1e-6
                   and abs((z if w['axis'] == 'x' else x) - w['c']) < 1e-3]
        if not on_wall:
            say(f'[1] {lab}: not on a wall of {l["room"]} (over 0.6 m from one, so it floats)')
            continue
        if any(w['opening'] for w in on_wall):
            say(f'[1] {lab}: sits in a {[w["opening"] for w in on_wall if w["opening"]][0]} gap')
            continue
        w = on_wall[0]
        pt = x if w['axis'] == 'x' else z
        for lab2, poly2, room2, h in tall:
            lo, hi = along(poly2, w)
            if room2 == l['room'] and h > l['y'] - 0.08 and lo < pt + 0.05 and hi > pt - 0.05                     and gap_to(poly2, w) < w['half'] + 0.15:
                say(f'[1] {lab}: hidden behind {lab2}')

    # ----- facing (rule 3) -----
    tvs = [(l['pos'], l['room']) for l in lights if l['type'] == 'tv']
    tvs += [(f['pos'], room) for _, t, _, room, f in items if t == 'tv']
    tables = [(f['pos'], room) for _, t, _, room, f in items if t == 'coffeeTable']
    for lab, t, poly, room, f in items:
        front = front_of(f.get('rot', 0))
        if t in SEATS:
            targets = [p for p, r in tvs + tables if r == room]
            if not targets:
                say(f'[3] {lab}: no TV or coffee table in {room} to face')
            elif min(angle_between(front, (p[0] - f['pos'][0], p[1] - f['pos'][1])) for p in targets) > FACING:
                best = min(angle_between(front, (p[0] - f['pos'][0], p[1] - f['pos'][1])) for p in targets)
                say(f'[3] {lab}: faces {best:.0f} deg away from the nearest TV / coffee table')
        if t == 'bed':
            ok = False
            for w in B.walls(room):
                if w['kind'] == 'same' or not overlaps_along(poly, w):
                    continue
                if front[0] * w['n'][0] + front[1] * w['n'][1] < math.cos(math.radians(5)):
                    continue
                g = gap_to(poly, w)
                if w['half'] and w['opening'] not in ('door', 'open') and g <= w['half'] + BED_WALL:
                    ok = True
                elif w['opening'] in ('door', 'open'):
                    say(f'[3] {lab}: a {w["opening"]} opening behind its headboard')
            if not ok:
                say(f'[3] {lab}: headboard (-z side) is not against a wall')
        if t in FACE_INTO_ROOM:
            # the wall nearest to its back edge must be behind it
            depth = -body(f, extended=False)[1]      # centre to back edge
            back = (f['pos'][0] - front[0] * depth, f['pos'][1] - front[1] * depth)
            nearest = None
            for w in B.walls(room):
                if w['kind'] == 'same' or w['half'] == 0:
                    continue
                pt = back[0] if w['axis'] == 'x' else back[1]
                if not (w['a'] - 0.05 <= pt <= w['b'] + 0.05):
                    continue
                d = abs((back[1] if w['axis'] == 'x' else back[0]) - w['c'])
                if nearest is None or d < nearest[0]:
                    nearest = (d, w)
            if nearest is None or angle_between(front, nearest[1]['n']) > FACING:
                say(f'[3] {lab}: does not face into the room (its back is not to the nearest wall)')
    sofas = [(f['pos'], room) for _, t, _, room, f in items if t == 'sofa']
    for l in lights:
        lab = f"light {l['id']} ({l['type']})"
        front = front_of(l.get('rot', 0))
        if l['type'] == 'tv':
            near = [p for p, r in sofas if r == l['room']]
            if near and min(angle_between(front, (p[0] - l['pos'][0], p[1] - l['pos'][1])) for p in near) > FACING:
                say(f'[3] {lab}: does not face the sofa')
            ahead = (l['pos'][0] + front[0] * 0.8, l['pos'][1] + front[1] * 0.8)
            if B.room_at(ahead) != l['room']:
                say(f'[3] {lab}: faces the wall')
        if l['type'] == 'speaker':
            near = [p for p, r in tvs if r == l['room']]
            if near and min(angle_between(front, (p[0] - l['pos'][0], p[1] - l['pos'][1])) for p in near) > 60:
                say(f'[3] {lab}: turned away from the TV')
        if l['type'] in ('presence', 'floorFan', 'fan', 'washer', 'dryer', 'fridge'):
            ahead = (l['pos'][0] + front[0] * 0.6, l['pos'][1] + front[1] * 0.6)
            if B.room_at(ahead) != l['room']:
                say(f'[3] {lab}: faces the wall')

    # ----- doors and passages (rule 3) -----
    blockers = [(lab, poly) for lab, t, poly, room, f in items if t != 'rug'] + [(lab, poly) for lab, t, poly, room, l in devices]
    for k, o in enumerate(cfg['openings']):
        if o['type'] not in ('door', 'open'):
            continue
        (x1, z1), (x2, z2) = o['from'], o['to']
        horizontal = abs(z1 - z2) < 1e-6
        a, b = (min(x1, x2), max(x1, x2)) if horizontal else (min(z1, z2), max(z1, z2))
        c = z1 if horizontal else x1
        for sgn in (-1, 1):
            probe = ((a + b) / 2, c + sgn * 0.03) if horizontal else (c + sgn * 0.03, (a + b) / 2)
            room = B.room_at(probe)
            if room is None:
                continue
            other = B.room_at(((a + b) / 2, c - sgn * 0.03) if horizontal else (c - sgn * 0.03, (a + b) / 2))
            half = 0 if o['type'] == 'open' else (INT_HALF if other else EXT_HALF)

            def zone(s, e):
                d0, d1 = c + sgn * half, c + sgn * (half + DOOR_CLEAR)
                lo, hi = min(d0, d1), max(d0, d1)
                return rect_poly(s, lo, e, hi) if horizontal else rect_poly(lo, s, hi, e)

            def hits(s, e):
                zp = zone(s, e)
                return [lab for lab, poly in blockers if penetration(zp, poly) > OVERLAP_EPS]

            name = f"{o['type']} #{k + 1} {o['from']}-{o['to']}"
            if o['type'] == 'door' or b - a <= 1.2:
                for lab in hits(a, b):
                    say(f'[3] {lab}: within {DOOR_CLEAR} m of {name} ({room} side)')
            else:
                s = a
                free = False
                while s + LANE <= b + 1e-6:
                    if not hits(s, s + LANE):
                        free = True
                        break
                    s += 0.05
                if not free:
                    say(f'[3] {name}: no {LANE} m wide lane is clear on the {room} side')

    # ----- rooms and openings (rule 4) -----
    parent = {r: r for r in B.rooms}

    def root(r):
        while parent[r] != r:
            r = parent[r]
        return r

    outside_door = False
    for k, o in enumerate(cfg['openings']):
        (x1, z1), (x2, z2) = o['from'], o['to']
        horizontal = abs(z1 - z2) < 1e-6
        a, b = (min(x1, x2), max(x1, x2)) if horizontal else (min(z1, z2), max(z1, z2))
        c = z1 if horizontal else x1
        name = f"{o['type']} #{k + 1} {o['from']}-{o['to']}"
        sides = []
        for t in [a + (b - a) * q for q in (0.02, 0.25, 0.5, 0.75, 0.98)]:
            s1 = B.room_at((t, c - 0.03) if horizontal else (c - 0.03, t))
            s2 = B.room_at((t, c + 0.03) if horizontal else (c + 0.03, t))
            sides.append((s1, s2))
        if any(s1 is None and s2 is None for s1, s2 in sides):
            say(f'[4] {name}: not on a wall of any room')
            continue
        if any(s1 == s2 for s1, s2 in sides):
            say(f'[4] {name}: runs through the middle of a room')
            continue
        if o['type'] == 'window':
            if any(s1 is not None and s2 is not None for s1, s2 in sides):
                say(f'[4] {name}: window on an interior wall')
            continue
        if len(set(sides)) > 1:
            say(f'[4] {name}: spans more than one pair of rooms')
        s1, s2 = sides[2]
        if s1 is None or s2 is None:
            if o['type'] == 'door':
                outside_door = True
            continue
        parent[root(s1)] = root(s2)
    groups = {}
    for r in B.rooms:
        groups.setdefault(root(r), []).append(r)
    if len(groups) > 1:
        say(f'[4] rooms not connected: {sorted(groups.values())}')
    if not outside_door:
        say('[4] no door to the outside')

    # windows: nothing tall in front of them
    for k, o in enumerate(cfg['openings']):
        if o['type'] != 'window':
            continue
        (x1, z1), (x2, z2) = o['from'], o['to']
        horizontal = abs(z1 - z2) < 1e-6
        a, b = (min(x1, x2), max(x1, x2)) if horizontal else (min(z1, z2), max(z1, z2))
        c = z1 if horizontal else x1
        cands = []
        for lab, t, poly, room, f in items:
            if t not in HEIGHT or t == 'plant':
                continue
            h = HEIGHT[t](f)
            if t == 'bed':
                fr = front_of(f.get('rot', 0))
                # only the headboard is tall; it is tall towards this wall if the bed's back is to it
                if not (abs(fr[1]) > 0.99 if horizontal else abs(fr[0]) > 0.99):
                    h = 0.55
            cands.append((lab, poly, h))
        cands += [(lab, poly, DEVICE_HEIGHT[t]) for lab, t, poly, room, l in devices if t in DEVICE_HEIGHT]
        cands += [(f"light {l['id']} (tv)", polygon(l['pos'], (l.get('length') or 1.25) / 2, -0.02, 0.02, l.get('rot', 0)),
                   l.get('y', 0.95) + (l.get('length') or 1.25) * 0.29) for l in lights if l['type'] == 'tv']
        for lab, poly, h in cands:
            if h <= o['sill'] + 0.1:
                continue
            lo, hi = (min(p[0] for p in poly), max(p[0] for p in poly)) if horizontal else (min(p[1] for p in poly), max(p[1] for p in poly))
            dist = min(abs((p[1] if horizontal else p[0]) - c) for p in poly)
            if hi > a + 0.02 and lo < b - 0.02 and dist < EXT_HALF + 0.35:
                say(f'[4] {lab}: {h:.2f} m tall, stands in front of window #{k + 1} (sill {o["sill"]})')

    # ----- climate units -----
    for a in cfg['acs']:
        lab = f"ac {a['id']} ({a['type']})"
        n = {'north': (0, 1), 'south': (0, -1), 'west': (1, 0), 'east': (-1, 0)}[a['wall']]
        on = [w for w in B.walls(a['room']) if w['n'] == n and w['a'] <= (a['pos'][0] if w['axis'] == 'x' else a['pos'][1]) <= w['b']
              and abs((a['pos'][1] if w['axis'] == 'x' else a['pos'][0]) - w['c']) < 1e-3]
        if not on:
            say(f'[1] {lab}: pos {a["pos"]} is not on the {a["wall"]} wall of {a["room"]}')
            continue
        w = on[0]
        if w['opening']:
            say(f'[1] {lab}: hangs in a {w["opening"]} gap')
        if w['kind'] != 'exterior' and a['y'] > cfg['interiorWallHeight']:
            say(f'[1] {lab}: at y {a["y"]} on an interior wall, which is drawn only {cfg["interiorWallHeight"]} m tall')

    # ----- references and links -----
    ids = {l['id'] for l in lights}
    acids = {a['id'] for a in cfg['acs']}
    for s in cfg['scenes']:
        for k in s['lights']:
            if k != '*' and k not in ids:
                say(f"[4] scene {s['id']}: unknown light {k}")
        for k in s['acs']:
            if k != '*' and k not in acids:
                say(f"[4] scene {s['id']}: unknown AC {k}")
    ent = re.compile(r'^[a-z_]+\.[a-z0-9_]+$')
    for d in lights + cfg['acs']:
        link = d.get('link')
        if link and (link.get('service') != 'homeassistant' or not ent.match(str(link.get('id', '')))):
            say(f"[4] {d['id']}: odd link {link}")
        for key in ('presence', 'moving', 'distance', 'inBed', 'follow', 'remote', 'volumeScript'):
            if key in d and not ent.match(str(d[key])):
                say(f"[4] {d['id']}: {key} is not an entity id: {d[key]}")
    return bad, raw, cfg


def _point_in(poly, p):
    """Point inside a convex polygon (or on its edge)."""
    sign = 0
    for i in range(len(poly)):
        x1, z1 = poly[i]
        x2, z2 = poly[(i + 1) % len(poly)]
        cr = (x2 - x1) * (p[1] - z1) - (z2 - z1) * (p[0] - x1)
        if abs(cr) < 1e-9:
            continue
        s = 1 if cr > 0 else -1
        if sign and s != sign:
            return False
        sign = s
    return True


def main():
    if len(sys.argv) != 2:
        print(__doc__.split('\n\n')[1])
        sys.exit(2)
    bad, raw, cfg = check(sys.argv[1])
    if cfg:
        kinds = {}
        for l in cfg['lights']:
            kinds[l['type']] = kinds.get(l['type'], 0) + 1
        print(f"{sys.argv[1]}: {len(cfg['rooms'])} rooms, {len(cfg['openings'])} openings, {len(raw.get('furniture', []))} furniture, "
              f"{len(cfg['lights'])} devices, {len(cfg['acs'])} climate, {len(cfg['scenes'])} scenes")
        print('  devices: ' + ', '.join(f'{k} {v}' for k, v in sorted(kinds.items())))
    for line in bad:
        print(line)
    print(f'{len(bad)} violation(s)')
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
