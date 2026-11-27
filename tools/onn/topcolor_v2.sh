#!/system/bin/sh
# topcolor v2: the colour along the top of the TV *picture* -> a Home Assistant webhook, already smoothed.
# Runs ON the Onn (Android shell user, started over ADB). Only four numbers leave the box, never pixels.
# Deployed on the Onn as /data/local/tmp/topcolor.sh (MODE=cap until `probe` verifies raw frames). Model and tuning: house3d tools/tv_follow (tvf_sim.py mirrors the two awk programs below).
#
#   sh topcolor_v2.sh probe   check this box once: screenrecord raw frames (size, orientation, rate) vs screencap
#   sh topcolor_v2.sh once    print a few smoothed samples and exit
#   sh topcolor_v2.sh         loop: POST {r,g,b,dark} to http://$HA_HOST:$HA_PORT/api/webhook/$HOOK
#
# What changed from topcolor.sh (v1):
#  - letterbox aware: the picture's top/bottom edges are tracked with hysteresis (content showing up in a bar
#    grows the picture within 2 samples; a bar has to stay black for ~1 s of lit picture before it shrinks it),
#    and the colour is the lit-pixel mean of a soft band just inside the top edge (weight exp(-depth/BAND% of
#    the picture height), plus a little of the rest of the picture so a black band does not mean "dark").
#    v1 averaged the top BAND % of the whole frame, which sits on the black bar of a 2.39:1 film.
#  - ~5 samples/s from `screenrecord --output-format=raw-frames --size 64x36` (6912 bytes a frame); falls
#    back to a sparse screencap (36 rows, ~1 sample/s) when raw frames do not work.
#  - the smoothing happens here, in Oklab: ease-out toward the new colour (a cut's first command carries ~70 %
#    of the change, the next ones less), a deadband with hysteresis, calmer following while the picture keeps
#    jumping back and forth (cross-cutting, strobing), and a dark state that needs DARK_HOLD s of dark picture.
#  - commands are paced for a Tapo L530 (0.3-0.6 s a command; HA calls a restart-mode step script, newest wins):
#    >= 0.4 s apart for big changes, 0.6 s for normal ones, 1.2 s for small drifts, a keepalive every 30 s.
#    The webhook payload is unchanged ({r,g,b,dark}); r,g,b are what the lamp should show now (max channel >= 64
#    while following; < 64 only while easing into the warm 5 % dark state, which ends with one dark=1).
#
# HA's helpers still reach the script through /data/local/tmp/topcolor.conf: only INTERVAL=<seconds> and
# BAND=<percent> lines with plain numbers count, and the file is never sourced. BAND is now the depth of the
# soft band in % of the picture height; INTERVAL is the extra pause between fallback screencap samples.
HA_HOST=${HA_HOST:-homeassistant.local}  # your Home Assistant's IP if the box can't resolve .local
HA_PORT=${HA_PORT:-8123}
HOOK=${HOOK:-tv_top_color}
BAND=${BAND:-10}         # soft band depth, % of the picture height
INTERVAL=${INTERVAL:-0}  # fallback (screencap) only: extra seconds between samples
RATE=${RATE:-5}          # screenrecord samples per second
SEG=${SEG:-30}           # seconds per screenrecord run; the conf and the TV's power state are re-read in between
MODE=${MODE:-auto}       # auto | rec (screenrecord only) | cap (screencap only)
FLIP=${FLIP:-0}          # 1 if `probe` shows screenrecord frames arrive bottom row first
DIR=${TOPCOLOR_DIR:-/data/local/tmp}   # (override only for an off-device test)
F=$DIR/topcolor.raw
CONF=$DIR/topcolor.conf
EDGES=$DIR/topcolor.edges   # picture edges carried from one screenrecord run to the next
PIDF=$DIR/topcolor.pid
MAIN=$$                     # every helper loop stops once this shell is gone (even after a kill -9)

load_conf() {
  [ -f "$CONF" ] || return 0
  while IFS='=' read -r k v; do
    case "$k" in
      INTERVAL) case "$v" in ''|*[!0-9.]*) ;; *) INTERVAL=$v ;; esac ;;
      BAND) case "$v" in ''|*[!0-9]*) ;; *) [ "$v" -ge 1 ] && [ "$v" -le 100 ] && BAND=$v ;; esac ;;
    esac
  done < "$CONF"
}

# ---------------------------------------------------------------------------------------------------------
# SAMPLER: rows of pixels in, one line "S r g b lit top bottom" per sampled frame out.
#  mode=rec: od -w192 lines, one line = one row of 64 RGB pixels, 36 lines = one frame (raw-frames stream);
#            frames are decimated to ~RATE/s (frame rate measured per wall-clock second via srand()).
#  mode=cap: "F <fmt>" starts a frame, "R" starts a row, od lines of 16 RGBA/BGRA pixels follow (the first
#            pixel of each line counts), "E" ends the frame.
SAMPLER='
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v }
function frame(   r, it, ib, pic, inf, r0, r1, ph, L, w, sw, wn, sr, sg, sb, lit) {
  it = -1; ib = -1
  for (r = 0; r < H; r++) if (lf[r] >= 0.06) { if (it < 0) it = r; ib = r }
  if (it >= 0) {
    pic = 0; for (r = top; r <= bot; r++) pic += lf[r]; pic /= (bot - top + 1); inf = (pic >= 0.15)
    if (it > 0.35 * H) it = -1
    if (it >= 0 && it < top) { gt++; st = 0; ct = -1; if (gt >= G) { top = it; gt = 0 } }
    else if (it >= 0 && it > top + 1) {
      gt = 0
      if (inf) { st++; if (ct < 0 || it < ct) ct = it; if (st >= SH) { top = ct; st = 0; ct = -1 } }
    } else { gt = 0; st = 0; ct = -1 }
    if (ib < 0.65 * H) ib = -1
    if (ib >= 0 && ib > bot) { gb++; sb_ = 0; cb = -1; if (gb >= G) { bot = ib; gb = 0 } }
    else if (ib >= 0 && ib < bot - 1) {
      gb = 0
      if (inf) { sb_++; if (cb < 0 || ib > cb) cb = ib; if (sb_ >= SH) { bot = cb; sb_ = 0; cb = -1 } }
    } else { gb = 0; sb_ = 0; cb = -1 }
  }
  r0 = top + 1; r1 = bot - 1
  if (r1 < r0) { r0 = top; r1 = bot }
  ph = bot - top + 1; L = BAND / 100 * ph; if (L < 1) L = 1
  sw = 0; wn = 0; sr = 0; sg = 0; sb = 0
  for (r = r0; r <= r1; r++) {
    w = exp(-(r - r0) / L) + 0.03
    sw += w * wid[r]; wn += w * n[r]; sr += w * SR[r]; sg += w * SG[r]; sb += w * SB[r]
  }
  lit = sw > 0 ? wn / sw : 0
  if (wn > 0) printf "S %.3f %.3f %.3f %.5f %d %d\n", sr / wn, sg / wn, sb / wn, lit, top, bot
  else printf "S 0 0 0 0 %d %d\n", top, bot
  fflush()
  for (r = 0; r < H; r++) { n[r] = 0; SR[r] = 0; SG[r] = 0; SB[r] = 0; wid[r] = 0; lf[r] = 0 }
}
function addpx(row, r, g, b) {
  wid[row]++
  if (r + g + b > 36) { n[row]++; SR[row] += r; SG[row] += g; SB[row] += b }
}
BEGIN {
  top = 0; bot = H - 1; ct = -1; cb = -1
  if (ef != "" && (getline e < ef) > 0) {
    split(e, E, " "); if (E[1] == H && E[2] >= 0 && E[3] < H && E[2] < E[3]) { top = E[2] + 0; bot = E[3] + 0 }
  }
  if (ef != "") close(ef)
  skip = (skip_fixed > 0) ? skip_fixed : 5; last = -1000; fi = -1; sec = -1; cnt = 0; full = 0
}
END { if (ef != "") print H, top, bot > ef }
mode == "rec" {
  li = (NR - 1) % H
  if (li == 0) {
    fi++
    if (skip_fixed <= 0) {
      srand(); now = srand(); cnt++
      if (now != sec) {
        if (full && now == sec + 1 && cnt > 1) { skip = int((cnt - 1) / RATE + 0.5); if (skip < 1) skip = 1 }
        full = (sec >= 0); sec = now; cnt = 1
      }
    }
    take = (fi - last >= skip); if (take) last = fi
  }
  if (!take) next
  row = FLIP ? H - 1 - li : li
  for (k = 0; k < W; k++) addpx(row, $(3 * k + 1), $(3 * k + 2), $(3 * k + 3))
  lf[row] = n[row] / W
  if (li == H - 1) frame()
  next
}
mode == "cap" && $1 == "F" { fmt = $2; row = -1; next }
mode == "cap" && $1 == "R" { row++; next }
mode == "cap" && $1 == "E" { for (r = 0; r < H; r++) lf[r] = wid[r] > 0 ? n[r] / wid[r] : 0; frame(); next }
mode == "cap" && row >= 0 && row < H { if (fmt == 5) addpx(row, $3, $2, $1); else addpx(row, $1, $2, $3) }
'

# ---------------------------------------------------------------------------------------------------------
# FOLLOWER: "T" every TICK s (the clock), "S ..." samples, "Z" (TV asleep) in; "r g b dark" commands out.
FOLLOWER='
function s2l(c) { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ^ 2.4 }
function l2s(c) { if (c <= 0) return 0; if (c >= 1) return 255; return 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ^ (1 / 2.4) - 0.055) }
function cbrt(x) { return x > 0 ? exp(log(x) / 3) : x < 0 ? -exp(log(-x) / 3) : 0 }
function tolab(r, g, b,   l, m, s) {
  r = s2l(r); g = s2l(g); b = s2l(b)
  l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  QL = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
  QA = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
  QB = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
}
function torgb(L, A, B,   l, m, s) {
  l = L + 0.3963377774 * A + 0.2158037573 * B; l = l * l * l
  m = L - 0.1055613458 * A - 0.0638541728 * B; m = m * m * m
  s = L - 0.0894841775 * A - 1.2914855480 * B; s = s * s * s
  QR = l2s(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)
  QG = l2s(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)
  QB2 = l2s(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)
}
function dist(a1, a2, a3, b1, b2, b3) { return sqrt((a1 - b1) ^ 2 + (a2 - b2) ^ 2 + (a3 - b3) ^ 2) }
function mn(a, b) { return a < b ? a : b }
function sample(r, g, b, lit,   m, mx, d1, d2, d3, nd, a) {
  if (lit < DARK_LIT) {
    lsince = -1
    if (dsince < 0) dsince = now
    if (!dark && now - dsince >= DARK_HOLD - 1e-9) dark = 1
    return
  }
  dsince = -1
  if (dark) {
    if (lit >= LIGHT_LIT) {
      if (lsince < 0) lsince = now
      if (now - lsince >= LIGHT_HOLD - 1e-9) { dark = 0; sentdark = 0; lsince = -1 }
    } else lsince = -1
  }
  # target colour: saturation x SAT around grey, max channel >= FLOOR
  m = (r + g + b) / 3
  r = m + (r - m) * SAT; g = m + (g - m) * SAT; b = m + (b - m) * SAT
  r = r < 0 ? 0 : r > 255 ? 255 : r; g = g < 0 ? 0 : g > 255 ? 255 : g; b = b < 0 ? 0 : b > 255 ? 255 : b
  mx = r; if (g > mx) mx = g; if (b > mx) mx = b
  if (mx > 0 && mx < FLOOR) { r = r * FLOOR / mx; g = g * FLOOR / mx; b = b * FLOOR / mx }
  if (mx == 0) { r = FLOOR; g = FLOOR; b = FLOOR }
  tolab(r, g, b)
  if (havep) {
    d1 = QL - p1; d2 = QA - p2; d3 = QB - p3; nd = sqrt(d1 * d1 + d2 * d2 + d3 * d3)
    conf = nd < STABLE
    if (haved && d1 * e1 + d2 * e2 + d3 * e3 < 0) { a = mn(nd, sqrt(e1 * e1 + e2 * e2 + e3 * e3)); if (a > FLICK_MIN) R += a }
    e1 = d1; e2 = d2; e3 = d3; haved = 1
  }
  p1 = QL; p2 = QA; p3 = QB; havep = 1; t1 = QL; t2 = QA; t3 = QB; havet = 1
  if (!havem) { m1 = QL; m2 = QA; m3 = QB; havem = 1 }
  else {
    a = now - mt; if (a < 0.05) a = 0.05; if (a > 1) a = 1; a = 1 - exp(-a / TAU_M)
    m1 += (QL - m1) * a; m2 += (QA - m2) * a; m3 += (QB - m3) * a
  }
  mt = now
}
function send(r, g, b, d) { printf "%d %d %d %d\n", r, g, b, d; fflush(); lastt = now; nsent++ }
function tick(   g1, g2, g3, tau, dd, gap, e, a) {
  now += TICK
  R *= exp(-TICK / FLICK_TAU)
  flk = (R > FLICK_ON || (flk && R > FLICK_OFF))
  if (dark) { g1 = WL; g2 = WA; g3 = WB; tau = TAU_DARK }
  else if (!havet) return
  else if (flk) { g1 = m1; g2 = m2; g3 = m3; tau = TAU_FLICK }
  else { g1 = t1; g2 = t2; g3 = t3; tau = TAU_FAST }
  if (!havex) { x1 = g1; x2 = g2; x3 = g3; havex = 1 }
  dd = dist(g1, g2, g3, x1, x2, x3)
  if (dark || dd > DB_OUT) moving = 1
  else if (dd < DB_IN) moving = 0
  if (moving) { a = 1 - exp(-TICK / tau); x1 += (g1 - x1) * a; x2 += (g2 - x2) * a; x3 += (g3 - x3) * a }
  gap = now - lastt
  if (dark && dist(x1, x2, x3, WL, WA, WB) < 0.03) {
    if ((!sentdark && gap >= GAP_BIG) || gap >= KEEP) { sentdark = 1; s1 = x1; s2 = x2; s3 = x3; havel = 1; send(0, 0, 0, 1) }
    return
  }
  e = havel ? dist(x1, x2, x3, s1, s2, s3) : 99
  if ((gap >= GAP_CUT && e >= DE_CUT) || (gap >= GAP_BIG && e >= DE_BIG) || (gap >= GAP_SMALL && e >= DE_SMALL) || gap >= KEEP) {
    s1 = x1; s2 = x2; s3 = x3; havel = 1; sentdark = 0
    torgb(x1, x2, x3); send(int(QR), int(QG), int(QB2), 0)
  }
}
BEGIN {
  TICK = 0.1; SAT = 1.5; FLOOR = 64; DARKBRI = 13
  TAU_FAST = 0.08; TAU_FLICK = 2.0; TAU_DARK = 0.5; TAU_M = 3.0
  STABLE = 0.05; DB_OUT = 0.07; DB_IN = 0.015; FLICK_TAU = 4.0; FLICK_ON = 0.04; FLICK_OFF = 0.02; FLICK_MIN = 0.01
  DARK_LIT = 0.05; LIGHT_LIT = 0.08; DARK_HOLD = 1.2; LIGHT_HOLD = 0.3
  GAP_CUT = 0.4; DE_CUT = 0.10; GAP_BIG = 0.6; DE_BIG = 0.04; GAP_SMALL = 1.2; DE_SMALL = 0.02; KEEP = 30
  # warm 5 %: 2700 K-ish hue (255,169,87) at brightness 13/255
  tolab(13, 8.6156863, 4.4352941); WL = QL; WA = QA; WB = QB
  now = 0; lastt = -99; dsince = -1; lsince = -1
}
$1 == "T" { tick(); next }
$1 == "S" && NF >= 5 { sample($2, $3, $4, $5); next }
$1 == "Z" { dark = 1; dsince = now; x1 = WL; x2 = WA; x3 = WB; havex = 1; if (!sentdark) { sentdark = 1; s1 = WL; s2 = WA; s3 = WB; havel = 1; send(0, 0, 0, 1) } next }
'

send() {
  body="{\"r\":$1,\"g\":$2,\"b\":$3,\"dark\":$4}"
  printf 'POST /api/webhook/%s HTTP/1.1\r\nHost: %s:%s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s' \
    "$HOOK" "$HA_HOST" "$HA_PORT" ${#body} "$body" | toybox nc -w 2 "$HA_HOST" "$HA_PORT" >/dev/null 2>&1
}

awake() { dumpsys power 2>/dev/null | grep -q 'mWakefulness=Awake'; }

# raw RGB frames, 64x36, on stdout for up to $1 seconds
rec_frames() { screenrecord --output-format=raw-frames --size 64x36 --time-limit "$1" - 2>/dev/null; }

# one sparse screencap as sampler input: 36 rows across the frame, the middle half of each row
cap_frame() {
  screencap "$F" 2>/dev/null || return 1
  set -- $(od -An -tu4 -N12 "$F")
  w=$1; h=$2; fmt=$3
  size=$(stat -c %s "$F")
  hdr=$((size - w * h * 4))
  [ "$w" -gt 0 ] && [ "$hdr" -ge 12 ] || return 1
  echo "F $fmt"
  i=0
  while [ $i -lt 36 ]; do
    y=$(( (2 * i + 1) * h / 72 ))
    echo R
    od -An -tu1 -v -w64 -j $((hdr + (y * w + w / 4) * 4)) -N $((w * 2)) "$F"
    i=$((i + 1))
  done
  echo E
}

# sampler input -> "S ..." lines; $1 = rec | cap
sampler() {
  if [ "$1" = rec ]; then
    awk -v mode=rec -v W=64 -v H=36 -v G=2 -v SH=5 -v RATE="$RATE" -v BAND="$BAND" -v FLIP="$FLIP" -v ef="$EDGES" "$SAMPLER"
  else
    awk -v mode=cap -v H=36 -v G=2 -v SH=2 -v BAND="$BAND" -v ef="" "$SAMPLER"
  fi
}

# everything the follower hears except the clock: samples, and "Z" while the TV sleeps
capture_loop() {
  use=$MODE; fails=0; lastz=0
  while kill -0 "$MAIN" 2>/dev/null; do
    load_conf
    if ! awake; then echo Z; sleep 10; continue; fi
    if [ "$use" != cap ]; then
      t0=$(date +%s)
      rec_frames "$SEG" | od -An -tu1 -v -w192 | sampler rec
      # a run that ends within 3 s produced nothing useful: after 3 of those (auto) use screencap for a while
      if [ $(( $(date +%s) - t0 )) -lt 3 ]; then
        fails=$((fails + 1))
        if [ "$MODE" = auto ] && [ $fails -ge 3 ]; then use=cap; fails=0; fi
        sleep 1
      else
        fails=0
      fi
    else
      end=$(( $(date +%s) + 300 ))
      while [ "$(date +%s)" -lt "$end" ]; do
        cap_frame || sleep 1
        sleep "$INTERVAL"
        if [ $(( $(date +%s) - lastz )) -ge 10 ]; then lastz=$(date +%s); awake || break; load_conf; fi
      done | sampler cap
      [ "$MODE" = auto ] && use=auto   # try screenrecord again every 5 min
    fi
  done
}

ticker() { while kill -0 "$MAIN" 2>/dev/null; do echo T; sleep 0.1; done; }

# smoothed "r g b dark" lines -> the webhook (digits only, one POST each)
sender() {
  while read -r r g b d; do
    kill -0 "$MAIN" 2>/dev/null || exit 0
    case "$r$g$b$d" in ''|*[!0-9]*) continue ;; esac
    send "$r" "$g" "$b" "$d"
  done
}

if [ "$1" = probe ]; then
  echo "screenrecord raw-frames 64x36 for 2 s ..."
  screenrecord --output-format=raw-frames --size 64x36 --time-limit 2 "$F" 2>&1 | head -3
  sz=$(stat -c %s "$F" 2>/dev/null || echo 0)
  echo "bytes $sz = $((sz / 6912)) RGB frames (rest $((sz % 6912))) or $((sz / 9216)) RGBA frames (rest $((sz % 9216)))"
  if [ "$sz" -ge 6912 ]; then
    echo "row lit fraction, row 0 first (a letterboxed film: low rows at both ends; a top bar/menu: check which end):"
    od -An -tu1 -v -w192 -j $(( (sz / 6912 - 1) * 6912 )) -N 6912 "$F" | awk '{ n = 0; for (k = 0; k < 64; k++) if ($(3*k+1) + $(3*k+2) + $(3*k+3) > 36) n++; printf "%d:%.2f ", NR - 1, n / 64 } END { print "" }'
  fi
  echo "screencap, same rows:"
  cap_frame > "$F.txt" && awk '$1 == "R" { if (r >= 0) printf "%d:%.2f ", r, w ? n / w : 0; r++; n = 0; w = 0; next } $1 == "F" { r = -1; next } $1 == "E" { printf "%d:%.2f\n", r, w ? n / w : 0; next } { w++; if ($1 + $2 + $3 > 36) n++ }' "$F.txt"
  rec_frames 3 | od -An -tu1 -v -w192 | awk 'END { print NR / 36 " frames in 3 s through od" }'
  rm -f "$F" "$F.txt"; exit 0
fi

if [ "$1" = once ]; then
  load_conf
  { ticker & capture_loop; } | awk "$FOLLOWER" | head -5
  exit 0
fi

echo $$ > "$PIDF"
# started with setsid (the keeper does), so the process group is just this script and its helpers
trap 'trap - TERM INT HUP; kill 0 2>/dev/null; exit 0' TERM INT HUP
{ ticker & capture_loop; } | awk "$FOLLOWER" | sender &
wait   # (a trap only runs once a foreground command ends; `wait` returns at once on a signal)
