"""House 3D scan worker: runs on the PC with the GPU.

Polls Home Assistant for scan jobs queued from the dashboard's "Scan a room" page, downloads
their photos, runs the pipeline (reconstruct.py -> place.py) against the plan currently saved in
Home Assistant, and writes the proposal back into the job, where the editor shows it for review.

  HASS_URL=http://homeassistant.local:8123 HASS_TOKEN=... python worker.py [--once]
  (tools/pipeline/worker.ps1 passes both on from the environment)
"""
import base64, json, os, pathlib, socket, struct, subprocess, sys, time, traceback, urllib.parse, urllib.request

URL = os.environ.get("HASS_URL", "http://homeassistant.local:8123").rstrip("/")
TOKEN = os.environ["HASS_TOKEN"]
ROOT = pathlib.Path(__file__).resolve().parents[2]
PY = sys.executable
JOBS, PLAN = "house3d-scans", "house3d-data"
WORK = ROOT / "build" / "scans"


class WS:
    """Minimal websocket client for Home Assistant's /api/websocket (stdlib only)."""
    def __init__(self):
        u = urllib.parse.urlparse(URL)
        self.s = socket.create_connection((u.hostname, u.port or 80), timeout=60)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall((f"GET /api/websocket HTTP/1.1\r\nHost: {u.hostname}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        hdr = b""
        while b"\r\n\r\n" not in hdr:
            hdr += self.s.recv(1)
        self.buf, self.id = b"", 0
        self.recv()
        self.send({"type": "auth", "access_token": TOKEN})
        r = self.recv()
        if r.get("type") != "auth_ok":
            raise SystemExit(f"Home Assistant refused the token: {r}")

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
            if n == 126: n = struct.unpack(">H", self._read(2))[0]
            elif n == 127: n = struct.unpack(">Q", self._read(8))[0]
            data += self._read(n)
            if b0 & 0x80:
                return json.loads(data)

    def call(self, msg):
        self.id += 1
        self.send(dict(msg, id=self.id))
        while True:
            r = self.recv()
            if r.get("id") == self.id:
                if not r.get("success", True):
                    raise RuntimeError(r.get("error"))
                return r.get("result")


def update_job(ws, job_id, **fields):
    cfg = ws.call({"type": "lovelace/config", "url_path": JOBS})       # read-modify-write
    for j in cfg.get("jobs", []):
        if j["id"] == job_id:
            j.update(fields)
    ws.call({"type": "lovelace/config/save", "url_path": JOBS, "config": cfg})


def download(name, dest):
    req = urllib.request.Request(f"{URL}/media/local/house3d/scans/{urllib.parse.quote(name)}",
                                 headers={"Authorization": f"Bearer {TOKEN}"})
    with urllib.request.urlopen(req, timeout=120) as r, open(dest, "wb") as f:
        f.write(r.read())


def run(*args):
    print("  $", " ".join(map(str, args)), flush=True)
    p = subprocess.run([PY, *map(str, args)], capture_output=True, text=True, encoding="utf-8", errors="replace")
    tail = "\n".join(l for l in (p.stdout + p.stderr).splitlines() if "arn" not in l)[-1500:]
    print(tail, flush=True)
    if p.returncode != 0:
        raise RuntimeError(f"{pathlib.Path(args[0]).name} failed: {tail[-300:]}")


def process(ws, job):
    jid, room = job["id"], job["room"]
    print(f"job {jid}: {room}, {len(job['files'])} photos", flush=True)
    update_job(ws, jid, status="processing", started=time.strftime("%Y-%m-%dT%H:%M:%S"))
    work = WORK / jid
    raw, jpg = work / "raw", work / "jpg"
    raw.mkdir(parents=True, exist_ok=True)
    for f in job["files"]:
        download(f, raw / f)
    run(ROOT / "tools/pipeline/heic2jpg.py", raw, jpg)
    # the plan to compare against: the one saved in Home Assistant, else the bundled one
    try:
        plan = ws.call({"type": "lovelace/config", "url_path": PLAN}).get("house3d_plan")
    except Exception:
        plan = None
    plan = plan or json.loads((ROOT / "web/public/plans/apartment.json").read_text(encoding="utf-8"))
    (work / "plan.json").write_text(json.dumps(plan), encoding="utf-8")
    ceiling = plan.get("wallHeight", 2.6)
    run(ROOT / "tools/pipeline/reconstruct.py", jpg, work, "--ceiling", ceiling)
    run(ROOT / "tools/pipeline/place.py", work, jpg, work / "plan.json", room, "--out", work / "proposal.json",
        "--debug", work / "overlay.png")
    proposal = json.loads((work / "proposal.json").read_text())
    update_job(ws, jid, status="done", proposal=proposal, finished=time.strftime("%Y-%m-%dT%H:%M:%S"))
    print(f"job {jid}: done, {len(proposal['moves'])} moves, {len(proposal['adds'])} additions", flush=True)


def main(once=False):
    while True:
        try:
            ws = WS()
            cfg = ws.call({"type": "lovelace/config", "url_path": JOBS})
            for job in [j for j in cfg.get("jobs", []) if j.get("status") == "queued"]:
                try:
                    process(ws, job)
                except Exception as e:
                    traceback.print_exc()
                    update_job(ws, job["id"], status="error", error=str(e)[:300])
            ws.s.close()
        except Exception as e:
            print("poll failed:", e, flush=True)
        if once:
            return
        time.sleep(20)


if __name__ == "__main__":
    main(once="--once" in sys.argv)
