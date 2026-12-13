#!/usr/bin/env python3
"""
Test of the Gazebo digital twin (operator/gz_twin.py). No Gazebo needed.

    python operator/tests/test_gz_twin.py            ArduPilot dialect
    python operator/tests/test_gz_twin.py --px4      PX4 dialect (what the Gazebo simulation runs)

First the arithmetic on its own: Gazebo's ENU/FLU poses to the bridge's roll, pitch and heading, the
geo-referencing, the tether length and where the box hangs. Then end to end: the bridge, the pretend
drone and gz_twin.py with its stand-in for Gazebo (--source fake). The pilot takes off and holds
'lower the box'; the command must reach the twin's winch, and the twin's tether, box and drift must
come back through the bridge. On PX4 this is the only way the pages can drive the (simulated) winch.
"""
import asyncio
import json
import math
import os
import subprocess
import sys
import tempfile
import time

import websockets

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
OP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, OP)
import gz_twin as G                                       # noqa: E402

PX4 = "--px4" in sys.argv
HTTP, WS, LINK = (8194, 8894, 57704) if PX4 else (8193, 8893, 57703)
KEY = "operator-key-for-tests"
fails, passed = [], 0


def ok(cond, msg):
    global passed
    print(("ok   " if cond else "FAIL ") + msg)
    if cond:
        passed += 1
    else:
        fails.append(msg)


def near(a, b, tol):
    return abs(a - b) <= tol


# ---------------------------------------------------------------- the arithmetic
def unit():
    q = G.from_aviation(0, 0, 90)                         # nose east = Gazebo's +x, level
    ok(all(near(a, b, 1e-9) for a, b in zip(q, (1, 0, 0, 0))), "heading 90 (east) is Gazebo's unrotated pose")
    worst = 0.0
    for r, p, h in ((0, 0, 0), (10, -5, 37), (-20, 15, 200), (3, 8, 359.5), (45, -30, 123)):
        back = G.aviation(G.from_aviation(r, p, h))
        worst = max(worst, abs(back[0] - r), abs(back[1] - p), abs(((back[2] - h + 180) % 360) - 180))
    ok(worst < 1e-6, f"roll, pitch, heading survive the trip through Gazebo's frames (worst {worst:.1e} deg)")
    nose = G.rotate(G.from_aviation(0, 10, 0), (1, 0, 0))
    ok(nose[1] > 0.98 and nose[2] > 0.17, f"pitch +10 at heading 0 points the nose north and up {tuple(round(v, 3) for v in nose)}")
    wing = G.rotate(G.from_aviation(10, 0, 0), (0, 1, 0))
    ok(wing[2] > 0.17, "roll +10 lifts the left arm (right wing down)")

    t = G.Twin()
    t.line_up((3.0, 0.0, 0.535), {"lat": 23.78, "lon": 90.42, "alt_m": 0.0})
    s = t.state(0.0, (3.0, 0.0, 0.535), G.from_aviation(0, 0, 0), (0, 0, -0.27))
    ok(near(s["lat"], 23.78, 1e-9) and near(s["lon"], 90.42, 1e-9) and near(s["alt_m"], 0, 1e-9), "lined up on the telemetry: same place, height 0")
    ok(near(s["tether_m"], 0.0, 1e-6) and t.payload_frame == "model", f"box stowed: no tether out (frame decided: {t.payload_frame})")
    s = t.state(1.0, (13.0, 20.0, 10.535), G.from_aviation(0, 0, 0), (0, 0, -0.27 - 4.0))
    ok(near((s["lat"] - 23.78) * G.M, 20, 0.01) and near((s["lon"] - 90.42) * G.M * math.cos(math.radians(23.78)), 10, 0.01) and near(s["alt_m"], 10, 1e-6),
       "10 m east, 20 m north, 10 m up in Gazebo is the same on the map")
    ok(near(s["tether_m"], 4.0, 1e-6) and near(s["payload"]["dd"], 4.27, 1e-6), f"4 m of tether out, box knot 4.27 m under the body {s['payload']}")
    ok(near(s["groundspeed_mps"], math.hypot(10, 20), 1e-6), "ground speed from successive poses")
    # tilted drone, box hanging straight down in the world: Gazebo gives it in the model's frame
    q = G.from_aviation(12, -6, 250)
    body = (0.0, 0.0, 15.535)
    anchor = [body[i] + G.rotate(q, G.ANCHOR)[i] for i in range(3)]
    knot = (anchor[0], anchor[1], anchor[2] - (0.165 + 6.0))
    rel = G.unrotate(q, tuple(knot[i] - body[i] for i in range(3)))
    s = t.state(2.0, body, q, rel)
    ok(near(s["tether_m"], 6.0, 1e-6) and near(s["roll_deg"], 12, 1e-6) and near(s["heading_deg"], 250, 1e-6),
       f"tilted drone: tether {s['tether_m']:.3f} m, roll {s['roll_deg']:.1f}, heading {s['heading_deg']:.1f}")
    s = t.state(3.0, (40.0, 30.0, 10.535), G.from_aviation(0, 0, 0), (-37.0, -30.0, -10.27))      # box left 47 m behind
    ok(t.detached and "tether_m" not in s and "payload" not in s, "a box further than the tether reaches is reported as not attached")
    w = G.Twin(origin=(23.78, 90.42), payload_frame="auto")
    w.z_home = 0.535
    w.state(0.0, (50.0, 40.0, 0.535), G.from_aviation(0, 0, 0), (50.0, 40.0, 0.265))
    ok(w.payload_frame == "world", "a box pose given in world coordinates is recognised as such")


# ---------------------------------------------------------------- end to end
async def end_to_end():
    tmp = tempfile.mkdtemp(prefix="payra-twin-")
    env = dict(os.environ, GCS_TOKEN=KEY, PAYRA_DRONE_KEY="drone-key-for-tests", PYTHONUNBUFFERED="1")
    log = open(os.path.join(tmp, "processes.log"), "w")
    procs = [
        subprocess.Popen([sys.executable, os.path.join(OP, "payra_bridge.py"), f"tcp:127.0.0.1:{LINK}", "--http-port", str(HTTP), "--ws-port", str(WS),
                          "--host", "127.0.0.1", "--data", os.path.join(tmp, "data")], env=env, stdout=log, stderr=subprocess.STDOUT),
        subprocess.Popen([sys.executable, os.path.join(OP, "sim_drone.py"), "--link", f"tcpin:127.0.0.1:{LINK}", "--fast", "6"] + (["--px4"] if PX4 else []),
                         env=env, stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, text=True),
    ]
    try:
        st, texts = {}, []
        for _ in range(60):
            try:
                ws = await websockets.connect(f"ws://127.0.0.1:{WS}", max_size=None)
                break
            except OSError:
                await asyncio.sleep(0.25)

        async def listen():
            async for raw in ws:
                m = json.loads(raw)
                if m.get("type") == "state":
                    st.update(m)
                elif m.get("type") == "text":
                    texts.append(m["text"])
        task = asyncio.create_task(listen())

        async def until(cond, limit):
            end = time.time() + limit
            while time.time() < end:
                if cond():
                    return True
                await asyncio.sleep(0.2)
            return False

        async def cmd(**c):
            await ws.send(json.dumps(c))

        ok(await until(lambda: st.get("lat") is not None and st.get("hb_age") is not None and st.get("autopilot"), 30), f"bridge sees the pretend drone ({st.get('autopilot')})")
        procs.append(subprocess.Popen([sys.executable, os.path.join(OP, "gz_twin.py"), "--source", "fake", "--bridge", f"ws://127.0.0.1:{WS}", "--key", KEY],
                                      env=env, stdout=log, stderr=subprocess.STDOUT))
        ok(await until(lambda: (st.get("twin") or {}).get("lat") is not None, 15), "the Gazebo twin reports through the bridge")
        tw = lambda: st.get("twin") or {}
        ok(tw().get("controls") == ["winch"] and "Gazebo" in (tw().get("name") or ""), f"twin: {tw().get('name')}, controls {tw().get('controls')}")
        ok(tw().get("divergence_m") is not None and tw()["divergence_m"] < 1.0, f"lined up with the telemetry: {tw().get('divergence_m')} m apart")

        await cmd(cmd="auth", token=KEY)
        await asyncio.sleep(0.3)
        await cmd(cmd="control_take", name="Twin test")
        await asyncio.sleep(0.3)
        await cmd(cmd="takeoff", alt=10)
        ok(await until(lambda: (st.get("alt_m") or 0) > 8, 60), "took off")
        ok(await until(lambda: abs((tw().get("alt_m") or 0) - (st.get("alt_m") or 0)) < 1.0 and (tw().get("alt_m") or 0) > 8, 10),
           f"the twin climbs with it: {tw().get('alt_m')} m against {st.get('alt_m')} m")
        await cmd(cmd="hover")
        await asyncio.sleep(1)
        warned = len([t for t in texts if "only does on ArduPilot" in t])
        for _ in range(24):                                 # hold 'lower' for 6 s
            await cmd(cmd="winch", dir="lower")
            await asyncio.sleep(0.25)
        ok(len([t for t in texts if "only does on ArduPilot" in t]) == warned, "the winch command is accepted (the twin drives the simulated winch)")
        ok(await until(lambda: (tw().get("tether_m") or 0) > 0.4, 5), f"Gazebo's winch paid out: {tw().get('tether_m')} m")
        p = tw().get("payload") or {}
        ok(p and near(p.get("dd", 0), 0.105 + 0.165 + (tw().get("tether_m") or 0), 0.1), f"the twin's box hangs under it: {p}")
        await asyncio.sleep(1.2)                            # past the 0.6 s hold-to-run window
        t1 = tw().get("tether_m") or 0
        await asyncio.sleep(1.5)
        ok(near(tw().get("tether_m") or 0, t1, 0.05), "and stops when the button is let go (hold-to-run)")
        ok(await until(lambda: (tw().get("divergence_m") or 0) > 1.0, 20), f"the twin's drift shows as disagreement: {tw().get('divergence_m')} m")
        task.cancel()
        await ws.close()
    finally:
        for p in procs:
            try:
                p.kill()
            except Exception:
                pass


def main():
    unit()
    asyncio.run(asyncio.wait_for(end_to_end(), 240))
    print(f"\nGazebo twin ({'PX4' if PX4 else 'ArduPilot'}): PASSED {passed} FAILED {len(fails)}")
    for f in fails:
        print("  FAIL:", f)
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
