"""Stage 2 of the photo pipeline: find things in the photos and propose where they go on the plan.

  python place.py <recon_dir> <photo_dir> <plan.json> <room_id> [--out <file>]

1. OWLv2 (pretrained open-vocabulary detector, Google) finds lamps, the TV, sofas, switches,
   outlets, the thermostat... in every photo.
2. Each detection is lifted to 3D with the VGGT point map from reconstruct.py (front-most
   points inside the box), so it gets a position in metres.
3. The scan is lined up with the plan room: the high wall points (1.7-2.35 m, above furniture)
   are fitted to the room's outline over 4 rotations, a translation and a +-8 % scale.
4. Detections of the same thing seen in several photos are merged, then matched to the plan's
   items of the same kind (Hungarian). The result is a proposal: moves for matched items,
   additions for unmatched finds. Nothing is changed here; the editor shows it for review.
"""
import argparse, json, pathlib, math
import numpy as np
import cv2

ap = argparse.ArgumentParser()
ap.add_argument("recon"); ap.add_argument("photos"); ap.add_argument("plan"); ap.add_argument("room")
ap.add_argument("--out", default=None)
ap.add_argument("--debug", default=None, help="write an overlay PNG here")
a = ap.parse_args()
recon = pathlib.Path(a.recon)
R = np.load(recon / "recon.npz", allow_pickle=False)
P, valid, cams, names = R["points"], R["valid"], R["cams"], [str(n) for n in R["names"]]
S, H, W, _ = P.shape
plan = json.load(open(a.plan, encoding="utf-8"))

# ---------------------------------------------------------------- plan room outline ------------
parts = [r for r in plan["rooms"] if r["id"] == a.room or r.get("partOf") == a.room]
assert parts, f"room {a.room} not in plan"
RES = 0.02
x0 = min(r["rect"][0] for r in parts) - 1.0; z0 = min(r["rect"][1] for r in parts) - 1.0
x1 = max(r["rect"][0] + r["rect"][2] for r in parts) + 1.0; z1 = max(r["rect"][1] + r["rect"][3] for r in parts) + 1.0
gw, gh = int((x1 - x0) / RES) + 1, int((z1 - z0) / RES) + 1
mask = np.zeros((gh, gw), np.uint8)
for r in parts:
    x, z, w, d = r["rect"]
    mask[int((z - z0) / RES):int((z + d - z0) / RES), int((x - x0) / RES):int((x + w - x0) / RES)] = 1
edge = cv2.morphologyEx(mask, cv2.MORPH_GRADIENT, np.ones((3, 3), np.uint8)) > 0
# "open" boundaries (the kitchen side) are not walls
for o in plan.get("openings", []):
    if o.get("type") != "open":
        continue
    (ax, az), (bx, bz) = o["from"], o["to"]
    cv2.line(edge.view(np.uint8), (int((ax - x0) / RES), int((az - z0) / RES)), (int((bx - x0) / RES), int((bz - z0) / RES)), 0, 5)
dist = cv2.distanceTransform((~edge).astype(np.uint8), cv2.DIST_L2, 5) * RES   # metres to the nearest wall

def score(xz):
    ij = np.round((xz - [x0, z0]) / RES).astype(int)
    ok = (ij[:, 0] >= 0) & (ij[:, 0] < gw) & (ij[:, 1] >= 0) & (ij[:, 1] < gh)
    d = np.full(len(xz), 1.0); d[ok] = dist[ij[ok, 1], ij[ok, 0]]
    return float(np.mean(np.exp(-(d / 0.12) ** 2)))

# ---------------------------------------------------------------- alignment --------------------
# Wall points: vertical surfaces between 1.3 m (above sofas and tables) and the ceiling.
gx = np.zeros_like(P); gx[:, :, 1:-1] = P[:, :, 2:] - P[:, :, :-2]
gy = np.zeros_like(P); gy[:, 1:-1] = P[:, 2:] - P[:, :-2]
nrm = np.cross(gx, gy); nrm /= np.linalg.norm(nrm, axis=-1, keepdims=True) + 1e-9
hi = valid & (P[..., 1] > 1.3) & (P[..., 1] < 2.4) & (np.abs(nrm[..., 1]) < 0.25)
wp = P[hi][:, [0, 2]]
wp = wp[np.random.default_rng(0).choice(len(wp), min(len(wp), 6000), replace=False)]
cxz = cams[:, [0, 2]]
cen_plan = np.array([(x0 + x1) / 2, (z0 + z1) / 2])
med = np.median(wp, 0)
inner = cv2.erode(mask, np.ones((9, 9), np.uint8))           # cameras must stand inside the room

def fit(k, s, tx, tz, n=1):
    th = k * math.pi / 2
    Rk = np.array([[math.cos(th), -math.sin(th)], [math.sin(th), math.cos(th)]])
    q = (wp[::n] - med) @ Rk.T * s + cen_plan + [tx, tz]
    c = (cxz - med) @ Rk.T * s + cen_plan + [tx, tz]
    ij = np.round((c - [x0, z0]) / RES).astype(int)
    ok = (ij[:, 0] >= 0) & (ij[:, 0] < gw) & (ij[:, 1] >= 0) & (ij[:, 1] < gh)
    cin = np.zeros(len(c)); cin[ok] = inner[ij[ok, 1], ij[ok, 0]]
    return q, cin.mean()

def recall(q):
    occ = np.zeros((gh, gw), np.uint8)
    ij = np.round((q - [x0, z0]) / RES).astype(int)
    ok = (ij[:, 0] >= 0) & (ij[:, 0] < gw) & (ij[:, 1] >= 0) & (ij[:, 1] < gh)
    occ[ij[ok, 1], ij[ok, 0]] = 1
    occ = cv2.dilate(occ, np.ones((11, 11), np.uint8))
    return float(occ[edge].mean())

cands = []
for k in range(4):
    for s in (0.95, 1.0, 1.05):
        for tx in np.arange(-3.0, 3.01, 0.1):
            for tz in np.arange(-3.0, 3.01, 0.1):
                q, cin = fit(k, s, tx, tz, n=4)
                if cin < 0.8:
                    continue
                cands.append((score(q), (k, s, tx, tz)))
cands.sort(key=lambda c: -c[0])
best = (-1, None)
for _, (k, s, tx, tz) in cands[:60]:
    for dx in np.arange(-0.08, 0.081, 0.04):
        for dz in np.arange(-0.08, 0.081, 0.04):
            q, cin = fit(k, s, tx + dx, tz + dz)
            sc = score(q) * recall(q) * cin
            if sc > best[0]:
                best = (sc, (k, s, tx + dx, tz + dz))
k, s, tx, tz = best[1]
th = k * math.pi / 2
Rk = np.array([[math.cos(th), -math.sin(th)], [math.sin(th), math.cos(th)]])
q, cin = fit(k, s, tx, tz)
align = {"rot90": k, "scale": s, "t": [round(tx, 3), round(tz, 3)], "near_walls": round(score(q), 3),
         "outline_covered": round(recall(q), 3), "cameras_inside": round(cin, 3)}
print("alignment", align, flush=True)

def to_plan(xz):
    return (np.asarray(xz) - med) @ Rk.T * s + cen_plan + [tx, tz]

# ---------------------------------------------------------------- detection --------------------
import torch
from PIL import Image
from transformers import Owlv2Processor, Owlv2ForObjectDetection

QUERIES = {   # query -> (plan category, min score)
    "a floor lamp": ("floor", 0.25), "a torchiere lamp": ("floor", 0.25),
    "a white paper lantern hanging from the ceiling": ("pendant", 0.25),
    "a ceiling fan": ("ceilingFan", 0.25), "track lighting on the ceiling": ("spots", 0.2),
    "a television": ("tv", 0.3), "a sofa": ("sofa", 0.3), "a coffee table": ("coffeeTable", 0.25),
    "a light switch on a wall": ("switch", 0.2), "an electrical outlet on a wall": ("outlet", 0.2),
    "a thermostat on a wall": ("thermostat", 0.2), "a speaker on a stand": ("speaker", 0.25),
    "a bicycle": ("bicycle", 0.3),
}
texts = list(QUERIES)
dev = "cuda"
if not (recon / "detections.json").exists():
    proc = Owlv2Processor.from_pretrained("google/owlv2-base-patch16-ensemble")
    model = Owlv2ForObjectDetection.from_pretrained("google/owlv2-base-patch16-ensemble").to(dev).eval()

dets = []   # dict(cat, score, view, xyz)
cache = recon / "detections.json"
if cache.exists():
    dets = json.loads(cache.read_text())
    names_to_run = []
else:
    names_to_run = names
for v, name in enumerate(names_to_run):
    img = Image.open(pathlib.Path(a.photos) / f"{name}.jpg").convert("RGB")
    Wo, Ho = img.size
    inp = proc(text=[texts], images=img, return_tensors="pt").to(dev)
    with torch.no_grad():
        out = model(**inp)
    side = max(Wo, Ho)   # OWLv2 pads to a square: boxes are relative to that square
    try:
        res = proc.post_process_grounded_object_detection(outputs=out, target_sizes=torch.tensor([[side, side]]), threshold=0.15)[0]
    except Exception:
        res = proc.post_process_object_detection(outputs=out, target_sizes=torch.tensor([[side, side]]), threshold=0.15)[0]
    # original pixels -> the 518 padded frame VGGT saw
    if Wo >= Ho:
        nw, nh = 518, round(Ho * 518 / Wo / 14) * 14
    else:
        nh, nw = 518, round(Wo * 518 / Ho / 14) * 14
    sx, sy = nw / Wo, nh / Ho
    px, py = (518 - nw) // 2, (518 - nh) // 2
    for box, sc, lab in zip(res["boxes"].tolist(), res["scores"].tolist(), res["labels"].tolist()):
        q = texts[int(lab)]
        cat, thr = QUERIES[q]
        if sc < thr:
            continue
        bx0, by0, bx1, by1 = box
        u0, u1 = int(bx0 * sx + px), int(bx1 * sx + px)
        w0, w1 = int(by0 * sy + py), int(by1 * sy + py)
        cu, cw = (u0 + u1) // 2, (w0 + w1) // 2
        hu, hw = max(2, (u1 - u0) // 5), max(2, (w1 - w0) // 5)
        region = (slice(max(0, cw - hw), min(H, cw + hw + 1)), slice(max(0, cu - hu), min(W, cu + hu + 1)))
        pts = P[v][region][valid[v][region]]
        if len(pts) < 5:
            continue
        dcam = np.linalg.norm(pts - cams[v], axis=1)
        front = pts[dcam <= np.percentile(dcam, 40)]          # the object, not the wall behind it
        xyz = np.median(front, 0)
        dets.append({"cat": cat, "score": float(sc), "view": v, "xyz": xyz.tolist(), "box": [bx0, by0, bx1, by1]})
if names_to_run:
    cache.write_text(json.dumps(dets))
print(f"{len(dets)} detections", flush=True)

# ---------------------------------------------------------------- merge across views ----------
RADIUS = {"switch": 0.3, "outlet": 0.3, "thermostat": 0.3, "speaker": 0.4}
clusters = []
for d in sorted(dets, key=lambda d: -d["score"]):
    p = to_plan([d["xyz"][0], d["xyz"][2]])[0] if False else to_plan(np.array([[d["xyz"][0], d["xyz"][2]]]))[0]
    r = RADIUS.get(d["cat"], 0.6)
    for c in clusters:
        if c["cat"] == d["cat"] and np.linalg.norm(c["pos"] - p) < r:
            c["members"].append((p, d["xyz"][1], d["score"], d["view"]))
            c["pos"] = np.mean([m[0] for m in c["members"]], 0)
            break
    else:
        clusters.append({"cat": d["cat"], "pos": p, "members": [(p, d["xyz"][1], d["score"], d["view"])]})
found = []
for c in clusters:
    views = len({m[3] for m in c["members"]})
    sc = max(m[2] for m in c["members"])
    if views < 2 and sc < 0.4:
        continue                                               # seen once, weakly: drop
    found.append({"cat": c["cat"], "pos": [round(float(c["pos"][0]), 2), round(float(c["pos"][1]), 2)],
                  "height": round(float(np.median([m[1] for m in c["members"]])), 2), "views": views, "score": round(sc, 2)})
# One object found under two lamp names (a paper lantern on a long cord also looks like a floor
# lamp): keep the name seen in more photos.
FAMILY = {"floor": "lamp", "pendant": "lamp", "table": "lamp", "speaker": "small", "switch": "plate", "outlet": "plate", "thermostat": "plate"}
found.sort(key=lambda f: (-f["views"], -f["score"]))
kept = []
for f in found:
    fam = FAMILY.get(f["cat"])
    if fam and any(FAMILY.get(g["cat"]) == fam and g["cat"] != f["cat"] and np.hypot(g["pos"][0] - f["pos"][0], g["pos"][1] - f["pos"][1]) < 0.4 for g in kept):
        continue
    kept.append(f)
found = kept
print("found:", sorted((f["cat"], f["views"]) for f in found), flush=True)

# ---------------------------------------------------------------- match to the plan -----------
from scipy.optimize import linear_sum_assignment
room_ids = {a.room} | {r["id"] for r in parts}
items = []   # (key, cat, pos)
for l in plan.get("lights", []):
    if l.get("room") in room_ids:
        items.append(({"kind": "light", "id": l["id"], "name": l.get("name")}, l["type"], l["pos"]))
for c in plan.get("acs", []):
    if c.get("room") in room_ids:
        items.append(({"kind": "ac", "id": c["id"], "name": c.get("name")}, c.get("type", "ac"), c["pos"]))
inside = lambda p: any(r["rect"][0] - 0.3 <= p[0] <= r["rect"][0] + r["rect"][2] + 0.3 and
                       r["rect"][1] - 0.3 <= p[1] <= r["rect"][1] + r["rect"][3] + 0.3 for r in parts)
for i, f in enumerate(plan.get("furniture", [])):
    if inside(f["pos"]):
        items.append(({"kind": "furniture", "index": i, "name": f["type"]}, f["type"], f["pos"]))

moves, adds = [], []
for cat in sorted({f["cat"] for f in found}):
    fs = [f for f in found if f["cat"] == cat]
    its = [it for it in items if it[1] == cat]
    used = set()
    if its:
        cost = np.array([[np.linalg.norm(np.subtract(it[2], f["pos"])) for f in fs] for it in its])
        ri, ci = linear_sum_assignment(cost)
        for r_, c_ in zip(ri, ci):
            if cost[r_, c_] > 3.5:
                continue
            used.add(c_)
            if cost[r_, c_] > 0.25:
                moves.append({**its[r_][0], "cat": cat, "from": its[r_][2], "to": fs[c_]["pos"], "height": fs[c_]["height"],
                              "moved": round(float(cost[r_, c_]), 2), "views": fs[c_]["views"], "score": fs[c_]["score"]})
    for j, f in enumerate(fs):
        if j not in used and cat not in ("bicycle",):
            adds.append({"cat": cat, "pos": f["pos"], "height": f["height"], "views": f["views"], "score": f["score"]})

proposal = {"room": a.room, "alignment": align, "moves": moves, "adds": adds, "found": found}
out = pathlib.Path(a.out or recon / "proposal.json")
out.write_text(json.dumps(proposal, indent=1))
print(f"{len(moves)} moves, {len(adds)} additions -> {out}", flush=True)

# ---------------------------------------------------------------- debug overlay ---------------
if a.debug:
    SCALE = 2
    img = cv2.cvtColor((255 - mask * 40).astype(np.uint8), cv2.COLOR_GRAY2BGR)
    img[edge] = (90, 90, 90)
    for p in to_plan(wp[::4]):
        i, j = int((p[0] - x0) / RES), int((p[1] - z0) / RES)
        if 0 <= i < gw and 0 <= j < gh:
            img[j, i] = (230, 160, 60)
    img = cv2.resize(img, None, fx=SCALE, fy=SCALE, interpolation=cv2.INTER_NEAREST)
    P2 = lambda p: (int((p[0] - x0) / RES * SCALE), int((p[1] - z0) / RES * SCALE))
    for it in items:
        cv2.circle(img, P2(it[2]), 7, (160, 160, 160), 2)
    for m in moves:
        cv2.arrowedLine(img, P2(m["from"]), P2(m["to"]), (0, 140, 255), 2, tipLength=0.2)
    for f in found:
        cv2.circle(img, P2(f["pos"]), 6, (0, 0, 220), -1)
        cv2.putText(img, f'{f["cat"]} x{f["views"]}', (P2(f["pos"])[0] + 8, P2(f["pos"])[1] + 4), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 0, 160), 1)
    for c in cams:
        cv2.drawMarker(img, P2(to_plan(np.array([[c[0], c[2]]]))[0]), (0, 160, 0), cv2.MARKER_TRIANGLE_UP, 10, 2)
    cv2.imwrite(a.debug, img)
    print("debug ->", a.debug)
