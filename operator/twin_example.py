#!/usr/bin/env python3
"""
A minimal digital twin for Payra: the template for connecting a real one (Gazebo, Unity, a physics model).

It connects to the bridge the way a page does, signs in with the operator key, introduces itself as a
twin, and then, ten times a second:
  * reads the drone's telemetry (the bridge's 'state' messages),
  * advances its own model of the drone. Here the model is dead reckoning: it integrates the last
    velocity it heard and only re-anchors on the real position when the two drift too far apart.
    Replace step() with your simulator,
  * reports its pose back ('twin_state'); the pilot site draws it as a ghost beside the real drone and
    shows how far apart they are,
  * raises an event ('twin_event') when model and drone disagree by more than --warn metres.

    python twin_example.py --key <operator key>
    python twin_example.py --bridge ws://192.168.1.20:8765 --key <operator key> --viewer http://192.168.1.30:9090/

The messages, in full, are described in operator/README.md under "Digital twin".
"""
import argparse
import asyncio
import json
import math
import os
import time

import websockets

M = 111195.0


def parse():
    p = argparse.ArgumentParser(description="Example Payra digital twin")
    p.add_argument("--bridge", default="ws://127.0.0.1:8765")
    p.add_argument("--key", default=os.environ.get("GCS_TOKEN", ""), help="operator key (or set GCS_TOKEN)")
    p.add_argument("--name", default="Example twin (dead reckoning)")
    p.add_argument("--viewer", default="", help="address of the twin's own 3D view, shown in the pilot site")
    p.add_argument("--rate", type=float, default=10.0, help="reports per second")
    p.add_argument("--warn", type=float, default=5.0, help="metres of disagreement that raise an event")
    p.add_argument("--resync", type=float, default=15.0, help="metres after which the model re-anchors")
    return p.parse_args()


def metres(a, b):
    return math.hypot((b["lat"] - a["lat"]) * M, (b["lon"] - a["lon"]) * M * math.cos(math.radians(a["lat"])), (b["alt_m"] - a["alt_m"]))


def anchor(st):
    return {"lat": st["lat"], "lon": st["lon"], "alt_m": st.get("alt_m") or 0.0}


def step(model, st, dt):
    """Advance the model by dt seconds. Here: carry on at the last measured velocity."""
    vn, ve, vd = st.get("vn") or 0.0, st.get("ve") or 0.0, st.get("vd") or 0.0
    model["lat"] += vn * dt / M
    model["lon"] += ve * dt / (M * math.cos(math.radians(model["lat"])))
    model["alt_m"] = max(0.0, model["alt_m"] - vd * dt)
    return model


async def run(a):
    async with websockets.connect(a.bridge) as ws:
        await ws.send(json.dumps({"cmd": "auth", "token": a.key}))
        latest = {}
        while True:
            m = json.loads(await ws.recv())
            if m.get("type") == "auth" and m.get("attempt"):
                if not m["ok"]:
                    raise SystemExit("The bridge refused the operator key.")
                break
            if m.get("type") == "state":
                latest = m
        await ws.send(json.dumps({"cmd": "twin_hello", "name": a.name, "viewer": a.viewer}))
        print(f"Connected to {a.bridge} as '{a.name}'")

        async def listen():
            async for raw in ws:
                m = json.loads(raw)
                if m.get("type") == "state":
                    latest.update(m)

        listener = asyncio.create_task(listen())
        model, last, warned = None, time.time(), False
        try:
            while not listener.done():
                await asyncio.sleep(1 / a.rate)
                now, st = time.time(), latest
                if st.get("lat") is None or st.get("hb_age") is None:
                    continue
                if model is None:
                    model = anchor(st)
                model = step(model, st, now - last)
                last = now
                gap = metres(model, st)
                if gap > a.resync:
                    await ws.send(json.dumps({"cmd": "twin_event", "level": "info", "text": f"re-anchored after drifting {gap:.0f} m"}))
                    model, gap = anchor(st), 0.0
                health = "warn" if gap > a.warn else "ok"
                if gap > a.warn and not warned:
                    await ws.send(json.dumps({"cmd": "twin_event", "level": "warn", "text": f"model and drone disagree by {gap:.1f} m"}))
                warned = gap > a.warn if gap > a.warn else (warned and gap > a.warn / 2)
                await ws.send(json.dumps({"cmd": "twin_state", "lat": model["lat"], "lon": model["lon"], "alt_m": model["alt_m"],
                                          "heading_deg": st.get("heading_deg"), "roll_deg": st.get("roll_deg"), "pitch_deg": st.get("pitch_deg"),
                                          "groundspeed_mps": st.get("groundspeed_mps"), "health": health,
                                          "note": f"dead reckoning, {gap:.1f} m from telemetry"}))
        finally:
            listener.cancel()


if __name__ == "__main__":
    args = parse()
    if not args.key:
        raise SystemExit("Give the operator key with --key, or set GCS_TOKEN.")
    try:
        asyncio.run(run(args))
    except KeyboardInterrupt:
        pass
