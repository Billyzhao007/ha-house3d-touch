"""Stage 1 of the photo pipeline: photos -> VGGT (pretrained, Meta) -> camera poses + a dense
point map, levelled and scaled to metres.

  python reconstruct.py <photo_dir> <out_dir> [--ceiling 2.6]

Writes <out_dir>/recon.npz:
  points  (S,H,W,3)  every pixel's 3D point, in a frame where y is UP, the floor is y=0, metres
  conf    (S,H,W)    VGGT's confidence per pixel
  cams    (S,3)      camera centres in that frame
  R       (S,3,3)    camera-to-world rotations, K (S,3,3) intrinsics at the model's resolution
  images  (S,H,W,3)  the model-resolution images (uint8), names (S,)
and <out_dir>/topdown.png, a plan view of the walls for a quick look.

Scale: VGGT's units are arbitrary. The floor and ceiling are found as the two big horizontal
planes, and their gap is set to the plan's ceiling height (default 2.6 m).
"""
import argparse, pathlib, sys
import numpy as np
import torch

ap = argparse.ArgumentParser()
ap.add_argument("photos"); ap.add_argument("out")
ap.add_argument("--ceiling", type=float, default=2.6)
ap.add_argument("--conf", type=float, default=2.0, help="min VGGT confidence for geometry fits")
a = ap.parse_args()
out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)

from vggt.models.vggt import VGGT
from vggt.utils.load_fn import load_and_preprocess_images
from vggt.utils.pose_enc import pose_encoding_to_extri_intri

paths = sorted(str(p) for p in pathlib.Path(a.photos).glob("*.jpg"))
print(f"{len(paths)} photos", flush=True)
dev = "cuda"
model = VGGT.from_pretrained("facebook/VGGT-1B").to(dev).eval()
imgs = load_and_preprocess_images(paths, mode="pad").to(dev)          # (S,3,518,518), whole photo kept
with torch.no_grad(), torch.autocast("cuda", dtype=torch.bfloat16):
    pred = model(imgs[None])
extr, intr = pose_encoding_to_extri_intri(pred["pose_enc"], imgs.shape[-2:])
P = pred["world_points"][0].float().cpu().numpy()                     # (S,H,W,3), frame of camera 0 (OpenCV: y down)
C = pred["world_points_conf"][0].float().cpu().numpy()
E = extr[0].float().cpu().numpy()                                      # (S,3,4) world->cam
K = intr[0].float().cpu().numpy()
S, H, W, _ = P.shape
Rwc = np.transpose(E[:, :, :3], (0, 2, 1))                            # cam->world rotation
cams = -np.einsum("sij,sj->si", Rwc, E[:, :, 3])                      # camera centres

# Padding pixels are not geometry: mask them out (they are pure white/black borders after padding).
im8 = (imgs.permute(0, 2, 3, 1).cpu().numpy() * 255).astype(np.uint8)
valid = (C > a.conf) & (im8.std(axis=-1) + np.abs(im8.astype(int) - 255).sum(-1) > 3)

# --- up direction: the phone is held roughly upright, so -y of the cameras is roughly up --------
up0 = -Rwc[:, :, 1].mean(0); up0 /= np.linalg.norm(up0)

def ransac_plane(pts, near_dir, iters=3000, tol=0.01, rng=np.random.default_rng(0)):
    best, best_n = None, 0
    for _ in range(iters):
        s = pts[rng.choice(len(pts), 3, replace=False)]
        n = np.cross(s[1] - s[0], s[2] - s[0]); ln = np.linalg.norm(n)
        if ln < 1e-9: continue
        n /= ln
        if abs(n @ near_dir) < 0.9: continue                           # only near-horizontal planes
        d = -n @ s[0]
        k = np.count_nonzero(np.abs(pts @ n + d) < tol)
        if k > best_n: best, best_n = (n, d), k
    return best, best_n

pts = P[valid]
pts = pts[np.random.default_rng(1).choice(len(pts), min(len(pts), 200000), replace=False)]
h = pts @ up0
span = np.percentile(h, 99) - np.percentile(h, 1)
tol = span * 0.008
floor_pts = pts[h < np.percentile(h, 25)]
ceil_pts = pts[h > np.percentile(h, 80)]
(nf, df), kf = ransac_plane(floor_pts, up0, tol=tol)
(nc, dc), kc = ransac_plane(ceil_pts, up0, tol=tol)
if nf @ up0 < 0: nf, df = -nf, -df
if nc @ up0 < 0: nc, dc = -nc, -dc
up = nf + nc; up /= np.linalg.norm(up)
gap = abs((-dc) - (-df))                                               # plane offsets along the (shared) normal
scale = a.ceiling / gap
print(f"floor inliers {kf}, ceiling inliers {kc}, floor-ceiling gap {gap:.4f} units -> scale {scale:.3f} m/unit", flush=True)

# --- a levelled frame: y up, floor at 0, x/z horizontal ----------------------------------------
x0 = np.cross(up, [0, 0, 1.0]); x0 /= np.linalg.norm(x0)
z0 = np.cross(x0, up)
Rlev = np.stack([x0, up, z0])                                          # rows: new axes
def to_level(v):
    q = (v @ Rlev.T) * scale
    q[..., 1] += df * scale                                            # floor plane: n.p + df = 0 -> height n.p + df
    return q
Pl = to_level(P); camsl = to_level(cams)
Rl = np.einsum("ij,sjk->sik", Rlev, Rwc)

# --- Manhattan yaw: wall points' horizontal directions cluster at 90 deg ---------------------
wall = valid & (Pl[..., 1] > 0.3) & (Pl[..., 1] < a.ceiling - 0.3)
wp = Pl[wall][:, [0, 2]]
# local normals from neighbouring pixels in each depth map
gx = np.zeros_like(Pl); gx[:, :, 1:-1] = Pl[:, :, 2:] - Pl[:, :, :-2]
gy = np.zeros_like(Pl); gy[:, 1:-1] = Pl[:, 2:] - Pl[:, :-2]
nrm = np.cross(gx, gy); nrm /= np.linalg.norm(nrm, axis=-1, keepdims=True) + 1e-9
nw = nrm[wall & (np.abs(nrm[..., 1]) < 0.2)][:, [0, 2]]
ang = np.mod(np.arctan2(nw[:, 1], nw[:, 0]), np.pi / 2)
hist, edges = np.histogram(ang, bins=180, range=(0, np.pi / 2))
yaw = edges[np.argmax(np.convolve(hist, np.ones(5) / 5, mode="same"))]
c, s = np.cos(-yaw), np.sin(-yaw)
Ryaw = np.array([[c, 0, -s], [0, 1, 0], [s, 0, c]])
Pl = Pl @ Ryaw.T; camsl = camsl @ Ryaw.T; Rl = np.einsum("ij,sjk->sik", Ryaw, Rl)
print(f"Manhattan yaw {np.degrees(yaw):.1f} deg; cameras at heights {np.round(camsl[:, 1], 2).tolist()}", flush=True)

np.savez_compressed(out / "recon.npz", points=Pl.astype(np.float32), conf=C.astype(np.float16), cams=camsl,
                    R=Rl, K=K, images=im8, valid=valid, names=np.array([pathlib.Path(p).stem for p in paths]))

# --- plan view ------------------------------------------------------------------------------
import cv2
wall = valid & (Pl[..., 1] > 0.3) & (Pl[..., 1] < a.ceiling - 0.3)
xy = Pl[wall][:, [0, 2]]
lo, hi = np.percentile(xy, 0.5, axis=0) - 0.5, np.percentile(xy, 99.5, axis=0) + 0.5
res = 0.02
Wd, Hd = (np.ceil((hi - lo) / res)).astype(int) + 1
grid = np.zeros((Hd, Wd), np.float32)
ij = ((xy - lo) / res).astype(int)
np.add.at(grid, (ij[:, 1], ij[:, 0]), 1)
img = (255 - np.clip(grid / np.percentile(grid[grid > 0], 95) * 255, 0, 255)).astype(np.uint8)
img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
for i, cpos in enumerate(camsl):
    p = tuple(((cpos[[0, 2]] - lo) / res).astype(int))
    cv2.circle(img, p, 6, (0, 0, 255), -1)
    fwd = Rl[i][:, 2][[0, 2]]; fwd = fwd / (np.linalg.norm(fwd) + 1e-9)
    cv2.line(img, p, tuple((np.array(p) + fwd * 25).astype(int)), (0, 0, 255), 2)
    cv2.putText(img, str(i + 1), (p[0] + 6, p[1] - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (200, 0, 0), 1)
cv2.putText(img, f"1 m = {int(1/res)} px", (10, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 120, 0), 2)
cv2.imwrite(str(out / "topdown.png"), img)
print("extent (m):", np.round(hi - lo - 1.0, 2).tolist(), "->", out / "topdown.png", flush=True)
