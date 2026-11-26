"""Converts every HEIC/HEIF photo in a folder to JPEG (EXIF orientation applied), plus a
1024-px preview copy for quick looks. Usage: python heic2jpg.py <in_dir> <out_dir>"""
import sys, pathlib
from PIL import Image, ImageOps
import pillow_heif
pillow_heif.register_heif_opener()
src, dst = map(pathlib.Path, sys.argv[1:3])
(dst / "preview").mkdir(parents=True, exist_ok=True)
for p in sorted(src.iterdir()):
    if p.suffix.lower() not in (".heic", ".heif", ".jpg", ".jpeg", ".png"):
        continue
    im = ImageOps.exif_transpose(Image.open(p)).convert("RGB")
    im.save(dst / f"{p.stem}.jpg", quality=92)
    pv = im.copy(); pv.thumbnail((1024, 1024)); pv.save(dst / "preview" / f"{p.stem}.jpg", quality=85)
    print(p.name, im.size)
