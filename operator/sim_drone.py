#!/usr/bin/env python3
"""
A pretend Payra drone for demonstrations and tests. It speaks MAVLink the way an ArduCopter (or PX4)
flight controller does, so the bridge, the pilot site, the operator console, the customer site and
Mission Planner itself can all be exercised with no aircraft, no radio and no propellers.

    python sim_drone.py                          ArduCopter hexacopter on TCP 5760, where the bridge looks
    python sim_drone.py --px4                    the same, speaking PX4's dialect
    python sim_drone.py --fast 4                 fly four times faster than real life
    python sim_drone.py --link udpto:127.0.0.1:14550
                                                 send it to Mission Planner, which listens on UDP 14550 and
                                                 connects by itself; then run the bridge with `mp`
    python sim_drone.py --lat 23.78 --lon 90.40

Type a line and press Enter while it runs:
    theft          somebody pulls the tether: tension spikes, the rope is cut, photos go to the operator
    battery 25     set the battery to 25 %
    wind 4         a steady wind of 4 m/s from the north-east pushes the drone (0 = calm)
    quit

It is a stand-in, not a flight simulator: simple dynamics, no terrain, only the commands Payra uses.
Before real flights, test in ArduPilot SITL (Mission Planner: Simulation tab, Multirotor) and on the
bench with the propellers off.
"""

import os
os.environ.setdefault("MAVLINK20", "1")

import argparse
import base64
import json
import math
import socket
import struct
import sys
import threading
import time
import urllib.request
import zlib
from pathlib import Path

from pymavlink import mavutil

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")
    except Exception:
        pass
mav = mavutil.mavlink
HERE = Path(__file__).resolve().parent

p = argparse.ArgumentParser(description="Pretend Payra drone")
p.add_argument("--link", default="tcpin:0.0.0.0:5760",
               help="how ground stations reach it: tcpin:HOST:PORT (default 0.0.0.0:5760, like ArduPilot SITL), "
                    "udpto:HOST:PORT (send to a ground station that listens, e.g. Mission Planner on 14550)")
# It starts on its restaurant's pad: Handi & Dum, the sample restaurant the customer site puts there
p.add_argument("--lat", type=float, default=23.774219)
p.add_argument("--lon", type=float, default=90.427462)
p.add_argument("--px4", action="store_true", help="behave like PX4 instead of ArduCopter")
p.add_argument("--fast", type=float, default=1.0, help="time multiplier")
p.add_argument("--bridge", default="http://127.0.0.1:8080", help="where theft alerts are posted")
p.add_argument("--drone-key-file", default=str(HERE / "drone_key.txt"))
A = p.parse_args()

PX4 = A.px4
M_PER_DEG = 111195.0
HOME_AMSL = 12.0                                   # field elevation, metres above sea level
G = 9.81

# Flight modes. ArduCopter numbers its modes; PX4 uses a (main, sub) pair.
AP_MODES = {"stabilize": 0, "althold": 2, "auto": 3, "guided": 4, "loiter": 5, "rtl": 6, "land": 9,
            "poshold": 16, "brake": 17, "smartrtl": 21}
PX4_MODES = {"manual": (1, 0), "altitude": (2, 0), "position": (3, 0), "takeoff": (4, 2), "hold": (4, 3),
             "auto": (4, 4), "rtl": (4, 5), "land": (4, 6)}

# Parameters, enough for Mission Planner to finish connecting and to look like the Payra airframe.
PARAMS = {
    "SYSID_THISMAV": 1, "SYSID_MYGCS": 255, "FRAME_CLASS": 2, "FRAME_TYPE": 0,   # hexa, plus (as tools/sim/7001_gz_payra)
    "WPNAV_SPEED": 800, "WPNAV_SPEED_UP": 250, "WPNAV_SPEED_DN": 150, "WPNAV_RADIUS": 200,
    "RTL_ALT": 4000, "RTL_ALT_FINAL": 0, "LAND_SPEED": 50, "LAND_SPEED_HIGH": 0, "DISARM_DELAY": 10,
    "FENCE_ENABLE": 1, "FENCE_ALT_MAX": 61, "FENCE_RADIUS": 1000, "FENCE_ACTION": 1,
    "BATT_CAPACITY": 16000, "BATT_LOW_VOLT": 21.0, "BATT_FS_LOW_ACT": 2, "FS_GCS_ENABLE": 0,
    "SERIAL2_PROTOCOL": 2, "SERIAL2_BAUD": 115, "SERIAL5_PROTOCOL": 2, "SERIAL5_BAUD": 921,
    "SERVO9_FUNCTION": 57, "SERVO10_FUNCTION": 58, "RC7_OPTION": 0, "RC8_OPTION": 0, "BRD_PWM_VOLT_SEL": 0,
    "WP_YAW_BEHAVIOR": 2,
}
PARAM_NAMES = list(PARAMS)

D = {   # the whole drone
    "lat": A.lat, "lon": A.lon, "alt": 0.0, "vn": 0.0, "ve": 0.0, "vd": 0.0,
    "heading": 0.0, "roll": 0.0, "pitch": 0.0, "yawrate": 0.0, "armed": False, "armed_at": 0.0, "lifted": False,
    "mode": "hold" if PX4 else "loiter", "home": (A.lat, A.lon), "battery": 96.0,
    "mission": [], "cur": 0, "incoming": None, "hold_until": None, "cruise": PARAMS["WPNAV_SPEED"] / 100.0,
    "target": None,                                # guided / reposition target: (lat, lon, alt)
    "vel": None,                                   # body-frame velocity command: (fwd, right, down, yaw_rate_deg, wall time)
    "yaw_target": None, "hold": None, "rtl_phase": None,
    "tether": 0.0, "tension": 0.0, "winch": None, "winch_at": 0.0, "cut": False, "theft": None,
    "wind": (0.0, 0.0), "wp_dist": 0, "nav_bearing": 0,
}


# ---------------------------------------------------------------- links
class UdpTo(mavutil.mavfile):
    """MAVLink over UDP to a ground station that listens (Mission Planner on 14550), sent from a port of
    our own. pymavlink's udpout cannot be used for this on Windows: it binds the destination's port."""

    def __init__(self, host, port):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("0.0.0.0", 0))
        self.sock.setblocking(False)
        self.peer = (host, int(port))
        mavutil.mavfile.__init__(self, self.sock.fileno(), f"udpto:{host}:{port}", source_system=1, source_component=1, input=False)

    def recv(self, n=None):
        try:
            return self.sock.recvfrom(65535)[0]
        except (BlockingIOError, OSError):
            return b""

    def write(self, buf):
        try:
            self.sock.sendto(buf, self.peer)
        except OSError:
            pass

    def close(self):
        self.sock.close()


if A.link.startswith("udpto:"):
    _, host, port = A.link.split(":")
    conn = UdpTo(host, port)
else:
    conn = mavutil.mavlink_connection(A.link, source_system=1, source_component=1)


# ---------------------------------------------------------------- small helpers
def dist(lat1, lon1, lat2, lon2):
    return math.hypot((lat2 - lat1) * M_PER_DEG, (lon2 - lon1) * M_PER_DEG * math.cos(math.radians(lat1)))


def bearing(lat1, lon1, lat2, lon2):
    return math.degrees(math.atan2((lon2 - lon1) * math.cos(math.radians(lat1)), lat2 - lat1)) % 360


def text(msg, severity=mav.MAV_SEVERITY_INFO, comp=1):
    conn.mav.srcComponent = comp
    conn.mav.statustext_send(severity, msg.encode()[:50])
    conn.mav.srcComponent = 1
    print("[SIM]", msg)


def ack(cmd, result=mav.MAV_RESULT_ACCEPTED):
    conn.mav.command_ack_send(cmd, result)


def custom_mode():
    if PX4:
        main, sub = PX4_MODES.get(D["mode"], (4, 3))
        return (main << 16) | (sub << 24)
    return AP_MODES.get(D["mode"], 0)


def on_ground():
    return D["alt"] <= 0.05


def here():
    return (D["lat"], D["lon"], D["alt"])


def set_mode(name):
    """Change mode the way the autopilot would, refusing what it would refuse."""
    if name == "auto" and not D["mission"]:
        text("Mode change to AUTO failed: no mission", mav.MAV_SEVERITY_WARNING)
        return False
    if name == "auto" and not PX4 and on_ground() and not D["armed"]:
        pass                                       # ArduCopter allows AUTO on the ground; it just won't arm in it
    D["mode"] = name
    D["vel"] = None
    D["hold"] = here()
    if name in ("rtl", "smartrtl"):
        D["rtl_phase"] = "climb"
    if name == "auto":
        if not PX4 and D["cur"] == 0 and len(D["mission"]) > 1:
            D["cur"] = 1                           # ArduCopter: item 0 is home
        D["hold_until"] = None
    if name != "guided":
        D["target"] = None
    if name == "takeoff":                          # PX4 Takeoff mode: up to MIS_TAKEOFF_ALT, then Hold
        D["target"] = (D["lat"], D["lon"], 2.5)
    return True


def arm(yes):
    if yes and not D["armed"]:
        if not on_ground():
            return False
        if not PX4 and D["mode"] in ("auto", "rtl", "smartrtl", "land", "brake"):
            text("Arm: Mode not armable", mav.MAV_SEVERITY_CRITICAL)
            return False
        if D["battery"] < 15:
            text("PreArm: Battery below minimum arming capacity", mav.MAV_SEVERITY_CRITICAL)
            return False
        D["armed"], D["armed_at"], D["lifted"], D["rtl_phase"] = True, time.time(), False, None
        D["home"] = (D["lat"], D["lon"])           # home moves to wherever the drone is armed
        D["hold"] = here()
    elif not yes and D["armed"]:
        if not on_ground():
            return False
        D["armed"] = False
        D["target"], D["vel"] = None, None
        D["vn"] = D["ve"] = D["vd"] = 0.0
    return True


# ---------------------------------------------------------------- messages from ground stations
def on_command(m, positioned=False):
    c = m.command
    if c == mav.MAV_CMD_COMPONENT_ARM_DISARM:
        ack(c, mav.MAV_RESULT_ACCEPTED if arm(m.param1 >= 0.5) else mav.MAV_RESULT_DENIED)
    elif c == mav.MAV_CMD_DO_SET_MODE:
        if PX4:
            name = next((k for k, v in PX4_MODES.items() if v == (int(m.param2), int(m.param3))), None)
        else:
            name = next((k for k, v in AP_MODES.items() if v == int(m.param2)), None)
        ack(c, mav.MAV_RESULT_ACCEPTED if name and set_mode(name) else mav.MAV_RESULT_DENIED)
    elif c == mav.MAV_CMD_NAV_TAKEOFF:
        if not D["armed"] or not on_ground() or (not PX4 and D["mode"] != "guided"):
            return ack(c, mav.MAV_RESULT_DENIED)
        alt = (m.param7 - HOME_AMSL) if PX4 else m.param7
        if PX4 and not math.isfinite(alt):
            alt = 2.5
        D["target"] = (D["lat"], D["lon"], max(1.0, alt))
        if PX4:
            D["mode"] = "takeoff"
        ack(c)
    elif c == mav.MAV_CMD_MISSION_START:
        if not D["mission"] or (not PX4 and not D["armed"]):
            text("Mission start refused", mav.MAV_SEVERITY_WARNING)
            return ack(c, mav.MAV_RESULT_DENIED)
        if PX4 and not D["armed"] and not arm(True):
            return ack(c, mav.MAV_RESULT_DENIED)
        if int(m.param1) > 0:
            D["cur"] = int(m.param1)
        set_mode("auto")
        ack(c)
    elif c == mav.MAV_CMD_NAV_LAND:
        set_mode("land")
        ack(c)
    elif c == mav.MAV_CMD_NAV_RETURN_TO_LAUNCH:
        set_mode("rtl")
        ack(c)
    elif c == mav.MAV_CMD_DO_CHANGE_SPEED:
        if m.param2 > 0:
            D["cruise"] = min(15.0, m.param2)
        ack(c)
    elif c == mav.MAV_CMD_CONDITION_YAW:
        if D["mode"] != "guided":
            return ack(c, mav.MAV_RESULT_DENIED)
        D["yaw_target"] = (D["heading"] + m.param1 * (-1 if m.param3 < 0 else 1)) % 360 if m.param4 else m.param1 % 360
        ack(c)
    elif c == mav.MAV_CMD_DO_REPOSITION:
        if not D["armed"] or on_ground():
            return ack(c, mav.MAV_RESULT_DENIED)
        lat, lon = (m.x / 1e7, m.y / 1e7) if positioned else (m.param5, m.param6)
        alt = m.z if positioned else m.param7
        frame = getattr(m, "frame", mav.MAV_FRAME_GLOBAL)
        if frame in (mav.MAV_FRAME_GLOBAL, mav.MAV_FRAME_GLOBAL_INT):
            alt -= HOME_AMSL
        D["target"] = (lat, lon, alt if math.isfinite(alt) else D["alt"])
        D["mode"] = "hold" if PX4 else "guided"
        ack(c)
    elif c in (mav.MAV_CMD_SET_MESSAGE_INTERVAL, mav.MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES, mav.MAV_CMD_GET_HOME_POSITION,
               mav.MAV_CMD_REQUEST_MESSAGE):
        ack(c)
        if c == mav.MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES or (c == mav.MAV_CMD_REQUEST_MESSAGE and int(m.param1) == 148):
            send_version()
        if c == mav.MAV_CMD_GET_HOME_POSITION or (c == mav.MAV_CMD_REQUEST_MESSAGE and int(m.param1) == 242):
            send_home()
    else:
        ack(c, mav.MAV_RESULT_UNSUPPORTED)


def send_version():
    caps = (mav.MAV_PROTOCOL_CAPABILITY_MISSION_INT | mav.MAV_PROTOCOL_CAPABILITY_COMMAND_INT | mav.MAV_PROTOCOL_CAPABILITY_PARAM_FLOAT
            | mav.MAV_PROTOCOL_CAPABILITY_SET_POSITION_TARGET_GLOBAL_INT | mav.MAV_PROTOCOL_CAPABILITY_SET_POSITION_TARGET_LOCAL_NED
            | mav.MAV_PROTOCOL_CAPABILITY_MAVLINK2)
    version = (1 << 24) | (15 << 16) | (0 << 8) | 255 if PX4 else (4 << 24) | (5 << 16) | (7 << 8) | 255
    conn.mav.autopilot_version_send(caps, version, 0, 0, 0, [0] * 8, [0] * 8, [0] * 8, 0x1209, 0x5741, 0x7061797261)


def send_home():
    h = D["home"]
    conn.mav.home_position_send(int(h[0] * 1e7), int(h[1] * 1e7), int(HOME_AMSL * 1000), 0, 0, 0, [1, 0, 0, 0], 0, 0, 0)


def param_id(m):
    raw = m.param_id
    return (raw if isinstance(raw, str) else bytes(raw).decode("ascii", "ignore")).strip("\x00")


def send_param(i):
    name = PARAM_NAMES[i]
    conn.mav.param_value_send(name.encode(), float(PARAMS[name]), mav.MAV_PARAM_TYPE_REAL32, len(PARAM_NAMES), i)


def on_message(m):
    t = m.get_type()
    to = (m.get_srcSystem(), m.get_srcComponent())
    mtype = getattr(m, "mission_type", 0) or 0
    if t == "COMMAND_LONG":
        on_command(m)
    elif t == "COMMAND_INT":
        on_command(m, positioned=True)
    elif t == "PARAM_REQUEST_LIST":
        for i in range(len(PARAM_NAMES)):
            send_param(i)
    elif t == "PARAM_REQUEST_READ":
        name = param_id(m)
        i = m.param_index if 0 <= m.param_index < len(PARAM_NAMES) else (PARAM_NAMES.index(name) if name in PARAMS else None)
        if i is not None:
            send_param(i)
    elif t == "PARAM_SET":
        name = param_id(m)
        if name in PARAMS:
            PARAMS[name] = m.param_value
            if name == "WPNAV_SPEED":
                D["cruise"] = m.param_value / 100.0
            send_param(PARAM_NAMES.index(name))
    elif t == "MISSION_COUNT":
        if mtype != 0:
            return conn.mav.mission_ack_send(*to, mav.MAV_MISSION_ACCEPTED, mission_type=mtype)
        if D["mode"] == "auto" and D["armed"]:
            pass                                       # ArduPilot accepts a new mission in flight; so do we
        D["incoming"] = {"count": m.count, "items": {}, "from": to}
        if m.count == 0:
            D["mission"], D["incoming"] = [], None
            return conn.mav.mission_ack_send(*to, mav.MAV_MISSION_ACCEPTED)
        conn.mav.mission_request_int_send(*to, 0)
    elif t == "MISSION_ITEM_INT" and D["incoming"] and mtype == 0:
        inc = D["incoming"]
        inc["items"][m.seq] = {"cmd": m.command, "frame": m.frame, "p1": m.param1, "p2": m.param2, "p3": m.param3, "p4": m.param4,
                               "x": m.x, "y": m.y, "z": m.z}
        if len(inc["items"]) < inc["count"]:
            conn.mav.mission_request_int_send(*to, max(inc["items"]) + 1)
        else:
            D["mission"] = [inc["items"][i] for i in range(inc["count"])]
            D["cur"] = 0 if PX4 else min(1, len(D["mission"]) - 1)
            D["incoming"] = None
            conn.mav.mission_ack_send(*to, mav.MAV_MISSION_ACCEPTED)
    elif t == "MISSION_REQUEST_LIST":
        n = len(stored_mission()) if mtype == 0 else 0
        conn.mav.mission_count_send(*to, n, mission_type=mtype)
    elif t in ("MISSION_REQUEST_INT", "MISSION_REQUEST") and mtype == 0:
        items = stored_mission()
        if 0 <= m.seq < len(items):
            i = items[m.seq]
            conn.mav.mission_item_int_send(*to, m.seq, i["frame"], i["cmd"], int(m.seq == D["cur"]), 1,
                                           i["p1"], i["p2"], i.get("p3", 0), i.get("p4", 0), i["x"], i["y"], i["z"])
    elif t == "MISSION_SET_CURRENT":
        if 0 <= m.seq < len(D["mission"]):
            D["cur"] = m.seq
            D["hold_until"] = None
    elif t == "MISSION_CLEAR_ALL":
        if mtype == 0:
            D["mission"], D["cur"] = [], 0
        conn.mav.mission_ack_send(*to, mav.MAV_MISSION_ACCEPTED, mission_type=mtype)
    elif t == "SET_POSITION_TARGET_GLOBAL_INT":
        if D["mode"] != "guided" or not D["armed"]:
            return
        alt = m.alt - HOME_AMSL if m.coordinate_frame in (mav.MAV_FRAME_GLOBAL, mav.MAV_FRAME_GLOBAL_INT) else m.alt
        if not m.type_mask & 0b111:                    # position bits used
            D["target"], D["vel"] = (m.lat_int / 1e7, m.lon_int / 1e7, alt), None
    elif t == "SET_POSITION_TARGET_LOCAL_NED":
        if D["mode"] != "guided" or not D["armed"]:
            return
        if not m.type_mask & 0b111000:                 # velocity bits used
            fwd, right, down = m.vx, m.vy, m.vz
            if m.coordinate_frame == mav.MAV_FRAME_LOCAL_NED:      # north/east -> body
                h = math.radians(D["heading"])
                fwd, right = m.vx * math.cos(h) + m.vy * math.sin(h), -m.vx * math.sin(h) + m.vy * math.cos(h)
            rate = 0.0 if m.type_mask & 2048 else math.degrees(m.yaw_rate)
            D["vel"] = (fwd, right, down, rate, time.time())
            D["target"] = None
    elif t == "RC_CHANNELS_OVERRIDE":
        v = m.chan7_raw
        D["winch"] = "lower" if 1700 < v < 2200 else "raise" if 900 < v < 1300 else None
        D["winch_at"] = time.time()
    elif t == "AUTOPILOT_VERSION_REQUEST":
        send_version()


def stored_mission():
    """The mission as the autopilot reports it. ArduPilot always has home in slot 0."""
    if D["mission"] or PX4:
        return D["mission"]
    h = D["home"]
    return [{"cmd": mav.MAV_CMD_NAV_WAYPOINT, "frame": mav.MAV_FRAME_GLOBAL, "p1": 0, "p2": 0, "x": int(h[0] * 1e7), "y": int(h[1] * 1e7), "z": HOME_AMSL}]


# ---------------------------------------------------------------- flying
def goto_velocity(lat, lon, alt, speed):
    """North, east, down velocity that brings the drone to a point and stops it there."""
    d = dist(D["lat"], D["lon"], lat, lon)
    brg = math.radians(bearing(D["lat"], D["lon"], lat, lon))
    v = min(speed, math.sqrt(2 * 2.0 * d) * 0.9, d * 1.2)          # slow down to stop on the point
    up, dn = PARAMS["WPNAV_SPEED_UP"] / 100.0, PARAMS["WPNAV_SPEED_DN"] / 100.0
    dz = alt - D["alt"]
    vd = max(-up, min(dn, -dz * 1.2))
    D["wp_dist"], D["nav_bearing"] = int(d), int(math.degrees(brg) % 360)
    return v * math.cos(brg), v * math.sin(brg), vd, d


def at(lat, lon, alt, radius=1.0):
    return dist(D["lat"], D["lon"], lat, lon) <= radius and abs(alt - D["alt"]) < 0.4


def reached(seq):
    conn.mav.mission_item_reached_send(seq)


def mission_step(now):
    """Desired velocity while flying a mission (AUTO)."""
    if D["cur"] >= len(D["mission"]):
        return goto_velocity(*D["hold"], D["cruise"])[:3]
    i = D["mission"][D["cur"]]
    c = i["cmd"]
    lat, lon = (i["x"] / 1e7, i["y"] / 1e7) if (i["x"] or i["y"]) else (D["lat"], D["lon"])
    alt = i["z"] - HOME_AMSL if i["frame"] in (mav.MAV_FRAME_GLOBAL, mav.MAV_FRAME_GLOBAL_INT) else i["z"]

    def advance():
        reached(D["cur"])
        D["cur"] += 1
        D["hold_until"], D["rtl_phase"] = None, None
        D["hold"] = (lat, lon, alt)                # at the end of a mission it settles on the last waypoint

    if c == mav.MAV_CMD_DO_CHANGE_SPEED:
        if i["p2"] > 0:
            D["cruise"] = min(15.0, i["p2"])
        D["cur"] += 1
        return 0.0, 0.0, 0.0
    if c == mav.MAV_CMD_NAV_TAKEOFF:
        if not D["armed"]:
            return 0.0, 0.0, 0.0
        vn, ve, vd, _ = goto_velocity(D["lat"], D["lon"], alt, 0)
        if abs(alt - D["alt"]) < 0.3:
            advance()
        return 0.0, 0.0, vd
    if c in (mav.MAV_CMD_NAV_WAYPOINT, mav.MAV_CMD_NAV_LOITER_TIME, mav.MAV_CMD_NAV_LOITER_UNLIM):
        vn, ve, vd, d = goto_velocity(lat, lon, alt, D["cruise"])
        if c != mav.MAV_CMD_NAV_LOITER_UNLIM and at(lat, lon, alt, PARAMS["WPNAV_RADIUS"] / 100.0):
            wait = i["p1"] if c in (mav.MAV_CMD_NAV_WAYPOINT, mav.MAV_CMD_NAV_LOITER_TIME) else 0
            if D["hold_until"] is None:
                D["hold_until"] = now + wait / max(A.fast, 0.01)
            if now >= D["hold_until"]:
                advance()
        return vn, ve, vd
    if c == mav.MAV_CMD_NAV_LAND:
        if dist(D["lat"], D["lon"], lat, lon) > 0.8:
            return goto_velocity(lat, lon, D["alt"], D["cruise"])[:3]
        return land_velocity()
    if c == mav.MAV_CMD_NAV_RETURN_TO_LAUNCH:
        return rtl_velocity()
    D["cur"] += 1                                  # anything else is skipped
    return 0.0, 0.0, 0.0


def land_velocity():
    return 0.0, 0.0, (PARAMS["LAND_SPEED"] / 100.0 if D["alt"] < 10 else 1.5)


def rtl_velocity():
    h, ret = D["home"], max(PARAMS["RTL_ALT"] / 100.0, 0)
    if D["rtl_phase"] in (None, "climb"):
        D["rtl_phase"] = "climb"
        if D["alt"] < ret - 0.3:
            return 0.0, 0.0, -PARAMS["WPNAV_SPEED_UP"] / 100.0
        D["rtl_phase"] = "return"
    if D["rtl_phase"] == "return":
        vn, ve, vd, d = goto_velocity(h[0], h[1], max(D["alt"], ret), D["cruise"])
        if d < 1.0:
            D["rtl_phase"] = "land"
        return vn, ve, vd
    return land_velocity()


def fly(dt, now):
    if not D["armed"]:
        D["vn"] = D["ve"] = D["vd"] = 0.0
        D["roll"] = D["pitch"] = 0.0
        return
    mode = D["mode"]
    want_heading = None
    vel = D["vel"]
    if mode == "guided" and vel and now - vel[4] < 3.0:              # velocity commands time out after 3 s
        h = math.radians(D["heading"])
        fwd, right, down, rate = vel[:4]
        vn, ve, vd = fwd * math.cos(h) - right * math.sin(h), fwd * math.sin(h) + right * math.cos(h), down
        D["heading"] = (D["heading"] + rate * dt) % 360
        D["hold"] = here()
    else:
        if mode == "guided" and vel:                                  # timed out: stop and hold here
            D["vel"], D["hold"] = None, here()
        if mode in ("guided", "takeoff", "hold") and D["target"]:
            vn, ve, vd, d = goto_velocity(*D["target"], D["cruise"])
            if d > 2:
                want_heading = bearing(D["lat"], D["lon"], D["target"][0], D["target"][1])
            if at(*D["target"], radius=0.5):
                D["hold"], D["target"] = D["target"], None
                if mode == "takeoff":
                    D["mode"] = "hold"
        elif mode == "auto":
            vn, ve, vd = mission_step(now)
        elif mode in ("rtl", "smartrtl"):
            vn, ve, vd = rtl_velocity()
        elif mode == "land":
            vn, ve, vd = land_velocity()
        else:                                                         # hold-like modes and guided with nothing to do
            vn, ve, vd = goto_velocity(*(D["hold"] or here()), D["cruise"])[:3]
        if mode in ("auto", "rtl", "smartrtl") and math.hypot(vn, ve) > 1.0:
            want_heading = math.degrees(math.atan2(ve, vn)) % 360     # WP_YAW_BEHAVIOR 2: face the way it is going
    if D["yaw_target"] is not None and mode == "guided":
        want_heading = D["yaw_target"]
        if abs(((D["yaw_target"] - D["heading"] + 540) % 360) - 180) < 1:
            D["yaw_target"] = None

    if on_ground() and vd >= 0:                                       # sitting on the ground: no sliding about
        vn = ve = 0.0
        vd = 0.0
    # accelerate toward the wanted velocity, then let the wind push
    ax = max(-3.0, min(3.0, (vn - D["vn"]) / max(dt, 1e-3)))
    ay = max(-3.0, min(3.0, (ve - D["ve"]) / max(dt, 1e-3)))
    az = max(-2.0, min(2.0, (vd - D["vd"]) / max(dt, 1e-3)))
    D["vn"] += ax * dt
    D["ve"] += ay * dt
    D["vd"] += az * dt
    wn, we = D["wind"] if not on_ground() else (0.0, 0.0)
    D["lat"] += (D["vn"] + wn * 0.15) * dt / M_PER_DEG
    D["lon"] += (D["ve"] + we * 0.15) * dt / (M_PER_DEG * math.cos(math.radians(D["lat"])))
    D["alt"] = max(0.0, D["alt"] - D["vd"] * dt)
    if D["alt"] > 0.5:
        D["lifted"] = True
    if on_ground():
        D["vd"] = min(D["vd"], 0.0)

    if want_heading is not None:                                      # turn at up to 90 degrees a second
        err = ((want_heading - D["heading"] + 540) % 360) - 180
        step = max(-90 * dt, min(90 * dt, err))
        D["heading"] = (D["heading"] + step) % 360
        D["yawrate"] = step / max(dt, 1e-3)
    else:
        D["yawrate"] = D["vel"][3] if (D["vel"] and mode == "guided") else 0.0

    # tilt: into the acceleration, plus leaning against the drag of moving through the air
    h = math.radians(D["heading"])
    fwd_a, right_a = ax * math.cos(h) + ay * math.sin(h), -ax * math.sin(h) + ay * math.cos(h)
    fwd_v, right_v = D["vn"] * math.cos(h) + D["ve"] * math.sin(h), -D["vn"] * math.sin(h) + D["ve"] * math.cos(h)
    want_pitch = -math.degrees(math.atan2(fwd_a, G)) - 1.3 * fwd_v
    want_roll = math.degrees(math.atan2(right_a, G)) + 1.3 * right_v
    if on_ground():
        want_pitch = want_roll = 0.0
    k = min(1.0, dt * 6)
    D["pitch"] += (max(-30, min(30, want_pitch)) - D["pitch"]) * k
    D["roll"] += (max(-30, min(30, want_roll)) - D["roll"]) * k

    # landed: ArduCopter disarms itself; and it gives up on an armed drone that never took off
    if D["lifted"] and on_ground() and mode in ("land", "rtl", "smartrtl", "auto") and D["vd"] >= 0:
        landed_here = mode != "auto" or (D["cur"] < len(D["mission"]) and D["mission"][D["cur"]]["cmd"] in
                                         (mav.MAV_CMD_NAV_LAND, mav.MAV_CMD_NAV_RETURN_TO_LAUNCH))
        if landed_here:
            if mode == "auto":
                reached(D["cur"])
                D["cur"] += 1
            D["alt"] = 0.0
            text("Land complete" if PX4 else "Disarming motors")
            arm(False)
            if PX4:
                D["mode"] = "hold"                 # ArduCopter stays in the mode it landed in
    if D["armed"] and not D["lifted"] and on_ground() and not PX4 and time.time() - D["armed_at"] > PARAMS["DISARM_DELAY"]:
        if not (D["target"] or (mode == "auto" and D["mission"])):
            text("Disarming motors", mav.MAV_SEVERITY_INFO)
            arm(False)
    D["battery"] = max(5.0, D["battery"] - (0.05 if not on_ground() else 0.005) * dt)


def winch(dt, now):
    if D["cut"]:
        D["tether"], D["tension"] = 0.0, 0.0
        return
    if now - D["winch_at"] > 1.0:
        D["winch"] = None                                # the override timed out: stop
    if D["winch"] == "lower":
        D["tether"] = min(D["alt"], D["tether"] + 0.5 * dt)
    elif D["winch"] == "raise":
        D["tether"] = max(0.0, D["tether"] - 0.5 * dt)
    hanging = 0.1 < D["tether"] < D["alt"] - 0.05
    D["tension"] = 2.3 if hanging else 0.2 if D["tether"] > 0.1 else 0.9
    th = D["theft"]
    if th:
        D["tension"] = 7.4
        if now - th > 2.0:                               # over 5 kg for 2 s: cut, photograph, report
            D["theft"], D["cut"] = None, True
            text("PAYRA THEFT: tether cut at 7.4 kg", mav.MAV_SEVERITY_CRITICAL, comp=158)
            threading.Thread(target=send_alert, daemon=True).start()


# ---------------------------------------------------------------- the anti-theft report
def png(width, height, frame):
    """A small picture standing in for a camera frame: a figure against a wall, different in each frame."""
    rows = bytearray()
    cx = width * (0.35 + 0.1 * frame)
    for y in range(height):
        rows.append(0)
        for x in range(width):
            shade = 150 + int(50 * y / height)
            head = (x - cx) ** 2 + (y - height * 0.32) ** 2 < (height * 0.13) ** 2
            body = abs(x - cx) < height * 0.2 and y > height * 0.48
            if head or body:
                shade = 40 + (frame * 12)
            if y > height - 14 and x < width * (frame + 1) / 4:
                shade = 255
            rows += bytes((shade, shade, min(255, shade + 20)))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + \
        chunk(b"IDAT", zlib.compress(bytes(rows), 6)) + chunk(b"IEND", b"")


def send_alert():
    try:
        key = Path(A.drone_key_file).read_text().strip()
        body = json.dumps({"kind": "tether_pull", "lat": D["lat"], "lon": D["lon"], "tension_kg": 7.4,
                           "note": "Simulated: tether pulled, rope cut, 4 frames captured.",
                           "photos": [base64.b64encode(png(240, 180, n)).decode() for n in range(4)]}).encode()
        req = urllib.request.Request(A.bridge + "/api/alerts", data=body, method="POST",
                                     headers={"Content-Type": "application/json", "X-Payra-Drone-Key": key})
        with urllib.request.urlopen(req, timeout=10) as r:
            print("[SIM] Alert delivered:", r.read().decode())
    except Exception as e:
        print("[SIM] Alert could not be delivered:", e)


# ---------------------------------------------------------------- telemetry
def telemetry(now, slow):
    base = mav.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED | mav.MAV_MODE_FLAG_STABILIZE_ENABLED | (mav.MAV_MODE_FLAG_SAFETY_ARMED if D["armed"] else 0)
    if D["mode"] in ("auto", "guided", "rtl", "smartrtl", "land", "takeoff", "hold"):
        base |= mav.MAV_MODE_FLAG_GUIDED_ENABLED
    ms = int(now * 1000) & 0xFFFFFFFF
    gs = math.hypot(D["vn"], D["ve"])
    conn.mav.global_position_int_send(ms, int(D["lat"] * 1e7), int(D["lon"] * 1e7), int((HOME_AMSL + D["alt"]) * 1000),
                                      int(D["alt"] * 1000), int(D["vn"] * 100), int(D["ve"] * 100), int(D["vd"] * 100), int(D["heading"] * 100))
    throttle = 0 if not D["armed"] else int(max(0, min(100, 46 - D["vd"] * 8 + gs * 0.6)))
    conn.mav.vfr_hud_send(gs, gs, int(D["heading"]) % 360, throttle, HOME_AMSL + D["alt"], -D["vd"])
    conn.mav.attitude_send(ms, math.radians(D["roll"]), math.radians(D["pitch"]), math.radians(((D["heading"] + 180) % 360) - 180),
                           0, 0, math.radians(D["yawrate"]))
    if not slow:
        return
    conn.mav.heartbeat_send(mav.MAV_TYPE_HEXAROTOR, mav.MAV_AUTOPILOT_PX4 if PX4 else mav.MAV_AUTOPILOT_ARDUPILOTMEGA,
                            base, custom_mode(), mav.MAV_STATE_ACTIVE if D["armed"] else mav.MAV_STATE_STANDBY)
    conn.mav.sys_status_send(0, 0, 0, 100, int(22200 + D["battery"] * 30), -1, int(D["battery"]), 0, 0, 0, 0, 0, 0)
    conn.mav.gps_raw_int_send(int(now * 1e6), 3, int(D["lat"] * 1e7), int(D["lon"] * 1e7), int((HOME_AMSL + D["alt"]) * 1000), 80, 120,
                              int(gs * 100), int(D["heading"] * 100), 14)
    landed = mav.MAV_LANDED_STATE_ON_GROUND if on_ground() else (mav.MAV_LANDED_STATE_LANDING if D["vd"] > 0.3 and D["alt"] < 3
                                                                   else mav.MAV_LANDED_STATE_IN_AIR)
    conn.mav.extended_sys_state_send(0, landed)
    send_home()
    conn.mav.rc_channels_send(ms, 8, 1500, 1500, 1000 if not D["armed"] else 1500, 1500, 1100, 1100, 1500, 1100,
                              *([65535] * 10), 81 if PX4 else 205)     # PX4 reports percent, ArduPilot 0-254
    conn.mav.nav_controller_output_send(D["roll"], D["pitch"], D["nav_bearing"], D["nav_bearing"], D["wp_dist"], 0, 0, 0)
    if D["mission"]:
        conn.mav.mission_current_send(min(D["cur"], len(D["mission"]) - 1))
    conn.mav.srcComponent = 158                          # the winch controller is its own MAVLink component
    conn.mav.named_value_float_send(ms, b"tether", D["tether"])
    conn.mav.named_value_float_send(ms, b"tension", D["tension"])
    conn.mav.heartbeat_send(mav.MAV_TYPE_ONBOARD_CONTROLLER, mav.MAV_AUTOPILOT_INVALID, 0, 0, mav.MAV_STATE_ACTIVE)
    conn.mav.srcComponent = 1


def console():
    for line in sys.stdin:
        word = line.strip().split()
        if not word:
            continue
        if word[0] == "theft":
            D["theft"] = time.time()
            print("[SIM] Somebody is pulling the tether…")
        elif word[0] == "battery" and len(word) > 1:
            D["battery"] = float(word[1])
        elif word[0] == "wind" and len(word) > 1:
            s = float(word[1]) / math.sqrt(2)
            D["wind"] = (-s, -s)                         # from the north-east
        elif word[0] == "quit":
            os._exit(0)


def main():
    print(f"[SIM] Pretend {'PX4' if PX4 else 'ArduCopter'} hexacopter at {A.lat:.5f}, {A.lon:.5f}, on {A.link}, {A.fast:g}x speed")
    threading.Thread(target=console, daemon=True).start()
    last = heard = time.time()
    last_slow = 0.0
    while True:
        while True:
            m = conn.recv_match(blocking=False)
            if m is None:
                break
            if m.get_type() != "BAD_DATA" and m.get_srcSystem() != 1:
                heard = time.time()
                on_message(m)
        now = time.time()
        # a TCP ground station that went away must be let go, or the next one can never connect
        if getattr(conn, "listen", None) is not None and conn.port is not None and now - heard > 5:
            conn.port.close()
            conn.port, conn.fd = None, conn.listen.fileno()
        if getattr(conn, "listen", None) is not None and conn.port is None:
            heard = now
        dt = (now - last) * A.fast
        last = now
        fly(dt, now)
        winch(dt, now)
        slow = now - last_slow >= 0.5
        if slow:
            last_slow = now
        telemetry(now, slow)
        time.sleep(0.1)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
