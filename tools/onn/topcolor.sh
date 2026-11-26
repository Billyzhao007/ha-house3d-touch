#!/system/bin/sh
# topcolor: the average colour of the top of the TV picture -> a Home Assistant webhook.
# Runs ON the Onn (Android shell user, started over ADB). Only three numbers leave the box,
# never pixels. About one sample a second: a 1080p screencap takes ~330 ms here, and the Tapo
# backlight needs 0.3-0.6 s per command anyway. DRM video (Netflix…) captures as black.
#
#   sh topcolor.sh once        print one sample and exit (testing)
#   sh topcolor.sh             loop: send to http://$HA_HOST:$HA_PORT/api/webhook/$HOOK on change
HA_HOST=${HA_HOST:-homeassistant.local}  # your Home Assistant's IP if the box can't resolve .local
HA_PORT=${HA_PORT:-8123}
HOOK=${HOOK:-tv_top_color}
BAND=${BAND:-15}         # top % of the picture
ROW_STEP=${ROW_STEP:-6}  # every Nth row of that band (od prints 4 pixels a line; awk takes 1 of them)
INTERVAL=${INTERVAL:-1}  # seconds between samples
DELTA=${DELTA:-10}       # send only when a channel moves this much (or every 30 s)
SAT=${SAT:-1.5}          # saturation boost: averages of real pictures come out greyish
F=/data/local/tmp/topcolor.raw
# Home Assistant's helpers (input_number.tv_colour_interval / _band) reach the script through this
# file: the "Onn topcolor keeper" automation writes it over ADB when they change. Read every loop;
# only INTERVAL=<seconds> and BAND=<percent> lines with plain numbers count (never sourced).
CONF=/data/local/tmp/topcolor.conf
load_conf() {
  [ -f "$CONF" ] || return 0
  while IFS='=' read -r k v; do
    case "$k" in
      INTERVAL) case "$v" in ''|*[!0-9.]*) ;; *) INTERVAL=$v ;; esac ;;
      BAND) case "$v" in ''|*[!0-9]*) ;; *) [ "$v" -ge 1 ] && [ "$v" -le 100 ] && BAND=$v ;; esac ;;
    esac
  done < "$CONF"
}

sample() {
  screencap "$F" 2>/dev/null || return 1
  set -- $(od -An -tu4 -N12 "$F")
  w=$1; h=$2; fmt=$3
  size=$(stat -c %s "$F")
  hdr=$((size - w * h * 4))
  [ "$w" -gt 0 ] && [ "$hdr" -ge 12 ] || return 1
  rows=$((h * BAND / 100))
  i=0
  while [ $i -lt $rows ]; do
    od -An -tu1 -v -j $((hdr + i * w * 4)) -N $((w * 4)) "$F"
    i=$((i + ROW_STEP))
  done | awk -v fmt="$fmt" -v sat="$SAT" '
    function c(v) { return v < 0 ? 0 : v > 255 ? 255 : v }
    { r = $1; g = $2; b = $3; if (fmt == 5) { t = r; r = b; b = t }   # 5 = BGRA
      if (r + g + b > 36) { R += r; G += g; B += b; n++ } ; all++ }       # black bars do not count
    END { if (n < all * 0.05 || n == 0) { print 0, 0, 0, 1; exit }
          r = R / n; g = G / n; b = B / n; m = (r + g + b) / 3          # boost saturation around the grey
          printf "%d %d %d 0\n", c(m + (r - m) * sat), c(m + (g - m) * sat), c(m + (b - m) * sat) }'
}

send() {
  body="{\"r\":$1,\"g\":$2,\"b\":$3,\"dark\":$4}"
  printf 'POST /api/webhook/%s HTTP/1.1\r\nHost: %s:%s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s' \
    "$HOOK" "$HA_HOST" "$HA_PORT" ${#body} "$body" | toybox nc -w 3 "$HA_HOST" "$HA_PORT" >/dev/null 2>&1
}

if [ "$1" = once ]; then
  load_conf
  t0=$(date +%s%N); s=$(sample); t1=$(date +%s%N)
  echo "rgb+dark: $s  ($(( (t1 - t0) / 1000000 )) ms)  interval ${INTERVAL}s band ${BAND}%"
  rm -f "$F"; exit 0
fi

awake() { dumpsys power 2>/dev/null | grep -q 'mWakefulness=Awake'; }

echo $$ > /data/local/tmp/topcolor.pid
last="-1 -1 -1 -1"; lastsend=0
while true; do
  load_conf
  # TV asleep: no captures (report dark once), check again in 10 s
  if ! awake; then
    [ "$last" != "0 0 0 1" ] && send 0 0 0 1 && last="0 0 0 1"
    sleep 10; continue
  fi
  s=$(sample)
  if [ -n "$s" ]; then
    set -- $s; set -- $1 $2 $3 $4 $last
    now=$(date +%s)
    d=$(( ($1 > $5 ? $1 - $5 : $5 - $1) + 0 )); dg=$(( $2 > $6 ? $2 - $6 : $6 - $2 )); db=$(( $3 > $7 ? $3 - $7 : $7 - $3 ))
    [ $dg -gt $d ] && d=$dg; [ $db -gt $d ] && d=$db
    if [ $d -ge "$DELTA" ] || [ "$4" != "$8" ] || [ $((now - lastsend)) -ge 30 ]; then
      send $1 $2 $3 $4 && { last="$1 $2 $3 $4"; lastsend=$now; }
    fi
  fi
  sleep "$INTERVAL"
done
