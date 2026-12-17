#!/usr/bin/env python3
"""
End-to-end test of the Payra bridge against the pretend drone. No aircraft, no browser.

    python operator/tests/test_bridge.py            ArduPilot dialect
    python operator/tests/test_bridge.py --px4      PX4 dialect

It starts payra_bridge.py and sim_drone.py on private ports, talks to the bridge over its WebSocket
and HTTP exactly as the pages do, and flies: the control lock, take-off, 'fly here', keyboard flying,
flight modes, a planned mission (upload, read-back, flight, download), a digital twin, one whole delivery
with nobody at the controls, and one where an operator steps in and the rope is cut. It proves the bridge and the pretend drone agree; it does not prove a real
autopilot does. Exit code 0 means every check passed.
"""
import asyncio
import base64
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

import websockets

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
OP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(OP)
PX4 = "--px4" in sys.argv
HTTP, WS, LINK = (8192, 8892, 57702) if PX4 else (8191, 8891, 57701)
TMP = tempfile.mkdtemp(prefix="payra-test-")
KEYFILE = os.path.join(TMP, "drone_key.txt")
open(KEYFILE, "w").write("drone-key-for-tests\n")
env = dict(os.environ, GCS_TOKEN="operator-key-for-tests", PAYRA_DRONE_KEY="drone-key-for-tests", PYTHONUNBUFFERED="1")
log = open(os.path.join(TMP, "processes.log"), "w")
bridge = subprocess.Popen([sys.executable, os.path.join(OP, "payra_bridge.py"), f"tcp:127.0.0.1:{LINK}", "--http-port", str(HTTP),
                           "--ws-port", str(WS), "--host", "127.0.0.1", "--load-seconds", "4", "--data", os.path.join(TMP, "data")],
                          env=env, stdout=log, stderr=subprocess.STDOUT)
sim = subprocess.Popen([sys.executable, os.path.join(OP, "sim_drone.py"), "--link", f"tcpin:127.0.0.1:{LINK}", "--fast", "10",
                        "--bridge", f"http://127.0.0.1:{HTTP}", "--drone-key-file", KEYFILE] + (["--px4"] if PX4 else []),
                       env=env, stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, text=True)

fails, passed = [], 0
M_PER_DEG = 111195.0


def ok(cond, msg):
    global passed
    print(("ok   " if cond else "FAIL ") + msg)
    if cond:
        passed += 1
    else:
        fails.append(msg)


def http(method, path, body=None, headers=None):
    req = urllib.request.Request(f"http://127.0.0.1:{HTTP}{path}", method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers=dict(headers or {}, **({"Content-Type": "application/json"} if body is not None else {})))
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if r.headers.get("Content-Type", "").startswith("application/json") else raw)
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw


def offset(lat, lon, north, east):
    return lat + north / M_PER_DEG, lon + east / (M_PER_DEG * math.cos(math.radians(lat)))


def metres(lat1, lon1, lat2, lon2):
    return math.hypot((lat2 - lat1) * M_PER_DEG, (lon2 - lon1) * M_PER_DEG * math.cos(math.radians(lat1)))


PAD = (23.774219, 90.427462)              # where the pretend drone starts: its restaurant's (Handi & Dum's) pad


class Client:
    """One page's connection to the bridge."""

    def __init__(self, ws):
        self.ws, self.state, self.texts = ws, {}, []
        self.seen = {"orders": None, "alerts": None, "flight": {}, "auth": None, "plan": None, "rejected": None, "hello": None}

    async def pump(self, seconds=0.0, until=None, limit=40.0):
        end = time.time() + (limit if until else seconds)
        while time.time() < end:
            try:
                m = json.loads(await asyncio.wait_for(self.ws.recv(), 0.2))
            except asyncio.TimeoutError:
                if until and until():
                    return True
                continue
            t = m.get("type")
            if t == "state":
                self.state.update(m)
            elif t == "orders":
                self.seen["orders"] = m["orders"]
            elif t == "alerts":
                self.seen["alerts"] = m["alerts"]
            elif t == "alert":
                self.seen["alerts"] = [m["alert"]] + [a for a in (self.seen["alerts"] or []) if a["id"] != m["alert"]["id"]]
            elif t == "flight":
                self.seen["flight"] = m
            elif t == "plan":
                self.seen["plan"] = m
            elif t == "plan_rejected":
                self.seen["rejected"] = m
            elif t in ("auth", "hello"):
                self.seen[t] = m
            elif t == "text":
                self.texts.append(m["text"])
            if until and until():
                return True
        return bool(until and until()) if until else True

    async def send(self, **c):
        await self.ws.send(json.dumps(c))

    def flight(self):
        return self.seen["flight"].get("state")

    def said(self, words):
        return any(words in t for t in self.texts)


async def connect():
    c = Client(await websockets.connect(f"ws://127.0.0.1:{WS}"))
    await c.pump(until=lambda: c.seen["hello"] and c.state.get("type"), limit=5)
    return c


async def signed_in():
    c = await connect()
    await c.send(cmd="auth", token="operator-key-for-tests")
    await c.pump(until=lambda: c.seen["auth"] and c.seen["auth"].get("ok") and c.seen["orders"] is not None, limit=5)
    return c


async def run():
    for _ in range(80):
        try:
            if http("GET", "/api/hello")[0] == 200:
                break
        except Exception:
            await asyncio.sleep(0.25)
    st, hello = http("GET", "/api/hello")
    ok(st == 200 and hello["payra"] is True, "bridge answers /api/hello")
    ok(all(http("GET", p)[0] == 404 for p in ("/operator/payra_bridge.py", "/operator/operator_token.txt", "/operator/data/orders.json",
                                              "/operator/tests/test_bridge.py", "/operator/README.md", "/customer/../operator/drone_key.txt")),
       "scripts, keys, tests and stored data are never served")
    ok(http("GET", "/customer/index.html")[0] == 200, "customer site is served")
    if os.path.exists(os.path.join(REPO, "pilot", "index.html")):
        ok(http("GET", "/pilot/")[0] == 200 and http("GET", "/")[0] in (200, 302), "pilot site is served, and / leads to it")

    a = await connect()
    ok(bool(a.seen["hello"].get("you")) and "pilot" in a.seen["hello"]["features"] and a.seen["hello"]["limits"]["max_alt"] == 61,
       "hello gives this page an id, the features and the limits")
    ok(await a.pump(until=lambda: a.state.get("hb_age") is not None and a.state.get("lat") is not None, limit=25), "drone found; telemetry flowing")
    s = a.state
    ok(s["autopilot"] == ("PX4" if PX4 else "ArduPilot") and s["link"]["via"] == "tcp" and s["vehicle"]["frame"] == "Hexacopter",
       f"autopilot {s['autopilot']}, {s['vehicle']['frame']}, via {s['link']['via']}")
    ok(await a.pump(until=lambda: (a.state["vehicle"] or {}).get("firmware") == ("PX4 1.15.0" if PX4 else "ArduCopter 4.5.7"), limit=8),
       f"firmware version read: {a.state['vehicle'].get('firmware')}")
    ok(await a.pump(until=lambda: a.state["roll_deg"] is not None and a.state["rc_rssi"] == 81 and a.state["satellites"] == 14
                    and a.state["hdop"] == 0.8, limit=8),
       f"attitude, RC link ({a.state['rc_rssi']}), satellites and HDOP reported")
    ok(a.state["modes"] == (["Position", "Altitude", "Hold", "Mission", "Return", "Land"] if PX4 else
                            ["LOITER", "POSHOLD", "ALT_HOLD", "GUIDED", "AUTO", "BRAKE", "RTL", "SMART_RTL", "LAND"]), "the right flight modes offered")
    ok(abs(a.state["pad"]["lat"] - PAD[0]) < 1e-5, "the drone's pad taken from where it stands")

    # ---------------------------------------------------------------- control
    await a.send(cmd="takeoff", alt=20)
    await a.pump(1.0)
    ok(not a.state["armed"] and a.said("View only"), "view-only pages cannot fly")
    a = await signed_in()
    b = await signed_in()
    await a.send(cmd="takeoff", alt=20)
    ok(await a.pump(until=lambda: a.said("Take control first"), limit=4) and not a.state["armed"], "flying needs control, even for an operator")
    await a.send(cmd="control_take", name="Tasneem")
    ok(await a.pump(until=lambda: (a.state.get("control") or {}).get("id") == a.seen["hello"]["you"], limit=4)
       and a.state["control"]["name"] == "Tasneem", "pilot takes control; every page sees who has it")
    await b.send(cmd="control_take", name="Sajid")
    ok(await b.pump(until=lambda: b.said("Tasneem has control"), limit=4), "a second pilot is told someone else has control")
    await b.send(cmd="arm")
    ok(await b.pump(until=lambda: b.said("Tasneem has control"), limit=4) and not b.state["armed"], "…and cannot fly")

    # ---------------------------------------------------------------- take-off, fly here, keyboard, modes
    await a.send(cmd="takeoff", alt=80)
    ok(await a.pump(until=lambda: a.said("between 2 and 61 m"), limit=4), "take-off above the 61 m ceiling refused")
    await a.send(cmd="takeoff", alt=20)
    ok(await a.pump(until=lambda: a.state["armed"] and (a.state["alt_m"] or 0) >= 18, limit=30),
       f"takes off to 20 m (mode {a.state['mode']}, {a.state['alt_m']} m)")
    ok(await a.pump(until=lambda: a.said("Holding at"), limit=10) and a.state["flying"], "reports holding at height")
    tgt = offset(a.state["lat"], a.state["lon"], 120, 90)
    await a.send(cmd="goto", lat=tgt[0], lon=tgt[1], alt=25)
    ok(await a.pump(until=lambda: metres(a.state["lat"], a.state["lon"], *tgt) < 2 and abs(a.state["alt_m"] - 25) < 1, limit=40),
       f"'fly here' goes 150 m and arrives within 2 m at 25 m ({metres(a.state['lat'], a.state['lon'], *tgt):.1f} m off)")
    ok(a.state["mode"] == ("Hold" if PX4 else "GUIDED"), f"…in {a.state['mode']}")
    far = offset(a.state["lat"], a.state["lon"], 3000, 0)
    await a.send(cmd="goto", lat=far[0], lon=far[1], alt=25)
    ok(await a.pump(until=lambda: a.said("goes at most 2000 m"), limit=4), "'fly here' further than 2 km refused")
    if not PX4:
        start, head0 = (a.state["lat"], a.state["lon"]), a.state["heading_deg"]
        for _ in range(25):                                     # 2.5 s of "W" at 2 m/s (the drone runs 10x faster)
            await a.send(cmd="nudge", fwd=2, right=0, down=0, yaw=0)
            await a.pump(0.1)
        moved = metres(*start, a.state["lat"], a.state["lon"])
        brg = math.degrees(math.atan2((a.state["lon"] - start[1]) * math.cos(math.radians(start[0])), a.state["lat"] - start[0])) % 360
        ok(moved > 10 and abs(((brg - head0 + 540) % 360) - 180) < 15, f"keyboard 'forward' moves it {moved:.0f} m the way it faces")
        ok(await a.pump(until=lambda: a.state["groundspeed_mps"] is not None and a.state["groundspeed_mps"] < 0.3, limit=4),
           "letting go stops it (dead man)")
        for _ in range(15):
            await a.send(cmd="nudge", fwd=0, right=0, down=0, yaw=40)
            await a.pump(0.1)
        await a.pump(0.6)
        turned = abs(((a.state["heading_deg"] - head0 + 540) % 360) - 180)
        ok(turned > 20, f"keyboard 'turn' yaws it {turned:.0f} degrees")
        alt0 = a.state["alt_m"]
        for _ in range(12):
            await a.send(cmd="nudge", fwd=0, right=0, down=-1, yaw=0)
            await a.pump(0.1)
        await a.pump(0.6)
        ok(a.state["alt_m"] > alt0 + 3, f"keyboard 'up' climbs ({alt0:.0f} -> {a.state['alt_m']:.0f} m)")
        await a.send(cmd="mode", mode="LOITER")
        ok(await a.pump(until=lambda: a.state["mode"] == "LOITER", limit=5), "mode menu: LOITER")
        await a.send(cmd="mode", mode="ACRO")
        ok(await a.pump(until=lambda: a.said("isn't offered"), limit=4), "modes that need RC sticks are not offered")
        await a.send(cmd="hover")
        ok(await a.pump(until=lambda: a.state["mode"] == "GUIDED", limit=5), "Hover: GUIDED, holding here")
    else:
        await a.send(cmd="nudge", fwd=2)
        ok(await a.pump(until=lambda: a.said("Keyboard flying needs ArduPilot"), limit=4), "keyboard flying explained as ArduPilot-only")
        await a.send(cmd="mode", mode="Position")
        ok(await a.pump(until=lambda: a.state["mode"] == "Position", limit=5), "mode menu: Position")
        await a.send(cmd="hover")
        ok(await a.pump(until=lambda: a.state["mode"] == "Hold", limit=5), "Hover: Hold")

    # ---------------------------------------------------------------- a planned mission
    here = (a.state["lat"], a.state["lon"])
    pts = [offset(*here, n, e) for n, e in ((60, 0), (60, 80), (0, 80), (-40, 40))]
    bad = [{"cmd": "waypoint", "lat": pts[0][0], "lon": pts[0][1], "alt": 80}]
    await a.send(cmd="plan_upload", name="Bad", items=bad)
    ok(await a.pump(until=lambda: a.seen["rejected"] is not None, limit=5) and "between 2 and 61" in a.seen["rejected"]["errors"][0],
       "a mission above the ceiling is refused, with the reason")
    plan = [{"cmd": "speed", "speed": 6}, {"cmd": "waypoint", "lat": pts[0][0], "lon": pts[0][1], "alt": 30},
            {"cmd": "waypoint", "lat": pts[1][0], "lon": pts[1][1], "alt": 35, "hold": 2},
            {"cmd": "loiter_time", "lat": pts[2][0], "lon": pts[2][1], "alt": 35, "hold": 3},
            {"cmd": "waypoint", "lat": pts[3][0], "lon": pts[3][1], "alt": 30}]
    await a.send(cmd="plan_upload", name="Survey square", items=plan)
    ok(await a.pump(until=lambda: a.flight() == "ready", limit=20), f"planned mission sent and read back: {a.seen['flight'].get('message')}")
    f = a.seen["flight"]
    ok(f["leg"] == "plan" and f["name"] == "Survey square" and f["total"] == 5 and len(f["path"]) == 4 and f["blockers"] == [],
       "the flight shows name, 5 items, 4 positions to draw, nothing in the way")
    await b.send(cmd="flight_start")
    ok(await b.pump(until=lambda: b.said("Tasneem has control"), limit=4), "only the pilot in control may start it")
    await a.send(cmd="flight_start")
    ok(await a.pump(until=lambda: a.flight() == "running", limit=15), f"mission started ({a.state['mode']})")
    ok(await a.pump(until=lambda: (a.seen["flight"].get("current") or 0) >= 3, limit=40), "progress: past the second waypoint")
    ok(await a.pump(until=lambda: a.flight() == "complete", limit=90), f"mission complete: {a.seen['flight'].get('message')}")
    await a.pump(1.0)
    ok(metres(a.state["lat"], a.state["lon"], *pts[3]) < 1.0 and abs(a.state["alt_m"] - 30) < 0.6,
       f"settles on the last waypoint ({metres(a.state['lat'], a.state['lon'], *pts[3]):.1f} m off)")
    await a.send(cmd="plan_download")
    ok(await a.pump(until=lambda: a.seen["plan"] is not None, limit=15), "mission read back from the drone")
    got = a.seen["plan"]["items"]
    ok([i["cmd"] for i in got] == ["speed", "waypoint", "waypoint", "loiter_time", "waypoint"]
       and abs(got[2]["lat"] - pts[1][0]) < 1e-6 and got[2]["alt"] == 35 and got[2]["hold"] == 2 and got[3]["hold"] == 3,
       "…and it is the same mission: commands, positions, heights, waits")

    # ---------------------------------------------------------------- the digital twin
    t = await signed_in()
    await t.send(cmd="twin_hello", name="Gazebo twin", viewer="http://127.0.0.1:9090/")
    ok(await a.pump(until=lambda: (a.state.get("twin") or {}).get("name") == "Gazebo twin", limit=4)
       and a.state["twin"]["viewer"] == "http://127.0.0.1:9090/", "a twin connects; pages see its name and viewer address")
    lat, lon = offset(a.state["lat"], a.state["lon"], 3, 4)
    for _ in range(5):
        await t.send(cmd="twin_state", lat=lat, lon=lon, alt_m=a.state["alt_m"], heading_deg=90, health="ok", note="mirroring")
        await a.pump(0.15)
    ok(await a.pump(until=lambda: 3 < ((a.state["twin"] or {}).get("divergence_m") or 0) < 8 and a.state["twin"]["age"] is not None, limit=4),
       f"its pose comes back with the gap to the real drone: {(a.state['twin'] or {}).get('divergence_m')} m")
    await t.send(cmd="twin_event", level="warn", text="predicted wind drift 2 m")
    ok(await a.pump(until=lambda: a.said("Twin: predicted wind drift"), limit=4), "twin events reach the pilot")
    await t.ws.close()
    ok(await a.pump(until=lambda: a.state.get("twin") is None, limit=4), "twin gone when it disconnects")

    # ---------------------------------------------------------------- home, then hand control back
    await a.send(cmd="rtl")
    ok(await a.pump(until=lambda: not a.state["armed"], limit=90), "Return: flies home, lands, disarms")
    ok(metres(a.state["lat"], a.state["lon"], *PAD) < 2, "…on its pad")
    await a.send(cmd="control_release")
    ok(await a.pump(until=lambda: a.state.get("control") is None, limit=4), "control released")
    await b.send(cmd="control_take", name="Sajid")
    ok(await b.pump(until=lambda: (b.state.get("control") or {}).get("name") == "Sajid", limit=4), "the next pilot can take it")
    await a.send(cmd="control_take", name="Tasneem", force=True)
    ok(await a.pump(until=lambda: (a.state.get("control") or {}).get("name") == "Tasneem" and a.said("from Sajid"), limit=4),
       "taking over is possible on purpose, and announced")
    await b.ws.close()
    await a.send(cmd="control_release")
    await a.pump(until=lambda: a.state.get("control") is None, limit=4)

    # ---------------------------------------------------------------- a delivery with nobody at the controls
    o = await signed_in()
    # An order from another restaurant: its own drones deliver it, not this one, which stands 330 m away.
    far = {"id": "PY-9000", "customer": "Admin", "markerId": 0, "total": 438, "grams": 790,
           "rest": {"id": "smash-para", "name": "Smash Para", "lat": PAD[0] - 0.0018, "lng": PAD[1] + 0.0026},
           "drop": {"lat": PAD[0] - 0.0027, "lng": PAD[1] - 0.0020, "line": "House 12", "spot": "rooftop", "storeys": 5, "source": "gps", "accuracy": 4},
           "items": [{"name": "Single smash", "qty": 2}]}
    bad = lambda **d: dict(far, id="PY-8999", drop=dict(far["drop"], **d))
    ok(http("POST", "/api/orders", bad(spot="balcony"))[0] == 400, "no deliveries to a balcony")
    ok(http("POST", "/api/orders", bad(storeys=0))[0] == 400, "a rooftop order needs the building's storeys")
    st_, ans_ = http("POST", "/api/orders", bad(storeys=15))
    ok(st_ == 400 and "too high" in ans_.get("error", ""), "a 15-storey roof is refused: above the 61 m ceiling")
    ok(http("POST", "/api/orders", far)[0] == 201, "an order from a restaurant across the area accepted")
    stage_of = lambda oid: next((x["stage"] for x in (o.seen["orders"] or []) if x["id"] == oid), None)
    await o.pump(6)
    ok(stage_of("PY-9000") == "placed", "…but it waits: this drone stands 330 m from that restaurant")
    # An order from the drone's own restaurant: its pad is 2 m from the pin the customer site has for it.
    rest = offset(*PAD, 1.5, -1.2)
    order = {"id": "PY-9001", "customer": "Admin", "markerId": 0, "total": 438, "grams": 790,
             "rest": {"id": "handi-dum", "name": "Handi & Dum", "lat": rest[0], "lng": rest[1]},
             "drop": {"lat": PAD[0] - 0.0027, "lng": PAD[1] - 0.0020, "line": "House 12", "spot": "rooftop", "storeys": 5, "source": "gps", "accuracy": 4},
             "items": [{"name": "Mutton kacchi biryani", "qty": 2}]}
    ok(http("POST", "/api/orders", order)[0] == 201 and http("POST", "/api/orders", order)[0] == 409, "customer order accepted; duplicate refused")
    stage = lambda: stage_of("PY-9001")
    auto = lambda: o.state.get("auto") or {}
    ok(await o.pump(until=lambda: stage() == "accepted", limit=5), "accepted by itself; the kitchen packs the food")
    for c in (dict(cmd="order_stage", id="PY-9001", stage="cancelled"), dict(cmd="flight_send", order="PY-9001", leg="deliver"),
              dict(cmd="flight_start"), dict(cmd="auto_pause")):
        o.texts.clear()
        await o.send(**c)
        ok(await o.pump(until=lambda: o.said("Take control first"), limit=4), f"an operator who hasn't taken control can't: {c['cmd']}")
    ok(await o.pump(until=lambda: o.flight() == "ready" and o.seen["flight"]["leg"] == "deliver", limit=20), "loading time over: the flight is sent and checked")
    ok(await o.pump(until=lambda: stage() == "waiting", limit=5), "food loaded: the customer's 5-minute window opens")
    st_w, mine = http("GET", "/api/orders/PY-9001")
    ok(st_w == 200 and mine.get("stage") == "waiting" and 290 < mine.get("window_left", 0) <= 300, f"the customer sees the countdown ({mine.get('window_left')} s)")
    await o.pump(2)
    ok(o.flight() == "ready" and stage() == "waiting", "the drone stays on the pad until the customer is at the marker")
    ok(http("POST", "/api/orders/PY-9001/cancel")[0] == 409, "too late to cancel once the food is loaded")
    ok(http("POST", "/api/orders/PY-9001/here")[0] == 200, "customer presses 'I'm at my marker'")
    ok(await o.pump(until=lambda: stage() == "to_customer", limit=20), "food on board: the drone takes off from the restaurant by itself")
    ok(not o.said("Somebody is flying"), "…and doesn't mistake its own take-off for a pilot's")
    ok(await o.pump(until=lambda: stage() == "at_customer" and o.flight() == "complete", limit=150), "holds above the customer")
    off = metres(o.state["lat"], o.state["lon"], order["drop"]["lat"], order["drop"]["lng"])
    ok(off < 1.5 and abs(o.state["alt_m"] - 26.0) < 1.2, f"hovering {off:.1f} m from the pin at {o.state['alt_m']:.1f} m (roof of a 5-storey building + 10 m)")
    if PX4:
        # Without the Gazebo twin nothing drives a winch on PX4: it must stop and ask, not guess.
        ok(await o.pump(until=lambda: auto().get("paused"), limit=30), f"no winch to drive: it holds and asks ({auto().get('text', '')[:50]}…)")
        await o.send(cmd="control_take", name="Operator")
        await o.send(cmd="flight_send", order="PY-9001", leg="return")
    else:
        ok(await o.pump(until=lambda: stage() == "lowering", limit=15), "steady above the marker: the box goes down by itself")
        ok(await o.pump(until=lambda: stage() == "released", limit=40), "and stops at the marker")
# What the bridge itself saw when it stopped: at 10x speed the rope runs 2.5 m between two of the drone's reports.
        down = next((t for t in o.texts if "the box is down" in t), "")
        out, below = ([float(x) for x in re.findall(r"([0-9.]+) m", down)] + [0, 0])[:2]
        ok(9.0 < below < 11.0 and below - 0.5 <= out <= below + 3.2, f"…not at the street, 26 m below: {down}")
        ok(await o.pump(until=lambda: http("GET", "/api/orders/PY-9001")[1].get("raising"), limit=15), "the customer sees the box going back up")
    ok(await o.pump(until=lambda: stage() == "returning", limit=60), "it flies back" + ("" if PX4 else " by itself"))
    ok((o.state.get("tether_m") or 0) <= 0.3, "with the rope wound in")
    ok(await o.pump(until=lambda: stage() == "done" and not o.state["armed"], limit=150), "back at the restaurant; order done")
    ok(metres(o.state["lat"], o.state["lon"], *PAD) < 2, "…on the pad it took off from")
    if PX4:
        return

    # ---------------------------------------------------------------- an operator steps in, and a thief
    ok(http("POST", "/api/orders", dict(order, id="PY-9002"))[0] == 201, "a second order")
    await o.send(cmd="control_take", name="Operator")
    await o.pump(until=lambda: (o.state.get("control") or {}).get("name") == "Operator", limit=4)
    stage = lambda: stage_of("PY-9002")
    await o.send(cmd="order_stage", id="PY-9002", stage="released")
    await o.pump(1)
    ok(stage() in ("placed", "accepted", "waiting"), "nobody can skip a delivery's steps")
    await o.send(cmd="flight_send", order="PY-9002", leg="deliver")
    ok(await o.pump(until=lambda: stage() == "to_customer", limit=30), "in control, the operator sends the drone by hand")
    await o.send(cmd="order_stage", id="PY-9002", stage="cancelled")
    await o.pump(1)
    ok(stage() == "to_customer", "an order in the air can't be cancelled")
    await o.send(cmd="auto_pause")
    ok(await o.pump(until=lambda: o.flight() == "paused", limit=10), "paused on the way")
    await o.send(cmd="auto_resume")
    ok(await o.pump(until=lambda: o.flight() == "running", limit=10), "and continued")
    ok(await o.pump(until=lambda: stage() == "lowering" and (o.state.get("tether_m") or 0) > 1.5, limit=150), "the box goes down")
    await o.send(cmd="hold")
    ok(await o.pump(until=lambda: auto().get("paused"), limit=5), f"'hold' stops the delivery: {auto().get('text')}")
    await o.pump(1.5)
    out = o.state["tether_m"]
    await o.pump(1.5)
    ok(abs(o.state["tether_m"] - out) < 0.05 and stage() == "lowering", f"the winch stands still at {out} m")
    await o.send(cmd="auto_resume")
    ok(await o.pump(until=lambda: (o.state.get("tether_m") or 0) > out + 1, limit=20), "and goes on when told to")
    sim.stdin.write("theft\n")
    sim.stdin.flush()
    ok(await o.pump(until=lambda: o.seen["alerts"] and any(x["photos"] for x in o.seen["alerts"]), limit=20), "theft alert arrives with photographs")
    al = o.seen["alerts"][0]
    ok(len(al["photos"]) == 4 and al["order"] == "PY-9002" and len(o.seen["alerts"]) == 1, "4 photos, the order, one alert for both reports")
    st2, img = http("GET", f"/api/alerts/{al['id']}/{al['photos'][0]}", headers={"X-Operator-Key": "operator-key-for-tests"})
    ok(st2 == 200 and img[:4] == b"\x89PNG" and http("GET", f"/api/alerts/{al['id']}/{al['photos'][0]}")[0] == 403, "photos need the operator key")
    # The Pi's face / head crops follow, to the same alert
    crop = base64.b64encode(img).decode()
    st3, _ = http("POST", f"/api/alerts/{al['id']}/evidence", {"people": 2, "photos": [crop, crop]})
    ok(st3 == 403, "evidence needs the drone key")
    st3, ans = http("POST", f"/api/alerts/{al['id']}/evidence", {"people": 2, "note": "2 people", "photos": [crop, crop]},
                    headers={"X-Payra-Drone-Key": "drone-key-for-tests"})
    ok(st3 == 201 and ans.get("evidence") == 2, "evidence accepted with the drone key")
    ok(await o.pump(until=lambda: (o.seen["alerts"][0].get("evidence") or []) and o.seen["alerts"][0].get("people") == 2, limit=10),
       "the console hears of the evidence and the people count")
    st4, img2 = http("GET", f"/api/alerts/{al['id']}/evidence-1.png", headers={"X-Operator-Key": "operator-key-for-tests"})
    ok(st4 == 200 and img2[:4] == b"\x89PNG", "evidence crops served with the operator key")
    ok(http("POST", "/api/alerts/20000101-000000-abcd/evidence", {"photos": []},
            headers={"X-Payra-Drone-Key": "drone-key-for-tests"})[0] == 404, "evidence for an unknown alert: 404")
    ok(await o.pump(until=lambda: stage() == "returning", limit=60), "rope cut: after the photographs it flies home by itself")
    ok(await o.pump(until=lambda: stage() == "done" and not o.state["armed"], limit=150), "and lands")

    # ---------------------------------------------------------------- called off on the pad
    ok(http("POST", "/api/orders", dict(order, id="PY-9003"))[0] == 201, "a third order")
    ok(await o.pump(until=lambda: stage_of("PY-9003") == "waiting", limit=30), "waits for its customer")
    await o.send(cmd="order_stage", id="PY-9003", stage="cancelled")
    ok(await o.pump(until=lambda: stage_of("PY-9003") == "cancelled" and o.flight() == "idle", limit=10), "cancelled by the operator; its flight is taken off the drone")


try:
    asyncio.run(asyncio.wait_for(run(), 900))
except Exception as e:
    fails.append(f"EXCEPTION {e!r}")
    import traceback
    traceback.print_exc()
finally:
    for proc in (sim, bridge):
        proc.kill()
    log.close()
print(f"\n{'PX4' if PX4 else 'ArduPilot'}: PASSED {passed} FAILED {len(fails)}")
for f in fails:
    print("  FAIL:", f)
if fails:
    print("Process output kept in", TMP)
else:
    shutil.rmtree(TMP, ignore_errors=True)
sys.exit(1 if fails else 0)
