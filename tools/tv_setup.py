"""House 3D TV setup: the "TV colour watcher" (a lamp follows the top of the TV picture) and the TV sheet's
remote and volume, for any number of Android TV / Google TV boxes. One file, Python 3.8+ stdlib only.

  export HASS_URL=http://homeassistant.local:8123 HASS_TOKEN=<long-lived access token>
  python3 tools/tv_setup.py add                          # asks, TV by TV; prints the plan of changes (dry run)
  python3 tools/tv_setup.py add --config tvs.yaml        # or .json, or every answer as flags (see add --help)
  python3 tools/tv_setup.py add ... --apply              # makes the changes (asks first on a terminal)
  python3 tools/tv_setup.py list                         # TVs set up (marker in the automations' descriptions)
  python3 tools/tv_setup.py remove <slug> [--apply]      # deletes what `add` made and stops the watcher

Inside a Home Assistant add-on (Terminal & SSH, Studio Code Server...), use HASS_URL=http://supervisor/core and
the add-on's supervisor token as HASS_TOKEN. The TV needs ADB over the network; `adb` comes from PATH or --adb.
Without adb (or with --skip-adb) the TV-side steps are skipped and the rest still runs.

`add`, per TV, in this order (each one printed first; --dry-run, the default, stops after printing):
  1. ADB: connect, read ro.product.model.
  2. Stop a watcher already running (the keeper restarts it with this setup), push the TV script (default
     tools/onn/topcolor_v2.sh, --script for another, e.g. v1 tools/onn/topcolor.sh) to /data/local/tmp/,
     run its `probe` while the screen is awake (v2), and test `sh <script> once`.
  3. Helpers: input_boolean.<slug>_backlight_follows, input_number.<slug>_colour_interval (0-10 s),
     input_number.<slug>_colour_band (5-50 %), input_select.<slug>_backlight_target (colour lights; the
     configured lamp selected: swap it in the dashboard) and input_select.<slug>_colour_fade (100 / 250 / 500 ms, default 250).
  4. A random webhook id (kept on re-runs).
  5. Automations "<name>: backlight follows the picture" (webhook -> the light in the target helper, read
     for every colour; mode restart; see follow_actions for the routing: its script.lamp_step_<lamp> if any,
     script.light_soft_fade_step for an IKEA KAJPLATS, else light.turn_on with the fade; a KAJPLATS gets a
     guarded 0.4 s fade through its step script and never a native transition from light.turn_on, other step
     scripts get transition 0) and "<name>: colour watcher keeper" (androidtv.adb_command: writes the helpers
     to /data/local/tmp/topcolor.conf and starts the script if its pid is dead, only while the TV is on;
     mode queued).
  6. script.<slug>_volume_step (field `steps`, any sign; |steps| presses through the chosen route).
  7. The dashboard plan (lovelace "house3d-data", key house3d_plan): on the TV item `remote`, `volumeScript`
     and `tvColour: {interval, band, light}`; on the lamp item `follow`. Re-read just before writing, only
     these fields change, aborts if the plan changed in between; the old plan is kept as house3d_plan_prev.
  8. Trigger the keeper (its conditions apply: the watcher starts now if the TV is on, else when it is).
Settings go to tools/tv_setup.<slug>.json (no secrets except the webhook id).

Volume routes (--volume):
  tv        the TV media_player's volume_up / volume_down
  soundbar  the soundbar media_player: volume_set from its level when HA knows it, else volume_up / down
  adb-cec   `input keyevent 24/25` on the TV over ADB (androidtv.adb_command); HDMI-CEC passes it to a soundbar / AVR
  remote    remote.send_command VOLUME_UP / VOLUME_DOWN (Android TV Remote)

v2 capture (MODE / FLIP in the keeper's start command): the 5-samples/s path reads `screenrecord` raw frames,
whose format and orientation differ per device, so `add` runs `sh topcolor_v2.sh probe` while the screen is
awake. Only frames that verify (64x36 RGB, arriving, and matching a screencap's row profile, which needs a
picture with dark rows at one end: a letterboxed film, a menu bar) give MODE=auto with the right FLIP;
otherwise MODE=cap (screencap, ~1 sample/s) and `add` prints how to switch later (--mode / --flip).

The TV script contract (topcolor.sh and its successors): `sh <script> once` prints one sample; the loop
reads HA_HOST, HA_PORT and HOOK from the environment, writes its pid to /data/local/tmp/topcolor.pid,
re-reads INTERVAL=/BAND= lines from /data/local/tmp/topcolor.conf and POSTs {r,g,b,dark} to the webhook.
"""
import argparse, base64, datetime, json, os, pathlib, re, secrets, shutil, socket, ssl, struct, subprocess, sys
import tempfile, time, urllib.error, urllib.parse, urllib.request

try:
    sys.stdout.reconfigure(errors="replace")
except Exception:
    pass

HERE = pathlib.Path(globals().get("__file__") or "tv_setup.py").resolve().parent
DEFAULT_SCRIPT = HERE / "onn" / "topcolor_v2.sh"
TV_DIR = "/data/local/tmp"
PID = TV_DIR + "/topcolor.pid"
CONF = TV_DIR + "/topcolor.conf"
PLAN_STORE = "house3d-data"
KAJ_FADE = 0.25  # s: the shortest fade a KAJPLATS step gets (an instant change overshoots its brightness)
ROUTES = {
    "tv": "the TV media_player's volume_up / volume_down",
    "soundbar": "the soundbar media_player (volume_set from its level when known, else volume_up / down)",
    "adb-cec": "`input keyevent 24/25` on the TV over ADB; HDMI-CEC passes it to the soundbar / AVR",
    "remote": "remote.send_command VOLUME_UP / VOLUME_DOWN through the remote entity",
}
DARK = {"kelvin": 2700, "brightness": 13}  # a dark picture: a dim warm glow instead of black
TV_ON_STATES = ["on", "idle", "playing", "paused"]


def marker(slug):
    return f"[house3d-tv:{slug}]"


MARKER_RE = re.compile(r"\[house3d-tv:([a-z0-9_]+)\]")


def names(slug):
    return {
        "follows": f"input_boolean.{slug}_backlight_follows",
        "interval": f"input_number.{slug}_colour_interval",
        "band": f"input_number.{slug}_colour_band",
        "target": f"input_select.{slug}_backlight_target",
        "fade": f"input_select.{slug}_colour_fade",
        "follow_id": f"house3d_tv_{slug}_follow",
        "keeper_id": f"house3d_tv_{slug}_keeper",
        "volume": f"{slug}_volume_step",  # script object id
    }


def settings_path(slug, state_dir=None):
    return pathlib.Path(state_dir or HERE) / f"tv_setup.{slug}.json"


# ---------------------------------------------------------------------------------------------------------
# Home Assistant: REST config APIs + a minimal websocket client
class WS:
    def __init__(self, url, token):
        u = urllib.parse.urlparse(url)
        port = u.port or (443 if u.scheme == "https" else 80)
        path = u.path.rstrip("/")
        # through the Supervisor's proxy (http://supervisor/core) the socket is /core/websocket
        path = path + "/websocket" if path.endswith("/core") else path + "/api/websocket"
        s = socket.create_connection((u.hostname, port), timeout=60)
        if u.scheme == "https":
            s = ssl.create_default_context().wrap_socket(s, server_hostname=u.hostname)
        self.s = s
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall((f"GET {path} HTTP/1.1\r\nHost: {u.hostname}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        hdr = b""
        while b"\r\n\r\n" not in hdr:
            c = self.s.recv(1)
            if not c:
                raise SystemExit(f"Home Assistant closed the websocket at {path}")
            hdr += c
        first = hdr.split(b"\r\n")[0].decode(errors="replace")
        if " 101 " not in first:
            raise SystemExit(f"No websocket at {url} {path} ({first})")
        self.buf, self.id = b"", 0
        self.recv()  # auth_required
        self.send({"type": "auth", "access_token": token})
        r = self.recv()
        if r.get("type") != "auth_ok":
            raise SystemExit(f"Home Assistant refused the token: {r.get('message') or r}")

    def send(self, obj):
        p = json.dumps(obj).encode()
        n = len(p)
        h = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n) if n < 65536
                             else bytes([0x80 | 127]) + struct.pack(">Q", n))
        m = os.urandom(4)
        self.s.sendall(h + m + bytes(b ^ m[i % 4] for i, b in enumerate(p)))

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.s.recv(65536)
            if not chunk:
                raise ConnectionError("websocket closed")
            self.buf += chunk
        d, self.buf = self.buf[:n], self.buf[n:]
        return d

    def recv(self):
        data = b""
        while True:
            b0, b1 = self._read(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            data += self._read(n)
            if b0 & 0x80:
                if b0 & 0x0F == 0x8:
                    raise ConnectionError("websocket closed")
                if b0 & 0x0F in (0x9, 0xA):  # ping / pong
                    data = b""
                    continue
                return json.loads(data)

    def call(self, msg):
        """The result, or RuntimeError with HA's error."""
        self.id += 1
        self.send(dict(msg, id=self.id))
        while True:
            r = self.recv()
            if r.get("id") == self.id and r.get("type") == "result":
                if not r.get("success"):
                    e = r.get("error") or {}
                    raise RuntimeError(f"{msg.get('type')}: {e.get('code')}: {e.get('message')}")
                return r.get("result")


class HA:
    def __init__(self, url, token):
        self.url, self.token = url.rstrip("/"), token
        self._ws = None
        self._states = self._registry = None

    @property
    def ws(self):
        if self._ws is None:
            self._ws = WS(self.url, self.token)
        return self._ws

    def rest(self, method, path, body=None):
        req = urllib.request.Request(self.url + path, method=method,
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers={"Authorization": "Bearer " + self.token, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                t = r.read().decode()
                return json.loads(t) if t.strip() else None
        except urllib.error.HTTPError as e:
            if e.code == 404 and method == "GET":
                return None
            raise RuntimeError(f"{method} {path}: HTTP {e.code} {e.read().decode(errors='replace')[:300]}")

    # reads
    def states(self, fresh=False):
        if self._states is None or fresh:
            self._states = {s["entity_id"]: s for s in self.ws.call({"type": "get_states"})}
        return self._states

    def registry(self, fresh=False):
        if self._registry is None or fresh:
            self._registry = {e["entity_id"]: e for e in self.ws.call({"type": "config/entity_registry/list"})}
        return self._registry

    def device_of(self, eid):
        return (self.registry().get(eid) or {}).get("device_id") if eid else None

    def platform_of(self, eid):
        return (self.registry().get(eid) or {}).get("platform")

    def entity_for(self, platform, unique_id):
        for e in self.registry(fresh=True).values():
            if e.get("platform") == platform and e.get("unique_id") == unique_id:
                return e["entity_id"]
        return None

    def automation(self, aid):
        return self.rest("GET", f"/api/config/automation/config/{aid}")

    def script(self, oid):
        return self.rest("GET", f"/api/config/script/config/{oid}")

    def automation_configs(self):
        """{entity_id: config} of every automation (descriptions included)."""
        out = {}
        for eid in sorted(e for e in self.states() if e.startswith("automation.")):
            try:
                out[eid] = (self.ws.call({"type": "automation/config", "entity_id": eid}) or {}).get("config") or {}
            except RuntimeError:
                pass
        return out

    def plan_cfg(self):
        try:
            return self.ws.call({"type": "lovelace/config", "url_path": PLAN_STORE})
        except RuntimeError:
            return None

    def service(self, domain, service, data=None, target=None):
        msg = {"type": "call_service", "domain": domain, "service": service, "service_data": data or {}}
        if target:
            msg["target"] = target
        return self.ws.call(msg)

    def ha_host_guess(self):
        """(host, port) the TV can POST to."""
        port = 8123
        try:
            iu = (self.ws.call({"type": "get_config"}) or {}).get("internal_url")
        except RuntimeError:
            iu = None
        if iu:
            u = urllib.parse.urlparse(iu)
            if u.hostname and not u.hostname.endswith(".local"):
                return u.hostname, u.port or (443 if u.scheme == "https" else 80)
        u = urllib.parse.urlparse(self.url)
        if u.hostname and u.hostname not in ("supervisor", "localhost", "homeassistant") and not u.hostname.startswith("127."):
            return u.hostname, u.port or port
        try:  # the default network adapter's IPv4 (works inside an add-on too)
            ads = (self.ws.call({"type": "network"}) or {}).get("adapters") or []
            for a in sorted(ads, key=lambda a: (not a.get("default"), not a.get("enabled"))):
                for ip in a.get("ipv4") or []:
                    if ip.get("address"):
                        return ip["address"], port
        except RuntimeError:
            pass
        return None, port


# ---------------------------------------------------------------------------------------------------------
# ADB (the system adb, or --adb)
class ADB:
    def __init__(self, exe, serial):
        self.exe, self.serial = exe, serial

    def run(self, *args, timeout=30, check=True):
        try:
            p = subprocess.run([self.exe, *args], capture_output=True, text=True, timeout=timeout, encoding="utf-8", errors="replace")
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"adb {' '.join(args)}: timed out after {timeout} s")
        out = (p.stdout + p.stderr).strip()
        if check and p.returncode != 0:
            raise RuntimeError(f"adb {' '.join(args)}: {out[:300]}")
        return out

    def connect(self):
        out = self.run("connect", self.serial, timeout=20, check=False)
        if "connected" not in out or "cannot" in out or "failed" in out:
            raise RuntimeError(f"adb connect {self.serial}: {out}. Turn on network debugging on the TV "
                               "(Developer options) and accept the prompt on the TV the first time.")
        return out

    def shell(self, cmd, timeout=30, check=True):
        return self.run("-s", self.serial, "shell", cmd, timeout=timeout, check=check)

    def push(self, local, remote):
        return self.run("-s", self.serial, "push", str(local), remote, timeout=60)


def find_adb(path):
    exe = path or shutil.which("adb")
    if not exe or not (shutil.which(exe) or pathlib.Path(exe).exists()):
        return None
    return exe


def stop_cmd(script_remote=None, delete=False):
    """Shell (on the TV) that stops a running watcher: its whole process group (setsid), then the pid."""
    s = (f"p=$(cat {PID} 2>/dev/null); if [ -n \"$p\" ] && kill -0 \"$p\" 2>/dev/null; then "
         f"kill -- -$p 2>/dev/null; kill $p 2>/dev/null; echo stopped $p; else echo not running; fi; rm -f {PID}")
    if delete:
        s += f"; rm -f {CONF} {TV_DIR}/topcolor.raw {TV_DIR}/topcolor.edges" + (f" {script_remote}" if script_remote else "")
    return s


# ---------------------------------------------------------------------------------------------------------
# what `add` writes
def tv_on_template(tv):
    t = f"states('{tv['media_player']}') not in ['off', 'standby', 'unavailable', 'unknown']"
    if tv.get("remote"):
        t += f" or is_state('{tv['remote']}', 'on')"
    return "{{ " + t + " }}"


def probe_capable(script):
    """True for topcolor_v2.sh and successors (`probe`, MODE / FLIP); False for v1 topcolor.sh."""
    p = pathlib.Path(script)
    try:
        return '"$1" = probe' in p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return p.name != "topcolor.sh"


def capture_env(tv):
    """MODE= FLIP= for a v2 script (auto = 5/s screenrecord raw frames, falling back to screencap; cap = screencap only)."""
    if not probe_capable(tv["script"]):
        return ""
    return f"MODE={tv.get('mode') or 'cap'} FLIP={int(tv.get('flip') or 0)} "


def parse_probe(out):
    """`sh topcolor_v2.sh probe` output -> (mode, flip, why). Raw frames count as verified only when they are 64x36 RGB,
    keep coming through od, and the screencap's row profile shows which way up they are (it needs a picture with
    dark rows at one end: a letterboxed film, a menu bar...). Anything less: cap."""
    m = re.search(r"bytes (\d+) = (\d+) RGB frames \(rest (\d+)\)", out)
    if not m or int(m.group(2)) < 1 or int(m.group(3)) != 0:
        return "cap", 0, "screenrecord gave no 64x36 RGB raw frames"
    od = re.search(r"([\d.]+) frames in 3 s through od", out)
    if not od or float(od.group(1)) < 1:
        return "cap", 0, "raw frames did not arrive through od"
    lines = out.splitlines()

    def profile(after):
        for i, ln in enumerate(lines):
            if ln.startswith(after) and i + 1 < len(lines):
                v = dict(re.findall(r"(\d+):([\d.]+)", lines[i + 1]))
                if len(v) >= 36:
                    return [float(v[str(k)]) for k in range(36)]
        return None

    rec, cap = profile("row lit fraction"), profile("screencap, same rows")
    if not rec or not cap:
        return "cap", 0, "no row profiles to compare"
    if max(cap) - min(cap) < 0.5:
        return "cap", 0, "the picture is lit top to bottom (or dark): orientation unknown"
    same = sum(abs(a - b) for a, b in zip(rec, cap)) / 36
    flipped = sum(abs(a - b) for a, b in zip(rec[::-1], cap)) / 36
    if min(same, flipped) > 0.15 or abs(same - flipped) < 0.1:
        return "cap", 0, f"raw frames do not clearly match the screencap (diff {same:.2f}, flipped {flipped:.2f})"
    return "auto", int(flipped < same), f"raw frames verified (diff {same:.2f}, flipped {flipped:.2f})"


def start_cmd(tv, hook):
    remote = f"{TV_DIR}/{pathlib.Path(tv['script']).name}"
    return (f'p=$(cat {PID} 2>/dev/null); if [ -z "$p" ] || ! kill -0 "$p" 2>/dev/null; then '
            f"HA_HOST={tv['ha_host']} HA_PORT={tv['ha_port']} HOOK={hook} {capture_env(tv)}"
            f"setsid nohup sh {remote} >/dev/null 2>&1 </dev/null & echo started; else echo running; fi")


def switch_hint(tv):
    remote = f"{TV_DIR}/{pathlib.Path(tv['script']).name}"
    return [f"The watcher uses screencap (MODE=cap, about 1 sample/s). For 5 samples/s from raw frames, verify them per TV:",
            f"  with a letterboxed film or a menu bar on screen: adb -s {tv.get('address') or '<tv-ip>:5555'} shell sh {remote} probe",
            "  screenrecord rows matching the screencap rows = FLIP=0, matching them reversed = FLIP=1; then",
            f"  python3 tools/tv_setup.py add --slug {tv['slug']} ... --mode auto --flip <0|1> --apply",
            "  (or run `add --apply` again while such a picture is on screen: the probe decides)"]


def keeper_automation(tv, hook):
    n = names(tv["slug"])
    conf = ("printf 'INTERVAL=%s\\nBAND=%s\\n' {{ states('" + n["interval"] + "') | float(1) }} "
            "{{ states('" + n["band"] + "') | int(15) }} > " + CONF + "; ")
    return {
        "id": n["keeper_id"],
        "alias": f"{tv['name']}: colour watcher keeper",
        "description": (f"{marker(tv['slug'])} Made by House 3D's tools/tv_setup.py. Keeps the colour watcher "
                        f"({TV_DIR}/{pathlib.Path(tv['script']).name}) running on the TV (it stops when the box reboots), only while "
                        f"the TV is on and only if its pid is dead, and writes the interval / band helpers to {CONF}, "
                        "which the script re-reads every loop."),
        "mode": "queued",
        "max": 5,
        "triggers": [
            {"trigger": "state", "entity_id": tv["media_player"], "to": TV_ON_STATES},
            {"trigger": "time_pattern", "minutes": "/10"},
            {"trigger": "homeassistant", "event": "start"},
            {"trigger": "state", "entity_id": [n["interval"], n["band"]], "id": "settings"},
        ],
        "conditions": [
            {"condition": "template", "value_template": tv_on_template(tv)},
            {"condition": "not", "conditions": [{"condition": "state", "entity_id": tv["media_player"], "state": "unavailable"}]},
        ],
        "actions": [{"action": "androidtv.adb_command", "target": {"entity_id": tv["media_player"]},
                     "data": {"command": conf + start_cmd(tv, hook)}}],
    }


# rgb (0-255) from the TV -> hs [hue, sat %]; brightness = the brightest channel, with a floor
HS_TEMPLATE = ("{% set r = trigger.json.r | int(0) / 255 %}{% set g = trigger.json.g | int(0) / 255 %}"
               "{% set b = trigger.json.b | int(0) / 255 %}{% set mx = [r, g, b] | max %}{% set mn = [r, g, b] | min %}"
               "{% set d = mx - mn %}{% if d == 0 %}{% set h = 0 %}{% elif mx == r %}{% set h = (60 * (g - b) / d + 360) % 360 %}"
               "{% elif mx == g %}{% set h = 60 * (b - r) / d + 120 %}{% else %}{% set h = 60 * (r - g) / d + 240 %}{% endif %}"
               "{{ [h | round(1), ((d / mx * 100) if mx > 0 else 0) | round(1)] }}")


def follow_actions(target, fade, floor=13):
    """The follow automation's actions: the lamp is picked when each colour arrives, from the input_select `target`.
    Payload {r, g, b, dark, k}: dark=1 -> 2700 K at 13/255; k > 0 (a near-neutral picture) -> white k K; else hs.
    Kelvins are clamped to the lamp's min/max_color_temp_kelvin. Brightness = the brightest channel, floor `floor`.
    Routing, per lamp:
      1. script.lamp_step_<object id> exists (a per-lamp restart-mode step script) -> script.turn_on it
      2. an IKEA KAJPLATS (device model) and script.light_soft_fade_step exists -> script.turn_on that
      3. else light.turn_on, with transition = input_number `fade` ms / 1000 when above 0 (never for a KAJPLATS).
    Steps get {entity, hs | kelvin, brightness, transition, trusted: false}. transition is 0 except for a KAJPLATS:
    an instant change makes one overshoot to about twice the brightness for 0.5-1 s, so it gets max(0.4 s, fade) and
    the step script (kaj_tr / kaj_bri) keeps that fade only on green-safe paths. Tapo (L530) ignores transitions."""
    hs = HS_TEMPLATE
    return [
        {"variables": {
            "e": "{{ states('" + target + "') }}",
            "fade": "{{ ((states('" + fade + "') | regex_replace('[^0-9]', '') | int(250)) / 1000) | round(3) }}",  # '100 ms' | '250 ms' | '500 ms'
            "dark": "{{ trigger.json.dark | int(0) == 1 }}",
            "k": "{{ trigger.json.get('k', 0) | int(0) }}",
            "bri": "{{ [" + str(int(floor)) + ", [trigger.json.r | int(0), trigger.json.g | int(0), trigger.json.b | int(0)] | max] | max }}",
            "lo": "{{ state_attr(e, 'min_color_temp_kelvin') | int(0) }}",
            "hi": "{{ state_attr(e, 'max_color_temp_kelvin') | int(0) }}",
            "hs": hs,
            "v": ("{% if dark or k > 0 %}{% set kk = " + str(DARK["kelvin"]) + " if dark else k %}"
                  "{% if lo > 0 %}{% set kk = [kk, lo] | max %}{% endif %}{% if hi > 0 %}{% set kk = [kk, hi] | min %}{% endif %}"
                  "{{ {'kelvin': kk, 'brightness': " + str(DARK["brightness"]) + " if dark else bri} }}"
                  "{% else %}{{ {'hs': hs, 'brightness': bri} }}{% endif %}"),
            "step": "{{ 'script.lamp_step_' ~ (e.split('.')[1] if '.' in e else 'none') }}",
            "kaj": "{{ 'KAJPLATS' in (device_attr(device_id(e), 'model') or '') | upper }}",
            "tr": "{{ ([" + str(KAJ_FADE) + ", fade] | max) if kaj else 0 }}",
            "sv": "{{ dict(v, entity=e, transition=tr, trusted=false) }}",
            "ld": ("{% set d = {'color_temp_kelvin': v.kelvin, 'brightness': v.brightness} if 'kelvin' in v "
                   "else {'hs_color': v.hs, 'brightness': v.brightness} %}{{ dict(d, transition=fade) if fade > 0 and not kaj else d }}"),
        }},
        {"condition": "template", "value_template": "{{ e.startswith('light.') }}"},
        {"choose": [
            {"conditions": [{"condition": "template", "value_template": "{{ states(step) in ['on', 'off'] }}"}],
             "sequence": [{"action": "script.turn_on", "target": {"entity_id": "{{ step }}"}, "data": {"variables": "{{ sv }}"}}]},
            {"conditions": [{"condition": "template", "value_template": "{{ kaj and states('script.light_soft_fade_step') in ['on', 'off'] }}"}],
             "sequence": [{"action": "script.turn_on", "target": {"entity_id": "script.light_soft_fade_step"}, "data": {"variables": "{{ sv }}"}}]},
        ], "default": [{"action": "light.turn_on", "target": {"entity_id": "{{ e }}"}, "data": "{{ ld }}"}]},
    ]


def follow_automation(tv, hook):
    n = names(tv["slug"])
    return {
        "id": n["follow_id"],
        "alias": f"{tv['name']}: backlight follows the picture",
        "description": (f"{marker(tv['slug'])} Made by House 3D's tools/tv_setup.py. The colour watcher on the TV posts "
                        f"{{r,g,b,dark,k}} to this webhook; while {n['follows']} is on, the light chosen in {n['target']} "
                        "takes each colour as it arrives: through its script.lamp_step_<lamp> if there is one, through "
                        "script.light_soft_fade_step for an IKEA KAJPLATS, else light.turn_on with the fade in "
                        f"{n['fade']}. k > 0 = a white at k K; dark = 2700 K at 13/255. Mode restart: the newest colour wins. "
                        "A KAJPLATS gets max(0.4 s, fade) through its step script, which keeps the fade only on green-safe "
                        "paths (an instant change overshoots its brightness); other step scripts get transition 0 (Tapo "
                        "ignores transitions); a KAJPLATS never gets a native transition from light.turn_on."),
        "mode": "restart",
        "triggers": [{"trigger": "webhook", "webhook_id": hook, "allowed_methods": ["POST"], "local_only": True}],
        "conditions": [{"condition": "state", "entity_id": n["follows"], "state": "on"}],
        "actions": follow_actions(n["target"], n["fade"], tv.get("min_brightness", 13)),
    }


def volume_script(tv):
    route = tv["volume"]
    count = "{{ [n | abs, 20] | min }}"
    if route == "tv":
        act = [{"repeat": {"count": count, "sequence": [
            {"action": "media_player.volume_{{ 'up' if n > 0 else 'down' }}", "target": {"entity_id": tv["media_player"]}}]}}]
    elif route == "soundbar":
        sb, stp = tv["soundbar"], float(tv.get("volume_step", 0.02))
        act = [{"choose": [{
            "conditions": [{"condition": "template", "value_template": f"{{{{ state_attr('{sb}', 'volume_level') is number }}}}"}],
            "sequence": [{"action": "media_player.volume_set", "target": {"entity_id": sb}, "data": {
                "volume_level": f"{{{{ ([[state_attr('{sb}', 'volume_level') + n * {stp}, 0] | max, 1] | min) | round(2) }}}}"}}]}],
            "default": [{"repeat": {"count": count, "sequence": [
                {"action": "media_player.volume_{{ 'up' if n > 0 else 'down' }}", "target": {"entity_id": sb}}]}}]}]
    elif route == "adb-cec":
        act = [{"action": "androidtv.adb_command", "target": {"entity_id": tv["media_player"]}, "data": {
            "command": "i=0; while [ $i -lt " + count + " ]; do input keyevent {{ 24 if n > 0 else 25 }}; i=$((i+1)); done"}}]
    elif route == "remote":
        act = [{"repeat": {"count": count, "sequence": [
            {"action": "remote.send_command", "target": {"entity_id": tv["remote"]},
             "data": {"command": "{{ 'VOLUME_UP' if n > 0 else 'VOLUME_DOWN' }}"}}]}}]
    else:
        raise ValueError(route)
    return {
        "alias": f"{tv['name']}: volume step",
        "description": (f"{marker(tv['slug'])} Made by House 3D's tools/tv_setup.py; the TV sheet's volume rocker calls it "
                        f"with steps: +1 / -1. Route {route}: {ROUTES[route]}. At most 20 presses a call."),
        "icon": "mdi:volume-high",
        "mode": "queued",
        "max": 20,
        "fields": {"steps": {"name": "Steps", "description": "+N = up, -N = down", "required": True, "example": 1,
                             "selector": {"number": {"min": -20, "max": 20, "step": 1, "mode": "box"}}}},
        "sequence": [{"variables": {"n": "{{ steps | int(0) }}"}},
                     {"condition": "template", "value_template": "{{ n != 0 }}"}, *act],
    }


HELPERS = {
    "interval": {"min": 0, "max": 10, "step": 0.5, "mode": "slider", "unit_of_measurement": "s", "icon": "mdi:timer-outline"},
    "band": {"min": 5, "max": 50, "step": 5, "mode": "slider", "unit_of_measurement": "%", "icon": "mdi:border-top-variant"},
    "fade": {"options": ["100 ms", "250 ms", "500 ms"], "icon": "mdi:transition"},
}


def colour_lights(ha, first=None):
    """Colour-capable lights that are not groups, `first` first: the backlight target's options."""
    out = [eid for eid, s in sorted(ha.states().items()) if eid.startswith("light.") and colour_light(s)
           and "entity_id" not in (s.get("attributes") or {})]
    return ([first] if first else []) + [e for e in out if e != first]


# ---------------------------------------------------------------------------------------------------------
# the dashboard plan
def _lid(item):
    return (item.get("link") or {}).get("id")


def find_items(ha, plan, tv):
    """(tv item, light item, notes): the plan items for this TV and its lamp."""
    items = plan.get("lights") or []
    notes = []
    byid = {i.get("id"): i for i in items}
    tv_item = light_item = None
    if tv.get("tv_item"):
        tv_item = byid.get(tv["tv_item"])
        if not tv_item:
            notes.append(f"no plan item with id {tv['tv_item']!r}")
    else:
        devs = {d for d in (ha.device_of(tv["media_player"]), ha.device_of(tv.get("remote"))) if d}
        c = [i for i in items if _lid(i) and (_lid(i) == tv["media_player"] or (devs and ha.device_of(_lid(i)) in devs)
                                             or (tv.get("remote") and i.get("remote") == tv["remote"]))]
        c = [i for i in c if i.get("type") == "tv"] or c
        if len(c) == 1:
            tv_item = c[0]
        elif c:
            notes.append("several plan items match the TV (" + ", ".join(i.get("id") for i in c) + "); pick one with --tv-item")
        else:
            notes.append(f"no plan item is linked to {tv['media_player']} or another entity of its device; "
                         "link the TV in the editor (Real device) or pass --tv-item")
    if tv.get("light"):
        if tv.get("light_item"):
            light_item = byid.get(tv["light_item"])
            if not light_item:
                notes.append(f"no plan item with id {tv['light_item']!r}")
        else:
            c = [i for i in items if _lid(i) == tv["light"]]
            if len(c) == 1:
                light_item = c[0]
            elif c:
                notes.append("several plan items are linked to the lamp (" + ", ".join(i.get("id") for i in c) + "); pick one with --light-item")
            else:
                notes.append(f"no plan item is linked to {tv['light']}; the TV sheet gets the helpers but no follow switch")
    return tv_item, light_item, notes


def plan_edits(ha, plan, tv):
    """[(item id, field, old, new)], notes."""
    n = names(tv["slug"])
    tv_item, light_item, notes = find_items(ha, plan, tv)
    edits = []

    def put(item, field, new):
        old = item.get(field)
        if old != new:
            edits.append((item["id"], field, old, new))

    if tv_item:
        if tv.get("remote"):
            put(tv_item, "remote", tv["remote"])
        put(tv_item, "volumeScript", f"script.{n['volume']}")
        if tv.get("light"):
            tc = {"interval": n["interval"], "band": n["band"], "target": n["target"], "fade": n["fade"]}
            if light_item:
                tc["light"] = light_item["id"]
            put(tv_item, "tvColour", tc)
    if light_item:
        put(light_item, "follow", n["follows"])
    return edits, (tv_item or {}).get("id"), (light_item or {}).get("id"), notes


def apply_edits(plan, edits):
    p = json.loads(json.dumps(plan))
    byid = {i.get("id"): i for i in p.get("lights") or []}
    for iid, field, _old, new in edits:
        if new is None:
            byid[iid].pop(field, None)
        else:
            byid[iid][field] = new
    return p


def canon(x):
    return json.dumps(x, sort_keys=True)


def write_plan(ha, read_plan, edits, who="tools/tv_setup.py"):
    cfg = ha.plan_cfg()  # re-read just before writing
    cur = (cfg or {}).get("house3d_plan")
    if canon(cur) != canon(read_plan):
        raise RuntimeError("the stored plan changed since it was read (someone saved in the editor?); nothing written. "
                           "Run the command again.")
    new = dict(cfg)
    new["house3d_plan_prev"] = cur
    new["house3d_plan"] = apply_edits(cur, edits)
    new["saved"] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    new["by"] = who
    new.setdefault("views", [])
    ha.ws.call({"type": "lovelace/config/save", "url_path": PLAN_STORE, "config": new})


def short(v, n=170):
    s = "(none)" if v is None else json.dumps(v)
    return s if len(s) <= n else s[:n - 3] + "..."


# ---------------------------------------------------------------------------------------------------------
# a printed plan of changes, then (with --apply) the same steps run in order
class Steps:
    def __init__(self):
        self.items = []

    def add(self, title, fn=None, detail=()):
        self.items.append((title, fn, list(detail)))

    def show(self):
        i = 0
        for t, fn, d in self.items:
            if fn:
                i += 1
            print(f"  {str(i) + '.' if fn else '-':>3} {t}")
            for line in d:
                print("        " + line)

    def run(self):
        i = 0
        for t, fn, _d in self.items:
            if fn:
                i += 1
                print(f"  [{i}] {t}", flush=True)
                r = fn()
                if r:
                    for line in str(r).splitlines():
                        print("        " + line)


def show_config(obj, on):
    if not on:
        return []
    return json.dumps(obj, indent=2).splitlines()


def confirm(args, what):
    if args.yes:
        return True
    if not sys.stdin.isatty():
        print(f"Not a terminal: pass --yes to {what} without a prompt.")
        return False
    return input(f"Apply these changes{what and ' to ' + what}? [y/N] ").strip().lower() in ("y", "yes")


# ---------------------------------------------------------------------------------------------------------
# add
FIELDS = ["slug", "name", "address", "media_player", "remote", "light", "soundbar", "volume", "script", "interval",
          "band", "ha_host", "ha_port", "tv_item", "light_item", "min_brightness", "volume_step", "mode", "flip"]
ALIASES = {"adb": "address", "adb_address": "address", "tv": "media_player", "mediaplayer": "media_player",
           "route": "volume", "volume_route": "volume", "backlight": "light", "lamp": "light"}


def ask(prompt, default=None, options=None, optional=False, check=None):
    """Interactive question. `options`: [(entity_id, label)] shown as a numbered list."""
    if options:
        for i, (eid, label) in enumerate(options, 1):
            print(f"      {i:2}) {eid}" + (f"  ({label})" if label and label != eid else ""))
    while True:
        hint = f" [{default}]" if default else (" [none]" if optional else "")
        v = input(f"  {prompt}{hint}: ").strip()
        if not v:
            v = default or ""
        if v in ("-", "none") and optional:
            v = ""
        if options and v.isdigit() and 1 <= int(v) <= len(options):
            v = options[int(v) - 1][0]
        if not v and not optional:
            print("    (needed)")
            continue
        err = check(v) if (check and v) else None
        if err:
            print("    " + err)
            continue
        return v or None


def candidates(ha, domain, platforms=None, pred=None):
    st, reg = ha.states(), ha.registry()
    out = []
    for eid, s in sorted(st.items()):
        if not eid.startswith(domain + "."):
            continue
        if platforms and (reg.get(eid) or {}).get("platform") not in platforms:
            continue
        if pred and not pred(s):
            continue
        out.append((eid, (s.get("attributes") or {}).get("friendly_name")))
    return out


def colour_light(s):
    modes = (s.get("attributes") or {}).get("supported_color_modes") or []
    return any(m in modes for m in ("hs", "rgb", "rgbw", "rgbww", "xy"))


def slug_ok(v):
    return None if re.fullmatch(r"[a-z][a-z0-9_]{0,30}", v) else "lower-case letters, digits and _ (e.g. living_tv)"


def interactive_tv(ha, defaults):
    print("\nA TV (an Android TV / Google TV box with network ADB):")
    tv = dict(defaults)
    tv["name"] = ask("Name", tv.get("name") or "Living room TV")
    tv["slug"] = ask("Slug (entity ids: input_boolean.<slug>_backlight_follows ...)",
                     tv.get("slug") or re.sub(r"[^a-z0-9]+", "_", tv["name"].lower()).strip("_")[:30], check=slug_ok)
    tv["address"] = ask("ADB address of the TV (ip:5555)", tv.get("address"))
    print("    Its media player from HA's Android TV integration (androidtv, ADB):")
    tv["media_player"] = ask("TV media_player", tv.get("media_player"),
                             candidates(ha, "media_player", {"androidtv"}) or candidates(ha, "media_player"))
    print("    Optional: a remote entity (Android TV Remote integration) for the D-pad:")
    tv["remote"] = ask("Remote", tv.get("remote"), candidates(ha, "remote"), optional=True)
    print("    Optional: the lamp behind the TV (none = no colour watcher):")
    tv["light"] = ask("Backlight light", tv.get("light"), candidates(ha, "light", pred=colour_light), optional=True)
    print("    Optional: a soundbar / AVR media_player:")
    tv["soundbar"] = ask("Soundbar", tv.get("soundbar"),
                         [c for c in candidates(ha, "media_player") if c[0] != tv["media_player"]], optional=True)
    print("    Where volume goes:")
    for k, v in ROUTES.items():
        print(f"      {k:9} {v}")
    sb_level = tv.get("soundbar") and (ha.states().get(tv["soundbar"]) or {}).get("attributes", {}).get("volume_level") is not None
    guess = tv.get("volume") or ("soundbar" if sb_level else "adb-cec" if tv.get("soundbar") else "remote" if tv.get("remote") else "tv")
    tv["volume"] = ask("Volume route", guess, check=lambda v: None if v in ROUTES else "one of " + ", ".join(ROUTES))
    if tv.get("light"):
        tv["ha_host"] = ask("Home Assistant's IP as the TV reaches it", tv.get("ha_host") or ha.ha_host_guess()[0])
    return tv


def normalise(tv, ha, args):
    """Fill defaults, check the answers. Returns (tv, problems, warnings)."""
    tv = {ALIASES.get(k.replace("-", "_"), k.replace("-", "_")): v for k, v in tv.items() if v not in (None, "")}
    probs, warns = [], []
    tv.setdefault("script", str(DEFAULT_SCRIPT))
    v2 = probe_capable(tv["script"])
    tv.setdefault("interval", 0 if v2 else 1)  # v2: extra pause between screencap samples; v1: seconds between samples
    tv.setdefault("band", 10 if v2 else 15)
    tv.setdefault("min_brightness", 13 if v2 else 64)  # v2 keeps 64 itself while following and eases down to 13
    tv.setdefault("volume_step", 0.02)
    if tv.get("mode") and tv["mode"] not in ("auto", "rec", "cap"):
        probs.append("mode: auto, rec or cap")
    if tv.get("flip") not in (None, 0, 1, "0", "1"):
        probs.append("flip: 0 or 1")
    if not tv.get("slug") and tv.get("name"):
        tv["slug"] = re.sub(r"[^a-z0-9]+", "_", tv["name"].lower()).strip("_")[:30]
    tv.setdefault("name", (tv.get("slug") or "TV").replace("_", " ").title())
    if not tv.get("slug") or slug_ok(tv["slug"]):
        probs.append("slug: " + (slug_ok(tv.get("slug") or "") or "needed"))
    if tv.get("address") and ":" not in tv["address"]:
        tv["address"] += ":5555"
    if not tv.get("address") and not args.skip_adb:
        probs.append("address: the TV's ADB address (ip:5555) is needed (or --skip-adb)")
    st = ha.states()
    for key, dom, need in [("media_player", "media_player", True), ("remote", "remote", False), ("light", "light", False),
                           ("soundbar", "media_player", False)]:
        eid = tv.get(key)
        if not eid:
            if need:
                probs.append(f"{key}: needed")
            continue
        if not eid.startswith(dom + "."):
            probs.append(f"{key}: {eid} is not a {dom} entity")
        elif eid not in st:
            probs.append(f"{key}: {eid} is not in Home Assistant")
    mp = tv.get("media_player")
    if mp in st:
        if ha.platform_of(mp) not in (None, "androidtv"):
            warns.append(f"{mp} comes from '{ha.platform_of(mp)}', not the Android TV (ADB) integration: "
                         "androidtv.adb_command (the keeper, the adb-cec route) needs an androidtv media_player")
        if st[mp]["state"] == "unavailable":
            warns.append(f"{mp} is unavailable right now: HA cannot reach the TV over ADB")
    if tv.get("remote") in st and ha.platform_of(tv["remote"]) not in (None, "androidtv_remote"):
        warns.append(f"{tv['remote']} comes from '{ha.platform_of(tv['remote'])}': the D-pad sends Android TV Remote "
                     "key names (DPAD_UP, BACK, HOME...)")
    if tv.get("light") in st and not colour_light(st[tv["light"]]):
        warns.append(f"{tv['light']} does not list a colour mode (hs/rgb/xy): it can follow brightness at best")
    route = tv.get("volume") or ("remote" if tv.get("remote") else "tv")
    tv["volume"] = route
    if route not in ROUTES:
        probs.append(f"volume: one of {', '.join(ROUTES)}")
    elif route == "soundbar" and not tv.get("soundbar"):
        probs.append("volume: route soundbar needs --soundbar")
    elif route == "remote" and not tv.get("remote"):
        probs.append("volume: route remote needs --remote")
    if tv.get("light"):
        if not pathlib.Path(tv["script"]).is_file() and not args.skip_adb:
            probs.append(f"script: {tv['script']} not found")
        if not tv.get("ha_host"):
            h, p = ha.ha_host_guess()
            tv["ha_host"] = h
            tv.setdefault("ha_port", p)
        tv.setdefault("ha_port", 8123)
        if not tv.get("ha_host"):
            probs.append("ha_host: Home Assistant's IP as the TV reaches it (--ha-host)")
        elif not re.fullmatch(r"[A-Za-z0-9.\-]+", str(tv["ha_host"])):
            probs.append(f"ha_host: {tv['ha_host']!r} is not a host name or IP")
        elif str(tv["ha_host"]).endswith(".local"):
            warns.append(f"{tv['ha_host']}: Android's shell usually cannot resolve .local names; prefer HA's IP")
        tv["ha_port"] = int(tv["ha_port"])
        tv["interval"] = min(10.0, max(0.0, float(tv["interval"])))
        tv["band"] = min(50, max(5, int(tv["band"])))
    return tv, probs, warns


def light_model(ha, eid):
    """The HA device model of an entity ('' if unknown); the follow automation reads the same at run time."""
    dev = (ha.registry().get(eid) or {}).get("device_id")
    if not dev:
        return ""
    if getattr(ha, "_devices", None) is None:
        try:
            ha._devices = {d["id"]: d for d in ha.ws.call({"type": "config/device_registry/list"})}
        except RuntimeError:
            ha._devices = {}
    return (ha._devices.get(dev) or {}).get("model") or ""


def check_mine(cfg, slug, what):
    """None if absent or ours; else a reason not to overwrite it."""
    if cfg is None:
        return None
    desc = cfg.get("description") or ""
    m = MARKER_RE.search(desc)
    if m and m.group(1) == slug:
        return None
    return f"{what} exists and was not made by tv_setup.py for '{slug}'; not overwriting it"


def add_one(ha, args, tv):
    tv, probs, warns = normalise(tv, ha, args)
    slug = tv.get("slug") or "?"
    print(f"\n=== {tv.get('name')} ({slug}) ===")
    if probs:
        print("Cannot set this TV up:")
        for p in probs:
            print("  - " + p)
        return False
    n = names(slug)
    st = ha.states()
    watcher = bool(tv.get("light"))
    steps = Steps()
    saved = {}
    sp = settings_path(slug, args.state_dir)
    if sp.exists():
        try:
            saved = json.loads(sp.read_text(encoding="utf-8"))
        except ValueError:
            saved = {}

    # 1-2. the TV
    adb = None
    script_remote = f"{TV_DIR}/{pathlib.Path(tv['script']).name}"
    v2 = probe_capable(tv["script"])
    explicit_mode = bool(tv.get("mode"))
    if not explicit_mode:  # until a probe verifies raw frames: what an earlier run verified, else screencap
        tv["mode"], tv["flip"] = saved.get("mode") or "cap", saved.get("flip") or 0
    tv["flip"] = int(tv.get("flip") or 0)
    will_probe = False
    if args.skip_adb:
        steps.add("ADB: skipped (--skip-adb); push the script yourself: "
                  f"adb push {pathlib.Path(tv['script']).as_posix()} {script_remote}")
    else:
        exe = find_adb(args.adb)
        if not exe:
            print("  adb not found: install Android platform-tools, pass --adb <path>, or --skip-adb")
            return False
        adb = ADB(exe, tv["address"])
        awake = lambda: "awake" in adb.shell("dumpsys power | grep -q 'mWakefulness=Awake' && echo awake || echo asleep",
                                              timeout=15, check=False)
        try:
            adb.connect()
            model = adb.shell("getprop ro.product.model", timeout=15).strip()
            running = adb.shell(f'p=$(cat {PID} 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo "pid $p" || echo no',
                                timeout=15, check=False).strip()
            is_awake = awake()
        except RuntimeError as e:
            print("  ADB check failed: " + str(e))
            return False
        will_probe = watcher and v2 and not explicit_mode and is_awake
        steps.add(f"ADB {tv['address']}: {model or '(no model)'}; screen {'awake' if is_awake else 'asleep'}; "
                  f"watcher running now: {running}")
        if watcher:
            def push():
                out = [adb.shell(stop_cmd(), timeout=15, check=False)]  # first: `once` and `probe` share its capture file
                src = pathlib.Path(tv["script"]).read_bytes().replace(b"\r\n", b"\n")
                with tempfile.TemporaryDirectory() as d:
                    f = pathlib.Path(d) / pathlib.Path(tv["script"]).name
                    f.write_bytes(src)
                    adb.push(f, script_remote)
                up = awake()
                if v2 and not explicit_mode:
                    if up:
                        mode, flip, why = parse_probe(adb.shell(f"sh {script_remote} probe", timeout=60, check=False))
                        if mode == "auto":
                            tv["mode"], tv["flip"] = mode, flip
                        out.append(f"probe: {why} -> MODE={tv['mode']} FLIP={tv['flip']}")
                    else:
                        out.append(f"screen asleep: no probe -> MODE={tv['mode']} FLIP={tv['flip']}")
                if up or not v2:
                    try:
                        out.append(adb.shell(f"{capture_env(tv)}sh {script_remote} once", timeout=90, check=False))
                    except RuntimeError as e:
                        out.append(f"`once` did not finish: {e}")
                else:
                    out.append("screen asleep: `once` skipped")
                return "\n".join(o.strip() for o in out if o.strip())
            steps.add(f"stop the watcher running now (if any; the keeper restarts it with this setup), push "
                      f"{pathlib.Path(tv['script']).name} -> {script_remote}"
                      + (", run its probe (raw frames verified -> MODE=auto with FLIP, else MODE=cap)" if will_probe else "")
                      + f", test `sh {script_remote} once`", push)
    if v2 and watcher:
        mode_desc = ("MODE/FLIP from the probe after the push (now " if will_probe else "MODE=") \
                    + f"{tv['mode']} FLIP={tv['flip']}" + (")" if will_probe else "") \
                    + ("" if will_probe or explicit_mode else " (no probe: " + ("--skip-adb" if args.skip_adb else "screen asleep") + ")")
    else:
        mode_desc = ""
    if not watcher:
        steps.add("no backlight light: no colour watcher, helpers or follow/keeper automations")

    # 3. helpers
    if watcher:
        for key, (eid, label) in {"follows": (n["follows"], "backlight follows the picture"),
                                  "interval": (n["interval"], "colour interval"), "band": (n["band"], "colour band")}.items():
            if eid in st:
                steps.add(f"helper {eid} exists (now {st[eid]['state']}), kept")
                continue
            if key == "follows":
                spec = {"name": f"{tv['name']} {label}", "icon": "mdi:television-ambient-light"}
                steps.add(f"create helper {eid} ('{spec['name']}', off)", lambda eid=eid, spec=spec: create_helper(ha, "input_boolean", eid, spec))
            else:
                spec = dict(HELPERS[key], name=f"{tv['name']} {label}")
                val = tv[key]
                steps.add(f"create helper {eid} ('{spec['name']}', {spec['min']}-{spec['max']} {spec['unit_of_measurement']}, "
                          f"step {spec['step']}) and set it to {val}",
                          lambda eid=eid, spec=spec, val=val: create_helper(ha, "input_number", eid, spec, val))
        # which lamp follows: swapped in the dashboard (or HA); the follow automation reads it for every colour
        eid = n["target"]
        if eid in st:
            steps.add(f"helper {eid} exists (now {st[eid]['state']}), kept")
        else:
            spec = {"name": f"{tv['name']} backlight target", "options": colour_lights(ha, tv["light"]), "icon": "mdi:lightbulb-auto"}
            steps.add(f"create helper {eid} ('{spec['name']}', {len(spec['options'])} colour lights) and select {tv['light']}",
                      lambda eid=eid, spec=spec: create_helper(ha, "input_select", eid, spec, tv["light"]),
                      [", ".join(spec["options"])])
        eid = n["fade"]
        if eid in st:
            steps.add(f"helper {eid} exists (now {st[eid]['state']}), kept")
        else:
            spec = dict(HELPERS["fade"], name=f"{tv['name']} colour fade")
            steps.add(f"create helper {eid} ('{spec['name']}', 100 / 250 / 500 ms: the native fade for light.turn_on lamps; a KAJPLATS "
                      "step gets max(0.25 s, it)) and select 250 ms", lambda eid=eid, spec=spec: create_helper(ha, "input_select", eid, spec, "250 ms"))

    # 4-5. webhook + automations
    follow_cfg = ha.automation(n["follow_id"]) if watcher else None
    keeper_cfg = ha.automation(n["keeper_id"]) if watcher else None
    hook = saved.get("webhook_id")
    if not hook and follow_cfg:
        try:
            hook = follow_cfg["triggers"][0]["webhook_id"]
        except (KeyError, IndexError, TypeError):
            hook = None
    new_hook = not hook
    hook = hook or "tv_colour_" + secrets.token_hex(16)
    if watcher:
        for cfg, what in [(follow_cfg, f"automation {n['follow_id']}"), (keeper_cfg, f"automation {n['keeper_id']}")]:
            why = check_mine(cfg, slug, what)
            if why:
                print("  " + why)
                return False
        steps.add("webhook id: " + ("a new random one (tv_colour_ + 32 hex characters)" if new_hook else "kept from the earlier setup"))
        fa = follow_automation(tv, hook)
        ka = keeper_automation(tv, hook)
        shown_fa = json.loads(json.dumps(fa).replace(hook, "<webhook id>"))
        shown_ka = json.loads(json.dumps(ka).replace(hook, "<webhook id>"))
        def route(e):
            kaj = "KAJPLATS" in light_model(ha, e).upper()
            step = "script.lamp_step_" + e.split(".", 1)[1]
            how = f"script.turn_on {step}" if step in st else "script.turn_on script.light_soft_fade_step" \
                if kaj and "script.light_soft_fade_step" in st else None
            if how:
                return how + (f", KAJPLATS: transition max({KAJ_FADE} s, fade)" if kaj else ", transition 0")
            return "light.turn_on, no transition (KAJPLATS)" if kaj else "light.turn_on + the fade helper"
        steps.add(f"{'update' if follow_cfg else 'create'} automation '{fa['alias']}' (id {fa['id']}): webhook -> the light in "
                  f"{n['target']} (now {tv['light']}: {route(tv['light'])}) while {n['follows']} is on; hs, or a white "
                  f"when the payload has k; mode restart; dark = {DARK['kelvin']} K at {DARK['brightness']}/255; "
                  f"brightness floor {tv['min_brightness']}",
                  lambda: ha.rest("POST", f"/api/config/automation/config/{fa['id']}", fa), show_config(shown_fa, args.show_config))
        # built when it runs: the probe (step 2) may change MODE / FLIP
        steps.add(f"{'update' if keeper_cfg else 'create'} automation '{ka['alias']}' (id {ka['id']}): while "
                  f"{tv['media_player']} is on, writes {CONF} and starts {script_remote} (HA_HOST={tv['ha_host']} "
                  f"HA_PORT={tv['ha_port']}{', ' + mode_desc if mode_desc else ''}) if its pid is dead; on TV-on, every 10 min, "
                  "HA start, helper change; mode queued",
                  lambda: ha.rest("POST", f"/api/config/automation/config/{n['keeper_id']}", keeper_automation(tv, hook)),
                  show_config(shown_ka, args.show_config))

    # 6. volume script
    vs = volume_script(tv)
    cur = ha.script(n["volume"])
    why = check_mine(cur, slug, f"script.{n['volume']}")
    if why:
        print("  " + why)
        return False
    target = {"tv": tv["media_player"], "soundbar": tv.get("soundbar"), "adb-cec": tv["media_player"], "remote": tv.get("remote")}[tv["volume"]]
    steps.add(f"{'update' if cur else 'create'} script.{n['volume']} (steps: +-N; route {tv['volume']} via {target})",
              lambda: ha.rest("POST", f"/api/config/script/config/{n['volume']}", vs), show_config(vs, args.show_config))

    # 7. dashboard
    cfg = ha.plan_cfg()
    plan = (cfg or {}).get("house3d_plan")
    edits, tv_item, light_item, notes = ([], None, None, []) if not plan else plan_edits(ha, plan, tv)
    if not plan:
        steps.add("dashboard: no plan saved in HA yet (lovelace 'house3d-data'); save one in the editor, then run this again")
    else:
        for note in notes:
            warns.append("dashboard: " + note)
        if edits:
            detail = [f"{iid}.{field}: {short(old)} -> {short(new)}" for iid, field, old, new in edits]
            steps.add(f"dashboard plan: {len(edits)} field(s) on {', '.join(sorted({e[0] for e in edits}))} "
                      "(re-read first; aborts if it changed; old plan -> house3d_plan_prev)",
                      lambda: write_plan(ha, plan, edits), detail)
        else:
            steps.add("dashboard plan: already linked")

    # 8. start
    if watcher:
        def trigger():
            eid = None
            for _ in range(20):
                eid = ha.entity_for("automation", n["keeper_id"])
                if eid:
                    break
                time.sleep(0.5)
            if not eid:
                return "keeper automation entity not found yet; it runs on its own within 10 minutes"
            ha.service("automation", "trigger", {"skip_condition": False}, {"entity_id": eid})
            s = (ha.states(fresh=True).get(tv["media_player"]) or {}).get("state")
            return f"triggered {eid} (TV is {s}: " + ("the watcher starts now)" if s in TV_ON_STATES else "it starts when the TV is on)")
        steps.add("trigger the keeper (its conditions apply)", trigger)

    def save():
        prev = dict(saved.get("plan_prev") or {})
        for iid, field, old, _new in edits:
            prev.setdefault(f"{iid}.{field}", old)
        data = {k: tv.get(k) for k in FIELDS if tv.get(k) is not None}
        data.update(webhook_id=hook if watcher else None, tv_item=tv_item, light_item=light_item, plan_prev=prev,
                    script_remote=script_remote if watcher else None, ha_url=ha.url,
                    updated=datetime.datetime.now().isoformat(timespec="seconds"))
        sp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        return f"wrote {sp}"
    steps.add(f"save the settings to {sp}", save)

    # old automations driving the same TV script or lamp (made by hand / older House 3D tools)
    if watcher:
        for eid, c in ha.automation_configs().items():
            if MARKER_RE.search(c.get("description") or ""):
                continue
            text = json.dumps(c)
            if ("topcolor" in text and tv["media_player"] in text) or ("webhook" in text and tv["light"] in text):
                warns.append(f"{eid} ('{c.get('alias')}') also drives the watcher or the lamp; turn it off once this works")

    print(f"TV media player {tv['media_player']}" + (f", remote {tv['remote']}" if tv.get("remote") else "")
          + (f", soundbar {tv['soundbar']}" if tv.get("soundbar") else "") + f", volume route {tv['volume']}"
          + (f", lamp {tv['light']}, script {pathlib.Path(tv['script']).name}" if watcher else ""))
    for w in warns:
        print("  ! " + w)
    print("Plan of changes:")
    steps.show()
    hint = watcher and v2 and not will_probe and tv["mode"] == "cap"
    if not args.apply:
        if hint:
            print("\n".join("  " + h for h in switch_hint(tv)))
        print("Dry run: nothing changed. Run again with --apply to make these changes.")
        return True
    if not confirm(args, "Home Assistant" + (" and the TV" if adb else "")):
        print("Nothing changed.")
        return False
    steps.run()
    if watcher and v2 and tv["mode"] == "cap":
        print("\n".join("  " + h for h in switch_hint(tv)))
    print("Done.")
    return True


def create_helper(ha, domain, eid, spec, value=None):
    oid = eid.split(".", 1)[1]
    item = ha.ws.call({"type": f"{domain}/create", **dict(spec, name=oid.replace("_", " "))})  # name -> the entity id
    got = ha.entity_for(domain, item["id"])
    for _ in range(10):
        if got:
            break
        time.sleep(0.5)
        got = ha.entity_for(domain, item["id"])
    if got != eid:
        raise RuntimeError(f"HA created {got or item['id']} instead of {eid} (an old entity with that id?); "
                           "remove it in Settings -> Entities and run again")
    ha.ws.call({"type": f"{domain}/update", f"{domain}_id": item["id"], **spec})  # the friendly name
    if value is not None and domain == "input_select":
        ha.service(domain, "select_option", {"option": value}, {"entity_id": eid})
    elif value is not None:
        ha.service(domain, "set_value", {"value": value}, {"entity_id": eid})
    return f"created {eid}"


def load_config(path):
    text = pathlib.Path(path).read_text(encoding="utf-8-sig")
    if path.lower().endswith(".json") or text.lstrip()[:1] in "{[":
        data = json.loads(text)
    else:
        try:
            import yaml  # optional
            data = yaml.safe_load(text)
        except ImportError:
            data = mini_yaml(text)
    if isinstance(data, list):
        return [dict(t) for t in data]
    if isinstance(data, dict) and isinstance(data.get("tvs"), list):
        common = {k: v for k, v in data.items() if k != "tvs"}
        return [dict(common, **t) for t in data["tvs"]]
    if isinstance(data, dict):
        return [data]
    raise SystemExit(f"{path}: expected a mapping, a list of TVs, or a mapping with 'tvs:'")


def mini_yaml(text):
    """Enough YAML for a config file: nested mappings, lists, plain / quoted scalars, # comments."""
    def uncomment(raw):  # a # after a space (or at the start), outside quotes, starts a comment
        q = None
        for i, ch in enumerate(raw):
            if q:
                q = None if ch == q else q
            elif ch in "\"'":
                q = ch
            elif ch == "#" and (i == 0 or raw[i - 1].isspace()):
                return raw[:i]
        return raw

    lines = []
    for raw in text.splitlines():
        s = uncomment(raw)
        if s.strip() and s.strip() != "---":
            lines.append([len(s) - len(s.lstrip()), s.strip()])

    def scalar(v):
        v = v.strip()
        if len(v) >= 2 and v[0] in "\"'" and v[-1] == v[0]:
            return v[1:-1]
        if v.lower() in ("true", "false"):
            return v.lower() == "true"
        if v.lower() in ("null", "~", ""):
            return None
        for cast in (int, float):
            try:
                return cast(v)
            except ValueError:
                pass
        return v

    def block(i, ind):
        if lines[i][1].startswith("- ") or lines[i][1] == "-":
            out = []
            while i < len(lines) and lines[i][0] == ind and (lines[i][1].startswith("- ") or lines[i][1] == "-"):
                rest = lines[i][1][1:].lstrip()
                if not rest:
                    v, i = block(i + 1, lines[i + 1][0])
                elif re.match(r"^[^\s:'\"][^:]*:(\s|$)", rest):
                    lines[i] = [ind + len(lines[i][1]) - len(rest), rest]
                    v, i = block(i, lines[i][0])
                else:
                    v, i = scalar(rest), i + 1
                out.append(v)
            return out, i
        out = {}
        while i < len(lines) and lines[i][0] == ind and not lines[i][1].startswith("- "):
            m = re.match(r"^([^:]+):(?:\s+(.*))?$", lines[i][1])
            if not m:
                raise SystemExit(f"config: cannot read line {lines[i][1]!r}")
            k, v = m.group(1).strip().strip("'\""), (m.group(2) or "").strip()
            i += 1
            if not v and i < len(lines) and (lines[i][0] > ind or (lines[i][0] == ind and lines[i][1].startswith("- "))):
                out[k], i = block(i, lines[i][0])
            else:
                out[k] = scalar(v)
        return out, i

    return block(0, lines[0][0])[0] if lines else {}


def cmd_add(ha, args):
    if args.config:
        tvs = load_config(args.config)
    else:
        flags = {k: getattr(args, k) for k in FIELDS if getattr(args, k, None) not in (None, "")}
        needed = {"media_player"} | (set() if args.skip_adb else {"address"})
        if (needed - set(flags) or not (flags.get("slug") or flags.get("name"))) and sys.stdin.isatty() and not args.no_input:
            tvs = []
            tv = interactive_tv(ha, flags)
            tvs.append(tv)
            while ask("Another TV? (y/n)", "n").lower().startswith("y"):
                tvs.append(interactive_tv(ha, {}))
        else:
            tvs = [flags]
    ok = True
    for tv in tvs:
        ok = add_one(ha, args, tv) and ok
    return 0 if ok else 1


# ---------------------------------------------------------------------------------------------------------
# list / remove
def found_setups(ha, state_dir):
    """{slug: {'automations': {entity_id: config}, 'script': bool, 'saved': dict|None}}"""
    out = {}
    for eid, c in ha.automation_configs().items():
        m = MARKER_RE.search(c.get("description") or "")
        if m:
            out.setdefault(m.group(1), {"automations": {}, "saved": None})["automations"][eid] = c
    for f in pathlib.Path(state_dir or HERE).glob("tv_setup.*.json"):
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
        except ValueError:
            continue
        if d.get("slug"):
            out.setdefault(d["slug"], {"automations": {}, "saved": None})["saved"] = d
    return out


def cmd_list(ha, args):
    setups = found_setups(ha, args.state_dir)
    if not setups:
        print("No TVs set up with tv_setup.py (no automation description carries the [house3d-tv:<slug>] marker).")
        return 0
    st = ha.states()
    cfg = ha.plan_cfg()
    plan = (cfg or {}).get("house3d_plan") or {}
    for slug, s in sorted(setups.items()):
        n = names(slug)
        d = s["saved"] or {}
        print(f"{slug}: {d.get('name') or ''}")
        if d:
            print(f"    TV {d.get('media_player')} at {d.get('address')}, remote {d.get('remote')}, lamp {d.get('light')}, "
                  f"soundbar {d.get('soundbar')}, volume {d.get('volume')}")
        else:
            print("    (no tv_setup.%s.json here: set up from another machine)" % slug)
        for eid, c in s["automations"].items():
            print(f"    {eid}: {(st.get(eid) or {}).get('state')}  ({c.get('alias')})")
        vs = "script." + n["volume"]
        print(f"    {vs}: {'present' if vs in st else 'missing'}; follow switch {n['follows']}: {(st.get(n['follows']) or {}).get('state', 'missing')}")
        linked = [i.get("id") for i in plan.get("lights") or [] if i.get("volumeScript") == vs
                  or (i.get("tvColour") or {}).get("interval") == n["interval"] or i.get("follow") == n["follows"]]
        print(f"    dashboard items: {', '.join(linked) or 'none'}")
    return 0


def cmd_remove(ha, args):
    slug = args.slug
    if slug_ok(slug):
        raise SystemExit("slug: " + slug_ok(slug))
    n = names(slug)
    sp = settings_path(slug, args.state_dir)
    saved = json.loads(sp.read_text(encoding="utf-8")) if sp.exists() else {}
    st = ha.states()
    steps = Steps()
    print(f"\n=== remove {saved.get('name') or slug} ({slug}) ===")
    autos = {}
    for aid in (n["keeper_id"], n["follow_id"]):
        c = ha.automation(aid)
        if c is not None:
            why = check_mine(c, slug, f"automation {aid}")
            if why:
                print("  " + why)
                return 1
            autos[aid] = c
    keeper = autos.get(n["keeper_id"])
    mp = saved.get("media_player")
    if not mp and keeper:
        try:
            mp = keeper["actions"][0]["target"]["entity_id"]
        except (KeyError, IndexError, TypeError):
            mp = None
    script_remote = saved.get("script_remote") or (f"{TV_DIR}/{pathlib.Path(saved['script']).name}" if saved.get("script") else None)
    if not script_remote and keeper:
        m = re.search(r"setsid nohup sh (\S+)", json.dumps(keeper))
        script_remote = m.group(1) if m else None
    # 1. the keeper first, so it cannot restart the watcher
    if n["keeper_id"] in autos:
        steps.add(f"delete automation {n['keeper_id']} ('{keeper.get('alias')}')",
                  lambda: ha.rest("DELETE", f"/api/config/automation/config/{n['keeper_id']}"))
    # 2. the TV
    address = args.address or saved.get("address")
    exe = None if args.skip_adb else find_adb(args.adb)
    stop = stop_cmd(script_remote, delete=True)
    if script_remote or keeper:
        if exe and address:
            adb = ADB(exe, address)
            steps.add(f"on the TV ({address}, adb): stop the watcher, delete {script_remote or 'its script'}, {CONF}, {PID}",
                      lambda: (adb.connect(), adb.shell(stop, timeout=20, check=False))[1])
        elif mp and (st.get(mp) or {}).get("state") not in (None, "unavailable"):
            steps.add(f"on the TV (through HA: androidtv.adb_command on {mp}): stop the watcher, delete "
                      f"{script_remote or 'its script'}, {CONF}, {PID}",
                      lambda: ha.service("androidtv", "adb_command", {"command": stop}, {"entity_id": mp}))
        else:
            steps.add(f"TV: cannot reach it (no adb/address and {mp or 'no media player'} unavailable); run on the TV: {stop}")
    # 3. the follow automation, the script, the helpers
    if n["follow_id"] in autos:
        steps.add(f"delete automation {n['follow_id']} ('{autos[n['follow_id']].get('alias')}')",
                  lambda: ha.rest("DELETE", f"/api/config/automation/config/{n['follow_id']}"))
    vcfg = ha.script(n["volume"])
    if vcfg is not None:
        why = check_mine(vcfg, slug, f"script.{n['volume']}")
        if why:
            print("  " + why)
            return 1
        steps.add(f"delete script.{n['volume']}", lambda: ha.rest("DELETE", f"/api/config/script/config/{n['volume']}"))
    for domain, eid in [("input_boolean", n["follows"]), ("input_number", n["interval"]), ("input_number", n["band"]),
                        ("input_select", n["target"]), ("input_select", n["fade"])]:
        if eid not in st:
            continue
        uid = (ha.registry().get(eid) or {}).get("unique_id")
        if not uid or (ha.registry().get(eid) or {}).get("platform") != domain:
            steps.add(f"helper {eid} is not a UI helper; remove it yourself")
            continue
        steps.add(f"delete helper {eid}", lambda domain=domain, uid=uid: ha.ws.call({"type": f"{domain}/delete", f"{domain}_id": uid}))
    # 4. the dashboard: only the fields that still hold what `add` wrote (earlier values come back)
    cfg = ha.plan_cfg()
    plan = (cfg or {}).get("house3d_plan")
    edits = []
    if plan:
        prev = saved.get("plan_prev") or {}
        for i in plan.get("lights") or []:
            iid = i.get("id")
            ours = {
                "remote": bool(saved.get("remote")) and i.get("remote") == saved.get("remote") and f"{iid}.remote" in prev,
                "volumeScript": i.get("volumeScript") == "script." + n["volume"],
                "tvColour": (i.get("tvColour") or {}).get("interval") == n["interval"],
                "follow": i.get("follow") == n["follows"],
            }
            for field, mine in ours.items():
                if not mine:
                    continue
                back = prev.get(f"{iid}.{field}")  # the value before `add`, or None = remove the field
                if field == "follow" and back and back not in st:
                    back = None  # that older switch is gone
                if field == "volumeScript" and back and back not in st:
                    back = None
                edits.append((iid, field, i.get(field), back))
        if edits:
            detail = [f"{iid}.{field}: {short(old)} -> {short(new)}" for iid, field, old, new in edits]
            steps.add("dashboard plan: unlink (re-read first; aborts if it changed; old plan -> house3d_plan_prev)",
                      lambda: write_plan(ha, plan, edits), detail)
    if sp.exists():
        steps.add(f"delete {sp}", lambda: sp.unlink())
    if not steps.items:
        print(f"Nothing of '{slug}' found.")
        return 0
    print("Plan of changes:")
    steps.show()
    if not args.apply:
        print("Dry run: nothing changed. Run again with --apply to make these changes.")
        return 0
    if not confirm(args, "Home Assistant"):
        print("Nothing changed.")
        return 1
    steps.run()
    print("Done.")
    return 0


# ---------------------------------------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser(description="Set up House 3D's TV colour watcher, TV remote and volume (see the top of this file).",
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p):
        g = p.add_mutually_exclusive_group()
        g.add_argument("--dry-run", action="store_true", help="only print the plan of changes (the default)")
        g.add_argument("--apply", action="store_true", help="make the changes")
        p.add_argument("--yes", action="store_true", help="with --apply: no confirmation prompt")
        p.add_argument("--show-config", action="store_true", help="print the full automation and script configs")
        p.add_argument("--adb", help="path to adb (default: adb on PATH)")
        p.add_argument("--skip-adb", action="store_true", help="no ADB: skip the TV-side steps")
        p.add_argument("--state-dir", help="where tv_setup.<slug>.json lives (default: next to this file)")

    a = sub.add_parser("add", help="set up a TV (interactive, flags, or --config)")
    common(a)
    a.add_argument("--config", help="YAML or JSON: one TV, a list, or {tvs: [...], <shared keys>}; keys as the flags (snake_case)")
    a.add_argument("--no-input", action="store_true", help="never ask; fail on missing answers")
    a.add_argument("--slug", help="short id: entity ids become input_boolean.<slug>_backlight_follows, script.<slug>_volume_step ...")
    a.add_argument("--name", help="display name (e.g. 'Living room TV')")
    a.add_argument("--address", help="the TV's ADB address, ip:5555")
    a.add_argument("--media-player", dest="media_player", help="the TV's media_player from the Android TV (androidtv) integration")
    a.add_argument("--remote", help="optional remote.* (Android TV Remote) for the D-pad")
    a.add_argument("--light", help="optional: the lamp that follows the picture (none = no colour watcher)")
    a.add_argument("--soundbar", help="optional soundbar / AVR media_player")
    a.add_argument("--volume", choices=list(ROUTES), help="where volume goes: " + "; ".join(f"{k} = {v}" for k, v in ROUTES.items()))
    a.add_argument("--script", help="the TV script to push (default tools/onn/topcolor_v2.sh; tools/onn/topcolor.sh = v1)")
    a.add_argument("--mode", choices=["auto", "rec", "cap"],
                   help="v2 capture: auto = 5/s screenrecord raw frames with a screencap fallback, rec = raw frames only, "
                        "cap = screencap only (~1/s). Default: what `probe` verifies on the TV (auto), else cap")
    a.add_argument("--flip", type=int, choices=[0, 1], help="v2: 1 if the probe shows raw frames arrive bottom row first")
    a.add_argument("--interval", type=float, help="new interval helper: v2 = extra seconds between screencap samples (default 0), v1 = seconds between samples (default 1)")
    a.add_argument("--band", type=int, help="new band helper: v2 = soft band depth %% (default 10), v1 = top band %% (default 15)")
    a.add_argument("--ha-host", dest="ha_host", help="Home Assistant's IP as the TV reaches it (default: found from HA)")
    a.add_argument("--ha-port", dest="ha_port", type=int, help="Home Assistant's port (default 8123)")
    a.add_argument("--tv-item", dest="tv_item", help="the plan item id of the TV (default: found by its link)")
    a.add_argument("--light-item", dest="light_item", help="the plan item id of the lamp (default: found by its link)")
    a.add_argument("--min-brightness", dest="min_brightness", type=int, help="lamp brightness floor 0-255 (default 13 with v2, which keeps 64 itself while following; 64 with v1)")
    a.add_argument("--volume-step", dest="volume_step", type=float, help="soundbar route: volume_set step (default 0.02)")
    l = sub.add_parser("list", help="TVs set up by this tool")
    l.add_argument("--state-dir")
    r = sub.add_parser("remove", help="delete what `add` made for <slug>")
    common(r)
    r.add_argument("slug")
    r.add_argument("--address", help="the TV's ADB address (default: from tv_setup.<slug>.json)")
    args = ap.parse_args(argv)

    url = os.environ.get("HASS_URL", "http://homeassistant.local:8123")
    token = os.environ.get("HASS_TOKEN")
    if not token:
        raise SystemExit("Set HASS_URL and HASS_TOKEN (a long-lived access token: your HA profile -> Security).")
    ha = HA(url, token)
    if args.cmd == "add":
        return cmd_add(ha, args)
    if args.cmd == "list":
        return cmd_list(ha, args)
    return cmd_remove(ha, args)


if __name__ == "__main__":
    sys.exit(main())
