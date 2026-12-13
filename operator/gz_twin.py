#!/usr/bin/env python3
"""
Payra's Gazebo digital twin: the team's PX4 + Gazebo simulation of the drone (Design Approach B,
the Payra package's models/Payra_Models/approach_B) joined to the bridge.

Gazebo knows things telemetry cannot tell: where the drone really is (not where its estimator thinks it
is), how far the winch has paid out, and where the box is swinging. This program reads them from
Gazebo and reports them to the bridge as the digital twin, so the pilot site shows

  * the Gazebo drone beside the drone from telemetry, and how far apart they are (estimator error
    when both come from the same simulation; model error when the telemetry comes from the aircraft),
  * the tether and the box where Gazebo has them, swinging under the drone in the 3D view,

and it lets the pilot site drive the simulated winch: the Lower and Raise buttons publish to the
winch plugin's topic, exactly as the team's gamepad controller does (/model/payra_0/winch/cmd_vel,
+0.12 m/s lowers, -0.12 m/s raises). PX4 has no winch command of its own, so without this twin the
winch can't be driven from the pages on PX4.

On the Ubuntu machine running the simulation (the team's ./scripts/launch_sim.sh):

    sudo apt install python3-gz-transport13 python3-gz-msgs10     # Gazebo Harmonic's Python bindings
    pip install websockets
    python3 gz_twin.py --key <operator key> --bridge ws://<bridge laptop>:8765

and point the bridge at the same simulation: PX4 SITL sends its MAVLink to UDP 14550 on the machine
it runs on (python payra_bridge.py udp:14550 there, or forward it to the laptop).

Without Gazebo, --source fake stands in for it: it follows the telemetry with a small drift and a
simulated winch, to try the whole path (and for the tests).

Geo-referencing: Gazebo works in metres (x east, y north, z up). Unless --origin is given, the twin
lines the two up once, on the first moment it has both the drone's telemetry and the Gazebo pose,
and never again: from then on any difference is real disagreement, not re-alignment.
"""
import argparse
import asyncio
import json
import math
import os
import sys
import threading
import time

M = 111195.0                         # metres per degree of latitude
ANCHOR = (0.0, 0.0, -0.105)          # where the tether leaves the winch, body frame (model.full.sdf, TensionWinch)
REST = 0.165                         # tether length with the box stowed (initial_length)
MAX_TETHER = 10.0                    # max_length of the winch
BOX_H = 0.259                        # height of the Bbox payload
WINCH_SPEED = 0.12                   # m/s, the team's winch controller
WINCH_HOLD = 0.6                     # s: the winch stops when commands stop coming (hold-to-run)


# ---------------------------------------------------------------- frames
def qmul(a, b):
    aw, ax, ay, az = a
    bw, bx, by, bz = b
    return (aw * bw - ax * bx - ay * by - az * bz, aw * bx + ax * bw + ay * bz - az * by,
            aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw)


def rotate(q, v):
    """v turned by the unit quaternion q (w, x, y, z)."""
    w, x, y, z = q
    p = qmul(qmul(q, (0.0, v[0], v[1], v[2])), (w, -x, -y, -z))
    return (p[1], p[2], p[3])


def unrotate(q, v):
    w, x, y, z = q
    return rotate((w, -x, -y, -z), v)


def rpy(q):
    """Roll, pitch, yaw (radians) of a body in FLU (x forward, y left, z up) in a world in ENU."""
    w, x, y, z = q
    roll = math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y))
    pitch = math.asin(max(-1.0, min(1.0, 2 * (w * y - z * x))))
    yaw = math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
    return roll, pitch, yaw


def from_rpy(roll, pitch, yaw):
    h = lambda a: (math.cos(a / 2), math.sin(a / 2))
    (cr, sr), (cp, sp), (cy, sy) = h(roll), h(pitch), h(yaw)
    return (cr * cp * cy + sr * sp * sy, sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy, cr * cp * sy - sr * sp * cy)


def aviation(q):
    """Gazebo's FLU-in-ENU attitude as the bridge reports it: roll, pitch (nose up +), heading (from north, clockwise), degrees."""
    r, p, y = rpy(q)
    return math.degrees(r), -math.degrees(p), (90.0 - math.degrees(y)) % 360.0


def from_aviation(roll_deg, pitch_deg, heading_deg):
    return from_rpy(math.radians(roll_deg), -math.radians(pitch_deg), math.radians(90.0 - heading_deg))


# ---------------------------------------------------------------- the twin's state, from Gazebo's poses
class Twin:
    """Turns Gazebo poses into twin_state messages. Pure: no Gazebo, no network; tested on its own."""

    def __init__(self, origin=None, payload_frame="auto"):
        self.origin = origin                 # (lat, lon) of Gazebo's x = y = 0, or None to line up on telemetry
        self.z_home = None                   # Gazebo z of the drone's home (on the ground)
        self.payload_frame = payload_frame   # "model" (link pose relative to the model), "world", or "auto"
        self.last = None                     # (time, x, y) for the ground speed
        self.detached = False                # the box is further than the tether reaches: not attached

    def ready(self):
        return self.origin is not None and self.z_home is not None

    def line_up(self, pos, tel):
        """Once: put Gazebo's metres on the map where the telemetry has the drone now."""
        if self.origin is None:
            lat = tel["lat"] - pos[1] / M
            self.origin = (lat, tel["lon"] - pos[0] / (M * math.cos(math.radians(lat))))
        if self.z_home is None:
            self.z_home = pos[2] - (tel.get("alt_m") or 0.0)

    def payload_world(self, model_pos, model_q, p):
        """The box's knot in the world. Gazebo publishes link poses relative to their model; decide once if unsure."""
        rel = tuple(model_pos[i] + rotate(model_q, p)[i] for i in range(3))
        if self.payload_frame == "auto":
            anchor = [model_pos[i] + rotate(model_q, ANCHOR)[i] for i in range(3)]
            as_rel = math.dist(rel, anchor)
            as_world = math.dist(p, anchor)
            self.payload_frame = "model" if as_rel <= as_world else "world"
        return rel if self.payload_frame == "model" else tuple(p)

    def state(self, now, model_pos, model_q, payload_pos=None):
        x, y, z = model_pos
        lat0, lon0 = self.origin
        lat = lat0 + y / M
        lon = lon0 + x / (M * math.cos(math.radians(lat0)))
        roll, pitch, heading = aviation(model_q)
        out = {"cmd": "twin_state", "lat": lat, "lon": lon, "alt_m": z - self.z_home,
               "roll_deg": roll, "pitch_deg": pitch, "heading_deg": heading, "health": "ok"}
        if self.last and now > self.last[0]:
            dt = now - self.last[0]
            out["groundspeed_mps"] = math.hypot(x - self.last[1], y - self.last[2]) / dt
        self.last = (now, x, y)
        if payload_pos is not None:
            knot = self.payload_world(model_pos, model_q, payload_pos)
            anchor = [model_pos[i] + rotate(model_q, ANCHOR)[i] for i in range(3)]
            reach = math.dist(knot, anchor)
            if reach <= REST + MAX_TETHER + 0.5:
                out["tether_m"] = max(0.0, reach - REST)
                out["payload"] = {"dn": knot[1] - y, "de": knot[0] - x, "dd": z - knot[2]}       # metres north, east, down of the body
                self.detached = False
            else:
                # further away than the winch can reach: nothing holds the box (in the team's model only the
                # winch plugin, libFusionHexaWinch.so, ties it to the drone; without it the box is left behind.
                # tools/sim/build_winch.sh builds ours)
                self.detached = True
        return out


# ---------------------------------------------------------------- where the poses come from
class GazeboSource:
    """Gazebo Harmonic through its Python bindings: the world's pose stream, and the winch topic."""

    def __init__(self, world, model, payload_link):
        try:
            from gz.transport13 import Node
            from gz.msgs10.pose_v_pb2 import Pose_V
            from gz.msgs10.double_pb2 import Double
        except ImportError:
            raise SystemExit("Gazebo's Python bindings are missing: sudo apt install python3-gz-transport13 python3-gz-msgs10\n"
                             "(or try the twin without Gazebo: --source fake)")
        self.Double = Double
        self.model, self.link = model, payload_link
        self.lock = threading.Lock()
        self.pose = None
        self.node = Node()
        self.topic = f"/world/{world}/pose/info"
        if not self.node.subscribe(Pose_V, self.topic, self._poses):
            raise SystemExit(f"Could not subscribe to {self.topic}. Is the simulation running, and is the world '{world}'?")
        self.winch_topic = f"/model/{model}/winch/cmd_vel"
        self.pub = self.node.advertise(self.winch_topic, Double)
        print(f"Gazebo: poses from {self.topic}, winch on {self.winch_topic}")

    def _poses(self, msg):                   # Gazebo's thread
        model = box = None
        for p in msg.pose:
            name = p.name.split("::")[-1]
            if name == self.model:
                model = ((p.position.x, p.position.y, p.position.z), (p.orientation.w, p.orientation.x, p.orientation.y, p.orientation.z))
            elif name == self.link:
                box = (p.position.x, p.position.y, p.position.z)
        if model:
            with self.lock:
                self.pose = (time.time(), model[0], model[1], box)

    def feed(self, tel):
        pass

    def latest(self, now):
        with self.lock:
            return self.pose

    def winch(self, speed):
        msg = self.Double()
        msg.data = speed
        self.pub.publish(msg)


class FakeSource:
    """Stands in for Gazebo when there is none: follows the bridge's telemetry like a simulator would,
    a little off (a steady 0.15 m/s drift east, capped at 3 m), with a winch that obeys the pilot site."""

    def __init__(self):
        self.tel, self.t0, self.L, self.speed, self.start = None, None, REST, 0.0, None

    def feed(self, tel):
        self.tel = tel

    def winch(self, speed):
        self.speed = speed

    def latest(self, now):
        t = self.tel
        if not t or t.get("lat") is None or t.get("hb_age") is None:
            return None
        if self.start is None:
            self.start = (t["lat"], t["lon"], now)
            self.t0 = now
        dt = min(0.5, now - self.t0)
        self.t0 = now
        lat0, lon0, began = self.start
        drift = min(3.0, 0.15 * (now - began))
        x = (t["lon"] - lon0) * M * math.cos(math.radians(lat0)) + 3.0 + drift      # spawned at x = 3 m, like launch_sim.sh
        y = (t["lat"] - lat0) * M
        alt = t.get("alt_m") or 0.0
        z = 0.535 + alt
        q = from_aviation(t.get("roll_deg") or 0.0, t.get("pitch_deg") or 0.0, t.get("heading_deg") or 0.0)
        self.L = max(REST, min(REST + max(0.0, alt), REST + MAX_TETHER, self.L + self.speed * dt))
        anchor = [(x, y, z)[i] + rotate(q, ANCHOR)[i] for i in range(3)]
        knot = (anchor[0], anchor[1], max(BOX_H, anchor[2] - self.L))               # hangs straight down; rests on the ground
        rel = unrotate(q, tuple(knot[i] - (x, y, z)[i] for i in range(3)))          # Gazebo gives link poses relative to the model
        return (now, (x, y, z), q, rel)


# ---------------------------------------------------------------- joined to the bridge
async def run(a, source):
    import websockets
    twin = Twin(origin=tuple(float(v) for v in a.origin.split(",")) if a.origin else None, payload_frame=a.payload_frame)
    winch = {"dir": None, "at": 0.0}
    async with websockets.connect(a.bridge, max_size=None) as ws:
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
        controls = [] if a.no_winch else ["winch"]
        await ws.send(json.dumps({"cmd": "twin_hello", "name": a.name, "viewer": a.viewer, "controls": controls}))
        print(f"Connected to {a.bridge} as '{a.name}'" + (", driving the simulated winch" if controls else ""))
        source.feed(latest)

        async def listen():
            async for raw in ws:
                m = json.loads(raw)
                if m.get("type") == "state":
                    latest.update(m)
                    source.feed(latest)
                elif m.get("type") == "twin_winch" and not a.no_winch:
                    winch.update(dir=m.get("dir"), at=time.time())

        listener = asyncio.create_task(listen())
        warned, speed_was, told_detached = False, None, False
        try:
            while not listener.done():
                await asyncio.sleep(1 / a.rate)
                now = time.time()
                # the winch: hold-to-run, exactly like the gamepad controller
                d = winch["dir"] if now - winch["at"] < WINCH_HOLD else None
                speed = WINCH_SPEED if d == "lower" else -WINCH_SPEED if d == "raise" else 0.0
                if speed or speed_was:
                    source.winch(speed)
                speed_was = speed
                pose = source.latest(now)
                if not pose or now - pose[0] > 2:
                    continue
                _, pos, q, box = pose
                if not twin.ready():
                    if latest.get("lat") is None or latest.get("hb_age") is None:
                        continue                     # nothing to line up against yet
                    twin.line_up(pos, latest)
                    print(f"Lined up: Gazebo x = y = 0 is at {twin.origin[0]:.7f}, {twin.origin[1]:.7f}")
                st = twin.state(now, pos, q, box)
                gap = None
                if latest.get("lat") is not None:
                    gap = math.hypot((st["lat"] - latest["lat"]) * M, (st["lon"] - latest["lon"]) * M * math.cos(math.radians(latest["lat"])),
                                     st["alt_m"] - (latest.get("alt_m") or 0.0))
                    st["health"] = "warn" if gap > a.warn else "ok"
                    if gap > a.warn and not warned:
                        await ws.send(json.dumps({"cmd": "twin_event", "level": "warn", "text": f"Gazebo and telemetry disagree by {gap:.1f} m"}))
                    warned = gap > a.warn or (warned and gap > a.warn / 2)
                if twin.detached and not told_detached:
                    await ws.send(json.dumps({"cmd": "twin_event", "level": "warn",
                                              "text": "Gazebo: the box is not on the tether (is the winch plugin libFusionHexaWinch.so installed? tools/sim/build_winch.sh)"}))
                told_detached = twin.detached or told_detached
                st["note"] = "Gazebo" + (", box not attached" if twin.detached else
                                         f", {st['tether_m']:.1f} m of tether out" if st.get("tether_m", 0) > 0.05 else "")
                await ws.send(json.dumps(st))
        finally:
            listener.cancel()
            if speed_was:
                source.winch(0.0)


def parse(argv=None):
    p = argparse.ArgumentParser(description="Payra's Gazebo digital twin", formatter_class=argparse.RawDescriptionHelpFormatter,
                                epilog=__doc__.split("\n\n", 1)[1])
    p.add_argument("--bridge", default="ws://127.0.0.1:8765")
    p.add_argument("--key", default=os.environ.get("GCS_TOKEN", ""), help="operator key (or set GCS_TOKEN)")
    p.add_argument("--source", choices=["gazebo", "fake"], default="gazebo")
    p.add_argument("--world", default="baylands", help="the Gazebo world (launch_sim.sh: baylands)")
    p.add_argument("--model", default="payra_0", help="the model's name in the world (PX4 names it payra_0)")
    p.add_argument("--payload-link", default="delivery_payload")
    p.add_argument("--payload-frame", choices=["auto", "model", "world"], default="auto",
                   help="whether Gazebo gives the box's pose relative to the model (the usual) or the world")
    p.add_argument("--origin", metavar="LAT,LON", help="where Gazebo's x = y = 0 is; default: line up on the telemetry once")
    p.add_argument("--name", default="Gazebo (Design Approach B)")
    p.add_argument("--viewer", default="", help="address of a web view of the simulation, shown in the pilot site")
    p.add_argument("--rate", type=float, default=10.0, help="reports per second")
    p.add_argument("--warn", type=float, default=5.0, help="metres of disagreement that raise an event")
    p.add_argument("--no-winch", action="store_true", help="do not offer to drive the simulated winch")
    return p.parse_args(argv)


def main():
    a = parse()
    if not a.key:
        raise SystemExit("Give the operator key with --key, or set GCS_TOKEN.")
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(errors="replace")
        except Exception:
            pass
    source = FakeSource() if a.source == "fake" else GazeboSource(a.world, a.model, a.payload_link)
    try:
        asyncio.run(run(a, source))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
